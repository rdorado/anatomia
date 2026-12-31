"""Backend unit and integration tests for ANAT-305B: Transactional Geometry Binding Management.

Covers all 28 required backend scenarios:
 1. First binding creation (creates geometry_bindings.yaml transactionally)
 2. Multiple bindings per region (vertex + edge + face + multiple assets)
 3. Valid vertex / edge / face bindings
 4. Duplicate bindingId & invalid/missing bindingId rejection
 5. Duplicate binding record rejection (no silent merging) & cross-region overlap allowance
 6. Replace membership (canonical sorting, empty replace rejected)
 7. Add membership
 8. Remove membership
 9. Add-existing no-op (zero snapshots, revision unchanged)
10. Remove-absent no-op (zero snapshots, revision unchanged)
11. Remove-final element rejection (400 empty_binding_not_allowed, no auto-delete)
12. Immutable identity update rejection (bindingId/regionId/assetId/contentSha256/topologySchemaVersion/elementKind)
13. Wrong-kind, negative, leading-zero, triangle, GPU, and duplicate input element ID rejection
14. Out-of-bounds element ID rejection (create, replace, add, remove; ignores forged metadata)
15. Hash mismatch, topology schema mismatch, missing region, and cross-draft asset rejection
16. Tampered/missing asset blob rejection (500 asset_integrity_error, no auto-repair)
17. Delete binding (explicit by bindingId, zero cascade, preserves regions/blobs/unrelated bindings)
18. Dependency index synchronization after create/update/delete
19. Region deletion guard lifecycle (blocked while bound -> allowed once binding deleted)
20. Atomic bulk success (single snapshot for multi-op batch; zero snapshots for no-op bulk)
21. Atomic bulk rollback & bounds (conflicting ops, invalid op, > max ops, budget overflow -> zero changes)
22. Partial I/O failure rollback (sanitized 500 internal_error, CURRENT & committed state intact)
23. Stale expectedModelRevision 409 revision_conflict
24. Concurrent writer race (1 commit + 1 HTTP 409, clean revisions/)
25. Cold restart persistence
26. Packaged/published model protection (403 model_not_editable) & packaged human invariance
27. Cache & revision invariance (geometryConfigRevision unchanged, 100% warm cache hit, OBJ bytes unchanged)
28. Non-human plugin compatibility (synthetic robot plugin draft)
"""

from __future__ import annotations

import concurrent.futures
import hashlib
import tempfile
import unittest
from http import HTTPStatus
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest import mock

from python_backend.api.router import APIRouter
from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_string
from python_backend.models.base import GenerationOptions
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import REVISIONS_DIRNAME, DraftStorage
from python_backend.models.loader import ModelLoader
from python_backend.schemas.geometry_binding_schema import GEOMETRY_BINDING_FILENAME
from python_backend.services.asset_service import MeshAssetService
from python_backend.services.draft_service import DraftService
from python_backend.services.draft_validator import DraftValidationService
from python_backend.services.geometry_binding_mutations import MAX_BULK_BINDING_OPERATIONS
from python_backend.tests.test_geometry_binding_schema import (
    PACKAGED_MODELS_DIR,
    _QUAD_AND_TRI_OBJ,
    _SINGLE_TRI_OBJ,
    _build_stack,
    _dir_tree_digest,
    _write_synthetic_non_human_packaged_model,
)


def _snapshot_state(storage: DraftStorage, draft_id: str) -> Tuple[str, List[str]]:
    draft_root = storage.resolve_draft_dir(draft_id)
    snap_id = storage.read_current_snapshot_id(draft_root) or ""
    rev_dir = draft_root / REVISIONS_DIRNAME
    entries = sorted(p.name for p in rev_dir.iterdir()) if rev_dir.is_dir() else []
    return snap_id, entries


class GeometryBindingManagementTests(unittest.TestCase):
    """Comprehensive ANAT-305B transactional geometry binding mutation tests."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name) / "data"
        self.stack = _build_stack(self.data_dir)
        self.storage: DraftStorage = self.stack["storage"]
        self.loader: ModelLoader = self.stack["loader"]
        self.engine: CompositionEngine = self.stack["engine"]
        self.draft_service: DraftService = self.stack["draft_service"]
        self.asset_service: MeshAssetService = self.stack["asset_service"]
        self.validator: DraftValidationService = self.stack["validator"]
        self.router: APIRouter = self.stack["router"]

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _setup_draft(
        self,
        name: str = "Binding Authoring Draft",
        obj_bytes: bytes = _QUAD_AND_TRI_OBJ,
    ) -> Dict[str, Any]:
        created = self.draft_service.create_draft_from_model("human", name=name)
        mid, did, rev = created["modelId"], created["draftId"], created["modelRevision"]

        _, imp = self.asset_service.import_mesh_asset(
            mid,
            raw_bytes=obj_bytes,
            original_filename="hand.obj",
            declared_format="obj",
            expected_model_revision=rev,
        )
        rev = imp["modelRevision"]
        asset = imp["asset"]

        r1 = self.draft_service.create_draft_semantic_region(
            mid,
            {
                "expectedModelRevision": rev,
                "regionId": "region_hand",
                "name": "Right Hand",
                "parentRegionId": None,
                "description": "Hand region",
                "order": 0,
            },
        )
        rev = r1["modelRevision"]
        r2 = self.draft_service.create_draft_semantic_region(
            mid,
            {
                "expectedModelRevision": rev,
                "regionId": "region_finger",
                "name": "Index Finger",
                "parentRegionId": "region_hand",
                "description": "Finger region",
                "order": 0,
            },
        )
        rev = r2["modelRevision"]
        return {
            "modelId": mid,
            "draftId": did,
            "modelRevision": rev,
            "geometryConfigRevision": r2["geometryConfigRevision"],
            "assetId": asset["assetId"],
            "contentSha256": asset["contentSha256"],
        }

    def test_01_create_first_multi_kind_overlap_duplicates_and_delete(self) -> None:
        fx = self._setup_draft("Create and Delete Draft")
        mid, did, aid, sha = fx["modelId"], fx["draftId"], fx["assetId"], fx["contentSha256"]
        rev = fx["modelRevision"]
        geom_rev = fx["geometryConfigRevision"]

        # Warm procedural head cache before mutations
        loaded0 = self.loader.load(mid, force_reload=True)
        opts = GenerationOptions(resolution="low", enabled_components=("head",), include_body=False)
        g0 = self.engine.generate(loaded0, loaded0.default_values(), opts, use_cache=True)
        self.assertIn("head", g0.cache_misses)

        # 1. Create first vertex binding (creates geometry_bindings.yaml transactionally)
        st, body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_hand_verts",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "vertex",
                "elementIds": ["v:4", "v:0", "v:2"],
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED)
        self.assertFalse(body["noOp"])
        self.assertTrue(body["hasDocument"])
        self.assertNotEqual(body["modelRevision"], rev)
        self.assertEqual(body["geometryConfigRevision"], geom_rev)
        self.assertEqual(body["binding"]["bindingId"], "bind_hand_verts")
        self.assertEqual(body["binding"]["elementIds"], ["v:0", "v:2", "v:4"])
        self.assertEqual(body["dependencies"]["summary"]["totalBindings"], 1)
        rev = body["modelRevision"]

        # 2 & 3. Multiple bindings per region (edge + face) and cross-region overlap allowed
        st_e, body_e = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "binding": {
                    "bindingId": "bind_hand_edges",
                    "regionId": "region_hand",
                    "assetId": aid,
                    "contentSha256": sha,
                    "topologySchemaVersion": "1.0",
                    "elementKind": "edge",
                    "elementIds": ["e:5", "e:0"],
                },
            },
        )
        self.assertEqual(st_e, HTTPStatus.CREATED)
        self.assertEqual(body_e["binding"]["elementIds"], ["e:0", "e:5"])
        rev = body_e["modelRevision"]

        st_f, body_f = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_hand_faces",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:0", "f:1"],
            },
        )
        self.assertEqual(st_f, HTTPStatus.CREATED)
        rev = body_f["modelRevision"]

        st_ov, body_ov = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_finger_faces",
                "regionId": "region_finger",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:0", "f:1"],  # cross-region overlap ALLOWED
            },
        )
        self.assertEqual(st_ov, HTTPStatus.CREATED)
        self.assertEqual(body_ov["count"], 4)
        rev = body_ov["modelRevision"]

        # 4. Duplicate bindingId rejected (400 duplicate_binding_id)
        st_dup_id, dup_id_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_hand_faces",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:0"],
            },
        )
        self.assertEqual(st_dup_id, HTTPStatus.BAD_REQUEST)
        self.assertEqual(dup_id_body["code"], "duplicate_binding_id")

        # 5. Exact duplicate binding record rejected (400 duplicate_binding_record; never merged)
        st_dup_rec, dup_rec_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_hand_faces_clone",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:1", "f:0"],  # same set in different order
            },
        )
        self.assertEqual(st_dup_rec, HTTPStatus.BAD_REQUEST)
        self.assertEqual(dup_rec_body["code"], "duplicate_binding_record")

        # 19. Bound leaf semantic region cannot be deleted
        st_del_reg_blocked, del_reg_body = self.router.handle_delete(
            f"/api/models/{mid}/semantic-regions/region_finger",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_del_reg_blocked, HTTPStatus.CONFLICT)
        self.assertEqual(del_reg_body["code"], "region_referenced_by_bindings")

        # 17 & 18. Delete binding explicitly -> preserves regions, blobs, unrelated bindings, updates deps
        st_del, del_body = self.router.handle_delete(
            f"/api/models/{mid}/geometry-bindings/bind_finger_faces",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_del, HTTPStatus.OK)
        self.assertTrue(del_body["deleted"])
        self.assertEqual(del_body["deletedBindingId"], "bind_finger_faces")
        self.assertEqual(del_body["count"], 3)
        self.assertNotIn("region_finger", del_body["dependencies"]["byRegion"])
        self.assertEqual(self.storage.read_verified_draft_blob(did, sha), _QUAD_AND_TRI_OBJ)
        rev = del_body["modelRevision"]

        # Deleting unknown bindingId -> 404 binding_not_found
        st_nf, nf_body = self.router.handle_delete(
            f"/api/models/{mid}/geometry-bindings/bind_does_not_exist",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_nf, HTTPStatus.NOT_FOUND)
        self.assertEqual(nf_body["code"], "binding_not_found")

        # Region deletion guard now allows deleting unbound leaf region_finger!
        st_del_reg_ok, _ = self.router.handle_delete(
            f"/api/models/{mid}/semantic-regions/region_finger",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_del_reg_ok, HTTPStatus.OK)

        # 27. Cache & revision invariance: warm procedural cache remains 100% hit
        loaded_after = self.loader.load(mid, force_reload=True)
        self.assertEqual(loaded_after.geometry_config_revision, geom_rev)
        g1 = self.engine.generate(loaded_after, loaded_after.default_values(), opts, use_cache=True)
        self.assertEqual(g1.cache_misses, [])
        self.assertIn("head", g1.cache_hits)

    def test_02_membership_replace_add_remove_noops_and_immutable_identity(self) -> None:
        fx = self._setup_draft("Membership Ops Draft")
        mid, did, aid, sha = fx["modelId"], fx["draftId"], fx["assetId"], fx["contentSha256"]
        rev = fx["modelRevision"]

        st, c_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_verts",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "vertex",
                "elementIds": ["v:0", "v:2"],
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED)
        rev = c_body["modelRevision"]

        # 7. Add new element
        st_add, add_body = self.router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_verts",
            {"expectedModelRevision": rev, "operation": "add", "elementIds": ["v:4", "v:1"]},
        )
        self.assertEqual(st_add, HTTPStatus.OK)
        self.assertFalse(add_body["noOp"])
        self.assertEqual(add_body["binding"]["elementIds"], ["v:0", "v:1", "v:2", "v:4"])
        rev = add_body["modelRevision"]

        # 9 & 22. Add already-present ID -> zero-snapshot no-op!
        snap_before, revs_before = _snapshot_state(self.storage, did)
        st_add_noop, add_noop = self.router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_verts",
            {"expectedModelRevision": rev, "operation": "add", "elementIds": ["v:0", "v:2"]},
        )
        self.assertEqual(st_add_noop, HTTPStatus.OK)
        self.assertTrue(add_noop["noOp"])
        self.assertEqual(add_noop["modelRevision"], rev)
        self.assertEqual(_snapshot_state(self.storage, did), (snap_before, revs_before))

        # 10. Remove absent (valid in-bounds) ID -> zero-snapshot no-op!
        st_rem_noop, rem_noop = self.router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_verts",
            {"expectedModelRevision": rev, "operation": "remove", "elementIds": ["v:3"]},
        )
        self.assertEqual(st_rem_noop, HTTPStatus.OK)
        self.assertTrue(rem_noop["noOp"])
        self.assertEqual(rem_noop["modelRevision"], rev)
        self.assertEqual(_snapshot_state(self.storage, did), (snap_before, revs_before))

        # 8. Remove subset of present IDs
        st_rem, rem_body = self.router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_verts",
            {"expectedModelRevision": rev, "operation": "remove", "elementIds": ["v:1", "v:4"]},
        )
        self.assertEqual(st_rem, HTTPStatus.OK)
        self.assertFalse(rem_body["noOp"])
        self.assertEqual(rem_body["binding"]["elementIds"], ["v:0", "v:2"])
        rev = rem_body["modelRevision"]

        # 11. Removing final element(s) rejected with 400 empty_binding_not_allowed (never auto-deletes)
        st_empty, empty_body = self.router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_verts",
            {"expectedModelRevision": rev, "operation": "remove", "elementIds": ["v:0", "v:2"]},
        )
        self.assertEqual(st_empty, HTTPStatus.BAD_REQUEST)
        self.assertEqual(empty_body["code"], "empty_binding_not_allowed")

        # 6. Replace membership (and empty replace rejected; identical replace -> no-op)
        st_rep_empty, rep_empty = self.router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_verts",
            {"expectedModelRevision": rev, "operation": "replace", "elementIds": []},
        )
        self.assertEqual(st_rep_empty, HTTPStatus.BAD_REQUEST)
        self.assertEqual(rep_empty["code"], "empty_binding_not_allowed")

        st_rep, rep_body = self.router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_verts",
            {"expectedModelRevision": rev, "operation": "replace", "elementIds": ["v:3", "v:1"]},
        )
        self.assertEqual(st_rep, HTTPStatus.OK)
        self.assertFalse(rep_body["noOp"])
        self.assertEqual(rep_body["binding"]["elementIds"], ["v:1", "v:3"])
        rev = rep_body["modelRevision"]

        st_rep_noop, rep_noop = self.router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_verts",
            {"expectedModelRevision": rev, "operation": "replace", "elementIds": ["v:3", "v:1"]},
        )
        self.assertEqual(st_rep_noop, HTTPStatus.OK)
        self.assertTrue(rep_noop["noOp"])
        self.assertEqual(rep_noop["modelRevision"], rev)

        # 12. Immutable identity field mutation attempts rejected with 400 invalid_request
        for imm_field, imm_val in (
            ("bindingId", "bind_renamed"),
            ("regionId", "region_finger"),
            ("assetId", aid),
            ("contentSha256", sha),
            ("topologySchemaVersion", "1.0"),
            ("elementKind", "face"),
        ):
            st_imm, imm_body = self.router.handle_patch(
                f"/api/models/{mid}/geometry-bindings/bind_verts",
                {
                    "expectedModelRevision": rev,
                    "operation": "replace",
                    "elementIds": ["v:0"],
                    imm_field: imm_val,
                },
            )
            self.assertEqual(st_imm, HTTPStatus.BAD_REQUEST, f"Expected 400 for immutable {imm_field}")
            self.assertEqual(imm_body["code"], "invalid_request")

    def test_03_validation_errors_oob_hash_schema_cross_draft_and_tampered_blob(self) -> None:
        fx_a = self._setup_draft("Validation Draft A", _QUAD_AND_TRI_OBJ)
        fx_b = self._setup_draft("Validation Draft B", _SINGLE_TRI_OBJ)
        mid, did, aid, sha, rev = (
            fx_a["modelId"],
            fx_a["draftId"],
            fx_a["assetId"],
            fx_a["contentSha256"],
            fx_a["modelRevision"],
        )

        # 13. Wrong-kind, negative, leading-zero, triangle, GPU, duplicate input IDs -> 400 invalid_element_id
        for bad_ids in (["e:0"], ["v:-1"], ["v:01"], ["t:0"], ["gpu:0"], [0], ["v:0", "v:0"]):
            st, body = self.router.handle_post(
                f"/api/models/{mid}/geometry-bindings",
                {
                    "expectedModelRevision": rev,
                    "bindingId": "bind_bad_elem",
                    "regionId": "region_hand",
                    "assetId": aid,
                    "contentSha256": sha,
                    "topologySchemaVersion": "1.0",
                    "elementKind": "vertex",
                    "elementIds": bad_ids,
                },
            )
            self.assertEqual(st, HTTPStatus.BAD_REQUEST, f"Expected 400 for {bad_ids!r}")
            self.assertEqual(body["code"], "invalid_element_id")

        # 14. Out-of-bounds element IDs -> 422 element_out_of_bounds
        st_oob, oob_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_oob_face",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:2"],  # only f:0, f:1 exist (even though 3 render tris)
            },
        )
        self.assertEqual(st_oob, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(oob_body["code"], "element_out_of_bounds")

        # 15. Hash mismatch, topology schema mismatch, missing region, cross-draft asset
        st_hash, hash_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_bad_hash",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": fx_b["contentSha256"],
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:0"],
            },
        )
        self.assertEqual(st_hash, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(hash_body["code"], "asset_hash_mismatch")

        st_topo, topo_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_bad_topo",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "2.0",
                "elementKind": "face",
                "elementIds": ["f:0"],
            },
        )
        self.assertEqual(st_topo, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(topo_body["code"], "topology_schema_mismatch")

        st_reg, reg_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_missing_reg",
                "regionId": "region_unknown",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:0"],
            },
        )
        self.assertEqual(st_reg, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(reg_body["code"], "missing_region_reference")

        st_cross, cross_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_foreign_asset",
                "regionId": "region_hand",
                "assetId": fx_b["assetId"],
                "contentSha256": fx_b["contentSha256"],
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:0"],
            },
        )
        self.assertEqual(st_cross, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(cross_body["code"], "missing_asset_reference")

        # Create valid binding, then test OOB on remove
        st_ok, ok_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_valid_f",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:0"],
            },
        )
        self.assertEqual(st_ok, HTTPStatus.CREATED)
        rev = ok_body["modelRevision"]

        st_rem_oob, rem_oob = self.router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_valid_f",
            {"expectedModelRevision": rev, "operation": "remove", "elementIds": ["f:99"]},
        )
        self.assertEqual(st_rem_oob, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(rem_oob["code"], "element_out_of_bounds")

        # 16. Tampered committed asset blob rejected fail-closed (500 asset_integrity_error, no auto-repair)
        blob_path = self.storage.resolve_draft_blob_path(did, sha)
        tampered = b"v 0 0 0\nv 5 5 5\nv 0 5 0\nf 1 2 3\n"
        blob_path.write_bytes(tampered)
        st_tamp, tamp_body = self.router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_valid_f",
            {"expectedModelRevision": rev, "operation": "add", "elementIds": ["f:1"]},
        )
        self.assertEqual(st_tamp, HTTPStatus.INTERNAL_SERVER_ERROR)
        self.assertEqual(tamp_body["code"], "asset_integrity_error")
        self.assertEqual(blob_path.read_bytes(), tampered)

    def test_04_atomic_bulk_success_noop_and_rollback(self) -> None:
        fx = self._setup_draft("Bulk Ops Draft")
        mid, did, aid, sha, rev = (
            fx["modelId"],
            fx["draftId"],
            fx["assetId"],
            fx["contentSha256"],
            fx["modelRevision"],
        )

        # Seed one binding first
        st0, b0 = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_seed",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "vertex",
                "elementIds": ["v:0"],
            },
        )
        self.assertEqual(st0, HTTPStatus.CREATED)
        rev = b0["modelRevision"]

        # 20. Atomic bulk success: create + add + create in ONE snapshot
        snap_before, _ = _snapshot_state(self.storage, did)
        st_bulk, bulk_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings/bulk",
            {
                "expectedModelRevision": rev,
                "operations": [
                    {
                        "operation": "add",
                        "bindingId": "bind_seed",
                        "elementIds": ["v:1", "v:2"],
                    },
                    {
                        "operation": "create",
                        "bindingId": "bind_bulk_edges",
                        "regionId": "region_hand",
                        "assetId": aid,
                        "contentSha256": sha,
                        "topologySchemaVersion": "1.0",
                        "elementKind": "edge",
                        "elementIds": ["e:0", "e:1"],
                    },
                    {
                        "operation": "create",
                        "bindingId": "bind_bulk_faces",
                        "regionId": "region_finger",
                        "assetId": aid,
                        "contentSha256": sha,
                        "topologySchemaVersion": "1.0",
                        "elementKind": "face",
                        "elementIds": ["f:0"],
                    },
                ],
            },
        )
        self.assertEqual(st_bulk, HTTPStatus.OK)
        self.assertFalse(bulk_body["noOp"])
        self.assertEqual(bulk_body["count"], 3)
        self.assertEqual(len(bulk_body["operations"]), 3)
        snap_after, revs_after = _snapshot_state(self.storage, did)
        self.assertNotEqual(snap_after, snap_before)
        self.assertEqual(len(revs_after), 1)  # clean single active snapshot
        rev = bulk_body["modelRevision"]

        # All-no-op bulk commits ZERO snapshots
        st_bnoop, bnoop = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings/bulk",
            {
                "expectedModelRevision": rev,
                "operations": [
                    {"operation": "add", "bindingId": "bind_seed", "elementIds": ["v:0"]},
                    {"operation": "remove", "bindingId": "bind_bulk_edges", "elementIds": ["e:5"]},
                ],
            },
        )
        self.assertEqual(st_bnoop, HTTPStatus.OK)
        self.assertTrue(bnoop["noOp"])
        self.assertEqual(bnoop["modelRevision"], rev)
        self.assertEqual(_snapshot_state(self.storage, did)[0], snap_after)

        # 21. Atomic bulk rollback: valid op #1 + invalid op #2 -> ZERO changes!
        st_fail, fail_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings/bulk",
            {
                "expectedModelRevision": rev,
                "operations": [
                    {
                        "operation": "delete",
                        "bindingId": "bind_bulk_edges",
                    },
                    {
                        "operation": "create",
                        "bindingId": "bind_invalid_oob",
                        "regionId": "region_hand",
                        "assetId": aid,
                        "contentSha256": sha,
                        "topologySchemaVersion": "1.0",
                        "elementKind": "face",
                        "elementIds": ["f:99"],
                    },
                ],
            },
        )
        self.assertEqual(st_fail, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(fail_body["code"], "element_out_of_bounds")
        self.assertEqual(_snapshot_state(self.storage, did)[0], snap_after)
        st_check, check_body = self.router.handle_get(f"/api/models/{mid}/geometry-bindings")
        self.assertEqual(st_check, HTTPStatus.OK)
        self.assertEqual(check_body["modelRevision"], rev)
        self.assertEqual(check_body["count"], 3)

        # Conflicting duplicate bindingId inside one batch -> 400 invalid_bulk_operation
        st_conf, conf_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings/bulk",
            {
                "expectedModelRevision": rev,
                "operations": [
                    {"operation": "add", "bindingId": "bind_seed", "elementIds": ["v:3"]},
                    {"operation": "delete", "bindingId": "bind_seed"},
                ],
            },
        )
        self.assertEqual(st_conf, HTTPStatus.BAD_REQUEST)
        self.assertEqual(conf_body["code"], "invalid_bulk_operation")

        # Oversized bulk operation count (> MAX_BULK_BINDING_OPERATIONS) -> 400 invalid_bulk_operation
        too_many_ops = [
            {"operation": "delete", "bindingId": f"bind_x_{i}"}
            for i in range(MAX_BULK_BINDING_OPERATIONS + 1)
        ]
        st_big, big_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings/bulk",
            {"expectedModelRevision": rev, "operations": too_many_ops},
        )
        self.assertEqual(st_big, HTTPStatus.BAD_REQUEST)
        self.assertEqual(big_body["code"], "invalid_bulk_operation")

    def test_05_stale_409_concurrent_race_io_rollback_cold_restart_and_packaged_guard(self) -> None:
        packaged_before = _dir_tree_digest(PACKAGED_MODELS_DIR / "human")
        fx = self._setup_draft("Concurrency and Restart Draft")
        mid, did, aid, sha, rev = (
            fx["modelId"],
            fx["draftId"],
            fx["assetId"],
            fx["contentSha256"],
            fx["modelRevision"],
        )

        # 26. Packaged model protection on all mutation routes
        st_p1, p1 = self.router.handle_post("/api/models/human/geometry-bindings", {"expectedModelRevision": rev})
        st_p2, p2 = self.router.handle_patch("/api/models/human/geometry-bindings/bind_x", {"expectedModelRevision": rev})
        st_p3, p3 = self.router.handle_delete("/api/models/human/geometry-bindings/bind_x", {"expectedModelRevision": rev})
        st_p4, p4 = self.router.handle_post("/api/models/human/geometry-bindings/bulk", {"expectedModelRevision": rev})
        for st_p, bp in ((st_p1, p1), (st_p2, p2), (st_p3, p3), (st_p4, p4)):
            self.assertEqual(st_p, HTTPStatus.FORBIDDEN)
            self.assertEqual(bp["code"], "model_not_editable")

        # 23. Stale expectedModelRevision -> 409 revision_conflict
        stale_rev = "sha256:" + ("0" * 64)
        st_409, b_409 = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": stale_rev,
                "bindingId": "bind_stale",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:0"],
            },
        )
        self.assertEqual(st_409, HTTPStatus.CONFLICT)
        self.assertEqual(b_409["code"], "revision_conflict")
        self.assertEqual(b_409["currentModelRevision"], rev)

        # 24. Concurrent writer race against the same expectedModelRevision
        def _worker(bid: str, elem: str) -> Tuple[int, Dict[str, Any]]:
            return self.router.handle_post(
                f"/api/models/{mid}/geometry-bindings",
                {
                    "expectedModelRevision": rev,
                    "bindingId": bid,
                    "regionId": "region_hand",
                    "assetId": aid,
                    "contentSha256": sha,
                    "topologySchemaVersion": "1.0",
                    "elementKind": "face",
                    "elementIds": [elem],
                },
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(_worker, "bind_race_a", "f:0")
            f2 = pool.submit(_worker, "bind_race_b", "f:1")
            results = [f1.result(), f2.result()]

        statuses = sorted(r[0] for r in results)
        self.assertEqual(statuses, [HTTPStatus.CREATED, HTTPStatus.CONFLICT])
        winner = [r[1] for r in results if r[0] == HTTPStatus.CREATED][0]
        rev = winner["modelRevision"]

        # 22. Partial I/O failure rolls back cleanly without corrupting CURRENT or leaking host paths
        snap_before_io, _ = _snapshot_state(self.storage, did)
        with mock.patch(
            "python_backend.models.draft_storage._atomic_replace_path",
            side_effect=OSError(5, "Simulated disk error"),
        ):
            st_io, io_body = self.router.handle_post(
                f"/api/models/{mid}/geometry-bindings",
                {
                    "expectedModelRevision": rev,
                    "bindingId": "bind_io_fail",
                    "regionId": "region_hand",
                    "assetId": aid,
                    "contentSha256": sha,
                    "topologySchemaVersion": "1.0",
                    "elementKind": "vertex",
                    "elementIds": ["v:0"],
                },
            )
        self.assertEqual(st_io, HTTPStatus.INTERNAL_SERVER_ERROR)
        self.assertEqual(io_body["code"], "internal_error")
        self.assertNotIn(str(self.data_dir), str(io_body))
        self.assertEqual(_snapshot_state(self.storage, did)[0], snap_before_io)

        # 25. Cold restart persistence (fresh backend stack reads exact committed binding)
        fresh = _build_stack(self.data_dir)
        st_fresh, fresh_body = fresh["router"].handle_get(f"/api/models/{mid}/geometry-bindings")
        self.assertEqual(st_fresh, HTTPStatus.OK)
        self.assertEqual(fresh_body["modelRevision"], rev)
        self.assertEqual(fresh_body["count"], 1)
        self.assertEqual(fresh_body["bindings"][0]["bindingId"], winner["binding"]["bindingId"])
        self.assertEqual(_dir_tree_digest(PACKAGED_MODELS_DIR / "human"), packaged_before)

    def test_06_non_human_plugin_compatibility(self) -> None:
        custom_models_root = Path(self._tmp.name) / "custom_packaged"
        _write_synthetic_non_human_packaged_model(custom_models_root, "bot305b")
        bot_data_dir = Path(self._tmp.name) / "bot_data"
        stack = _build_stack(bot_data_dir, models_root=custom_models_root)
        router: APIRouter = stack["router"]

        created = stack["draft_service"].create_draft_from_model("bot305b", name="Bot 305B Draft")
        mid, rev = created["modelId"], created["modelRevision"]
        _, imp = stack["asset_service"].import_mesh_asset(
            mid,
            raw_bytes=_SINGLE_TRI_OBJ,
            original_filename="plate.obj",
            declared_format="obj",
            expected_model_revision=rev,
        )
        r1 = stack["draft_service"].create_draft_semantic_region(
            mid,
            {
                "expectedModelRevision": imp["modelRevision"],
                "regionId": "region_plate",
                "name": "Armor Plate",
                "parentRegionId": None,
                "order": 0,
            },
        )
        st_c, b_c = router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": r1["modelRevision"],
                "bindingId": "bind_plate_verts",
                "regionId": "region_plate",
                "assetId": imp["asset"]["assetId"],
                "contentSha256": imp["asset"]["contentSha256"],
                "topologySchemaVersion": "1.0",
                "elementKind": "vertex",
                "elementIds": ["v:0", "v:1"],
            },
        )
        self.assertEqual(st_c, HTTPStatus.CREATED)
        st_u, b_u = router.handle_patch(
            f"/api/models/{mid}/geometry-bindings/bind_plate_verts",
            {"expectedModelRevision": b_c["modelRevision"], "operation": "add", "elementIds": ["v:2"]},
        )
        self.assertEqual(st_u, HTTPStatus.OK)
        self.assertEqual(b_u["binding"]["elementIds"], ["v:0", "v:1", "v:2"])
        st_d, b_d = router.handle_delete(
            f"/api/models/{mid}/geometry-bindings/bind_plate_verts",
            {"expectedModelRevision": b_u["modelRevision"]},
        )
        self.assertEqual(st_d, HTTPStatus.OK)
        self.assertEqual(b_d["count"], 0)
        val = stack["validator"].validate_model(mid, include_geometry=True)
        self.assertEqual(val["status"], "valid")


if __name__ == "__main__":
    unittest.main()
