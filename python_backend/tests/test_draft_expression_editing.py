"""Automated backend tests for ANAT-224E.3B:
Derived Metric Expression Editing (preview, transactional save, validation,
dependency synchronization, concurrency, rollback, and isolation).
"""

from __future__ import annotations

import array
import hashlib
import shutil
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest.mock import patch

from python_backend.api.router import APIRouter
from python_backend.core.expressions import (
    MAX_AST_DEPTH,
    MAX_AST_NODES,
    MAX_EXPRESSION_LENGTH,
    CompiledMetricGraph,
)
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
from python_backend.plugins.human.metrics import (
    clear_graph_cache,
    graph_cache_size_for_model,
)
from python_backend.schemas.model_schema import ModelDefinition
from python_backend.server import build_default_router
from python_backend.services.config_preview import ConfigurationPreviewService
from python_backend.services.draft_service import DraftService
from python_backend.services.expression_validator import get_allowed_expression_parameters
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.parameter_dependencies import ParameterDependencyService
from python_backend.services.preset_service import PresetService

MODELS_DIR = Path(__file__).resolve().parents[2] / "data" / "models"


def _hash_generate(payload: Dict[str, Any]) -> str:
    h = hashlib.sha256()
    comps = payload.get("components", {})
    for cid in sorted(comps.keys()):
        meshes = comps[cid].get("meshes", {})
        for mname in sorted(meshes.keys()):
            h.update(f"{cid}:{mname}".encode("utf-8"))
            h.update(str(meshes[mname].get("positions", "")).encode("utf-8"))
            h.update(str(meshes[mname].get("indices", "")).encode("utf-8"))
    return h.hexdigest()


class _SynthExprComponent(ComponentPlugin):
    """Evaluates plugin-declared `chassisFormulas`; injects NaN vertex if `base_span >= 10.0`."""

    plugin_id = "synth_expr.core"

    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, Any],
    ) -> ComponentOutput:
        allowed = get_allowed_expression_parameters(model.parameters)
        inputs = {pid: float(parameters[pid]) for pid in allowed}
        graph = CompiledMetricGraph(model.anatomy["chassisFormulas"], set(inputs.keys()))
        derived = graph.evaluate(inputs)
        span = float(derived["base_span"])
        reach = float(derived["derived_reach"])
        if span >= 10.0:
            positions = array.array("f", [0.0, 0.0, 0.0, float("nan"), 1.0, 0.0, 0.0, 1.0, 0.0])
        else:
            positions = array.array("f", [0.0, 0.0, 0.0, span, 0.0, 0.0, 0.0, reach, 0.0])
        mesh = MeshData(
            positions=positions,
            uvs=array.array("f", [0.0, 0.0, 1.0, 0.0, 0.0, 1.0]),
            indices=array.array("I", [0, 1, 2]),
        )
        mesh.finalize()
        return ComponentOutput(component_id="core", meshes={"shell": mesh})


class _SynthExprFamily(ModelFamilyPlugin):
    family_id = "synth_expr"

    def __init__(self) -> None:
        self._comp = _SynthExprComponent()

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {self._comp.plugin_id: self._comp}

    def get_expression_sections(self, model: ModelDefinition) -> Tuple[str, ...]:
        return ("chassisFormulas",)

    def get_required_metric_outputs(self, model: ModelDefinition) -> Dict[str, Tuple[str, ...]]:
        return {"chassisFormulas": ("base_span", "derived_reach")}


def _write_synth_expr_model(models_dir: Path, model_id: str = "synth_expr_model") -> None:
    root = models_dir / model_id
    (root / "components").mkdir(parents=True, exist_ok=True)
    (root / "presets").mkdir(parents=True, exist_ok=True)
    (root / "manifest.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "model_id": model_id,
                "model_version": "1.0.0",
                "family": "synth_expr",
                "label": "Synthetic Expr Model",
                "description": "Synthetic plugin-declared expression model.",
                "plugin": "synth_expr",
                "status": "published",
                "capabilities": {"exportObj": True},
                "resolutions": {"low": {"segs": 4}},
                "modes": [{"id": "main", "label": "Main", "defaultCategory": "general"}],
                "components": ["components/core.yaml"],
            }
        ),
        encoding="utf-8",
    )
    (root / "parameters.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "categories": [
                    {"id": "general", "label": "General", "group": "main", "order": 0, "component": "core"}
                ],
                "parameters": {
                    "spanScale": {
                        "type": "float",
                        "scope": "component",
                        "group": "main",
                        "component": "core",
                        "affectsComponents": ["core"],
                        "category": "general",
                        "order": 0,
                        "label": "Span Scale",
                        "default": 0.0,
                        "min": -1.0,
                        "max": 1.0,
                        "step": 0.05,
                    },
                    "reachBias": {
                        "type": "float",
                        "scope": "component",
                        "group": "main",
                        "component": "core",
                        "affectsComponents": ["core"],
                        "category": "general",
                        "order": 1,
                        "label": "Reach Bias",
                        "default": 0.0,
                        "min": -1.0,
                        "max": 1.0,
                        "step": 0.05,
                    },
                    "unboundSlider": {
                        "type": "float",
                        "scope": "component",
                        "group": "main",
                        "component": "core",
                        "affectsComponents": [],
                        "category": "general",
                        "order": 2,
                        "label": "Unbound Slider",
                        "bindingStatus": "unbound",
                        "default": 0.5,
                        "min": 0.0,
                        "max": 1.0,
                        "step": 0.1,
                    },
                    "modeToggle": {
                        "type": "boolean",
                        "scope": "component",
                        "group": "main",
                        "component": "core",
                        "affectsComponents": ["core"],
                        "category": "general",
                        "order": 3,
                        "label": "Mode Toggle",
                        "default": False,
                    },
                },
            }
        ),
        encoding="utf-8",
    )
    (root / "anatomy.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "chassisFormulas": {
                    "base_span": "1.5 + spanScale * 0.25",
                    "derived_reach": "base_span * 1.1",
                },
                "customPluginPrivate": {"keep": "untouched"},
            }
        ),
        encoding="utf-8",
    )
    (root / "profiles.yaml").write_text(dump_yaml({"schema_version": "1.0"}), encoding="utf-8")
    (root / "materials.yaml").write_text(dump_yaml({"schema_version": "1.0"}), encoding="utf-8")
    (root / "components" / "core.yaml").write_text(
        dump_yaml(
            {
                "id": "core",
                "label": "Core",
                "plugin": "synth_expr.core",
                "optional": False,
                "defaultEnabled": True,
            }
        ),
        encoding="utf-8",
    )


class DraftExpressionEditingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="anatomia_expr_edit_"))
        self.data_dir = self.tmp_dir / "data"
        self.router = build_default_router(self.data_dir, MODELS_DIR)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _create_human_draft(self, name: str = "Expr Draft") -> Dict[str, Any]:
        st, body = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(st, 201, body)
        return body

    # 1, 18, 20. Valid expression edit (head & body), YAML preservation, no-op, cold restart
    def test_01_valid_expression_edit_noop_preservation_and_cold_restart(self) -> None:
        draft = self._create_human_draft("Valid Expression Draft")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]

        st_det, det0 = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_det, 200)
        rev0 = det0["modelRevision"]
        geom_rev0 = det0["geometryConfigRevision"]

        # Verify schema exposes both expression sections with referencedParameters / referencedMetrics
        sec_by_id = {s["id"]: s for s in det0["configurationSchema"]["sections"]}
        head_sec = sec_by_id["anatomy.derivedHeadMetrics"]
        self.assertTrue(head_sec["editable"])
        self.assertEqual(head_sec["kind"], "expressions")
        self.assertFalse(head_sec["allowAddRemoveKeys"])
        nose_field = next(f for f in head_sec["fields"] if f["key"] == "nose_width")
        self.assertEqual(nose_field["type"], "expression")
        self.assertTrue(nose_field["requiredOutput"])
        self.assertEqual(nose_field["referencedParameters"], ["gender", "noseWidth"])

        _, gen0 = self.router.handle_post(
            f"/api/models/{model_id}/generate", {"resolution": "low", "includeBody": True}
        )
        hash0 = _hash_generate(gen0)

        new_nose_expr = "0.072 + gender * 0.012 + noseWidth * 0.022"
        new_hscale_expr = "1.02 + height * 0.15"
        st_save, saved = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": rev0,
                "changes": {
                    "anatomy": {
                        "derivedHeadMetrics": {"nose_width": new_nose_expr},
                        "derivedBodyMetrics": {"hScale": new_hscale_expr},
                    }
                },
            },
        )
        self.assertEqual(st_save, 200, saved)
        self.assertFalse(saved["noOp"])
        self.assertNotEqual(saved["modelRevision"], rev0)
        self.assertNotEqual(saved["geometryConfigRevision"], geom_rev0)

        _, gen1 = self.router.handle_post(
            f"/api/models/{model_id}/generate", {"resolution": "low", "includeBody": True}
        )
        self.assertNotEqual(_hash_generate(gen1), hash0)

        # No-op save with identical trimmed formula creates zero snapshot and leaves revisions intact
        rev1 = saved["modelRevision"]
        geom_rev1 = saved["geometryConfigRevision"]
        st_noop, noop = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": rev1,
                "changes": {
                    "anatomy": {
                        "derivedHeadMetrics": {"nose_width": f"  {new_nose_expr}  "},
                    }
                },
            },
        )
        self.assertEqual(st_noop, 200, noop)
        self.assertTrue(noop["noOp"])
        self.assertEqual(noop["modelRevision"], rev1)
        self.assertEqual(noop["geometryConfigRevision"], geom_rev1)

        # Cold backend restart persistence
        fresh_router = build_default_router(self.data_dir, MODELS_DIR)
        st_cold, cold_det = fresh_router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_cold, 200)
        self.assertEqual(cold_det["geometryConfigRevision"], geom_rev1)
        cold_head = next(
            s for s in cold_det["configurationSchema"]["sections"] if s["id"] == "anatomy.derivedHeadMetrics"
        )
        cold_nose = next(f for f in cold_head["fields"] if f["key"] == "nose_width")
        self.assertEqual(cold_nose["value"], new_nose_expr)

        # Unrelated YAML fields preserved (e.g. headSculpt untouched)
        draft_storage = fresh_router.drafts._draft_storage  # type: ignore[union-attr]
        cdir = draft_storage.resolve_draft_content_dir(draft_storage.resolve_draft_dir(draft_id))
        anat = load_yaml_file(cdir / "anatomy.yaml")
        self.assertEqual(anat["eyebrows"]["strandCount"], 46)
        self.assertIn("headSculpt", anat)

    # 2, 3, 4, 14. Plugin-declared custom section, unknown/new key rejection, Tier C 422 blocking
    def test_02_plugin_declared_expression_section_and_tier_c_blocking_422(self) -> None:
        synth_models = self.tmp_dir / "synth_models"
        _write_synth_expr_model(synth_models)
        draft_storage = DraftStorage(self.data_dir, packaged_models_dir=synth_models)
        draft_storage.ensure_initialized()
        registry = PluginRegistry()
        registry.register_family(_SynthExprFamily())
        loader = ModelLoader(synth_models, draft_storage=draft_storage, registry=registry)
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

        st_c, draft = router.handle_post("/api/models/synth_expr_model/drafts", {"name": "Synth Expr Draft"})
        self.assertEqual(st_c, 201, draft)
        mid = draft["modelId"]
        rev0 = draft["modelRevision"]

        # Valid edit on plugin-declared non-convention section `chassisFormulas`
        st_ok, saved = router.handle_patch(
            f"/api/models/{mid}/configuration",
            {
                "expectedModelRevision": rev0,
                "changes": {"anatomy": {"chassisFormulas": {"base_span": "2.0 + spanScale * 0.3"}}},
            },
        )
        self.assertEqual(st_ok, 200, saved)
        rev1 = saved["modelRevision"]
        geom_rev1 = saved["geometryConfigRevision"]

        # Adding a new metric key rejected (400)
        st_add, add_err = router.handle_patch(
            f"/api/models/{mid}/configuration",
            {
                "expectedModelRevision": rev1,
                "changes": {"anatomy": {"chassisFormulas": {"brand_new_metric": "1.0"}}},
            },
        )
        self.assertEqual(st_add, 400, add_err)

        # Undeclared section rejected (400)
        st_unk, unk_err = router.handle_patch(
            f"/api/models/{mid}/configuration",
            {
                "expectedModelRevision": rev1,
                "changes": {"anatomy": {"undeclaredSection": {"x": "1.0"}}},
            },
        )
        self.assertEqual(st_unk, 400, unk_err)

        # Valid AST formula whose runtime output (base_span=12.0 >= 10) produces NaN vertex -> Tier C 422!
        st_422_prev, err_prev = router.handle_post(
            f"/api/models/{mid}/configuration/preview",
            {
                "expectedModelRevision": rev1,
                "changes": {"anatomy": {"chassisFormulas": {"base_span": "12.0 + spanScale * 0.1"}}},
            },
        )
        self.assertEqual(st_422_prev, 422, err_prev)
        self.assertEqual(err_prev.get("code"), "geometry_validation_failed")

        st_422_save, err_save = router.handle_patch(
            f"/api/models/{mid}/configuration",
            {
                "expectedModelRevision": rev1,
                "changes": {"anatomy": {"chassisFormulas": {"base_span": "12.0 + spanScale * 0.1"}}},
            },
        )
        self.assertEqual(st_422_save, 422, err_save)
        self.assertEqual(err_save.get("code"), "geometry_validation_failed")

        # Revisions unchanged after 422
        _, det_after = router.handle_get(f"/api/models/{mid}")
        self.assertEqual(det_after["modelRevision"], rev1)
        self.assertEqual(det_after["geometryConfigRevision"], geom_rev1)

    # 5, 6, 7, 8, 9, 10, 11, 12. Full expression AST, cycle, depth/complexity & boundary validation rejections
    def test_03_reject_invalid_expressions_cycles_limits_and_boundary_failures(self) -> None:
        draft = self._create_human_draft("Invalid Expr Draft")
        model_id = draft["modelId"]
        rev0 = draft["modelRevision"]

        # Create an unbound float and a boolean parameter on the draft
        st_p1, p1 = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev0,
                "parameter": {
                    "id": "customUnboundFloat",
                    "type": "float",
                    "label": "Custom Unbound",
                    "category": "nose",
                    "default": 0.2,
                    "min": 0.0,
                    "max": 1.0,
                    "step": 0.05,
                },
            },
        )
        self.assertEqual(st_p1, 201, p1)
        rev1 = p1["modelRevision"]

        st_p2, p2 = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev1,
                "parameter": {
                    "id": "customFlag",
                    "type": "boolean",
                    "label": "Custom Flag",
                    "category": "nose",
                    "default": False,
                },
            },
        )
        self.assertEqual(st_p2, 201, p2)
        rev2 = p2["modelRevision"]

        wide_args = ", ".join(["1"] * (MAX_AST_NODES + 5))
        deep_expr = "1.0"
        for _ in range(MAX_AST_DEPTH + 6):
            deep_expr = f"abs({deep_expr})"
        long_expr = " + ".join(["0.001"] * ((MAX_EXPRESSION_LENGTH // 8) + 20))

        invalid_exprs = [
            # Unbound parameter
            ({"derivedHeadMetrics": {"nose_width": "0.06 + customUnboundFloat * 0.01"}}, "unbound parameter"),
            # Non-numeric parameter
            ({"derivedHeadMetrics": {"nose_width": "0.06 + customFlag"}}, "unbound parameter"),
            # Unknown identifier
            ({"derivedHeadMetrics": {"nose_width": "0.06 + nonexistentParam"}}, "undefined symbol"),
            # Direct cycle
            ({"derivedHeadMetrics": {"nose_width": "nose_width + 0.01"}}, "Circular dependency"),
            # Transitive cycle (nose_top_y -> nose_base_y -> nose_top_y)
            ({"derivedHeadMetrics": {"nose_top_y": "nose_base_y + 0.05"}}, "Circular dependency"),
            # Invalid AST syntax
            ({"derivedHeadMetrics": {"nose_width": "0.06 + * 2"}}, "syntax error"),
            # Disallowed call / eval attempt
            ({"derivedHeadMetrics": {"nose_width": "__import__('os')"}}, "unsupported or unsafe function"),
            # Excessive length
            ({"derivedHeadMetrics": {"nose_width": long_expr}}, "maximum length"),
            # Excessive AST nodes
            ({"derivedHeadMetrics": {"nose_width": f"min({wide_args})"}}, "maximum AST complexity"),
            # Excessive AST nesting depth
            ({"derivedHeadMetrics": {"nose_width": deep_expr}}, "maximum nesting depth"),
            # Division by zero at defaults
            ({"derivedHeadMetrics": {"nose_width": "0.06 / noseWidth"}}, "division by zero"),
            # Boundary failure at individual parameter boundary param_max:gender (passes at defaults/all_min/all_max!)
            ({"derivedHeadMetrics": {"nose_width": "0.06 / (noseWidth - gender + 1.0)"}}, "param_max:gender"),
            # Invalid sqrt domain at min
            ({"derivedHeadMetrics": {"nose_width": "sqrt(0.2 + noseWidth)"}}, "invalid square root domain"),
            # Excessive exponentiation / overflow
            ({"derivedHeadMetrics": {"nose_width": "(2.0 + noseWidth) ** 64"}}, "excessive exponentiation"),
            # Non-finite intermediate overflow
            ({"derivedHeadMetrics": {"nose_width": "(1e200 * 1e200) * 0.0 + 0.06"}}, "non-finite"),
        ]

        for expr_patch, expected_substr in invalid_exprs:
            st, body = self.router.handle_patch(
                f"/api/models/{model_id}/configuration",
                {"expectedModelRevision": rev2, "changes": {"anatomy": expr_patch}},
            )
            self.assertEqual(st, 400, f"Expected 400 for {expr_patch}, got {st}: {body}")
            self.assertEqual(body.get("code"), "expression_validation_failed", body)
            self.assertIn(expected_substr, body.get("error", ""), f"{expr_patch} -> {body}")

        # Also verify non-string expression value rejected
        st_ns, body_ns = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": rev2, "changes": {"anatomy": {"derivedHeadMetrics": {"nose_width": 0.06}}}},
        )
        self.assertEqual(st_ns, 400, body_ns)

        # Draft untouched after all rejections
        _, det_after = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(det_after["modelRevision"], rev2)

    # 13. Preview disk, snapshot, CompositionEngine cache, AND CompiledMetricGraph cache isolation
    def test_04_expression_preview_zero_disk_and_zero_shared_cache_pollution(self) -> None:
        draft = self._create_human_draft("Preview Isolation Draft")
        model_id = draft["modelId"]
        rev0 = draft["modelRevision"]
        _, det0 = self.router.handle_get(f"/api/models/{model_id}")
        geom_rev0 = det0["geometryConfigRevision"]

        clear_graph_cache()
        self.router.handle_post(f"/api/models/{model_id}/generate", {"resolution": "low", "includeBody": True})
        comp_keys_before = set(self.router.generation._engine._cache.keys())
        graph_count_before = graph_cache_size_for_model(model_id)
        self.assertGreater(graph_count_before, 0)

        st_prev, prev = self.router.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {
                "expectedModelRevision": rev0,
                "changes": {
                    "anatomy": {
                        "derivedHeadMetrics": {"nose_width": "0.078 + gender * 0.01 + noseWidth * 0.024"},
                    }
                },
                "requestSeq": 42,
            },
        )
        self.assertEqual(st_prev, 200, prev)
        self.assertTrue(prev["readOnlyPreview"])
        self.assertTrue(prev["valid"])
        self.assertEqual(prev["requestSeq"], 42)
        self.assertNotEqual(prev["candidateGeometryConfigRevision"], prev["baseGeometryConfigRevision"])

        # Zero shared CompositionEngine OR CompiledMetricGraph cache pollution!
        self.assertEqual(set(self.router.generation._engine._cache.keys()), comp_keys_before)
        self.assertEqual(graph_cache_size_for_model(model_id), graph_count_before)

        # Disk revisions completely unchanged
        _, det_after = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(det_after["modelRevision"], rev0)
        self.assertEqual(det_after["geometryConfigRevision"], geom_rev0)

    # 15, 16, 17, 21. 409 conflict with latest server expression, concurrent race, rollback, packaged protection
    def test_05_conflict_server_schema_concurrent_race_rollback_and_packaged_protection(self) -> None:
        draft = self._create_human_draft("Race & Rollback Expr Draft")
        model_id = draft["modelId"]
        rev0 = draft["modelRevision"]

        # Packaged human protection -> 403
        _, human_det = self.router.handle_get("/api/models/human")
        st_pkg, pkg_err = self.router.handle_patch(
            "/api/models/human/configuration",
            {
                "expectedModelRevision": human_det["modelRevision"],
                "changes": {"anatomy": {"derivedHeadMetrics": {"nose_width": "0.07"}}},
            },
        )
        self.assertEqual(st_pkg, 403, pkg_err)
        self.assertEqual(pkg_err.get("code"), "read_only_model")

        # Concurrent competing expression saves: strictly one 200, one 409 with currentConfigurationSchema
        results: List[Tuple[int, Dict[str, Any]]] = []
        barrier = threading.Barrier(2)

        def _worker(expr: str) -> None:
            barrier.wait()
            results.append(
                self.router.handle_patch(
                    f"/api/models/{model_id}/configuration",
                    {
                        "expectedModelRevision": rev0,
                        "changes": {"anatomy": {"derivedHeadMetrics": {"nose_width": expr}}},
                    },
                )
            )

        expr_a = "0.064 + gender * 0.01 + noseWidth * 0.019"
        expr_b = "0.068 + gender * 0.01 + noseWidth * 0.021"
        t1 = threading.Thread(target=_worker, args=(expr_a,))
        t2 = threading.Thread(target=_worker, args=(expr_b,))
        t1.start()
        t2.start()
        t1.join()
        t2.join()

        self.assertEqual(sorted(r[0] for r in results), [200, 409], results)
        winner = next(r[1] for r in results if r[0] == 200)
        loser = next(r[1] for r in results if r[0] == 409)
        self.assertEqual(loser.get("code"), "revision_conflict")
        self.assertEqual(loser.get("currentModelRevision"), winner["modelRevision"])
        self.assertIn("currentConfigurationSchema", loser)
        srv_head = next(
            s
            for s in loser["currentConfigurationSchema"]["sections"]
            if s["id"] == "anatomy.derivedHeadMetrics"
        )
        srv_nose = next(f for f in srv_head["fields"] if f["key"] == "nose_width")
        self.assertIn(srv_nose["value"], (expr_a, expr_b))

        # Transaction rollback on simulated storage failure
        rev1 = winner["modelRevision"]
        geom_rev1 = winner["geometryConfigRevision"]
        draft_storage = self.router.drafts._draft_storage  # type: ignore[union-attr]
        with patch.object(draft_storage, "commit_draft_snapshot", side_effect=OSError("disk error")):
            st_fail, fail_body = self.router.handle_patch(
                f"/api/models/{model_id}/configuration",
                {
                    "expectedModelRevision": rev1,
                    "changes": {"anatomy": {"derivedHeadMetrics": {"nose_width": "0.075"}}},
                },
            )
        self.assertEqual(st_fail, 500, fail_body)
        _, det_post = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(det_post["modelRevision"], rev1)
        self.assertEqual(det_post["geometryConfigRevision"], geom_rev1)

    # 19. Dependency analysis immediately reflects added & removed parameter references (direct & transitive)
    def test_06_dependency_analysis_syncs_after_expression_add_and_remove(self) -> None:
        draft = self._create_human_draft("Dependency Sync Draft")
        model_id = draft["modelId"]
        rev0 = draft["modelRevision"]

        # `browThickness` is initially NOT referenced by any derivedHeadMetrics expression
        st_d0, dep0 = self.router.handle_get(f"/api/models/{model_id}/parameters/browThickness/dependencies")
        self.assertEqual(st_d0, 200)
        self.assertEqual(dep0["counts"]["referencingExpressions"], 0)
        self.assertEqual(dep0["bindingStatus"], "bound")

        # Add `browThickness` to `brow_y` (which feeds transitive `ear_top_y`, `ear_center_y`, `ear_height`, `ear_width`!)
        st_s1, s1 = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": rev0,
                "changes": {
                    "anatomy": {
                        "derivedHeadMetrics": {
                            "brow_y": "(0.425 + browHeight * 0.045 + browThickness * 0.005) * head_sy"
                        }
                    }
                },
            },
        )
        self.assertEqual(st_s1, 200, s1)

        st_d1, dep1 = self.router.handle_get(f"/api/models/{model_id}/parameters/browThickness/dependencies")
        self.assertEqual(st_d1, 200)
        self.assertEqual(dep1["counts"]["directExpressions"], 1)
        self.assertGreaterEqual(dep1["counts"]["transitiveExpressions"], 4)
        self.assertEqual(dep1["bindingStatus"], "bound")
        self.assertEqual(dep1["deletionSafety"]["safetyStatus"], "blocked")
        self.assertFalse(dep1["deletionSafety"]["deletable"])

        # Remove `browThickness` back out of `brow_y` -> dependency report immediately clears expression refs!
        st_s2, s2 = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": s1["modelRevision"],
                "changes": {
                    "anatomy": {
                        "derivedHeadMetrics": {
                            "brow_y": "(0.425 + browHeight * 0.045) * head_sy"
                        }
                    }
                },
            },
        )
        self.assertEqual(st_s2, 200, s2)

        st_d2, dep2 = self.router.handle_get(f"/api/models/{model_id}/parameters/browThickness/dependencies")
        self.assertEqual(st_d2, 200)
        self.assertEqual(dep2["counts"]["referencingExpressions"], 0)


if __name__ == "__main__":
    unittest.main()
