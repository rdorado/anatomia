"""Automated backend tests for ANAT-224E.4A:
Profile Schema, Station Invariants, and Attachment Validation.
"""

from __future__ import annotations

import copy
import dataclasses
import hashlib
import math
import shutil
import tempfile
import unittest
from array import array
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from python_backend.core.mesh import MeshData, build_uv_sphere
from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_file
from python_backend.models.attachments import AttachmentPoint, make_neck_base_attachment
from python_backend.models.base import (
    ComponentOutput,
    ComponentPlugin,
    GenerationOptions,
    ModelFamilyPlugin,
)
from python_backend.models.composition import AssemblyResult, CompositionEngine
from python_backend.models.draft_storage import DraftStorage
from python_backend.models.loader import ModelLoader, load_model_definition
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.plugins.human.profile_schema import (
    HUMAN_ARM_STATION_COUNT,
    HUMAN_HEAD_STATION_COUNT,
    HUMAN_LEG_STATION_COUNT,
    HUMAN_NECK_JOINT_STATION_INDEX,
    HUMAN_TORSO_STATION_COUNT,
)
from python_backend.schemas.model_schema import ModelDefinition
from python_backend.schemas.parameter_schema import SchemaValidationError
from python_backend.server import build_default_router
from python_backend.services.geometry_validator import validate_assembly_geometry
from python_backend.services.model_service import ModelService
from python_backend.services.profile_validator import (
    collect_model_profile_issues,
    validate_model_profiles,
)

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


def _copy_human_model_to_dir(dest_dir: Path, *, as_draft: bool = False, draft_id: str = "draft_prof") -> Path:
    shutil.copytree(_PACKAGED_MODELS_DIR / "human", dest_dir)
    if as_draft:
        manifest_path = dest_dir / "manifest.yaml"
        manifest = load_yaml_file(manifest_path)
        manifest["model_id"] = draft_id
        manifest["draft_id"] = draft_id
        manifest["status"] = "draft"
        manifest["origin"] = "user-defined"
        manifest["label"] = f"Draft {draft_id}"
        manifest["created_at"] = "2026-12-29T00:00:00Z"
        manifest["updated_at"] = "2026-12-29T00:00:00Z"
        manifest_path.write_text(dump_yaml(manifest), encoding="utf-8")
    return dest_dir


def _with_profiles(model: ModelDefinition, profiles: Any) -> ModelDefinition:
    return dataclasses.replace(model, profiles=profiles)


def _mesh_sha256(mesh: MeshData) -> str:
    h = hashlib.sha256()
    h.update(mesh.positions.tobytes())
    h.update(mesh.indices.tobytes())
    h.update(mesh.uvs.tobytes())
    if mesh.normals is not None:
        h.update(mesh.normals.tobytes())
    if mesh.colors is not None:
        h.update(mesh.colors.tobytes())
    return h.hexdigest()


class _MinimalNoProfileComponent(ComponentPlugin):
    plugin_id = "minimal.core"

    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, AttachmentPoint],
    ) -> ComponentOutput:
        return ComponentOutput(component_id="core", meshes={"core": build_uv_sphere(0.5, 8, 8, (0.0, 0.0, 0.0))})


class _MinimalNoProfileFamily(ModelFamilyPlugin):
    """Non-human plugin that declares NO profile schema."""

    family_id = "minimal_noprof"

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {"minimal.core": _MinimalNoProfileComponent()}


class _CustomWingComponent(ComponentPlugin):
    plugin_id = "wing.rib"

    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, AttachmentPoint],
    ) -> ComponentOutput:
        return ComponentOutput(component_id="rib", meshes={"rib": build_uv_sphere(0.4, 8, 8, (0.0, 0.0, 0.0))})


class _CustomWingFamily(ModelFamilyPlugin):
    """Non-human plugin declaring its own custom 3-station profile contract & expression section."""

    family_id = "wing"

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {"wing.rib": _CustomWingComponent()}

    def get_expression_sections(self, model: ModelDefinition) -> Tuple[str, ...]:
        return ("wingMetrics",)

    def get_profile_schema(self, model: ModelDefinition) -> Optional[Dict[str, Any]]:
        return {
            "schemaVersion": "1.0",
            "family": "wing",
            "modelId": model.model_id,
            "targetFile": "profiles.yaml",
            "editable": False,
            "allowedTopLevelKeys": ["schema_version", "airfoil"],
            "sections": [
                {
                    "path": "airfoil",
                    "label": "Wing Airfoil Profile",
                    "required": True,
                    "stationCount": 3,
                    "stationCountLocked": True,
                    "scalars": {
                        "chordScale": {"type": "float", "strictlyPositive": True, "min": 0.1, "max": 5.0},
                    },
                    "stations": {
                        "expectedCount": 3,
                        "perIndexSpecs": (
                            {"requiredKeys": ("s", "radius", "anchor"), "allowedKeys": ("s", "radius", "anchor"), "immutableValues": {"anchor": "rootTip"}},
                            {"requiredKeys": ("s", "radius"), "allowedKeys": ("s", "radius")},
                            {"requiredKeys": ("s", "radius"), "allowedKeys": ("s", "radius")},
                        ),
                        "symbolicFields": {
                            "anchor": {
                                "expressionSection": "wingMetrics",
                                "symbols": {"rootTip": ("span_len",)},
                                "isTag": False,
                            }
                        },
                        "fieldSpecs": {
                            "radius": {"type": "float", "strictlyPositive": True, "min": 0.01, "max": 2.0},
                        },
                    },
                }
            ],
        }


def _write_synthetic_model(
    target_dir: Path,
    *,
    model_id: str,
    plugin_id: str,
    comp_id: str,
    comp_plugin: str,
    anatomy_yaml: str,
    profiles_yaml: str,
    as_draft: bool = False,
) -> Path:
    (target_dir / "components").mkdir(parents=True, exist_ok=True)
    draft_lines = ""
    if as_draft:
        draft_lines = (
            "status: draft\n"
            "origin: user-defined\n"
            f"draft_id: {model_id}\n"
            'created_at: "2026-12-29T00:00:00Z"\n'
            'updated_at: "2026-12-29T00:00:00Z"\n'
        )
    (target_dir / "manifest.yaml").write_text(
        'schema_version: "1.0"\n'
        f"model_id: {model_id}\n"
        'model_version: "1.0.0"\n'
        f"family: {plugin_id}\n"
        f"label: Synthetic {model_id}\n"
        "description: Synthetic profile validation test model.\n"
        f"plugin: {plugin_id}\n"
        f"{draft_lines}"
        "resolutions:\n"
        "  low:\n"
        "    segs: 8\n"
        "components:\n"
        f"  - components/{comp_id}.yaml\n",
        encoding="utf-8",
    )
    (target_dir / "components" / f"{comp_id}.yaml").write_text(
        f"id: {comp_id}\n"
        f"label: {comp_id.title()}\n"
        f"plugin: {comp_plugin}\n"
        "optional: false\n"
        "defaultEnabled: true\n"
        "dependencies: []\n"
        f"meshes: [{comp_id}]\n",
        encoding="utf-8",
    )
    (target_dir / "parameters.yaml").write_text(
        'schema_version: "1.0"\n'
        "categories:\n"
        f"  - {{id: main, label: Main, group: main, order: 0, component: {comp_id}}}\n"
        "parameters:\n"
        f"  span: {{type: float, scope: component, group: main, component: {comp_id}, affectsComponents: [{comp_id}], category: main, order: 0, label: Span, default: 1.0, min: 0.5, max: 2.0, step: 0.1}}\n",
        encoding="utf-8",
    )
    (target_dir / "anatomy.yaml").write_text(anatomy_yaml, encoding="utf-8")
    (target_dir / "profiles.yaml").write_text(profiles_yaml, encoding="utf-8")
    (target_dir / "materials.yaml").write_text('schema_version: "1.0"\n', encoding="utf-8")
    return target_dir


class ProfileSchemaAndInvariantTests(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = PluginRegistry()
        self.human_plugin = HumanFamilyPlugin()
        self.registry.register_family(self.human_plugin)
        self.human_model = load_model_definition(
            _PACKAGED_MODELS_DIR / "human", registry=self.registry
        )

    def _clone_profiles(self) -> Dict[str, Any]:
        return copy.deepcopy(self.human_model.profiles)

    def _issue_codes(self, profiles: Any, *, model: Optional[ModelDefinition] = None) -> List[str]:
        target = _with_profiles(model or self.human_model, profiles)
        issues = collect_model_profile_issues(target, registry=self.registry)
        return [str(i["code"]) for i in issues if i.get("severity") == "error"]

    # 1. Existing human profile validation & schema contract
    def test_01_existing_human_profile_validation_and_contract(self) -> None:
        issues = self.human_plugin.validate_profiles(self.human_model)
        self.assertEqual(issues, [])
        self.assertEqual(self.human_plugin.validate_configuration(self.human_model), [])

        prof_schema = self.human_plugin.get_profile_schema(self.human_model)
        self.assertIsNotNone(prof_schema)
        assert prof_schema is not None
        self.assertIs(prof_schema["editable"], True)
        sec_counts = {s["path"]: s["stationCount"] for s in prof_schema["sections"]}
        self.assertEqual(
            sec_counts,
            {
                "head": HUMAN_HEAD_STATION_COUNT,
                "body.torso": HUMAN_TORSO_STATION_COUNT,
                "body.arm": HUMAN_ARM_STATION_COUNT,
                "body.leg": HUMAN_LEG_STATION_COUNT,
            },
        )

        # Profile sections are exposed in get_configuration_schema with locked station counts & read-only structural fields
        cfg_schema = self.human_plugin.get_configuration_schema(self.human_model)
        by_id = {s["id"]: s for s in cfg_schema["sections"]}
        self.assertIn("profiles.head", by_id)
        self.assertIs(by_id["profiles.head"]["editable"], True)
        self.assertIs(by_id["profiles.head"]["stationCountLocked"], True)
        head_fields = {f["path"]: f for f in by_id["profiles.head"]["fields"]}
        self.assertIs(head_fields["profiles.head.neckJointStationIndex"]["editable"], False)
        self.assertIs(head_fields["profiles.head.stations.0.s"]["editable"], False)

    # 2. Head station count mismatch
    def test_02_head_station_count_mismatch(self) -> None:
        profs_short = self._clone_profiles()
        profs_short["head"]["stations"].pop()
        self.assertIn("station_count_mismatch", self._issue_codes(profs_short))

        profs_long = self._clone_profiles()
        profs_long["head"]["stations"].append(copy.deepcopy(profs_long["head"]["stations"][-1]))
        self.assertIn("station_count_mismatch", self._issue_codes(profs_long))

    # 3. Torso station count mismatch
    def test_03_torso_station_count_mismatch(self) -> None:
        profs = self._clone_profiles()
        profs["body"]["torso"]["stations"].pop()
        self.assertIn("station_count_mismatch", self._issue_codes(profs))

    # 4. Arm station count mismatch
    def test_04_arm_station_count_mismatch(self) -> None:
        profs = self._clone_profiles()
        profs["body"]["arm"]["stations"].pop()
        self.assertIn("station_count_mismatch", self._issue_codes(profs))

    # 5. Leg station count mismatch
    def test_05_leg_station_count_mismatch(self) -> None:
        profs = self._clone_profiles()
        profs["body"]["leg"]["stations"].pop()
        self.assertIn("station_count_mismatch", self._issue_codes(profs))

    # 6. Missing required station fields & required sections
    def test_06_missing_required_station_fields_and_sections(self) -> None:
        profs = self._clone_profiles()
        del profs["head"]["stations"][2]["faceFlat"]
        self.assertIn("missing_station_field", self._issue_codes(profs))

        profs2 = self._clone_profiles()
        del profs2["body"]["torso"]["stations"][0]["neckScale"]
        self.assertIn("missing_station_field", self._issue_codes(profs2))

        profs3 = self._clone_profiles()
        del profs3["body"]["arm"]
        self.assertIn("missing_profile_section", self._issue_codes(profs3))

    # 7. Unknown structural fields & immutable neckJointStationIndex
    def test_07_unknown_structural_fields_and_immutable_neck_index(self) -> None:
        profs_top = self._clone_profiles()
        profs_top["tail"] = {}
        self.assertIn("unknown_profile_section", self._issue_codes(profs_top))

        profs_body = self._clone_profiles()
        profs_body["body"]["wings"] = {}
        self.assertIn("unknown_profile_section", self._issue_codes(profs_body))

        profs_head = self._clone_profiles()
        profs_head["head"]["extraField"] = 1.0
        self.assertIn("unknown_profile_field", self._issue_codes(profs_head))

        profs_st = self._clone_profiles()
        profs_st["head"]["stations"][1]["unexpectedKey"] = 0.5
        self.assertIn("unknown_station_field", self._issue_codes(profs_st))

        profs_neck = self._clone_profiles()
        profs_neck["head"]["neckJointStationIndex"] = HUMAN_NECK_JOINT_STATION_INDEX - 1
        self.assertIn("immutable_profile_field_modified", self._issue_codes(profs_neck))

    # 8. Duplicate station positions
    def test_08_duplicate_station_positions(self) -> None:
        profs = self._clone_profiles()
        profs["head"]["stations"][4]["s"] = profs["head"]["stations"][3]["s"]
        self.assertIn("duplicate_station_s", self._issue_codes(profs))

    # 9. Non-monotonic station ordering (never silently sorted)
    def test_09_non_monotonic_station_ordering(self) -> None:
        profs = self._clone_profiles()
        profs["body"]["torso"]["stations"][3]["s"] = 0.12
        self.assertIn("non_monotonic_station_s", self._issue_codes(profs))
        # Ensure validator did not mutate or silently sort the input stations
        self.assertEqual(profs["body"]["torso"]["stations"][3]["s"], 0.12)

    # 10. Out-of-range s values & invalid endpoint s
    def test_10_out_of_range_and_endpoint_s_values(self) -> None:
        profs_neg = self._clone_profiles()
        profs_neg["head"]["stations"][0]["s"] = -0.05
        codes_neg = self._issue_codes(profs_neg)
        self.assertIn("station_s_out_of_range", codes_neg)
        self.assertIn("invalid_first_station_s", codes_neg)

        profs_gt1 = self._clone_profiles()
        profs_gt1["head"]["stations"][-1]["s"] = 1.05
        codes_gt1 = self._issue_codes(profs_gt1)
        self.assertIn("station_s_out_of_range", codes_gt1)
        self.assertIn("invalid_last_station_s", codes_gt1)

        profs_first = self._clone_profiles()
        profs_first["body"]["arm"]["stations"][0]["s"] = 0.02
        self.assertIn("invalid_first_station_s", self._issue_codes(profs_first))

        profs_last = self._clone_profiles()
        profs_last["body"]["leg"]["stations"][-1]["s"] = 0.99
        self.assertIn("invalid_last_station_s", self._issue_codes(profs_last))

    # 11. NaN / Infinity rejection
    def test_11_nan_and_infinity_rejection(self) -> None:
        for bad_val in (float("nan"), float("inf"), float("-inf")):
            profs_scalar = self._clone_profiles()
            profs_scalar["head"]["yOffset"] = bad_val
            self.assertIn("non_finite_value", self._issue_codes(profs_scalar))

            profs_st = self._clone_profiles()
            profs_st["head"]["stations"][2]["rx"] = bad_val
            self.assertIn("non_finite_value", self._issue_codes(profs_st))

            profs_digit = self._clone_profiles()
            profs_digit["body"]["arm"]["fingers"][0][1] = bad_val
            self.assertIn("non_finite_value", self._issue_codes(profs_digit))

    # 12. Boolean numeric rejection
    def test_12_boolean_numeric_rejection(self) -> None:
        profs_s = self._clone_profiles()
        profs_s["head"]["stations"][0]["s"] = False
        self.assertIn("invalid_field_type", self._issue_codes(profs_s))

        profs_rx = self._clone_profiles()
        profs_rx["head"]["stations"][1]["rx"] = True
        self.assertIn("invalid_field_type", self._issue_codes(profs_rx))

        profs_neck = self._clone_profiles()
        profs_neck["head"]["neckJointStationIndex"] = True
        self.assertIn("invalid_field_type", self._issue_codes(profs_neck))

        profs_ratio = self._clone_profiles()
        profs_ratio["body"]["torso"]["pelvisRatio"] = True
        self.assertIn("invalid_field_type", self._issue_codes(profs_ratio))

    # 13. Zero and negative radii & invalid rxMin/rxMax
    def test_13_zero_and_negative_radii(self) -> None:
        for bad_r in (0.0, -0.25):
            profs_head = self._clone_profiles()
            profs_head["head"]["stations"][1]["rx"] = bad_r
            self.assertIn("non_positive_value", self._issue_codes(profs_head))

            profs_arm = self._clone_profiles()
            profs_arm["body"]["arm"]["stations"][1]["rzF"] = bad_r
            self.assertIn("non_positive_value", self._issue_codes(profs_arm))

            profs_leg = self._clone_profiles()
            profs_leg["body"]["leg"]["stations"][2]["rzB"] = bad_r
            self.assertIn("non_positive_value", self._issue_codes(profs_leg))

        profs_bounds = self._clone_profiles()
        profs_bounds["head"]["stations"][7]["rxMin"] = 0.80
        profs_bounds["head"]["stations"][7]["rxMax"] = 0.70
        self.assertIn("invalid_station_bounds", self._issue_codes(profs_bounds))

    # 14. Invalid flatness values ([0.0, 0.5])
    def test_14_invalid_flatness_values(self) -> None:
        for field in ("faceFlat", "backFullness"):
            for bad_f in (-0.01, 0.51):
                profs = self._clone_profiles()
                profs["head"]["stations"][2][field] = bad_f
                self.assertIn("value_out_of_bounds", self._issue_codes(profs))

        for section in ("torso", "arm", "leg"):
            for bad_f in (-0.05, 0.60):
                profs = self._clone_profiles()
                profs["body"][section]["stations"][1]["flat"] = bad_f
                self.assertIn("value_out_of_bounds", self._issue_codes(profs))

    # 15. Invalid divisors (jawBaseRefWidth, chinBaseRefWidth)
    def test_15_invalid_divisors(self) -> None:
        for div_key in ("jawBaseRefWidth", "chinBaseRefWidth"):
            for bad_d in (0.0, -0.5):
                profs = self._clone_profiles()
                profs["head"][div_key] = bad_d
                self.assertIn("invalid_divisor", self._issue_codes(profs))

    # 16. Invalid torso ratios (0 < chest < ribs < waist < hip < pelvis <= 1.0)
    def test_16_invalid_torso_ratios(self) -> None:
        # Equal ratios
        profs_eq = self._clone_profiles()
        profs_eq["body"]["torso"]["ribsRatio"] = profs_eq["body"]["torso"]["chestRatio"]
        self.assertIn("invalid_monotonic_ratios", self._issue_codes(profs_eq))

        # Reversed ratios
        profs_rev = self._clone_profiles()
        profs_rev["body"]["torso"]["waistRatio"] = 0.30
        self.assertIn("invalid_monotonic_ratios", self._issue_codes(profs_rev))

        # Out-of-range ratios (<= 0 and > 1.0)
        profs_zero = self._clone_profiles()
        profs_zero["body"]["torso"]["chestRatio"] = 0.0
        self.assertIn("non_positive_value", self._issue_codes(profs_zero))

        profs_over = self._clone_profiles()
        profs_over["body"]["torso"]["pelvisRatio"] = 1.05
        codes_over = self._issue_codes(profs_over)
        self.assertTrue("invalid_monotonic_ratios" in codes_over or "value_out_of_bounds" in codes_over)

    # 17. Invalid symbolic references & missing runtime metric availability
    def test_17_invalid_symbolic_references(self) -> None:
        # Unknown y landmark symbol
        profs_sym = self._clone_profiles()
        profs_sym["head"]["stations"][4]["y"] = "nonExistentLandmarkY"
        self.assertIn("invalid_symbolic_reference", self._issue_codes(profs_sym))

        # Modified immutable landmark (valid symbol, wrong station landmark)
        profs_imm = self._clone_profiles()
        profs_imm["head"]["stations"][4]["y"] = "eyeY"
        self.assertIn("immutable_symbolic_reference_modified", self._issue_codes(profs_imm))

        # Unknown zFront symbol
        profs_zf = self._clone_profiles()
        profs_zf["head"]["stations"][8]["zFront"] = "bogusZFront"
        self.assertIn("invalid_symbolic_reference", self._issue_codes(profs_zf))

        # Underlying derived metric missing from anatomy.derivedHeadMetrics
        bad_anatomy = copy.deepcopy(self.human_model.anatomy)
        del bad_anatomy["derivedHeadMetrics"]["brow_y"]
        model_missing_metric = dataclasses.replace(self.human_model, anatomy=bad_anatomy)
        self.assertIn(
            "missing_symbolic_metric",
            self._issue_codes(self._clone_profiles(), model=model_missing_metric),
        )

    # 18. Invalid multiplier tags on arm & leg
    def test_18_invalid_multiplier_tags(self) -> None:
        profs_arm_unk = self._clone_profiles()
        profs_arm_unk["body"]["arm"]["stations"][0]["mult"] = "deltoid"
        self.assertIn("invalid_multiplier_tag", self._issue_codes(profs_arm_unk))

        profs_arm_swap = self._clone_profiles()
        profs_arm_swap["body"]["arm"]["stations"][0]["mult"] = "hand"
        self.assertIn("immutable_symbolic_reference_modified", self._issue_codes(profs_arm_swap))

        profs_leg_unk = self._clone_profiles()
        profs_leg_unk["body"]["leg"]["stations"][0]["mult"] = "quad"
        self.assertIn("invalid_multiplier_tag", self._issue_codes(profs_leg_unk))

        profs_leg_swap = self._clone_profiles()
        profs_leg_swap["body"]["leg"]["stations"][0]["mult"] = "calf"
        self.assertIn("immutable_symbolic_reference_modified", self._issue_codes(profs_leg_swap))

    # 19. Invalid finger/toe structures & arrays
    def test_19_invalid_finger_and_toe_structures(self) -> None:
        # Wrong finger count
        profs_fc = self._clone_profiles()
        profs_fc["body"]["arm"]["fingers"].pop()
        self.assertIn("invalid_digit_structure", self._issue_codes(profs_fc))

        # Wrong finger tuple length
        profs_ft = self._clone_profiles()
        profs_ft["body"]["arm"]["fingers"][0] = [0.22, 0.49, 0.065]
        self.assertIn("invalid_digit_structure", self._issue_codes(profs_ft))

        # Non-positive finger radius
        profs_fr = self._clone_profiles()
        profs_fr["body"]["arm"]["fingers"][0][2] = 0.0
        self.assertIn("non_positive_value", self._issue_codes(profs_fr))

        # Wrong thumbRadii / fingerFlatten lengths
        profs_tr = self._clone_profiles()
        profs_tr["body"]["arm"]["thumbRadii"] = [0.088, 0.080]
        self.assertIn("invalid_digit_structure", self._issue_codes(profs_tr))

        profs_ff = self._clone_profiles()
        profs_ff["body"]["arm"]["fingerFlatten"] = [1.0]
        self.assertIn("invalid_digit_structure", self._issue_codes(profs_ff))

        # Wrong toe count & tuple shape
        profs_tc = self._clone_profiles()
        profs_tc["body"]["leg"]["toes"].pop()
        self.assertIn("invalid_digit_structure", self._issue_codes(profs_tc))

        profs_tt = self._clone_profiles()
        profs_tt["body"]["leg"]["toes"][0] = [-0.20, 0.36]
        self.assertIn("invalid_digit_structure", self._issue_codes(profs_tt))

        profs_ts = self._clone_profiles()
        profs_ts["body"]["leg"]["toeRadiiScale"] = [0.96, 0.90, 0.78]
        self.assertIn("invalid_digit_structure", self._issue_codes(profs_ts))


class AttachmentAndSeamValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = PluginRegistry()
        self.human_plugin = HumanFamilyPlugin()
        self.registry.register_family(self.human_plugin)
        self.human_model = load_model_definition(
            _PACKAGED_MODELS_DIR / "human", registry=self.registry
        )
        self.engine = CompositionEngine(self.registry, max_cache_entries=0)
        self.baseline_assembly = self.engine.generate(
            self.human_model,
            self.human_model.default_values(),
            GenerationOptions(resolution="low", enabled_components=("head", "body"), include_body=True),
            use_cache=False,
        )

    def _clone_assembly(self) -> AssemblyResult:
        return copy.deepcopy(self.baseline_assembly)

    # 20. Invalid attachment dimensions, scale, extreme offsets, and coordinate conventions
    def test_20_invalid_attachment_dimensions_and_conventions(self) -> None:
        # Baseline assembly passes cleanly with informational alignment summary
        base_report = validate_assembly_geometry(
            self.human_model, self.baseline_assembly, registry=self.registry
        )
        self.assertTrue(base_report.valid, base_report.errors)
        self.assertEqual(base_report.warnings, [])
        self.assertIn("neck_seam_alignment_info", [i["code"] for i in base_report.info])

        # Non-positive attachment radius
        asm_rad = self._clone_assembly()
        bad_att = dataclasses.replace(
            asm_rad.attachments["neck_base"],
            dimensions={"rx": 0.0, "rzFront": 0.38, "rzBack": 0.37},
        )
        asm_rad.attachments["neck_base"] = bad_att
        asm_rad.components["head"].attachments["neck_base"] = bad_att
        rep_rad = validate_assembly_geometry(self.human_model, asm_rad, registry=self.registry)
        self.assertFalse(rep_rad.valid)
        self.assertIn("non_positive_attachment_dimension", [e["code"] for e in rep_rad.errors])

        # Non-positive attachment scale
        asm_scale = self._clone_assembly()
        bad_scale = dataclasses.replace(asm_scale.attachments["neck_base"], scale=(1.0, 0.0, 1.0))
        asm_scale.attachments["neck_base"] = bad_scale
        asm_scale.components["head"].attachments["neck_base"] = bad_scale
        rep_scale = validate_assembly_geometry(self.human_model, asm_scale, registry=self.registry)
        self.assertFalse(rep_scale.valid)
        self.assertIn("invalid_attachment_scale", [e["code"] for e in rep_scale.errors])

        # Extreme attachment offset
        asm_off = self._clone_assembly()
        bad_off = dataclasses.replace(asm_off.attachments["neck_base"], position=(0.0, 250.0, 0.0))
        asm_off.attachments["neck_base"] = bad_off
        asm_off.components["head"].attachments["neck_base"] = bad_off
        rep_off = validate_assembly_geometry(self.human_model, asm_off, registry=self.registry)
        self.assertFalse(rep_off.valid)
        self.assertIn("extreme_attachment_offset", [e["code"] for e in rep_off.errors])

        # Mismatched coordinate conventions
        asm_cs = self._clone_assembly()
        bad_cs = dataclasses.replace(
            asm_cs.attachments["neck_base"],
            up_axis="Z",
            handedness="left",
        )
        asm_cs.attachments["neck_base"] = bad_cs
        asm_cs.components["head"].attachments["neck_base"] = bad_cs
        rep_cs = validate_assembly_geometry(self.human_model, asm_cs, registry=self.registry)
        self.assertFalse(rep_cs.valid)
        self.assertIn("attachment_coordinate_mismatch", [e["code"] for e in rep_cs.errors])

        # Missing required neck_base attachment
        asm_missing = self._clone_assembly()
        del asm_missing.attachments["neck_base"]
        del asm_missing.components["head"].attachments["neck_base"]
        rep_missing = validate_assembly_geometry(self.human_model, asm_missing, registry=self.registry)
        self.assertFalse(rep_missing.valid)
        err_codes = [e["code"] for e in rep_missing.errors]
        self.assertIn("missing_required_attachment", err_codes)
        self.assertIn("missing_neck_base_attachment", err_codes)

    # 21. Broken head/body seam alignment (blocking errors vs mild warnings)
    def test_21_head_body_seam_alignment_errors_and_warnings(self) -> None:
        rsegs = self.human_model.resolutions["low"]["bodyRadial"]
        ring_count = rsegs + 1

        # A. Blocking vertical seam break (shift torso top ring down by 0.60)
        asm_v_err = self._clone_assembly()
        torso_pos = asm_v_err.components["body"].meshes["torso"].positions
        for i in range(ring_count):
            torso_pos[i * 3 + 1] -= 0.60
        rep_v_err = validate_assembly_geometry(self.human_model, asm_v_err, registry=self.registry)
        self.assertFalse(rep_v_err.valid)
        self.assertIn("broken_neck_alignment", [e["code"] for e in rep_v_err.errors])

        # B. Mild vertical seam drift -> warning only (valid remains True)
        asm_v_warn = self._clone_assembly()
        torso_pos_w = asm_v_warn.components["body"].meshes["torso"].positions
        for i in range(ring_count):
            torso_pos_w[i * 3 + 1] -= 0.30
        rep_v_warn = validate_assembly_geometry(self.human_model, asm_v_warn, registry=self.registry)
        self.assertTrue(rep_v_warn.valid, rep_v_warn.errors)
        self.assertIn("neck_alignment_drift", [w["code"] for w in rep_v_warn.warnings])

        # C. Blocking horizontal seam offset (> 0.35)
        asm_h_err = self._clone_assembly()
        torso_pos_h = asm_h_err.components["body"].meshes["torso"].positions
        for i in range(ring_count):
            torso_pos_h[i * 3] += 0.50
        rep_h_err = validate_assembly_geometry(self.human_model, asm_h_err, registry=self.registry)
        self.assertFalse(rep_h_err.valid)
        self.assertIn("broken_neck_alignment", [e["code"] for e in rep_h_err.errors])

        # D. Mild horizontal drift -> warning only (valid remains True)
        asm_h_warn = self._clone_assembly()
        torso_pos_hw = asm_h_warn.components["body"].meshes["torso"].positions
        for i in range(ring_count):
            torso_pos_hw[i * 3] += 0.18
        rep_h_warn = validate_assembly_geometry(self.human_model, asm_h_warn, registry=self.registry)
        self.assertTrue(rep_h_warn.valid, rep_h_warn.errors)
        self.assertIn("neck_alignment_drift", [w["code"] for w in rep_h_warn.warnings])

        # E. Blocking neck seam radius mismatch (shrink torso top ring x radius by 0.3x)
        asm_r_err = self._clone_assembly()
        torso_pos_r = asm_r_err.components["body"].meshes["torso"].positions
        for i in range(ring_count):
            torso_pos_r[i * 3] *= 0.30
        rep_r_err = validate_assembly_geometry(self.human_model, asm_r_err, registry=self.registry)
        self.assertFalse(rep_r_err.valid)
        self.assertIn("neck_seam_radius_mismatch", [e["code"] for e in rep_r_err.errors])

        # F. Mild neck seam radius drift -> warning only (scale x by 0.72 -> outside [0.80, 1.25], inside [0.50, 1.60])
        asm_r_warn = self._clone_assembly()
        torso_pos_rw = asm_r_warn.components["body"].meshes["torso"].positions
        for i in range(ring_count):
            torso_pos_rw[i * 3] *= 0.72
        rep_r_warn = validate_assembly_geometry(self.human_model, asm_r_warn, registry=self.registry)
        self.assertTrue(rep_r_warn.valid, rep_r_warn.errors)
        self.assertIn("neck_seam_radius_drift", [w["code"] for w in rep_r_warn.warnings])


class LoadTimeCatalogAndInvarianceTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    # 22. Non-human plugin compatibility (both no-profile and custom-profile plugins)
    def test_22_non_human_plugin_compatibility(self) -> None:
        reg = PluginRegistry()
        reg.register_family(_MinimalNoProfileFamily())
        reg.register_family(_CustomWingFamily())

        # A. Plugin without profile definitions loads cleanly with empty/arbitrary profiles.yaml
        min_dir = _write_synthetic_model(
            self.tmp_dir / "minimal_model",
            model_id="minimal_model",
            plugin_id="minimal_noprof",
            comp_id="core",
            comp_plugin="minimal.core",
            anatomy_yaml='schema_version: "1.0"\n',
            profiles_yaml='schema_version: "1.0"\ncustomBlob: {arbitrary: 42}\n',
        )
        loaded_min = load_model_definition(min_dir, registry=reg)
        self.assertEqual(loaded_min.model_id, "minimal_model")
        self.assertIsNone(reg.get_family("minimal_noprof").get_profile_schema(loaded_min))
        self.assertEqual(reg.get_family("minimal_noprof").validate_profiles(loaded_min), [])

        # B. Custom non-human plugin declaring its own 3-station profile contract works without human hardcoding
        wing_dir = _write_synthetic_model(
            self.tmp_dir / "wing_ok",
            model_id="wing_ok",
            plugin_id="wing",
            comp_id="rib",
            comp_plugin="wing.rib",
            anatomy_yaml='schema_version: "1.0"\nwingMetrics:\n  span_len: "1.0 + span * 0.5"\n',
            profiles_yaml=(
                'schema_version: "1.0"\n'
                "airfoil:\n"
                "  chordScale: 1.2\n"
                "  stations:\n"
                "    - {s: 0.0, radius: 0.4, anchor: rootTip}\n"
                "    - {s: 0.5, radius: 0.3}\n"
                "    - {s: 1.0, radius: 0.1}\n"
            ),
        )
        loaded_wing = load_model_definition(wing_dir, registry=reg)
        self.assertEqual(loaded_wing.model_id, "wing_ok")

        # C. Custom plugin rejects invalid station count (2 instead of 3) at load time
        wing_bad = _write_synthetic_model(
            self.tmp_dir / "wing_bad",
            model_id="wing_bad",
            plugin_id="wing",
            comp_id="rib",
            comp_plugin="wing.rib",
            anatomy_yaml='schema_version: "1.0"\nwingMetrics:\n  span_len: "1.0 + span * 0.5"\n',
            profiles_yaml=(
                'schema_version: "1.0"\n'
                "airfoil:\n"
                "  chordScale: 1.2\n"
                "  stations:\n"
                "    - {s: 0.0, radius: 0.4, anchor: rootTip}\n"
                "    - {s: 1.0, radius: 0.1}\n"
            ),
        )
        with self.assertRaises(SchemaValidationError) as ctx:
            load_model_definition(wing_bad, registry=reg)
        self.assertIn("3 stations", str(ctx.exception))

    # 23. Invalid model load-time failure, catalog isolation, & profiles read-only in preview/PATCH
    def test_23_invalid_profile_catalog_isolation_and_readonly_api(self) -> None:
        data_dir = self.tmp_dir / "data_dir"
        router = build_default_router(data_dir, _PACKAGED_MODELS_DIR)

        # Create a valid draft via API
        st, created = router.handle_post("/api/models/human/drafts", {"name": "Healthy Draft"})
        self.assertEqual(st, 201, created)
        valid_id = created["modelId"]
        valid_rev = created["modelRevision"]

        # Create a second draft on disk with corrupted profiles.yaml (wrong torso station count)
        bad_draft_dir = _copy_human_model_to_dir(
            data_dir / "models" / "drafts" / "broken_profile_draft",
            as_draft=True,
            draft_id="broken_profile_draft",
        )
        bad_prof_path = bad_draft_dir / "profiles.yaml"
        bad_prof = load_yaml_file(bad_prof_path)
        bad_prof["body"]["torso"]["stations"].pop()
        bad_prof_path.write_text(dump_yaml(bad_prof), encoding="utf-8")

        # Catalog isolates broken_profile_draft cleanly while packaged human & valid draft remain available
        st_cat, catalog = router.handle_get("/api/models")
        self.assertEqual(st_cat, 200)
        avail_ids = {m["modelId"] for m in catalog["models"]}
        self.assertIn("human", avail_ids)
        self.assertIn(valid_id, avail_ids)
        self.assertNotIn("broken_profile_draft", avail_ids)

        err_entry = next(
            (e for e in catalog["errors"] if e.get("modelId") == "broken_profile_draft"),
            None,
        )
        self.assertIsNotNone(err_entry, catalog["errors"])
        assert err_entry is not None
        self.assertEqual(err_entry["code"], "invalid_model")
        self.assertIn("9 stations", err_entry["error"])

        # Immutable structural profile fields remain strictly read-only in both preview and PATCH endpoints
        st_prev, body_prev = router.handle_post(
            f"/api/models/{valid_id}/configuration/preview",
            {
                "expectedModelRevision": valid_rev,
                "changes": {"profiles": {"head": {"neckJointStationIndex": 11}}},
                "requestSeq": 1,
            },
        )
        self.assertEqual(st_prev, 400, body_prev)
        self.assertEqual(body_prev.get("code"), "read_only_field")

        st_patch, body_patch = router.handle_patch(
            f"/api/models/{valid_id}/configuration",
            {
                "expectedModelRevision": valid_rev,
                "changes": {"profiles": {"head": {"stations": {"4": {"s": 0.28}}}}},
            },
        )
        self.assertEqual(st_patch, 400, body_patch)
        self.assertEqual(body_patch.get("code"), "read_only_field")

        # Verify ModelLoader cache remains valid after rejecting an invalid model
        reg = PluginRegistry()
        reg.register_family(HumanFamilyPlugin())
        loader = ModelLoader(_PACKAGED_MODELS_DIR, draft_storage=DraftStorage(data_dir), registry=reg)
        m1 = loader.load(valid_id)
        with self.assertRaises(SchemaValidationError):
            loader.load("broken_profile_draft")
        m2 = loader.load(valid_id)
        self.assertIs(m1, m2)

    # 24. Existing packaged human geometry invariance
    def test_24_existing_geometry_invariance(self) -> None:
        reg = PluginRegistry()
        reg.register_family(HumanFamilyPlugin())
        model_without_reg = load_model_definition(_PACKAGED_MODELS_DIR / "human")
        model_with_reg = load_model_definition(_PACKAGED_MODELS_DIR / "human", registry=reg)

        eng = CompositionEngine(reg, max_cache_entries=0)
        opts = GenerationOptions(resolution="low", enabled_components=("head", "body"), include_body=True)
        asm_a = eng.generate(model_without_reg, model_without_reg.default_values(), opts, use_cache=False)
        asm_b = eng.generate(model_with_reg, model_with_reg.default_values(), opts, use_cache=False)

        self.assertEqual(asm_a.ground_y, asm_b.ground_y)
        self.assertEqual(
            {cid: {mn: _mesh_sha256(m) for mn, m in c.meshes.items()} for cid, c in asm_a.components.items()},
            {cid: {mn: _mesh_sha256(m) for mn, m in c.meshes.items()} for cid, c in asm_b.components.items()},
        )


if __name__ == "__main__":
    unittest.main()
