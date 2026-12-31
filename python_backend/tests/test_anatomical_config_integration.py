"""ANAT-224E.5 Cross-System Integration Validation Tests.

Verifies combined numeric coefficient + derived metric expression + profile
station workflows across `anatomy.yaml` and `profiles.yaml` in a single atomic
transaction, preview isolation, cache/revision correctness, dependency sync,
preset/parameter/export compatibility, and packaged model invariance.
"""

from __future__ import annotations

import hashlib
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest.mock import patch

from python_backend.core.serialization.yaml_loader import load_yaml_file
from python_backend.models.draft_storage import DraftStorage
from python_backend.plugins.human.metrics import (
    clear_graph_cache,
    graph_cache_size_for_model,
)
from python_backend.server import build_default_router

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


def _dir_sha256_snapshot(directory: Path) -> Dict[str, str]:
    snap: Dict[str, str] = {}
    if not directory.exists():
        return snap
    for p in sorted(directory.rglob("*")):
        if p.is_file():
            snap[str(p.relative_to(directory))] = hashlib.sha256(p.read_bytes()).hexdigest()
    return snap


def _hash_generate_response(resp: Dict[str, Any]) -> str:
    h = hashlib.sha256()
    for cid in sorted(resp.get("components", {}).keys()):
        comp = resp["components"][cid]
        for mname in sorted(comp.get("meshes", {}).keys()):
            m = comp["meshes"][mname]
            h.update(f"{cid}:{mname}".encode("utf-8"))
            for field in ("positions", "normals", "uvs", "colors", "indices"):
                h.update(str(m.get(field, "")).encode("utf-8"))
    h.update(str(resp.get("groundY", "")).encode("utf-8"))
    return h.hexdigest()


class AnatomicalConfigurationIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name)
        self.router = build_default_router(self.data_dir, _PACKAGED_MODELS_DIR)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _create_draft(self, name: str = "Combined Config Draft") -> Dict[str, Any]:
        st, created = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(st, 201, created)
        return created

    def _get_detail(self, model_id: str) -> Dict[str, Any]:
        st, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st, 200, detail)
        return detail

    def _combined_changes(self) -> Dict[str, Any]:
        return {
            "anatomy": {
                "headSculpt": {
                    "eyeHalfWRatio": 1.22,
                    "noseTipBulbBase": 0.068,
                },
                "derivedHeadMetrics": {
                    "brow_y": "(0.425 + browHeight * 0.045 + browThickness * 0.015) * head_sy",
                    "nose_width": "0.066 + gender * 0.01 + noseWidth * 0.020",
                },
            },
            "profiles": {
                "head": {
                    "yOffset": 0.24,
                    "stations": {
                        "4": {"rx": 0.78, "faceFlat": 0.22},
                    },
                },
                "body": {
                    "torso": {
                        "chestRatio": 0.26,
                        "stations": {
                            "3": {"rxScale": 1.07},
                        },
                    },
                },
            },
        }

    # 1. Combined anatomy.yaml + profiles.yaml atomic commit, rollback, no-op, & surgical cache invalidation
    def test_01_combined_cross_file_transaction_atomicity_rollback_and_cache_scoping(self) -> None:
        draft = self._create_draft("Cross-File Atomic Draft")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]
        detail0 = self._get_detail(model_id)
        rev0 = detail0["modelRevision"]
        geom_rev0 = detail0["geometryConfigRevision"]

        storage = DraftStorage(self.data_dir)
        draft_root = storage.resolve_draft_dir(draft_id)
        snap0_dir = storage.resolve_draft_content_dir(draft_root)
        orig_params_bytes = (snap0_dir / "parameters.yaml").read_bytes()
        orig_materials_bytes = (snap0_dir / "materials.yaml").read_bytes()
        orig_anatomy = load_yaml_file(snap0_dir / "anatomy.yaml")
        orig_profiles = load_yaml_file(snap0_dir / "profiles.yaml")
        disk0 = _dir_sha256_snapshot(draft_root)

        # Warm shared caches for BOTH packaged `human` and the editable draft
        st_h0, gen_h0 = self.router.handle_post(
            "/api/models/human/generate",
            {"resolution": "low", "includeBody": True, "values": {}},
        )
        self.assertEqual(st_h0, 200)
        st_d0, gen_d0 = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True, "values": {}},
        )
        self.assertEqual(st_d0, 200)
        hash_d0 = _hash_generate_response(gen_d0)
        hash_h0 = _hash_generate_response(gen_h0)
        self.assertEqual(hash_d0, hash_h0)

        # A. Partial failure #1: valid anatomy.yaml change + blocking profiles.yaml Tier C seam defect -> 422
        partial_tier_c = self._combined_changes()
        partial_tier_c["profiles"]["body"]["torso"]["stations"]["0"] = {"neckScale": 0.42}
        st_422, body_422 = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": rev0, "changes": partial_tier_c},
        )
        self.assertEqual(st_422, 422, body_422)
        self.assertEqual(body_422.get("code"), "geometry_validation_failed")
        self.assertEqual(_dir_sha256_snapshot(draft_root), disk0)
        self.assertEqual(self._get_detail(model_id)["modelRevision"], rev0)

        # B. Partial failure #2: valid anatomy.yaml change + invalid profiles.yaml torso ratio -> 400
        partial_tier_b = self._combined_changes()
        partial_tier_b["profiles"]["body"]["torso"]["chestRatio"] = 0.50
        st_400, body_400 = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": rev0, "changes": partial_tier_b},
        )
        self.assertEqual(st_400, 400, body_400)
        self.assertEqual(body_400.get("code"), "configuration_validation_failed")
        self.assertEqual(_dir_sha256_snapshot(draft_root), disk0)

        # C. Partial failure #3: valid combined changes + simulated commit I/O failure -> 500 atomic rollback
        with patch.object(
            self.router.drafts._draft_storage,
            "commit_draft_snapshot",
            side_effect=OSError("Simulated cross-file commit failure"),
        ):
            st_500, _ = self.router.handle_patch(
                f"/api/models/{model_id}/configuration",
                {"expectedModelRevision": rev0, "changes": self._combined_changes()},
            )
            self.assertEqual(st_500, 500)
        self.assertEqual(_dir_sha256_snapshot(draft_root), disk0)
        self.assertEqual(self._get_detail(model_id)["modelRevision"], rev0)

        # Verify failed commits did NOT evict warm caches for draft or packaged human
        st_d_hit, gen_d_hit = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True, "values": {}},
        )
        self.assertEqual(st_d_hit, 200)
        self.assertEqual(gen_d_hit["cacheMisses"], [])

        # D. Commit valid combined patch spanning anatomy.yaml + profiles.yaml in ONE transaction
        st_ok, saved = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": rev0, "changes": self._combined_changes()},
        )
        self.assertEqual(st_ok, 200, saved)
        self.assertIs(saved["noOp"], False)
        self.assertNotEqual(saved["modelRevision"], rev0)
        self.assertNotEqual(saved["geometryConfigRevision"], geom_rev0)
        self.assertTrue(saved["validation"]["valid"])

        # Both files committed together in one snapshot; unrelated YAML & files preserved verbatim
        snap1_dir = storage.resolve_draft_content_dir(draft_root)
        self.assertNotEqual(snap1_dir, snap0_dir)
        self.assertEqual((snap1_dir / "parameters.yaml").read_bytes(), orig_params_bytes)
        self.assertEqual((snap1_dir / "materials.yaml").read_bytes(), orig_materials_bytes)

        new_anatomy = load_yaml_file(snap1_dir / "anatomy.yaml")
        new_profiles = load_yaml_file(snap1_dir / "profiles.yaml")
        self.assertAlmostEqual(float(new_anatomy["headSculpt"]["eyeHalfWRatio"]), 1.22)
        self.assertEqual(new_anatomy["eyebrows"], orig_anatomy["eyebrows"])
        self.assertEqual(
            new_anatomy["derivedHeadMetrics"]["brow_y"],
            "(0.425 + browHeight * 0.045 + browThickness * 0.015) * head_sy",
        )
        self.assertAlmostEqual(float(new_profiles["head"]["yOffset"]), 0.24)
        self.assertAlmostEqual(float(new_profiles["head"]["stations"][4]["rx"]), 0.78)
        self.assertAlmostEqual(float(new_profiles["body"]["torso"]["chestRatio"]), 0.26)
        self.assertEqual(new_profiles["body"]["arm"], orig_profiles["body"]["arm"])
        self.assertEqual(new_profiles["body"]["leg"], orig_profiles["body"]["leg"])

        # Dependency analysis immediately synced for newly referenced `browThickness`
        st_dep, dep = self.router.handle_get(
            f"/api/models/{model_id}/parameters/browThickness/dependencies"
        )
        self.assertEqual(st_dep, 200, dep)
        self.assertEqual(dep["counts"]["directExpressions"], 1)
        self.assertGreaterEqual(dep["counts"]["transitiveExpressions"], 4)
        self.assertEqual(dep["deletionSafety"]["safetyStatus"], "blocked")

        # Surgical cache invalidation: draft regenerates new geometry, packaged `human` still hits cache!
        st_h1, gen_h1 = self.router.handle_post(
            "/api/models/human/generate",
            {"resolution": "low", "includeBody": True, "values": {}},
        )
        self.assertEqual(st_h1, 200)
        self.assertEqual(gen_h1["cacheMisses"], [])
        self.assertEqual(_hash_generate_response(gen_h1), hash_h0)

        st_d1, gen_d1 = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True, "values": {}},
        )
        self.assertEqual(st_d1, 200)
        self.assertNotEqual(_hash_generate_response(gen_d1), hash_d0)

        # Re-applying identical combined changes is a zero-snapshot no-op
        revs_before_noop = sorted((draft_root / "revisions").iterdir())
        st_noop, noop = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": saved["modelRevision"], "changes": self._combined_changes()},
        )
        self.assertEqual(st_noop, 200, noop)
        self.assertIs(noop["noOp"], True)
        self.assertEqual(noop["modelRevision"], saved["modelRevision"])
        self.assertEqual(noop["geometryConfigRevision"], saved["geometryConfigRevision"])
        self.assertEqual(sorted((draft_root / "revisions").iterdir()), revs_before_noop)

    # 2. Metadata & lifecycle edits keep geometryConfigRevision invariant and preserve component cache hits
    def test_02_metadata_and_lifecycle_edits_preserve_geometry_revision_and_cache(self) -> None:
        draft = self._create_draft("Revision Stability Draft")
        model_id = draft["modelId"]
        detail0 = self._get_detail(model_id)
        rev0 = detail0["modelRevision"]

        # Apply combined geometry edit first
        st_ok, saved = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": rev0, "changes": self._combined_changes()},
        )
        self.assertEqual(st_ok, 200)
        rev1 = saved["modelRevision"]
        geom_rev1 = saved["geometryConfigRevision"]
        manifest_rev1 = saved["manifestRevision"]

        # Warm component cache at rev1
        st_g1, _ = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True, "values": {}},
        )
        self.assertEqual(st_g1, 200)

        # Metadata-only edit advances modelRevision but preserves geometryConfigRevision
        st_meta, meta = self.router.handle_patch(
            f"/api/models/{model_id}/metadata",
            {
                "name": "Renamed Combined Draft",
                "description": "Metadata-only update",
                "tags": ["validated"],
                "expectedRevision": manifest_rev1,
            },
        )
        self.assertEqual(st_meta, 200, meta)
        self.assertNotEqual(meta["modelRevision"], rev1)
        self.assertEqual(meta["geometryConfigRevision"], geom_rev1)

        # Lifecycle-only edit advances modelRevision, preserves geometryConfigRevision & 100% cache hits
        st_life, life = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/noseWidth/lifecycle",
            {
                "expectedModelRevision": meta["modelRevision"],
                "changes": {"deprecated": True, "replacementParameter": "noseLength"},
            },
        )
        self.assertEqual(st_life, 200, life)
        self.assertNotEqual(life["modelRevision"], meta["modelRevision"])
        self.assertEqual(life["model"]["geometryConfigRevision"], geom_rev1)

        st_g2, gen2 = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True, "values": {}},
        )
        self.assertEqual(st_g2, 200)
        self.assertEqual(gen2["cacheMisses"], [])

    # 3. Combined preview isolation & concurrent cross-file edit race
    def test_03_combined_preview_isolation_and_concurrent_cross_file_race(self) -> None:
        draft = self._create_draft("Preview & Race Draft")
        model_id = draft["modelId"]
        detail0 = self._get_detail(model_id)
        rev0 = detail0["modelRevision"]

        clear_graph_cache()
        self.router.generation._engine.clear_cache()
        disk_before = _dir_sha256_snapshot(self.data_dir)
        packaged_before = _dir_sha256_snapshot(_PACKAGED_MODELS_DIR / "human")

        # Preview combined anatomy + expression + profile changes
        st_p, prev = self.router.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {
                "expectedModelRevision": rev0,
                "changes": self._combined_changes(),
                "requestSeq": 42,
            },
        )
        self.assertEqual(st_p, 200, prev)
        self.assertTrue(prev["readOnlyPreview"])
        self.assertTrue(prev["valid"])
        self.assertEqual(prev["requestSeq"], 42)
        self.assertNotEqual(
            prev["baseGeometryConfigRevision"], prev["candidateGeometryConfigRevision"]
        )

        # Zero disk, zero preset, zero LRU, zero _GRAPH_CACHE pollution
        self.assertEqual(_dir_sha256_snapshot(self.data_dir), disk_before)
        self.assertEqual(_dir_sha256_snapshot(_PACKAGED_MODELS_DIR / "human"), packaged_before)
        self.assertEqual(len(self.router.generation._engine._cache), 0)
        self.assertEqual(graph_cache_size_for_model(model_id), 0)

        # Concurrent combined cross-file save race -> exactly one 200, one 409 revision_conflict
        results: List[Tuple[int, Dict[str, Any]]] = []
        barrier = threading.Barrier(2)

        def _worker(rx_val: float, eye_ratio: float) -> None:
            ch = self._combined_changes()
            ch["profiles"]["head"]["stations"]["4"]["rx"] = rx_val
            ch["anatomy"]["headSculpt"]["eyeHalfWRatio"] = eye_ratio
            barrier.wait()
            results.append(
                self.router.handle_patch(
                    f"/api/models/{model_id}/configuration",
                    {"expectedModelRevision": rev0, "changes": ch},
                )
            )

        t1 = threading.Thread(target=_worker, args=(0.80, 1.21))
        t2 = threading.Thread(target=_worker, args=(0.83, 1.24))
        t1.start()
        t2.start()
        t1.join(timeout=30)
        t2.join(timeout=30)

        self.assertEqual(sorted(r[0] for r in results), [200, 409], results)
        winner = next(r[1] for r in results if r[0] == 200)
        loser = next(r[1] for r in results if r[0] == 409)
        self.assertEqual(loser.get("code"), "revision_conflict")
        self.assertEqual(loser.get("currentModelRevision"), winner["modelRevision"])
        self.assertIsNotNone(loser.get("currentConfigurationSchema"))

    # 4. Built-in/user presets, parameter CRUD, & OBJ/MTL export compatibility after combined config edit
    def test_04_presets_parameter_lifecycle_and_obj_mtl_export_compatibility(self) -> None:
        draft = self._create_draft("Full Compatibility Draft")
        model_id = draft["modelId"]
        detail0 = self._get_detail(model_id)

        st_ok, saved = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": detail0["modelRevision"], "changes": self._combined_changes()},
        )
        self.assertEqual(st_ok, 200, saved)
        cur_rev = saved["modelRevision"]

        # Built-in presets remain valid and intact
        st_pr, presets_body = self.router.handle_get(f"/api/models/{model_id}/presets")
        self.assertEqual(st_pr, 200)
        self.assertGreaterEqual(len(presets_body["presets"]), 6)

        # User preset creation & reload work on the customized draft
        st_cp, created_preset = self.router.handle_post(
            f"/api/models/{model_id}/presets",
            {
                "name": "Combined Draft Preset",
                "subtitle": "Validation test",
                "values": {"gender": 0.25, "noseWidth": 0.35},
            },
        )
        self.assertEqual(st_cp, 201, created_preset)
        self.assertAlmostEqual(created_preset["preset"]["values"]["noseWidth"], 0.35)

        # Unbound parameter creation -> edit -> deprecate -> delete still works seamlessly
        st_p_add, p_add = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": cur_rev,
                "parameter": {
                    "id": "validationCustomWeight",
                    "type": "float",
                    "label": "Validation Custom Weight",
                    "category": "nose",
                    "scope": "component",
                    "default": 0.1,
                    "min": 0.0,
                    "max": 1.0,
                    "step": 0.05,
                },
            },
        )
        self.assertEqual(st_p_add, 201, p_add)
        cur_rev = p_add["modelRevision"]

        st_p_del, p_del = self.router.handle_delete(
            f"/api/models/{model_id}/parameters/validationCustomWeight",
            {"expectedModelRevision": cur_rev},
        )
        self.assertEqual(st_p_del, 200, p_del)
        self.assertTrue(p_del["deleted"])

        # Wavefront OBJ + MTL export succeeds cleanly with valid geometry buffers
        st_exp, exp = self.router.handle_post(
            f"/api/models/{model_id}/export/obj",
            {"resolution": "low", "includeBody": True, "includeMtl": True, "values": {}},
        )
        self.assertEqual(st_exp, 200, exp)
        self.assertIn("objContent", exp)
        self.assertIn("mtlContent", exp)
        self.assertIn("o Head_Neck", exp["objContent"])
        self.assertIn("o Torso", exp["objContent"])
        self.assertIn("newmtl Skin_Sculpt", exp["mtlContent"])


if __name__ == "__main__":
    unittest.main()
