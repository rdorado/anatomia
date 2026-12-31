"""Comprehensive backend unit and integration tests for ANAT-304B:
Transactional Semantic Region Management.

Covers all 24 required test scenarios plus security, concurrency, rollback,
asset/topology invariance, non-human plugin compatibility, and cold restart.
"""

from __future__ import annotations

from array import array
import hashlib
import tempfile
import threading
import unittest
from http import HTTPStatus
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest.mock import patch

from python_backend.api.router import APIRouter
from python_backend.core.mesh import MeshData
from python_backend.core.serialization.yaml_loader import dump_yaml
from python_backend.models.base import (
    ComponentOutput,
    ComponentPlugin,
    GenerationOptions,
    ModelFamilyPlugin,
)
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import (
    REVISIONS_DIRNAME,
    DraftStorage,
)
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.model_schema import ModelDefinition
from python_backend.schemas.semantic_region_schema import (
    MAX_SEMANTIC_REGION_DEPTH,
    MAX_SEMANTIC_REGIONS,
    SEMANTIC_REGION_FILENAME,
    SemanticRegionDocument,
    SemanticRegionRecord,
    dump_semantic_region_yaml,
)
from python_backend.services.asset_service import MeshAssetService
from python_backend.services.draft_service import DraftService
from python_backend.services.draft_validator import DraftValidationService
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService

REPO_ROOT = Path(__file__).resolve().parents[2]
PACKAGED_MODELS_DIR = REPO_ROOT / "data" / "models"

_SIMPLE_OBJ = (
    "# ANAT-304B invariance fixture\n"
    "o TestQuad\n"
    "v 0.0 0.0 0.0\n"
    "v 1.0 0.0 0.0\n"
    "v 1.0 1.0 0.0\n"
    "v 0.0 1.0 0.0\n"
    "f 1 2 3 4\n"
).encode("utf-8")


def _dir_tree_digest(root: Path) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_file():
            out[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
        elif p.is_dir():
            out[rel + "/"] = "DIR"
    return out


class _SyntheticChassisComponent(ComponentPlugin):
    plugin_id = "synth_mech.chassis"

    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, Any],
    ) -> ComponentOutput:
        mesh = MeshData(
            positions=array("f", [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]),
            uvs=array("f", [0.0, 0.0, 1.0, 0.0, 0.0, 1.0]),
            indices=array("I", [0, 1, 2]),
            normals=array("f", [0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0]),
            colors=array("f", [0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6, 0.6]),
            bbox_min=(0.0, 0.0, 0.0),
            bbox_max=(1.0, 1.0, 0.0),
        )
        return ComponentOutput(component_id="chassis", meshes={"chassis": mesh})


class _SyntheticMechFamily(ModelFamilyPlugin):
    family_id = "synth_mech.family"

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        comp = _SyntheticChassisComponent()
        return {comp.plugin_id: comp}

    def estimate_export_stats(
        self,
        model: ModelDefinition,
        resolution: str,
        include_flags: Dict[str, bool],
    ) -> Dict[str, Any]:
        return {"vertices": 3, "triangles": 1}


def _write_synthetic_mech_model(models_root: Path, model_id: str = "mech_unit") -> Path:
    mdir = models_root / model_id
    (mdir / "components").mkdir(parents=True, exist_ok=True)
    (mdir / "manifest.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "model_id": model_id,
                "model_version": "1.0.0",
                "family": "mech",
                "label": "Mech Unit",
                "description": "Synthetic non-human model",
                "plugin": "synth_mech.family",
                "status": "published",
                "origin": "packaged",
                "resolutions": {"low": {"seg": 4}},
                "modes": [{"id": "sculpt", "label": "Sculpt"}],
                "components": ["components/chassis.yaml"],
            }
        ),
        encoding="utf-8",
    )
    (mdir / "parameters.yaml").write_text(
        dump_yaml(
            {
                "categories": [{"id": "general", "label": "General", "order": 0}],
                "parameters": {
                    "scale": {
                        "type": "float",
                        "label": "Scale",
                        "group": "body",
                        "category": "general",
                        "default": 1.0,
                        "min": 0.5,
                        "max": 2.0,
                        "step": 0.1,
                        "order": 0,
                        "affectsComponents": ["chassis"],
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    (mdir / "components" / "chassis.yaml").write_text(
        dump_yaml(
            {
                "id": "chassis",
                "label": "Chassis",
                "plugin": "synth_mech.chassis",
                "meshes": ["chassis"],
            }
        ),
        encoding="utf-8",
    )
    return mdir


def _build_stack(
    data_dir: Path,
    models_dir: Path = PACKAGED_MODELS_DIR,
    registry: PluginRegistry | None = None,
) -> Dict[str, Any]:
    reg = registry
    if reg is None:
        reg = PluginRegistry()
        reg.register_family(HumanFamilyPlugin())
    storage = DraftStorage(data_dir)
    loader = ModelLoader(models_dir, draft_storage=storage, registry=reg)
    engine = CompositionEngine(reg)
    models = ModelService(loader, reg)
    presets = PresetService(data_dir)
    drafts = DraftService(
        loader,
        reg,
        storage,
        composition_engine=engine,
        preset_service=presets,
    )
    validator = DraftValidationService(
        models,
        reg,
        draft_storage=storage,
        preset_service=presets,
    )
    assets = MeshAssetService(models, drafts, storage)
    generation = GenerationService(reg, engine)
    router = APIRouter(
        models,
        presets,
        generation,
        draft_service=drafts,
        draft_validation_service=validator,
        mesh_asset_service=assets,
    )
    return {
        "registry": reg,
        "storage": storage,
        "loader": loader,
        "engine": engine,
        "models": models,
        "presets": presets,
        "drafts": drafts,
        "validator": validator,
        "assets": assets,
        "generation": generation,
        "router": router,
    }


class SemanticRegionManagementTests(unittest.TestCase):
    """Transactional CRUD, reparent, reorder, concurrency, security, and invariance tests."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="anat304b_")
        self.data_dir = Path(self._tmp.name)
        self.stack = _build_stack(self.data_dir)
        self.router: APIRouter = self.stack["router"]
        self.storage: DraftStorage = self.stack["storage"]
        self.loader: ModelLoader = self.stack["loader"]
        self.drafts: DraftService = self.stack["drafts"]
        self.engine: CompositionEngine = self.stack["engine"]
        self.validator: DraftValidationService = self.stack["validator"]
        self.assets: MeshAssetService = self.stack["assets"]

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _create_draft(self, name: str = "Region Test Draft") -> Tuple[str, str, str]:
        created = self.drafts.create_draft_from_model("human", name=name)
        return created["modelId"], created["draftId"], created["modelRevision"]

    def _snapshot_count(self, draft_id: str) -> int:
        revs_dir = self.storage.resolve_draft_dir(draft_id) / REVISIONS_DIRNAME
        if not revs_dir.is_dir():
            return 0
        return sum(
            1
            for p in revs_dir.iterdir()
            if p.is_dir() and not p.name.startswith(".")
        )

    # 1, 2, 3, 4, 5: Create first/nested regions & create validation rejections
    def test_01_to_05_create_first_nested_and_rejections(self) -> None:
        model_id, draft_id, rev0 = self._create_draft("Create Regions Draft")
        # Before creating first region: optional semantic_regions.yaml does not exist
        content_dir_0 = self.storage.resolve_draft_content_dir(
            self.storage.resolve_draft_dir(draft_id)
        )
        self.assertFalse((content_dir_0 / SEMANTIC_REGION_FILENAME).exists())

        # 1. Create first root region (creates semantic_regions.yaml transactionally)
        st, body = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": rev0,
                "regionId": "region_right_hand",
                "name": "Right Hand",
                "parentRegionId": None,
                "description": "Primary hand region",
                "order": 0,
            },
        )
        self.assertEqual(st, HTTPStatus.CREATED)
        self.assertFalse(body["noOp"])
        self.assertEqual(body["region"]["regionId"], "region_right_hand")
        self.assertEqual(body["count"], 1)
        rev1 = body["modelRevision"]
        self.assertNotEqual(rev1, rev0)
        content_dir_1 = self.storage.resolve_draft_content_dir(
            self.storage.resolve_draft_dir(draft_id)
        )
        self.assertTrue((content_dir_1 / SEMANTIC_REGION_FILENAME).exists())

        # 2. Create nested child & grandchild (also test nested `region: {...}` payload form)
        st2, b2 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": rev1,
                "region": {
                    "regionId": "region_index_finger",
                    "name": "Index Finger",
                    "parentRegionId": "region_right_hand",
                    "description": "Index finger",
                    "order": 0,
                },
            },
        )
        self.assertEqual(st2, HTTPStatus.CREATED)
        rev2 = b2["modelRevision"]

        st3, b3 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": rev2,
                "regionId": "region_index_nail",
                "name": "Nail",
                "parentRegionId": "region_index_finger",
                "order": 0,
            },
        )
        self.assertEqual(st3, HTTPStatus.CREATED)
        rev3 = b3["modelRevision"]
        self.assertEqual(
            [r["regionId"] for r in b3["regions"]],
            ["region_right_hand", "region_index_finger", "region_index_nail"],
        )

        # 3. Duplicate regionId rejection -> 400 duplicate_region_id
        st_dup, dup_err = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": rev3,
                "regionId": "region_index_finger",
                "name": "Another Name",
                "parentRegionId": None,
                "order": 1,
            },
        )
        self.assertEqual(st_dup, HTTPStatus.BAD_REQUEST)
        self.assertEqual(dup_err["code"], "duplicate_region_id")

        # 4. Invalid regionId, reserved ID, invalid name, boolean order, unknown fields -> 400
        for bad_id in ("BadUpper", "1numeric", "null", "__proto__", "bad-dash"):
            s_id, e_id = self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions",
                {
                    "expectedModelRevision": rev3,
                    "regionId": bad_id,
                    "name": "Valid",
                    "parentRegionId": None,
                    "order": 1,
                },
            )
            self.assertEqual(s_id, HTTPStatus.BAD_REQUEST)
            self.assertEqual(e_id["code"], "invalid_region_id")

        for bad_name in ("", "   ", " Leading", "Line\nBreak", 42):
            s_nm, e_nm = self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions",
                {
                    "expectedModelRevision": rev3,
                    "regionId": "region_valid_id",
                    "name": bad_name,
                    "parentRegionId": None,
                    "order": 1,
                },
            )
            self.assertEqual(s_nm, HTTPStatus.BAD_REQUEST)
            self.assertEqual(e_nm["code"], "invalid_region_name")

        # Boolean order rejected
        s_bool, e_bool = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": rev3,
                "regionId": "region_bool_order",
                "name": "Bool Order",
                "parentRegionId": None,
                "order": True,
            },
        )
        self.assertEqual(s_bool, HTTPStatus.BAD_REQUEST)
        self.assertEqual(e_bool["code"], "invalid_request")

        # Duplicate sibling order rejected
        s_ord, e_ord = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": rev3,
                "regionId": "region_second_root",
                "name": "Second Root",
                "parentRegionId": None,
                "order": 0,
            },
        )
        self.assertEqual(s_ord, HTTPStatus.BAD_REQUEST)
        self.assertEqual(e_ord["code"], "duplicate_sibling_order")

        # Unknown / embedded geometry field rejected
        s_unk, e_unk = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": rev3,
                "regionId": "region_embedded",
                "name": "Embedded",
                "parentRegionId": None,
                "order": 1,
                "vertices": ["v:0"],
            },
        )
        self.assertEqual(s_unk, HTTPStatus.BAD_REQUEST)
        self.assertEqual(e_unk["code"], "invalid_request")

        # 5. Unknown parent rejected
        s_par, e_par = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": rev3,
                "regionId": "region_orphan",
                "name": "Orphan",
                "parentRegionId": "region_does_not_exist",
                "order": 0,
            },
        )
        self.assertEqual(s_par, HTTPStatus.BAD_REQUEST)
        self.assertEqual(e_par["code"], "invalid_request")

    # 6, 7: Rename / edit description & immutable ID rejection
    def test_06_and_07_update_metadata_and_immutable_id(self) -> None:
        model_id, _draft_id, rev = self._create_draft("Update Region Draft")
        _, c1 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": rev,
                "regionId": "region_hand",
                "name": "Hand",
                "parentRegionId": None,
                "description": "Original",
                "order": 0,
            },
        )
        rev = c1["modelRevision"]

        # Valid rename + description update (flat form)
        st, u1 = self.router.handle_patch(
            f"/api/models/{model_id}/semantic-regions/region_hand",
            {
                "expectedModelRevision": rev,
                "name": "Right Hand",
                "description": "Updated description",
            },
        )
        self.assertEqual(st, HTTPStatus.OK)
        self.assertFalse(u1["noOp"])
        self.assertEqual(u1["region"]["regionId"], "region_hand")
        self.assertEqual(u1["region"]["name"], "Right Hand")
        self.assertEqual(u1["region"]["description"], "Updated description")
        self.assertEqual(u1["region"]["parentRegionId"], None)
        self.assertEqual(u1["region"]["order"], 0)
        rev = u1["modelRevision"]

        # Also supports `changes: {...}` form
        st2, u2 = self.router.handle_patch(
            f"/api/models/{model_id}/semantic-regions/region_hand",
            {
                "expectedModelRevision": rev,
                "changes": {"description": "Nested changes description"},
            },
        )
        self.assertEqual(st2, HTTPStatus.OK)
        self.assertEqual(u2["region"]["name"], "Right Hand")
        self.assertEqual(u2["region"]["description"], "Nested changes description")
        rev = u2["modelRevision"]

        # 7. Attempt to mutate immutable regionId, parentRegionId, order, or unknown field -> 400
        for bad_payload in (
            {"expectedModelRevision": rev, "regionId": "region_renamed", "name": "Hand"},
            {"expectedModelRevision": rev, "parentRegionId": None},
            {"expectedModelRevision": rev, "order": 1},
            {"expectedModelRevision": rev, "extraField": "x"},
        ):
            s_bad, e_bad = self.router.handle_patch(
                f"/api/models/{model_id}/semantic-regions/region_hand",
                bad_payload,
            )
            self.assertEqual(s_bad, HTTPStatus.BAD_REQUEST)
            self.assertEqual(e_bad["code"], "invalid_request")

        # Unknown region -> 404 region_not_found
        s_404, e_404 = self.router.handle_patch(
            f"/api/models/{model_id}/semantic-regions/region_missing",
            {"expectedModelRevision": rev, "name": "Missing"},
        )
        self.assertEqual(s_404, HTTPStatus.NOT_FOUND)
        self.assertEqual(e_404["code"], "region_not_found")

    # 8, 9, 10: Reparent, cycle rejection, depth & count limits
    def test_08_to_10_reparent_cycles_depth_and_count_limits(self) -> None:
        model_id, draft_id, rev = self._create_draft("Reparent Draft")
        for spec in (
            ("region_arm", "Arm", None, 0),
            ("region_hand", "Hand", "region_arm", 0),
            ("region_finger", "Finger", "region_hand", 0),
            ("region_nail", "Nail", "region_finger", 0),
            ("region_torso", "Torso", None, 1),
        ):
            st, res = self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions",
                {
                    "expectedModelRevision": rev,
                    "regionId": spec[0],
                    "name": spec[1],
                    "parentRegionId": spec[2],
                    "order": spec[3],
                },
            )
            self.assertEqual(st, HTTPStatus.CREATED)
            rev = res["modelRevision"]

        # 9. Self-parent cycle rejected -> 422 hierarchy_cycle
        st_self, e_self = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/region_hand/reparent",
            {"expectedModelRevision": rev, "parentRegionId": "region_hand"},
        )
        self.assertEqual(st_self, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(e_self["code"], "hierarchy_cycle")

        # 9. Moving into descendant (transitive cycle) rejected -> 422 hierarchy_cycle
        st_desc, e_desc = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/region_arm/reparent",
            {"expectedModelRevision": rev, "parentRegionId": "region_nail"},
        )
        self.assertEqual(st_desc, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(e_desc["code"], "hierarchy_cycle")

        # 8. Valid reparent to another parent (omitted order appends at 0, preserving subtree)
        st_mv, mv1 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/region_hand/reparent",
            {"expectedModelRevision": rev, "parentRegionId": "region_torso"},
        )
        self.assertEqual(st_mv, HTTPStatus.OK)
        self.assertFalse(mv1["noOp"])
        self.assertEqual(mv1["region"]["regionId"], "region_hand")
        self.assertEqual(mv1["region"]["parentRegionId"], "region_torso")
        self.assertEqual(mv1["region"]["order"], 0)
        # Descendants stayed attached to region_hand!
        by_id = {r["regionId"]: r for r in mv1["regions"]}
        self.assertEqual(by_id["region_finger"]["parentRegionId"], "region_hand")
        self.assertEqual(by_id["region_nail"]["parentRegionId"], "region_finger")
        rev = mv1["modelRevision"]

        # Valid reparent to root (omitted order appends deterministically after existing roots 0,1 -> 2)
        st_root, mv2 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/region_hand/reparent",
            {"expectedModelRevision": rev, "parentRegionId": None},
        )
        self.assertEqual(st_root, HTTPStatus.OK)
        self.assertEqual(mv2["region"]["parentRegionId"], None)
        self.assertEqual(mv2["region"]["order"], 2)
        rev = mv2["modelRevision"]

        # Duplicate destination order rejected -> 400 duplicate_sibling_order
        st_dup_ord, e_dup_ord = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/region_hand/reparent",
            {"expectedModelRevision": rev, "parentRegionId": None, "order": 0},
        )
        self.assertEqual(st_dup_ord, HTTPStatus.BAD_REQUEST)
        self.assertEqual(e_dup_ord["code"], "duplicate_sibling_order")

        # 10. Depth overflow rejection (seed a 15-level chain + a 2-level subtree)
        content_dir = self.storage.resolve_draft_content_dir(
            self.storage.resolve_draft_dir(draft_id)
        )
        deep_records = [
            SemanticRegionRecord(
                region_id=f"chain_{i}",
                name=f"Chain {i}",
                parent_region_id=None if i == 0 else f"chain_{i - 1}",
                order=0,
            )
            for i in range(MAX_SEMANTIC_REGION_DEPTH - 1)  # depths 0..14 (15 levels)
        ]
        # Add 2-level subtree (height 1): sub_root -> sub_leaf
        deep_records.append(SemanticRegionRecord("sub_root", "Sub Root", None, "", 1))
        deep_records.append(SemanticRegionRecord("sub_leaf", "Sub Leaf", "sub_root", "", 0))
        (content_dir / SEMANTIC_REGION_FILENAME).write_text(
            dump_semantic_region_yaml(
                SemanticRegionDocument("1.0", tuple(deep_records), has_document=True)
            ),
            encoding="utf-8",
        )
        self.loader.clear_cache()
        _, cur = self.router.handle_get(f"/api/models/{model_id}/semantic-regions")
        deep_rev = cur["modelRevision"]

        # Reparenting 2-level subtree under chain_14 (depth 14) -> sub_leaf at depth 16 (17 levels) -> 422
        st_depth_rep, e_depth_rep = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/sub_root/reparent",
            {"expectedModelRevision": deep_rev, "parentRegionId": f"chain_{MAX_SEMANTIC_REGION_DEPTH - 2}"},
        )
        self.assertEqual(st_depth_rep, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(e_depth_rep["code"], "hierarchy_depth_exceeded")

        # Creating a child at depth 15 succeeds (16 levels), then depth 16 (17 levels) fails -> 422
        st_ok_16, ok16 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": deep_rev,
                "regionId": "chain_15",
                "name": "Chain 15",
                "parentRegionId": f"chain_{MAX_SEMANTIC_REGION_DEPTH - 2}",
                "order": 0,
            },
        )
        self.assertEqual(st_ok_16, HTTPStatus.CREATED)
        st_fail_17, e_fail_17 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": ok16["modelRevision"],
                "regionId": "chain_16",
                "name": "Chain 16",
                "parentRegionId": "chain_15",
                "order": 0,
            },
        )
        self.assertEqual(st_fail_17, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(e_fail_17["code"], "hierarchy_depth_exceeded")

        # Max region count (512) enforcement -> 513th create rejected with 422
        full_records = [
            SemanticRegionRecord(f"r_{i}", f"R {i}", None, "", i)
            for i in range(MAX_SEMANTIC_REGIONS)
        ]
        cur_dir = self.storage.resolve_draft_content_dir(
            self.storage.resolve_draft_dir(draft_id)
        )
        (cur_dir / SEMANTIC_REGION_FILENAME).write_text(
            dump_semantic_region_yaml(
                SemanticRegionDocument("1.0", tuple(full_records), has_document=True)
            ),
            encoding="utf-8",
        )
        self.loader.clear_cache()
        _, full_get = self.router.handle_get(f"/api/models/{model_id}/semantic-regions")
        st_max, e_max = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": full_get["modelRevision"],
                "regionId": "r_overflow",
                "name": "Overflow",
                "parentRegionId": None,
                "order": MAX_SEMANTIC_REGIONS,
            },
        )
        self.assertEqual(st_max, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(e_max["code"], "invalid_semantic_regions")

    # 11, 12: Sibling reorder & invalid reorder rejections
    def test_11_and_12_reorder_siblings_and_rejections(self) -> None:
        model_id, _draft_id, rev = self._create_draft("Reorder Draft")
        for spec in (
            ("root_a", "Root A", None, 0),
            ("root_b", "Root B", None, 1),
            ("child_1", "Child 1", "root_a", 0),
            ("child_2", "Child 2", "root_a", 1),
            ("child_3", "Child 3", "root_a", 2),
            ("other_child", "Other", "root_b", 5),
        ):
            _, res = self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions",
                {
                    "expectedModelRevision": rev,
                    "regionId": spec[0],
                    "name": spec[1],
                    "parentRegionId": spec[2],
                    "order": spec[3],
                },
            )
            rev = res["modelRevision"]

        # 11. Reorder children under root_a; verify root_b & other_child untouched
        st, r1 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/reorder",
            {
                "expectedModelRevision": rev,
                "parentRegionId": "root_a",
                "regionIds": ["child_3", "child_1", "child_2"],
            },
        )
        self.assertEqual(st, HTTPStatus.OK)
        self.assertFalse(r1["noOp"])
        by_id = {r["regionId"]: r for r in r1["regions"]}
        self.assertEqual(by_id["child_3"]["order"], 0)
        self.assertEqual(by_id["child_1"]["order"], 1)
        self.assertEqual(by_id["child_2"]["order"], 2)
        self.assertEqual(by_id["other_child"]["order"], 5)  # unrelated branch untouched
        rev = r1["modelRevision"]

        # Reorder roots
        st_roots, r2 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/reorder",
            {
                "expectedModelRevision": rev,
                "parentRegionId": None,
                "regionIds": ["root_b", "root_a"],
            },
        )
        self.assertEqual(st_roots, HTTPStatus.OK)
        self.assertEqual(
            [r["regionId"] for r in r2["regions"]],
            ["root_b", "other_child", "root_a", "child_3", "child_1", "child_2"],
        )
        rev = r2["modelRevision"]

        # 12. Invalid reorder payloads -> 400 invalid_reorder_payload
        invalid_payloads = [
            # Partial list (missing child_2)
            {"expectedModelRevision": rev, "parentRegionId": "root_a", "regionIds": ["child_3", "child_1"]},
            # Duplicate ID
            {"expectedModelRevision": rev, "parentRegionId": "root_a", "regionIds": ["child_3", "child_3", "child_1"]},
            # Foreign ID from another parent
            {"expectedModelRevision": rev, "parentRegionId": "root_a", "regionIds": ["child_3", "child_1", "other_child"]},
            # Unknown parent
            {"expectedModelRevision": rev, "parentRegionId": "missing_parent", "regionIds": []},
            # Extra unknown field
            {"expectedModelRevision": rev, "parentRegionId": "root_a", "regionIds": ["child_3", "child_1", "child_2"], "extra": 1},
        ]
        for bad in invalid_payloads:
            s_bad, e_bad = self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions/reorder", bad
            )
            self.assertEqual(s_bad, HTTPStatus.BAD_REQUEST)
            self.assertEqual(e_bad["code"], "invalid_reorder_payload")

    # 13, 14: Leaf deletion & non-leaf deletion rejection
    def test_13_and_14_delete_leaf_and_block_non_leaf(self) -> None:
        model_id, _draft_id, rev = self._create_draft("Delete Draft")
        for spec in (
            ("region_hand", "Hand", None, 0),
            ("region_finger", "Finger", "region_hand", 0),
            ("region_thumb", "Thumb", "region_hand", 1),
        ):
            _, res = self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions",
                {
                    "expectedModelRevision": rev,
                    "regionId": spec[0],
                    "name": spec[1],
                    "parentRegionId": spec[2],
                    "order": spec[3],
                },
            )
            rev = res["modelRevision"]

        # 14. Non-leaf deletion rejected with 409 region_has_children
        st_blk, blk = self.router.handle_delete(
            f"/api/models/{model_id}/semantic-regions/region_hand",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_blk, HTTPStatus.CONFLICT)
        self.assertEqual(blk["code"], "region_has_children")
        self.assertEqual(blk["childRegionIds"], ["region_finger", "region_thumb"])

        # 13. Leaf deletions succeed; remaining sibling order preserved verbatim
        st_d1, d1 = self.router.handle_delete(
            f"/api/models/{model_id}/semantic-regions/region_finger",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_d1, HTTPStatus.OK)
        self.assertTrue(d1["deleted"])
        self.assertEqual(d1["deletedRegionId"], "region_finger")
        self.assertEqual(d1["count"], 2)
        by_id = {r["regionId"]: r for r in d1["regions"]}
        self.assertEqual(by_id["region_thumb"]["order"], 1)  # not silently renumbered
        rev = d1["modelRevision"]

        # Delete remaining child, then parent (now a leaf)
        st_d2, d2 = self.router.handle_delete(
            f"/api/models/{model_id}/semantic-regions/region_thumb",
            {"expectedModelRevision": rev},
        )
        self.assertEqual(st_d2, HTTPStatus.OK)
        st_d3, d3 = self.router.handle_delete(
            f"/api/models/{model_id}/semantic-regions/region_hand",
            {"expectedModelRevision": d2["modelRevision"]},
        )
        self.assertEqual(st_d3, HTTPStatus.OK)
        self.assertEqual(d3["count"], 0)
        self.assertEqual(d3["regions"], [])

        # Deleting nonexistent region -> 404 region_not_found
        st_404, e_404 = self.router.handle_delete(
            f"/api/models/{model_id}/semantic-regions/region_hand",
            {"expectedModelRevision": d3["modelRevision"]},
        )
        self.assertEqual(st_404, HTTPStatus.NOT_FOUND)
        self.assertEqual(e_404["code"], "region_not_found")

    # 15, 16: No-op behavior & 409 revision conflict
    def test_15_and_16_noop_and_revision_conflicts(self) -> None:
        model_id, draft_id, rev0 = self._create_draft("Noop Conflict Draft")
        _, c1 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {
                "expectedModelRevision": rev0,
                "regionId": "region_a",
                "name": "Region A",
                "parentRegionId": None,
                "description": "Desc",
                "order": 0,
            },
        )
        rev1 = c1["modelRevision"]
        snaps_before = self._snapshot_count(draft_id)
        tree_before = _dir_tree_digest(self.storage.resolve_draft_dir(draft_id))

        # 15. No-op metadata update
        st_n1, n1 = self.router.handle_patch(
            f"/api/models/{model_id}/semantic-regions/region_a",
            {"expectedModelRevision": rev1, "name": "Region A", "description": "Desc"},
        )
        self.assertEqual(st_n1, HTTPStatus.OK)
        self.assertTrue(n1["noOp"])
        self.assertEqual(n1["modelRevision"], rev1)

        # 15. No-op reparent (same parent, omitted order; and same parent, same order)
        st_n2, n2 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/region_a/reparent",
            {"expectedModelRevision": rev1, "parentRegionId": None},
        )
        self.assertEqual(st_n2, HTTPStatus.OK)
        self.assertTrue(n2["noOp"])
        self.assertEqual(n2["modelRevision"], rev1)

        # 15. No-op reorder (already in order 0)
        st_n3, n3 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/reorder",
            {"expectedModelRevision": rev1, "parentRegionId": None, "regionIds": ["region_a"]},
        )
        self.assertEqual(st_n3, HTTPStatus.OK)
        self.assertTrue(n3["noOp"])
        self.assertEqual(n3["modelRevision"], rev1)

        self.assertEqual(self._snapshot_count(draft_id), snaps_before)
        self.assertEqual(tree_before, _dir_tree_digest(self.storage.resolve_draft_dir(draft_id)))

        # 16. Stale rev0 returns 409 revision_conflict across all 5 endpoints
        for status, err in (
            self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions",
                {"expectedModelRevision": rev0, "regionId": "region_b", "name": "B", "parentRegionId": None, "order": 1},
            ),
            self.router.handle_patch(
                f"/api/models/{model_id}/semantic-regions/region_a",
                {"expectedModelRevision": rev0, "name": "Stale Rename"},
            ),
            self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions/region_a/reparent",
                {"expectedModelRevision": rev0, "parentRegionId": None, "order": 5},
            ),
            self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions/reorder",
                {"expectedModelRevision": rev0, "parentRegionId": None, "regionIds": ["region_a"]},
            ),
            self.router.handle_delete(
                f"/api/models/{model_id}/semantic-regions/region_a",
                {"expectedModelRevision": rev0},
            ),
        ):
            self.assertEqual(status, HTTPStatus.CONFLICT)
            self.assertEqual(err["code"], "revision_conflict")
            self.assertEqual(err["currentModelRevision"], rev1)

    # 17, 18, 19: Concurrent mutation race, atomic rollback on I/O failure, cold restart persistence
    def test_17_to_19_concurrency_rollback_and_cold_restart(self) -> None:
        model_id, draft_id, rev0 = self._create_draft("Race Rollback Draft")

        # 17. Concurrent writers racing with same expectedModelRevision -> 1 Created, 1 Conflict
        barrier = threading.Barrier(2)
        results: List[Tuple[int, Dict[str, Any]]] = []
        lock = threading.Lock()

        def _worker(rid: str, order: int) -> None:
            barrier.wait(timeout=5.0)
            st, body = self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions",
                {
                    "expectedModelRevision": rev0,
                    "regionId": rid,
                    "name": f"Worker {rid}",
                    "parentRegionId": None,
                    "order": order,
                },
            )
            with lock:
                results.append((st, body))

        t1 = threading.Thread(target=_worker, args=("region_one", 0))
        t2 = threading.Thread(target=_worker, args=("region_two", 1))
        t1.start()
        t2.start()
        t1.join(timeout=15.0)
        t2.join(timeout=15.0)
        self.assertEqual(len(results), 2)
        statuses = sorted(st for st, _ in results)
        self.assertEqual(statuses, [int(HTTPStatus.CREATED), int(HTTPStatus.CONFLICT)])
        winner = next(body for st, body in results if st == HTTPStatus.CREATED)
        loser = next(body for st, body in results if st == HTTPStatus.CONFLICT)
        self.assertEqual(loser["code"], "revision_conflict")
        self.assertEqual(loser["currentModelRevision"], winner["modelRevision"])

        # 18. Atomic rollback on partial I/O failure during snapshot commit
        rev_before_fail = winner["modelRevision"]
        draft_root = self.storage.resolve_draft_dir(draft_id)
        before_get_st, before_doc = self.router.handle_get(f"/api/models/{model_id}/semantic-regions")
        self.assertEqual(before_get_st, HTTPStatus.OK)

        with patch.object(
            self.storage,
            "commit_draft_snapshot",
            side_effect=OSError(28, "No space left on device"),
        ):
            st_io, err_io = self.router.handle_post(
                f"/api/models/{model_id}/semantic-regions",
                {
                    "expectedModelRevision": rev_before_fail,
                    "regionId": "region_rollback",
                    "name": "Rollback",
                    "parentRegionId": None,
                    "order": 9,
                },
            )
        self.assertEqual(st_io, HTTPStatus.INTERNAL_SERVER_ERROR)
        self.assertEqual(err_io["code"], "internal_error")
        self.assertNotIn(str(self.data_dir), str(err_io))

        # Authoritative state unchanged after failed commit
        after_get_st, after_doc = self.router.handle_get(f"/api/models/{model_id}/semantic-regions")
        self.assertEqual(after_get_st, HTTPStatus.OK)
        self.assertEqual(after_doc["modelRevision"], rev_before_fail)
        self.assertEqual(after_doc["regions"], before_doc["regions"])

        # 19. Cold restart with completely fresh stack reloads persisted regions identically
        fresh_stack = _build_stack(self.data_dir)
        fresh_st, fresh_doc = fresh_stack["router"].handle_get(
            f"/api/models/{model_id}/semantic-regions"
        )
        self.assertEqual(fresh_st, HTTPStatus.OK)
        self.assertEqual(fresh_doc["modelRevision"], rev_before_fail)
        self.assertEqual(fresh_doc["regions"], before_doc["regions"])
        self.assertTrue(draft_root.is_dir())

    # 20, 21: Packaged model 403 & corrupted semantic_regions.yaml isolation
    def test_20_and_21_packaged_protection_and_corruption_isolation(self) -> None:
        human_before = _dir_tree_digest(PACKAGED_MODELS_DIR / "human")
        _, human_regions = self.router.handle_get("/api/models/human/semantic-regions")
        h_rev = human_regions["modelRevision"]

        # 20. Packaged human returns 403 model_not_editable across all 5 endpoints
        for status, err in (
            self.router.handle_post(
                "/api/models/human/semantic-regions",
                {"expectedModelRevision": h_rev, "regionId": "r_a", "name": "A", "parentRegionId": None, "order": 0},
            ),
            self.router.handle_patch(
                "/api/models/human/semantic-regions/r_a",
                {"expectedModelRevision": h_rev, "name": "A"},
            ),
            self.router.handle_post(
                "/api/models/human/semantic-regions/r_a/reparent",
                {"expectedModelRevision": h_rev, "parentRegionId": None},
            ),
            self.router.handle_post(
                "/api/models/human/semantic-regions/reorder",
                {"expectedModelRevision": h_rev, "parentRegionId": None, "regionIds": []},
            ),
            self.router.handle_delete(
                "/api/models/human/semantic-regions/r_a",
                {"expectedModelRevision": h_rev},
            ),
        ):
            self.assertEqual(status, HTTPStatus.FORBIDDEN)
            self.assertEqual(err["code"], "model_not_editable")

        # Unknown model -> 404 model_not_found
        st_404, e_404 = self.router.handle_post(
            "/api/models/no_such_model/semantic-regions",
            {"expectedModelRevision": h_rev, "regionId": "r_a", "name": "A", "parentRegionId": None, "order": 0},
        )
        self.assertEqual(st_404, HTTPStatus.NOT_FOUND)
        self.assertEqual(e_404["code"], "model_not_found")
        self.assertEqual(human_before, _dir_tree_digest(PACKAGED_MODELS_DIR / "human"))

        # 21. Corrupted semantic_regions.yaml isolates bad draft and returns 422 on mutation
        good_id, _, _ = self._create_draft("Good Draft")
        bad_id, bad_draft_id, bad_rev = self._create_draft("Corrupt Draft")
        bad_dir = self.storage.resolve_draft_content_dir(
            self.storage.resolve_draft_dir(bad_draft_id)
        )
        (bad_dir / SEMANTIC_REGION_FILENAME).write_text(
            "schemaVersion: '1.0'\nregions:\n  - regionId: a\n    name: A\n    parentRegionId: a\n    order: 0\n",
            encoding="utf-8",
        )
        self.loader.clear_cache()

        st_cor, err_cor = self.router.handle_post(
            f"/api/models/{bad_id}/semantic-regions",
            {"expectedModelRevision": bad_rev, "regionId": "r_new", "name": "New", "parentRegionId": None, "order": 1},
        )
        self.assertEqual(st_cor, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(err_cor["code"], "invalid_semantic_regions")
        self.assertNotIn(str(self.data_dir), str(err_cor))

        _, catalog = self.router.handle_get("/api/models")
        healthy = {m["modelId"] for m in catalog["models"]}
        self.assertIn("human", healthy)
        self.assertIn(good_id, healthy)
        self.assertNotIn(bad_id, healthy)

    # 22, 24: Geometry/cache/asset/topology invariance & draft lifecycle compatibility
    def test_22_and_24_geometry_cache_asset_invariance_and_lifecycle(self) -> None:
        model_id, _draft_id, rev = self._create_draft("Invariance Draft")
        initial_model = self.loader.load(model_id)
        geom_rev_0 = initial_model.geometry_config_revision

        # Import an OBJ mesh asset first so we verify blobs & topology stay intact
        created_asset, asset_res = self.assets.import_mesh_asset(
            model_id,
            raw_bytes=_SIMPLE_OBJ,
            original_filename="quad.obj",
            declared_format="obj",
            expected_model_revision=rev,
        )
        self.assertTrue(created_asset)
        asset_id = asset_res["asset"]["assetId"]
        rev = asset_res["modelRevision"]
        topo_before = self.assets.inspect_asset_topology(model_id, asset_id, summary_only=True)

        # Warm CompositionEngine cache
        opts = GenerationOptions(resolution="low", enabled_components=("head",))
        model_before = self.loader.load(model_id)
        gen_before = self.engine.generate(model_before, model_before.default_values(), opts)
        cache_keys_before = list(self.engine._cache.keys())

        # Execute full semantic region CRUD + reparent + reorder + delete
        _, c1 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {"expectedModelRevision": rev, "regionId": "r_root", "name": "Root", "parentRegionId": None, "order": 0},
        )
        _, c2 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions",
            {"expectedModelRevision": c1["modelRevision"], "regionId": "r_child", "name": "Child", "parentRegionId": "r_root", "order": 0},
        )
        _, u1 = self.router.handle_patch(
            f"/api/models/{model_id}/semantic-regions/r_child",
            {"expectedModelRevision": c2["modelRevision"], "name": "Renamed Child"},
        )
        _, rp1 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/r_child/reparent",
            {"expectedModelRevision": u1["modelRevision"], "parentRegionId": None},
        )
        _, ro1 = self.router.handle_post(
            f"/api/models/{model_id}/semantic-regions/reorder",
            {"expectedModelRevision": rp1["modelRevision"], "parentRegionId": None, "regionIds": ["r_child", "r_root"]},
        )
        _, dl1 = self.router.handle_delete(
            f"/api/models/{model_id}/semantic-regions/r_child",
            {"expectedModelRevision": ro1["modelRevision"]},
        )
        final_rev = dl1["modelRevision"]

        # Verify geometryConfigRevision, procedural cache (100% hit), & mesh positions untouched
        model_after = self.loader.load(model_id)
        self.assertEqual(model_after.geometry_config_revision, geom_rev_0)
        self.assertEqual(dl1["geometryConfigRevision"], geom_rev_0)
        gen_after = self.engine.generate(model_after, model_after.default_values(), opts)
        self.assertEqual(list(self.engine._cache.keys()), cache_keys_before)
        self.assertIn("head", gen_after.cache_hits)
        self.assertEqual(
            gen_before.components["head"].meshes["bust"].positions,
            gen_after.components["head"].meshes["bust"].positions,
        )

        # Verify imported asset blob & canonical topology identities untouched
        topo_after = self.assets.inspect_asset_topology(model_id, asset_id, summary_only=True)
        self.assertEqual(topo_before["assetId"], topo_after["assetId"])
        self.assertEqual(topo_before["contentSha256"], topo_after["contentSha256"])
        self.assertEqual(topo_before["counts"], topo_after["counts"])

        # 24. Existing draft validation, parameter creation, & cloning work seamlessly
        val_report = self.validator.validate_model(model_id, include_geometry=False)
        self.assertEqual(val_report["status"], "valid")

        st_p, p_res = self.router.handle_post(
            f"/api/models/{model_id}/parameters",
            {
                "expectedModelRevision": final_rev,
                "parameter": {
                    "id": "customRegionParam",
                    "type": "float",
                    "label": "Custom Param",
                    "category": "cranium",
                    "scope": "component",
                    "component": "head",
                    "default": 0.0,
                    "min": -1.0,
                    "max": 1.0,
                    "step": 0.1,
                },
            },
        )
        self.assertEqual(st_p, HTTPStatus.CREATED)
        # Semantic region survived unrelated parameter transaction!
        _, reg_after_param = self.router.handle_get(f"/api/models/{model_id}/semantic-regions")
        self.assertEqual([r["regionId"] for r in reg_after_param["regions"]], ["r_root"])

    # 23: Synthetic non-human plugin compatibility
    def test_23_synthetic_non_human_plugin_compatibility(self) -> None:
        custom_models = self.data_dir / "custom_models"
        _write_synthetic_mech_model(custom_models, "mech_unit")
        reg = PluginRegistry()
        reg.register_family(_SyntheticMechFamily())
        stack = _build_stack(self.data_dir / "mech_data", custom_models, registry=reg)
        router: APIRouter = stack["router"]

        st_c, draft = router.handle_post(
            "/api/models/mech_unit/drafts",
            {"name": "Mech Draft"},
        )
        self.assertEqual(st_c, HTTPStatus.CREATED)
        mid = draft["modelId"]
        rev = draft["modelRevision"]

        st1, r1 = router.handle_post(
            f"/api/models/{mid}/semantic-regions",
            {"expectedModelRevision": rev, "regionId": "mech_torso", "name": "Torso Housing", "parentRegionId": None, "order": 0},
        )
        self.assertEqual(st1, HTTPStatus.CREATED)
        st2, r2 = router.handle_post(
            f"/api/models/{mid}/semantic-regions",
            {"expectedModelRevision": r1["modelRevision"], "regionId": "left_servo", "name": "Left Servo", "parentRegionId": "mech_torso", "order": 0},
        )
        self.assertEqual(st2, HTTPStatus.CREATED)
        st3, r3 = router.handle_patch(
            f"/api/models/{mid}/semantic-regions/left_servo",
            {"expectedModelRevision": r2["modelRevision"], "name": "Port Servo"},
        )
        self.assertEqual(st3, HTTPStatus.OK)
        st4, r4 = router.handle_delete(
            f"/api/models/{mid}/semantic-regions/left_servo",
            {"expectedModelRevision": r3["modelRevision"]},
        )
        self.assertEqual(st4, HTTPStatus.OK)
        self.assertEqual([r["regionId"] for r in r4["regions"]], ["mech_torso"])

        val_st, val_body = router.handle_get(
            f"/api/models/{mid}/validate", {"includeGeometry": ["true"]}
        )
        self.assertEqual(val_st, HTTPStatus.OK)
        self.assertEqual(val_body["status"], "valid")


if __name__ == "__main__":
    unittest.main()
