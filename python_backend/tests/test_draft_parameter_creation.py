"""Comprehensive backend and HTTP tests for ANAT-224C.1: Create New Model Parameters.

Covers all 20 required scenarios:
1. Float parameter creation
2. Integer parameter creation
3. Boolean parameter creation
4. Enum parameter creation (object options + string options)
5. Color parameter creation
6. Vector parameter creation
7. String parameter creation
8. Duplicate parameter IDs (existing procedural param & newly created param -> HTTP 409)
9. Invalid identifiers (empty, leading digit, punctuation, whitespace, keyword, dunder, reserved -> HTTP 400)
10. Invalid categories (HTTP 400)
11. Invalid components & affectsComponents + model-independent custom model support
12. Invalid defaults and bounds across all 7 types (strict rejection, no silent clamping)
13. Unsupported fields & rejecting forged bindingStatus='bound' (HTTP 400)
14. Packaged and non-draft model protection (HTTP 403, source untouched)
15. Stale expectedModelRevision (HTTP 409), missing revision (HTTP 400), and concurrent race
16. Transaction rollback on failure (parameters.yaml, CURRENT pointer, revision, and caches preserved)
17. Preservation of existing parameters, parameter ordering, and unrelated top-level YAML fields
18. Persistence after reload (fresh router/loader) + live HTTP server integration
19. Unbound parameter semantics (bindingStatus='unbound', empty affectsComponents by default, cache hit on value change)
20. No geometry changes before/after creation or when passing non-default unbound parameter values
"""

from __future__ import annotations

import hashlib
import http.client
import json
import shutil
import tempfile
import threading
import unittest
from http import HTTPStatus
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest import mock

from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_file
from python_backend.models.draft_storage import CURRENT_POINTER_FILENAME
from python_backend.plugins.human.metrics import compute_body_metrics, compute_head_metrics
from python_backend.server import AnatomiaHTTPServer, build_default_router

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
PACKAGED_MODELS_DIR = REPO_ROOT / "data" / "models"
PACKAGED_HUMAN_DIR = PACKAGED_MODELS_DIR / "human"


def _dir_content_hashes(root: Path) -> Dict[str, str]:
    hashes: Dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        if p.is_file() and not p.is_symlink():
            rel = p.relative_to(root).as_posix()
            hashes[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return hashes


def _find_param(model_detail: Dict[str, Any], param_id: str) -> Dict[str, Any]:
    for p in model_detail.get("parameters", []):
        if p.get("id") == param_id:
            return p
    raise AssertionError(f"Parameter '{param_id}' not found in model detail")


def _geometry_fingerprint(gen_resp: Dict[str, Any]) -> str:
    """Deterministic SHA-256 fingerprint of all generated component meshes & attachments."""
    canonical = {
        "components": {
            cid: {
                "meshes": comp["meshes"],
                "attachments": comp["attachments"],
                "vertexCount": comp["vertexCount"],
                "triangleCount": comp["triangleCount"],
            }
            for cid, comp in sorted(gen_resp["components"].items())
        },
        "vertexCount": gen_resp["vertexCount"],
        "triangleCount": gen_resp["triangleCount"],
        "groundY": gen_resp["groundY"],
    }
    raw = json.dumps(canonical, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


class TestDraftParameterCreationBackend(unittest.TestCase):
    """Service, schema, transaction, concurrency, and router tests for ANAT-224C.1."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="anatomia_anat224c1_")
        self.tmp_root = Path(self.tmp.name)
        self.data_dir = self.tmp_root / "user_data"
        self.router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _create_draft(self, name: str = "Param Creation Draft") -> Tuple[Dict[str, Any], Path]:
        st, created = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(st, HTTPStatus.CREATED, created)
        draft_dir = self.data_dir / "models" / "drafts" / created["draftId"]
        return created, draft_dir

    def _active_content_dir(self, draft_id: str) -> Path:
        draft_service = self.router.drafts
        assert draft_service is not None
        storage = draft_service._draft_storage
        return storage.resolve_draft_content_dir(storage.resolve_draft_dir(draft_id))

    def _cached_model_ids(self) -> set[str]:
        return {loaded.model_id for _, loaded in self.router.models._loader._cache.values()}

    # ------------------------------------------------------------------
    # 1-7: Creation across all 7 existing parameter types
    # ------------------------------------------------------------------
    def test_01_create_float_parameter(self) -> None:
        created, _ = self._create_draft("Float Param Draft")
        model_id = created["modelId"]
        rev0 = created["modelRevision"]

        st, resp = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev0,
                "parameter": {
                    "id": "rightIndexNailLength",
                    "type": "float",
                    "label": "Right Index Nail Length",
                    "description": "Controls nail extension on the right index finger.",
                    "category": "arms",
                    "scope": "component",
                    "component": "body",
                    "default": 0.25,
                    "min": 0.0,
                    "max": 1.0,
                    "step": 0.05,
                    "unit": "cm",
                    "leftLabel": "Short",
                    "rightLabel": "Long",
                },
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED, resp)
        self.assertEqual(resp["bindingStatus"], "unbound")
        self.assertNotEqual(resp["modelRevision"], rev0)
        self.assertEqual(resp["modelId"], model_id)
        self.assertEqual(resp["draftId"], created["draftId"])

        param = resp["parameter"]
        self.assertEqual(param["id"], "rightIndexNailLength")
        self.assertEqual(param["type"], "float")
        self.assertEqual(param["label"], "Right Index Nail Length")
        self.assertEqual(param["description"], "Controls nail extension on the right index finger.")
        self.assertEqual(param["category"], "arms")
        self.assertEqual(param["scope"], "component")
        self.assertEqual(param["component"], "body")
        self.assertEqual(param["group"], "body")
        self.assertEqual(param["default"], 0.25)
        self.assertEqual(param["min"], 0.0)
        self.assertEqual(param["max"], 1.0)
        self.assertEqual(param["step"], 0.05)
        self.assertEqual(param["unit"], "cm")
        self.assertEqual(param["leftLabel"], "Short")
        self.assertEqual(param["rightLabel"], "Long")
        # Unbound representation: explicit bindingStatus & no auto affectsComponents
        self.assertEqual(param["bindingStatus"], "unbound")
        self.assertEqual(param["affectsComponents"], [])

        # Existing procedural parameters remain explicitly bound
        existing_gender = _find_param(resp["model"], "gender")
        self.assertEqual(existing_gender["bindingStatus"], "bound")

    def test_02_create_integer_parameter(self) -> None:
        created, _ = self._create_draft("Int Param Draft")
        st, resp = self.router.handle_post(
            f"/api/models/{created['modelId']}/parameters",
            {
                "expectedModelRevision": created["modelRevision"],
                "parameter": {
                    "id": "vertebraeCount",
                    "type": "integer",
                    "label": "Vertebrae Segments",
                    "category": "torso",
                    "scope": "component",
                    "component": "body",
                    "default": 12,
                    "min": 6,
                    "max": 24,
                    "step": 2,
                },
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED, resp)
        p = resp["parameter"]
        self.assertEqual(p["type"], "integer")
        self.assertEqual(p["default"], 12)
        self.assertIsInstance(p["default"], int)
        self.assertEqual(p["min"], 6)
        self.assertEqual(p["max"], 24)
        self.assertEqual(p["step"], 2)
        self.assertEqual(p["bindingStatus"], "unbound")

    def test_03_create_boolean_parameter(self) -> None:
        created, _ = self._create_draft("Bool Param Draft")
        st, resp = self.router.handle_post(
            f"/api/models/{created['modelId']}/parameters",
            {
                "expectedModelRevision": created["modelRevision"],
                "parameter": {
                    "id": "enableFreckles",
                    "type": "boolean",
                    "label": "Enable Freckles",
                    "category": "identity",
                    "scope": "family",
                    "default": False,
                },
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED, resp)
        p = resp["parameter"]
        self.assertEqual(p["type"], "boolean")
        self.assertIs(p["default"], False)
        self.assertNotIn("min", p)
        self.assertNotIn("max", p)
        self.assertNotIn("step", p)
        self.assertEqual(p["bindingStatus"], "unbound")

    def test_04_create_enum_parameter_object_and_string_options(self) -> None:
        created, _ = self._create_draft("Enum Param Draft")
        model_id = created["modelId"]

        st1, resp1 = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": created["modelRevision"],
                "parameter": {
                    "id": "nailShape",
                    "type": "enum",
                    "label": "Nail Shape",
                    "category": "arms",
                    "default": "almond",
                    "options": [
                        {"value": "square", "label": "Square"},
                        {"value": "almond", "label": "Almond"},
                        {"value": "stiletto", "label": "Stiletto"},
                    ],
                },
            },
        )
        self.assertEqual(st1, HTTPStatus.CREATED, resp1)
        p1 = resp1["parameter"]
        self.assertEqual(p1["type"], "enum")
        self.assertEqual(p1["default"], "almond")
        self.assertEqual(len(p1["options"]), 3)
        self.assertEqual(p1["options"][1], {"value": "almond", "label": "Almond"})
        self.assertEqual(p1["bindingStatus"], "unbound")

        # Also accept simple string options
        st2, resp2 = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": resp1["modelRevision"],
                "parameter": {
                    "id": "browStyle",
                    "type": "enum",
                    "label": "Brow Style",
                    "category": "brows",
                    "default": "arched",
                    "options": ["natural", "arched", "straight"],
                },
            },
        )
        self.assertEqual(st2, HTTPStatus.CREATED, resp2)
        p2 = resp2["parameter"]
        self.assertEqual(p2["default"], "arched")
        self.assertEqual(
            p2["options"],
            [
                {"value": "natural", "label": "natural"},
                {"value": "arched", "label": "arched"},
                {"value": "straight", "label": "straight"},
            ],
        )

    def test_05_create_color_parameter(self) -> None:
        created, _ = self._create_draft("Color Param Draft")
        st, resp = self.router.handle_post(
            f"/api/models/{created['modelId']}/parameters",
            {
                "expectedModelRevision": created["modelRevision"],
                "parameter": {
                    "id": "nailPolishTint",
                    "type": "color",
                    "label": "Nail Polish Tint",
                    "category": "arms",
                    "scope": "global",
                    "default": "#C84B63",
                },
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED, resp)
        p = resp["parameter"]
        self.assertEqual(p["type"], "color")
        self.assertEqual(p["default"], "#C84B63")
        self.assertEqual(p["bindingStatus"], "unbound")

    def test_06_create_vector_parameter(self) -> None:
        created, _ = self._create_draft("Vector Param Draft")
        st, resp = self.router.handle_post(
            f"/api/models/{created['modelId']}/parameters",
            {
                "expectedModelRevision": created["modelRevision"],
                "parameter": {
                    "id": "leftShoulderOffset",
                    "type": "vector",
                    "label": "Left Shoulder Offset",
                    "category": "arms",
                    "component": "body",
                    "vectorSize": 3,
                    "default": [0.0, 0.15, -0.05],
                    "min": -1.0,
                    "max": 1.0,
                    "step": 0.01,
                },
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED, resp)
        p = resp["parameter"]
        self.assertEqual(p["type"], "vector")
        self.assertEqual(p["vectorSize"], 3)
        self.assertEqual(p["default"], [0.0, 0.15, -0.05])
        self.assertEqual(p["min"], -1.0)
        self.assertEqual(p["max"], 1.0)
        self.assertEqual(p["step"], 0.01)
        self.assertEqual(p["bindingStatus"], "unbound")

    def test_07_create_string_parameter(self) -> None:
        created, _ = self._create_draft("String Param Draft")
        st, resp = self.router.handle_post(
            f"/api/models/{created['modelId']}/parameters",
            {
                "expectedModelRevision": created["modelRevision"],
                "parameter": {
                    "id": "sculptNoteTag",
                    "type": "string",
                    "label": "Sculpt Note Tag",
                    "category": "identity",
                    "scope": "global",
                    "default": "studio-reference",
                },
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED, resp)
        p = resp["parameter"]
        self.assertEqual(p["type"], "string")
        self.assertEqual(p["default"], "studio-reference")
        self.assertEqual(p["bindingStatus"], "unbound")

    # ------------------------------------------------------------------
    # 8: Duplicate parameter ID rejection (HTTP 409)
    # ------------------------------------------------------------------
    def test_08_duplicate_parameter_id_rejected_with_409(self) -> None:
        created, _ = self._create_draft("Duplicate Param Draft")
        model_id = created["modelId"]
        rev0 = created["modelRevision"]

        # Duplicate against an existing procedural parameter ('gender')
        st_dup1, err1 = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev0,
                "parameter": {
                    "id": "gender",
                    "type": "float",
                    "label": "Overwrite Gender",
                    "category": "identity",
                    "default": 0.5,
                    "min": -1.0,
                    "max": 1.0,
                },
            },
        )
        self.assertEqual(st_dup1, HTTPStatus.CONFLICT, err1)
        self.assertEqual(err1.get("code"), "duplicate_parameter_id")
        self.assertEqual(err1.get("parameterId"), "gender")

        # Verify existing 'gender' was not altered and revision did not change
        _, detail_after = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(detail_after["modelRevision"], rev0)
        self.assertEqual(_find_param(detail_after, "gender")["label"], "Gender Expression")

        # Create a brand new parameter, then attempt to create the same ID again
        st_ok, ok_resp = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev0,
                "parameter": {
                    "id": "customScarDepth",
                    "type": "float",
                    "label": "Scar Depth",
                    "category": "cranium",
                    "default": 0.1,
                    "min": 0.0,
                    "max": 1.0,
                },
            },
        )
        self.assertEqual(st_ok, HTTPStatus.CREATED, ok_resp)

        st_dup2, err2 = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": ok_resp["modelRevision"],
                "parameter": {
                    "id": "customScarDepth",
                    "type": "float",
                    "label": "Duplicate Scar Depth",
                    "category": "cranium",
                    "default": 0.2,
                    "min": 0.0,
                    "max": 1.0,
                },
            },
        )
        self.assertEqual(st_dup2, HTTPStatus.CONFLICT, err2)
        self.assertEqual(err2.get("code"), "duplicate_parameter_id")
        self.assertEqual(err2.get("parameterId"), "customScarDepth")

    # ------------------------------------------------------------------
    # 9: Invalid identifiers rejected cleanly (HTTP 400, never renamed)
    # ------------------------------------------------------------------
    def test_09_invalid_identifiers_rejected(self) -> None:
        created, _ = self._create_draft("Invalid ID Draft")
        model_id = created["modelId"]
        rev = created["modelRevision"]

        bad_ids: List[Any] = [
            "",
            "   ",
            "123leadingDigit",
            "bad-hyphen-id",
            "has space",
            "has.dot",
            " leadingSpace",
            "trailingSpace ",
            "a" * 65,
            "class",
            "return",
            "True",
            "none",
            "__dunder__",
            "__private",
            "default",
            "expectedModelRevision",
            "bindingStatus",
            "values",
            "affectsComponents",
            12345,
            None,
        ]
        for bad_id in bad_ids:
            with self.subTest(bad_id=bad_id):
                st, err = self.router.handle_post(
                    f"/api/models/{model_id}/parameters",
                    {
                        "expectedModelRevision": rev,
                        "parameter": {
                            "id": bad_id,
                            "type": "float",
                            "label": "Invalid ID Test",
                            "category": "identity",
                            "default": 0.0,
                        },
                    },
                )
                self.assertEqual(st, HTTPStatus.BAD_REQUEST, (bad_id, err))
                self.assertIn("id", err.get("fieldErrors", {}), (bad_id, err))

        # Ensure nothing was written or silently renamed
        _, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(detail["modelRevision"], rev)

    # ------------------------------------------------------------------
    # 10: Invalid category references rejected (HTTP 400)
    # ------------------------------------------------------------------
    def test_10_invalid_categories_rejected(self) -> None:
        created, _ = self._create_draft("Invalid Category Draft")
        model_id = created["modelId"]
        rev = created["modelRevision"]

        for bad_cat in ("", "   ", "nonexistent_category", "wings", None, 42):
            with self.subTest(bad_cat=bad_cat):
                st, err = self.router.handle_post(
                    f"/api/models/{model_id}/parameters",
                    {
                        "expectedModelRevision": rev,
                        "parameter": {
                            "id": "validParamId",
                            "type": "float",
                            "label": "Valid Label",
                            "category": bad_cat,
                            "default": 0.0,
                        },
                    },
                )
                self.assertEqual(st, HTTPStatus.BAD_REQUEST, (bad_cat, err))
                self.assertIn("category", err.get("fieldErrors", {}), (bad_cat, err))

    # ------------------------------------------------------------------
    # 11: Invalid components & affectsComponents + model independence
    # ------------------------------------------------------------------
    def test_11_invalid_components_and_model_independent_categories(self) -> None:
        created, _ = self._create_draft("Component Validation Draft")
        model_id = created["modelId"]
        rev = created["modelRevision"]

        # Unknown component
        st1, err1 = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev,
                "parameter": {
                    "id": "tailLength",
                    "type": "float",
                    "label": "Tail Length",
                    "category": "torso",
                    "component": "tail",
                    "default": 0.5,
                },
            },
        )
        self.assertEqual(st1, HTTPStatus.BAD_REQUEST, err1)
        self.assertIn("component", err1.get("fieldErrors", {}))

        # Unknown component inside affectsComponents
        st2, err2 = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev,
                "parameter": {
                    "id": "wingSpan",
                    "type": "float",
                    "label": "Wing Span",
                    "category": "torso",
                    "affectsComponents": ["head", "wings"],
                    "default": 0.5,
                },
            },
        )
        self.assertEqual(st2, HTTPStatus.BAD_REQUEST, err2)
        self.assertIn("affectsComponents", err2.get("fieldErrors", {}))

        # Model-independent check: add a custom category ('ornaments', group 'accessories')
        # to the draft and verify new parameter creation accepts it and inherits its group.
        draft_service = self.router.drafts
        assert draft_service is not None
        active_dir = self._active_content_dir(created["draftId"])
        params_doc = load_yaml_file(active_dir / "parameters.yaml")
        assert isinstance(params_doc, dict)
        params_doc["categories"].append(
            {
                "id": "ornaments",
                "label": "Ornaments",
                "group": "accessories",
                "order": 99,
                "component": "head",
            }
        )
        tx = draft_service.update_draft_files(
            created["draftId"],
            rev,
            {"parameters.yaml": dump_yaml(params_doc)},
        )

        st3, resp3 = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": tx["modelRevision"],
                "parameter": {
                    "id": "crownHeight",
                    "type": "float",
                    "label": "Crown Height",
                    "category": "ornaments",
                    "default": 0.3,
                    "min": 0.0,
                    "max": 1.0,
                },
            },
        )
        self.assertEqual(st3, HTTPStatus.CREATED, resp3)
        self.assertEqual(resp3["parameter"]["category"], "ornaments")
        self.assertEqual(resp3["parameter"]["group"], "accessories")

    # ------------------------------------------------------------------
    # 12: Invalid defaults, bounds, steps, options, vector sizes (all 7 types)
    # ------------------------------------------------------------------
    def test_12_invalid_defaults_and_bounds_rejected_without_clamping(self) -> None:
        created, _ = self._create_draft("Invalid Values Draft")
        model_id = created["modelId"]
        rev = created["modelRevision"]

        invalid_cases: List[Tuple[str, Dict[str, Any], str]] = [
            (
                "float min > max",
                {"id": "p1", "type": "float", "label": "P1", "category": "arms", "default": 0.5, "min": 1.0, "max": 0.0},
                "min",
            ),
            (
                "float default below min",
                {"id": "p2", "type": "float", "label": "P2", "category": "arms", "default": -0.5, "min": 0.0, "max": 1.0},
                "default",
            ),
            (
                "float default above max",
                {"id": "p3", "type": "float", "label": "P3", "category": "arms", "default": 1.5, "min": 0.0, "max": 1.0},
                "default",
            ),
            (
                "float step <= 0",
                {"id": "p4", "type": "float", "label": "P4", "category": "arms", "default": 0.5, "min": 0.0, "max": 1.0, "step": 0},
                "step",
            ),
            (
                "float non-finite default",
                {"id": "p5", "type": "float", "label": "P5", "category": "arms", "default": float("nan")},
                "default",
            ),
            (
                "float bool default",
                {"id": "p6", "type": "float", "label": "P6", "category": "arms", "default": True},
                "default",
            ),
            (
                "integer non-integer default",
                {"id": "p7", "type": "integer", "label": "P7", "category": "arms", "default": 2.5, "min": 0, "max": 10},
                "default",
            ),
            (
                "integer non-integer min",
                {"id": "p8", "type": "integer", "label": "P8", "category": "arms", "default": 2, "min": 0.5, "max": 10},
                "min",
            ),
            (
                "integer non-integer step",
                {"id": "p9", "type": "integer", "label": "P9", "category": "arms", "default": 2, "min": 0, "max": 10, "step": 0.5},
                "step",
            ),
            (
                "boolean non-bool default",
                {"id": "p10", "type": "boolean", "label": "P10", "category": "arms", "default": "true"},
                "default",
            ),
            (
                "enum empty options",
                {"id": "p11", "type": "enum", "label": "P11", "category": "arms", "default": "a", "options": []},
                "options",
            ),
            (
                "enum duplicate options",
                {"id": "p12", "type": "enum", "label": "P12", "category": "arms", "default": "a", "options": ["a", "a"]},
                "options",
            ),
            (
                "enum default not in options",
                {"id": "p13", "type": "enum", "label": "P13", "category": "arms", "default": "c", "options": ["a", "b"]},
                "default",
            ),
            (
                "color invalid hex",
                {"id": "p14", "type": "color", "label": "P14", "category": "arms", "default": "red"},
                "default",
            ),
            (
                "vector empty default",
                {"id": "p15", "type": "vector", "label": "P15", "category": "arms", "default": []},
                "default",
            ),
            (
                "vector size mismatch",
                {"id": "p16", "type": "vector", "label": "P16", "category": "arms", "vectorSize": 3, "default": [0.0, 1.0]},
                "default",
            ),
            (
                "vector element out of bounds",
                {"id": "p17", "type": "vector", "label": "P17", "category": "arms", "default": [0.0, 2.0], "min": -1.0, "max": 1.0},
                "default",
            ),
            (
                "string too long",
                {"id": "p18", "type": "string", "label": "P18", "category": "arms", "default": "x" * 129},
                "default",
            ),
            (
                "string control char",
                {"id": "p19", "type": "string", "label": "P19", "category": "arms", "default": "bad\nline"},
                "default",
            ),
            (
                "missing default",
                {"id": "p20", "type": "float", "label": "P20", "category": "arms"},
                "default",
            ),
            (
                "unsupported type",
                {"id": "p21", "type": "matrix", "label": "P21", "category": "arms", "default": [1]},
                "type",
            ),
            (
                "invalid scope",
                {"id": "p22", "type": "float", "label": "P22", "category": "arms", "scope": "universe", "default": 0.0},
                "scope",
            ),
        ]

        for label, param_payload, expected_field in invalid_cases:
            with self.subTest(case=label):
                st, err = self.router.handle_post(
                    f"/api/models/{model_id}/parameters",
                    {"expectedModelRevision": rev, "parameter": param_payload},
                )
                self.assertEqual(st, HTTPStatus.BAD_REQUEST, (label, err))
                self.assertIn(expected_field, err.get("fieldErrors", {}), (label, err))

        # Verify revision never advanced
        _, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(detail["modelRevision"], rev)

    # ------------------------------------------------------------------
    # 13: Unsupported fields & rejecting forged bindingStatus='bound'
    # ------------------------------------------------------------------
    def test_13_unsupported_fields_and_forged_bound_status_rejected(self) -> None:
        created, _ = self._create_draft("Unsupported Fields Draft")
        model_id = created["modelId"]
        rev = created["modelRevision"]

        # Numeric bounds rejected on boolean/color/string/enum
        for ptype, default_val, extra in (
            ("boolean", True, {"min": 0}),
            ("color", "#112233", {"max": 1}),
            ("string", "ok", {"step": 0.1}),
            ("enum", "a", {"options": ["a"], "min": 0}),
            ("float", 0.5, {"options": ["a"]}),
            ("float", 0.5, {"vectorSize": 3}),
            ("float", 0.5, {"unknownCustomField": 123}),
            ("float", 0.5, {"deformer": "twist"}),
        ):
            with self.subTest(ptype=ptype, extra=extra):
                param = {
                    "id": "validFieldCheck",
                    "type": ptype,
                    "label": "Field Check",
                    "category": "arms",
                    "default": default_val,
                    **extra,
                }
                st, err = self.router.handle_post(
                    f"/api/models/{model_id}/parameters",
                    {"expectedModelRevision": rev, "parameter": param},
                )
                self.assertEqual(st, HTTPStatus.BAD_REQUEST, (ptype, extra, err))

        # Forging bindingStatus='bound' on creation must be rejected
        st_bound, err_bound = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev,
                "parameter": {
                    "id": "forgedBoundParam",
                    "type": "float",
                    "label": "Forged Bound",
                    "category": "arms",
                    "default": 0.0,
                    "bindingStatus": "bound",
                },
            },
        )
        self.assertEqual(st_bound, HTTPStatus.BAD_REQUEST, err_bound)
        self.assertIn("bindingStatus", err_bound.get("fieldErrors", {}))

        # Unknown top-level key rejected
        st_top, err_top = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev,
                "unexpectedKey": True,
                "parameter": {
                    "id": "topKeyTest",
                    "type": "float",
                    "label": "Top Key",
                    "category": "arms",
                    "default": 0.0,
                },
            },
        )
        self.assertEqual(st_top, HTTPStatus.BAD_REQUEST, err_top)

    # ------------------------------------------------------------------
    # 14: Packaged and non-draft model protection (HTTP 403)
    # ------------------------------------------------------------------
    def test_14_packaged_and_non_draft_models_protected(self) -> None:
        packaged_before = _dir_content_hashes(PACKAGED_HUMAN_DIR)
        _, human_detail = self.router.handle_get("/api/models/human")

        # Packaged model rejected with 403 (even with valid modelRevision or without one)
        for body in (
            {
                "expectedModelRevision": human_detail["modelRevision"],
                "parameter": {
                    "id": "newPackagedParam",
                    "type": "float",
                    "label": "Nope",
                    "category": "arms",
                    "default": 0.0,
                },
            },
            {
                "parameter": {
                    "id": "newPackagedParam2",
                    "type": "float",
                    "label": "Nope",
                    "category": "arms",
                    "default": 0.0,
                },
            },
        ):
            st, err = self.router.handle_post("/api/models/human/parameters", body)
            self.assertEqual(st, HTTPStatus.FORBIDDEN, err)

        self.assertEqual(_dir_content_hashes(PACKAGED_HUMAN_DIR), packaged_before)

        # Published packaged copy in a custom models root is also protected (403)
        custom_packaged = self.tmp_root / "custom_packaged"
        shutil.copytree(PACKAGED_MODELS_DIR, custom_packaged)
        dep_dir = custom_packaged / "deprecated_human"
        shutil.copytree(PACKAGED_HUMAN_DIR, dep_dir)
        manifest = load_yaml_file(dep_dir / "manifest.yaml")
        assert isinstance(manifest, dict)
        manifest["model_id"] = "deprecated_human"
        manifest["status"] = "deprecated"
        (dep_dir / "manifest.yaml").write_text(dump_yaml(manifest), encoding="utf-8")

        custom_router = build_default_router(self.data_dir, custom_packaged)
        st_dep, err_dep = custom_router.handle_post(
            "/api/models/deprecated_human/parameters",
            {
                "expectedModelRevision": "sha256:" + "0" * 64,
                "parameter": {
                    "id": "newDeprecatedParam",
                    "type": "float",
                    "label": "Nope",
                    "category": "arms",
                    "default": 0.0,
                },
            },
        )
        self.assertEqual(st_dep, HTTPStatus.FORBIDDEN, err_dep)

    # ------------------------------------------------------------------
    # 15: Stale revision (409), missing revision (400), & concurrent race
    # ------------------------------------------------------------------
    def test_15_revision_conflict_and_concurrent_creation_race(self) -> None:
        created, _ = self._create_draft("Concurrency Param Draft")
        model_id = created["modelId"]
        rev0 = created["modelRevision"]

        # Missing expectedModelRevision -> 400
        st_missing, err_missing = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "parameter": {
                    "id": "missingRevParam",
                    "type": "float",
                    "label": "Missing Rev",
                    "category": "arms",
                    "default": 0.0,
                }
            },
        )
        self.assertEqual(st_missing, HTTPStatus.BAD_REQUEST, err_missing)
        self.assertIn("expectedModelRevision", err_missing.get("fieldErrors", {}))

        # Stale expectedModelRevision -> 409 with currentModelRevision
        st_first, first = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev0,
                "parameter": {
                    "id": "firstParam",
                    "type": "float",
                    "label": "First Param",
                    "category": "arms",
                    "default": 0.1,
                },
            },
        )
        self.assertEqual(st_first, HTTPStatus.CREATED, first)
        rev1 = first["modelRevision"]

        st_stale, conflict = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev0,
                "parameter": {
                    "id": "staleParam",
                    "type": "float",
                    "label": "Stale Param",
                    "category": "arms",
                    "default": 0.2,
                },
            },
        )
        self.assertEqual(st_stale, HTTPStatus.CONFLICT, conflict)
        self.assertEqual(conflict.get("code"), "revision_conflict")
        self.assertEqual(conflict.get("currentModelRevision"), rev1)

        # Multi-threaded race: two threads submit creations against rev1 simultaneously.
        # Exactly one succeeds (201) and the other gets 409 Conflict (no lost update).
        barrier = threading.Barrier(2)
        results: List[Tuple[int, Dict[str, Any]]] = []
        results_lock = threading.Lock()

        def worker(pid: str) -> None:
            barrier.wait()
            res = self.router.handle_post(
                f"/api/models/{model_id}/parameters",
                {
                    "expectedModelRevision": rev1,
                    "parameter": {
                        "id": pid,
                        "type": "float",
                        "label": f"Race {pid}",
                        "category": "arms",
                        "default": 0.3,
                    },
                },
            )
            with results_lock:
                results.append(res)

        t1 = threading.Thread(target=worker, args=("raceParamAlpha",))
        t2 = threading.Thread(target=worker, args=("raceParamBeta",))
        t1.start()
        t2.start()
        t1.join(timeout=10)
        t2.join(timeout=10)

        statuses = sorted(st for st, _ in results)
        self.assertEqual(statuses, [HTTPStatus.CREATED, HTTPStatus.CONFLICT], results)

    # ------------------------------------------------------------------
    # 16: Transaction rollback on commit failure
    # ------------------------------------------------------------------
    def test_16_transaction_rollback_on_failure_preserves_state_and_caches(self) -> None:
        created, draft_dir = self._create_draft("Rollback Param Draft")
        other, _ = self._create_draft("Unrelated Cached Draft")
        model_id = created["modelId"]

        # First valid creation promotes the draft to versioned snapshot layout with CURRENT pointer.
        st_seed, seeded = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": created["modelRevision"],
                "parameter": {
                    "id": "seededParam",
                    "type": "float",
                    "label": "Seeded Param",
                    "category": "arms",
                    "default": 0.1,
                },
            },
        )
        self.assertEqual(st_seed, HTTPStatus.CREATED, seeded)
        rev0 = seeded["modelRevision"]

        # Warm caches for both drafts
        self.router.handle_get(f"/api/models/{model_id}")
        self.router.handle_get(f"/api/models/{other['modelId']}")
        self.assertIn(other["modelId"], self._cached_model_ids())

        current_before = (draft_dir / CURRENT_POINTER_FILENAME).read_text(encoding="utf-8")
        active_before = self._active_content_dir(created["draftId"])
        params_before = (active_before / "parameters.yaml").read_bytes()

        draft_service = self.router.drafts
        assert draft_service is not None
        with mock.patch.object(
            draft_service._draft_storage,
            "commit_draft_snapshot",
            side_effect=OSError("Simulated disk full during snapshot commit"),
        ):
            st_fail, err_fail = self.router.handle_post(
                f"/api/models/{model_id}/parameters",
                {
                    "expectedModelRevision": rev0,
                    "parameter": {
                        "id": "rolledBackParam",
                        "type": "float",
                        "label": "Rolled Back",
                        "category": "arms",
                        "default": 0.4,
                    },
                },
            )
        self.assertEqual(st_fail, HTTPStatus.INTERNAL_SERVER_ERROR, err_fail)

        # Pointer, parameters.yaml, model revision, and unrelated caches must be intact
        self.assertEqual((draft_dir / CURRENT_POINTER_FILENAME).read_text(encoding="utf-8"), current_before)
        self.assertEqual((self._active_content_dir(created["draftId"]) / "parameters.yaml").read_bytes(), params_before)
        _, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(detail["modelRevision"], rev0)
        self.assertNotIn("rolledBackParam", {p["id"] for p in detail["parameters"]})
        self.assertIn(other["modelId"], self._cached_model_ids())

    # ------------------------------------------------------------------
    # 17: Preservation of existing parameters, order, and unrelated YAML fields
    # ------------------------------------------------------------------
    def test_17_preserves_existing_parameters_order_and_unrelated_yaml_fields(self) -> None:
        created, _ = self._create_draft("Preserve YAML Draft")
        model_id = created["modelId"]
        draft_id = created["draftId"]
        rev0 = created["modelRevision"]

        # Inject an unrelated top-level metadata key into parameters.yaml transactionally
        draft_service = self.router.drafts
        assert draft_service is not None
        active_dir = self._active_content_dir(draft_id)
        raw_before = load_yaml_file(active_dir / "parameters.yaml")
        assert isinstance(raw_before, dict)
        raw_before["customExtensionMetadata"] = {"author": "anat-test", "revisionNote": "keep-me"}
        tx = draft_service.update_draft_files(
            draft_id, rev0, {"parameters.yaml": dump_yaml(raw_before)}
        )

        existing_param_keys_before = list(raw_before["parameters"].keys())
        existing_gender_before = dict(raw_before["parameters"]["gender"])
        existing_categories_before = list(raw_before["categories"])

        st, resp = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": tx["modelRevision"],
                "parameter": {
                    "id": "rightThumbNailWidth",
                    "type": "float",
                    "label": "Right Thumb Nail Width",
                    "category": "arms",
                    "default": 0.5,
                    "min": 0.0,
                    "max": 1.0,
                },
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED, resp)

        raw_after = load_yaml_file(self._active_content_dir(draft_id) / "parameters.yaml")
        assert isinstance(raw_after, dict)
        self.assertEqual(
            raw_after.get("customExtensionMetadata"),
            {"author": "anat-test", "revisionNote": "keep-me"},
        )
        self.assertEqual(raw_after["categories"], existing_categories_before)
        self.assertEqual(raw_after["parameters"]["gender"], existing_gender_before)
        # All existing parameter keys remain in exact original order, with new key appended at end
        after_keys = list(raw_after["parameters"].keys())
        self.assertEqual(after_keys[:-1], existing_param_keys_before)
        self.assertEqual(after_keys[-1], "rightThumbNailWidth")
        self.assertEqual(raw_after["parameters"]["rightThumbNailWidth"]["bindingStatus"], "unbound")
        self.assertEqual(raw_after["parameters"]["rightThumbNailWidth"]["affectsComponents"], [])

    # ------------------------------------------------------------------
    # 18: Persistence across fresh reload + surgical cache invalidation
    # ------------------------------------------------------------------
    def test_18_persists_across_reload_and_invalidates_only_target_model_cache(self) -> None:
        created, _ = self._create_draft("Persist Reload Draft")
        other, _ = self._create_draft("Other Cached Model")
        model_id = created["modelId"]

        # Warm caches for human and other draft
        self.router.handle_get("/api/models/human")
        self.router.handle_get(f"/api/models/{other['modelId']}")
        self.router.handle_post(f"/api/models/{other['modelId']}/generate", {"resolution": "low"})
        self.assertGreater(self.router.generation._engine.cache_size_for_model(other["modelId"]), 0)

        st, resp = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": created["modelRevision"],
                "parameter": {
                    "id": "persistedNewParam",
                    "type": "enum",
                    "label": "Persisted Choice",
                    "category": "identity",
                    "default": "alpha",
                    "options": [{"value": "alpha", "label": "Alpha"}, {"value": "beta", "label": "Beta"}],
                },
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED, resp)

        # Unrelated model caches stay warm
        self.assertIn("human", self._cached_model_ids())
        self.assertIn(other["modelId"], self._cached_model_ids())
        self.assertGreater(self.router.generation._engine.cache_size_for_model(other["modelId"]), 0)

        # Fresh router (simulating full backend restart) reloads the persisted parameter identically
        fresh_router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)
        st_get, reloaded = fresh_router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_get, HTTPStatus.OK, reloaded)
        self.assertEqual(reloaded["modelRevision"], resp["modelRevision"])
        p = _find_param(reloaded, "persistedNewParam")
        self.assertEqual(p["type"], "enum")
        self.assertEqual(p["default"], "alpha")
        self.assertEqual(p["bindingStatus"], "unbound")
        self.assertEqual(p["affectsComponents"], [])

        # Confirm ANAT-224B PATCH editing works cleanly on the newly created parameter
        # while still preventing bindingStatus forgery
        st_patch_bad, err_patch_bad = fresh_router.handle_patch(
            f"/api/models/{model_id}/parameters/persistedNewParam",
            {"expectedModelRevision": reloaded["modelRevision"], "changes": {"bindingStatus": "bound"}},
        )
        self.assertEqual(st_patch_bad, HTTPStatus.BAD_REQUEST, err_patch_bad)

        st_patch_ok, ok_patch = fresh_router.handle_patch(
            f"/api/models/{model_id}/parameters/persistedNewParam",
            {"expectedModelRevision": reloaded["modelRevision"], "changes": {"default": "beta"}},
        )
        self.assertEqual(st_patch_ok, HTTPStatus.OK, ok_patch)
        self.assertEqual(ok_patch["parameter"]["default"], "beta")
        self.assertEqual(ok_patch["parameter"]["bindingStatus"], "unbound")

    # ------------------------------------------------------------------
    # 19 & 20: Unbound parameter semantics & zero geometry changes / cache hits
    # ------------------------------------------------------------------
    def test_19_and_20_unbound_parameters_never_modify_geometry_or_trigger_regeneration(self) -> None:
        created, _ = self._create_draft("Unbound Geometry Invariance Draft")
        model_id = created["modelId"]

        # 1. Generate full character geometry BEFORE creating any new parameters
        st_before, gen_before = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True},
        )
        self.assertEqual(st_before, HTTPStatus.OK, gen_before)
        fp_before = _geometry_fingerprint(gen_before)

        # 2. Create multiple unbound parameters (global, family, component, even explicit affectsComponents)
        rev = created["modelRevision"]
        new_params = [
            {
                "id": "rightIndexNailLength",
                "type": "float",
                "label": "Right Index Nail Length",
                "category": "arms",
                "scope": "component",
                "component": "body",
                "default": 0.25,
                "min": 0.0,
                "max": 1.0,
            },
            {
                "id": "globalUnboundScale",
                "type": "float",
                "label": "Global Unbound Scale",
                "category": "identity",
                "scope": "global",
                "default": 0.0,
                "min": -10.0,
                "max": 10.0,
            },
            {
                "id": "annotatedHeadParam",
                "type": "vector",
                "label": "Annotated Head Param",
                "category": "cranium",
                "scope": "component",
                "component": "head",
                "affectsComponents": ["head", "body"],
                "default": [0.0, 0.0, 0.0],
                "min": -5.0,
                "max": 5.0,
            },
        ]
        for pspec in new_params:
            st_c, resp_c = self.router.handle_post(
                f"/api/models/{model_id}/parameters",
                {"expectedModelRevision": rev, "parameter": pspec},
            )
            self.assertEqual(st_c, HTTPStatus.CREATED, resp_c)
            self.assertEqual(resp_c["bindingStatus"], "unbound")
            self.assertEqual(resp_c["parameter"]["bindingStatus"], "unbound")
            rev = resp_c["modelRevision"]

        # 3. Generate geometry AFTER creation with default values -> identical geometry
        st_after_default, gen_after_default = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True},
        )
        self.assertEqual(st_after_default, HTTPStatus.OK, gen_after_default)
        self.assertEqual(_geometry_fingerprint(gen_after_default), fp_before)

        # 4. Generate geometry again with radically different UNBOUND parameter values ->
        #    MUST be a 100% cache hit (zero geometry regeneration) AND identical geometry!
        st_after_changed, gen_after_changed = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {
                "resolution": "low",
                "includeBody": True,
                "values": {
                    "rightIndexNailLength": 1.0,
                    "globalUnboundScale": 9.75,
                    "annotatedHeadParam": [4.5, -3.2, 2.1],
                },
            },
        )
        self.assertEqual(st_after_changed, HTTPStatus.OK, gen_after_changed)
        self.assertEqual(sorted(gen_after_changed["cacheHits"]), ["body", "head"])
        self.assertEqual(gen_after_changed["cacheMisses"], [])
        self.assertEqual(_geometry_fingerprint(gen_after_changed), fp_before)

    # ------------------------------------------------------------------
    # 21: All 7 unbound types preserve derived metrics and full-body geometry
    # ------------------------------------------------------------------
    def test_21_all_seven_unbound_types_preserve_derived_metrics_and_full_body_geometry(self) -> None:
        created, _ = self._create_draft("All Seven Unbound Invariance")
        model_id = created["modelId"]

        model_before = self.router.models.get_model(model_id)
        defaults_before = {pid: pdef.default for pid, pdef in model_before.parameters.items()}
        head_metrics_before = compute_head_metrics(model_before, defaults_before)
        body_metrics_before = compute_body_metrics(model_before, defaults_before)

        st_before, gen_before = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True},
        )
        self.assertEqual(st_before, HTTPStatus.OK, gen_before)
        fp_before = _geometry_fingerprint(gen_before)

        rev = created["modelRevision"]
        all_seven_specs = [
            {
                "id": "unboundFloat",
                "type": "float",
                "label": "Unbound Float",
                "category": "identity",
                "default": 0.4,
                "min": 0.0,
                "max": 1.0,
                "step": 0.05,
            },
            {
                "id": "unboundInt",
                "type": "integer",
                "label": "Unbound Int",
                "category": "identity",
                "default": 3,
                "min": 0,
                "max": 10,
                "step": 1,
            },
            {
                "id": "unboundBool",
                "type": "boolean",
                "label": "Unbound Bool",
                "category": "identity",
                "default": True,
            },
            {
                "id": "unboundEnum",
                "type": "enum",
                "label": "Unbound Enum",
                "category": "identity",
                "default": "medium",
                "options": [
                    {"value": "low", "label": "Low"},
                    {"value": "medium", "label": "Medium"},
                    {"value": "high", "label": "High"},
                ],
            },
            {
                "id": "unboundColor",
                "type": "color",
                "label": "Unbound Color",
                "category": "identity",
                "default": "#336699",
            },
            {
                "id": "unboundVector",
                "type": "vector",
                "label": "Unbound Vector",
                "category": "identity",
                "default": [0.1, -0.2, 0.3],
                "min": -1.0,
                "max": 1.0,
                "step": 0.1,
            },
            {
                "id": "unboundString",
                "type": "string",
                "label": "Unbound String",
                "category": "identity",
                "scope": "global",
                "default": "note-alpha",
            },
        ]
        for spec in all_seven_specs:
            st_c, resp_c = self.router.handle_post(
                f"/api/models/{model_id}/parameters",
                {"expectedModelRevision": rev, "parameter": spec},
            )
            self.assertEqual(st_c, HTTPStatus.CREATED, resp_c)
            self.assertEqual(resp_c["bindingStatus"], "unbound")
            rev = resp_c["modelRevision"]

        model_after = self.router.models.get_model(model_id)
        defaults_after = {pid: pdef.default for pid, pdef in model_after.parameters.items()}
        self.assertEqual(compute_head_metrics(model_after, defaults_after), head_metrics_before)
        self.assertEqual(compute_body_metrics(model_after, defaults_after), body_metrics_before)

        # Warm target draft cache at defaults, then override every unbound parameter
        st_def, gen_def = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True},
        )
        self.assertEqual(st_def, HTTPStatus.OK, gen_def)
        self.assertEqual(_geometry_fingerprint(gen_def), fp_before)

        st_nondef, gen_nondef = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {
                "resolution": "low",
                "includeBody": True,
                "values": {
                    "unboundFloat": 0.95,
                    "unboundInt": 9,
                    "unboundBool": False,
                    "unboundEnum": "high",
                    "unboundColor": "#FF00AA",
                    "unboundVector": [0.9, -0.8, 0.7],
                    "unboundString": "note-omega",
                },
            },
        )
        self.assertEqual(st_nondef, HTTPStatus.OK, gen_nondef)
        self.assertEqual(sorted(gen_nondef["cacheHits"]), ["body", "head"])
        self.assertEqual(gen_nondef["cacheMisses"], [])
        self.assertEqual(_geometry_fingerprint(gen_nondef), fp_before)

    # ------------------------------------------------------------------
    # 22: PermissionError maps cleanly to HTTP 403 without leaking paths
    # ------------------------------------------------------------------
    def test_22_permission_error_returns_403_without_leaking_paths_or_mutating_draft(self) -> None:
        created, draft_dir = self._create_draft("Permission Protected Draft")
        model_id = created["modelId"]
        draft_id = created["draftId"]

        st_seed, seeded = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": created["modelRevision"],
                "parameter": {
                    "id": "seededPermParam",
                    "type": "float",
                    "label": "Seeded Perm Param",
                    "category": "identity",
                    "default": 0.25,
                    "min": 0.0,
                    "max": 1.0,
                },
            },
        )
        self.assertEqual(st_seed, HTTPStatus.CREATED, seeded)
        rev0 = seeded["modelRevision"]

        current_before = (draft_dir / CURRENT_POINTER_FILENAME).read_text(encoding="utf-8")
        params_before = (self._active_content_dir(draft_id) / "parameters.yaml").read_bytes()

        secret_path = str(draft_dir / "parameters.yaml")
        with mock.patch.object(
            self.router.drafts._draft_storage,  # type: ignore[union-attr]
            "commit_draft_snapshot",
            side_effect=PermissionError(f"Access denied to {secret_path}"),
        ):
            st, err = self.router.handle_post(
                f"/api/models/{model_id}/parameters",
                {
                    "expectedModelRevision": rev0,
                    "parameter": {
                        "id": "permDeniedParam",
                        "type": "float",
                        "label": "Permission Denied Param",
                        "category": "identity",
                        "default": 0.5,
                        "min": 0.0,
                        "max": 1.0,
                    },
                },
            )
        self.assertEqual(st, HTTPStatus.FORBIDDEN, err)
        self.assertNotIn(str(self.data_dir), str(err))
        self.assertEqual((draft_dir / CURRENT_POINTER_FILENAME).read_text(encoding="utf-8"), current_before)
        self.assertEqual((self._active_content_dir(draft_id) / "parameters.yaml").read_bytes(), params_before)
        _, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(detail["modelRevision"], rev0)
        self.assertNotIn("permDeniedParam", {p["id"] for p in detail["parameters"]})


class TestDraftParameterCreationHTTP(unittest.TestCase):
    """End-to-end live HTTP server tests for POST /api/models/{model_id}/parameters."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="anatomia_anat224c1_http_")
        self.data_dir = Path(self.tmp.name) / "user_data"
        self.router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)
        self.server = AnatomiaHTTPServer(("127.0.0.1", 0), self.router)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)
        self.tmp.cleanup()

    def _req(self, method: str, path: str, body: Dict[str, Any] | None = None) -> Tuple[int, Dict[str, Any]]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            headers: Dict[str, str] = {}
            payload = None
            if body is not None:
                payload = json.dumps(body).encode("utf-8")
                headers["Content-Type"] = "application/json"
            conn.request(method, path, body=payload, headers=headers)
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}
        finally:
            conn.close()

    def test_http_create_parameter_conflict_and_packaged_protection(self) -> None:
        st_d, created = self._req("POST", "/api/models/human/drafts", {"name": "HTTP Param Creation"})
        self.assertEqual(st_d, HTTPStatus.CREATED, created)
        model_id = created["modelId"]
        rev0 = created["modelRevision"]

        # Create unbound parameter over HTTP
        st_c, resp_c = self._req(
            "POST",
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev0,
                "parameter": {
                    "id": "rightIndexNailLength",
                    "type": "float",
                    "label": "Right Index Nail Length",
                    "description": "Unbound nail length parameter",
                    "category": "arms",
                    "scope": "component",
                    "component": "body",
                    "default": 0.2,
                    "min": 0.0,
                    "max": 1.0,
                    "step": 0.05,
                },
            },
        )
        self.assertEqual(st_c, HTTPStatus.CREATED, resp_c)
        self.assertEqual(resp_c["bindingStatus"], "unbound")
        self.assertEqual(resp_c["parameter"]["id"], "rightIndexNailLength")
        self.assertEqual(resp_c["parameter"]["bindingStatus"], "unbound")

        # Duplicate ID over HTTP -> 409
        st_dup, err_dup = self._req(
            "POST",
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": resp_c["modelRevision"],
                "parameter": {
                    "id": "rightIndexNailLength",
                    "type": "float",
                    "label": "Dup",
                    "category": "arms",
                    "default": 0.2,
                },
            },
        )
        self.assertEqual(st_dup, HTTPStatus.CONFLICT, err_dup)
        self.assertEqual(err_dup.get("code"), "duplicate_parameter_id")

        # Stale revision over HTTP -> 409
        st_stale, err_stale = self._req(
            "POST",
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": rev0,
                "parameter": {
                    "id": "anotherParam",
                    "type": "boolean",
                    "label": "Another",
                    "category": "arms",
                    "default": True,
                },
            },
        )
        self.assertEqual(st_stale, HTTPStatus.CONFLICT, err_stale)
        self.assertEqual(err_stale.get("code"), "revision_conflict")

        # Packaged model over HTTP -> 403
        st_pkg, _ = self._req(
            "POST",
            "/api/models/human/parameters",
            {
                "expectedModelRevision": rev0,
                "parameter": {
                    "id": "blockedParam",
                    "type": "float",
                    "label": "Blocked",
                    "category": "arms",
                    "default": 0.0,
                },
            },
        )
        self.assertEqual(st_pkg, HTTPStatus.FORBIDDEN)


if __name__ == "__main__":
    unittest.main()
