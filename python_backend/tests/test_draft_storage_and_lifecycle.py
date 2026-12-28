"""Tests for ANAT-221: Draft Model Storage and Lifecycle.

Covers:
1. Draft storage directory initialization and atomic staging/writes.
2. Draft metadata & lifecycle status validation (strict 'draft', timestamps, versions, origin).
3. Draft discovery (single and multiple drafts across families).
4. Packaged vs user-defined origin detection.
5. Sculpt filtering (?publishedOnly=true) vs Developer visibility (/api/models & /api/models/{id}).
6. Duplicate model IDs (colliding with packaged models or other drafts).
7. Invalid, incomplete, or corrupt drafts isolated cleanly without crashing discovery.
8. Missing/unavailable family & component plugins.
9. Unsafe identifiers and path traversal prevention.
10. Symlink escape attempts (draft dir, manifest, component files, drafts root).
11. Permission and filesystem error resilience.
12. Strict isolation from packaged data/models/.
13. Full catalog API compatibility over live HTTP.
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Optional, Tuple
from unittest.mock import patch

from python_backend.api.router import APIRouter
from python_backend.models.base import ComponentOutput, ComponentPlugin, GenerationOptions, ModelFamilyPlugin
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import (
    DraftStorage,
    DraftStorageError,
    PathEscapeError,
    UnsafeIdentifierError,
    validate_iso_timestamp,
    validate_model_version,
    validate_safe_identifier,
)
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.model_schema import ORIGIN_PACKAGED, ORIGIN_USER_DEFINED
from python_backend.schemas.parameter_schema import SchemaValidationError
from python_backend.server import AnatomiaHTTPServer, build_default_router
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService

ROOT = Path(__file__).resolve().parent.parent.parent
PACKAGED_MODELS_DIR = ROOT / "data" / "models"


class _DraftTestComponent(ComponentPlugin):
    def __init__(self, plugin_id: str) -> None:
        self.plugin_id = plugin_id

    def generate(
        self,
        model: Any,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Any,
    ) -> ComponentOutput:
        return ComponentOutput(component_id="core")


class _DraftTestFamily(ModelFamilyPlugin):
    def __init__(self, family_id: str, component_plugin_id: str) -> None:
        self.family_id = family_id
        self._comp = _DraftTestComponent(component_plugin_id)

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {self._comp.plugin_id: self._comp}


def _write_draft_dir(
    drafts_dir: Path,
    dir_name: str,
    *,
    draft_id: Optional[str] = None,
    model_id: Optional[str] = None,
    version: str = "0.1.0",
    label: Optional[str] = "Custom Draft",
    description: str = "User-created synthetic model draft.",
    plugin: str = "synth",
    component_plugin: str = "synth.core",
    status: Optional[str] = "draft",
    origin: Optional[str] = ORIGIN_USER_DEFINED,
    created_at: Optional[str] = "2026-12-28T10:00:00Z",
    updated_at: Optional[str] = "2026-12-28T12:30:00Z",
    component_ref: str = "components/core.yaml",
    include_parameters: bool = True,
    anatomy_yaml: Optional[str] = None,
) -> Path:
    did = dir_name if draft_id is None else draft_id
    mid = dir_name if model_id is None else model_id
    mdir = drafts_dir / dir_name
    (mdir / "components").mkdir(parents=True, exist_ok=True)

    manifest_lines = [
        'schema_version: "1.0"',
        f"model_id: {mid}",
        f'model_version: "{version}"',
        f"family: {plugin}",
        f"description: {description}",
        f"plugin: {plugin}",
    ]
    if did is not None:
        manifest_lines.append(f"draft_id: {did}")
    if label is not None:
        manifest_lines.append(f"label: {label}")
    if status is not None:
        manifest_lines.append(f"status: {status}")
    if origin is not None:
        manifest_lines.append(f"origin: {origin}")
    if created_at is not None:
        manifest_lines.append(f'created_at: "{created_at}"')
    if updated_at is not None:
        manifest_lines.append(f'updated_at: "{updated_at}"')

    manifest_lines.extend(
        [
            "components:",
            f"  - {component_ref}",
            "resolutions:",
            "  low: {segs: 8}",
            "modes:",
            "  - {id: shape, label: Shape}",
            "capabilities: {fullBody: false, exportObj: true}",
        ]
    )
    (mdir / "manifest.yaml").write_text("\n".join(manifest_lines) + "\n", encoding="utf-8")

    if include_parameters:
        (mdir / "parameters.yaml").write_text(
            'schema_version: "1.0"\n'
            "categories:\n  - {id: main, label: Main, group: shape, order: 0, component: core}\n"
            "parameters:\n"
            "  scale: {type: float, scope: component, group: shape, component: core, category: main, "
            "order: 0, label: Scale, default: 1.0, min: 0.5, max: 2.0, step: 0.1}\n",
            encoding="utf-8",
        )

    if component_ref == "components/core.yaml":
        (mdir / "components" / "core.yaml").write_text(
            'schema_version: "1.0"\n'
            "id: core\n"
            "label: Core\n"
            f"plugin: {component_plugin}\n"
            "defaultEnabled: true\n"
            "meshes: [shell]\n",
            encoding="utf-8",
        )

    if anatomy_yaml is not None:
        (mdir / "anatomy.yaml").write_text(anatomy_yaml, encoding="utf-8")

    return mdir


class DraftStorageAndLifecycleTests(unittest.TestCase):
    def test_1_storage_initialization_atomic_writes_and_staging_visibility(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "user_data"
            storage = DraftStorage(data_dir, packaged_models_dir=PACKAGED_MODELS_DIR)

            drafts_dir = storage.ensure_initialized()
            self.assertEqual(drafts_dir, (data_dir / "models" / "drafts").resolve())
            self.assertTrue(drafts_dir.is_dir())

            # Atomic file writes stay inside drafts_dir and leave no leftover .tmp files
            target = storage.resolve_draft_file("draft_atomic", "notes.txt")
            storage.write_text_atomic(target, "hello draft\n")
            self.assertEqual(target.read_text(encoding="utf-8"), "hello draft\n")
            leftovers = [p.name for p in target.parent.iterdir() if p.name.endswith(".tmp")]
            self.assertEqual(leftovers, [])

            # Atomic staging hides in-progress directory and rolls back on error
            def _failing_stage(stage_dir: Path) -> None:
                (stage_dir / "manifest.yaml").write_text("schema_version: '1.0'\n", encoding="utf-8")
                # While staging, discovery must not see the hidden staging directory
                entries, errors = storage.list_draft_entries()
                self.assertEqual([eid for eid, _ in entries], [])
                self.assertFalse(any("staging" in e["modelId"] for e in errors))
                raise RuntimeError("simulated interrupted write")

            with self.assertRaises(RuntimeError):
                storage.stage_draft_directory("partial_draft", _failing_stage)

            self.assertFalse((drafts_dir / "partial_draft").exists())
            self.assertEqual([p for p in drafts_dir.iterdir() if p.name.startswith(".staging-")], [])

            # Successful staging commits atomically
            def _valid_stage(stage_dir: Path) -> None:
                (stage_dir / "manifest.yaml").write_text('schema_version: "1.0"\n', encoding="utf-8")

            committed = storage.stage_draft_directory("staged_ok", _valid_stage)
            self.assertTrue((committed / "manifest.yaml").is_file())
            entries, _ = storage.list_draft_entries()
            self.assertIn("staged_ok", [eid for eid, _ in entries])

    def test_2_draft_metadata_and_lifecycle_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "user_data"
            storage = DraftStorage(data_dir, packaged_models_dir=PACKAGED_MODELS_DIR)
            drafts_dir = storage.ensure_initialized()
            loader = ModelLoader(PACKAGED_MODELS_DIR, draft_storage=storage)

            # Valid draft loads cleanly with full identity & timestamp metadata
            _write_draft_dir(
                drafts_dir,
                "draft_valid",
                model_id="custom_figure_draft",
                version="0.2.0-draft.1",
                label="Custom Figure Study",
            )
            loaded = loader.load("draft_valid")
            self.assertEqual(loaded.draft_id, "draft_valid")
            self.assertEqual(loaded.model_id, "custom_figure_draft")
            self.assertEqual(loaded.model_version, "0.2.0-draft.1")
            self.assertEqual(loaded.status, "draft")
            self.assertEqual(loaded.origin, ORIGIN_USER_DEFINED)
            self.assertEqual(loaded.created_at, "2026-12-28T10:00:00Z")
            self.assertEqual(loaded.updated_at, "2026-12-28T12:30:00Z")

            # Draft lookup also resolves by declared model_id
            loaded_by_model_id = loader.load("custom_figure_draft")
            self.assertEqual(loaded_by_model_id.draft_id, "draft_valid")

            # Drafts MUST explicitly have status: draft (never auto-published or deprecated)
            _write_draft_dir(drafts_dir, "draft_published", status="published")
            with self.assertRaises(SchemaValidationError):
                loader.load("draft_published")

            _write_draft_dir(drafts_dir, "draft_deprecated", status="deprecated")
            with self.assertRaises(SchemaValidationError):
                loader.load("draft_deprecated")

            _write_draft_dir(drafts_dir, "draft_no_status", status=None)
            with self.assertRaises(SchemaValidationError):
                loader.load("draft_no_status")

            # Spoofed origin: packaged inside user drafts dir is rejected
            _write_draft_dir(drafts_dir, "draft_spoof_origin", origin=ORIGIN_PACKAGED)
            with self.assertRaises(SchemaValidationError):
                loader.load("draft_spoof_origin")

            # Mismatched draft_id vs directory name is rejected
            _write_draft_dir(drafts_dir, "draft_mismatch", draft_id="other_id")
            with self.assertRaises(SchemaValidationError):
                loader.load("draft_mismatch")

            # Invalid timestamps, invalid version, missing label, invalid derived metric expressions rejected
            _write_draft_dir(drafts_dir, "draft_bad_ts", created_at="not-a-date")
            with self.assertRaises(SchemaValidationError):
                loader.load("draft_bad_ts")

            _write_draft_dir(drafts_dir, "draft_naive_ts", updated_at="2026-12-28T12:00:00")
            with self.assertRaises(SchemaValidationError):
                loader.load("draft_naive_ts")

            _write_draft_dir(drafts_dir, "draft_bad_ver", version="vNext")
            with self.assertRaises(SchemaValidationError):
                loader.load("draft_bad_ver")

            _write_draft_dir(drafts_dir, "draft_no_label", label="")
            with self.assertRaises(SchemaValidationError):
                loader.load("draft_no_label")

            _write_draft_dir(
                drafts_dir,
                "draft_bad_expr",
                anatomy_yaml='schema_version: "1.0"\nderivedHeadMetrics:\n  bad: "unknownParam * 2"\n',
            )
            with self.assertRaises(SchemaValidationError):
                loader.load("draft_bad_expr")

    def test_3_multi_draft_discovery_origin_sculpt_filtering_and_developer_visibility(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "user_data"
            storage = DraftStorage(data_dir, packaged_models_dir=PACKAGED_MODELS_DIR)
            drafts_dir = storage.ensure_initialized()

            # Multiple valid drafts across distinct model families
            _write_draft_dir(
                drafts_dir,
                "draft_orb_v1",
                model_id="orb_study",
                version="0.1.0",
                label="Orb Study Draft",
                plugin="orb",
                component_plugin="orb.core",
            )
            _write_draft_dir(
                drafts_dir,
                "draft_mech_v1",
                model_id="mech_study",
                version="0.3.0",
                label="Mech Study Draft",
                plugin="mech",
                component_plugin="mech.core",
            )

            loader = ModelLoader(PACKAGED_MODELS_DIR, draft_storage=storage)
            registry = PluginRegistry()
            registry.register_family(HumanFamilyPlugin())
            registry.register_family(_DraftTestFamily("orb", "orb.core"))
            registry.register_family(_DraftTestFamily("mech", "mech.core"))
            svc = ModelService(loader, registry)

            # Full catalog (Developer Mode): includes packaged human + both drafts
            full = svc.list_catalog()
            self.assertEqual(full["errors"], [])
            by_id = {m["modelId"]: m for m in full["models"]}
            self.assertEqual(set(by_id.keys()), {"human", "orb_study", "mech_study"})

            # Origin metadata distinguishes packaged vs user-defined
            self.assertEqual(by_id["human"]["origin"], ORIGIN_PACKAGED)
            self.assertEqual(by_id["human"]["status"], "published")
            self.assertNotIn("draftId", by_id["human"])

            self.assertEqual(by_id["orb_study"]["origin"], ORIGIN_USER_DEFINED)
            self.assertEqual(by_id["orb_study"]["status"], "draft")
            self.assertEqual(by_id["orb_study"]["draftId"], "draft_orb_v1")
            self.assertEqual(by_id["orb_study"]["createdAt"], "2026-12-28T10:00:00Z")
            self.assertEqual(by_id["orb_study"]["updatedAt"], "2026-12-28T12:30:00Z")

            self.assertEqual(by_id["mech_study"]["origin"], ORIGIN_USER_DEFINED)
            self.assertEqual(by_id["mech_study"]["status"], "draft")
            self.assertEqual(by_id["mech_study"]["draftId"], "draft_mech_v1")

            # Sculpt Mode (publishedOnly=True): excludes all drafts, keeps packaged human
            sculpt_catalog = svc.list_catalog(published_only=True)
            self.assertEqual([m["modelId"] for m in sculpt_catalog["models"]], ["human"])
            self.assertEqual([m["modelId"] for m in svc.list_published_models()], ["human"])

            # Draft-only status filter returns only user drafts
            draft_only = svc.list_models(status="draft")
            self.assertEqual([m["modelId"] for m in draft_only], ["mech_study", "orb_study"])

            # Developer Mode inspection detail works for drafts without modifying ModelInspector
            detail = svc.get_model_detail("orb_study")
            self.assertEqual(detail["modelId"], "orb_study")
            self.assertEqual(detail["origin"], ORIGIN_USER_DEFINED)
            self.assertEqual(detail["status"], "draft")
            self.assertEqual(detail["draftId"], "draft_orb_v1")
            self.assertEqual(len(detail["components"]), 1)
            self.assertEqual(len(detail["parameters"]), 1)

    def test_4_duplicates_invalid_incomplete_and_unavailable_plugins_isolated(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "user_data"
            storage = DraftStorage(data_dir, packaged_models_dir=PACKAGED_MODELS_DIR)
            drafts_dir = storage.ensure_initialized()

            # 1. Valid draft
            _write_draft_dir(
                drafts_dir,
                "a_valid_draft",
                model_id="valid_draft_model",
                plugin="orb",
                component_plugin="orb.core",
            )
            # 2. Draft attempting to collide with packaged 'human'
            _write_draft_dir(
                drafts_dir,
                "b_human_shadow",
                model_id="human",
                plugin="orb",
                component_plugin="orb.core",
            )
            # 3. Second draft colliding with a_valid_draft's model_id
            _write_draft_dir(
                drafts_dir,
                "c_dup_valid",
                model_id="valid_draft_model",
                plugin="orb",
                component_plugin="orb.core",
            )
            # 4. Incomplete draft (directory with no manifest.yaml)
            (drafts_dir / "d_incomplete_no_manifest").mkdir()
            # 5. Corrupt draft (missing parameters.yaml)
            _write_draft_dir(
                drafts_dir,
                "e_missing_params",
                plugin="orb",
                component_plugin="orb.core",
                include_parameters=False,
            )
            # 6. Draft with unavailable family plugin
            _write_draft_dir(
                drafts_dir,
                "f_missing_plugin",
                plugin="unregistered_family",
                component_plugin="unregistered.core",
            )
            # 7. Draft with valid family plugin but unavailable component plugin
            _write_draft_dir(
                drafts_dir,
                "g_missing_comp_plugin",
                plugin="orb",
                component_plugin="orb.nonexistent",
            )
            # 8. Hidden staging directory (must be completely invisible, not even an error)
            staging = drafts_dir / ".staging-in-progress.tmp"
            staging.mkdir()

            loader = ModelLoader(PACKAGED_MODELS_DIR, draft_storage=storage)
            registry = PluginRegistry()
            registry.register_family(HumanFamilyPlugin())
            registry.register_family(_DraftTestFamily("orb", "orb.core"))
            svc = ModelService(loader, registry)

            catalog = svc.list_catalog()
            self.assertEqual([m["modelId"] for m in catalog["models"]], ["human", "valid_draft_model"])

            # Packaged human MUST still load packaged version (never shadowed by b_human_shadow)
            human_loaded = svc.get_model("human")
            self.assertEqual(human_loaded.origin, ORIGIN_PACKAGED)
            self.assertEqual(human_loaded.status, "published")

            err_by_id = {e["modelId"]: e for e in catalog["errors"]}
            self.assertEqual(err_by_id["b_human_shadow"]["code"], "duplicate_model_id")
            self.assertEqual(err_by_id["c_dup_valid"]["code"], "duplicate_model_id")
            self.assertEqual(err_by_id["d_incomplete_no_manifest"]["code"], "invalid_model")
            self.assertEqual(err_by_id["e_missing_params"]["code"], "invalid_model")
            self.assertEqual(err_by_id["f_missing_plugin"]["code"], "plugin_unavailable")
            self.assertEqual(err_by_id["g_missing_comp_plugin"]["code"], "plugin_unavailable")
            self.assertNotIn(".staging-in-progress.tmp", err_by_id)

            # All draft errors are tagged with user-defined origin
            for key in (
                "b_human_shadow",
                "c_dup_valid",
                "d_incomplete_no_manifest",
                "e_missing_params",
                "f_missing_plugin",
                "g_missing_comp_plugin",
            ):
                self.assertEqual(err_by_id[key]["origin"], ORIGIN_USER_DEFINED)

    def test_5_unsafe_identifiers_path_traversal_and_packaged_isolation(self) -> None:
        for bad_id in (
            "",
            " ",
            "../escape",
            "..\\escape",
            "a/b",
            "a\\b",
            ".hidden",
            "-leadingdash",
            "draft with space",
            "draft\x00null",
            "CON",
            "nul",
            "a" * 65,
        ):
            with self.assertRaises(UnsafeIdentifierError, msg=f"Should reject unsafe id {bad_id!r}"):
                validate_safe_identifier(bad_id)

        with self.assertRaises(DraftStorageError):
            validate_model_version("not-semver")
        with self.assertRaises(DraftStorageError):
            validate_iso_timestamp("2026-13-45T99:99:99Z", "created_at")

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "user_data"
            packaged_copy = tmp_path / "packaged_models"
            packaged_copy.mkdir()

            # Overlapping draft storage and packaged models directory is forbidden
            with self.assertRaises(DraftStorageError):
                DraftStorage(data_dir, packaged_models_dir=data_dir / "models" / "drafts")
            with self.assertRaises(DraftStorageError):
                DraftStorage(data_dir, packaged_models_dir=data_dir)

            storage = DraftStorage(data_dir, packaged_models_dir=packaged_copy)
            drafts_dir = storage.ensure_initialized()

            # Refuses writing into packaged models directory
            with self.assertRaises(PathEscapeError):
                storage.write_text_atomic(packaged_copy / "human" / "manifest.yaml", "overwrite attempt")

            # Refuses path traversal via relative draft file resolution
            with self.assertRaises(PathEscapeError):
                storage.resolve_draft_file("safe_draft", "../../escape.yaml")
            with self.assertRaises(PathEscapeError):
                storage.resolve_draft_file("safe_draft", "/etc/passwd")

            # Refuses component path traversal inside manifest.yaml
            outside_comp = tmp_path / "outside_comp.yaml"
            outside_comp.write_text(
                'schema_version: "1.0"\nid: core\nlabel: Core\nplugin: orb.core\ndefaultEnabled: true\n',
                encoding="utf-8",
            )
            _write_draft_dir(
                drafts_dir,
                "traversal_draft",
                plugin="orb",
                component_plugin="orb.core",
                component_ref="../../../outside_comp.yaml",
            )
            loader = ModelLoader(PACKAGED_MODELS_DIR, draft_storage=storage)
            with self.assertRaises(SchemaValidationError):
                loader.load("traversal_draft")

            # Production data/models/ remains untouched (only 'human')
            self.assertEqual(sorted(p.name for p in PACKAGED_MODELS_DIR.iterdir()), ["human"])

    def test_6_symlink_escape_attempts_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            outside_dir = tmp_path / "outside"
            outside_dir.mkdir()
            outside_draft = _write_draft_dir(
                outside_dir,
                "escaped_model",
                plugin="orb",
                component_plugin="orb.core",
            )
            outside_secret = outside_dir / "secret.yaml"
            outside_secret.write_text("schema_version: '1.0'\n", encoding="utf-8")

            data_dir = tmp_path / "user_data"
            storage = DraftStorage(data_dir, packaged_models_dir=PACKAGED_MODELS_DIR)
            drafts_dir = storage.ensure_initialized()

            # 1. Symlinked draft directory escaping drafts_dir
            symlink_draft = drafts_dir / "symlink_escape"
            try:
                os.symlink(outside_draft, symlink_draft, target_is_directory=True)
            except OSError:
                self.skipTest("OS does not permit creating symlinks in this test environment.")

            # 2. Draft with symlinked manifest.yaml pointing outside
            bad_manifest_dir = drafts_dir / "symlink_manifest"
            bad_manifest_dir.mkdir()
            os.symlink(outside_draft / "manifest.yaml", bad_manifest_dir / "manifest.yaml")

            # 3. Draft with symlinked component file pointing outside
            comp_link_dir = _write_draft_dir(
                drafts_dir,
                "symlink_component",
                plugin="orb",
                component_plugin="orb.core",
            )
            (comp_link_dir / "components" / "core.yaml").unlink()
            os.symlink(outside_draft / "components" / "core.yaml", comp_link_dir / "components" / "core.yaml")

            loader = ModelLoader(PACKAGED_MODELS_DIR, draft_storage=storage)
            registry = PluginRegistry()
            registry.register_family(HumanFamilyPlugin())
            registry.register_family(_DraftTestFamily("orb", "orb.core"))
            svc = ModelService(loader, registry)

            catalog = svc.list_catalog()
            self.assertEqual([m["modelId"] for m in catalog["models"]], ["human"])
            err_by_id = {e["modelId"]: e for e in catalog["errors"]}
            self.assertEqual(err_by_id["symlink_escape"]["code"], "invalid_model")
            self.assertEqual(err_by_id["symlink_manifest"]["code"], "invalid_model")
            self.assertEqual(err_by_id["symlink_component"]["code"], "invalid_model")

            # Direct load of symlinked draft directory or symlinked component fails cleanly
            with self.assertRaises(PathEscapeError):
                storage.resolve_draft_dir("symlink_escape")
            with self.assertRaises(SchemaValidationError):
                loader.load("symlink_component")

            # Symlinked drafts root itself is rejected safely during discovery
            data_dir2 = tmp_path / "user_data_symlink_root"
            (data_dir2 / "models").mkdir(parents=True)
            os.symlink(outside_dir, data_dir2 / "models" / "drafts", target_is_directory=True)
            storage2 = DraftStorage(data_dir2, packaged_models_dir=PACKAGED_MODELS_DIR)
            entries2, errors2 = storage2.list_draft_entries()
            self.assertEqual(entries2, [])
            self.assertEqual(len(errors2), 1)
            self.assertEqual(errors2[0]["code"], "storage_error")

    def test_7_permission_and_filesystem_errors_handled_gracefully(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "user_data"
            storage = DraftStorage(data_dir, packaged_models_dir=PACKAGED_MODELS_DIR)
            drafts_dir = storage.ensure_initialized()

            _write_draft_dir(
                drafts_dir,
                "good_draft",
                plugin="orb",
                component_plugin="orb.core",
            )
            _write_draft_dir(
                drafts_dir,
                "locked_draft",
                plugin="orb",
                component_plugin="orb.core",
            )

            loader = ModelLoader(PACKAGED_MODELS_DIR, draft_storage=storage)
            registry = PluginRegistry()
            registry.register_family(HumanFamilyPlugin())
            registry.register_family(_DraftTestFamily("orb", "orb.core"))
            svc = ModelService(loader, registry)

            # Simulate PermissionError when reading locked_draft (works reliably even as root)
            real_iterdir = Path.iterdir

            def _guarded_iterdir(self_path: Path):
                if self_path.name == "locked_draft":
                    raise PermissionError("Permission denied: locked_draft")
                return real_iterdir(self_path)

            with patch.object(Path, "iterdir", _guarded_iterdir):
                catalog = svc.list_catalog()

            self.assertEqual([m["modelId"] for m in catalog["models"]], ["human", "good_draft"])
            err_by_id = {e["modelId"]: e for e in catalog["errors"]}
            self.assertEqual(err_by_id["locked_draft"]["code"], "invalid_model")
            self.assertIn("Permission denied", err_by_id["locked_draft"]["error"])

            # Simulate PermissionError on drafts_dir itself: packaged human still loads cleanly
            def _locked_root_iterdir(self_path: Path):
                if self_path == drafts_dir:
                    raise PermissionError("Permission denied: drafts")
                return real_iterdir(self_path)

            with patch.object(Path, "iterdir", _locked_root_iterdir):
                catalog2 = svc.list_catalog()

            self.assertEqual([m["modelId"] for m in catalog2["models"]], ["human"])
            self.assertTrue(any(e["code"] == "storage_error" for e in catalog2["errors"]))

    def test_8_live_http_api_catalog_and_inspection_compatibility(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            data_dir = tmp_path / "user_data"
            models_copy = tmp_path / "packaged"
            shutil.copytree(PACKAGED_MODELS_DIR / "human", models_copy / "human")

            # build_default_router automatically initializes <data_dir>/models/drafts/
            router = build_default_router(data_dir, models_copy)
            drafts_dir = data_dir / "models" / "drafts"
            self.assertTrue(drafts_dir.is_dir())

            # Create a human-family head-only draft inside user drafts storage
            draft_dir = drafts_dir / "human_portrait_draft"
            shutil.copytree(PACKAGED_MODELS_DIR / "human", draft_dir)
            manifest_text = (draft_dir / "manifest.yaml").read_text(encoding="utf-8")
            manifest_text = (
                manifest_text.replace("model_id: human", "model_id: human_portrait_draft")
                .replace('model_version: "1.0.0"', 'model_version: "1.1.0-draft.1"')
                .replace("label: Human", "label: Human Portrait Draft")
                + "\n"
                + "draft_id: human_portrait_draft\n"
                + "status: draft\n"
                + "origin: user-defined\n"
                + 'created_at: "2026-12-28T10:00:00Z"\n'
                + 'updated_at: "2026-12-28T11:00:00Z"\n'
            )
            (draft_dir / "manifest.yaml").write_text(manifest_text, encoding="utf-8")

            # Also add an invalid draft to verify isolation over live HTTP
            (drafts_dir / "broken_draft").mkdir()

            server = AnatomiaHTTPServer(("127.0.0.1", 0), router)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            thread.start()
            try:
                def get_json(url_path: str) -> Tuple[int, Dict[str, Any]]:
                    url = f"http://127.0.0.1:{port}{url_path}"
                    try:
                        with urllib.request.urlopen(url, timeout=10) as resp:
                            return resp.status, json.loads(resp.read().decode("utf-8"))
                    except urllib.error.HTTPError as err:
                        return err.code, json.loads(err.read().decode("utf-8"))

                # Full catalog (Developer Mode)
                st, full = get_json("/api/models")
                self.assertEqual(st, 200)
                by_id = {m["modelId"]: m for m in full["models"]}
                self.assertEqual(set(by_id.keys()), {"human", "human_portrait_draft"})
                self.assertEqual(by_id["human"]["origin"], "packaged")
                self.assertEqual(by_id["human_portrait_draft"]["origin"], "user-defined")
                self.assertEqual(by_id["human_portrait_draft"]["status"], "draft")
                self.assertEqual(by_id["human_portrait_draft"]["draftId"], "human_portrait_draft")
                self.assertTrue(any(e["modelId"] == "broken_draft" for e in full["errors"]))

                # Published-only catalog (Sculpt Mode) excludes user draft
                st, pub = get_json("/api/models?publishedOnly=true")
                self.assertEqual(st, 200)
                self.assertEqual([m["modelId"] for m in pub["models"]], ["human"])

                # Draft detail endpoint works cleanly for Developer Mode ModelInspector
                st, detail = get_json("/api/models/human_portrait_draft")
                self.assertEqual(st, 200)
                self.assertEqual(detail["modelId"], "human_portrait_draft")
                self.assertEqual(detail["origin"], "user-defined")
                self.assertEqual(detail["status"], "draft")
                self.assertEqual(detail["draftId"], "human_portrait_draft")
                self.assertEqual(len(detail["parameters"]), 78)

                # Invalid path traversal model id rejected cleanly with 400
                st, bad = get_json("/api/models/..%2Fsecret")
                self.assertEqual(st, 400)
                self.assertIn("error", bad)

                # Broken draft detail fails cleanly with 422 (never 500)
                st, broken = get_json("/api/models/broken_draft")
                self.assertEqual(st, 422)
                self.assertIn("error", broken)
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
