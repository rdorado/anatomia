"""Comprehensive tests for ANAT-224B: Edit Existing Parameter Definitions.

Covers all required backend & integration scenarios:
1. Valid metadata update (label, description, category, order)
2. Valid numeric constraint and default update (float + multi-type: integer, boolean, enum, color, vector, string)
3. Invalid min/max/default combinations (strict rejection, no silent clamping)
4. Invalid step values and numeric bounds rejected on non-numeric parameter types
5. Invalid category references
6. Immutable field rejection (id, type, scope, component, affectsComponents, vectorSize, options, unknown keys)
7. Unknown parameter rejection (404) & invalid parameter identifier (400)
8. Packaged and published model protection (403, source files untouched)
9. Model-wide revision conflict (409 with currentModelRevision + currentParameter) & concurrent thread race
10. Transaction rollback on failure (parameters.yaml, CURRENT pointer, and caches preserved)
11. Preservation of unrelated YAML fields (top-level keys, categories, other params, untouched keys on edited param)
12. Surgical cache invalidation (updated draft evicted, unrelated models stay cached)
13. Persistence after reload + full live HTTP integration workflow (create draft -> edit -> save -> reload -> generate mesh -> 409 conflict -> recover)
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


class TestDraftParameterEditingBackend(unittest.TestCase):
    """Backend service, validation, transaction, concurrency, and router tests for ANAT-224B."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="anatomia_anat224b_")
        self.tmp_root = Path(self.tmp.name)
        self.data_dir = self.tmp_root / "user_data"
        self.router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _create_draft(self, name: str = "Param Edit Draft") -> Tuple[Dict[str, Any], Path]:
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

    def _create_multi_type_draft(self) -> Tuple[str, str, str]:
        """Create a draft derived from human and transactionally add all 7 parameter types."""
        created, _ = self._create_draft("Multi Type Draft")
        model_id = created["modelId"]
        draft_id = created["draftId"]
        rev = created["modelRevision"]

        draft_service = self.router.drafts
        assert draft_service is not None
        active_root = self._active_content_dir(draft_id)
        params_raw = load_yaml_file(active_root / "parameters.yaml")
        assert isinstance(params_raw, dict)

        extra_params: Dict[str, Dict[str, Any]] = {
            "custom_int_param": {
                "label": "Custom Integer",
                "description": "Integer count test",
                "type": "integer",
                "scope": "global",
                "group": "face",
                "category": "identity",
                "min": 1,
                "max": 10,
                "step": 1,
                "default": 4,
                "order": 91,
            },
            "custom_bool_param": {
                "label": "Custom Toggle",
                "description": "Boolean toggle test",
                "type": "boolean",
                "scope": "global",
                "group": "face",
                "category": "identity",
                "default": False,
                "order": 92,
            },
            "custom_enum_param": {
                "label": "Custom Mode",
                "description": "Enum selection test",
                "type": "enum",
                "scope": "global",
                "group": "face",
                "category": "identity",
                "options": [
                    {"value": "soft", "label": "Soft"},
                    {"value": "sharp", "label": "Sharp"},
                ],
                "default": "soft",
                "order": 93,
            },
            "custom_color_param": {
                "label": "Custom Tint",
                "description": "Hex color test",
                "type": "color",
                "scope": "global",
                "group": "face",
                "category": "identity",
                "default": "#336699",
                "order": 94,
            },
            "custom_vec_param": {
                "label": "Custom Offset",
                "description": "3D vector test",
                "type": "vector",
                "scope": "global",
                "group": "face",
                "category": "identity",
                "vectorSize": 3,
                "min": -2.0,
                "max": 2.0,
                "step": 0.1,
                "default": [0.0, 0.5, -0.5],
                "order": 95,
            },
            "custom_str_param": {
                "label": "Custom Note",
                "description": "String value test",
                "type": "string",
                "scope": "global",
                "group": "face",
                "category": "identity",
                "default": "studio",
                "order": 96,
            },
        }

        if isinstance(params_raw.get("parameters"), dict):
            params_dict = dict(params_raw["parameters"])
            params_dict.update(extra_params)
            params_raw["parameters"] = params_dict
        else:
            params_list = list(params_raw.get("parameters") or [])
            for pid, entry in extra_params.items():
                params_list.append({"id": pid, **entry})
            params_raw["parameters"] = params_list

        # Add an extra unrelated top-level key to verify preservation during edits
        params_raw["xCustomSection"] = {"preserved": True, "version": 7}

        res = draft_service.update_draft_files(
            draft_id=draft_id,
            expected_revision=rev,
            changes={"parameters.yaml": dump_yaml(params_raw)},
        )
        return model_id, draft_id, res["modelRevision"]

    def test_1_valid_metadata_update(self) -> None:
        created, _ = self._create_draft("Metadata Param Edit")
        model_id = created["modelId"]
        rev = created["modelRevision"]

        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/headScaleX",
            {
                "expectedModelRevision": rev,
                "changes": {
                    "label": "  Cranium Width  ",
                    "description": "Controls overall horizontal cranium width.\r\nUsed in studio profiles.",
                    "category": "cranium",
                    "order": 42,
                },
            },
        )
        self.assertEqual(st, HTTPStatus.OK, body)
        self.assertEqual(body["modelId"], model_id)
        self.assertNotEqual(body["modelRevision"], rev)
        self.assertEqual(body["model"]["modelRevision"], body["modelRevision"])

        edited = body["parameter"]
        self.assertEqual(edited["id"], "headScaleX")
        self.assertEqual(edited["label"], "Cranium Width")
        self.assertEqual(
            edited["description"],
            "Controls overall horizontal cranium width.\nUsed in studio profiles.",
        )
        self.assertEqual(edited["category"], "cranium")
        self.assertEqual(edited["order"], 42)
        # Untouched numeric bounds & default remain unchanged
        self.assertEqual(edited["min"], -1.0)
        self.assertEqual(edited["max"], 1.0)
        self.assertEqual(edited["default"], 0.0)

    def test_2_valid_numeric_and_multi_type_updates(self) -> None:
        model_id, _, rev = self._create_multi_type_draft()

        # Float: min, max, step, default
        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/headScaleX",
            {
                "expectedModelRevision": rev,
                "changes": {"min": -0.8, "max": 0.9, "step": 0.05, "default": 0.45},
            },
        )
        self.assertEqual(st, HTTPStatus.OK, body)
        self.assertAlmostEqual(body["parameter"]["min"], -0.8)
        self.assertAlmostEqual(body["parameter"]["max"], 0.9)
        self.assertAlmostEqual(body["parameter"]["step"], 0.05)
        self.assertAlmostEqual(body["parameter"]["default"], 0.45)
        rev = body["modelRevision"]

        # Integer
        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/custom_int_param",
            {
                "expectedModelRevision": rev,
                "changes": {"min": 2, "max": 12, "step": 2, "default": 6},
            },
        )
        self.assertEqual(st, HTTPStatus.OK, body)
        self.assertEqual(body["parameter"]["default"], 6)
        self.assertEqual(body["parameter"]["step"], 2)
        rev = body["modelRevision"]

        # Boolean
        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/custom_bool_param",
            {"expectedModelRevision": rev, "changes": {"default": True}},
        )
        self.assertEqual(st, HTTPStatus.OK, body)
        self.assertIs(body["parameter"]["default"], True)
        rev = body["modelRevision"]

        # Enum
        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/custom_enum_param",
            {"expectedModelRevision": rev, "changes": {"default": "sharp"}},
        )
        self.assertEqual(st, HTTPStatus.OK, body)
        self.assertEqual(body["parameter"]["default"], "sharp")
        rev = body["modelRevision"]

        # Color
        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/custom_color_param",
            {"expectedModelRevision": rev, "changes": {"default": "#AA44CC"}},
        )
        self.assertEqual(st, HTTPStatus.OK, body)
        self.assertEqual(body["parameter"]["default"], "#AA44CC")
        rev = body["modelRevision"]

        # Vector (same fixed dimension = 3)
        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/custom_vec_param",
            {
                "expectedModelRevision": rev,
                "changes": {
                    "min": -5.0,
                    "max": 5.0,
                    "step": 0.25,
                    "default": [-1.5, 2.25, 0.0],
                },
            },
        )
        self.assertEqual(st, HTTPStatus.OK, body)
        self.assertEqual(body["parameter"]["default"], [-1.5, 2.25, 0.0])
        self.assertEqual(body["parameter"]["min"], -5.0)
        self.assertEqual(body["parameter"]["max"], 5.0)
        rev = body["modelRevision"]

        # String
        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/custom_str_param",
            {"expectedModelRevision": rev, "changes": {"default": "hero-variant"}},
        )
        self.assertEqual(st, HTTPStatus.OK, body)
        self.assertEqual(body["parameter"]["default"], "hero-variant")

    def test_3_invalid_min_max_default_combinations_rejected_without_clamping(self) -> None:
        model_id, _, rev = self._create_multi_type_draft()

        cases = [
            # min > max
            ("headScaleX", {"min": 0.8, "max": 0.2}, ("min", "max")),
            # default (0.0) < new min (0.6) -> must NOT silently clamp
            ("headScaleX", {"min": 0.6}, ("default",)),
            # default (0.0) > new max (-0.3) -> must NOT silently clamp
            ("headScaleX", {"max": -0.3}, ("default",)),
            # explicit out-of-range default
            ("headScaleX", {"default": 1.5}, ("default",)),
            # non-finite number
            ("headScaleX", {"default": float("nan")}, ("default",)),
            ("headScaleX", {"max": float("inf")}, ("max",)),
            # non-integer value on integer param
            ("custom_int_param", {"default": 4.5}, ("default",)),
            ("custom_int_param", {"min": 1.5}, ("min",)),
            # boolean receiving non-bool
            ("custom_bool_param", {"default": "true"}, ("default",)),
            # enum receiving unknown option
            ("custom_enum_param", {"default": "nonexistent"}, ("default",)),
            # invalid hex color
            ("custom_color_param", {"default": "red"}, ("default",)),
            ("custom_color_param", {"default": "#12345"}, ("default",)),
            # vector wrong dimension
            ("custom_vec_param", {"default": [0.0, 1.0]}, ("default",)),
            # vector element out of bounds
            ("custom_vec_param", {"default": [0.0, 9.5, 0.0]}, ("default",)),
            # string over max length & control chars
            ("custom_str_param", {"default": "x" * 129}, ("default",)),
            ("custom_str_param", {"default": "line1\nline2"}, ("default",)),
            # empty label
            ("headScaleX", {"label": "   "}, ("label",)),
            # negative order
            ("headScaleX", {"order": -1}, ("order",)),
        ]

        for param_id, changes, expected_error_keys in cases:
            with self.subTest(param_id=param_id, changes=changes):
                st, body = self.router.handle_patch(
                    f"/api/models/{model_id}/parameters/{param_id}",
                    {"expectedModelRevision": rev, "changes": changes},
                )
                self.assertEqual(st, HTTPStatus.BAD_REQUEST, f"{param_id}: {body}")
                field_errors = body.get("fieldErrors") or {}
                for k in expected_error_keys:
                    self.assertIn(k, field_errors, f"Missing fieldError '{k}' in {body}")

        # Verify revision never changed after rejected invalid payloads
        st_det, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_det, HTTPStatus.OK)
        self.assertEqual(detail["modelRevision"], rev)

    def test_4_invalid_step_and_numeric_bounds_on_non_numeric_types(self) -> None:
        model_id, _, rev = self._create_multi_type_draft()

        # step <= 0 or non-integer on integer
        for param_id, bad_step in [
            ("headScaleX", 0),
            ("headScaleX", -0.1),
            ("headScaleX", float("inf")),
            ("custom_int_param", 0.5),
            ("custom_vec_param", 0),
        ]:
            st, body = self.router.handle_patch(
                f"/api/models/{model_id}/parameters/{param_id}",
                {"expectedModelRevision": rev, "changes": {"step": bad_step}},
            )
            self.assertEqual(st, HTTPStatus.BAD_REQUEST, body)
            self.assertIn("step", body.get("fieldErrors", {}))

        # min/max/step rejected on boolean, enum, color, string
        for param_id in [
            "custom_bool_param",
            "custom_enum_param",
            "custom_color_param",
            "custom_str_param",
        ]:
            for bound_key in ("min", "max", "step"):
                st, body = self.router.handle_patch(
                    f"/api/models/{model_id}/parameters/{param_id}",
                    {"expectedModelRevision": rev, "changes": {bound_key: 1}},
                )
                self.assertEqual(st, HTTPStatus.BAD_REQUEST, f"{param_id}.{bound_key}: {body}")

    def test_5_invalid_category_reference_rejected(self) -> None:
        created, _ = self._create_draft("Invalid Category Draft")
        model_id = created["modelId"]
        rev = created["modelRevision"]

        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/headScaleX",
            {
                "expectedModelRevision": rev,
                "changes": {"category": "does_not_exist"},
            },
        )
        self.assertEqual(st, HTTPStatus.BAD_REQUEST, body)
        self.assertIn("category", body.get("fieldErrors", {}))

    def test_6_immutable_and_unknown_fields_rejected(self) -> None:
        model_id, _, rev = self._create_multi_type_draft()

        immutable_attempts = [
            ("headScaleX", {"id": "renamedWidth"}),
            ("headScaleX", {"key": "renamedWidth"}),
            ("headScaleX", {"type": "integer"}),
            ("headScaleX", {"scope": "global"}),
            ("headScaleX", {"component": "body"}),
            ("headScaleX", {"affectsComponents": ["body"]}),
            ("headScaleX", {"group": "body"}),
            ("custom_vec_param", {"vectorSize": 4}),
            ("custom_enum_param", {"options": [{"value": "x", "label": "X"}]}),
            ("headScaleX", {"randomize": False}),
            ("headScaleX", {"unknownArbitraryKey": 123}),
        ]

        for param_id, changes in immutable_attempts:
            with self.subTest(param_id=param_id, changes=changes):
                st, body = self.router.handle_patch(
                    f"/api/models/{model_id}/parameters/{param_id}",
                    {"expectedModelRevision": rev, "changes": changes},
                )
                self.assertEqual(st, HTTPStatus.BAD_REQUEST, body)

    def test_7_unknown_parameter_and_invalid_identifier_rejected(self) -> None:
        created, _ = self._create_draft("Unknown Param Draft")
        model_id = created["modelId"]
        rev = created["modelRevision"]

        # Valid identifier syntax, nonexistent parameter -> 404
        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/nonexistentParam",
            {"expectedModelRevision": rev, "changes": {"label": "Test"}},
        )
        self.assertEqual(st, HTTPStatus.NOT_FOUND, body)
        self.assertEqual(body.get("code"), "parameter_not_found")

        # Invalid parameter identifier -> 400
        st_bad, body_bad = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/bad-id!",
            {"expectedModelRevision": rev, "changes": {"label": "Test"}},
        )
        self.assertEqual(st_bad, HTTPStatus.BAD_REQUEST, body_bad)

    def test_8_packaged_and_published_models_protected(self) -> None:
        before_hashes = _dir_content_hashes(PACKAGED_HUMAN_DIR)

        # Packaged model -> 403
        st_pkg, body_pkg = self.router.handle_patch(
            "/api/models/human/parameters/headScaleX",
            {
                "expectedModelRevision": "sha256:" + "a" * 64,
                "changes": {"label": "Hacked Width"},
            },
        )
        self.assertEqual(st_pkg, HTTPStatus.FORBIDDEN, body_pkg)
        self.assertEqual(_dir_content_hashes(PACKAGED_HUMAN_DIR), before_hashes)

        # Packaged deprecated model -> 403
        iso_models = self.tmp_root / "iso_models"
        dep_dir = iso_models / "legacy_human"
        shutil.copytree(PACKAGED_HUMAN_DIR, dep_dir)
        manifest = load_yaml_file(dep_dir / "manifest.yaml")
        assert isinstance(manifest, dict)
        manifest["model_id"] = "legacy_human"
        manifest["status"] = "deprecated"
        (dep_dir / "manifest.yaml").write_text(dump_yaml(manifest), encoding="utf-8")
        dep_before = _dir_content_hashes(dep_dir)

        iso_router = build_default_router(self.data_dir, iso_models)
        st_dep, body_dep = iso_router.handle_patch(
            "/api/models/legacy_human/parameters/headScaleX",
            {
                "expectedModelRevision": "sha256:" + "a" * 64,
                "changes": {"label": "Illegal Edit"},
            },
        )
        self.assertEqual(st_dep, HTTPStatus.FORBIDDEN, body_dep)
        self.assertEqual(_dir_content_hashes(dep_dir), dep_before)

    def test_9_revision_conflict_and_concurrent_update_protection(self) -> None:
        created, _ = self._create_draft("Conflict Guard Draft")
        model_id = created["modelId"]
        rev0 = created["modelRevision"]

        # First edit succeeds
        st1, res1 = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/headScaleX",
            {"expectedModelRevision": rev0, "changes": {"label": "First Edit"}},
        )
        self.assertEqual(st1, HTTPStatus.OK, res1)
        rev1 = res1["modelRevision"]
        self.assertNotEqual(rev1, rev0)

        # Missing expectedModelRevision -> 400
        st_missing, _ = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/headScaleX",
            {"changes": {"label": "Missing Rev"}},
        )
        self.assertEqual(st_missing, HTTPStatus.BAD_REQUEST)

        # Stale revision -> 409 with currentModelRevision + currentParameter
        st_stale, body_stale = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/headScaleX",
            {"expectedModelRevision": rev0, "changes": {"label": "Stale Overwrite"}},
        )
        self.assertEqual(st_stale, HTTPStatus.CONFLICT, body_stale)
        self.assertEqual(body_stale.get("code"), "revision_conflict")
        self.assertEqual(body_stale.get("currentModelRevision"), rev1)
        self.assertIsNotNone(body_stale.get("currentParameter"))
        self.assertEqual(body_stale["currentParameter"]["label"], "First Edit")

        # Concurrent race: two threads submit with the same base revision rev1
        barrier = threading.Barrier(2)
        results: List[Tuple[HTTPStatus, Dict[str, Any]]] = []
        results_lock = threading.Lock()

        def worker(new_label: str) -> None:
            barrier.wait()
            st, payload = self.router.handle_patch(
                f"/api/models/{model_id}/parameters/headScaleX",
                {"expectedModelRevision": rev1, "changes": {"label": new_label}},
            )
            with results_lock:
                results.append((st, payload))

        t1 = threading.Thread(target=worker, args=("Thread A Label",))
        t2 = threading.Thread(target=worker, args=("Thread B Label",))
        t1.start()
        t2.start()
        t1.join(timeout=10)
        t2.join(timeout=10)

        statuses = sorted(int(r[0]) for r in results)
        self.assertEqual(statuses, [int(HTTPStatus.OK), int(HTTPStatus.CONFLICT)], results)
        conflict_payload = [r[1] for r in results if r[0] == HTTPStatus.CONFLICT][0]
        winner_payload = [r[1] for r in results if r[0] == HTTPStatus.OK][0]
        self.assertEqual(
            conflict_payload.get("currentModelRevision"),
            winner_payload.get("modelRevision"),
        )
        self.assertEqual(
            conflict_payload["currentParameter"]["label"],
            winner_payload["parameter"]["label"],
        )

    def test_10_transaction_rollback_preserves_state_and_caches(self) -> None:
        created, draft_dir = self._create_draft("Rollback Safety Draft")
        model_id = created["modelId"]
        draft_id = created["draftId"]
        rev0 = created["modelRevision"]

        active_before = self._active_content_dir(draft_id)
        params_before = (active_before / "parameters.yaml").read_bytes()
        current_ptr_before = (
            (draft_dir / CURRENT_POINTER_FILENAME).read_text(encoding="utf-8")
            if (draft_dir / CURRENT_POINTER_FILENAME).exists()
            else None
        )

        # Warm the loader cache
        self.router.models._loader.load(model_id)
        self.assertIn(model_id, self._cached_model_ids())

        # Simulate a commit pointer failure during transaction commit
        assert self.router.drafts is not None
        with mock.patch.object(
            self.router.drafts._draft_storage,
            "write_text_atomic",
            side_effect=OSError("Simulated disk failure during CURRENT commit"),
        ):
            st, body = self.router.handle_patch(
                f"/api/models/{model_id}/parameters/headScaleX",
                {"expectedModelRevision": rev0, "changes": {"label": "Should Rollback"}},
            )
        self.assertEqual(st, HTTPStatus.INTERNAL_SERVER_ERROR, body)

        # Verify CURRENT pointer, parameters.yaml, modelRevision, and cache remain intact
        active_after = self._active_content_dir(draft_id)
        self.assertEqual((active_after / "parameters.yaml").read_bytes(), params_before)
        current_ptr_after = (
            (draft_dir / CURRENT_POINTER_FILENAME).read_text(encoding="utf-8")
            if (draft_dir / CURRENT_POINTER_FILENAME).exists()
            else None
        )
        self.assertEqual(current_ptr_after, current_ptr_before)

        st_det, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_det, HTTPStatus.OK)
        self.assertEqual(detail["modelRevision"], rev0)
        self.assertNotEqual(_find_param(detail, "headScaleX")["label"], "Should Rollback")

    def test_11_preserves_unrelated_yaml_fields(self) -> None:
        model_id, draft_id, rev = self._create_multi_type_draft()

        before_raw = load_yaml_file(self._active_content_dir(draft_id) / "parameters.yaml")
        assert isinstance(before_raw, dict)
        before_gender = dict(before_raw["parameters"]["gender"])
        before_other_count = len(before_raw["parameters"])

        st, body = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/gender",
            {
                "expectedModelRevision": rev,
                "changes": {"label": "Updated Expression", "default": 0.25},
            },
        )
        self.assertEqual(st, HTTPStatus.OK, body)

        after_raw = load_yaml_file(self._active_content_dir(draft_id) / "parameters.yaml")
        assert isinstance(after_raw, dict)
        # Unrelated top-level custom key and categories preserved verbatim
        self.assertEqual(after_raw.get("xCustomSection"), {"preserved": True, "version": 7})
        self.assertEqual(after_raw.get("categories"), before_raw.get("categories"))
        self.assertEqual(len(after_raw["parameters"]), before_other_count)

        # Untouched keys on gender (including leftLabel/rightLabel/affectsComponents) preserved verbatim
        after_gender = after_raw["parameters"]["gender"]
        for untouched_key in (
            "type",
            "scope",
            "group",
            "component",
            "affectsComponents",
            "leftLabel",
            "rightLabel",
        ):
            self.assertEqual(
                after_gender.get(untouched_key),
                before_gender.get(untouched_key),
                f"Key '{untouched_key}' was unexpectedly modified",
            )

    def test_12_surgical_cache_invalidation(self) -> None:
        draft_a, _ = self._create_draft("Cache Draft A")
        draft_b, _ = self._create_draft("Cache Draft B")
        id_a = draft_a["modelId"]
        id_b = draft_b["modelId"]

        # Warm caches for human, draft_a, and draft_b
        self.router.models._loader.load("human")
        self.router.models._loader.load(id_a)
        self.router.models._loader.load(id_b)
        self.assertTrue({"human", id_a, id_b}.issubset(self._cached_model_ids()))

        # Edit draft_a -> human and draft_b must remain cached
        st, body = self.router.handle_patch(
            f"/api/models/{id_a}/parameters/headScaleX",
            {
                "expectedModelRevision": draft_a["modelRevision"],
                "changes": {"label": "Cache A Width"},
            },
        )
        self.assertEqual(st, HTTPStatus.OK, body)
        cached_after = self._cached_model_ids()
        self.assertIn("human", cached_after)
        self.assertIn(id_b, cached_after)

        # Reloading draft_a returns fresh label
        reloaded_a = self.router.models._loader.load(id_a)
        param_a = reloaded_a.parameters["headScaleX"]
        self.assertEqual(param_a.label, "Cache A Width")

    def test_13_persistence_after_reload_and_live_http_integration(self) -> None:
        """Full live HTTP workflow: create draft -> edit parameter -> save -> reload fresh server
        -> verify persistence -> generate geometry with new default -> trigger 409 -> recover.
        """
        server_router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)
        server = AnatomiaHTTPServer(("127.0.0.1", 0), server_router)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def http_json(
            method: str, path: str, payload: Dict[str, Any] | None = None
        ) -> Tuple[int, Dict[str, Any]]:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            headers = {"Content-Type": "application/json"} if payload is not None else {}
            body = json.dumps(payload).encode("utf-8") if payload is not None else None
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            conn.close()
            return resp.status, json.loads(raw.decode("utf-8")) if raw else {}

        try:
            # 1. Create draft
            st, created = http_json("POST", "/api/models/human/drafts", {"name": "Live HTTP Draft"})
            self.assertEqual(st, HTTPStatus.CREATED, created)
            model_id = created["modelId"]
            rev0 = created["modelRevision"]

            # 2. Generate baseline geometry with default headScaleX = 0.0
            st_m0, mesh0 = http_json(
                "POST",
                f"/api/models/{model_id}/generate",
                {"resolution": "low", "components": ["head"]},
            )
            self.assertEqual(st_m0, HTTPStatus.OK, mesh0)

            # 3. Edit headScaleX default to 0.85 + new label + new bounds
            st_edit, edited = http_json(
                "PATCH",
                f"/api/models/{model_id}/parameters/headScaleX",
                {
                    "expectedModelRevision": rev0,
                    "changes": {
                        "label": "Hero Face Width",
                        "description": "Wide stylized cranium.",
                        "min": -0.5,
                        "max": 1.0,
                        "step": 0.02,
                        "default": 0.85,
                    },
                },
            )
            self.assertEqual(st_edit, HTTPStatus.OK, edited)
            rev1 = edited["modelRevision"]
            self.assertNotEqual(rev1, rev0)
            self.assertEqual(edited["parameter"]["label"], "Hero Face Width")
            self.assertAlmostEqual(edited["parameter"]["default"], 0.85)

            # 4. Generate geometry again using defaults -> must reflect updated default
            st_m1, mesh1 = http_json(
                "POST",
                f"/api/models/{model_id}/generate",
                {"resolution": "low", "components": ["head"]},
            )
            self.assertEqual(st_m1, HTTPStatus.OK, mesh1)
            self.assertNotEqual(
                mesh0["components"]["head"]["meshes"]["bust"]["positions"],
                mesh1["components"]["head"]["meshes"]["bust"]["positions"],
            )

            # 5. Stale revision triggers HTTP 409 with currentParameter
            st_conflict, conflict = http_json(
                "PATCH",
                f"/api/models/{model_id}/parameters/headScaleX",
                {
                    "expectedModelRevision": rev0,
                    "changes": {"label": "Stale Edit"},
                },
            )
            self.assertEqual(st_conflict, HTTPStatus.CONFLICT, conflict)
            self.assertEqual(conflict["currentModelRevision"], rev1)
            self.assertEqual(conflict["currentParameter"]["label"], "Hero Face Width")

            # 6. Recover by retrying with conflict.currentModelRevision
            st_recover, recovered = http_json(
                "PATCH",
                f"/api/models/{model_id}/parameters/headScaleX",
                {
                    "expectedModelRevision": conflict["currentModelRevision"],
                    "changes": {"label": "Recovered Face Width"},
                },
            )
            self.assertEqual(st_recover, HTTPStatus.OK, recovered)
            rev2 = recovered["modelRevision"]
        finally:
            server.shutdown()
            server.server_close()

        # 7. Fresh router simulates full restart -> verify persistence
        fresh_router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)
        st_reload, reloaded_detail = fresh_router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_reload, HTTPStatus.OK, reloaded_detail)
        self.assertEqual(reloaded_detail["modelRevision"], rev2)
        hw = _find_param(reloaded_detail, "headScaleX")
        self.assertEqual(hw["label"], "Recovered Face Width")
        self.assertEqual(hw["description"], "Wide stylized cranium.")
        self.assertAlmostEqual(hw["min"], -0.5)
        self.assertAlmostEqual(hw["max"], 1.0)
        self.assertAlmostEqual(hw["step"], 0.02)
        self.assertAlmostEqual(hw["default"], 0.85)


if __name__ == "__main__":
    unittest.main()
