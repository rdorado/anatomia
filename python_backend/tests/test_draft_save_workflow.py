"""Automated tests for ANAT-225B: Complete-Draft Save Workflow."""

from __future__ import annotations

import concurrent.futures
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from python_backend.api.router import APIRouter
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import CURRENT_POINTER_FILENAME, REVISIONS_DIRNAME, DraftStorage
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.services.draft_service import DraftService
from python_backend.services.draft_validator import (
    STATUS_VALID,
    STATUS_VALID_WITH_WARNINGS,
    DraftValidationService,
)
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


class DraftSaveWorkflowTests(unittest.TestCase):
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
        self.gen_service = GenerationService(self.registry, self.engine)
        self.router = APIRouter(
            self.model_service,
            self.preset_service,
            self.gen_service,
            draft_service=self.draft_service,
            draft_validation_service=self.validator,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _list_snapshot_ids(self, draft_id: str) -> list[str]:
        rev_dir = self.storage.resolve_draft_dir(draft_id) / REVISIONS_DIRNAME
        if not rev_dir.is_dir():
            return []
        return sorted(p.name for p in rev_dir.iterdir() if p.is_dir())

    def _read_current(self, draft_id: str) -> str | None:
        return self.storage.read_current_snapshot_id(self.storage.resolve_draft_dir(draft_id))

    def test_01_successful_commit_warning_commit_and_single_snapshot_invariant(self) -> None:
        created = self.draft_service.create_draft_from_model("human", name="ANAT 225B Save")
        model_id = created["modelId"]
        draft_id = created["draftId"]
        rev0 = created["modelRevision"]

        # 1. Valid multi-file commit produces exactly one active snapshot + full validation contract
        s1, r1 = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": rev0,
                "changes": {
                    "anatomy": {
                        "headSculpt": {"eyeHalfWRatio": 1.15},
                        "derivedHeadMetrics": {
                            "nose_width": "0.062 + noseWidth * 0.022 + eyeSize * 0.004"
                        },
                    },
                    "profiles": {
                        "head": {"stations": {"4": {"rx": 0.78}}},
                    },
                },
            },
        )
        self.assertEqual(s1, 200)
        self.assertFalse(r1["noOp"])
        self.assertNotEqual(r1["modelRevision"], rev0)
        self.assertEqual(r1["validation"]["status"], STATUS_VALID)
        self.assertTrue(r1["validation"]["readiness"]["readyToSave"])
        self.assertFalse(r1["validation"]["readiness"]["publishingEvaluated"])
        snap1 = self._read_current(draft_id)
        self.assertIsNotNone(snap1)
        self.assertEqual(self._list_snapshot_ids(draft_id), [snap1])

        # 2. Save with non-blocking warning (neckScale: 0.72) succeeds with valid_with_warnings
        s2, r2 = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": r1["modelRevision"],
                "changes": {
                    "profiles": {
                        "body": {
                            "torso": {
                                "stations": {"0": {"neckScale": 0.72}},
                            }
                        }
                    }
                },
            },
        )
        self.assertEqual(s2, 200)
        self.assertEqual(r2["validation"]["status"], STATUS_VALID_WITH_WARNINGS)
        self.assertEqual(r2["validation"]["readiness"]["saveStatus"], "ready_with_warnings")
        self.assertGreaterEqual(r2["validation"]["summary"]["warningCount"], 1)
        self.assertTrue(
            any(w["code"] == "neck_seam_radius_drift" for w in r2["validation"]["warnings"])
        )
        snap2 = self._read_current(draft_id)
        self.assertIsNotNone(snap2)
        self.assertNotEqual(snap2, snap1)
        self.assertEqual(self._list_snapshot_ids(draft_id), [snap2])

    def test_02_blocking_errors_rollback_and_simulated_io_failure_preserve_state(self) -> None:
        created = self.draft_service.create_draft_from_model("human", name="ANAT 225B Rollback")
        model_id = created["modelId"]
        draft_id = created["draftId"]

        # First commit a baseline snapshot
        s_init, r_init = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": created["modelRevision"],
                "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.14}}},
            },
        )
        self.assertEqual(s_init, 200)
        rev_ok = r_init["modelRevision"]
        snap_ok = self._read_current(draft_id)

        # 400 invalid request (reversed torso ratios)
        s_400, r_400 = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": rev_ok,
                "changes": {
                    "anatomy": {"headSculpt": {"eyeHalfWRatio": 1.18}},
                    "profiles": {"body": {"torso": {"chestRatio": 0.65, "ribsRatio": 0.30}}},
                },
            },
        )
        self.assertEqual(s_400, 400)
        self.assertEqual(self._read_current(draft_id), snap_ok)
        self.assertEqual(self._list_snapshot_ids(draft_id), [snap_ok])

        # 422 blocking geometry/attachment failure (neckAttachYOffset: -0.45)
        s_422, r_422 = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": rev_ok,
                "changes": {
                    "anatomy": {"headSculpt": {"eyeHalfWRatio": 1.18}},
                    "profiles": {"body": {"torso": {"neckAttachYOffset": -0.45}}},
                },
            },
        )
        self.assertEqual(s_422, 422)
        self.assertEqual(r_422["code"], "geometry_validation_failed")
        self.assertEqual(self._read_current(draft_id), snap_ok)
        self.assertEqual(self._list_snapshot_ids(draft_id), [snap_ok])

        # Simulated 500 I/O failure during CURRENT pointer replace rolls back cleanly
        with mock.patch.object(
            self.storage,
            "write_text_atomic",
            side_effect=OSError(28, "No space left on device"),
        ):
            s_500, _ = self.router.handle_patch(
                f"/api/models/{model_id}/configuration",
                {
                    "expectedModelRevision": rev_ok,
                    "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.19}}},
                },
            )
        self.assertEqual(s_500, 500)
        self.assertEqual(self._read_current(draft_id), snap_ok)
        self.assertEqual(self._list_snapshot_ids(draft_id), [snap_ok])
        reloaded = self.loader.load(model_id, force_reload=True)
        self.assertEqual(reloaded.model_revision, rev_ok)
        self.assertAlmostEqual(reloaded.anatomy["headSculpt"]["eyeHalfWRatio"], 1.14)

    def test_03_noop_concurrency_and_cache_scoping(self) -> None:
        d1 = self.draft_service.create_draft_from_model("human", name="ANAT 225B Primary")
        d2 = self.draft_service.create_draft_from_model("human", name="ANAT 225B Sibling")
        m1, m2 = d1["modelId"], d2["modelId"]

        # Warm caches for m1, m2, and packaged human
        for mid in (m1, m2, "human"):
            s, _ = self.router.handle_post(
                f"/api/models/{mid}/generate", {"resolution": "low", "includeBody": True}
            )
            self.assertEqual(s, 200)

        # 1. No-op configuration save: zero snapshots, unchanged revision, warm cache preserved
        s_noop, r_noop = self.router.handle_patch(
            f"/api/models/{m1}/configuration",
            {
                "expectedModelRevision": d1["modelRevision"],
                "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.13}}},
            },
        )
        self.assertEqual(s_noop, 200)
        self.assertTrue(r_noop["noOp"])
        self.assertEqual(r_noop["modelRevision"], d1["modelRevision"])
        self.assertEqual(self._list_snapshot_ids(d1["draftId"]), [])

        # 2. Metadata & lifecycle saves do NOT invalidate geometry caches
        s_meta, r_meta = self.router.handle_patch(
            f"/api/models/{m1}/metadata",
            {"expectedRevision": d1["manifestRevision"], "name": "ANAT 225B Renamed"},
        )
        self.assertEqual(s_meta, 200)
        s_life, r_life = self.router.handle_patch(
            f"/api/models/{m1}/parameters/noseWidth/lifecycle",
            {
                "expectedModelRevision": r_meta["modelRevision"],
                "changes": {"deprecated": True, "replacementParameter": "noseLength"},
            },
        )
        self.assertEqual(s_life, 200)
        _, gen_after_meta = self.router.handle_post(
            f"/api/models/{m1}/generate", {"resolution": "low", "includeBody": True}
        )
        self.assertEqual(gen_after_meta["cacheMisses"], [])

        # 3. Concurrent configuration save race: 1x200, 1x409
        rev_race = r_life["modelRevision"]

        def _patch(val: float):
            return self.router.handle_patch(
                f"/api/models/{m1}/configuration",
                {
                    "expectedModelRevision": rev_race,
                    "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": val}}},
                },
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(_patch, 1.16)
            f2 = pool.submit(_patch, 1.21)
            results = [f1.result(), f2.result()]

        statuses = sorted(s for s, _ in results)
        self.assertEqual(statuses, [200, 409])
        conflict_body = next(b for s, b in results if s == 409)
        self.assertEqual(conflict_body["code"], "revision_conflict")
        self.assertIn("currentModelRevision", conflict_body)

        # 4. Sibling draft m2 and packaged human retain warm cache hits after m1's geometry commit
        for unaffected in (m2, "human"):
            _, g = self.router.handle_post(
                f"/api/models/{unaffected}/generate", {"resolution": "low", "includeBody": True}
            )
            self.assertEqual(g["cacheMisses"], [])


if __name__ == "__main__":
    unittest.main()
