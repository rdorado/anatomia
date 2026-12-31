"""Tests for ANAT-224D.3A: Parameter Deprecation Schema and Lifecycle Validation."""

from __future__ import annotations

import copy
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict

from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_file
from python_backend.models.draft_storage import DraftStorage
from python_backend.models.loader import ModelLoader, load_model_definition
from python_backend.plugins.human.metrics import compute_body_metrics, compute_head_metrics
from python_backend.schemas.parameter_schema import (
    SchemaValidationError,
    parse_parameter_definitions,
    validate_parameter_replacements,
)
from python_backend.server import build_default_router
from python_backend.services.parameter_dependencies import analyze_parameter_dependencies


_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


def _base_param_doc(parameters: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    return {
        "categories": [
            {"id": "general", "label": "General", "group": "face", "order": 0, "component": "head"}
        ],
        "parameters": parameters,
    }


def _float_param(
    label: str = "Float Param",
    *,
    default: float = 0.0,
    binding_status: str = "bound",
    extra: Dict[str, Any] | None = None,
) -> Dict[str, Any]:
    spec: Dict[str, Any] = {
        "type": "float",
        "scope": "component",
        "group": "face",
        "category": "general",
        "component": "head",
        "label": label,
        "default": default,
        "min": -1.0,
        "max": 1.0,
        "step": 0.05,
        "bindingStatus": binding_status,
    }
    if extra:
        spec.update(extra)
    return spec


def _dir_sha256_snapshot(directory: Path) -> Dict[str, str]:
    snap: Dict[str, str] = {}
    for p in sorted(directory.rglob("*")):
        if p.is_file():
            snap[str(p.relative_to(directory))] = hashlib.sha256(p.read_bytes()).hexdigest()
    return snap


def _hash_generate_payload(payload: Dict[str, Any]) -> str:
    h = hashlib.sha256()
    head = payload.get("head") or {}
    body = payload.get("body") or {}
    for key in ("bust", "leftEar", "rightEar", "leftBrow", "rightBrow", "leftLash", "rightLash"):
        mesh = head.get(key) or {}
        h.update(f"head.{key}:{mesh.get('positions', '')}|{mesh.get('normals', '')}|{mesh.get('indices', '')}".encode("utf-8"))
    h.update(json.dumps(head.get("leftEye"), sort_keys=True).encode("utf-8"))
    h.update(json.dumps(head.get("rightEye"), sort_keys=True).encode("utf-8"))
    for key in ("torso", "leftArm", "rightArm", "leftLeg", "rightLeg"):
        mesh = body.get(key) or {}
        h.update(f"body.{key}:{mesh.get('positions', '')}|{mesh.get('normals', '')}|{mesh.get('indices', '')}".encode("utf-8"))
    h.update(f"groundY:{payload.get('groundY')}".encode("utf-8"))
    return h.hexdigest()


class ParameterDeprecationSchemaTests(unittest.TestCase):
    # 1. Existing parameters without lifecycle metadata default to deprecated=False, replacementParameter=None
    def test_01_existing_parameters_without_lifecycle_metadata_default_cleanly(self) -> None:
        loader = ModelLoader(_PACKAGED_MODELS_DIR)
        human = loader.load("human")
        self.assertEqual(len(human.parameters), 78)
        for pdef in human.parameters.values():
            self.assertIs(pdef.deprecated, False)
            self.assertIsNone(pdef.replacement_parameter)

    # 2. Deprecated bound parameters (with and without replacement)
    def test_02_deprecated_bound_parameters(self) -> None:
        doc = _base_param_doc(
            {
                "noseWidth": _float_param("Nose Width", binding_status="bound"),
                "oldNoseWidth": _float_param(
                    "Old Nose Width",
                    binding_status="bound",
                    extra={"deprecated": True, "replacementParameter": "noseWidth"},
                ),
                "legacyBoundOnly": _float_param(
                    "Legacy Bound Only",
                    binding_status="bound",
                    extra={"deprecated": True},
                ),
            }
        )
        _, params = parse_parameter_definitions(doc, "parameters.yaml")
        self.assertTrue(params["oldNoseWidth"].deprecated)
        self.assertEqual(params["oldNoseWidth"].replacement_parameter, "noseWidth")
        self.assertEqual(params["oldNoseWidth"].binding_status, "bound")
        self.assertTrue(params["legacyBoundOnly"].deprecated)
        self.assertIsNone(params["legacyBoundOnly"].replacement_parameter)

    # 3. Deprecated unbound parameters (with and without replacement)
    def test_03_deprecated_unbound_parameters(self) -> None:
        doc = _base_param_doc(
            {
                "newTag": {
                    "type": "string",
                    "scope": "global",
                    "group": "face",
                    "category": "general",
                    "label": "New Tag",
                    "default": "v2",
                    "bindingStatus": "unbound",
                },
                "oldTag": {
                    "type": "string",
                    "scope": "global",
                    "group": "face",
                    "category": "general",
                    "label": "Old Tag",
                    "default": "v1",
                    "bindingStatus": "unbound",
                    "deprecated": True,
                    "replacementParameter": "newTag",
                },
                "retiredUnbound": _float_param(
                    "Retired Unbound",
                    binding_status="unbound",
                    extra={"deprecated": True, "replacementParameter": None},
                ),
            }
        )
        _, params = parse_parameter_definitions(doc, "parameters.yaml")
        self.assertTrue(params["oldTag"].deprecated)
        self.assertEqual(params["oldTag"].replacement_parameter, "newTag")
        self.assertEqual(params["oldTag"].binding_status, "unbound")
        self.assertTrue(params["retiredUnbound"].deprecated)
        self.assertIsNone(params["retiredUnbound"].replacement_parameter)

    # 4. Reactivated-style metadata (deprecated: false, replacementParameter: null or omitted)
    def test_04_reactivated_metadata_deprecated_false(self) -> None:
        doc = _base_param_doc(
            {
                "reactivatedA": _float_param(
                    "Reactivated A",
                    extra={"deprecated": False, "replacementParameter": None},
                ),
                "reactivatedB": _float_param(
                    "Reactivated B",
                    extra={"deprecated": False},
                ),
            }
        )
        _, params = parse_parameter_definitions(doc, "parameters.yaml")
        self.assertIs(params["reactivatedA"].deprecated, False)
        self.assertIsNone(params["reactivatedA"].replacement_parameter)
        self.assertIs(params["reactivatedB"].deprecated, False)
        self.assertIsNone(params["reactivatedB"].replacement_parameter)

    # 5. Valid replacements across all 7 types + valid multi-hop acyclic chain
    def test_05_valid_replacements_all_types_and_multihop_chain(self) -> None:
        doc = _base_param_doc(
            {
                "fTarget": _float_param("Float Target"),
                "fMid": _float_param(
                    "Float Mid",
                    extra={"deprecated": True, "replacementParameter": "fTarget"},
                ),
                "fOld": _float_param(
                    "Float Old",
                    extra={"deprecated": True, "replacementParameter": "fMid"},
                ),
                "iTarget": {
                    "type": "integer",
                    "category": "general",
                    "label": "Int Target",
                    "default": 2,
                    "min": 0,
                    "max": 10,
                },
                "iOld": {
                    "type": "integer",
                    "category": "general",
                    "label": "Int Old",
                    "default": 1,
                    "min": 0,
                    "max": 5,
                    "deprecated": True,
                    "replacementParameter": "iTarget",
                },
                "bTarget": {"type": "boolean", "category": "general", "label": "Bool Target", "default": True},
                "bOld": {
                    "type": "boolean",
                    "category": "general",
                    "label": "Bool Old",
                    "default": False,
                    "deprecated": True,
                    "replacementParameter": "bTarget",
                },
                "eTarget": {
                    "type": "enum",
                    "category": "general",
                    "label": "Enum Target",
                    "options": ["low", "medium", "high"],
                    "default": "medium",
                },
                "eOld": {
                    "type": "enum",
                    "category": "general",
                    "label": "Enum Old",
                    "options": ["low", "medium"],
                    "default": "low",
                    "deprecated": True,
                    "replacementParameter": "eTarget",
                },
                "cTarget": {"type": "color", "category": "general", "label": "Color Target", "default": "#112233"},
                "cOld": {
                    "type": "color",
                    "category": "general",
                    "label": "Color Old",
                    "default": "#445566",
                    "deprecated": True,
                    "replacementParameter": "cTarget",
                },
                "vTarget": {
                    "type": "vector",
                    "category": "general",
                    "label": "Vec Target",
                    "vectorSize": 3,
                    "default": [0.0, 0.0, 0.0],
                },
                "vOld": {
                    "type": "vector",
                    "category": "general",
                    "label": "Vec Old",
                    "vectorSize": 3,
                    "default": [1.0, 2.0, 3.0],
                    "deprecated": True,
                    "replacementParameter": "vTarget",
                },
                "sTarget": {"type": "string", "category": "general", "label": "Str Target", "default": "a"},
                "sOld": {
                    "type": "string",
                    "category": "general",
                    "label": "Str Old",
                    "default": "b",
                    "deprecated": True,
                    "replacementParameter": "sTarget",
                },
            }
        )
        _, params = parse_parameter_definitions(doc, "parameters.yaml")
        self.assertEqual(params["fOld"].replacement_parameter, "fMid")
        self.assertEqual(params["fMid"].replacement_parameter, "fTarget")
        self.assertEqual(params["eOld"].replacement_parameter, "eTarget")
        self.assertEqual(params["vOld"].replacement_parameter, "vTarget")

    # 6. Missing replacement target
    def test_06_missing_replacement_target_rejected(self) -> None:
        doc = _base_param_doc(
            {
                "oldParam": _float_param(
                    "Old Param",
                    extra={"deprecated": True, "replacementParameter": "doesNotExist"},
                )
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "unknown parameter 'doesNotExist'"):
            parse_parameter_definitions(doc, "parameters.yaml")

    # 7. Self-reference rejected
    def test_07_self_reference_rejected(self) -> None:
        doc = _base_param_doc(
            {
                "selfRef": _float_param(
                    "Self Ref",
                    extra={"deprecated": True, "replacementParameter": "selfRef"},
                )
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "cannot reference itself"):
            parse_parameter_definitions(doc, "parameters.yaml")

    # 8. Replacement cycles (2-node, 3-node, lasso) and invalid dead-end deprecated chains
    def test_08_replacement_cycles_and_invalid_chains_rejected(self) -> None:
        # 2-node cycle A <-> B
        doc_2 = _base_param_doc(
            {
                "paramA": _float_param("A", extra={"deprecated": True, "replacementParameter": "paramB"}),
                "paramB": _float_param("B", extra={"deprecated": True, "replacementParameter": "paramA"}),
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "circular parameter replacement chain"):
            parse_parameter_definitions(doc_2, "parameters.yaml")

        # 3-node cycle + entry node X -> A -> B -> C -> A
        doc_3 = _base_param_doc(
            {
                "paramX": _float_param("X", extra={"deprecated": True, "replacementParameter": "paramA"}),
                "paramA": _float_param("A", extra={"deprecated": True, "replacementParameter": "paramB"}),
                "paramB": _float_param("B", extra={"deprecated": True, "replacementParameter": "paramC"}),
                "paramC": _float_param("C", extra={"deprecated": True, "replacementParameter": "paramA"}),
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "circular parameter replacement chain"):
            parse_parameter_definitions(doc_3, "parameters.yaml")

        # Dead-end deprecated replacement chain (A -> B where B is deprecated with no replacement)
        doc_dead_end = _base_param_doc(
            {
                "paramA": _float_param("A", extra={"deprecated": True, "replacementParameter": "paramB"}),
                "paramB": _float_param("B", extra={"deprecated": True}),
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "invalid parameter replacement chain"):
            parse_parameter_definitions(doc_dead_end, "parameters.yaml")

    # 9. Invalid replacementParameter identifier
    def test_09_invalid_replacement_identifier_rejected(self) -> None:
        for bad_id in ("", "   ", " noseWidth", "noseWidth ", "123bad", "bad-name", "a.b", 42, ["noseWidth"]):
            doc = _base_param_doc(
                {
                    "noseWidth": _float_param("Nose Width"),
                    "oldParam": _float_param(
                        "Old",
                        extra={"deprecated": True, "replacementParameter": bad_id},
                    ),
                }
            )
            with self.subTest(bad_id=bad_id):
                with self.assertRaisesRegex(SchemaValidationError, "invalid replacementParameter identifier"):
                    parse_parameter_definitions(doc, "parameters.yaml")

    # 10. Invalid deprecated type (strict boolean only)
    def test_10_invalid_deprecated_type_rejected(self) -> None:
        for bad_val in ("true", "false", 1, 0, None, ["true"], {"v": True}):
            doc = _base_param_doc(
                {"badFlag": _float_param("Bad Flag", extra={"deprecated": bad_val})}
            )
            with self.subTest(bad_val=bad_val):
                with self.assertRaisesRegex(SchemaValidationError, "'deprecated' must be a boolean"):
                    parse_parameter_definitions(doc, "parameters.yaml")

    # 11. Incompatible replacement types rejected
    def test_11_incompatible_replacement_types_rejected(self) -> None:
        doc = _base_param_doc(
            {
                "intTarget": {
                    "type": "integer",
                    "category": "general",
                    "label": "Int Target",
                    "default": 1,
                },
                "oldFloat": _float_param(
                    "Old Float",
                    extra={"deprecated": True, "replacementParameter": "intTarget"},
                ),
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "incompatible replacementParameter"):
            parse_parameter_definitions(doc, "parameters.yaml")

        doc_str_color = _base_param_doc(
            {
                "colorTarget": {
                    "type": "color",
                    "category": "general",
                    "label": "Color Target",
                    "default": "#123456",
                },
                "oldStr": {
                    "type": "string",
                    "category": "general",
                    "label": "Old Str",
                    "default": "#123456",
                    "deprecated": True,
                    "replacementParameter": "colorTarget",
                },
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "incompatible replacementParameter"):
            parse_parameter_definitions(doc_str_color, "parameters.yaml")

    # 12. Vector dimension mismatch rejected
    def test_12_vector_dimension_mismatch_rejected(self) -> None:
        doc = _base_param_doc(
            {
                "vec3": {
                    "type": "vector",
                    "category": "general",
                    "label": "Vec3",
                    "vectorSize": 3,
                    "default": [0.0, 0.0, 0.0],
                },
                "oldVec2": {
                    "type": "vector",
                    "category": "general",
                    "label": "Old Vec2",
                    "vectorSize": 2,
                    "default": [0.0, 0.0],
                    "deprecated": True,
                    "replacementParameter": "vec3",
                },
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "mismatched dimension"):
            parse_parameter_definitions(doc, "parameters.yaml")

    # 13. Enum option incompatibility rejected
    def test_13_enum_option_incompatibility_rejected(self) -> None:
        doc = _base_param_doc(
            {
                "newEnum": {
                    "type": "enum",
                    "category": "general",
                    "label": "New Enum",
                    "options": ["low", "high"],
                    "default": "low",
                },
                "oldEnum": {
                    "type": "enum",
                    "category": "general",
                    "label": "Old Enum",
                    "options": ["low", "medium", "high"],
                    "default": "medium",
                    "deprecated": True,
                    "replacementParameter": "newEnum",
                },
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "option value\\(s\\) medium are not supported"):
            parse_parameter_definitions(doc, "parameters.yaml")

    # 14. replacementParameter without deprecation rejected
    def test_14_replacement_without_deprecation_rejected(self) -> None:
        # Omitted deprecated (defaults False)
        doc_omitted = _base_param_doc(
            {
                "target": _float_param("Target"),
                "activeWithRep": _float_param("Active", extra={"replacementParameter": "target"}),
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "unless deprecated is true"):
            parse_parameter_definitions(doc_omitted, "parameters.yaml")

        # Explicit deprecated: false
        doc_false = _base_param_doc(
            {
                "target": _float_param("Target"),
                "activeWithRep": _float_param(
                    "Active",
                    extra={"deprecated": False, "replacementParameter": "target"},
                ),
            }
        )
        with self.assertRaisesRegex(SchemaValidationError, "unless deprecated is true"):
            parse_parameter_definitions(doc_false, "parameters.yaml")

    # 15, 16, 17, 18, 19: JSON serialization, model loading, dependency analysis, geometry invariance & preset compatibility
    def test_15_through_19_serialization_loading_dependencies_geometry_and_presets(self) -> None:
        packaged_before = _dir_sha256_snapshot(_PACKAGED_MODELS_DIR)
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            router = build_default_router(data_dir, _PACKAGED_MODELS_DIR)
            storage = DraftStorage(data_dir, packaged_models_dir=_PACKAGED_MODELS_DIR)

            # Create a synthetic draft cloned from packaged 'human'
            st, created = router.handle_post("/api/models/human/drafts", {"name": "Lifecycle Draft"})
            self.assertEqual(st, 201, created)
            draft_model_id = created["modelId"]
            draft_id = created["draftId"]
            rev0 = created["modelRevision"]

            # Baseline derived metrics and full-character (head + body, 12 meshes) geometry
            model_before = router.models.get_model(draft_model_id)
            defaults_before = model_before.default_values()
            head_metrics_before = compute_head_metrics(model_before, defaults_before)
            body_metrics_before = compute_body_metrics(model_before, defaults_before)
            gen_before = router.generation.generate(
                model_before, {"resolution": "low", "includeBody": True, "values": {}}
            )
            geom_hash_before = _hash_generate_payload(gen_before)

            # Add two unbound custom parameters (one will replace the other) + mark one bound param deprecated
            draft_root = storage.resolve_draft_dir(draft_id)
            content_dir = storage.resolve_draft_content_dir(draft_root)
            params_doc = load_yaml_file(content_dir / "parameters.yaml")

            # Bound deprecated parameter pointing to existing bound parameter
            params_doc["parameters"]["noseWidth"]["deprecated"] = True
            params_doc["parameters"]["noseWidth"]["replacementParameter"] = "noseLength"

            # Unbound active replacement target + unbound deprecated parameter pointing to it
            params_doc["parameters"]["activeAccent"] = {
                "type": "float",
                "scope": "component",
                "group": "face",
                "category": "identity",
                "component": "head",
                "order": 98,
                "label": "Active Accent",
                "default": 0.25,
                "min": 0.0,
                "max": 1.0,
                "step": 0.05,
                "affectsComponents": [],
                "bindingStatus": "unbound",
            }
            params_doc["parameters"]["legacyAccent"] = {
                "type": "float",
                "scope": "component",
                "group": "face",
                "category": "identity",
                "component": "head",
                "order": 99,
                "label": "Legacy Accent",
                "default": 0.5,
                "min": 0.0,
                "max": 1.0,
                "step": 0.05,
                "affectsComponents": [],
                "bindingStatus": "unbound",
                "deprecated": True,
                "replacementParameter": "activeAccent",
            }

            tx = router.drafts.update_draft_files(
                draft_id, rev0, {"parameters.yaml": dump_yaml(params_doc)}
            )
            rev1 = tx["modelRevision"]

            # 16. Model loading via fresh ModelLoader validates and loads lifecycle metadata cleanly
            fresh_loader = ModelLoader(_PACKAGED_MODELS_DIR, draft_storage=storage)
            reloaded = fresh_loader.load(draft_model_id, force_reload=True)
            self.assertTrue(reloaded.parameters["noseWidth"].deprecated)
            self.assertEqual(reloaded.parameters["noseWidth"].replacement_parameter, "noseLength")
            self.assertTrue(reloaded.parameters["legacyAccent"].deprecated)
            self.assertEqual(reloaded.parameters["legacyAccent"].replacement_parameter, "activeAccent")
            self.assertFalse(reloaded.parameters["activeAccent"].deprecated)
            self.assertIsNone(reloaded.parameters["activeAccent"].replacement_parameter)

            # 15. JSON serialization on /api/models/{id} and /api/models/{id}/parameters
            st_det, detail_json = router.handle_get(f"/api/models/{draft_model_id}")
            self.assertEqual(st_det, 200)
            by_id_detail = {p["id"]: p for p in detail_json["parameters"]}
            self.assertIs(by_id_detail["noseWidth"]["deprecated"], True)
            self.assertEqual(by_id_detail["noseWidth"]["replacementParameter"], "noseLength")
            self.assertIs(by_id_detail["jawWidth"]["deprecated"], False)
            self.assertIsNone(by_id_detail["jawWidth"]["replacementParameter"])

            st_params, params_json = router.handle_get(f"/api/models/{draft_model_id}/parameters")
            self.assertEqual(st_params, 200)
            by_id_params = {p["id"]: p for p in params_json["parameters"]}
            self.assertIs(by_id_params["legacyAccent"]["deprecated"], True)
            self.assertEqual(by_id_params["legacyAccent"]["replacementParameter"], "activeAccent")
            self.assertIs(by_id_params["activeAccent"]["deprecated"], False)
            self.assertIsNone(by_id_params["activeAccent"]["replacementParameter"])

            # Verify PATCH /parameters/{id} still rejects editing lifecycle fields in ANAT-224D.3A
            st_patch, patch_err = router.handle_patch(
                f"/api/models/{draft_model_id}/parameters/legacyAccent",
                {"expectedModelRevision": rev1, "changes": {"deprecated": False}},
            )
            self.assertEqual(st_patch, 400, patch_err)
            self.assertIn("Immutable", patch_err["error"])

            # 17. Dependency analysis recognizes replacementParameter references and blocks deletion
            st_dep, dep_report = router.handle_get(
                f"/api/models/{draft_model_id}/parameters/activeAccent/dependencies"
            )
            self.assertEqual(st_dep, 200, dep_report)
            self.assertEqual(dep_report["counts"]["replacementReferences"], 1)
            rep_entries = [
                d for d in dep_report["referencingDefinitions"] if d["kind"] == "replacement_target"
            ]
            self.assertEqual(len(rep_entries), 1)
            self.assertEqual(rep_entries[0]["parameterId"], "legacyAccent")
            self.assertEqual(rep_entries[0]["field"], "replacementParameter")
            self.assertEqual(dep_report["deletionSafety"]["safetyStatus"], "blocked")
            self.assertFalse(dep_report["deletionSafety"]["potentiallySafeToDelete"])
            self.assertFalse(dep_report["deletionSafety"]["deletable"])
            self.assertIn(
                "referenced_by_replacement",
                {b["code"] for b in dep_report["deletionSafety"]["blockingReasons"]},
            )

            # Deletion of activeAccent is also blocked because legacyAccent points to it
            st_del, del_body = router.handle_delete(
                f"/api/models/{draft_model_id}/parameters/activeAccent",
                {"expectedModelRevision": rev1},
            )
            self.assertEqual(st_del, 409, del_body)
            self.assertEqual(del_body["code"], "parameter_has_dependencies")

            # 18. Geometry & derived metric invariance (deprecation metadata does NOT alter geometry)
            model_after = router.models.get_model(draft_model_id)
            defaults_after = model_after.default_values()
            self.assertEqual(
                compute_head_metrics(model_after, defaults_after),
                head_metrics_before,
            )
            self.assertEqual(
                compute_body_metrics(model_after, defaults_after),
                body_metrics_before,
            )
            gen_after = router.generation.generate(
                model_after, {"resolution": "low", "includeBody": True, "values": {}}
            )
            self.assertEqual(_hash_generate_payload(gen_after), geom_hash_before)

            # 19. Preset compatibility: built-in presets & user presets with deprecated params stay valid
            st_preset, created_preset = router.handle_post(
                f"/api/models/{draft_model_id}/presets",
                {
                    "name": "Deprecated Values Preset",
                    "values": {"noseWidth": 0.35, "legacyAccent": 0.8},
                },
            )
            self.assertEqual(st_preset, 201, created_preset)
            self.assertAlmostEqual(created_preset["preset"]["values"]["noseWidth"], 0.35)
            self.assertAlmostEqual(created_preset["preset"]["values"]["legacyAccent"], 0.8)

            st_list, listed_presets = router.handle_get(f"/api/models/{draft_model_id}/presets")
            self.assertEqual(st_list, 200)
            preset_names = {p["name"] for p in listed_presets["presets"]}
            self.assertIn("Deprecated Values Preset", preset_names)
            self.assertIn("Editorial", preset_names)  # built-in presets remain intact

            # Invalid lifecycle metadata on disk is isolated by catalog discovery without crashing
            bad_doc = copy.deepcopy(params_doc)
            bad_doc["parameters"]["legacyAccent"]["replacementParameter"] = "legacyAccent"
            with self.assertRaises(SchemaValidationError):
                router.drafts.update_draft_files(
                    draft_id, rev1, {"parameters.yaml": dump_yaml(bad_doc)}
                )

            # Packaged models directory completely untouched
            self.assertEqual(_dir_sha256_snapshot(_PACKAGED_MODELS_DIR), packaged_before)

    def test_validate_parameter_replacements_rejects_programmatic_invalid_state(self) -> None:
        loader = ModelLoader(_PACKAGED_MODELS_DIR)
        human = loader.load("human")
        # Direct call on valid model passes cleanly
        validate_parameter_replacements(human.parameters, "human/parameters.yaml")

        # Programmatic self-reference caught directly
        eye = human.parameters["eyeSize"]
        bad_params = dict(human.parameters)
        bad_params["eyeSize"] = type(eye)(
            **{**eye.__dict__, "deprecated": True, "replacement_parameter": "eyeSize"}
        )
        with self.assertRaisesRegex(SchemaValidationError, "cannot reference itself"):
            validate_parameter_replacements(bad_params, "synthetic")


if __name__ == "__main__":
    unittest.main()
