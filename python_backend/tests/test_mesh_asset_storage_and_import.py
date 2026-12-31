"""Automated tests for ANAT-301: Binary Mesh Asset Storage and Safe Import Contracts."""

from __future__ import annotations

import base64
import concurrent.futures
import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict
from unittest import mock

from python_backend.api.router import APIRouter
from python_backend.core.mesh import MeshData, build_uv_sphere
from python_backend.core.serialization.yaml_loader import dump_yaml
from python_backend.models.base import (
    ComponentOutput,
    ComponentPlugin,
    GenerationOptions,
    ModelFamilyPlugin,
)
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import (
    ASSET_BLOBS_REL,
    ASSET_STAGING_REL,
    REVISIONS_DIRNAME,
    AssetIntegrityError,
    DraftStorage,
)
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.asset_schema import (
    canonical_blob_relative_path,
    derive_asset_id,
    sanitize_display_filename,
)
from python_backend.schemas.model_schema import ModelDefinition
from python_backend.services.asset_service import (
    AssetPayloadTooLargeError,
    AssetValidationError,
    MeshAssetService,
)
from python_backend.services.draft_service import DraftService
from python_backend.services.draft_validator import STATUS_VALID, STATUS_VALID_WITH_WARNINGS, DraftValidationService
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.obj_mesh_parser import ObjParserLimits, parse_and_validate_obj
from python_backend.services.preset_service import PresetService

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"

_SIMPLE_TRI_OBJ = (
    b"# Simple valid triangle mesh\n"
    b"o Pyramid\n"
    b"v 0.0 0.0 0.0\n"
    b"v 1.0 0.0 0.0\n"
    b"v 0.5 1.0 0.0\n"
    b"v 0.5 0.5 1.0\n"
    b"f 1 2 3\n"
    b"f 1 2 4\n"
    b"f 2 3 4\n"
    b"f 3 1 4\n"
)

_SECOND_OBJ = (
    b"# Second distinct OBJ\n"
    b"v 0.0 0.0 0.0\n"
    b"v 2.0 0.0 0.0\n"
    b"v 0.0 2.0 0.0\n"
    b"f 1 2 3\n"
)


class _OrbComponent(ComponentPlugin):
    plugin_id = "orb301.shell"

    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, Any],
    ) -> ComponentOutput:
        mesh: MeshData = build_uv_sphere(1.0, 18, 18, (0.0, 0.0, 0.0))
        return ComponentOutput(component_id="shell", meshes={"shell": mesh})


class _OrbFamily(ModelFamilyPlugin):
    family_id = "orb301"

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {"orb301.shell": _OrbComponent()}


def _build_stack(data_dir: Path) -> Dict[str, Any]:
    storage = DraftStorage(data_dir, packaged_models_dir=_PACKAGED_MODELS_DIR)
    storage.ensure_initialized()
    registry = PluginRegistry()
    registry.register_family(HumanFamilyPlugin())
    registry.register_family(_OrbFamily())
    loader = ModelLoader(_PACKAGED_MODELS_DIR, draft_storage=storage, registry=registry)
    engine = CompositionEngine(registry)
    model_service = ModelService(loader, registry)
    preset_service = PresetService(data_dir)
    draft_service = DraftService(
        loader,
        registry,
        storage,
        composition_engine=engine,
        preset_service=preset_service,
    )
    validator = DraftValidationService(
        model_service,
        registry,
        draft_storage=storage,
        preset_service=preset_service,
    )
    asset_service = MeshAssetService(model_service, draft_service, storage)
    router = APIRouter(
        model_service,
        preset_service,
        GenerationService(registry, engine),
        draft_service=draft_service,
        draft_validation_service=validator,
        mesh_asset_service=asset_service,
    )
    return {
        "storage": storage,
        "registry": registry,
        "loader": loader,
        "engine": engine,
        "model_service": model_service,
        "preset_service": preset_service,
        "draft_service": draft_service,
        "validator": validator,
        "asset_service": asset_service,
        "router": router,
    }


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _hash_gen(resp: Dict[str, Any]) -> str:
    h = hashlib.sha256()
    for cid in sorted(resp.get("components", {}).keys()):
        meshes = resp["components"][cid].get("meshes", {})
        for mname in sorted(meshes.keys()):
            h.update(f"{cid}:{mname}".encode("utf-8"))
            for field in ("positions", "normals", "uvs", "colors", "indices"):
                h.update(str(meshes[mname].get(field, "")).encode("utf-8"))
    h.update(str(resp.get("groundY", "")).encode("utf-8"))
    return h.hexdigest()


class MeshAssetStorageAndImportTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name) / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.stack = _build_stack(self.data_dir)
        self.storage: DraftStorage = self.stack["storage"]
        self.router: APIRouter = self.stack["router"]
        self.draft_service: DraftService = self.stack["draft_service"]
        self.asset_service: MeshAssetService = self.stack["asset_service"]

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _create_draft(self, name: str = "ANAT 301 Draft") -> Dict[str, Any]:
        return self.draft_service.create_draft_from_model("human", name=name)

    def test_01_valid_obj_import_manifest_creation_and_source_byte_preservation(self) -> None:
        draft = self._create_draft("ANAT 301 Valid")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]

        status, res = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": draft["modelRevision"],
                "format": "obj",
                "filename": "head_scan.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(status, 201)
        self.assertTrue(res["imported"])
        self.assertFalse(res["noOp"])
        self.assertNotEqual(res["modelRevision"], draft["modelRevision"])

        expected_sha = hashlib.sha256(_SIMPLE_TRI_OBJ).hexdigest()
        expected_id = derive_asset_id(expected_sha)
        expected_rel = canonical_blob_relative_path(expected_sha)

        asset = res["asset"]
        self.assertEqual(asset["assetId"], expected_id)
        self.assertEqual(asset["contentSha256"], expected_sha)
        self.assertEqual(asset["storagePath"], expected_rel)
        self.assertEqual(asset["originalFilename"], "head_scan.obj")
        self.assertEqual(asset["format"], "obj")
        self.assertEqual(asset["byteLength"], len(_SIMPLE_TRI_OBJ))
        self.assertEqual(asset["validationStatus"], "valid")
        self.assertEqual(asset["bindingStatus"], "unbound")
        self.assertEqual(asset["metadata"]["vertexCount"], 4)
        self.assertEqual(asset["metadata"]["faceCount"], 4)
        self.assertEqual(asset["metadata"]["triangleCount"], 4)

        # Ensure no absolute host paths leaked in API response
        serialized = str(res)
        self.assertNotIn(str(self.data_dir), serialized)

        # Blob bytes preserved verbatim on disk under canonical path
        blob_path = self.storage.resolve_draft_blob_path(draft_id, expected_sha)
        self.assertEqual(blob_path.read_bytes(), _SIMPLE_TRI_OBJ)

        # List & Get endpoints return exact committed asset
        s_list, listed = self.router.handle_get(f"/api/models/{model_id}/assets")
        self.assertEqual(s_list, 200)
        self.assertEqual(len(listed["assets"]), 1)
        self.assertEqual(listed["assets"][0]["assetId"], expected_id)

        s_get, fetched = self.router.handle_get(
            f"/api/models/{model_id}/assets/{expected_id}",
            {"includeContent": ["true"]},
        )
        self.assertEqual(s_get, 200)
        self.assertTrue(fetched["integrityVerified"])
        self.assertEqual(base64.b64decode(fetched["contentBase64"]), _SIMPLE_TRI_OBJ)

    def test_02_stable_sha256_identity_and_untrusted_filename_sanitization(self) -> None:
        draft = self._create_draft("ANAT 301 Filename Safety")
        # Spoofed traversal, Windows path, BiDi override, and reserved names
        self.assertEqual(sanitize_display_filename("../../etc/passwd.obj"), "passwd.obj")
        self.assertEqual(sanitize_display_filename("C:\\Users\\evil\\CON.obj"), "CON.obj")
        self.assertEqual(sanitize_display_filename("foo\u202ebar.obj"), "foobar.obj")
        self.assertEqual(sanitize_display_filename("   "), "unnamed.obj")

        status, res = self.router.handle_post(
            f"/api/models/{draft['modelId']}/assets/import",
            {
                "expectedModelRevision": draft["modelRevision"],
                "format": "obj",
                "filename": "..\\..\\Windows\\System32\\CON\u202e.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(status, 201)
        # Storage path is strictly SHA-256 derived, NEVER derived from filename
        self.assertTrue(res["asset"]["storagePath"].startswith("assets/blobs/sha256/"))
        self.assertTrue(res["asset"]["storagePath"].endswith(".blob"))
        self.assertNotIn("CON", res["asset"]["storagePath"])
        self.assertNotIn("..", res["asset"]["storagePath"])

        # NUL byte in filename rejected with 400
        s_nul, _ = self.router.handle_post(
            f"/api/models/{draft['modelId']}/assets/import",
            {
                "expectedModelRevision": res["modelRevision"],
                "format": "obj",
                "filename": "bad\x00name.obj",
                "contentBase64": _b64(_SECOND_OBJ),
            },
        )
        self.assertEqual(s_nul, 400)

    def test_03_obj_negative_indices_and_zero_out_of_range_rejection(self) -> None:
        neg_obj = (
            b"v 0 0 0\nv 1 0 0\nv 0 1 0\n"
            b"vt 0 0\nvt 1 0\nvt 0 1\n"
            b"vn 0 0 1\n"
            b"f -3/-3/-1 -2/-2/-1 -1/-1/-1\n"
        )
        ok = parse_and_validate_obj(neg_obj)
        self.assertTrue(ok.valid)
        self.assertEqual(ok.metadata["vertexCount"], 3)
        self.assertEqual(ok.metadata["texcoordCount"], 3)
        self.assertEqual(ok.metadata["normalCount"], 1)
        self.assertEqual(ok.metadata["faceCount"], 1)

        # Zero index rejected
        zero_res = parse_and_validate_obj(b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 0 1 2\n")
        self.assertFalse(zero_res.valid)
        self.assertEqual(zero_res.errors[0]["code"], "zero_face_index")

        # Out-of-range positive & negative indices rejected
        oor_pos = parse_and_validate_obj(b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 4\n")
        self.assertFalse(oor_pos.valid)
        self.assertEqual(oor_pos.errors[0]["code"], "face_index_out_of_range")

        oor_neg = parse_and_validate_obj(b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf -4 -2 -1\n")
        self.assertFalse(oor_neg.valid)
        self.assertEqual(oor_neg.errors[0]["code"], "face_index_out_of_range")

        # Repeated vertex index inside one face rejected
        dup_v = parse_and_validate_obj(b"v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 1 2\n")
        self.assertFalse(dup_v.valid)
        self.assertEqual(dup_v.errors[0]["code"], "duplicate_face_vertex_index")

    def test_04_polygon_triangulation_policy_and_degenerate_duplicate_handling(self) -> None:
        # Quad + Pentagon + duplicate vertex + 1 degenerate face + 1 valid face
        poly_obj = (
            b"v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nv -0.5 0.5 0\n"
            b"v 0 0 0\n"  # duplicate vertex coordinate
            b"v 2 0 0\nv 3 0 0\n"  # collinear with (1, 0, 0)
            b"f 1 2 3 4\n"       # quad -> 2 tris
            b"f 1 2 3 4 5\n"     # pentagon -> 3 tris
            b"f 2 7 8\n"         # collinear degenerate -> 1 degenerate tri
        )
        res = parse_and_validate_obj(poly_obj)
        self.assertTrue(res.valid)
        self.assertEqual(res.metadata["quadCount"], 1)
        self.assertEqual(res.metadata["ngonCount"], 1)
        self.assertEqual(res.metadata["triangleCount"], 6)
        self.assertEqual(res.metadata["degenerateFaceCount"], 1)
        self.assertEqual(res.metadata["duplicateVertexCount"], 1)
        self.assertEqual(res.metadata["triangulationPolicy"], "fan_ordered")
        self.assertTrue(any(w["code"] == "degenerate_faces_detected" for w in res.warnings))

        # 100% degenerate mesh blocked
        all_deg = parse_and_validate_obj(b"v 0 0 0\nv 1 0 0\nv 2 0 0\nf 1 2 3\n")
        self.assertFalse(all_deg.valid)
        self.assertEqual(all_deg.errors[0]["code"], "all_faces_degenerate")

    def test_05_malformed_geometry_unsupported_formats_and_forbidden_directives(self) -> None:
        draft = self._create_draft("ANAT 301 Bad Syntax")

        # Unsupported formats explicitly rejected (no false GLTF/GLB/FBX/STL claims)
        for bad_fmt in ("gltf", "glb", "fbx", "stl"):
            s, b = self.router.handle_post(
                f"/api/models/{draft['modelId']}/assets/import",
                {
                    "expectedModelRevision": draft["modelRevision"],
                    "format": bad_fmt,
                    "contentBase64": _b64(_SIMPLE_TRI_OBJ),
                },
            )
            self.assertEqual(s, 400)
            self.assertEqual(b["code"], "unsupported_asset_format")

        # Binary NUL, invalid UTF-8, line continuation, forbidden call/csh, unsupported curve/surface
        cases = [
            (b"v 0 0 0\x00\n", "binary_nul_byte_rejected"),
            (b"\xff\xfe\xfd", "invalid_utf8_encoding"),
            (b"v 0 0 \\\n0\n", "unsupported_line_continuation"),
            (b"call /etc/passwd\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "forbidden_obj_directive"),
            (b"csh rm -rf /\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "forbidden_obj_directive"),
            (b"cstype bspline\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "unsupported_obj_record"),
            (b"v 0 0 0\nv 1 0 0\n", "empty_mesh_faces"),
        ]
        for payload, expected_code in cases:
            s, body = self.router.handle_post(
                f"/api/models/{draft['modelId']}/assets/import",
                {
                    "expectedModelRevision": draft["modelRevision"],
                    "format": "obj",
                    "contentBase64": _b64(payload),
                },
            )
            self.assertEqual(s, 422, f"Expected 422 for {expected_code}, got {s}: {body}")
            self.assertEqual(body["code"], expected_code)

    def test_06_non_finite_and_extreme_coordinate_rejection(self) -> None:
        for bad_line, expected_code in (
            (b"v NaN 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "non_finite_coordinate"),
            (b"v inf 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "non_finite_coordinate"),
            (b"v -Infinity 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "non_finite_coordinate"),
            (b"v 1e9 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "coordinate_out_of_bounds"),
            (b"v 0 0 0 0.0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n", "malformed_vertex_record"),
        ):
            res = parse_and_validate_obj(bad_line)
            self.assertFalse(res.valid)
            self.assertEqual(res.errors[0]["code"], expected_code)

    def test_07_resource_budget_enforcement(self) -> None:
        # Byte budget
        res_bytes = parse_and_validate_obj(_SIMPLE_TRI_OBJ, limits=ObjParserLimits(max_bytes=16))
        self.assertFalse(res_bytes.valid)
        self.assertEqual(res_bytes.errors[0]["code"], "asset_size_exceeded")

        # Vertex budget
        res_verts = parse_and_validate_obj(_SIMPLE_TRI_OBJ, limits=ObjParserLimits(max_vertices=2))
        self.assertFalse(res_verts.valid)
        self.assertEqual(res_verts.errors[0]["code"], "vertex_budget_exceeded")

        # Face budget
        res_faces = parse_and_validate_obj(_SIMPLE_TRI_OBJ, limits=ObjParserLimits(max_faces=2))
        self.assertFalse(res_faces.valid)
        self.assertEqual(res_faces.errors[0]["code"], "face_budget_exceeded")

        # Polygon complexity budget
        pentagon = b"v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nv -1 0.5 0\nf 1 2 3 4 5\n"
        res_poly = parse_and_validate_obj(pentagon, limits=ObjParserLimits(max_face_vertices=4))
        self.assertFalse(res_poly.valid)
        self.assertEqual(res_poly.errors[0]["code"], "polygon_complexity_exceeded")

        # Service raises AssetPayloadTooLargeError -> 413
        draft = self._create_draft("ANAT 301 Oversized")
        with self.assertRaises(AssetPayloadTooLargeError):
            self.asset_service.import_mesh_asset(
                draft["modelId"],
                raw_bytes=_SIMPLE_TRI_OBJ,
                original_filename="big.obj",
                declared_format="obj",
                expected_model_revision=draft["modelRevision"],
                limits=ObjParserLimits(max_bytes=10),
            )

    def test_08_external_mtllib_usemtl_safety_never_reads_disk(self) -> None:
        mtl_obj = (
            b"mtllib ../../../../etc/passwd.mtl\n"
            b"usemtl EvilMat\n"
            b"v 0 0 0\nv 1 0 0\nv 0 1 0\n"
            b"f 1 2 3\n"
        )
        res = parse_and_validate_obj(mtl_obj)
        self.assertTrue(res.valid)
        self.assertTrue(any(w["code"] == "external_material_reference_ignored" for w in res.warnings))
        self.assertIn("mtllib:../../../../etc/passwd.mtl", res.metadata["ignoredMaterialReferences"])
        self.assertIn("usemtl:EvilMat", res.metadata["ignoredMaterialReferences"])

    def test_09_packaged_model_403_protection(self) -> None:
        _, human_det = self.router.handle_get("/api/models/human")
        s, body = self.router.handle_post(
            "/api/models/human/assets/import",
            {
                "expectedModelRevision": human_det["modelRevision"],
                "format": "obj",
                "filename": "attempt.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s, 403)
        self.assertEqual(body["code"], "read_only_model")
        self.assertFalse((_PACKAGED_MODELS_DIR / "human" / "assets.yaml").exists())

    def test_10_stale_409_revision_conflict_and_invalid_revision_400(self) -> None:
        draft = self._create_draft("ANAT 301 Stale")
        # Missing / invalid revision -> 400
        s_bad, _ = self.router.handle_post(
            f"/api/models/{draft['modelId']}/assets/import",
            {
                "expectedModelRevision": "not-a-sha",
                "format": "obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s_bad, 400)

        # Advance revision via metadata edit, then import with stale revision -> 409
        s_meta, r_meta = self.router.handle_patch(
            f"/api/models/{draft['modelId']}/metadata",
            {"expectedRevision": draft["manifestRevision"], "name": "Renamed"},
        )
        self.assertEqual(s_meta, 200)
        s_stale, stale_body = self.router.handle_post(
            f"/api/models/{draft['modelId']}/assets/import",
            {
                "expectedModelRevision": draft["modelRevision"],
                "format": "obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s_stale, 409)
        self.assertEqual(stale_body["code"], "revision_conflict")
        self.assertEqual(stale_body["currentModelRevision"], r_meta["modelRevision"])

    def test_11_concurrent_import_race_on_same_draft(self) -> None:
        draft = self._create_draft("ANAT 301 Concurrent")
        rev0 = draft["modelRevision"]

        def _do_import(raw: bytes, fname: str):
            return self.router.handle_post(
                f"/api/models/{draft['modelId']}/assets/import",
                {
                    "expectedModelRevision": rev0,
                    "format": "obj",
                    "filename": fname,
                    "contentBase64": _b64(raw),
                },
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(_do_import, _SIMPLE_TRI_OBJ, "first.obj")
            f2 = pool.submit(_do_import, _SECOND_OBJ, "second.obj")
            results = [f1.result(), f2.result()]

        statuses = sorted(s for s, _ in results)
        self.assertEqual(statuses, [201, 409])
        conflict = next(b for s, b in results if s == 409)
        self.assertEqual(conflict["code"], "revision_conflict")

    def test_12_atomic_rollback_on_injected_io_failure_and_staging_recovery(self) -> None:
        draft = self._create_draft("ANAT 301 Rollback")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]

        # First commit asset 1 cleanly
        s1, r1 = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": draft["modelRevision"],
                "format": "obj",
                "filename": "one.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s1, 201)
        rev1 = r1["modelRevision"]
        snap1 = self.storage.read_current_snapshot_id(self.storage.resolve_draft_dir(draft_id))

        # Inject I/O failure during CURRENT flip on second asset import
        with mock.patch.object(
            self.storage,
            "write_text_atomic",
            side_effect=OSError(28, "No space left on device"),
        ):
            s_fail, _ = self.router.handle_post(
                f"/api/models/{model_id}/assets/import",
                {
                    "expectedModelRevision": rev1,
                    "format": "obj",
                    "filename": "two.obj",
                    "contentBase64": _b64(_SECOND_OBJ),
                },
            )
        self.assertEqual(s_fail, 500)
        self.assertEqual(
            self.storage.read_current_snapshot_id(self.storage.resolve_draft_dir(draft_id)),
            snap1,
        )
        _, listed = self.router.handle_get(f"/api/models/{model_id}/assets")
        self.assertEqual([a["assetId"] for a in listed["assets"]], [r1["asset"]["assetId"]])

        # Simulate interrupted upload temp file in assets/.staging/ -> reported by validate, cleaned by recover_draft
        orphan = self.storage.resolve_draft_dir(draft_id) / ASSET_STAGING_REL / ".blob-interrupted.tmp"
        orphan.parent.mkdir(parents=True, exist_ok=True)
        orphan.write_bytes(b"partial")

        s_val, rep = self.router.handle_get(f"/api/models/{model_id}/validate")
        self.assertEqual(s_val, 200)
        self.assertEqual(rep["status"], STATUS_VALID_WITH_WARNINGS)
        self.assertTrue(any(w["code"] == "interrupted_staging_artifacts" for w in rep["warnings"]))

        rec = self.storage.recover_draft(draft_id)
        self.assertTrue(any(".blob-interrupted.tmp" in s for s in rec["removedStaging"]))
        self.assertFalse(orphan.exists())
        # Committed blob MUST remain untouched after recover_draft()
        s_get, fetched = self.router.handle_get(
            f"/api/models/{model_id}/assets/{r1['asset']['assetId']}",
            {"includeContent": ["true"]},
        )
        self.assertEqual(s_get, 200)
        self.assertEqual(base64.b64decode(fetched["contentBase64"]), _SIMPLE_TRI_OBJ)

    def test_13_cold_restart_and_verified_asset_retrieval(self) -> None:
        draft = self._create_draft("ANAT 301 Cold Restart")
        s1, r1 = self.router.handle_post(
            f"/api/models/{draft['modelId']}/assets/import",
            {
                "expectedModelRevision": draft["modelRevision"],
                "format": "obj",
                "filename": "persisted.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s1, 201)
        asset_id = r1["asset"]["assetId"]

        # Build completely fresh backend stack (cold restart)
        fresh = _build_stack(self.data_dir)
        s_list, listed = fresh["router"].handle_get(f"/api/models/{draft['modelId']}/assets")
        self.assertEqual(s_list, 200)
        self.assertEqual(len(listed["assets"]), 1)
        self.assertEqual(listed["assets"][0]["assetId"], asset_id)

        s_get, fetched = fresh["router"].handle_get(
            f"/api/models/{draft['modelId']}/assets/{asset_id}",
            {"includeContent": ["true"]},
        )
        self.assertEqual(s_get, 200)
        self.assertTrue(fetched["integrityVerified"])
        self.assertEqual(base64.b64decode(fetched["contentBase64"]), _SIMPLE_TRI_OBJ)

    def test_14_historical_snapshot_reproducibility_and_blob_retention(self) -> None:
        draft = self._create_draft("ANAT 301 Retention")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]

        s1, r1 = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": draft["modelRevision"],
                "format": "obj",
                "filename": "first.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s1, 201)
        sha1 = r1["asset"]["contentSha256"]

        # Subsequent commits (metadata + second asset) must retain first blob without redundant copies
        s_meta, r_meta = self.router.handle_patch(
            f"/api/models/{model_id}/metadata",
            {"expectedRevision": r1["manifestRevision"], "name": "Retention Updated"},
        )
        self.assertEqual(s_meta, 200)

        s2, r2 = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": r_meta["modelRevision"],
                "format": "obj",
                "filename": "second.obj",
                "contentBase64": _b64(_SECOND_OBJ),
            },
        )
        self.assertEqual(s2, 201)
        sha2 = r2["asset"]["contentSha256"]

        # Both immutable blobs exist once under assets/blobs/sha256/ and verify cleanly
        self.assertEqual(self.storage.read_verified_draft_blob(draft_id, sha1), _SIMPLE_TRI_OBJ)
        self.assertEqual(self.storage.read_verified_draft_blob(draft_id, sha2), _SECOND_OBJ)

        s_list, listed = self.router.handle_get(f"/api/models/{model_id}/assets")
        self.assertEqual(s_list, 200)
        self.assertEqual(
            {a["assetId"] for a in listed["assets"]},
            {r1["asset"]["assetId"], r2["asset"]["assetId"]},
        )

    def test_15_corruption_detection_hash_conflict_and_no_auto_repair(self) -> None:
        draft = self._create_draft("ANAT 301 Corruption")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]

        s1, r1 = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": draft["modelRevision"],
                "format": "obj",
                "filename": "fragile.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s1, 201)
        sha1 = r1["asset"]["contentSha256"]
        asset_id = r1["asset"]["assetId"]
        blob_path = self.storage.resolve_draft_blob_path(draft_id, sha1)

        # Corrupt committed blob bytes on disk externally
        corrupted = b"CORRUPTED_BYTES" + _SIMPLE_TRI_OBJ[15:]
        blob_path.write_bytes(corrupted)

        # Read MUST fail closed (500 asset_integrity_error) and NOT overwrite/repair disk
        s_get, err_get = self.router.handle_get(f"/api/models/{model_id}/assets/{asset_id}")
        self.assertEqual(s_get, 500)
        self.assertEqual(err_get["code"], "asset_integrity_error")
        self.assertEqual(blob_path.read_bytes(), corrupted)

        # Re-importing original bytes against corrupted blob path MUST fail closed (409) without overwriting!
        s_re, err_re = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": r1["modelRevision"],
                "format": "obj",
                "filename": "fragile.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s_re, 409)
        self.assertEqual(err_re["code"], "asset_integrity_error")
        self.assertEqual(blob_path.read_bytes(), corrupted)

    def test_16_duplicate_noop_reimport_creates_zero_snapshots(self) -> None:
        draft = self._create_draft("ANAT 301 Duplicate NoOp")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]

        s1, r1 = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": draft["modelRevision"],
                "format": "obj",
                "filename": "orig.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s1, 201)
        snap1 = self.storage.read_current_snapshot_id(self.storage.resolve_draft_dir(draft_id))

        # Re-import identical bytes -> 200 noOp, same revision, same snapshot
        s2, r2 = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": r1["modelRevision"],
                "format": "obj",
                "filename": "renamed_copy.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s2, 200)
        self.assertTrue(r2["noOp"])
        self.assertTrue(r2["alreadyImported"])
        self.assertFalse(r2["imported"])
        self.assertEqual(r2["modelRevision"], r1["modelRevision"])
        self.assertEqual(
            self.storage.read_current_snapshot_id(self.storage.resolve_draft_dir(draft_id)),
            snap1,
        )

    def test_17_geometry_config_revision_and_cache_invariance(self) -> None:
        draft = self._create_draft("ANAT 301 Cache Invariance")
        model_id = draft["modelId"]

        # Warm procedural geometry cache & record baseline fingerprint
        _, gen1 = self.router.handle_post(
            f"/api/models/{model_id}/generate", {"resolution": "low", "includeBody": True}
        )
        hash1 = _hash_gen(gen1)
        _, det1 = self.router.handle_get(f"/api/models/{model_id}")
        geom_rev1 = det1["geometryConfigRevision"]

        # Import unbound OBJ asset -> modelRevision advances, geometryConfigRevision UNCHANGED
        s_imp, r_imp = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": det1["modelRevision"],
                "format": "obj",
                "filename": "unbound_ref.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s_imp, 201)
        self.assertNotEqual(r_imp["modelRevision"], det1["modelRevision"])
        self.assertEqual(r_imp["geometryConfigRevision"], geom_rev1)

        # Procedural generation hits 100% warm cache and produces identical geometry
        _, gen2 = self.router.handle_post(
            f"/api/models/{model_id}/generate", {"resolution": "low", "includeBody": True}
        )
        self.assertEqual(gen2["cacheMisses"], [])
        self.assertEqual(_hash_gen(gen2), hash1)

    def test_18_cross_draft_isolation_traversal_and_corrupt_manifest_catalog_isolation(self) -> None:
        d_a = self._create_draft("ANAT 301 Draft A")
        d_b = self._create_draft("ANAT 301 Draft B")
        d_c = self._create_draft("ANAT 301 Draft C Corrupt")

        s_a, r_a = self.router.handle_post(
            f"/api/models/{d_a['modelId']}/assets/import",
            {
                "expectedModelRevision": d_a["modelRevision"],
                "format": "obj",
                "filename": "secret_a.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s_a, 201)
        asset_a = r_a["asset"]["assetId"]

        # Cross-draft read from Draft B MUST return 404
        s_cross, b_cross = self.router.handle_get(f"/api/models/{d_b['modelId']}/assets/{asset_a}")
        self.assertEqual(s_cross, 404)
        self.assertEqual(b_cross["code"], "asset_not_found")

        # Traversal asset ID rejected with 400
        s_trav, _ = self.router.handle_get(f"/api/models/{d_a['modelId']}/assets/..%2Fmanifest.yaml")
        self.assertEqual(s_trav, 400)

        # Deterministic symlink-escape protection check (works on Windows without OS symlink privilege)
        sha_a = r_a["asset"]["contentSha256"]
        blob_a = self.storage.resolve_draft_blob_path(d_a["draftId"], sha_a)
        orig_islink = os.path.islink
        with mock.patch("os.path.islink", side_effect=lambda p: True if Path(p) == blob_a else orig_islink(p)):
            with self.assertRaises((AssetIntegrityError, Exception)):
                self.storage.read_verified_draft_blob(d_a["draftId"], sha_a)

        # Corrupt assets.yaml in Draft C isolates Draft C in catalog errors without breaking Draft A or human
        c_dir = self.storage.resolve_draft_content_dir(self.storage.resolve_draft_dir(d_c["draftId"]))
        (c_dir / "assets.yaml").write_text(
            "schema_version: '1.0'\nassets:\n  bad_id:\n    assetId: bad_id\n",
            encoding="utf-8",
        )
        s_cat, cat = self.router.handle_get("/api/models")
        self.assertEqual(s_cat, 200)
        ids = {m["modelId"] for m in cat["models"]}
        self.assertIn("human", ids)
        self.assertIn(d_a["modelId"], ids)
        self.assertIn(d_b["modelId"], ids)
        self.assertNotIn(d_c["modelId"], ids)
        self.assertTrue(any(e["modelId"] == d_c["draftId"] for e in cat["errors"]))

    def test_19_non_human_plugin_compatibility(self) -> None:
        orb_id = "orb301_draft"
        orb_dir = self.storage.drafts_dir / orb_id
        (orb_dir / "components").mkdir(parents=True, exist_ok=True)
        (orb_dir / "manifest.yaml").write_text(
            dump_yaml(
                {
                    "schema_version": "1.0",
                    "draft_id": orb_id,
                    "model_id": orb_id,
                    "model_version": "0.1.0",
                    "family": "orb301",
                    "label": "Orb 301 Draft",
                    "description": "Synthetic non-human draft",
                    "plugin": "orb301",
                    "status": "draft",
                    "origin": "user-defined",
                    "created_at": "2026-12-30T00:00:00Z",
                    "updated_at": "2026-12-30T00:00:00Z",
                    "resolutions": {"low": {"segs": 18}},
                    "modes": [],
                    "components": ["components/shell.yaml"],
                }
            ),
            encoding="utf-8",
        )
        (orb_dir / "parameters.yaml").write_text(
            dump_yaml(
                {
                    "schema_version": "1.0",
                    "categories": [{"id": "shape", "label": "Shape", "mode": "face", "order": 1}],
                    "parameters": {
                        "radius": {
                            "type": "float",
                            "label": "Radius",
                            "category": "shape",
                            "group": "face",
                            "order": 1,
                            "default": 1.0,
                            "min": 0.2,
                            "max": 3.0,
                            "step": 0.05,
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        (orb_dir / "components" / "shell.yaml").write_text(
            dump_yaml(
                {
                    "id": "shell",
                    "label": "Shell",
                    "plugin": "orb301.shell",
                    "optional": False,
                    "defaultEnabled": True,
                    "dependencies": [],
                    "parameterGroups": ["face"],
                    "meshes": ["shell"],
                }
            ),
            encoding="utf-8",
        )

        _, det = self.router.handle_get(f"/api/models/{orb_id}")
        s_imp, r_imp = self.router.handle_post(
            f"/api/models/{orb_id}/assets/import",
            {
                "expectedModelRevision": det["modelRevision"],
                "format": "obj",
                "filename": "orb_ref.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s_imp, 201)
        s_val, rep = self.router.handle_get(f"/api/models/{orb_id}/validate")
        self.assertEqual(s_val, 200)
        self.assertEqual(rep["status"], STATUS_VALID)

    def test_20_existing_draft_lifecycle_and_export_compatibility(self) -> None:
        draft = self._create_draft("ANAT 301 Lifecycle Compat")
        model_id = draft["modelId"]

        # Import asset, then edit config, validate, save preset, and export OBJ/MTL
        s_imp, r_imp = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": draft["modelRevision"],
                "format": "obj",
                "filename": "compat.obj",
                "contentBase64": _b64(_SIMPLE_TRI_OBJ),
            },
        )
        self.assertEqual(s_imp, 201)

        s_cfg, r_cfg = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": r_imp["modelRevision"],
                "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.16}}},
            },
        )
        self.assertEqual(s_cfg, 200)

        s_val, rep = self.router.handle_get(f"/api/models/{model_id}/validate")
        self.assertEqual(s_val, 200)
        self.assertEqual(rep["status"], STATUS_VALID)

        # Asset remains accessible after subsequent configuration snapshot commit
        s_get, fetched = self.router.handle_get(
            f"/api/models/{model_id}/assets/{r_imp['asset']['assetId']}"
        )
        self.assertEqual(s_get, 200)
        self.assertTrue(fetched["integrityVerified"])

        s_exp, exp = self.router.handle_post(
            f"/api/models/{model_id}/export/obj",
            {"resolution": "low", "includeBody": True, "includeMtl": True},
        )
        self.assertEqual(s_exp, 200)
        self.assertIn("o Head_Neck", exp["objContent"])
        self.assertIn("newmtl Skin_Sculpt", exp["mtlContent"])


if __name__ == "__main__":
    unittest.main()
