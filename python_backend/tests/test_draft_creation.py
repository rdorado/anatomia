"""Comprehensive backend and API tests for ANAT-222: Create Draft from Existing Model."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
import threading
import unittest
from http import HTTPStatus
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_file, load_yaml_string
from python_backend.models.draft_storage import (
    DraftStorage,
    PathEscapeError,
    UnsafeIdentifierError,
    validate_iso_timestamp,
    validate_model_version,
    validate_safe_identifier,
)
from python_backend.models.loader import ModelLoader, ModelNotFoundError
from python_backend.models.registry import PluginNotFoundError, PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.model_schema import ORIGIN_PACKAGED, ORIGIN_USER_DEFINED
from python_backend.server import AnatomiaHTTPServer, build_default_router
from python_backend.services.draft_service import (
    DraftFilesystemError,
    DraftService,
    DuplicateDraftIdentifierError,
    InvalidDraftNameError,
)
from python_backend.services.model_service import ModelService

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
PACKAGED_MODELS_DIR = REPO_ROOT / "data" / "models"
PACKAGED_HUMAN_DIR = PACKAGED_MODELS_DIR / "human"


def _dir_content_hashes(root: Path) -> dict[str, str]:
    """Compute SHA-256 hashes of every regular file under root for immutability assertions."""
    hashes: dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        if p.is_file():
            rel = p.relative_to(root).as_posix()
            hashes[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return hashes


def _http_json(url: str, method: str = "GET", payload: dict | None = None) -> tuple[int, dict]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = Request(url, data=data, method=method)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except HTTPError as err:
        body = err.read().decode("utf-8")
        return err.code, json.loads(body) if body else {}


class TestYamlSerializerRoundTrip(unittest.TestCase):
    """Verify pure-Python dump_yaml round-trips cleanly through load_yaml_string."""

    def test_round_trip_nested_manifest_and_special_scalars(self) -> None:
        sample = {
            "schema_version": "1.0",
            "model_id": "custom_human",
            "label": "My: Custom #1 'Human' \"Study\"",
            "description": "Line 1\nLine 2\tTabbed",
            "flags": {"empty_map": {}, "empty_list": [], "flag": True, "off": False, "none_val": None},
            "numbers": [0, -42, 3.14159],
            "modes": [
                {"id": "face", "label": "Face", "nested": {"a": 1, "b": "true"}},
                {"id": "body", "label": "Body", "tags": ["x", "y"]},
            ],
            "reserved_strings": ["true", "false", "null", "1.0.0", "123", "+Z"],
        }
        dumped = dump_yaml(sample)
        parsed = load_yaml_string(dumped, source="round_trip")
        self.assertEqual(parsed, sample)


class TestDraftCreationFromExistingModel(unittest.TestCase):
    """ANAT-222 backend service, safety, rollback, and live HTTP API tests."""

    def setUp(self) -> None:
        self.tmp_root = Path(tempfile.mkdtemp(prefix="anatomia_anat222_"))
        self.data_dir = self.tmp_root / "user_data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_root, ignore_errors=True)

    def test_create_draft_from_packaged_human_preserves_source_and_updates_references(self) -> None:
        before_hashes = _dir_content_hashes(PACKAGED_HUMAN_DIR)

        status, created = self.router.handle_post(
            "/api/models/human/drafts",
            {"name": "My Custom Human"},
        )
        self.assertEqual(status, HTTPStatus.CREATED)
        self.assertEqual(created["status"], "draft")
        self.assertEqual(created["origin"], ORIGIN_USER_DEFINED)
        self.assertEqual(created["modelVersion"], "1.0.0")
        self.assertEqual(created["schemaVersion"], "1.0")
        self.assertEqual(created["name"], "My Custom Human")
        self.assertEqual(created["label"], "My Custom Human")
        self.assertEqual(
            created["derivedFrom"],
            {
                "modelId": "human",
                "modelVersion": "1.0.0",
                "origin": ORIGIN_PACKAGED,
            },
        )
        self.assertEqual(created["sourceModelId"], "human")
        self.assertEqual(created["sourceModelVersion"], "1.0.0")
        self.assertEqual(created["sourceOrigin"], ORIGIN_PACKAGED)
        self.assertNotIn("sourceDraftId", created)
        validate_safe_identifier(created["draftId"], "draft_id")
        validate_safe_identifier(created["modelId"], "model_id")
        validate_model_version(created["modelVersion"], "model_version")
        validate_iso_timestamp(created["createdAt"], "created_at")
        validate_iso_timestamp(created["updatedAt"], "updated_at")
        self.assertNotEqual(created["modelId"], "human")
        self.assertNotEqual(created["draftId"], "human")

        # Draft lives strictly inside user data directory and writes canonical derived_from
        draft_dir = self.data_dir / "models" / "drafts" / created["draftId"]
        self.assertTrue(draft_dir.is_dir())
        draft_manifest = load_yaml_file(draft_dir / "manifest.yaml")
        self.assertEqual(
            draft_manifest["derived_from"],
            {
                "model_id": "human",
                "model_version": "1.0.0",
                "origin": ORIGIN_PACKAGED,
            },
        )
        self.assertEqual(draft_manifest["model_version"], "1.0.0")
        for expected_rel in (
            "manifest.yaml",
            "parameters.yaml",
            "anatomy.yaml",
            "profiles.yaml",
            "materials.yaml",
            "components/head.yaml",
            "components/body.yaml",
        ):
            self.assertTrue((draft_dir / expected_rel).is_file(), f"Missing copied file {expected_rel}")

        # Copied built-in presets have updated model_id and model_version
        copied_presets = list((draft_dir / "presets").glob("*.yaml"))
        self.assertGreaterEqual(len(copied_presets), 1)
        for pfile in copied_presets:
            pdata = load_yaml_file(pfile)
            self.assertEqual(pdata["model_id"], created["modelId"])
            self.assertEqual(pdata["model_version"], created["modelVersion"])

        # Catalog discovery exposes the draft to Developer Mode and hides it from Sculpt Mode
        dev_status, dev_catalog = self.router.handle_get("/api/models")
        self.assertEqual(dev_status, HTTPStatus.OK)
        self.assertEqual(dev_catalog["errors"], [])
        ids = [m["modelId"] for m in dev_catalog["models"]]
        self.assertIn("human", ids)
        self.assertIn(created["modelId"], ids)

        draft_summary = next(m for m in dev_catalog["models"] if m["modelId"] == created["modelId"])
        self.assertEqual(draft_summary["status"], "draft")
        self.assertEqual(draft_summary["origin"], ORIGIN_USER_DEFINED)
        self.assertEqual(draft_summary["draftId"], created["draftId"])
        self.assertEqual(draft_summary["sourceModelId"], "human")
        self.assertEqual(draft_summary["available"], True)

        sculpt_status, sculpt_catalog = self.router.handle_get(
            "/api/models", query={"publishedOnly": ["true"]}
        )
        self.assertEqual(sculpt_status, HTTPStatus.OK)
        self.assertEqual([m["modelId"] for m in sculpt_catalog["models"]], ["human"])

        # Detail endpoint returns full preserved parameters, components, materials, presets
        detail_status, detail = self.router.handle_get(f"/api/models/{created['modelId']}")
        self.assertEqual(detail_status, HTTPStatus.OK)
        human_status, human_detail = self.router.handle_get("/api/models/human")
        self.assertEqual(human_status, HTTPStatus.OK)
        self.assertEqual(len(detail["parameters"]), len(human_detail["parameters"]))
        self.assertEqual(detail["componentIds"], human_detail["componentIds"])
        self.assertEqual(detail["capabilities"], human_detail["capabilities"])
        self.assertEqual(detail["plugin"], human_detail["plugin"])
        self.assertEqual(len(detail["presets"]), len(human_detail["presets"]))

        # Packaged human model is byte-for-byte unchanged
        after_hashes = _dir_content_hashes(PACKAGED_HUMAN_DIR)
        self.assertEqual(before_hashes, after_hashes)

    def test_create_draft_from_another_draft_preserves_source_and_provenance(self) -> None:
        s1, first = self.router.handle_post("/api/models/human/drafts", {"name": "Base Study"})
        self.assertEqual(s1, HTTPStatus.CREATED)
        first_dir = self.data_dir / "models" / "drafts" / first["draftId"]
        first_hashes_before = _dir_content_hashes(first_dir)

        s2, second = self.router.handle_post(
            f"/api/models/{first['modelId']}/drafts",
            {"name": "Derived Study"},
        )
        self.assertEqual(s2, HTTPStatus.CREATED)
        self.assertEqual(second["status"], "draft")
        self.assertEqual(second["origin"], ORIGIN_USER_DEFINED)
        self.assertEqual(second["modelVersion"], first["modelVersion"])
        self.assertNotEqual(second["draftId"], first["draftId"])
        self.assertNotEqual(second["modelId"], first["modelId"])
        self.assertEqual(
            second["derivedFrom"],
            {
                "modelId": first["modelId"],
                "modelVersion": first["modelVersion"],
                "origin": ORIGIN_USER_DEFINED,
                "draftId": first["draftId"],
            },
        )
        self.assertEqual(second["sourceModelId"], first["modelId"])
        self.assertEqual(second["sourceModelVersion"], first["modelVersion"])
        self.assertEqual(second["sourceOrigin"], ORIGIN_USER_DEFINED)
        self.assertEqual(second["sourceDraftId"], first["draftId"])

        # First draft remains untouched
        self.assertEqual(first_hashes_before, _dir_content_hashes(first_dir))

        # Both drafts + packaged human appear in Developer catalog; only human in Sculpt
        _, catalog = self.router.handle_get("/api/models")
        model_ids = [m["modelId"] for m in catalog["models"]]
        self.assertIn("human", model_ids)
        self.assertIn(first["modelId"], model_ids)
        self.assertIn(second["modelId"], model_ids)
        self.assertEqual(catalog["errors"], [])

        _, pub = self.router.handle_get("/api/models", query={"publishedOnly": ["true"]})
        self.assertEqual([m["modelId"] for m in pub["models"]], ["human"])

        # Removing the source draft afterwards must NOT break the derived draft (informational provenance only)
        shutil.rmtree(first_dir)
        self.router.models._loader.clear_cache()

        cat_after_status, cat_after = self.router.handle_get("/api/models")
        self.assertEqual(cat_after_status, HTTPStatus.OK)
        self.assertEqual(cat_after["errors"], [])
        ids_after = [m["modelId"] for m in cat_after["models"]]
        self.assertNotIn(first["modelId"], ids_after)
        self.assertIn(second["modelId"], ids_after)

        detail_after_status, detail_after = self.router.handle_get(
            f"/api/models/{second['modelId']}"
        )
        self.assertEqual(detail_after_status, HTTPStatus.OK)
        self.assertEqual(detail_after["derivedFrom"]["draftId"], first["draftId"])

        gen_status, gen_payload = self.router.handle_post(
            f"/api/models/{second['modelId']}/generate",
            {"resolution": "low", "components": ["head"]},
        )
        self.assertEqual(gen_status, HTTPStatus.OK)
        self.assertIn("components", gen_payload)
        self.assertIn("head", gen_payload["components"])
        self.assertGreater(gen_payload.get("vertexCount", 0), 0)

    def test_adaptive_copy_for_non_human_minimal_model_family(self) -> None:
        from python_backend.models.base import ComponentOutput, ComponentPlugin, ModelFamilyPlugin
        from python_backend.models.composition import CompositionEngine
        from python_backend.services.generation_service import GenerationService
        from python_backend.services.preset_service import PresetService
        from python_backend.api.router import APIRouter

        class _OrbCompPlugin(ComponentPlugin):
            plugin_id = "orb.core"

            def generate(self, model, parameters, options, attachments):
                return ComponentOutput(component_id="core")

        class _OrbFamilyPlugin(ModelFamilyPlugin):
            family_id = "orb"

            def get_component_plugins(self):
                return {"orb.core": _OrbCompPlugin()}

        iso_models = self.tmp_root / "custom_family_models"
        orb_dir = iso_models / "orb_v1"
        (orb_dir / "parts").mkdir(parents=True)
        (orb_dir / "manifest.yaml").write_text(
            dump_yaml(
                {
                    "schema_version": "1.0",
                    "model_id": "orb_v1",
                    "model_version": "2.1.0",
                    "family": "orb",
                    "label": "Orb Base",
                    "description": "Minimal non-human family model",
                    "status": "published",
                    "plugin": "orb",
                    "resolutions": {"low": {"segments": 8}},
                    "components": ["parts/core_orb.yaml"],
                }
            ),
            encoding="utf-8",
        )
        (orb_dir / "parameters.yaml").write_text(
            dump_yaml(
                {
                    "categories": [
                        {
                            "id": "shape",
                            "label": "Shape",
                            "group": "orb",
                            "order": 1,
                            "component": "core",
                        }
                    ],
                    "parameters": {
                        "radius": {
                            "type": "float",
                            "scope": "component",
                            "group": "orb",
                            "component": "core",
                            "affectsComponents": ["core"],
                            "category": "shape",
                            "order": 1,
                            "label": "Radius",
                            "default": 1.0,
                            "min": 0.2,
                            "max": 4.0,
                            "step": 0.1,
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        (orb_dir / "parts" / "core_orb.yaml").write_text(
            dump_yaml(
                {
                    "id": "core",
                    "label": "Core Orb",
                    "plugin": "orb.core",
                    "optional": False,
                    "defaultEnabled": True,
                    "dependencies": [],
                    "meshes": ["orb_mesh"],
                    "parameterGroups": ["orb"],
                }
            ),
            encoding="utf-8",
        )

        storage = DraftStorage(self.data_dir, packaged_models_dir=iso_models)
        storage.ensure_initialized()
        loader = ModelLoader(iso_models, draft_storage=storage)
        registry = PluginRegistry()
        registry.register_family(_OrbFamilyPlugin())
        engine = CompositionEngine(registry)
        router = APIRouter(
            ModelService(loader, registry),
            PresetService(self.data_dir),
            GenerationService(registry, engine),
            default_model_id="orb_v1",
            draft_service=DraftService(loader, registry, storage),
        )

        st, created = router.handle_post("/api/models/orb_v1/drafts", {"name": "Orb Experiment"})
        self.assertEqual(st, HTTPStatus.CREATED)
        self.assertEqual(created["modelVersion"], "2.1.0")
        self.assertEqual(created["derivedFrom"]["modelId"], "orb_v1")

        draft_dir = self.data_dir / "models" / "drafts" / created["draftId"]
        self.assertTrue((draft_dir / "manifest.yaml").is_file())
        self.assertTrue((draft_dir / "parameters.yaml").is_file())
        self.assertTrue((draft_dir / "parts" / "core_orb.yaml").is_file())
        self.assertFalse((draft_dir / "anatomy.yaml").exists())
        self.assertFalse((draft_dir / "components").exists())
        self.assertFalse((draft_dir / "presets").exists())

    def test_unique_id_generation_for_duplicate_names_reserved_names_and_human_collision(self) -> None:
        # 1. Name matching packaged model "Human" cannot shadow packaged "human"
        s_h, d_h = self.router.handle_post("/api/models/human/drafts", {"name": "Human"})
        self.assertEqual(s_h, HTTPStatus.CREATED)
        self.assertNotEqual(d_h["modelId"], "human")
        self.assertNotEqual(d_h["draftId"], "human")

        # 2. Repeated identical names get distinct unique draft_id and model_id
        seen_model_ids = {"human", d_h["modelId"]}
        seen_draft_ids = {d_h["draftId"]}
        for _ in range(3):
            st, created = self.router.handle_post("/api/models/human/drafts", {"name": "Studio Hero"})
            self.assertEqual(st, HTTPStatus.CREATED)
            self.assertNotIn(created["modelId"], seen_model_ids)
            self.assertNotIn(created["draftId"], seen_draft_ids)
            seen_model_ids.add(created["modelId"])
            seen_draft_ids.add(created["draftId"])

        # 3. Windows reserved device name ("CON") and punctuation-only name ("!!!") generate safe IDs
        s_con, d_con = self.router.handle_post("/api/models/human/drafts", {"name": "CON"})
        self.assertEqual(s_con, HTTPStatus.CREATED)
        self.assertNotEqual(d_con["modelId"].upper(), "CON")
        validate_safe_identifier(d_con["modelId"], "model_id")
        validate_safe_identifier(d_con["draftId"], "draft_id")

        s_sym, d_sym = self.router.handle_post("/api/models/human/drafts", {"name": "!!!"})
        self.assertEqual(s_sym, HTTPStatus.CREATED)
        validate_safe_identifier(d_sym["modelId"], "model_id")
        validate_safe_identifier(d_sym["draftId"], "draft_id")

        # 4. Explicit duplicate modelId or draftId returns 409 Conflict without overwriting
        s_dup_pkg, dup_pkg = self.router.handle_post(
            "/api/models/human/drafts",
            {"name": "Shadow Attempt", "modelId": "human"},
        )
        self.assertEqual(s_dup_pkg, HTTPStatus.CONFLICT)
        self.assertIn("already exists", dup_pkg["error"])

        s_dup_draft, dup_draft = self.router.handle_post(
            "/api/models/human/drafts",
            {"name": "Overwrite Attempt", "draftId": d_h["draftId"]},
        )
        self.assertEqual(s_dup_draft, HTTPStatus.CONFLICT)
        self.assertIn("already exists", dup_draft["error"])

    def test_unrelated_and_temporary_source_files_are_not_copied(self) -> None:
        # Prepare an isolated packaged models directory with extra junk/temp files
        iso_models = self.tmp_root / "iso_models"
        iso_human = iso_models / "human"
        shutil.copytree(PACKAGED_HUMAN_DIR, iso_human)
        (iso_human / "notes.txt").write_text("unrelated secret note", encoding="utf-8")
        (iso_human / ".DS_Store").write_text("junk", encoding="utf-8")
        (iso_human / "manifest.yaml.tmp").write_text("temp", encoding="utf-8")
        (iso_human / "presets" / ".temp.yaml").write_text("temp preset", encoding="utf-8")
        (iso_human / "presets" / "readme.txt").write_text("not yaml", encoding="utf-8")
        (iso_human / "extra_dir").mkdir()
        (iso_human / "extra_dir" / "blob.bin").write_bytes(b"\x00\x01\x02")

        router = build_default_router(self.data_dir, iso_models)
        st, created = router.handle_post("/api/models/human/drafts", {"name": "Clean Copy"})
        self.assertEqual(st, HTTPStatus.CREATED)

        draft_dir = self.data_dir / "models" / "drafts" / created["draftId"]
        self.assertFalse((draft_dir / "notes.txt").exists())
        self.assertFalse((draft_dir / ".DS_Store").exists())
        self.assertFalse((draft_dir / "manifest.yaml.tmp").exists())
        self.assertFalse((draft_dir / "presets" / ".temp.yaml").exists())
        self.assertFalse((draft_dir / "presets" / "readme.txt").exists())
        self.assertFalse((draft_dir / "extra_dir").exists())

    def test_error_handling_for_invalid_names_missing_sources_invalid_definitions_and_unavailable_plugins(
        self,
    ) -> None:
        # Empty / whitespace / control-char / too-long / non-string names
        for bad_name in ("", "   ", "Bad\nName", "Bad\x00Name", "x" * 81, 123, None):
            st, body = self.router.handle_post("/api/models/human/drafts", {"name": bad_name})
            self.assertEqual(st, HTTPStatus.BAD_REQUEST, f"Expected 400 for name={bad_name!r}")
            self.assertIn("error", body)

        # Missing source model -> 404
        st_missing, body_missing = self.router.handle_post(
            "/api/models/nonexistent_model/drafts",
            {"name": "Valid Name"},
        )
        self.assertEqual(st_missing, HTTPStatus.NOT_FOUND)
        self.assertIn("not found", body_missing["error"].lower())

        # Path traversal in URL model_id -> 400
        for bad_url in (
            "/api/models/..%2Fetc/drafts",
            "/api/models/human..evil/drafts",
            "/api/models/CON/drafts",
        ):
            st_bad, _ = self.router.handle_post(bad_url, {"name": "Valid Name"})
            self.assertEqual(st_bad, HTTPStatus.BAD_REQUEST, f"Expected 400 for {bad_url}")

        # Unavailable plugin source model & corrupt source model in isolated models_dir
        iso_models = self.tmp_root / "bad_sources"
        iso_models.mkdir()

        # Unavailable plugin model
        missing_plugin_dir = iso_models / "alien_model"
        shutil.copytree(PACKAGED_HUMAN_DIR, missing_plugin_dir)
        manifest_text = (missing_plugin_dir / "manifest.yaml").read_text(encoding="utf-8")
        (missing_plugin_dir / "manifest.yaml").write_text(
            manifest_text.replace("model_id: human", "model_id: alien_model").replace(
                "plugin: human", "plugin: missing_alien_plugin"
            ),
            encoding="utf-8",
        )

        # Corrupt YAML model
        corrupt_dir = iso_models / "corrupt_model"
        corrupt_dir.mkdir()
        (corrupt_dir / "manifest.yaml").write_text("::: not valid yaml\n\tbad: [", encoding="utf-8")

        bad_router = build_default_router(self.data_dir, iso_models)

        st_plugin, body_plugin = bad_router.handle_post(
            "/api/models/alien_model/drafts", {"name": "Alien Draft"}
        )
        self.assertEqual(st_plugin, HTTPStatus.BAD_REQUEST)
        self.assertIn("missing_alien_plugin", body_plugin["error"])

        st_corrupt, body_corrupt = bad_router.handle_post(
            "/api/models/corrupt_model/drafts", {"name": "Corrupt Draft"}
        )
        self.assertEqual(st_corrupt, HTTPStatus.BAD_REQUEST)
        self.assertIn("error", body_corrupt)

        # No draft directories created by failed attempts
        drafts_dir = self.data_dir / "models" / "drafts"
        self.assertEqual(list(drafts_dir.iterdir()), [])

    def test_symlink_escape_and_path_traversal_blocked_during_copy(self) -> None:
        iso_models = self.tmp_root / "symlink_models"
        evil_model = iso_models / "evil_model"
        shutil.copytree(PACKAGED_HUMAN_DIR, evil_model)
        manifest_text = (evil_model / "manifest.yaml").read_text(encoding="utf-8")
        (evil_model / "manifest.yaml").write_text(
            manifest_text.replace("model_id: human", "model_id: evil_model"),
            encoding="utf-8",
        )

        outside_secret = self.tmp_root / "outside_secret.yaml"
        outside_secret.write_text("secret: true\n", encoding="utf-8")

        # Replace profiles.yaml with a symlink pointing outside the model directory
        (evil_model / "profiles.yaml").unlink()
        try:
            os.symlink(outside_secret, evil_model / "profiles.yaml")
        except (OSError, NotImplementedError):
            self.skipTest("Symlinks are not supported in this test environment")

        router = build_default_router(self.data_dir, iso_models)
        st, body = router.handle_post("/api/models/evil_model/drafts", {"name": "Should Fail"})
        self.assertEqual(st, HTTPStatus.BAD_REQUEST)
        err_lower = body["error"].lower()
        self.assertTrue(
            "symlink" in err_lower or "escapes" in err_lower or "unsafe path" in err_lower,
            f"Unexpected error message: {body['error']}",
        )
        self.assertNotIn(str(self.tmp_root), body["error"])
        self.assertNotIn("outside_secret", body["error"])

        drafts_dir = self.data_dir / "models" / "drafts"
        self.assertEqual(list(drafts_dir.iterdir()), [])

    def test_filesystem_failure_and_validation_failure_roll_back_atomically(self) -> None:
        # First create a valid draft so we can confirm existing user drafts stay untouched
        s_ok, existing = self.router.handle_post("/api/models/human/drafts", {"name": "Existing Safe"})
        self.assertEqual(s_ok, HTTPStatus.CREATED)
        existing_dir = self.data_dir / "models" / "drafts" / existing["draftId"]
        existing_hashes = _dir_content_hashes(existing_dir)

        # 1. Simulate filesystem write error mid-staging -> 500 + clean rollback + no leaked paths
        with mock.patch(
            "python_backend.services.draft_service._write_staged_text",
            side_effect=DraftFilesystemError(
                f"Unable to write staged manifest at {self.data_dir}/models/drafts/.staging-1/manifest.yaml"
            ),
        ):
            st_io, body_io = self.router.handle_post(
                "/api/models/human/drafts", {"name": "Disk Full Draft"}
            )
            self.assertEqual(st_io, HTTPStatus.INTERNAL_SERVER_ERROR)
            self.assertNotIn(str(self.tmp_root), body_io["error"])
            self.assertNotIn(str(self.data_dir), body_io["error"])
            self.assertNotIn("Traceback", body_io["error"])

        # 2. Simulate PermissionError -> 403 + clean rollback + no leaked internal paths
        with mock.patch(
            "python_backend.services.draft_service._write_staged_text",
            side_effect=PermissionError(13, "Permission denied", str(self.data_dir / "models" / "drafts")),
        ):
            st_perm, body_perm = self.router.handle_post(
                "/api/models/human/drafts", {"name": "Permission Denied Draft"}
            )
            self.assertEqual(st_perm, HTTPStatus.FORBIDDEN)
            self.assertIn("permission denied", body_perm["error"].lower())
            self.assertNotIn(str(self.tmp_root), body_perm["error"])
            self.assertNotIn(str(self.data_dir), body_perm["error"])

        # 3. Simulate pre-commit validation failure -> 400 + clean rollback
        with mock.patch(
            "python_backend.services.draft_service.load_model_definition",
            side_effect=ValueError("Simulated validation failure"),
        ):
            st_val, body_val = self.router.handle_post(
                "/api/models/human/drafts", {"name": "Invalid Staged Draft"}
            )
            self.assertEqual(st_val, HTTPStatus.BAD_REQUEST)
            self.assertIn("Simulated validation failure", body_val["error"])

        # Only the original valid draft remains; zero leftover .staging-* folders
        drafts_dir = self.data_dir / "models" / "drafts"
        remaining = [p.name for p in drafts_dir.iterdir()]
        self.assertEqual(remaining, [existing["draftId"]])
        self.assertEqual(existing_hashes, _dir_content_hashes(existing_dir))

        # Verify failed attempts never polluted the catalog
        cat_status, catalog = self.router.handle_get("/api/models")
        self.assertEqual(cat_status, HTTPStatus.OK)
        self.assertEqual(catalog["errors"], [])
        self.assertEqual(
            sorted(m["modelId"] for m in catalog["models"]),
            sorted(["human", existing["modelId"]]),
        )

    def test_live_http_create_draft_and_concurrent_submissions_generate_unique_drafts(self) -> None:
        server = AnatomiaHTTPServer(("127.0.0.1", 0), self.router)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{port}"
        try:
            results: list[tuple[int, dict]] = []
            errors: list[Exception] = []

            def _worker() -> None:
                try:
                    results.append(
                        _http_json(
                            f"{base_url}/api/models/human/drafts",
                            method="POST",
                            payload={"name": "Concurrent Human"},
                        )
                    )
                except Exception as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=_worker) for _ in range(3)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=15)

            self.assertEqual(errors, [])
            self.assertEqual(len(results), 3)
            for status, body in results:
                self.assertEqual(status, HTTPStatus.CREATED)
                self.assertEqual(body["status"], "draft")
                self.assertEqual(body["origin"], ORIGIN_USER_DEFINED)

            model_ids = {b["modelId"] for _, b in results}
            draft_ids = {b["draftId"] for _, b in results}
            self.assertEqual(len(model_ids), 3)
            self.assertEqual(len(draft_ids), 3)

            # Live catalog lists packaged human + all 3 created drafts
            cat_status, catalog = _http_json(f"{base_url}/api/models")
            self.assertEqual(cat_status, HTTPStatus.OK)
            self.assertEqual(catalog["errors"], [])
            discovered_ids = {m["modelId"] for m in catalog["models"]}
            self.assertIn("human", discovered_ids)
            for mid in model_ids:
                self.assertIn(mid, discovered_ids)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()
