"""Automated tests for ANAT-225D: Recovery and Corruption Handling."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from python_backend.api.router import APIRouter
from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_file
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import (
    CURRENT_POINTER_FILENAME,
    REVISIONS_DIRNAME,
    DraftStorage,
)
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.services.draft_service import DraftService
from python_backend.services.draft_validator import (
    STATUS_INVALID,
    STATUS_VALID,
    STATUS_VALID_WITH_WARNINGS,
    DraftValidationService,
)
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


class DraftRecoveryAndCorruptionTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name) / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.storage = DraftStorage(self.data_dir, packaged_models_dir=_PACKAGED_MODELS_DIR)
        self.storage.ensure_initialized()
        self.registry = PluginRegistry()
        self.registry.register_family(HumanFamilyPlugin())
        self.loader = ModelLoader(_PACKAGED_MODELS_DIR, draft_storage=self.storage, registry=self.registry)
        self.engine = CompositionEngine(self.registry)
        self.model_service = ModelService(self.loader, self.registry)
        self.preset_service = PresetService(self.data_dir)
        self.draft_service = DraftService(
            self.loader,
            self.registry,
            self.storage,
            composition_engine=self.engine,
            preset_service=self.preset_service,
        )
        self.validator = DraftValidationService(
            self.model_service,
            self.registry,
            draft_storage=self.storage,
            preset_service=self.preset_service,
        )
        self.router = APIRouter(
            self.model_service,
            self.preset_service,
            GenerationService(self.registry, self.engine),
            draft_service=self.draft_service,
            draft_validation_service=self.validator,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _create_versioned_draft(self, name: str) -> dict:
        created = self.draft_service.create_draft_from_model("human", name=name)
        s, committed = self.router.handle_patch(
            f"/api/models/{created['modelId']}/configuration",
            {
                "expectedModelRevision": created["modelRevision"],
                "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.15}}},
            },
        )
        self.assertEqual(s, 200)
        return {**created, "modelRevision": committed["modelRevision"]}

    def test_01_missing_current_pointer_detected_non_destructively_and_recovers_after_external_repair(self) -> None:
        healthy = self._create_versioned_draft("ANAT 225D Healthy")
        broken = self._create_versioned_draft("ANAT 225D Missing Current")
        draft_id = broken["draftId"]
        draft_root = self.storage.resolve_draft_dir(draft_id)
        pointer_path = draft_root / CURRENT_POINTER_FILENAME
        saved_pointer_text = pointer_path.read_text(encoding="utf-8")
        saved_snap_id = json.loads(saved_pointer_text)["snapshotId"]

        # Remove CURRENT pointer externally
        pointer_path.unlink()

        # 1. Catalog isolates failure while keeping packaged human and healthy sibling available
        s_cat, cat = self.router.handle_get("/api/models")
        self.assertEqual(s_cat, 200)
        model_ids = {m["modelId"] for m in cat["models"]}
        self.assertIn("human", model_ids)
        self.assertIn(healthy["modelId"], model_ids)
        self.assertNotIn(broken["modelId"], model_ids)
        cat_err = next(e for e in cat["errors"] if e["modelId"] == draft_id)
        self.assertEqual(cat_err["code"], "invalid_model")
        self.assertEqual(cat_err["recoveryCode"], "missing_current_pointer")
        self.assertIn(saved_snap_id, cat_err.get("availableSnapshots", []))
        self.assertTrue(cat_err.get("guidance"))

        # 2. Validate endpoint reports missing_current_pointer with autoRepaired=False
        s_val, rep = self.router.handle_get(f"/api/models/{draft_id}/validate")
        self.assertEqual(s_val, 200)
        self.assertEqual(rep["status"], STATUS_INVALID)
        self.assertFalse(rep["readiness"]["readyToSave"])
        self.assertTrue(any(e["code"] == "missing_current_pointer" for e in rep["errors"]))
        self.assertFalse(rep["recovery"]["autoRepaired"])
        self.assertIn(saved_snap_id, rep["recovery"]["availableSnapshots"])

        # 3. Never silently rewrites CURRENT or deletes snapshots (even under recover_draft)
        self.assertFalse(pointer_path.exists())
        self.assertTrue((draft_root / REVISIONS_DIRNAME / saved_snap_id).is_dir())
        rec = self.storage.recover_draft(draft_id)
        self.assertEqual(rec["removedRevisions"], [])
        self.assertFalse(pointer_path.exists())
        self.assertTrue((draft_root / REVISIONS_DIRNAME / saved_snap_id).is_dir())

        # 4. External repair of CURRENT immediately restores healthy load & validation
        pointer_path.write_text(saved_pointer_text, encoding="utf-8")
        s_val2, rep2 = self.router.handle_get(f"/api/models/{draft_id}/validate")
        self.assertEqual(s_val2, 200)
        self.assertEqual(rep2["status"], STATUS_VALID)
        s_cat2, cat2 = self.router.handle_get("/api/models")
        self.assertEqual(s_cat2, 200)
        self.assertIn(broken["modelId"], {m["modelId"] for m in cat2["models"]})

    def test_02_corrupt_current_dangling_snapshot_and_incomplete_snapshot_isolated(self) -> None:
        healthy = self._create_versioned_draft("ANAT 225D Sibling")
        d_corrupt = self._create_versioned_draft("ANAT 225D Corrupt Pointer")
        d_missing_snap = self._create_versioned_draft("ANAT 225D Missing Snap")
        d_incomplete = self._create_versioned_draft("ANAT 225D Incomplete Snap")

        # 1. Corrupt CURRENT JSON
        root_corrupt = self.storage.resolve_draft_dir(d_corrupt["draftId"])
        (root_corrupt / CURRENT_POINTER_FILENAME).write_text("{broken json", encoding="utf-8")

        # 2. Dangling CURRENT pointing to missing snapshot
        root_missing = self.storage.resolve_draft_dir(d_missing_snap["draftId"])
        orig_snap = self.storage.read_current_snapshot_id(root_missing)
        (root_missing / CURRENT_POINTER_FILENAME).write_text(
            json.dumps({"snapshotId": "rev_does_not_exist"}), encoding="utf-8"
        )

        # 3. Incomplete active snapshot (parameters.yaml deleted)
        root_inc = self.storage.resolve_draft_dir(d_incomplete["draftId"])
        inc_content = self.storage.resolve_draft_content_dir(root_inc)
        (inc_content / "parameters.yaml").unlink()

        s_cat, cat = self.router.handle_get("/api/models")
        self.assertEqual(s_cat, 200)
        self.assertIn(healthy["modelId"], {m["modelId"] for m in cat["models"]})
        errs_by_id = {e["modelId"]: e for e in cat["errors"]}

        self.assertEqual(errs_by_id[d_corrupt["draftId"]]["recoveryCode"], "corrupt_current_pointer")
        self.assertEqual(errs_by_id[d_missing_snap["draftId"]]["recoveryCode"], "missing_snapshot")
        self.assertEqual(errs_by_id[d_incomplete["draftId"]]["recoveryCode"], "incomplete_snapshot")

        # Validation endpoint returns matching non-destructive diagnostics and preserves original snapshots
        _, r_corrupt = self.router.handle_get(f"/api/models/{d_corrupt['draftId']}/validate")
        self.assertTrue(any(e["code"] == "corrupt_current_pointer" for e in r_corrupt["errors"]))
        _, r_missing = self.router.handle_get(f"/api/models/{d_missing_snap['draftId']}/validate")
        self.assertTrue(any(e["code"] == "missing_snapshot" for e in r_missing["errors"]))
        self.assertTrue((root_missing / REVISIONS_DIRNAME / str(orig_snap)).is_dir())
        _, r_inc = self.router.handle_get(f"/api/models/{d_incomplete['draftId']}/validate")
        self.assertTrue(any(e["code"] == "incomplete_snapshot" for e in r_inc["errors"]))

    def test_03_malformed_yaml_invalid_profile_unavailable_plugin_and_orphaned_staging(self) -> None:
        d_yaml = self._create_versioned_draft("ANAT 225D Bad YAML")
        d_prof = self._create_versioned_draft("ANAT 225D Bad Profile")
        d_plug = self._create_versioned_draft("ANAT 225D Bad Plugin")
        d_stage = self._create_versioned_draft("ANAT 225D Orphan Stage")

        # Malformed YAML (tabs forbidden by safe YAML loader)
        c_yaml = self.storage.resolve_draft_content_dir(self.storage.resolve_draft_dir(d_yaml["draftId"]))
        (c_yaml / "anatomy.yaml").write_text("schema_version: '1.0'\n\tbad_tab: 1\n", encoding="utf-8")

        # Invalid profile schema (reversed torso ratios)
        c_prof = self.storage.resolve_draft_content_dir(self.storage.resolve_draft_dir(d_prof["draftId"]))
        raw_prof = load_yaml_file(c_prof / "profiles.yaml")
        raw_prof["body"]["torso"]["chestRatio"] = 0.70
        raw_prof["body"]["torso"]["ribsRatio"] = 0.25
        (c_prof / "profiles.yaml").write_text(dump_yaml(raw_prof), encoding="utf-8")

        # Unavailable plugin in manifest
        c_plug = self.storage.resolve_draft_content_dir(self.storage.resolve_draft_dir(d_plug["draftId"]))
        raw_man = load_yaml_file(c_plug / "manifest.yaml")
        raw_man["plugin"] = "unknown_family_225d"
        (c_plug / "manifest.yaml").write_text(dump_yaml(raw_man), encoding="utf-8")

        # Interrupted staging artifacts alongside an otherwise healthy committed draft
        root_stage = self.storage.resolve_draft_dir(d_stage["draftId"])
        orphan_stage = root_stage / REVISIONS_DIRNAME / ".staging-rev_interrupted.tmp"
        orphan_stage.mkdir(parents=True, exist_ok=True)
        (orphan_stage / "partial.yaml").write_text("incomplete: true\n", encoding="utf-8")

        s_cat, cat = self.router.handle_get("/api/models")
        self.assertEqual(s_cat, 200)
        errs_by_id = {e["modelId"]: e for e in cat["errors"]}
        self.assertEqual(errs_by_id[d_yaml["draftId"]]["recoveryCode"], "malformed_yaml")
        self.assertEqual(errs_by_id[d_prof["draftId"]]["recoveryCode"], "invalid_profile_schema")
        self.assertEqual(errs_by_id[d_plug["draftId"]]["code"], "plugin_unavailable")
        self.assertIn(d_stage["modelId"], {m["modelId"] for m in cat["models"]})

        # Orphaned staging is reported as non-destructive warning during validate (never deleted)
        s_st, r_st = self.router.handle_get(f"/api/models/{d_stage['modelId']}/validate")
        self.assertEqual(s_st, 200)
        self.assertEqual(r_st["status"], STATUS_VALID_WITH_WARNINGS)
        self.assertTrue(any(w["code"] == "interrupted_staging_artifacts" for w in r_st["warnings"]))
        self.assertTrue(orphan_stage.exists())

    def test_04_traversal_rejection_and_permission_error_preservation(self) -> None:
        d_ok = self._create_versioned_draft("ANAT 225D Security")
        rev_ok = d_ok["modelRevision"]

        # Path traversal attempt on validate route rejected with 400
        s_trav, _ = self.router.handle_get("/api/models/..%2Fhuman/validate")
        self.assertEqual(s_trav, 400)

        # Simulated permission failure during commit preserves active snapshot untouched
        with mock.patch.object(
            self.storage,
            "write_text_atomic",
            side_effect=PermissionError("Access denied"),
        ):
            s_perm, _ = self.router.handle_patch(
                f"/api/models/{d_ok['modelId']}/configuration",
                {
                    "expectedModelRevision": rev_ok,
                    "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.22}}},
                },
            )
        self.assertEqual(s_perm, 403)
        reloaded = self.loader.load(d_ok["modelId"], force_reload=True)
        self.assertEqual(reloaded.model_revision, rev_ok)
        self.assertAlmostEqual(reloaded.anatomy["headSculpt"]["eyeHalfWRatio"], 1.15)


if __name__ == "__main__":
    unittest.main()
