"""Comprehensive backend tests for ANAT-224D.2: Safe Deletion of Unbound Parameters."""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from unittest.mock import patch
from urllib import error as urlerror
from urllib import request as urlrequest

from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_file
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import DraftStorage
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.server import AnatomiaHTTPServer, build_default_router
from python_backend.services.draft_service import DraftService
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.parameter_dependencies import ParameterDependencyService
from python_backend.services.preset_service import PresetService


_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


def _dir_sha256_snapshot(directory: Path) -> Dict[str, str]:
    snapshot: Dict[str, str] = {}
    for path in sorted(directory.rglob("*")):
        if path.is_file():
            rel = str(path.relative_to(directory))
            snapshot[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
    return snapshot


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
        h.update(f"head.{key}:".encode("utf-8"))
        h.update(str(mesh.get("positions", "")).encode("utf-8"))
        h.update(b"|")
        h.update(str(mesh.get("normals", "")).encode("utf-8"))
        h.update(b"|")
        h.update(str(mesh.get("indices", "")).encode("utf-8"))
    h.update(json.dumps(head.get("leftEye"), sort_keys=True).encode("utf-8"))
    h.update(json.dumps(head.get("rightEye"), sort_keys=True).encode("utf-8"))
    for key in ("torso", "leftArm", "rightArm", "leftLeg", "rightLeg"):
        mesh = body.get(key) or {}
        h.update(f"body.{key}:".encode("utf-8"))
        h.update(str(mesh.get("positions", "")).encode("utf-8"))
        h.update(b"|")
        h.update(str(mesh.get("normals", "")).encode("utf-8"))
        h.update(b"|")
        h.update(str(mesh.get("indices", "")).encode("utf-8"))
    h.update(f"groundY:{payload.get('groundY')}".encode("utf-8"))
    return h.hexdigest()


class DraftParameterDeletionTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name)
        self.router = build_default_router(self.data_dir, _PACKAGED_MODELS_DIR)
        self.draft_storage = DraftStorage(self.data_dir, packaged_models_dir=_PACKAGED_MODELS_DIR)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _create_human_draft(self, name: str = "Deletion Test Draft") -> Tuple[str, str, str]:
        status, created = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(status, 201, created)
        return created["modelId"], created["draftId"], created["modelRevision"]

    def _add_unbound_param(
        self,
        model_id: str,
        revision: str,
        param_id: str,
        *,
        param_type: str = "float",
        default: Any = 0.25,
        category: str = "identity",
        extra: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        spec: Dict[str, Any] = {
            "id": param_id,
            "label": f"Label {param_id}",
            "type": param_type,
            "category": category,
            "scope": "component",
            "component": "head",
            "default": default,
        }
        if param_type == "float":
            spec.update({"min": 0.0, "max": 1.0, "step": 0.05})
        if extra:
            spec.update(extra)
        status, created = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {"expectedModelRevision": revision, "parameter": spec},
        )
        self.assertEqual(status, 201, created)
        return created

    def _read_draft_file(self, draft_id: str, rel: str) -> str:
        draft_root = self.draft_storage.resolve_draft_dir(draft_id)
        content_dir = self.draft_storage.resolve_draft_content_dir(draft_root)
        return (content_dir / rel).read_text(encoding="utf-8")

    # 1. Delete unbound unused parameter + live HTTP endpoint + persistence
    def test_01_delete_unbound_unused_parameter_via_http_and_persists(self) -> None:
        server = AnatomiaHTTPServer(("127.0.0.1", 0), self.router)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{port}"
        try:
            model_id, draft_id, rev0 = self._create_human_draft("HTTP Delete Draft")
            added = self._add_unbound_param(model_id, rev0, "unusedFloatParam")
            rev1 = added["modelRevision"]

            # Dependency report must confirm potentially_safe & deletable
            dep_status, dep_body = _http_json(
                f"{base_url}/api/models/{model_id}/parameters/unusedFloatParam/dependencies"
            )
            self.assertEqual(dep_status, 200, dep_body)
            self.assertTrue(dep_body["analysisComplete"])
            self.assertEqual(dep_body["deletionSafety"]["safetyStatus"], "potentially_safe")
            self.assertTrue(dep_body["deletionSafety"]["deletable"])

            # Delete via HTTP DELETE with JSON body
            del_status, del_body = _http_json(
                f"{base_url}/api/models/{model_id}/parameters/unusedFloatParam",
                method="DELETE",
                payload={"expectedModelRevision": rev1},
            )
            self.assertEqual(del_status, 200, del_body)
            self.assertTrue(del_body["deleted"])
            self.assertEqual(del_body["modelId"], model_id)
            self.assertEqual(del_body["parameterId"], "unusedFloatParam")
            self.assertNotEqual(del_body["modelRevision"], rev1)
            self.assertTrue(del_body["modelRevision"].startswith("sha256:"))
            returned_ids = [p["id"] for p in del_body["model"]["parameters"]]
            self.assertNotIn("unusedFloatParam", returned_ids)
            self.assertEqual(len(returned_ids), 78)

            # Verify persistence on a fresh router instance (simulated restart)
            fresh_router = build_default_router(self.data_dir, _PACKAGED_MODELS_DIR)
            get_status, detail = fresh_router.handle_get(f"/api/models/{model_id}")
            self.assertEqual(get_status, 200)
            self.assertEqual(detail["modelRevision"], del_body["modelRevision"])
            self.assertNotIn("unusedFloatParam", [p["id"] for p in detail["parameters"]])
            self.assertEqual(len(detail["parameters"]), 78)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=3)

    # 2. Reject bound parameter (including bound parameter with zero YAML expression references)
    def test_02_reject_bound_parameters_even_without_yaml_references(self) -> None:
        model_id, _, rev = self._create_human_draft("Bound Protection Draft")

        # headScaleX has expressions + built-in presets + bound
        status, body = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/headScaleX",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(status, 409, body)
        self.assertEqual(body["code"], "bound_parameter_protected")
        self.assertEqual(body["safetyStatus"], "blocked")

        # browThickness has ZERO anatomy.yaml expression references, still bound -> MUST be protected!
        dep_status, dep = self.router.handle_get(
            f"/api/models/{model_id}/parameters/browThickness/dependencies"
        )
        self.assertEqual(dep_status, 200)
        self.assertEqual(dep["referencingExpressions"], [])
        self.assertEqual(dep["bindingStatus"], "bound")

        status2, body2 = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/browThickness",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(status2, 409, body2)
        self.assertEqual(body2["code"], "bound_parameter_protected")
        self.assertFalse(body2["dependencyReport"]["deletionSafety"]["deletable"])

        # Model revision & parameters unchanged
        reloaded = self.router.models.get_model(model_id)
        self.assertEqual(reloaded.model_revision, rev)
        self.assertIn("browThickness", reloaded.parameters)

    # 3. Reject referenced parameter (parameter dependencies & future binding definitions)
    def test_03_reject_parameter_with_definition_or_future_binding_references(self) -> None:
        model_id, draft_id, rev0 = self._create_human_draft("Referenced Param Draft")
        r1 = self._add_unbound_param(model_id, rev0, "parentUnbound")
        r2 = self._add_unbound_param(model_id, r1["modelRevision"], "childUnbound")

        # Add parameter `dependencies: [parentUnbound]` on childUnbound via transaction
        params_doc = load_yaml_file(
            self.draft_storage.resolve_draft_content_dir(
                self.draft_storage.resolve_draft_dir(draft_id)
            )
            / "parameters.yaml"
        )
        params_doc["parameters"]["childUnbound"]["dependencies"] = ["parentUnbound"]
        tx = self.router.drafts.update_draft_files(
            draft_id, r2["modelRevision"], {"parameters.yaml": dump_yaml(params_doc)}
        )
        rev_dep = tx["modelRevision"]

        status, body = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/parentUnbound",
            {"expectedModelRevision": rev_dep},
        )
        self.assertEqual(status, 409, body)
        self.assertEqual(body["code"], "parameter_has_dependencies")
        self.assertEqual(body["safetyStatus"], "blocked")

        # Test future binding definitions (anatomy.yaml bindings section) blocking childUnbound
        anatomy_doc = load_yaml_file(
            self.draft_storage.resolve_draft_content_dir(
                self.draft_storage.resolve_draft_dir(draft_id)
            )
            / "anatomy.yaml"
        )
        anatomy_doc["bindings"] = [
            {"id": "bind_custom", "region": "brow_region", "parameter": "childUnbound", "weight": 1.0}
        ]
        tx2 = self.router.drafts.update_draft_files(
            draft_id, rev_dep, {"anatomy.yaml": dump_yaml(anatomy_doc)}
        )
        rev_bind = tx2["modelRevision"]

        status_b, body_b = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/childUnbound",
            {"expectedModelRevision": rev_bind},
        )
        self.assertEqual(status_b, 409, body_b)
        self.assertEqual(body_b["code"], "parameter_has_dependencies")
        self.assertEqual(body_b["safetyStatus"], "blocked")
        blocker_codes = {b["code"] for b in body_b["blockingReasons"]}
        self.assertIn("referenced_by_binding", blocker_codes)

    # 4. Reject caution classification (user preset, migration, non-empty affectsComponents)
    def test_04_reject_caution_classification(self) -> None:
        model_id, _, rev0 = self._create_human_draft("Caution Draft")
        created = self._add_unbound_param(
            model_id,
            rev0,
            "unboundWithAffects",
            extra={"affectsComponents": ["head"]},
        )
        rev1 = created["modelRevision"]

        dep_status, dep = self.router.handle_get(
            f"/api/models/{model_id}/parameters/unboundWithAffects/dependencies"
        )
        self.assertEqual(dep_status, 200)
        self.assertEqual(dep["deletionSafety"]["safetyStatus"], "caution")
        self.assertFalse(dep["deletionSafety"]["deletable"])

        del_status, del_body = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/unboundWithAffects",
            {"expectedModelRevision": rev1},
        )
        self.assertEqual(del_status, 409, del_body)
        self.assertEqual(del_body["code"], "deletion_blocked_caution")
        self.assertEqual(del_body["safetyStatus"], "caution")
        self.assertIn("unboundWithAffects", self.router.models.get_model(model_id).parameters)

    # 5. Reject incomplete dependency analysis (corrupt presets.json / unreadable / missing preset service)
    def test_05_reject_incomplete_dependency_analysis(self) -> None:
        model_id, _, rev0 = self._create_human_draft("Incomplete Analysis Draft")
        created = self._add_unbound_param(model_id, rev0, "tempUnusedParam")
        rev1 = created["modelRevision"]

        # Case A: Corrupt JSON in user presets.json
        presets_file = self.data_dir / "presets.json"
        presets_file.write_text("{not valid json", encoding="utf-8")
        before_bytes = presets_file.read_bytes()

        status, body = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/tempUnusedParam",
            {"expectedModelRevision": rev1},
        )
        self.assertEqual(status, 409, body)
        self.assertEqual(body["code"], "incomplete_dependency_analysis")
        self.assertEqual(body["safetyStatus"], "blocked")
        self.assertFalse(body["dependencyReport"]["analysisComplete"])
        self.assertGreaterEqual(len(body["incompleteSources"]), 1)
        # Never leaks internal temp path and never mutates presets.json
        self.assertNotIn(str(self.data_dir), json.dumps(body))
        self.assertEqual(presets_file.read_bytes(), before_bytes)

        # Case B: Unexpected root JSON type in presets.json
        presets_file.write_text(json.dumps({"presets": "bad"}), encoding="utf-8")
        status_b, body_b = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/tempUnusedParam",
            {"expectedModelRevision": rev1},
        )
        self.assertEqual(status_b, 409, body_b)
        self.assertEqual(body_b["code"], "incomplete_dependency_analysis")

        # Case C: DraftService configured without PresetService -> analysis incomplete -> blocked
        presets_file.unlink()
        loader = ModelLoader(_PACKAGED_MODELS_DIR, draft_storage=self.draft_storage)
        registry = PluginRegistry()
        registry.register_family(HumanFamilyPlugin())
        draft_svc_no_presets = DraftService(loader, registry, self.draft_storage, preset_service=None)
        from python_backend.services.draft_service import ParameterDeletionBlockedError

        with self.assertRaises(ParameterDeletionBlockedError) as ctx:
            draft_svc_no_presets.delete_draft_parameter(
                model_id, "tempUnusedParam", {"expectedModelRevision": rev1}
            )
        self.assertEqual(ctx.exception.code, "incomplete_dependency_analysis")

    # 6. Reject stale revision & invalid/missing revision
    def test_06_reject_stale_and_invalid_revisions(self) -> None:
        model_id, _, rev0 = self._create_human_draft("Revision Check Draft")
        r1 = self._add_unbound_param(model_id, rev0, "revParam")
        rev1 = r1["modelRevision"]

        # Missing revision -> 400
        st_missing, b_missing = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/revParam", {}
        )
        self.assertEqual(st_missing, 400, b_missing)
        self.assertEqual(b_missing["code"], "invalid_request")
        self.assertIn("expectedModelRevision", b_missing.get("fieldErrors", {}))

        # Malformed revision -> 400
        st_bad, b_bad = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/revParam",
            {"expectedModelRevision": "not-a-sha256"},
        )
        self.assertEqual(st_bad, 400, b_bad)
        self.assertEqual(b_bad["code"], "invalid_request")

        # Unknown payload key -> 400
        st_extra, b_extra = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/revParam",
            {"expectedModelRevision": rev1, "force": True},
        )
        self.assertEqual(st_extra, 400, b_extra)
        self.assertEqual(b_extra["code"], "invalid_request")

        # Stale revision (rev0 instead of rev1) -> 409 revision_conflict
        st_stale, b_stale = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/revParam",
            {"expectedModelRevision": rev0},
        )
        self.assertEqual(st_stale, 409, b_stale)
        self.assertEqual(b_stale["code"], "revision_conflict")
        self.assertEqual(b_stale["currentModelRevision"], rev1)
        self.assertIn("revParam", self.router.models.get_model(model_id).parameters)

    # 7. Concurrent deletion/update race & TOCTOU prevention
    def test_07_concurrent_delete_and_update_race_and_toctou_revalidation(self) -> None:
        model_id, _, rev0 = self._create_human_draft("Concurrency Race Draft")
        r1 = self._add_unbound_param(model_id, rev0, "raceParam")
        rev1 = r1["modelRevision"]

        barrier = threading.Barrier(2)
        results: List[Tuple[str, int, Dict[str, Any]]] = []
        res_lock = threading.Lock()

        def _do_delete() -> None:
            barrier.wait()
            st, body = self.router.handle_delete(
                f"/api/models/{model_id}/parameters/raceParam",
                {"expectedModelRevision": rev1},
            )
            with res_lock:
                results.append(("delete", st, body))

        def _do_update() -> None:
            barrier.wait()
            st, body = self.router.handle_patch(
                f"/api/models/{model_id}/parameters/raceParam",
                {"expectedModelRevision": rev1, "changes": {"label": "Updated Label"}},
            )
            with res_lock:
                results.append(("update", st, body))

        t1 = threading.Thread(target=_do_delete)
        t2 = threading.Thread(target=_do_update)
        t1.start()
        t2.start()
        t1.join(timeout=10)
        t2.join(timeout=10)

        statuses = sorted(r[1] for r in results)
        self.assertEqual(statuses, [200, 409], results)
        loser = [r for r in results if r[1] == 409][0]
        self.assertEqual(loser[2]["code"], "revision_conflict")

        # TOCTOU check: dependency report says potentially_safe, then a user preset is added
        # BEFORE delete is invoked -> backend MUST revalidate inside the lock and block!
        model_id2, _, rev_a = self._create_human_draft("TOCTOU Draft")
        r_a = self._add_unbound_param(model_id2, rev_a, "toctouParam")
        rev_b = r_a["modelRevision"]

        dep_st, dep_before = self.router.handle_get(
            f"/api/models/{model_id2}/parameters/toctouParam/dependencies"
        )
        self.assertEqual(dep_st, 200)
        self.assertEqual(dep_before["deletionSafety"]["safetyStatus"], "potentially_safe")

        # Concurrent preset created after dependency check
        ps_st, _ = self.router.handle_post(
            f"/api/models/{model_id2}/presets",
            {"name": "Sneaky Preset", "values": {"toctouParam": 0.9}},
        )
        self.assertEqual(ps_st, 201)

        # Even with the exact same current modelRevision, backend MUST revalidate & reject!
        del_st, del_body = self.router.handle_delete(
            f"/api/models/{model_id2}/parameters/toctouParam",
            {"expectedModelRevision": rev_b},
        )
        self.assertEqual(del_st, 409, del_body)
        self.assertEqual(del_body["code"], "deletion_blocked_caution")
        self.assertIn("toctouParam", self.router.models.get_model(model_id2).parameters)

    # 8. Preset references: built-in, current/older/legacy user presets, other-model presets
    def test_08_preset_references_distinguish_versions_legacy_and_other_models(self) -> None:
        model_id, draft_id, rev0 = self._create_human_draft("Preset Safety Draft")
        r1 = self._add_unbound_param(model_id, rev0, "otherModelOnlyParam")
        r2 = self._add_unbound_param(model_id, r1["modelRevision"], "legacyUserParam")
        r3 = self._add_unbound_param(model_id, r2["modelRevision"], "builtinPresetParam")
        rev = r3["modelRevision"]

        # Add built-in preset referencing builtinPresetParam
        tx = self.router.drafts.update_draft_files(
            draft_id,
            rev,
            {
                "presets/custom_builtin.yaml": dump_yaml(
                    {
                        "id": "custom_builtin",
                        "model_id": model_id,
                        "model_version": "0.9.0",
                        "name": "Older Builtin",
                        "subtitle": "Older version preset",
                        "values": {"builtinPresetParam": 0.75},
                    }
                )
            },
        )
        rev = tx["modelRevision"]

        # Write user presets:
        # 1) Another model's preset using 'otherModelOnlyParam' (MUST NOT block this draft!)
        # 2) Legacy {face, body} older-version user preset referencing 'legacyUserParam' (MUST block!)
        presets_file = self.data_dir / "presets.json"
        presets_payload = {
            "schemaVersion": "1.0",
            "presets": [
                {
                    "id": "other_model_p1",
                    "modelId": "some_other_model",
                    "modelVersion": "1.0.0",
                    "name": "Other Model Preset",
                    "values": {"otherModelOnlyParam": 0.8},
                    "custom": True,
                },
                {
                    "id": "legacy_user_p1",
                    "modelId": model_id,
                    "modelVersion": "0.9.0",
                    "name": "Legacy User Preset",
                    "face": {"legacyUserParam": 0.65},
                    "body": {},
                    "custom": True,
                },
            ],
        }
        presets_file.write_text(json.dumps(presets_payload, indent=2), encoding="utf-8")
        presets_bytes_before = presets_file.read_bytes()

        # Built-in older-version preset -> blocked
        st_bi, b_bi = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/builtinPresetParam",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_bi, 409, b_bi)
        self.assertEqual(b_bi["code"], "parameter_has_dependencies")
        bi_refs = b_bi["dependencyReport"]["presetReferences"]
        self.assertEqual(len(bi_refs), 1)
        self.assertEqual(bi_refs[0]["versionRelation"], "older")

        # Legacy user preset -> blocked (caution) & presets.json untouched
        st_leg, b_leg = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/legacyUserParam",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_leg, 409, b_leg)
        self.assertEqual(b_leg["code"], "deletion_blocked_caution")
        leg_refs = b_leg["dependencyReport"]["presetReferences"]
        self.assertEqual(len(leg_refs), 1)
        self.assertTrue(leg_refs[0]["legacyFormat"])
        self.assertEqual(leg_refs[0]["versionRelation"], "older")

        # Other-model preset ONLY -> ignored cleanly -> deletion SUCCEEDS!
        dep_st, dep_other = self.router.handle_get(
            f"/api/models/{model_id}/parameters/otherModelOnlyParam/dependencies"
        )
        self.assertEqual(dep_st, 200)
        self.assertEqual(dep_other["counts"]["otherModelPresetsIgnored"], 1)
        self.assertEqual(dep_other["deletionSafety"]["safetyStatus"], "potentially_safe")

        st_ok, b_ok = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/otherModelOnlyParam",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_ok, 200, b_ok)
        self.assertTrue(b_ok["deleted"])
        # User presets file must never be mutated
        self.assertEqual(presets_file.read_bytes(), presets_bytes_before)

    # 9. Migration references
    def test_09_reject_migration_references(self) -> None:
        model_id, draft_id, rev0 = self._create_human_draft("Migration Ref Draft")
        r1 = self._add_unbound_param(model_id, rev0, "migratedUnbound")
        manifest_doc = load_yaml_file(
            self.draft_storage.resolve_draft_content_dir(
                self.draft_storage.resolve_draft_dir(draft_id)
            )
            / "manifest.yaml"
        )
        manifest_doc["migrations"] = [
            {
                "fromVersion": "0.9.0",
                "toVersion": "1.0.0",
                "renames": {"legacyKey": "migratedUnbound"},
                "removed": [],
                "defaults": {},
            }
        ]
        tx = self.router.drafts.update_draft_files(
            draft_id, r1["modelRevision"], {"manifest.yaml": dump_yaml(manifest_doc)}
        )

        st, body = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/migratedUnbound",
            {"expectedModelRevision": tx["modelRevision"]},
        )
        self.assertEqual(st, 409, body)
        self.assertEqual(body["code"], "deletion_blocked_caution")
        self.assertEqual(body["safetyStatus"], "caution")
        self.assertEqual(body["counts"]["migrationReferences"], 1)

    # 10. Derived metric references (direct & transitive)
    def test_10_reject_derived_metric_references(self) -> None:
        model_id, draft_id, rev0 = self._create_human_draft("Derived Metric Ref Draft")
        r1 = self._add_unbound_param(model_id, rev0, "customMetricDriver")
        anatomy_doc = load_yaml_file(
            self.draft_storage.resolve_draft_content_dir(
                self.draft_storage.resolve_draft_dir(draft_id)
            )
            / "anatomy.yaml"
        )
        anatomy_doc["derivedHeadMetrics"]["custom_direct"] = "customMetricDriver * 0.5"
        anatomy_doc["derivedHeadMetrics"]["custom_transitive"] = "custom_direct + 1.0"
        # ANAT-224E.3A: load-time validation now rejects expressions referencing unbound parameters
        from python_backend.schemas.parameter_schema import SchemaValidationError

        with self.assertRaises(SchemaValidationError) as ctx:
            self.router.drafts.update_draft_files(
                draft_id, r1["modelRevision"], {"anatomy.yaml": dump_yaml(anatomy_doc)}
            )
        self.assertIn("unbound parameter 'customMetricDriver'", str(ctx.exception))

        # Defense-in-depth: dependency analysis & deletion eligibility still block any parameter
        # referenced directly or transitively by a derived metric expression
        live_model = self.router.models.get_model(model_id)
        mutated_anatomy = dict(live_model.anatomy)
        mutated_head = dict(mutated_anatomy["derivedHeadMetrics"])
        mutated_head["custom_direct"] = "customMetricDriver * 0.5"
        mutated_head["custom_transitive"] = "custom_direct + 1.0"
        mutated_anatomy["derivedHeadMetrics"] = mutated_head
        import dataclasses
        from python_backend.services.parameter_deleter import evaluate_parameter_deletion_eligibility
        from python_backend.services.parameter_dependencies import analyze_parameter_dependencies

        synth_ref_model = dataclasses.replace(live_model, anatomy=mutated_anatomy)
        report = analyze_parameter_dependencies(
            synth_ref_model,
            "customMetricDriver",
            preset_service=self.router.presets,
            registry=self.router.models._registry,
            require_complete=True,
        )
        self.assertEqual(report["counts"]["directExpressions"], 1)
        self.assertEqual(report["counts"]["transitiveExpressions"], 1)
        blocked = evaluate_parameter_deletion_eligibility(
            synth_ref_model, "customMetricDriver", report
        )
        self.assertIsNotNone(blocked)
        self.assertEqual(blocked[0], "parameter_has_dependencies")

    # 11. Visibility dependencies (canonical & map-style)
    def test_11_reject_visibility_dependencies(self) -> None:
        model_id, draft_id, rev0 = self._create_human_draft("Visibility Ref Draft")
        r1 = self._add_unbound_param(
            model_id, rev0, "canonicalToggle", param_type="boolean", default=True
        )
        r2 = self._add_unbound_param(
            model_id, r1["modelRevision"], "mapToggle", param_type="boolean", default=False
        )
        r3 = self._add_unbound_param(model_id, r2["modelRevision"], "dependentA")
        r4 = self._add_unbound_param(model_id, r3["modelRevision"], "dependentB")

        params_doc = load_yaml_file(
            self.draft_storage.resolve_draft_content_dir(
                self.draft_storage.resolve_draft_dir(draft_id)
            )
            / "parameters.yaml"
        )
        params_doc["parameters"]["dependentA"]["visibleWhen"] = {
            "parameter": "canonicalToggle",
            "equals": True,
        }
        params_doc["parameters"]["dependentB"]["visibleWhen"] = {"mapToggle": True}
        tx = self.router.drafts.update_draft_files(
            draft_id, r4["modelRevision"], {"parameters.yaml": dump_yaml(params_doc)}
        )

        st1, b1 = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/canonicalToggle",
            {"expectedModelRevision": tx["modelRevision"]},
        )
        self.assertEqual(st1, 409, b1)
        self.assertEqual(b1["code"], "parameter_has_dependencies")
        self.assertEqual(b1["counts"]["visibilityDependencies"], 1)

        st2, b2 = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/mapToggle",
            {"expectedModelRevision": tx["modelRevision"]},
        )
        self.assertEqual(st2, 409, b2)
        self.assertEqual(b2["code"], "parameter_has_dependencies")
        self.assertEqual(b2["counts"]["visibilityDependencies"], 1)

    # 12. Component dependencies (toggleKey)
    def test_12_reject_component_toggle_dependency(self) -> None:
        model_id, draft_id, rev0 = self._create_human_draft("Component Toggle Draft")
        r1 = self._add_unbound_param(
            model_id, rev0, "customBodyToggle", param_type="boolean", default=True
        )
        body_comp = load_yaml_file(
            self.draft_storage.resolve_draft_content_dir(
                self.draft_storage.resolve_draft_dir(draft_id)
            )
            / "components/body.yaml"
        )
        body_comp["toggleKey"] = "customBodyToggle"
        tx = self.router.drafts.update_draft_files(
            draft_id, r1["modelRevision"], {"components/body.yaml": dump_yaml(body_comp)}
        )

        st, body = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/customBodyToggle",
            {"expectedModelRevision": tx["modelRevision"]},
        )
        self.assertEqual(st, 409, body)
        self.assertEqual(body["code"], "parameter_has_dependencies")
        self.assertIn(
            "referenced_by_component_toggle",
            {b["code"] for b in body["blockingReasons"]},
        )

    # 13. Unknown parameter, unknown model, and invalid IDs
    def test_13_unknown_parameter_unknown_model_and_invalid_ids(self) -> None:
        model_id, _, rev = self._create_human_draft("Unknown Param Draft")

        st_p, b_p = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/nonExistentParam",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_p, 404, b_p)
        self.assertEqual(b_p["code"], "parameter_not_found")

        st_m, b_m = self.router.handle_delete(
            "/api/models/no_such_model/parameters/eyeSize",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_m, 404, b_m)
        self.assertEqual(b_m["code"], "model_not_found")

        st_bad_p, b_bad_p = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/123-bad",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_bad_p, 400, b_bad_p)
        self.assertEqual(b_bad_p["code"], "invalid_parameter_id")

        st_bad_m, b_bad_m = self.router.handle_delete(
            "/api/models/bad..id/parameters/eyeSize",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_bad_m, 400, b_bad_m)
        self.assertEqual(b_bad_m["code"], "invalid_model_id")

    # 14. Packaged model protection & PermissionError sanitization
    def test_14_packaged_model_protection_and_permission_sanitization(self) -> None:
        packaged_before = _dir_sha256_snapshot(_PACKAGED_MODELS_DIR)
        human_rev = self.router.models.get_model("human").model_revision

        st, body = self.router.handle_delete(
            "/api/models/human/parameters/eyeSize",
            {"expectedModelRevision": human_rev},
        )
        self.assertEqual(st, 403, body)
        self.assertEqual(body["code"], "read_only_model")
        self.assertEqual(_dir_sha256_snapshot(_PACKAGED_MODELS_DIR), packaged_before)

        # PermissionError during commit -> 403 without leaking filesystem paths
        model_id, _, rev0 = self._create_human_draft("Perm Denied Draft")
        r1 = self._add_unbound_param(model_id, rev0, "permTestParam")
        with patch.object(
            self.router.drafts._draft_storage,
            "commit_draft_snapshot",
            side_effect=PermissionError("/secret/internal/path/revisions denied"),
        ):
            st_perm, b_perm = self.router.handle_delete(
                f"/api/models/{model_id}/parameters/permTestParam",
                {"expectedModelRevision": r1["modelRevision"]},
            )
        self.assertEqual(st_perm, 403, b_perm)
        self.assertEqual(b_perm["code"], "permission_denied")
        self.assertNotIn("/secret/internal/path", json.dumps(b_perm))
        self.assertIn("permTestParam", self.router.models.get_model(model_id).parameters)

    # 15. Transaction rollback on storage failure
    def test_15_transaction_rollback_on_storage_failure(self) -> None:
        model_id, draft_id, rev0 = self._create_human_draft("Rollback Draft")
        r1 = self._add_unbound_param(model_id, rev0, "rollbackParam")
        rev1 = r1["modelRevision"]
        draft_dir = self.draft_storage.resolve_draft_dir(draft_id)
        before_snapshot = _dir_sha256_snapshot(draft_dir)

        with patch.object(
            self.router.drafts._draft_storage,
            "commit_draft_snapshot",
            side_effect=OSError("disk full during snapshot commit"),
        ):
            st, body = self.router.handle_delete(
                f"/api/models/{model_id}/parameters/rollbackParam",
                {"expectedModelRevision": rev1},
            )
        self.assertEqual(st, 500, body)
        self.assertEqual(body["code"], "storage_error")
        self.assertNotIn(str(self.data_dir), json.dumps(body))

        # Everything on disk and in model revision remains completely intact
        self.assertEqual(_dir_sha256_snapshot(draft_dir), before_snapshot)
        reloaded = self.router.models.get_model(model_id)
        self.assertEqual(reloaded.model_revision, rev1)
        self.assertIn("rollbackParam", reloaded.parameters)

    # 16. YAML preservation (categories, other params, exact order, unrelated top-level keys)
    def test_16_yaml_preservation_and_parameter_order(self) -> None:
        model_id, draft_id, rev0 = self._create_human_draft("YAML Preservation Draft")
        r1 = self._add_unbound_param(model_id, rev0, "alphaUnbound")
        r2 = self._add_unbound_param(model_id, r1["modelRevision"], "betaUnbound")
        r3 = self._add_unbound_param(model_id, r2["modelRevision"], "gammaUnbound")

        # Inject an unrelated top-level YAML key in parameters.yaml
        params_doc = load_yaml_file(
            self.draft_storage.resolve_draft_content_dir(
                self.draft_storage.resolve_draft_dir(draft_id)
            )
            / "parameters.yaml"
        )
        params_doc["customMetadataNote"] = {"author": "studio-team", "keep": True}
        tx = self.router.drafts.update_draft_files(
            draft_id, r3["modelRevision"], {"parameters.yaml": dump_yaml(params_doc)}
        )

        before_keys = list(params_doc["parameters"].keys())
        before_categories = list(params_doc["categories"])

        # Delete the middle parameter (betaUnbound)
        st, body = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/betaUnbound",
            {"expectedModelRevision": tx["modelRevision"]},
        )
        self.assertEqual(st, 200, body)

        after_doc = load_yaml_file(
            self.draft_storage.resolve_draft_content_dir(
                self.draft_storage.resolve_draft_dir(draft_id)
            )
            / "parameters.yaml"
        )
        expected_keys = [k for k in before_keys if k != "betaUnbound"]
        self.assertEqual(list(after_doc["parameters"].keys()), expected_keys)
        self.assertEqual(after_doc["categories"], before_categories)
        self.assertEqual(
            after_doc.get("customMetadataNote"),
            {"author": "studio-team", "keep": True},
        )

    # 17. Surgical cache invalidation (only deleted draft evicted; unrelated models stay cached)
    def test_17_surgical_cache_invalidation(self) -> None:
        draft_a, _, rev_a0 = self._create_human_draft("Cache Draft A")
        draft_b, _, _ = self._create_human_draft("Cache Draft B")
        r_a = self._add_unbound_param(draft_a, rev_a0, "cacheTestParam")

        # Warm loader and composition caches for human, draft_a, and draft_b
        for mid in ("human", draft_a, draft_b):
            m = self.router.models.get_model(mid)
            self.router.generation.generate(m, {"resolution": "low", "includeBody": False})

        # Confirm draft_b and human hit composition cache before deletion
        res_b_before = self.router.generation.generate(
            self.router.models.get_model(draft_b), {"resolution": "low", "includeBody": False}
        )
        self.assertIn("head", res_b_before["cacheHits"])

        # Delete cacheTestParam from draft_a
        st, body = self.router.handle_delete(
            f"/api/models/{draft_a}/parameters/cacheTestParam",
            {"expectedModelRevision": r_a["modelRevision"]},
        )
        self.assertEqual(st, 200, body)

        # Unrelated models ('human' and draft_b) MUST still hit cache!
        res_human_after = self.router.generation.generate(
            self.router.models.get_model("human"), {"resolution": "low", "includeBody": False}
        )
        res_b_after = self.router.generation.generate(
            self.router.models.get_model(draft_b), {"resolution": "low", "includeBody": False}
        )
        self.assertIn("head", res_human_after["cacheHits"])
        self.assertIn("head", res_b_after["cacheHits"])

        # Deleted draft's cache WAS invalidated (cacheMiss on head)
        res_a_after = self.router.generation.generate(
            self.router.models.get_model(draft_a), {"resolution": "low", "includeBody": False}
        )
        self.assertIn("head", res_a_after["cacheMisses"])

    # 18. Full-body geometry invariance before add, after add, and after delete
    def test_18_full_body_geometry_invariance(self) -> None:
        model_id, _, rev0 = self._create_human_draft("Geometry Invariance Draft")
        gen_req = {"resolution": "low", "includeBody": True, "values": {}}

        before_gen = self.router.generation.generate(
            self.router.models.get_model(model_id), gen_req
        )
        before_hash = _hash_generate_payload(before_gen)

        r1 = self._add_unbound_param(model_id, rev0, "geomCheckUnbound")
        after_add_gen = self.router.generation.generate(
            self.router.models.get_model(model_id), gen_req
        )
        self.assertEqual(_hash_generate_payload(after_add_gen), before_hash)

        st, _ = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/geomCheckUnbound",
            {"expectedModelRevision": r1["modelRevision"]},
        )
        self.assertEqual(st, 200)

        after_del_gen = self.router.generation.generate(
            self.router.models.get_model(model_id), gen_req
        )
        self.assertEqual(_hash_generate_payload(after_del_gen), before_hash)


if __name__ == "__main__":
    unittest.main()
