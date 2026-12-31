"""Automated backend tests for ANAT-224E.2B:
Transactional Numeric Anatomical Coefficient Editing (`PATCH /api/models/{model_id}/configuration`).
"""

from __future__ import annotations

import array
import hashlib
import shutil
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from unittest.mock import patch

from python_backend.api.router import APIRouter
from python_backend.core.mesh import MeshData
from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_file
from python_backend.models.base import (
    ComponentOutput,
    ComponentPlugin,
    GenerationOptions,
    ModelFamilyPlugin,
)
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import DraftStorage
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.model_schema import ModelDefinition
from python_backend.server import build_default_router
from python_backend.services.config_preview import ConfigurationPreviewService
from python_backend.services.draft_service import DraftService
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.parameter_dependencies import ParameterDependencyService
from python_backend.services.preset_service import PresetService

MODELS_DIR = Path(__file__).resolve().parents[2] / "data" / "models"


def _hash_generate_mesh(payload: Dict[str, Any]) -> str:
    h = hashlib.sha256()
    comps = payload.get("components", {})
    for cid in sorted(comps.keys()):
        meshes = comps[cid].get("meshes", {})
        for mname in sorted(meshes.keys()):
            mesh = meshes[mname]
            h.update(f"{cid}:{mname}".encode("utf-8"))
            h.update(str(mesh.get("positions", "")).encode("utf-8"))
            h.update(str(mesh.get("indices", "")).encode("utf-8"))
    return h.hexdigest()


class _SyntheticTriggerComponent(ComponentPlugin):
    """Emits valid triangle by default, or injects NaN when anatomy.shape.scale >= 4.0."""

    plugin_id = "synth_trig.body"

    def generate(
        self,
        model: ModelDefinition,
        params: Dict[str, Any],
        options: GenerationOptions,
        upstream_attachments: Dict[str, Any],
    ) -> ComponentOutput:
        shape = model.anatomy.get("shape", {}) if isinstance(model.anatomy, dict) else {}
        scale = float(shape.get("scale", 1.0))
        if scale >= 4.0:
            positions = array.array("f", [0.0, 0.0, 0.0, float("nan"), 1.0, 0.0, 0.0, 1.0, 0.0])
        else:
            positions = array.array("f", [0.0, 0.0, 0.0, scale, 0.0, 0.0, 0.0, scale, 0.0])
        mesh = MeshData(
            positions=positions,
            uvs=array.array("f", [0.0, 0.0, 1.0, 0.0, 0.0, 1.0]),
            indices=array.array("I", [0, 1, 2]),
        )
        mesh.finalize()
        return ComponentOutput(component_id="body", meshes={"shell": mesh})


class _SyntheticTriggerFamily(ModelFamilyPlugin):
    family_id = "synth_trig"

    def __init__(self) -> None:
        self._comp = _SyntheticTriggerComponent()

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {self._comp.plugin_id: self._comp}

    def get_configuration_schema(self, model: ModelDefinition) -> Dict[str, Any]:
        shape = model.anatomy.get("shape", {}) if isinstance(model.anatomy, dict) else {}
        cur = float(shape.get("scale", 1.0))
        return {
            "schemaVersion": "1.0",
            "family": self.family_id,
            "modelId": model.model_id,
            "editable": True,
            "unknownFieldsPolicy": "read_only_preserve",
            "sections": [
                {
                    "id": "anatomy.shape",
                    "targetFile": "anatomy.yaml",
                    "sectionKey": "shape",
                    "label": "Shape Coefficients",
                    "effect": "geometry",
                    "editable": True,
                    "fields": [
                        {
                            "key": "scale",
                            "path": "anatomy.shape.scale",
                            "label": "Scale",
                            "type": "float",
                            "min": 0.1,
                            "max": 5.0,
                            "step": 0.1,
                            "default": cur,
                            "value": cur,
                            "effect": "geometry",
                            "editable": True,
                        }
                    ],
                }
            ],
        }


def _write_synthetic_trigger_model(models_dir: Path, model_id: str = "synth_trig_model") -> None:
    root = models_dir / model_id
    (root / "components").mkdir(parents=True, exist_ok=True)
    (root / "presets").mkdir(parents=True, exist_ok=True)
    (root / "manifest.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "model_id": model_id,
                "model_version": "1.0.0",
                "family": "synth_trig",
                "label": "Synthetic Trigger",
                "description": "Synthetic model for Tier C blocking save tests.",
                "plugin": "synth_trig",
                "status": "published",
                "capabilities": {"exportObj": True},
                "resolutions": {"low": {"segs": 4}},
                "modes": [{"id": "main", "label": "Main", "defaultCategory": "general"}],
                "components": ["components/body.yaml"],
            }
        ),
        encoding="utf-8",
    )
    (root / "parameters.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "categories": [{"id": "general", "label": "General", "mode": "main"}],
                "parameters": {},
            }
        ),
        encoding="utf-8",
    )
    (root / "anatomy.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "shape": {"scale": 1.0},
                "customPluginPrivate": {"keepMe": True, "nested": [1, 2, 3]},
            }
        ),
        encoding="utf-8",
    )
    (root / "profiles.yaml").write_text(dump_yaml({"schema_version": "1.0"}), encoding="utf-8")
    (root / "materials.yaml").write_text(dump_yaml({"schema_version": "1.0"}), encoding="utf-8")
    (root / "components" / "body.yaml").write_text(
        dump_yaml(
            {
                "id": "body",
                "label": "Body",
                "plugin": "synth_trig.body",
                "optional": False,
                "defaultEnabled": True,
            }
        ),
        encoding="utf-8",
    )


class DraftConfigurationEditingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="anatomia_cfg_edit_"))
        self.data_dir = self.tmp_dir / "data"
        self.router = build_default_router(self.data_dir, MODELS_DIR)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _create_human_draft(self, name: str = "Config Draft") -> Dict[str, Any]:
        status, body = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(status, 201, body)
        return body

    def test_01_valid_edit_all_five_sections_and_yaml_preservation(self) -> None:
        draft = self._create_human_draft("All Five Sections Draft")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]

        # Inject a custom plugin-private key in anatomy.yaml to confirm preservation
        draft_storage = self.router.drafts._draft_storage  # type: ignore[union-attr]
        content_dir = draft_storage.resolve_draft_content_dir(draft_storage.resolve_draft_dir(draft_id))
        anatomy_path = content_dir / "anatomy.yaml"
        orig_anatomy = load_yaml_file(anatomy_path)
        orig_anatomy["customPluginPrivate"] = {"authorTag": "preserve-me", "version": 7}
        anatomy_path.write_text(dump_yaml(orig_anatomy), encoding="utf-8")
        self.router.models._loader.invalidate_model(draft_id=draft_id, model_id=model_id)

        st_det, detail_before = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_det, 200)
        self.assertIn("configurationSchema", detail_before)
        self.assertTrue(detail_before["configurationSchema"]["editable"])

        rev0 = detail_before["modelRevision"]
        geom_rev0 = detail_before["geometryConfigRevision"]

        # Baseline generated mesh hash
        st_gen0, gen0 = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True},
        )
        self.assertEqual(st_gen0, 200)
        hash0 = _hash_generate_mesh(gen0)

        # Edit across all 5 supported editable sections using canonical nested domain format
        st_patch, saved = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": rev0,
                "changes": {
                    "anatomy": {
                        "headSculpt": {"eyeHalfWRatio": 1.25, "adamsAppleDepth": 0.14},
                        "bodySculpt": {"deltoidGain": 0.14, "pecBase": 0.12},
                        "ears": {"thickBase": 0.055, "rake": 0.15},
                        "eyebrows": {"baseHalfLen": 0.24},
                        "eyelashes": {"baseLen": 0.045},
                    }
                },
            },
        )
        self.assertEqual(st_patch, 200, saved)
        self.assertFalse(saved["noOp"])
        self.assertEqual(saved["modelId"], model_id)
        self.assertEqual(saved["draftId"], draft_id)
        self.assertNotEqual(saved["modelRevision"], rev0)
        self.assertNotEqual(saved["geometryConfigRevision"], geom_rev0)
        self.assertIn("configurationSchema", saved["model"])

        # Verify updated values reflected in returned configurationSchema
        sec_map = {s["id"]: s for s in saved["model"]["configurationSchema"]["sections"]}
        hs_fields = {f["key"]: f for f in sec_map["anatomy.headSculpt"]["fields"]}
        self.assertAlmostEqual(hs_fields["eyeHalfWRatio"]["value"], 1.25)
        self.assertAlmostEqual(hs_fields["adamsAppleDepth"]["value"], 0.14)

        # Verify generated geometry changed
        st_gen1, gen1 = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True},
        )
        self.assertEqual(st_gen1, 200)
        self.assertNotEqual(_hash_generate_mesh(gen1), hash0)

        # Verify unrelated YAML sections, derived metrics, topology counts, and custom private keys preserved
        new_content_dir = draft_storage.resolve_draft_content_dir(draft_storage.resolve_draft_dir(draft_id))
        committed_anatomy = load_yaml_file(new_content_dir / "anatomy.yaml")
        self.assertEqual(committed_anatomy["customPluginPrivate"], {"authorTag": "preserve-me", "version": 7})
        self.assertEqual(committed_anatomy["derivedHeadMetrics"], orig_anatomy["derivedHeadMetrics"])
        self.assertEqual(committed_anatomy["derivedBodyMetrics"], orig_anatomy["derivedBodyMetrics"])
        self.assertEqual(committed_anatomy["eyebrows"]["strandCount"], orig_anatomy["eyebrows"]["strandCount"])
        self.assertEqual(committed_anatomy["eyebrows"]["segLen"], orig_anatomy["eyebrows"]["segLen"])
        self.assertEqual(committed_anatomy["eyelashes"]["upperCount"], orig_anatomy["eyelashes"]["upperCount"])
        self.assertEqual(committed_anatomy["eyelashes"]["lowerCount"], orig_anatomy["eyelashes"]["lowerCount"])

        # No-op save with identical values produces zero snapshot / unchanged revisions
        rev1 = saved["modelRevision"]
        geom_rev1 = saved["geometryConfigRevision"]
        st_noop, noop_resp = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": rev1,
                "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.25}}},
            },
        )
        self.assertEqual(st_noop, 200, noop_resp)
        self.assertTrue(noop_resp["noOp"])
        self.assertEqual(noop_resp["modelRevision"], rev1)
        self.assertEqual(noop_resp["geometryConfigRevision"], geom_rev1)

    def test_02_reject_readonly_topology_unknown_out_of_range_and_non_finite(self) -> None:
        draft = self._create_human_draft("Validation Rejection Draft")
        model_id = draft["modelId"]
        rev0 = draft["modelRevision"]
        _, detail0 = self.router.handle_get(f"/api/models/{model_id}")
        geom_rev0 = detail0["geometryConfigRevision"]

        bad_cases: List[Tuple[Dict[str, Any], int, str]] = [
            # Read-only sections (materials, resolutions, components) & immutable profile structural fields
            ({"profiles": {"head": {"neckJointStationIndex": 11}}}, 400, "read_only_field"),
            ({"materials": {"defaults": {"lipIntensity": 0.5}}}, 400, "read_only_field"),
            ({"manifest": {"resolutions": {"low": {"radial": 32}}}}, 400, "read_only_field"),
            ({"components": {"head": {"optional": True}}}, 400, "read_only_field"),
            # Adding a new metric key to derived expression section is rejected
            ({"anatomy": {"derivedHeadMetrics": {"newMetricKey": "1.0"}}}, 400, "invalid_configuration_patch"),
            # Topology counts
            ({"anatomy": {"eyebrows": {"strandCount": 100}}}, 400, "read_only_field"),
            ({"anatomy": {"eyebrows": {"segLen": 8}}}, 400, "read_only_field"),
            ({"anatomy": {"eyelashes": {"upperCount": 50}}}, 400, "read_only_field"),
            ({"anatomy": {"eyelashes": {"lowerCount": 30}}}, 400, "read_only_field"),
            ({"anatomy": {"eyelashes": {"segLen": 6}}}, 400, "read_only_field"),
            # Unknown section / field / adding new field
            ({"anatomy": {"unknownSection": {"x": 1.0}}}, 400, "invalid_configuration_patch"),
            ({"anatomy": {"headSculpt": {"nonExistentField": 0.5}}}, 400, "invalid_configuration_patch"),
            # Out of bounds, NaN, Inf, boolean, non-numeric
            ({"anatomy": {"headSculpt": {"eyeHalfWRatio": 99.0}}}, 400, "invalid_configuration_patch"),
            ({"anatomy": {"headSculpt": {"eyeHalfWRatio": -1.0}}}, 400, "invalid_configuration_patch"),
            ({"anatomy": {"headSculpt": {"eyeHalfWRatio": float("nan")}}}, 400, "invalid_configuration_patch"),
            ({"anatomy": {"headSculpt": {"eyeHalfWRatio": float("inf")}}}, 400, "invalid_configuration_patch"),
            ({"anatomy": {"headSculpt": {"eyeHalfWRatio": True}}}, 400, "invalid_configuration_patch"),
            ({"anatomy": {"headSculpt": {"eyeHalfWRatio": "1.15"}}}, 400, "invalid_configuration_patch"),
            # Empty changes
            ({}, 400, "invalid_configuration_patch"),
        ]

        for changes, expected_status, expected_code in bad_cases:
            st, body = self.router.handle_patch(
                f"/api/models/{model_id}/configuration",
                {"expectedModelRevision": rev0, "changes": changes},
            )
            self.assertEqual(st, expected_status, f"Expected {expected_status} for {changes}, got {st}: {body}")
            self.assertEqual(body.get("code"), expected_code, f"Unexpected code for {changes}: {body}")

        # Unsupported top-level field rejected
        st_top, body_top = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": rev0, "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.15}}}, "extra": 1},
        )
        self.assertEqual(st_top, 400)
        self.assertEqual(body_top.get("code"), "immutable_field")

        # Confirm revisions never moved after all rejections
        _, detail_after = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(detail_after["modelRevision"], rev0)
        self.assertEqual(detail_after["geometryConfigRevision"], geom_rev0)

    def test_03_tier_c_geometry_validation_blocks_save_without_mutating_draft_or_cache(self) -> None:
        synth_models = self.tmp_dir / "synth_models"
        _write_synthetic_trigger_model(synth_models)
        draft_storage = DraftStorage(self.data_dir, packaged_models_dir=synth_models)
        draft_storage.ensure_initialized()
        loader = ModelLoader(synth_models, draft_storage=draft_storage)
        registry = PluginRegistry()
        registry.register_family(_SyntheticTriggerFamily())
        engine = CompositionEngine(registry)
        model_svc = ModelService(loader, registry)
        preset_svc = PresetService(self.data_dir)
        draft_svc = DraftService(loader, registry, draft_storage, composition_engine=engine, preset_service=preset_svc)
        router = APIRouter(
            model_svc,
            preset_svc,
            GenerationService(registry, engine),
            draft_service=draft_svc,
            parameter_dependency_service=ParameterDependencyService(model_svc, preset_svc),
            config_preview_service=ConfigurationPreviewService(model_svc, registry),
        )

        st_c, draft = router.handle_post("/api/models/synth_trig_model/drafts", {"name": "Synth Draft"})
        self.assertEqual(st_c, 201, draft)
        mid = draft["modelId"]
        rev0 = draft["modelRevision"]
        _, det0 = router.handle_get(f"/api/models/{mid}")
        geom_rev0 = det0["geometryConfigRevision"]

        # Prime shared cache
        st_g, g0 = router.handle_post(f"/api/models/{mid}/generate", {"resolution": "low"})
        self.assertEqual(st_g, 200)
        cache_before = len(engine._cache)
        self.assertGreater(cache_before, 0)

        # Valid save within bounds (scale=2.0) succeeds
        st_ok, saved = router.handle_patch(
            f"/api/models/{mid}/configuration",
            {"expectedModelRevision": rev0, "changes": {"anatomy": {"shape": {"scale": 2.0}}}},
        )
        self.assertEqual(st_ok, 200, saved)
        rev1 = saved["modelRevision"]
        geom_rev1 = saved["geometryConfigRevision"]
        self.assertNotEqual(geom_rev1, geom_rev0)

        # Re-prime shared cache for rev1
        st_g1, _ = router.handle_post(f"/api/models/{mid}/generate", {"resolution": "low"})
        self.assertEqual(st_g1, 200)
        cache_keys_before = set(engine._cache.keys())

        # Schema-valid value (scale=4.5 <= max 5.0) triggers NaN vertex in Tier C -> 422!
        st_422, err_body = router.handle_patch(
            f"/api/models/{mid}/configuration",
            {"expectedModelRevision": rev1, "changes": {"anatomy": {"shape": {"scale": 4.5}}}},
        )
        self.assertEqual(st_422, 422, err_body)
        self.assertEqual(err_body.get("code"), "geometry_validation_failed")
        self.assertFalse(err_body.get("valid", True))
        self.assertGreater(len(err_body["validation"]["errors"]), 0)

        # Revisions and shared cache completely untouched after 422
        _, det_after = router.handle_get(f"/api/models/{mid}")
        self.assertEqual(det_after["modelRevision"], rev1)
        self.assertEqual(det_after["geometryConfigRevision"], geom_rev1)
        self.assertEqual(set(engine._cache.keys()), cache_keys_before)

    def test_04_revision_conflict_concurrent_saves_and_storage_rollback(self) -> None:
        draft = self._create_human_draft("Concurrency & Rollback Draft")
        model_id = draft["modelId"]
        rev0 = draft["modelRevision"]
        _, det0 = self.router.handle_get(f"/api/models/{model_id}")
        geom_rev0 = det0["geometryConfigRevision"]

        # Stale revision -> 409 with currentModelRevision & currentGeometryConfigRevision
        st_stale, stale_body = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": "sha256:" + "0" * 64,
                "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.2}}},
            },
        )
        self.assertEqual(st_stale, 409, stale_body)
        self.assertEqual(stale_body.get("code"), "revision_conflict")
        self.assertEqual(stale_body.get("currentModelRevision"), rev0)
        self.assertEqual(stale_body.get("currentGeometryConfigRevision"), geom_rev0)

        # Concurrent competing saves with same rev0: strictly 1 wins (200), 1 conflicts (409)
        results: List[Tuple[int, Dict[str, Any]]] = []
        barrier = threading.Barrier(2)

        def _worker(val: float) -> None:
            barrier.wait()
            res = self.router.handle_patch(
                f"/api/models/{model_id}/configuration",
                {
                    "expectedModelRevision": rev0,
                    "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": val}}},
                },
            )
            results.append(res)

        t1 = threading.Thread(target=_worker, args=(1.22,))
        t2 = threading.Thread(target=_worker, args=(1.31,))
        t1.start()
        t2.start()
        t1.join()
        t2.join()

        statuses = sorted(r[0] for r in results)
        self.assertEqual(statuses, [200, 409], results)
        winner = next(r[1] for r in results if r[0] == 200)
        rev1 = winner["modelRevision"]
        geom_rev1 = winner["geometryConfigRevision"]

        # Storage failure rollback: simulate OSError during commit_draft_snapshot -> 500, zero mutation
        draft_storage = self.router.drafts._draft_storage  # type: ignore[union-attr]
        with patch.object(draft_storage, "commit_draft_snapshot", side_effect=OSError("disk full")):
            st_fail, fail_body = self.router.handle_patch(
                f"/api/models/{model_id}/configuration",
                {
                    "expectedModelRevision": rev1,
                    "changes": {"anatomy": {"headSculpt": {"adamsAppleDepth": 0.19}}},
                },
            )
        self.assertEqual(st_fail, 500, fail_body)
        self.assertEqual(fail_body.get("code"), "storage_error")
        self.assertNotIn(str(self.data_dir), str(fail_body))

        _, det_post_fail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(det_post_fail["modelRevision"], rev1)
        self.assertEqual(det_post_fail["geometryConfigRevision"], geom_rev1)

    def test_05_cache_invalidation_cold_restart_packaged_protection_and_preview_isolation(self) -> None:
        draft_a = self._create_human_draft("Cache Draft A")
        draft_b = self._create_human_draft("Cache Draft B")
        mid_a, mid_b = draft_a["modelId"], draft_b["modelId"]
        rev_a0 = draft_a["modelRevision"]

        # Packaged human protection (403)
        _, human_det = self.router.handle_get("/api/models/human")
        st_pkg, pkg_err = self.router.handle_patch(
            "/api/models/human/configuration",
            {
                "expectedModelRevision": human_det["modelRevision"],
                "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.2}}},
            },
        )
        self.assertEqual(st_pkg, 403, pkg_err)
        self.assertEqual(pkg_err.get("code"), "read_only_model")

        # PermissionError sanitization (403, no filesystem path leaked)
        with patch.object(
            self.router.drafts._draft_storage,  # type: ignore[union-attr]
            "commit_draft_snapshot",
            side_effect=PermissionError(f"Access denied to {self.data_dir / 'secret'}"),
        ):
            st_perm, perm_err = self.router.handle_patch(
                f"/api/models/{mid_a}/configuration",
                {
                    "expectedModelRevision": rev_a0,
                    "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.2}}},
                },
            )
        self.assertEqual(st_perm, 403, perm_err)
        self.assertNotIn(str(self.data_dir), str(perm_err))

        # Prime shared caches for both draft_a and draft_b
        self.router.handle_post(f"/api/models/{mid_a}/generate", {"resolution": "low", "includeBody": False})
        self.router.handle_post(f"/api/models/{mid_b}/generate", {"resolution": "low", "includeBody": False})

        # Preview on draft_a (nested format!) does NOT mutate disk, revisions, or shared cache
        cache_keys_before_preview = set(self.router.generation._engine._cache.keys())
        st_prev, prev_resp = self.router.handle_post(
            f"/api/models/{mid_a}/configuration/preview",
            {
                "expectedModelRevision": rev_a0,
                "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.4}}},
                "requestSeq": 7,
            },
        )
        self.assertEqual(st_prev, 200, prev_resp)
        self.assertEqual(set(self.router.generation._engine._cache.keys()), cache_keys_before_preview)
        _, det_a_after_prev = self.router.handle_get(f"/api/models/{mid_a}")
        self.assertEqual(det_a_after_prev["modelRevision"], rev_a0)

        # Save draft_a -> invalidates draft_a only; draft_b stays cached!
        st_save, saved_a = self.router.handle_patch(
            f"/api/models/{mid_a}/configuration",
            {
                "expectedModelRevision": rev_a0,
                "changes": {"anatomy": {"headSculpt": {"eyeHalfWRatio": 1.4}}},
            },
        )
        self.assertEqual(st_save, 200, saved_a)

        st_gb, gb = self.router.handle_post(
            f"/api/models/{mid_b}/generate", {"resolution": "low", "includeBody": False}
        )
        self.assertEqual(st_gb, 200)
        self.assertIn("head", gb["cacheHits"])

        st_ga, ga = self.router.handle_post(
            f"/api/models/{mid_a}/generate", {"resolution": "low", "includeBody": False}
        )
        self.assertEqual(st_ga, 200)
        self.assertIn("head", ga["cacheMisses"])

        # Lifecycle-only edit on draft_a preserves geometryConfigRevision and cache hits!
        geom_rev_a1 = saved_a["geometryConfigRevision"]
        st_lc, lc_resp = self.router.handle_patch(
            f"/api/models/{mid_a}/parameters/noseWidth/lifecycle",
            {
                "expectedModelRevision": saved_a["modelRevision"],
                "changes": {"deprecated": True},
            },
        )
        self.assertEqual(st_lc, 200, lc_resp)
        self.assertEqual(lc_resp["model"]["geometryConfigRevision"], geom_rev_a1)

        st_ga_hit, ga_hit = self.router.handle_post(
            f"/api/models/{mid_a}/generate", {"resolution": "low", "includeBody": False}
        )
        self.assertEqual(st_ga_hit, 200)
        self.assertIn("head", ga_hit["cacheHits"])

        # Cold backend restart persistence check
        fresh_router = build_default_router(self.data_dir, MODELS_DIR)
        st_cold, cold_det = fresh_router.handle_get(f"/api/models/{mid_a}")
        self.assertEqual(st_cold, 200, cold_det)
        self.assertEqual(cold_det["geometryConfigRevision"], geom_rev_a1)
        hs_sec = next(
            s for s in cold_det["configurationSchema"]["sections"] if s["id"] == "anatomy.headSculpt"
        )
        eye_field = next(f for f in hs_sec["fields"] if f["key"] == "eyeHalfWRatio")
        self.assertAlmostEqual(eye_field["value"], 1.4)


if __name__ == "__main__":
    unittest.main()
