"""Comprehensive backend & live HTTP integration tests for ANAT-224D.3B: Backend Parameter Lifecycle API."""

from __future__ import annotations

import hashlib
import json
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from unittest.mock import patch
from urllib import error as urlerror
from urllib import request as urlrequest

from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_file
from python_backend.models.draft_storage import DraftStorage
from python_backend.plugins.human.metrics import compute_body_metrics, compute_head_metrics
from python_backend.server import build_default_router


_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


def _dir_sha256_snapshot(directory: Path) -> Dict[str, str]:
    snap: Dict[str, str] = {}
    for p in sorted(directory.rglob("*")):
        if p.is_file():
            snap[str(p.relative_to(directory))] = hashlib.sha256(p.read_bytes()).hexdigest()
    return snap


def _http_json(
    url: str,
    method: str = "GET",
    payload: Optional[Dict[str, Any]] = None,
) -> Tuple[int, Dict[str, Any]]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if payload is not None else {}
    req = urlrequest.Request(url, data=data, headers=headers, method=method)
    try:
        with urlrequest.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urlerror.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode("utf-8"))


def _hash_generate_payload(payload: Dict[str, Any]) -> str:
    h = hashlib.sha256()
    head = payload.get("head") or {}
    body = payload.get("body") or {}
    for key in ("bust", "leftEar", "rightEar", "leftBrow", "rightBrow", "leftLash", "rightLash"):
        mesh = head.get(key) or {}
        h.update(
            (
                f"head.{key}:{mesh.get('positions', '')}|{mesh.get('normals', '')}|"
                f"{mesh.get('uvs', '')}|{mesh.get('colors', '')}|{mesh.get('indices', '')}"
            ).encode("utf-8")
        )
    h.update(json.dumps(head.get("leftEye"), sort_keys=True).encode("utf-8"))
    h.update(json.dumps(head.get("rightEye"), sort_keys=True).encode("utf-8"))
    for key in ("torso", "leftArm", "rightArm", "leftLeg", "rightLeg"):
        mesh = body.get(key) or {}
        h.update(
            (
                f"body.{key}:{mesh.get('positions', '')}|{mesh.get('normals', '')}|"
                f"{mesh.get('uvs', '')}|{mesh.get('colors', '')}|{mesh.get('indices', '')}"
            ).encode("utf-8")
        )
    h.update(json.dumps(payload.get("attachments"), sort_keys=True).encode("utf-8"))
    h.update(f"groundY:{payload.get('groundY')}".encode("utf-8"))
    return h.hexdigest()


class DraftParameterLifecycleTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name)
        self.router = build_default_router(self.data_dir, _PACKAGED_MODELS_DIR)
        self.storage = DraftStorage(self.data_dir, packaged_models_dir=_PACKAGED_MODELS_DIR)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _create_draft(self, name: str = "Lifecycle API Draft") -> Tuple[str, str, str]:
        st, created = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(st, 201, created)
        return created["modelId"], created["draftId"], created["modelRevision"]

    def _add_unbound_param(
        self,
        model_id: str,
        revision: str,
        param_id: str,
        *,
        param_type: str = "float",
        default: Any = 0.25,
        extra: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        spec: Dict[str, Any] = {
            "id": param_id,
            "label": f"Label {param_id}",
            "type": param_type,
            "category": "identity",
            "scope": "component",
            "component": "head",
            "default": default,
        }
        if param_type == "float":
            spec.update({"min": 0.0, "max": 1.0, "step": 0.05})
        if extra:
            spec.update(extra)
        st, created = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {"expectedModelRevision": revision, "parameter": spec},
        )
        self.assertEqual(st, 201, created)
        return created

    def _patch_lifecycle(
        self,
        model_id: str,
        param_id: str,
        revision: Any,
        changes: Any,
    ) -> Tuple[int, Dict[str, Any]]:
        body: Dict[str, Any] = {"changes": changes}
        if revision is not None:
            body["expectedModelRevision"] = revision
        return self.router.handle_patch(
            f"/api/models/{model_id}/parameters/{param_id}/lifecycle",
            body,
        )

    # 1, 2, 3, 4, 5, 6: Deprecate bound & unbound, assign/change/clear replacement, reactivate & keep editable
    def test_01_through_06_core_lifecycle_operations_bound_and_unbound(self) -> None:
        model_id, _, rev = self._create_draft("Core Lifecycle Ops")

        # 1. Deprecate a bound procedural parameter (with replacement)
        st, res = self._patch_lifecycle(
            model_id,
            "noseWidth",
            rev,
            {"deprecated": True, "replacementParameter": "noseLength"},
        )
        self.assertEqual(st, 200, res)
        self.assertEqual(res["modelId"], model_id)
        self.assertEqual(res["parameterId"], "noseWidth")
        self.assertIs(res["deprecated"], True)
        self.assertEqual(res["replacementParameter"], "noseLength")
        self.assertIs(res["noOp"], False)
        self.assertNotEqual(res["modelRevision"], rev)
        self.assertEqual(res["parameter"]["bindingStatus"], "bound")
        self.assertIs(res["parameter"]["deprecated"], True)
        self.assertEqual(res["parameter"]["replacementParameter"], "noseLength")
        rev = res["modelRevision"]

        # Deprecated parameter inside an editable draft remains editable via PATCH /parameters/{id}
        st_edit, edit_res = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/noseWidth",
            {"expectedModelRevision": rev, "changes": {"label": "Deprecated Nose Width"}},
        )
        self.assertEqual(st_edit, 200, edit_res)
        self.assertIs(edit_res["parameter"]["deprecated"], True)
        self.assertEqual(edit_res["parameter"]["replacementParameter"], "noseLength")
        rev = edit_res["modelRevision"]

        # 5. Change existing replacement on already-deprecated parameter
        st, res = self._patch_lifecycle(
            model_id, "noseWidth", rev, {"replacementParameter": "noseBridge"}
        )
        self.assertEqual(st, 200, res)
        self.assertIs(res["deprecated"], True)
        self.assertEqual(res["replacementParameter"], "noseBridge")
        rev = res["modelRevision"]

        # 6. Clear replacement while keeping deprecated = true
        st, res = self._patch_lifecycle(
            model_id, "noseWidth", rev, {"replacementParameter": None}
        )
        self.assertEqual(st, 200, res)
        self.assertIs(res["deprecated"], True)
        self.assertIsNone(res["replacementParameter"])
        rev = res["modelRevision"]

        # Re-assign replacement, then reactivate with replacementParameter omitted -> auto-cleared!
        st, res = self._patch_lifecycle(
            model_id, "noseWidth", rev, {"replacementParameter": "noseLength"}
        )
        self.assertEqual(st, 200, res)
        rev = res["modelRevision"]

        # 3. Reactivate deprecated parameter (omitting replacementParameter auto-clears it)
        st, res = self._patch_lifecycle(model_id, "noseWidth", rev, {"deprecated": False})
        self.assertEqual(st, 200, res)
        self.assertIs(res["deprecated"], False)
        self.assertIsNone(res["replacementParameter"])
        rev = res["modelRevision"]

        # 2 & 4. Deprecate unbound custom parameter, assign replacement, then reactivate with explicit null
        r_a = self._add_unbound_param(model_id, rev, "customTarget")
        r_b = self._add_unbound_param(model_id, r_a["modelRevision"], "customLegacy")
        rev = r_b["modelRevision"]

        st, res = self._patch_lifecycle(
            model_id,
            "customLegacy",
            rev,
            {"deprecated": True, "replacementParameter": "customTarget"},
        )
        self.assertEqual(st, 200, res)
        self.assertEqual(res["parameter"]["bindingStatus"], "unbound")
        self.assertIs(res["deprecated"], True)
        self.assertEqual(res["replacementParameter"], "customTarget")
        rev = res["modelRevision"]

        st, res = self._patch_lifecycle(
            model_id,
            "customLegacy",
            rev,
            {"deprecated": False, "replacementParameter": None},
        )
        self.assertEqual(st, 200, res)
        self.assertIs(res["deprecated"], False)
        self.assertIsNone(res["replacementParameter"])

    # 7, 8, 9: Missing target, self-reference, cycles, and dead-end deprecated chains
    def test_07_08_09_reject_missing_self_cycle_and_dead_end_chains(self) -> None:
        model_id, _, rev = self._create_draft("Graph Validation Draft")
        r1 = self._add_unbound_param(model_id, rev, "paramA")
        r2 = self._add_unbound_param(model_id, r1["modelRevision"], "paramB")
        r3 = self._add_unbound_param(model_id, r2["modelRevision"], "paramC")
        rev = r3["modelRevision"]

        # 7. Missing replacement target
        st, err = self._patch_lifecycle(
            model_id,
            "paramA",
            rev,
            {"deprecated": True, "replacementParameter": "noSuchParam"},
        )
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "replacement_not_found")
        self.assertIn("replacementParameter", err.get("fieldErrors", {}))

        # 8. Self-reference
        st, err = self._patch_lifecycle(
            model_id,
            "paramA",
            rev,
            {"deprecated": True, "replacementParameter": "paramA"},
        )
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "replacement_self_reference")

        # 9. Valid chain A -> B (B active), then B -> A rejected as 2-node cycle
        st, res = self._patch_lifecycle(
            model_id, "paramA", rev, {"deprecated": True, "replacementParameter": "paramB"}
        )
        self.assertEqual(st, 200, res)
        rev = res["modelRevision"]

        st, err = self._patch_lifecycle(
            model_id, "paramB", rev, {"deprecated": True, "replacementParameter": "paramA"}
        )
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "replacement_cycle")

        # Deprecating B without replacement while A -> B exists -> dead-end chain rejected!
        st, err = self._patch_lifecycle(model_id, "paramB", rev, {"deprecated": True})
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "invalid_replacement_chain")

        # Valid 2-hop chain A -> B -> C (C active), then C -> A rejected as 3-node cycle
        st, res = self._patch_lifecycle(
            model_id, "paramB", rev, {"deprecated": True, "replacementParameter": "paramC"}
        )
        self.assertEqual(st, 200, res)
        rev = res["modelRevision"]

        st, err = self._patch_lifecycle(
            model_id, "paramC", rev, {"deprecated": True, "replacementParameter": "paramA"}
        )
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "replacement_cycle")

    # 10, 11, 12: Incompatible types, vector dimensions, and enum options
    def test_10_11_12_reject_incompatible_types_vectors_and_enums(self) -> None:
        model_id, _, rev = self._create_draft("Compatibility Draft")
        r = self._add_unbound_param(
            model_id, rev, "intParam", param_type="integer", default=1, extra={"min": 0, "max": 5, "step": 1}
        )
        r = self._add_unbound_param(
            model_id, r["modelRevision"], "vec2Param", param_type="vector", default=[0.0, 0.0], extra={"vectorSize": 2}
        )
        r = self._add_unbound_param(
            model_id, r["modelRevision"], "vec3Param", param_type="vector", default=[0.0, 0.0, 0.0], extra={"vectorSize": 3}
        )
        r = self._add_unbound_param(
            model_id,
            r["modelRevision"],
            "enumOld",
            param_type="enum",
            default="mid",
            extra={
                "options": [
                    {"value": "low", "label": "Low"},
                    {"value": "mid", "label": "Mid"},
                    {"value": "high", "label": "High"},
                ]
            },
        )
        r = self._add_unbound_param(
            model_id,
            r["modelRevision"],
            "enumNarrow",
            param_type="enum",
            default="low",
            extra={"options": [{"value": "low", "label": "Low"}, {"value": "high", "label": "High"}]},
        )
        r = self._add_unbound_param(
            model_id,
            r["modelRevision"],
            "enumWide",
            param_type="enum",
            default="low",
            extra={
                "options": [
                    {"value": "low", "label": "Low"},
                    {"value": "mid", "label": "Mid"},
                    {"value": "high", "label": "High"},
                    {"value": "ultra", "label": "Ultra"},
                ]
            },
        )
        rev = r["modelRevision"]

        # 10. Incompatible type (float -> integer)
        st, err = self._patch_lifecycle(
            model_id, "noseWidth", rev, {"deprecated": True, "replacementParameter": "intParam"}
        )
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "incompatible_replacement")

        # 11. Vector dimension mismatch (2D -> 3D)
        st, err = self._patch_lifecycle(
            model_id, "vec2Param", rev, {"deprecated": True, "replacementParameter": "vec3Param"}
        )
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "incompatible_replacement")

        # 12. Enum option incompatibility (missing 'mid')
        st, err = self._patch_lifecycle(
            model_id, "enumOld", rev, {"deprecated": True, "replacementParameter": "enumNarrow"}
        )
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "incompatible_replacement")

        # Superset enum IS compatible
        st, ok = self._patch_lifecycle(
            model_id, "enumOld", rev, {"deprecated": True, "replacementParameter": "enumWide"}
        )
        self.assertEqual(st, 200, ok)
        self.assertEqual(ok["replacementParameter"], "enumWide")

    # 13, 14, 15: Immutable/unknown fields, validation errors, packaged/read-only protection, missing params
    def test_13_14_15_immutability_readonly_and_not_found(self) -> None:
        packaged_before = _dir_sha256_snapshot(_PACKAGED_MODELS_DIR)
        model_id, _, rev = self._create_draft("Immutability Draft")

        # 13. Immutable / unknown fields rejected with 400
        for bad_field, bad_val in (
            ("id", "renamed"),
            ("type", "string"),
            ("scope", "global"),
            ("bindingStatus", "unbound"),
            ("default", 0.5),
            ("min", -2.0),
            ("max", 2.0),
            ("component", "body"),
            ("affectsComponents", ["body"]),
            ("status", "published"),
            ("plugin", "other"),
            ("unknownKey", True),
        ):
            with self.subTest(bad_field=bad_field):
                st, err = self._patch_lifecycle(model_id, "noseWidth", rev, {bad_field: bad_val})
                self.assertEqual(st, 400, err)
                self.assertEqual(err["code"], "immutable_field")

        # Invalid deprecated type, invalid identifier, replacement without deprecated, missing/bad revision
        st, err = self._patch_lifecycle(model_id, "noseWidth", rev, {"deprecated": "true"})
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "invalid_lifecycle_field")

        st, err = self._patch_lifecycle(
            model_id, "noseWidth", rev, {"deprecated": True, "replacementParameter": "123-bad"}
        )
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "invalid_replacement_identifier")

        st, err = self._patch_lifecycle(
            model_id, "noseWidth", rev, {"deprecated": False, "replacementParameter": "noseLength"}
        )
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "invalid_lifecycle_field")

        st, err = self._patch_lifecycle(model_id, "noseWidth", None, {"deprecated": True})
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "invalid_revision")

        st, err = self._patch_lifecycle(model_id, "noseWidth", "bad-rev", {"deprecated": True})
        self.assertEqual(st, 400, err)
        self.assertEqual(err["code"], "invalid_revision")

        # 14. Packaged model protection (403 read_only_model)
        human_rev = self.router.models.get_model("human").model_revision
        st, err = self._patch_lifecycle("human", "noseWidth", human_rev, {"deprecated": True})
        self.assertEqual(st, 403, err)
        self.assertEqual(err["code"], "read_only_model")
        self.assertEqual(_dir_sha256_snapshot(_PACKAGED_MODELS_DIR), packaged_before)

        # PermissionError sanitized (403 permission_denied, no path leaks)
        with patch.object(
            self.router.drafts._draft_storage,
            "commit_draft_snapshot",
            side_effect=PermissionError("/secret/internal/revisions denied"),
        ):
            st, err = self._patch_lifecycle(model_id, "noseWidth", rev, {"deprecated": True})
        self.assertEqual(st, 403, err)
        self.assertEqual(err["code"], "permission_denied")
        self.assertNotIn("/secret/internal", json.dumps(err))

        # 15. Missing parameter & unknown model (404)
        st, err = self._patch_lifecycle(model_id, "doesNotExist", rev, {"deprecated": True})
        self.assertEqual(st, 404, err)
        self.assertEqual(err["code"], "parameter_not_found")

        st, err = self._patch_lifecycle("no_such_model", "noseWidth", rev, {"deprecated": True})
        self.assertEqual(st, 404, err)
        self.assertEqual(err["code"], "model_not_found")

    # 16 & 17: Stale revision conflict (409) & concurrent competing lifecycle updates
    def test_16_17_stale_revision_and_concurrent_updates(self) -> None:
        model_id, _, rev0 = self._create_draft("Concurrency Lifecycle Draft")

        st1, res1 = self._patch_lifecycle(model_id, "noseWidth", rev0, {"deprecated": True})
        self.assertEqual(st1, 200, res1)
        rev1 = res1["modelRevision"]

        # 16. Stale revision rejected with 409 + currentModelRevision + currentParameter
        st_stale, err_stale = self._patch_lifecycle(
            model_id, "noseWidth", rev0, {"deprecated": False}
        )
        self.assertEqual(st_stale, 409, err_stale)
        self.assertEqual(err_stale["code"], "revision_conflict")
        self.assertEqual(err_stale["currentModelRevision"], rev1)
        self.assertIs(err_stale["currentParameter"]["deprecated"], True)

        # 17. Concurrent competing lifecycle updates on same revision: 1 wins 200, 1 loses 409
        barrier = threading.Barrier(2)
        outcomes: List[Tuple[str, int, Dict[str, Any]]] = []
        lock = threading.Lock()

        def _worker(tag: str, rep: str) -> None:
            barrier.wait()
            st, body = self._patch_lifecycle(
                model_id, "noseWidth", rev1, {"replacementParameter": rep}
            )
            with lock:
                outcomes.append((tag, st, body))

        t1 = threading.Thread(target=_worker, args=("w1", "noseLength"))
        t2 = threading.Thread(target=_worker, args=("w2", "noseBridge"))
        t1.start()
        t2.start()
        t1.join(timeout=10)
        t2.join(timeout=10)

        statuses = sorted(o[1] for o in outcomes)
        self.assertEqual(statuses, [200, 409], outcomes)
        loser = [o for o in outcomes if o[1] == 409][0]
        self.assertEqual(loser[2]["code"], "revision_conflict")
        winner = [o for o in outcomes if o[1] == 200][0]
        self.assertEqual(loser[2]["currentModelRevision"], winner[2]["modelRevision"])

    # 18, 19, 20, 22: Rollback on validation/FS failure, YAML preservation, and No-Op behavior
    def test_18_19_20_22_rollback_yaml_preservation_and_noop(self) -> None:
        model_id, draft_id, rev0 = self._create_draft("Rollback & NoOp Draft")
        draft_dir = self.storage.resolve_draft_dir(draft_id)
        content_dir = self.storage.resolve_draft_content_dir(draft_dir)

        # Add an unrelated top-level YAML key in parameters.yaml to verify preservation
        params_doc = load_yaml_file(content_dir / "parameters.yaml")
        params_doc["customStudioMetadata"] = {"team": "rigging", "keep": 42}
        tx = self.router.drafts.update_draft_files(
            draft_id, rev0, {"parameters.yaml": dump_yaml(params_doc)}
        )
        rev1 = tx["modelRevision"]
        orig_order = list(params_doc["parameters"].keys())
        orig_categories = list(params_doc["categories"])
        snap_before = _dir_sha256_snapshot(draft_dir)
        ptr_before = self.storage.read_current_snapshot_id(draft_dir)

        # 22. No-op update (deprecated is already False, replacement is already None)
        st_noop, noop_res = self._patch_lifecycle(model_id, "noseWidth", rev1, {"deprecated": False})
        self.assertEqual(st_noop, 200, noop_res)
        self.assertIs(noop_res["noOp"], True)
        self.assertEqual(noop_res["modelRevision"], rev1)
        self.assertEqual(self.storage.read_current_snapshot_id(draft_dir), ptr_before)
        self.assertEqual(_dir_sha256_snapshot(draft_dir), snap_before)

        # 18. Rollback on validation failure (self-reference) leaves disk completely unchanged
        st_inv, _ = self._patch_lifecycle(
            model_id, "noseWidth", rev1, {"deprecated": True, "replacementParameter": "noseWidth"}
        )
        self.assertEqual(st_inv, 400)
        self.assertEqual(_dir_sha256_snapshot(draft_dir), snap_before)
        self.assertEqual(self.router.models.get_model(model_id).model_revision, rev1)

        # 19. Rollback on filesystem failure (OSError -> 500 storage_error, zero path leaks)
        with patch.object(
            self.router.drafts._draft_storage,
            "commit_draft_snapshot",
            side_effect=OSError("disk full"),
        ):
            st_fs, err_fs = self._patch_lifecycle(model_id, "noseWidth", rev1, {"deprecated": True})
        self.assertEqual(st_fs, 500, err_fs)
        self.assertEqual(err_fs["code"], "storage_error")
        self.assertNotIn(str(self.data_dir), json.dumps(err_fs))
        self.assertEqual(_dir_sha256_snapshot(draft_dir), snap_before)
        self.assertEqual(self.router.models.get_model(model_id).model_revision, rev1)

        # 20. Successful commit preserves categories, parameter order, and unrelated top-level YAML keys
        st_ok, ok_res = self._patch_lifecycle(
            model_id, "noseWidth", rev1, {"deprecated": True, "replacementParameter": "noseLength"}
        )
        self.assertEqual(st_ok, 200, ok_res)
        rev2 = ok_res["modelRevision"]

        # Second identical update is a no-op (zero snapshot created!)
        ptr_after_commit = self.storage.read_current_snapshot_id(draft_dir)
        snap_after_commit = _dir_sha256_snapshot(draft_dir)
        st_noop2, noop_res2 = self._patch_lifecycle(
            model_id, "noseWidth", rev2, {"deprecated": True, "replacementParameter": "noseLength"}
        )
        self.assertEqual(st_noop2, 200, noop_res2)
        self.assertIs(noop_res2["noOp"], True)
        self.assertEqual(noop_res2["modelRevision"], rev2)
        self.assertEqual(self.storage.read_current_snapshot_id(draft_dir), ptr_after_commit)
        self.assertEqual(_dir_sha256_snapshot(draft_dir), snap_after_commit)

        # Verify YAML preservation on committed snapshot
        after_dir = self.storage.resolve_draft_content_dir(draft_dir)
        after_doc = load_yaml_file(after_dir / "parameters.yaml")
        self.assertEqual(list(after_doc["parameters"].keys()), orig_order)
        self.assertEqual(after_doc["categories"], orig_categories)
        self.assertEqual(after_doc.get("customStudioMetadata"), {"team": "rigging", "keep": 42})

    # 23, 24, 25: Dependency analysis integration, geometry/cache invariance, and preset compatibility
    def test_23_24_25_dependencies_geometry_cache_invariance_and_presets(self) -> None:
        model_id, _, rev0 = self._create_draft("Invariance & Deps Draft")
        r1 = self._add_unbound_param(model_id, rev0, "activeTarget")
        r2 = self._add_unbound_param(model_id, r1["modelRevision"], "legacySource")
        rev = r2["modelRevision"]

        # Save a user preset referencing BOTH a bound param ('noseWidth') and unbound ('legacySource')
        st_p, _ = self.router.handle_post(
            f"/api/models/{model_id}/presets",
            {"name": "Pre-Deprecation Look", "values": {"noseWidth": 0.4, "legacySource": 0.7}},
        )
        self.assertEqual(st_p, 201)
        presets_file = self.data_dir / "presets.json"
        presets_bytes_before = presets_file.read_bytes()

        # Warm geometry & derived metrics BEFORE lifecycle updates
        model_before = self.router.models.get_model(model_id)
        defaults_before = model_before.default_values()
        head_metrics_before = compute_head_metrics(model_before, defaults_before)
        body_metrics_before = compute_body_metrics(model_before, defaults_before)
        gen_before = self.router.generation.generate(
            model_before, {"resolution": "low", "includeBody": True, "values": {}}
        )
        geom_hash_before = _hash_generate_payload(gen_before)

        # Deprecate bound 'noseWidth' AND unbound 'legacySource' -> 'activeTarget'
        st, res = self._patch_lifecycle(
            model_id, "noseWidth", rev, {"deprecated": True, "replacementParameter": "noseLength"}
        )
        self.assertEqual(st, 200, res)
        rev = res["modelRevision"]

        st, res = self._patch_lifecycle(
            model_id, "legacySource", rev, {"deprecated": True, "replacementParameter": "activeTarget"}
        )
        self.assertEqual(st, 200, res)
        rev = res["modelRevision"]

        # 23. Dependency analysis: 'activeTarget' reports incoming replacement_target & deletion is blocked
        st_dep, dep = self.router.handle_get(
            f"/api/models/{model_id}/parameters/activeTarget/dependencies"
        )
        self.assertEqual(st_dep, 200, dep)
        self.assertEqual(dep["counts"]["replacementReferences"], 1)
        self.assertEqual(dep["deletionSafety"]["safetyStatus"], "blocked")
        self.assertFalse(dep["deletionSafety"]["deletable"])

        st_del, del_err = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/activeTarget",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_del, 409, del_err)
        self.assertEqual(del_err["code"], "parameter_has_dependencies")

        # 24. Geometry, derived metrics, AND component cache hit invariance (ZERO unnecessary regeneration!)
        model_after = self.router.models.get_model(model_id)
        defaults_after = model_after.default_values()
        self.assertEqual(compute_head_metrics(model_after, defaults_after), head_metrics_before)
        self.assertEqual(compute_body_metrics(model_after, defaults_after), body_metrics_before)

        gen_after = self.router.generation.generate(
            model_after, {"resolution": "low", "includeBody": True, "values": {}}
        )
        self.assertEqual(sorted(gen_after["cacheHits"]), ["body", "head"])
        self.assertEqual(gen_after["cacheMisses"], [])
        self.assertEqual(_hash_generate_payload(gen_after), geom_hash_before)

        # Verify non-default deprecated bound parameter ('noseWidth': 0.45) retains exact behavior
        # and does not redirect its value to replacement 'noseLength'
        gen_custom_deprecated = self.router.generation.generate(
            model_after, {"resolution": "low", "includeBody": True, "values": {"noseWidth": 0.45}}
        )
        gen_custom_packaged = self.router.generation.generate(
            self.router.models.get_model("human"),
            {"resolution": "low", "includeBody": True, "values": {"noseWidth": 0.45}},
        )
        self.assertEqual(
            _hash_generate_payload(gen_custom_deprecated),
            _hash_generate_payload(gen_custom_packaged),
        )
        self.assertNotEqual(_hash_generate_payload(gen_custom_deprecated), geom_hash_before)

        # 25. User presets untouched & built-in + user presets still load and preserve values
        self.assertEqual(presets_file.read_bytes(), presets_bytes_before)
        st_pl, pl = self.router.handle_get(f"/api/models/{model_id}/presets")
        self.assertEqual(st_pl, 200)
        user_p = [p for p in pl["presets"] if p["name"] == "Pre-Deprecation Look"][0]
        self.assertAlmostEqual(user_p["values"]["noseWidth"], 0.4)
        self.assertAlmostEqual(user_p["values"]["legacySource"], 0.7)

        # Clearing replacement removes the incoming reference and unblocks deletion of 'activeTarget'
        st_clr, clr_res = self._patch_lifecycle(
            model_id, "legacySource", rev, {"replacementParameter": None}
        )
        self.assertEqual(st_clr, 200, clr_res)
        rev = clr_res["modelRevision"]

        st_dep2, dep2 = self.router.handle_get(
            f"/api/models/{model_id}/parameters/activeTarget/dependencies"
        )
        self.assertEqual(st_dep2, 200, dep2)
        self.assertEqual(dep2["counts"]["replacementReferences"], 0)
        self.assertEqual(dep2["deletionSafety"]["safetyStatus"], "potentially_safe")
        self.assertTrue(dep2["deletionSafety"]["deletable"])

    # 21. Live HTTP integration test with isolated ANATOMIA_DATA_DIR & cold backend restart
    def test_21_live_http_integration_and_cold_backend_restart_persistence(self) -> None:
        script_path = _REPO_ROOT / "python_backend" / "server.py"

        def _spawn_backend(data_dir: Path) -> Tuple[subprocess.Popen[str], str]:
            proc = subprocess.Popen(
                [
                    sys.executable,
                    "-u",
                    str(script_path),
                    "--host",
                    "127.0.0.1",
                    "--port",
                    "0",
                    "--data-dir",
                    str(data_dir),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            assert proc.stdout is not None
            port: Optional[int] = None
            for _ in range(50):
                line = proc.stdout.readline()
                if not line:
                    break
                if line.strip().startswith("ANATOMIA_SERVER_READY port="):
                    port = int(line.strip().split("=", 1)[1])
                    break
            if port is None:
                _stop_backend(proc)
                raise RuntimeError("Backend failed to emit ANATOMIA_SERVER_READY")
            return proc, f"http://127.0.0.1:{port}"

        def _stop_backend(proc: subprocess.Popen[str]) -> None:
            try:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
            finally:
                if proc.stdout is not None:
                    proc.stdout.close()
                if proc.stderr is not None:
                    proc.stderr.close()

        with tempfile.TemporaryDirectory() as iso_tmp:
            iso_data_dir = Path(iso_tmp)
            proc, base_url = _spawn_backend(iso_data_dir)
            try:
                st, created = _http_json(
                    f"{base_url}/api/models/human/drafts",
                    method="POST",
                    payload={"name": "Live HTTP Lifecycle Draft"},
                )
                self.assertEqual(st, 201, created)
                model_id = created["modelId"]
                rev0 = created["modelRevision"]

                # Deprecate noseWidth -> noseLength over real HTTP PATCH
                st, patched = _http_json(
                    f"{base_url}/api/models/{model_id}/parameters/noseWidth/lifecycle",
                    method="PATCH",
                    payload={
                        "expectedModelRevision": rev0,
                        "changes": {"deprecated": True, "replacementParameter": "noseLength"},
                    },
                )
                self.assertEqual(st, 200, patched)
                self.assertIs(patched["deprecated"], True)
                self.assertEqual(patched["replacementParameter"], "noseLength")
                self.assertIs(patched["noOp"], False)
                rev1 = patched["modelRevision"]

                # Cold restart backend on same isolated ANATOMIA_DATA_DIR
                _stop_backend(proc)
                proc, base_url = _spawn_backend(iso_data_dir)

                # Verify persisted lifecycle metadata and revision after cold restart
                st_get, detail = _http_json(f"{base_url}/api/models/{model_id}", method="GET")
                self.assertEqual(st_get, 200, detail)
                self.assertEqual(detail["modelRevision"], rev1)
                by_id = {p["id"]: p for p in detail["parameters"]}
                self.assertIs(by_id["noseWidth"]["deprecated"], True)
                self.assertEqual(by_id["noseWidth"]["replacementParameter"], "noseLength")

                # Verify dependency analysis after restart reports replacement_target on noseLength
                st_dep, dep = _http_json(
                    f"{base_url}/api/models/{model_id}/parameters/noseLength/dependencies",
                    method="GET",
                )
                self.assertEqual(st_dep, 200, dep)
                self.assertEqual(dep["counts"]["replacementReferences"], 1)

                # Reactivate over live HTTP PATCH and verify persistence
                st_react, reactivated = _http_json(
                    f"{base_url}/api/models/{model_id}/parameters/noseWidth/lifecycle",
                    method="PATCH",
                    payload={"expectedModelRevision": rev1, "changes": {"deprecated": False}},
                )
                self.assertEqual(st_react, 200, reactivated)
                self.assertIs(reactivated["deprecated"], False)
                self.assertIsNone(reactivated["replacementParameter"])
            finally:
                _stop_backend(proc)


if __name__ == "__main__":
    unittest.main()
