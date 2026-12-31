"""Automated backend tests for ANAT-225C: Reopen and State Restoration."""

from __future__ import annotations

import hashlib
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict

from python_backend.api.router import APIRouter
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import DraftStorage
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.services.draft_service import DraftService
from python_backend.services.draft_validator import DraftValidationService
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


def _build_stack(data_dir: Path) -> APIRouter:
    storage = DraftStorage(data_dir, packaged_models_dir=_PACKAGED_MODELS_DIR)
    storage.ensure_initialized()
    registry = PluginRegistry()
    registry.register_family(HumanFamilyPlugin())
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
    return APIRouter(
        model_service,
        preset_service,
        GenerationService(registry, engine),
        draft_service=draft_service,
        draft_validation_service=validator,
    )


def _hash_generation(gen_resp: Dict[str, Any]) -> str:
    h = hashlib.sha256()
    comps = gen_resp.get("components", {})
    for cid in sorted(comps.keys()):
        meshes = comps[cid].get("meshes", {})
        for mname in sorted(meshes.keys()):
            h.update(f"{cid}:{mname}".encode("utf-8"))
            h.update(str(meshes[mname].get("positions", "")).encode("utf-8"))
            h.update(str(meshes[mname].get("normals", "")).encode("utf-8"))
            h.update(str(meshes[mname].get("uvs", "")).encode("utf-8"))
            h.update(str(meshes[mname].get("colors", "")).encode("utf-8"))
            h.update(str(meshes[mname].get("indices", "")).encode("utf-8"))
    h.update(str(gen_resp.get("groundY", "")).encode("utf-8"))
    return h.digest().hex()


class DraftReopenAndRestorationTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name) / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_01_reopen_after_full_edit_and_cold_restart_restores_all_state_and_geometry(self) -> None:
        router1 = _build_stack(self.data_dir)
        s_create, created = router1.handle_post(
            "/api/models/human/drafts", {"name": "ANAT 225C Reopen Draft"}
        )
        self.assertEqual(s_create, 201)
        model_id = created["modelId"]

        # 1. Edit metadata
        s_meta, r_meta = router1.handle_patch(
            f"/api/models/{model_id}/metadata",
            {
                "expectedRevision": created["manifestRevision"],
                "name": "ANAT 225C Reopen Committed",
                "description": "Persisted description across close and restart",
                "tags": ["reopen", "verified"],
            },
        )
        self.assertEqual(s_meta, 200)

        # 2. Create unbound parameter + deprecate bound parameter
        s_param, r_param = router1.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": r_meta["modelRevision"],
                "parameter": {
                    "id": "reopenCustomWeight",
                    "type": "float",
                    "label": "Reopen Custom Weight",
                    "category": "identity",
                    "group": "face",
                    "order": 99,
                    "default": 0.35,
                    "min": 0.0,
                    "max": 1.0,
                    "step": 0.05,
                },
            },
        )
        self.assertEqual(s_param, 201)

        s_life, r_life = router1.handle_patch(
            f"/api/models/{model_id}/parameters/noseWidth/lifecycle",
            {
                "expectedModelRevision": r_param["modelRevision"],
                "changes": {"deprecated": True, "replacementParameter": "noseLength"},
            },
        )
        self.assertEqual(s_life, 200)

        # 3. Preview an unsaved configuration change (must NOT persist on reopen)
        s_prev, _ = router1.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {
                "expectedModelRevision": r_life["modelRevision"],
                "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.29}}},
            },
        )
        self.assertEqual(s_prev, 200)

        # 4. Save distinct committed coefficient + expression + profile changes
        s_cfg, r_cfg = router1.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": r_life["modelRevision"],
                "changes": {
                    "anatomy": {
                        "headSculpt": {"eyeHalfWRatio": 1.17},
                        "derivedHeadMetrics": {
                            "nose_width": "0.064 + noseWidth * 0.023"
                        },
                    },
                    "profiles": {
                        "head": {"stations": {"4": {"rx": 0.79}}},
                    },
                },
            },
        )
        self.assertEqual(s_cfg, 200)
        committed_model_rev = r_cfg["modelRevision"]
        committed_geom_rev = r_cfg["geometryConfigRevision"]

        # Generate deterministic committed geometry before closing/restarting
        s_gen1, gen1 = router1.handle_post(
            f"/api/models/{model_id}/generate", {"resolution": "low", "includeBody": True}
        )
        self.assertEqual(s_gen1, 200)
        hash_before_restart = _hash_generation(gen1)

        # 5. Cold backend restart (fresh storage, loader, engine, router) and reopen via catalog + detail
        router2 = _build_stack(self.data_dir)
        s_cat, cat = router2.handle_get("/api/models")
        self.assertEqual(s_cat, 200)
        reopened_summary = next(m for m in cat["models"] if m["modelId"] == model_id)
        self.assertEqual(reopened_summary["name"], "ANAT 225C Reopen Committed")
        self.assertEqual(reopened_summary["description"], "Persisted description across close and restart")
        self.assertEqual(reopened_summary["tags"], ["reopen", "verified"])
        self.assertEqual(reopened_summary["modelRevision"], committed_model_rev)
        self.assertEqual(reopened_summary["geometryConfigRevision"], committed_geom_rev)

        s_det, det = router2.handle_get(f"/api/models/{model_id}")
        self.assertEqual(s_det, 200)
        self.assertEqual(det["modelRevision"], committed_model_rev)
        self.assertEqual(det["geometryConfigRevision"], committed_geom_rev)

        params_by_id = {p["id"]: p for p in det["parameters"]}
        self.assertIn("reopenCustomWeight", params_by_id)
        self.assertAlmostEqual(params_by_id["reopenCustomWeight"]["default"], 0.35)
        self.assertTrue(params_by_id["noseWidth"]["deprecated"])
        self.assertEqual(params_by_id["noseWidth"]["replacementParameter"], "noseLength")

        # Verify persisted coefficient, expression, and profile values (NOT previewed 1.29)
        sections = {s["id"]: s for s in det["configurationSchema"]["sections"]}
        head_sculpt_fields = {f["key"]: f for f in sections["anatomy.headSculpt"]["fields"]}
        self.assertAlmostEqual(head_sculpt_fields["eyeHalfWRatio"]["value"], 1.17)
        head_expr_fields = {f["key"]: f for f in sections["anatomy.derivedHeadMetrics"]["fields"]}
        self.assertEqual(head_expr_fields["nose_width"]["value"], "0.064 + noseWidth * 0.023")
        head_prof_fields = {
            (f.get("stationIndex"), f["key"]): f for f in sections["profiles.head"]["fields"]
        }
        self.assertAlmostEqual(head_prof_fields[(4, "rx")]["value"], 0.79)

        # Regenerated geometry after cold restart is SHA-256 identical
        s_gen2, gen2 = router2.handle_post(
            f"/api/models/{model_id}/generate", {"resolution": "low", "includeBody": True}
        )
        self.assertEqual(s_gen2, 200)
        self.assertEqual(_hash_generation(gen2), hash_before_restart)


if __name__ == "__main__":
    unittest.main()
