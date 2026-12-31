"""Automated backend tests for ANAT-224E.3A:
Derived Metric Expression Validation and Dependency Analysis Hardening.
"""

from __future__ import annotations

import array
import dataclasses
import hashlib
import shutil
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, Tuple

from python_backend.core.expressions import (
    MAX_AST_DEPTH,
    MAX_AST_NODES,
    MAX_DEPENDENCY_DEPTH,
    MAX_EXPRESSION_LENGTH,
    CompiledMetricGraph,
    ExpressionError,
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
from python_backend.models.loader import ModelLoader, load_model_definition
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.metrics import REQUIRED_BODY_METRICS, REQUIRED_HEAD_METRICS
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.model_schema import ModelDefinition
from python_backend.schemas.parameter_schema import SchemaValidationError
from python_backend.server import build_default_router
from python_backend.services.expression_validator import (
    build_representative_input_samples,
    get_allowed_expression_parameters,
    validate_model_expressions,
)
from python_backend.services.model_service import ModelService
from python_backend.services.parameter_deleter import evaluate_parameter_deletion_eligibility
from python_backend.services.parameter_dependencies import analyze_parameter_dependencies

MODELS_DIR = Path(__file__).resolve().parents[2] / "data" / "models"


class _DummyComponent(ComponentPlugin):
    def __init__(self, pid: str) -> None:
        self.plugin_id = pid

    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, Any],
    ) -> ComponentOutput:
        mesh = MeshData(
            positions=array.array("f", [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]),
            uvs=array.array("f", [0.0, 0.0, 1.0, 0.0, 0.0, 1.0]),
            indices=array.array("I", [0, 1, 2]),
        )
        mesh.finalize()
        return ComponentOutput(component_id="core", meshes={"shell": mesh})


class _CustomSectionFamilyPlugin(ModelFamilyPlugin):
    """Synthetic plugin declaring a non-convention expression section (`chassisFormulas`)."""

    family_id = "chassis_family"

    def __init__(self) -> None:
        self._comp = _DummyComponent("chassis_family.core")

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {self._comp.plugin_id: self._comp}

    def get_expression_sections(self, model: ModelDefinition) -> Tuple[str, ...]:
        return ("chassisFormulas",)

    def get_required_metric_outputs(self, model: ModelDefinition) -> Dict[str, Tuple[str, ...]]:
        return {"chassisFormulas": ("base_span", "derived_reach")}


class _NoExprFamilyPlugin(ModelFamilyPlugin):
    """Synthetic plugin with no expression sections at all."""

    family_id = "plain_family"

    def __init__(self) -> None:
        self._comp = _DummyComponent("plain_family.core")

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {self._comp.plugin_id: self._comp}


def _write_synthetic_model(
    root_dir: Path,
    model_id: str,
    *,
    plugin: str,
    parameters: Dict[str, Any],
    anatomy: Dict[str, Any],
) -> Path:
    mdir = root_dir / model_id
    (mdir / "components").mkdir(parents=True, exist_ok=True)
    (mdir / "presets").mkdir(parents=True, exist_ok=True)
    (mdir / "manifest.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "model_id": model_id,
                "model_version": "1.0.0",
                "family": plugin,
                "label": model_id,
                "description": "Synthetic test model",
                "plugin": plugin,
                "status": "published",
                "capabilities": {"exportObj": True},
                "resolutions": {"low": {"segs": 4}},
                "modes": [{"id": "main", "label": "Main", "defaultCategory": "general"}],
                "components": ["components/core.yaml"],
            }
        ),
        encoding="utf-8",
    )
    (mdir / "parameters.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "categories": [
                    {
                        "id": "general",
                        "label": "General",
                        "group": "main",
                        "order": 0,
                        "component": "core",
                    }
                ],
                "parameters": parameters,
            }
        ),
        encoding="utf-8",
    )
    (mdir / "anatomy.yaml").write_text(dump_yaml(anatomy), encoding="utf-8")
    (mdir / "profiles.yaml").write_text(dump_yaml({"schema_version": "1.0"}), encoding="utf-8")
    (mdir / "materials.yaml").write_text(dump_yaml({"schema_version": "1.0"}), encoding="utf-8")
    (mdir / "components" / "core.yaml").write_text(
        dump_yaml(
            {
                "id": "core",
                "label": "Core",
                "plugin": f"{plugin}.core",
                "optional": False,
                "defaultEnabled": True,
            }
        ),
        encoding="utf-8",
    )
    return mdir


def _base_all_types_parameters() -> Dict[str, Any]:
    return {
        "boundFloat": {
            "type": "float",
            "scope": "component",
            "group": "main",
            "component": "core",
            "affectsComponents": ["core"],
            "category": "general",
            "order": 0,
            "label": "Bound Float",
            "default": 0.0,
            "min": -1.0,
            "max": 1.0,
            "step": 0.05,
        },
        "boundFloatB": {
            "type": "float",
            "scope": "component",
            "group": "main",
            "component": "core",
            "affectsComponents": ["core"],
            "category": "general",
            "order": 1,
            "label": "Bound Float B",
            "default": 0.0,
            "min": -1.0,
            "max": 1.0,
            "step": 0.05,
        },
        "boundInt": {
            "type": "integer",
            "scope": "component",
            "group": "main",
            "component": "core",
            "affectsComponents": ["core"],
            "category": "general",
            "order": 2,
            "label": "Bound Int",
            "default": 2,
            "min": 1,
            "max": 5,
            "step": 1,
        },
        "unboundFloat": {
            "type": "float",
            "scope": "component",
            "group": "main",
            "component": "core",
            "affectsComponents": [],
            "category": "general",
            "order": 3,
            "label": "Unbound Float",
            "bindingStatus": "unbound",
            "default": 0.5,
            "min": 0.0,
            "max": 1.0,
            "step": 0.1,
        },
        "flagBool": {
            "type": "boolean",
            "scope": "component",
            "group": "main",
            "component": "core",
            "affectsComponents": ["core"],
            "category": "general",
            "order": 4,
            "label": "Flag Bool",
            "default": False,
        },
        "modeEnum": {
            "type": "enum",
            "scope": "component",
            "group": "main",
            "component": "core",
            "affectsComponents": ["core"],
            "category": "general",
            "order": 5,
            "label": "Mode Enum",
            "default": "a",
            "options": [{"value": "a", "label": "A"}, {"value": "b", "label": "B"}],
        },
        "tintColor": {
            "type": "color",
            "scope": "component",
            "group": "main",
            "component": "core",
            "affectsComponents": ["core"],
            "category": "general",
            "order": 6,
            "label": "Tint Color",
            "default": "#aabbcc",
        },
        "offsetVec": {
            "type": "vector",
            "scope": "component",
            "group": "main",
            "component": "core",
            "affectsComponents": ["core"],
            "category": "general",
            "order": 7,
            "label": "Offset Vec",
            "vectorSize": 3,
            "default": [0.0, 0.0, 0.0],
            "min": -1.0,
            "max": 1.0,
            "step": 0.1,
        },
        "tagStr": {
            "type": "string",
            "scope": "component",
            "group": "main",
            "component": "core",
            "affectsComponents": ["core"],
            "category": "general",
            "order": 8,
            "label": "Tag Str",
            "default": "alpha",
        },
    }


class ExpressionValidationHardeningTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = Path(tempfile.mkdtemp(prefix="anatomia_expr_harden_"))
        self.registry = PluginRegistry()
        self.registry.register_family(HumanFamilyPlugin())
        self.registry.register_family(_CustomSectionFamilyPlugin())
        self.registry.register_family(_NoExprFamilyPlugin())

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    # 1 & 24. Existing human expressions pass all hardened checks & geometry stays invariant
    def test_01_existing_human_expressions_and_geometry_invariance(self) -> None:
        loader = ModelLoader(MODELS_DIR, registry=self.registry)
        human = loader.load("human")

        graphs = validate_model_expressions(human, registry=self.registry)
        self.assertEqual(set(graphs.keys()), {"derivedHeadMetrics", "derivedBodyMetrics"})
        self.assertEqual(len(REQUIRED_HEAD_METRICS), 60)
        self.assertEqual(len(REQUIRED_BODY_METRICS), 24)
        for key in REQUIRED_HEAD_METRICS:
            self.assertIn(key, human.anatomy["derivedHeadMetrics"])
        for key in REQUIRED_BODY_METRICS:
            self.assertIn(key, human.anatomy["derivedBodyMetrics"])

        # Geometry invariance check (deterministic full-body generation)
        engine = CompositionEngine(self.registry)
        opts = GenerationOptions(resolution="low", enabled_components=("head", "body"), include_body=True)
        res1 = engine.generate(human, human.default_values(), opts, use_cache=False)
        res2 = engine.generate(human, human.default_values(), opts, use_cache=False)
        h1 = hashlib.sha256(res1.components["head"].meshes["bust"].positions.tobytes()).hexdigest()
        h2 = hashlib.sha256(res2.components["head"].meshes["bust"].positions.tobytes()).hexdigest()
        self.assertEqual(h1, h2)
        self.assertEqual(res1.vertex_count, 12805)
        self.assertEqual(res1.triangle_count, 22468)

    # 2, 3, 4, 5. Bound numeric accepted; unbound, boolean/enum/color/vector/string, unknown rejected
    def test_02_allowed_and_disallowed_parameter_references(self) -> None:
        params = _base_all_types_parameters()

        # Valid bound float + bound integer
        valid_dir = _write_synthetic_model(
            self.tmp_dir,
            "valid_chassis",
            plugin="chassis_family",
            parameters=params,
            anatomy={
                "schema_version": "1.0",
                "chassisFormulas": {
                    "base_span": "1.5 + boundFloat * 0.25 + boundInt * 0.1",
                    "derived_reach": "base_span * 1.2 + boundFloatB * 0.1",
                },
            },
        )
        loaded = load_model_definition(valid_dir, registry=self.registry)
        self.assertEqual(loaded.parameters["unboundFloat"].binding_status, "unbound")
        self.assertEqual(
            set(get_allowed_expression_parameters(loaded.parameters).keys()),
            {"boundFloat", "boundFloatB", "boundInt"},
        )

        disallowed_cases = [
            ("unboundFloat", "unbound parameter 'unboundFloat'"),
            ("flagBool", "non-numeric parameter 'flagBool'"),
            ("modeEnum", "non-numeric parameter 'modeEnum'"),
            ("tintColor", "non-numeric parameter 'tintColor'"),
            ("offsetVec", "non-numeric parameter 'offsetVec'"),
            ("tagStr", "non-numeric parameter 'tagStr'"),
            ("doesNotExist", "undefined symbol 'doesNotExist'"),
        ]
        for sym, expected_substr in disallowed_cases:
            bad_dir = _write_synthetic_model(
                self.tmp_dir,
                f"bad_ref_{sym}",
                plugin="chassis_family",
                parameters=params,
                anatomy={
                    "schema_version": "1.0",
                    "chassisFormulas": {
                        "base_span": f"1.0 + {sym}",
                        "derived_reach": "base_span + 0.5",
                    },
                },
            )
            with self.assertRaises(SchemaValidationError) as ctx:
                load_model_definition(bad_dir, registry=self.registry)
            self.assertIn(expected_substr, str(ctx.exception))

    # 6, 7, 8. Plugin-declared sections, plugins without expression sections, missing required outputs
    def test_03_plugin_sections_no_expr_plugins_and_missing_required_outputs(self) -> None:
        params = _base_all_types_parameters()

        # Plugin with NO expression sections works unchanged even with arbitrary non-expr anatomy dicts
        plain_dir = _write_synthetic_model(
            self.tmp_dir,
            "plain_ok",
            plugin="plain_family",
            parameters=params,
            anatomy={
                "schema_version": "1.0",
                "metadataNotes": {"note": "not an expression +++"},
                "shape": {"radius": 1.0},
            },
        )
        loaded_plain = load_model_definition(plain_dir, registry=self.registry)
        self.assertEqual(loaded_plain.model_id, "plain_ok")

        # Missing required output metric key on custom plugin rejected
        missing_out_dir = _write_synthetic_model(
            self.tmp_dir,
            "missing_out",
            plugin="chassis_family",
            parameters=params,
            anatomy={
                "schema_version": "1.0",
                "chassisFormulas": {
                    "base_span": "1.0 + boundFloat * 0.2",
                    # missing required 'derived_reach'
                },
            },
        )
        with self.assertRaises(SchemaValidationError) as ctx:
            load_model_definition(missing_out_dir, registry=self.registry)
        self.assertIn("missing required output metric", str(ctx.exception))
        self.assertIn("derived_reach", str(ctx.exception))

        # Missing required human metric key rejected on human draft
        data_dir = self.tmp_dir / "human_req_data"
        router = build_default_router(data_dir, MODELS_DIR)
        st, draft = router.handle_post("/api/models/human/drafts", {"name": "Missing Key Draft"})
        self.assertEqual(st, 201, draft)
        draft_storage = router.drafts._draft_storage  # type: ignore[union-attr]
        cdir = draft_storage.resolve_draft_content_dir(draft_storage.resolve_draft_dir(draft["draftId"]))
        anat = load_yaml_file(cdir / "anatomy.yaml")
        del anat["derivedHeadMetrics"]["eye_radius"]
        with self.assertRaises(SchemaValidationError) as ctx_h:
            router.drafts.update_draft_files(  # type: ignore[union-attr]
                draft["draftId"], draft["modelRevision"], {"anatomy.yaml": dump_yaml(anat)}
            )
        self.assertIn("eye_radius", str(ctx_h.exception))

    # 9, 10, 11, 12, 13. Symbol collisions, direct/transitive cycles, complexity & depth limits
    def test_04_collisions_cycles_complexity_and_depth_limits(self) -> None:
        # Symbol collision with bound input
        with self.assertRaises(ExpressionError):
            CompiledMetricGraph({"x": "x + 1"}, allowed_inputs={"x"})

        # Symbol collision with built-in function
        with self.assertRaises(ExpressionError):
            CompiledMetricGraph({"clamp": "1.0"}, allowed_inputs=set())

        # Symbol collision with declared non-numeric parameter via model validator
        params = _base_all_types_parameters()
        coll_dir = _write_synthetic_model(
            self.tmp_dir,
            "collision_model",
            plugin="chassis_family",
            parameters=params,
            anatomy={
                "schema_version": "1.0",
                "chassisFormulas": {
                    "base_span": "1.0",
                    "derived_reach": "base_span",
                    "flagBool": "2.0",
                },
            },
        )
        with self.assertRaises(SchemaValidationError) as ctx_c:
            load_model_definition(coll_dir, registry=self.registry)
        self.assertIn("conflicts with declared parameter 'flagBool'", str(ctx_c.exception))

        # Direct self-cycle (a -> a)
        with self.assertRaises(ExpressionError) as ctx_self:
            CompiledMetricGraph({"a": "a + 1.0"}, allowed_inputs=set())
        self.assertIn("Circular dependency", str(ctx_self.exception))

        # Transitive cycle (a -> b -> c -> a)
        with self.assertRaises(ExpressionError) as ctx_trans:
            CompiledMetricGraph(
                {"a": "b + 1.0", "b": "c + 1.0", "c": "a + 1.0"},
                allowed_inputs=set(),
            )
        self.assertIn("Circular dependency", str(ctx_trans.exception))

        # Excessive expression length
        long_expr = " + ".join(["1.0"] * ((MAX_EXPRESSION_LENGTH // 5) + 50))
        with self.assertRaises(ExpressionError) as ctx_len:
            CompiledMetricGraph({"a": long_expr}, allowed_inputs=set())
        self.assertIn("maximum length", str(ctx_len.exception))

        # Excessive AST node count (> MAX_AST_NODES) with shallow depth (wide min(...) call)
        many_args = ", ".join(["1"] * (MAX_AST_NODES + 5))
        with self.assertRaises(ExpressionError) as ctx_nodes:
            CompiledMetricGraph({"a": f"min({many_args})"}, allowed_inputs=set())
        self.assertIn("maximum AST complexity", str(ctx_nodes.exception))

        # Excessive AST nesting depth (> MAX_AST_DEPTH) — iterative, never RecursionError
        deep_expr = "1.0"
        for _ in range(MAX_AST_DEPTH + 10):
            deep_expr = f"abs({deep_expr})"
        with self.assertRaises(ExpressionError) as ctx_ast_depth:
            CompiledMetricGraph({"a": deep_expr}, allowed_inputs=set())
        self.assertIn("maximum nesting depth", str(ctx_ast_depth.exception))

        # Excessive metric dependency chain depth (> MAX_DEPENDENCY_DEPTH)
        chain_exprs: Dict[str, Any] = {"m_0": "1.0"}
        for i in range(1, MAX_DEPENDENCY_DEPTH + 5):
            chain_exprs[f"m_{i}"] = f"m_{i - 1} + 0.01"
        with self.assertRaises(ExpressionError) as ctx_dep_depth:
            CompiledMetricGraph(chain_exprs, allowed_inputs=set())
        self.assertIn("dependency chain depth", str(ctx_dep_depth.exception))

    # 14, 15, 16, 17, 18, 19, 20. Numerical safety across defaults, all_min/all_max, and single-param boundaries
    def test_05_numerical_safety_and_boundary_sampling(self) -> None:
        params = _base_all_types_parameters()

        # Verify bounded linear sampling covers defaults, all_min, all_max, and per-param min/max
        allowed = get_allowed_expression_parameters(
            load_model_definition(
                _write_synthetic_model(
                    self.tmp_dir,
                    "sample_check",
                    plugin="chassis_family",
                    parameters=params,
                    anatomy={
                        "schema_version": "1.0",
                        "chassisFormulas": {
                            "base_span": "1.0 + boundFloat * 0.1",
                            "derived_reach": "base_span + boundFloatB * 0.1",
                        },
                    },
                ),
                registry=self.registry,
            ).parameters
        )
        samples = build_representative_input_samples(allowed, {"boundFloat", "boundFloatB"})
        labels = [lbl for lbl, _ in samples]
        self.assertIn("defaults", labels)
        self.assertIn("all_min", labels)
        self.assertIn("all_max", labels)
        self.assertIn("param_min:boundFloat", labels)
        self.assertIn("param_max:boundFloat", labels)
        self.assertIn("param_min:boundFloatB", labels)
        self.assertIn("param_max:boundFloatB", labels)

        # Case A: Fails at defaults (division by zero)
        cases = [
            (
                "div_zero_default",
                "1.0 / boundFloat",
                "defaults",
                "division by zero",
            ),
            # Case B: Passes at defaults (1/(0+1)=1), fails at all_min (1/(-1+1)=div0)
            (
                "div_zero_min",
                "1.0 / (boundFloat + 1.0)",
                "all_min",
                "division by zero",
            ),
            # Case C: Passes at defaults (1), all_min (1), and all_max (1),
            # fails ONLY at individual parameter boundary param_min:boundFloat (a=-1, b=0 -> 1/0)!
            (
                "div_zero_single_param_boundary",
                "1.0 / (boundFloat - boundFloatB + 1.0)",
                "param_min:boundFloat",
                "division by zero",
            ),
            # Case D: Invalid sqrt domain at all_min (sqrt(-0.5))
            (
                "sqrt_domain_min",
                "sqrt(0.5 + boundFloat)",
                "all_min",
                "invalid square root domain",
            ),
            # Case E: Excessive exponentiation
            (
                "excessive_pow",
                "(2.0 + boundFloat) ** 64",
                "defaults",
                "excessive exponentiation",
            ),
            # Case F: Arithmetic overflow / non-finite intermediate value ((1e200 * 1e200) * 0.0)
            (
                "intermediate_overflow",
                "(1e200 * 1e200) * 0.0 + boundFloat",
                "defaults",
                "non-finite",
            ),
            # Case G: Negative base to fractional exponent -> complex domain error
            (
                "negative_fractional_pow",
                "(-1.0 + boundFloat * 0.1) ** 0.5",
                "defaults",
                "invalid mathematical domain",
            ),
        ]

        for name, expr, expected_config, expected_reason in cases:
            mdir = _write_synthetic_model(
                self.tmp_dir,
                f"num_{name}",
                plugin="chassis_family",
                parameters=params,
                anatomy={
                    "schema_version": "1.0",
                    "chassisFormulas": {
                        "base_span": expr,
                        "derived_reach": "base_span + 1.0",
                    },
                },
            )
            with self.assertRaises(SchemaValidationError) as ctx:
                load_model_definition(mdir, registry=self.registry)
            err_msg = str(ctx.exception)
            self.assertIn("chassisFormulas", err_msg, f"{name}: missing section in {err_msg}")
            self.assertIn("base_span", err_msg, f"{name}: missing metric in {err_msg}")
            self.assertIn(expected_config, err_msg, f"{name}: missing config '{expected_config}' in {err_msg}")
            self.assertIn(expected_reason, err_msg, f"{name}: missing reason '{expected_reason}' in {err_msg}")

    # 21, 22, 23. Dependency analyzer consistency, deletion protection, incomplete analysis, & load failure isolation
    def test_06_dependency_consistency_incomplete_analysis_and_catalog_isolation(self) -> None:
        params = _base_all_types_parameters()
        good_dir = _write_synthetic_model(
            self.tmp_dir,
            "good_chassis",
            plugin="chassis_family",
            parameters=params,
            anatomy={
                "schema_version": "1.0",
                "chassisFormulas": {
                    "base_span": "1.5 + boundFloat * 0.2",
                    "derived_reach": "base_span * 1.1",
                    "final_offset": "derived_reach + 0.5",
                },
            },
        )
        # Sibling broken model with bad expression in the same models directory
        _write_synthetic_model(
            self.tmp_dir,
            "broken_chassis",
            plugin="chassis_family",
            parameters=params,
            anatomy={
                "schema_version": "1.0",
                "chassisFormulas": {
                    "base_span": "1.0 + unboundFloat",
                    "derived_reach": "base_span",
                },
            },
        )

        # Catalog isolation: broken_chassis isolated to errors[], good_chassis loads & caches cleanly
        loader = ModelLoader(self.tmp_dir, registry=self.registry)
        model_svc = ModelService(loader, self.registry)
        catalog = model_svc.list_catalog()
        loaded_ids = [m["modelId"] for m in catalog["models"]]
        error_ids = [e["modelId"] for e in catalog["errors"]]
        self.assertIn("good_chassis", loaded_ids)
        self.assertIn("broken_chassis", error_ids)

        good_model = load_model_definition(good_dir, registry=self.registry)
        # Make an editable draft view for dependency & deletion safety testing
        draft_view = dataclasses.replace(good_model, origin="user-defined", status="draft", draft_id="draft_good")

        # Direct + transitive + multi-hop expression dependency found in plugin-declared `chassisFormulas`
        rep_bound = analyze_parameter_dependencies(
            draft_view, "boundFloat", registry=self.registry, require_complete=False
        )
        self.assertTrue(rep_bound["analysisComplete"])
        self.assertEqual(rep_bound["counts"]["directExpressions"], 1)
        self.assertEqual(rep_bound["counts"]["transitiveExpressions"], 2)
        by_metric = {e["metric"]: e for e in rep_bound["referencingExpressions"]}
        self.assertEqual(by_metric["base_span"]["section"], "chassisFormulas")
        self.assertEqual(by_metric["base_span"]["referenceType"], "direct")
        self.assertEqual(by_metric["derived_reach"]["via"], ["base_span"])
        self.assertEqual(by_metric["final_offset"]["via"], ["derived_reach", "base_span"])
        self.assertEqual(rep_bound["deletionSafety"]["safetyStatus"], "blocked")
        self.assertFalse(rep_bound["deletionSafety"]["deletable"])

        # Unbound unused parameter IS safely deletable when all declared sections are valid
        rep_unbound = analyze_parameter_dependencies(
            draft_view, "unboundFloat", registry=self.registry, require_complete=False
        )
        self.assertTrue(rep_unbound["analysisComplete"])
        self.assertEqual(rep_unbound["deletionSafety"]["safetyStatus"], "potentially_safe")
        self.assertTrue(rep_unbound["deletionSafety"]["deletable"])

        # Unanalyzable/corrupt declared expression section MUST report incomplete analysis & block deletion!
        corrupt_anatomy = {
            "schema_version": "1.0",
            "chassisFormulas": {
                "base_span": "invalid ++ syntax ***",
                "derived_reach": "1.0",
            },
        }
        corrupt_draft = dataclasses.replace(draft_view, anatomy=corrupt_anatomy)
        rep_corrupt = analyze_parameter_dependencies(
            corrupt_draft, "unboundFloat", registry=self.registry, require_complete=False
        )
        self.assertFalse(rep_corrupt["analysisComplete"])
        self.assertGreater(len(rep_corrupt["incompleteSources"]), 0)
        self.assertEqual(rep_corrupt["deletionSafety"]["safetyStatus"], "blocked")
        self.assertFalse(rep_corrupt["deletionSafety"]["deletable"])
        blocked = evaluate_parameter_deletion_eligibility(corrupt_draft, "unboundFloat", rep_corrupt)
        self.assertIsNotNone(blocked)
        self.assertEqual(blocked[0], "incomplete_dependency_analysis")


if __name__ == "__main__":
    unittest.main()
