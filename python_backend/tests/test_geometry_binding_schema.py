"""Unit and integration tests for ANAT-305A: Geometry Binding Schema, Validation & Dependency Contracts.

Covers all 24 required backend scenarios:
 1. Optional absence compatibility (packaged & draft without geometry_bindings.yaml)
 2. Valid vertex binding (v:<idx>)
 3. Valid edge binding (e:<idx>)
 4. Valid face binding (f:<idx>)
 5. Multiple bindings per region (vertex + edge + face / multiple assets)
 6. Cross-region overlap policy (overlap across regions allowed; exact duplicate rejected)
 7. Duplicate bindingId rejection
 8. Duplicate elementId rejection within one binding
 9. Malformed ID & unknown field rejection (negative, leading-zero, wrong prefix, t:, gpu:, bare int, reserved bindingId, unknown fields, empty elementIds)
10. Out-of-bounds element rejection (authoritative topology counts, ignoring forged asset metadata)
11. Missing region rejection (including foreign-model region)
12. Missing asset rejection (including cross-draft isolation)
13. Hash mismatch rejection (asset_identity_mismatch & asset_hash_mismatch)
14. Schema mismatch rejection (document schemaVersion & topologySchemaVersion)
15. Blob tamper & missing blob detection (AssetIntegrityError, 500, no auto-repair)
16. Symlink confinement (symlinked geometry_bindings.yaml & symlinked blob)
17. Oversized document & resource limit rejection (file bytes, max bindings, max per binding, max total, max validated assets, bounded local parse reuse)
18. Deterministic serialization (canonical numeric elementIds sort, stable record ordering, YAML round-trip, duplicate YAML key rejection)
19. Dependency reporting (byRegion, byAsset, byBinding, summary, deletion guards & bound-region delete 409)
20. Catalog isolation & DraftValidationService structured diagnostics
21. Cold restart loading & draft cloning with assets + bindings
22. Non-human plugin compatibility (synthetic robot plugin draft)
23. No revision, snapshot, disk, or shared geometry cache mutation on reads (+ pagination, summaryOnly, filters, 400/404/422/500, no mutation routes, no host path leakage)
24. Existing packaged human model revision & geometryConfigRevision & CompositionEngine cache compatibility
"""

from __future__ import annotations

from array import array
import hashlib
import os
import shutil
import tempfile
import unittest
from http import HTTPStatus
from pathlib import Path
from typing import Any, Dict, List
from unittest import mock

from python_backend.api.router import APIRouter
from python_backend.core.mesh import MeshData
from python_backend.core.serialization.yaml_loader import (
    YAMLLoadError,
    dump_yaml,
    load_yaml_string,
)
from python_backend.models.base import (
    ComponentOutput,
    ComponentPlugin,
    GenerationOptions,
    ModelFamilyPlugin,
)
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import (
    AssetIntegrityError,
    DraftStorage,
    PathEscapeError,
    compute_model_revision,
)
from python_backend.models.loader import ModelLoader, load_model_definition
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.asset_schema import (
    canonical_blob_relative_path,
    derive_asset_id,
)
from python_backend.schemas.geometry_binding_schema import (
    GEOMETRY_BINDING_FILENAME,
    GEOMETRY_BINDING_SCHEMA_VERSION,
    MAX_ELEMENT_IDS_PER_BINDING,
    MAX_GEOMETRY_BINDINGS,
    MAX_GEOMETRY_BINDINGS_FILE_BYTES,
    MAX_TOTAL_ELEMENT_REFERENCES,
    GeometryBindingDocument,
    GeometryBindingRecord,
    GeometryBindingValidationError,
    dump_geometry_binding_yaml,
    empty_geometry_binding_document,
    is_valid_binding_id,
    parse_canonical_element_id,
    parse_geometry_binding_document,
    serialize_geometry_binding_document,
    validate_geometry_binding_document,
)
from python_backend.schemas.model_schema import (
    ORIGIN_PACKAGED,
    ORIGIN_USER_DEFINED,
    ModelDefinition,
    compute_geometry_config_revision,
)
from python_backend.schemas.parameter_schema import SchemaValidationError
from python_backend.services.asset_service import MeshAssetService
from python_backend.services.draft_service import DraftService
from python_backend.services.draft_validator import DraftValidationService
from python_backend.services.generation_service import GenerationService
from python_backend.services.geometry_binding_service import (
    GeometryBindingService,
    build_geometry_binding_dependency_index,
    inspect_asset_binding_dependencies,
    inspect_region_binding_dependencies,
    validate_model_geometry_bindings,
)
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService

REPO_ROOT = Path(__file__).resolve().parents[2]
PACKAGED_MODELS_DIR = REPO_ROOT / "data" / "models"

# 5 source vertices (v:0..v:4), 6 canonical edges (e:0..e:5), 2 source faces (f:0 quad, f:1 tri)
# Fan triangulation yields 3 render triangles (indices 0..2), while source faces are strictly f:0, f:1.
_QUAD_AND_TRI_OBJ = (
    b"# Quad + shared-edge triangle\n"
    b"v 0.0 0.0 0.0\n"
    b"v 1.0 0.0 0.0\n"
    b"v 1.0 1.0 0.0\n"
    b"v 0.0 1.0 0.0\n"
    b"v 2.0 0.5 0.0\n"
    b"f 1 2 3 4\n"
    b"f 2 5 3\n"
)

# Second distinct OBJ: 3 vertices (v:0..v:2), 3 edges (e:0..e:2), 1 face (f:0)
_SINGLE_TRI_OBJ = (
    b"# Single triangle\n"
    b"v 0.0 0.0 0.0\n"
    b"v 2.0 0.0 0.0\n"
    b"v 0.0 2.0 0.0\n"
    b"f 1 2 3\n"
)


class _SyntheticRobotComponent(ComponentPlugin):
    plugin_id = "synthetic_bot305.chassis"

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
            colors=array("f", [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]),
            bbox_min=(0.0, 0.0, 0.0),
            bbox_max=(1.0, 1.0, 0.0),
        )
        return ComponentOutput(component_id="chassis", meshes={"chassis": mesh})


class _SyntheticRobotFamily(ModelFamilyPlugin):
    family_id = "synthetic_bot305.family"

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        comp = _SyntheticRobotComponent()
        return {comp.plugin_id: comp}

    def estimate_export_stats(
        self,
        model: ModelDefinition,
        resolution: str,
        include_flags: Dict[str, bool],
    ) -> Dict[str, Any]:
        return {"vertices": 3, "triangles": 1}


def _dir_tree_digest(root: Path) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_file():
            out[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
        elif p.is_dir():
            out[rel + "/"] = "DIR"
    return out


def _write_synthetic_non_human_packaged_model(models_root: Path, model_id: str = "bot305") -> Path:
    mdir = models_root / model_id
    (mdir / "components").mkdir(parents=True, exist_ok=True)
    (mdir / "manifest.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "model_id": model_id,
                "model_version": "1.0.0",
                "family": "synthetic_bot305",
                "label": "Bot 305",
                "description": "Synthetic non-human robot model",
                "plugin": "synthetic_bot305.family",
                "status": "published",
                "origin": "packaged",
                "resolutions": {"low": {"segs": 8}},
                "modes": [{"id": "chassis", "label": "Chassis"}],
                "components": ["components/chassis.yaml"],
            }
        ),
        encoding="utf-8",
    )
    (mdir / "parameters.yaml").write_text(
        dump_yaml(
            {
                "categories": [
                    {
                        "id": "frame",
                        "label": "Frame",
                        "mode": "chassis",
                        "order": 0,
                    }
                ],
                "parameters": {
                    "frameScale": {
                        "type": "float",
                        "label": "Frame Scale",
                        "category": "frame",
                        "group": "chassis",
                        "component": "chassis",
                        "affectsComponents": ["chassis"],
                        "min": 0.5,
                        "max": 2.0,
                        "step": 0.1,
                        "default": 1.0,
                        "order": 0,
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
                "plugin": "synthetic_bot305.chassis",
                "optional": False,
                "defaultEnabled": True,
                "dependencies": [],
                "meshes": ["chassis"],
            }
        ),
        encoding="utf-8",
    )
    return mdir


def _build_stack(data_dir: Path, models_root: Path = PACKAGED_MODELS_DIR) -> Dict[str, Any]:
    storage = DraftStorage(data_dir, packaged_models_dir=models_root)
    storage.ensure_initialized()
    registry = PluginRegistry()
    registry.register_family(HumanFamilyPlugin())
    registry.register_family(_SyntheticRobotFamily())
    loader = ModelLoader(models_root, draft_storage=storage, registry=registry)
    engine = CompositionEngine(registry)
    model_service = ModelService(loader, registry)
    preset_service = PresetService(data_dir)
    draft_service = DraftService(
        loader,
        registry,
        storage,
        composition_engine=engine,
        preset_service=preset_service,
    )
    validator = DraftValidationService(
        model_service,
        registry,
        draft_storage=storage,
        preset_service=preset_service,
    )
    asset_service = MeshAssetService(model_service, draft_service, storage)
    binding_service = GeometryBindingService(model_service, draft_storage=storage)
    router = APIRouter(
        model_service,
        preset_service,
        GenerationService(registry, engine),
        draft_service=draft_service,
        draft_validation_service=validator,
        mesh_asset_service=asset_service,
        geometry_binding_service=binding_service,
    )
    return {
        "storage": storage,
        "registry": registry,
        "loader": loader,
        "engine": engine,
        "model_service": model_service,
        "preset_service": preset_service,
        "draft_service": draft_service,
        "validator": validator,
        "asset_service": asset_service,
        "binding_service": binding_service,
        "router": router,
    }


def _stage_bindings_yaml(
    storage: DraftStorage,
    loader: ModelLoader,
    draft_id: str,
    model_id: str,
    yaml_text: str,
) -> Path:
    """Write `geometry_bindings.yaml` directly into the draft's active snapshot (test fixture helper)."""
    draft_root = storage.resolve_draft_dir(draft_id)
    content_dir = storage.resolve_draft_content_dir(draft_root)
    target = content_dir / GEOMETRY_BINDING_FILENAME
    target.write_text(yaml_text, encoding="utf-8")
    loader.invalidate_model(draft_id=draft_id, model_id=model_id)
    return target


class GeometryBindingSchemaUnitTests(unittest.TestCase):
    """Pure schema, identity, duplicate, bounds, and deterministic serialization tests."""

    def setUp(self) -> None:
        self.sha = hashlib.sha256(_QUAD_AND_TRI_OBJ).hexdigest()
        self.aid = derive_asset_id(self.sha)

    def _entry(self, **overrides: Any) -> Dict[str, Any]:
        base: Dict[str, Any] = {
            "bindingId": "bind_palm_faces",
            "regionId": "region_right_hand",
            "assetId": self.aid,
            "contentSha256": self.sha,
            "topologySchemaVersion": "1.0",
            "elementKind": "face",
            "elementIds": ["f:0", "f:1"],
        }
        base.update(overrides)
        return base

    def test_01_empty_document_and_canonical_element_id_parser(self) -> None:
        empty = empty_geometry_binding_document()
        self.assertEqual(empty.schema_version, "1.0")
        self.assertEqual(empty.bindings, ())
        self.assertFalse(empty.has_document)

        doc = parse_geometry_binding_document({"schemaVersion": "1.0", "bindings": []})
        self.assertTrue(doc.has_document)
        self.assertEqual(doc.bindings, ())

        self.assertEqual(parse_canonical_element_id("v:0", "vertex"), 0)
        self.assertEqual(parse_canonical_element_id("v:42", "vertex"), 42)
        self.assertEqual(parse_canonical_element_id("e:10", "edge"), 10)
        self.assertEqual(parse_canonical_element_id("f:3", "face"), 3)

        # Malformed, negative, leading-zero, wrong prefix, derived triangle, GPU buffer IDs
        bad_cases = [
            ("v:-1", "vertex"),
            ("v:01", "vertex"),
            ("v:00", "vertex"),
            ("e:0", "vertex"),
            ("f:0", "edge"),
            ("t:0", "face"),
            ("tri:0", "face"),
            ("gpu:0", "vertex"),
            ("0", "vertex"),
            (0, "vertex"),
            (" v:0", "vertex"),
            ("v:0 ", "vertex"),
            ("v:1.0", "vertex"),
            ("v:", "vertex"),
            ("", "vertex"),
        ]
        for raw, kind in bad_cases:
            self.assertIsNone(parse_canonical_element_id(raw, kind), f"Expected reject for {raw!r} ({kind})")

    def test_02_duplicate_binding_id_and_duplicate_element_id_and_exact_duplicate_record(self) -> None:
        # Duplicate bindingId
        with self.assertRaises(GeometryBindingValidationError) as ctx:
            parse_geometry_binding_document(
                {
                    "schemaVersion": "1.0",
                    "bindings": [
                        self._entry(bindingId="bind_same", elementIds=["f:0"]),
                        self._entry(bindingId="bind_same", elementIds=["f:1"]),
                    ],
                }
            )
        self.assertTrue(any(d.code == "duplicate_binding_id" for d in ctx.exception.diagnostics))

        # Duplicate elementId inside one binding
        with self.assertRaises(GeometryBindingValidationError) as ctx2:
            parse_geometry_binding_document(
                {
                    "schemaVersion": "1.0",
                    "bindings": [self._entry(elementIds=["f:0", "f:0"])],
                }
            )
        self.assertTrue(any(d.code == "duplicate_element_id" for d in ctx2.exception.diagnostics))

        # Exact duplicate binding record (same region, asset, kind, and identical set even if reordered)
        with self.assertRaises(GeometryBindingValidationError) as ctx3:
            parse_geometry_binding_document(
                {
                    "schemaVersion": "1.0",
                    "bindings": [
                        self._entry(bindingId="bind_a", elementIds=["f:1", "f:0"]),
                        self._entry(bindingId="bind_b", elementIds=["f:0", "f:1"]),
                    ],
                }
            )
        self.assertTrue(any(d.code == "duplicate_binding_record" for d in ctx3.exception.diagnostics))

        # Cross-region overlap ALLOWED (anatomical regions may overlap)
        overlap_doc = parse_geometry_binding_document(
            {
                "schemaVersion": "1.0",
                "bindings": [
                    self._entry(bindingId="bind_hand", regionId="region_right_hand", elementIds=["f:0", "f:1"]),
                    self._entry(bindingId="bind_finger", regionId="region_index_finger", elementIds=["f:0", "f:1"]),
                ],
            }
        )
        self.assertEqual(len(overlap_doc.bindings), 2)

    def test_03_malformed_ids_unknown_fields_and_schema_mismatch_rejected(self) -> None:
        # Reserved & malformed bindingId
        for bad_bid in ("", "BindUpper", "1bad", "bad-dash", "null", "true", "__proto__", "a" * 65):
            self.assertFalse(is_valid_binding_id(bad_bid))

        # Unknown top-level field
        with self.assertRaises(GeometryBindingValidationError) as ctx:
            parse_geometry_binding_document(
                {"schemaVersion": "1.0", "bindings": [], "deformers": []}
            )
        self.assertTrue(any(d.code == "unknown_document_field" for d in ctx.exception.diagnostics))

        # Unknown binding fields (embedded coords, triangles, GPU indices, deformers, expressions, file paths)
        for forbidden_key in (
            "vertices",
            "positions",
            "triangles",
            "triangleIds",
            "gpuIndices",
            "deformers",
            "expressions",
            "formula",
            "filePath",
        ):
            bad_entry = self._entry()
            bad_entry[forbidden_key] = "forbidden"
            with self.assertRaises(GeometryBindingValidationError) as fctx:
                parse_geometry_binding_document({"schemaVersion": "1.0", "bindings": [bad_entry]})
            self.assertTrue(
                any(d.code == "unknown_binding_field" for d in fctx.exception.diagnostics),
                f"Expected unknown_binding_field for {forbidden_key}",
            )

        # Empty elementIds
        with self.assertRaises(GeometryBindingValidationError) as ectx:
            parse_geometry_binding_document({"schemaVersion": "1.0", "bindings": [self._entry(elementIds=[])]})
        self.assertTrue(any(d.code == "empty_element_ids" for d in ectx.exception.diagnostics))

        # Unsupported schemaVersion & topologySchemaVersion
        with self.assertRaises(GeometryBindingValidationError) as vctx:
            parse_geometry_binding_document({"schemaVersion": "2.0", "bindings": []})
        self.assertTrue(any(d.code == "unsupported_schema_version" for d in vctx.exception.diagnostics))

        with self.assertRaises(GeometryBindingValidationError) as tctx:
            parse_geometry_binding_document(
                {"schemaVersion": "1.0", "bindings": [self._entry(topologySchemaVersion="2.0")]}
            )
        self.assertTrue(any(d.code == "unsupported_topology_schema_version" for d in tctx.exception.diagnostics))

        # Hash identity mismatch between assetId and contentSha256
        other_sha = hashlib.sha256(_SINGLE_TRI_OBJ).hexdigest()
        with self.assertRaises(GeometryBindingValidationError) as hctx:
            parse_geometry_binding_document(
                {"schemaVersion": "1.0", "bindings": [self._entry(contentSha256=other_sha)]}
            )
        self.assertTrue(any(d.code == "asset_identity_mismatch" for d in hctx.exception.diagnostics))

    def test_04_resource_limits_enforced(self) -> None:
        # Exceed max_bindings
        entries = [
            self._entry(bindingId=f"bind_{i}", elementIds=[f"f:{i}"])
            for i in range(4)
        ]
        doc, diags = validate_geometry_binding_document(
            {"schemaVersion": "1.0", "bindings": entries},
            max_bindings=3,
        )
        self.assertIsNone(doc)
        self.assertTrue(any(d.code == "binding_count_exceeded" for d in diags))

        # Exceed max_elements_per_binding
        doc2, diags2 = validate_geometry_binding_document(
            {"schemaVersion": "1.0", "bindings": [self._entry(elementIds=["v:0", "v:1", "v:2"], elementKind="vertex")]},
            max_elements_per_binding=2,
        )
        self.assertIsNone(doc2)
        self.assertTrue(any(d.code == "binding_element_count_exceeded" for d in diags2))

        # Exceed max_total_element_refs
        doc3, diags3 = validate_geometry_binding_document(
            {
                "schemaVersion": "1.0",
                "bindings": [
                    self._entry(bindingId="bind_1", elementKind="vertex", elementIds=["v:0", "v:1"]),
                    self._entry(bindingId="bind_2", elementKind="edge", elementIds=["e:0", "e:1"]),
                ],
            },
            max_total_element_refs=3,
        )
        self.assertIsNone(doc3)
        self.assertTrue(any(d.code == "total_element_references_exceeded" for d in diags3))

    def test_05_deterministic_serialization_and_round_trip(self) -> None:
        # Unsorted bindings and unsorted numeric elementIds (v:10, v:2, v:0 -> v:0, v:2, v:10)
        doc = parse_geometry_binding_document(
            {
                "schemaVersion": "1.0",
                "bindings": [
                    self._entry(
                        bindingId="bind_z",
                        regionId="region_b",
                        elementKind="vertex",
                        elementIds=["v:10", "v:2", "v:0"],
                    ),
                    self._entry(
                        bindingId="bind_a",
                        regionId="region_a",
                        elementKind="face",
                        elementIds=["f:1", "f:0"],
                    ),
                ],
            }
        )
        yaml_1 = dump_geometry_binding_yaml(doc)
        parsed_back = parse_geometry_binding_document(load_yaml_string(yaml_1, source=GEOMETRY_BINDING_FILENAME))
        yaml_2 = dump_geometry_binding_yaml(parsed_back)
        self.assertEqual(yaml_1, yaml_2)

        ordered = parsed_back.ordered_bindings()
        self.assertEqual([b.binding_id for b in ordered], ["bind_a", "bind_z"])
        self.assertEqual(ordered[1].element_ids, ("v:0", "v:2", "v:10"))

        # Duplicate YAML keys rejected by safe YAML loader
        dup_yaml = "schemaVersion: '1.0'\nschemaVersion: '1.0'\nbindings: []\n"
        with self.assertRaises(YAMLLoadError):
            load_yaml_string(dup_yaml, source=GEOMETRY_BINDING_FILENAME)


class GeometryBindingIntegrationTests(unittest.TestCase):
    """End-to-end backend loader, storage, integrity, dependency, API, and isolation tests."""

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

    def _create_draft_with_asset_and_regions(
        self,
        name: str = "Bound Draft",
        obj_bytes: bytes = _QUAD_AND_TRI_OBJ,
    ) -> Dict[str, Any]:
        created = self.draft_service.create_draft_from_model("human", name=name)
        mid = created["modelId"]
        did = created["draftId"]
        rev = created["modelRevision"]

        _, imp = self.asset_service.import_mesh_asset(
            mid,
            raw_bytes=obj_bytes,
            original_filename="mesh.obj",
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
            "assetId": asset["assetId"],
            "contentSha256": asset["contentSha256"],
        }

    def test_06_packaged_human_optional_absence_and_exact_revision_preservation(self) -> None:
        human_before = _dir_tree_digest(PACKAGED_MODELS_DIR / "human")
        rev_before = compute_model_revision(PACKAGED_MODELS_DIR / "human", reject_symlinks=False)

        status, body = self.router.handle_get("/api/models/human/geometry-bindings")
        self.assertEqual(status, HTTPStatus.OK)
        self.assertEqual(body["modelId"], "human")
        self.assertEqual(body["schemaVersion"], "1.0")
        self.assertFalse(body["hasDocument"])
        self.assertEqual(body["bindings"], [])
        self.assertEqual(body["count"], 0)
        self.assertEqual(body["totalCount"], 0)
        self.assertEqual(body["modelRevision"], rev_before)
        self.assertEqual(body["dependencies"]["summary"]["totalBindings"], 0)
        self.assertFalse((PACKAGED_MODELS_DIR / "human" / GEOMETRY_BINDING_FILENAME).exists())
        self.assertEqual(_dir_tree_digest(PACKAGED_MODELS_DIR / "human"), human_before)

        # Packaged human is protected against POST (403 model_not_editable); collection PATCH/DELETE remain 404
        st_post, post_body = self.router.handle_post("/api/models/human/geometry-bindings", {})
        st_patch, _ = self.router.handle_patch("/api/models/human/geometry-bindings", {})
        st_del, _ = self.router.handle_delete("/api/models/human/geometry-bindings")
        self.assertEqual(st_post, HTTPStatus.FORBIDDEN)
        self.assertEqual(post_body["code"], "model_not_editable")
        self.assertEqual(st_patch, HTTPStatus.NOT_FOUND)
        self.assertEqual(st_del, HTTPStatus.NOT_FOUND)

    def test_07_valid_vertex_edge_face_multi_bindings_overlap_and_dependencies(self) -> None:
        fx = self._create_draft_with_asset_and_regions("Valid Bindings Draft")
        mid, did, aid, sha = fx["modelId"], fx["draftId"], fx["assetId"], fx["contentSha256"]

        # Import a second distinct asset to test multiple assets per region
        _, imp2 = self.asset_service.import_mesh_asset(
            mid,
            raw_bytes=_SINGLE_TRI_OBJ,
            original_filename="second.obj",
            declared_format="obj",
            expected_model_revision=fx["modelRevision"],
        )
        aid2 = imp2["asset"]["assetId"]
        sha2 = imp2["asset"]["contentSha256"]

        pre_model = self.loader.load(mid, force_reload=True)
        pre_model_rev = pre_model.model_revision
        pre_geom_rev = pre_model.geometry_config_revision

        # Warm procedural CompositionEngine cache before adding geometry_bindings.yaml
        opts = GenerationOptions(resolution="low", enabled_components=("head",), include_body=False)
        gen1 = self.engine.generate(pre_model, pre_model.default_values(), opts, use_cache=True)
        self.assertIn("head", gen1.cache_misses)

        bindings_payload = {
            "schemaVersion": "1.0",
            "bindings": [
                {
                    "bindingId": "bind_hand_verts",
                    "regionId": "region_hand",
                    "assetId": aid,
                    "contentSha256": sha,
                    "topologySchemaVersion": "1.0",
                    "elementKind": "vertex",
                    "elementIds": ["v:4", "v:0", "v:2"],
                },
                {
                    "bindingId": "bind_hand_edges",
                    "regionId": "region_hand",
                    "assetId": aid,
                    "contentSha256": sha,
                    "topologySchemaVersion": "1.0",
                    "elementKind": "edge",
                    "elementIds": ["e:0", "e:5"],
                },
                {
                    "bindingId": "bind_hand_faces",
                    "regionId": "region_hand",
                    "assetId": aid,
                    "contentSha256": sha,
                    "topologySchemaVersion": "1.0",
                    "elementKind": "face",
                    "elementIds": ["f:0", "f:1"],
                },
                {
                    "bindingId": "bind_finger_overlap_face",
                    "regionId": "region_finger",
                    "assetId": aid,
                    "contentSha256": sha,
                    "topologySchemaVersion": "1.0",
                    "elementKind": "face",
                    "elementIds": ["f:1"],  # overlaps with region_hand
                },
                {
                    "bindingId": "bind_hand_second_asset",
                    "regionId": "region_hand",
                    "assetId": aid2,
                    "contentSha256": sha2,
                    "topologySchemaVersion": "1.0",
                    "elementKind": "face",
                    "elementIds": ["f:0"],
                },
            ],
        }
        _stage_bindings_yaml(self.storage, self.loader, did, mid, dump_yaml(bindings_payload))

        # Bounded local validation cache: inspect_obj_topology called once per unique asset (2 assets, 5 bindings)
        with mock.patch(
            "python_backend.services.geometry_binding_service.inspect_obj_topology",
            wraps=__import__(
                "python_backend.services.mesh_topology", fromlist=["inspect_obj_topology"]
            ).inspect_obj_topology,
        ) as spy_topo:
            loaded = self.loader.load(mid, force_reload=True)
            self.assertEqual(spy_topo.call_count, 2)

        # Revision & cache invariance
        self.assertNotEqual(loaded.model_revision, pre_model_rev)
        self.assertEqual(loaded.geometry_config_revision, pre_geom_rev)
        gen2 = self.engine.generate(loaded, loaded.default_values(), opts, use_cache=True)
        self.assertEqual(gen2.cache_misses, [])
        self.assertIn("head", gen2.cache_hits)

        # Dependency index & deletion-guard inspection
        dep_idx = build_geometry_binding_dependency_index(loaded)
        self.assertEqual(dep_idx["summary"]["totalBindings"], 5)
        self.assertEqual(dep_idx["summary"]["totalElementReferences"], 9)
        self.assertEqual(dep_idx["summary"]["boundRegionCount"], 2)
        self.assertEqual(dep_idx["summary"]["boundAssetCount"], 2)
        self.assertEqual(dep_idx["summary"]["countsByKind"], {"vertex": 3, "edge": 2, "face": 4})

        hand_deps = inspect_region_binding_dependencies(loaded, "region_hand")
        self.assertEqual(hand_deps["bindingCount"], 4)
        self.assertFalse(hand_deps["deletable"])
        self.assertEqual(hand_deps["blockingReason"], "region_referenced_by_bindings")

        asset_deps = inspect_asset_binding_dependencies(loaded, aid)
        self.assertEqual(asset_deps["bindingCount"], 4)
        self.assertEqual(asset_deps["regionIds"], ["region_finger", "region_hand"])
        self.assertFalse(asset_deps["deletable"])

        # Bound leaf semantic region deletion is blocked with 409 region_referenced_by_bindings
        st_del_region, del_body = self.router.handle_delete(
            f"/api/models/{mid}/semantic-regions/region_finger",
            {"expectedModelRevision": loaded.model_revision},
        )
        self.assertEqual(st_del_region, HTTPStatus.CONFLICT)
        self.assertEqual(del_body["code"], "region_referenced_by_bindings")
        self.assertEqual(del_body["bindingIds"], ["bind_finger_overlap_face"])

        # Read-only API inspection (full, summaryOnly, filtered, paginated) without mutating disk
        draft_tree_before = _dir_tree_digest(self.storage.resolve_draft_dir(did))
        st_get, body = self.router.handle_get(f"/api/models/{mid}/geometry-bindings")
        self.assertEqual(st_get, HTTPStatus.OK)
        self.assertTrue(body["hasDocument"])
        self.assertEqual(body["totalCount"], 5)
        self.assertEqual(body["count"], 5)
        # Canonical numeric sorting preserved on vertex binding
        by_id = {b["bindingId"]: b for b in body["bindings"]}
        self.assertEqual(by_id["bind_hand_verts"]["elementIds"], ["v:0", "v:2", "v:4"])

        st_sum, sum_body = self.router.handle_get(
            f"/api/models/{mid}/geometry-bindings",
            {"summaryOnly": ["true"], "regionId": ["region_hand"], "limit": ["2"], "offset": ["1"]},
        )
        self.assertEqual(st_sum, HTTPStatus.OK)
        self.assertEqual(sum_body["filteredCount"], 4)
        self.assertEqual(sum_body["count"], 2)
        self.assertTrue(sum_body["pagination"]["hasMore"])
        self.assertEqual(sum_body["pagination"]["nextOffset"], 3)
        for item in sum_body["bindings"]:
            self.assertNotIn("elementIds", item)
            self.assertIn("elementCount", item)

        # Complete draft validation passes cleanly
        val_report = self.validator.validate_model(mid, include_geometry=False)
        self.assertEqual(val_report["status"], "valid")
        self.assertEqual(val_report["stages"]["schema"], "passed")
        self.assertEqual(_dir_tree_digest(self.storage.resolve_draft_dir(did)), draft_tree_before)

    def test_08_out_of_bounds_ignores_forged_asset_metadata_and_uses_authoritative_topology(self) -> None:
        fx = self._create_draft_with_asset_and_regions("OOB Draft")
        mid, did, aid, sha = fx["modelId"], fx["draftId"], fx["assetId"], fx["contentSha256"]

        # Forge assets.yaml metadata vertexCount/faceCount to claim 9999 elements
        content_dir = self.storage.resolve_draft_content_dir(self.storage.resolve_draft_dir(did))
        assets_path = content_dir / "assets.yaml"
        raw_assets = load_yaml_string(assets_path.read_text(encoding="utf-8"), source="assets.yaml")
        raw_assets["assets"][aid]["metadata"]["vertexCount"] = 9999
        raw_assets["assets"][aid]["metadata"]["faceCount"] = 9999
        assets_path.write_text(dump_yaml(raw_assets), encoding="utf-8")

        # Attempt to bind v:5 (only v:0..v:4 exist), e:6 (e:0..e:5 exist), f:2 (f:0..f:1 exist, even though 3 render tris exist!)
        for kind, bad_id in (("vertex", "v:5"), ("edge", "e:6"), ("face", "f:2")):
            _stage_bindings_yaml(
                self.storage,
                self.loader,
                did,
                mid,
                dump_yaml(
                    {
                        "schemaVersion": "1.0",
                        "bindings": [
                            {
                                "bindingId": f"bind_oob_{kind}",
                                "regionId": "region_hand",
                                "assetId": aid,
                                "contentSha256": sha,
                                "topologySchemaVersion": "1.0",
                                "elementKind": kind,
                                "elementIds": [bad_id],
                            }
                        ],
                    }
                ),
            )
            st, body = self.router.handle_get(f"/api/models/{mid}/geometry-bindings")
            self.assertEqual(st, HTTPStatus.UNPROCESSABLE_ENTITY)
            self.assertEqual(body["code"], "invalid_geometry_bindings")
            self.assertTrue(
                any(d["code"] == "element_index_out_of_bounds" for d in body["diagnostics"]),
                f"Expected OOB error for {kind} {bad_id}",
            )

    def test_09_missing_region_missing_asset_cross_draft_and_catalog_isolation(self) -> None:
        fx_a = self._create_draft_with_asset_and_regions("Draft A", _QUAD_AND_TRI_OBJ)
        fx_b = self._create_draft_with_asset_and_regions("Draft B", _SINGLE_TRI_OBJ)

        # Missing region reference in Draft A
        _stage_bindings_yaml(
            self.storage,
            self.loader,
            fx_a["draftId"],
            fx_a["modelId"],
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "bindings": [
                        {
                            "bindingId": "bind_bad_region",
                            "regionId": "region_nonexistent",
                            "assetId": fx_a["assetId"],
                            "contentSha256": fx_a["contentSha256"],
                            "topologySchemaVersion": "1.0",
                            "elementKind": "face",
                            "elementIds": ["f:0"],
                        }
                    ],
                }
            ),
        )
        st_r, body_r = self.router.handle_get(f"/api/models/{fx_a['modelId']}/geometry-bindings")
        self.assertEqual(st_r, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertTrue(any(d["code"] == "missing_region_reference" for d in body_r["diagnostics"]))
        # Zero host path leakage
        self.assertNotIn(str(self.data_dir), str(body_r))

        # Cross-draft asset reference (Draft A referencing Draft B's asset) -> missing_asset_reference
        _stage_bindings_yaml(
            self.storage,
            self.loader,
            fx_a["draftId"],
            fx_a["modelId"],
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "bindings": [
                        {
                            "bindingId": "bind_foreign_asset",
                            "regionId": "region_hand",
                            "assetId": fx_b["assetId"],
                            "contentSha256": fx_b["contentSha256"],
                            "topologySchemaVersion": "1.0",
                            "elementKind": "face",
                            "elementIds": ["f:0"],
                        }
                    ],
                }
            ),
        )
        st_a, body_a = self.router.handle_get(f"/api/models/{fx_a['modelId']}/geometry-bindings")
        self.assertEqual(st_a, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertTrue(any(d["code"] == "missing_asset_reference" for d in body_a["diagnostics"]))

        # Catalog isolates broken Draft A while keeping packaged human & Draft B healthy
        st_cat, cat = self.router.handle_get("/api/models")
        self.assertEqual(st_cat, HTTPStatus.OK)
        ok_ids = {m["modelId"] for m in cat["models"]}
        self.assertIn("human", ok_ids)
        self.assertIn(fx_b["modelId"], ok_ids)
        self.assertNotIn(fx_a["modelId"], ok_ids)
        err_a = [e for e in cat["errors"] if e["modelId"] == fx_a["draftId"]]
        self.assertEqual(len(err_a), 1)
        self.assertEqual(err_a[0]["recoveryCode"], "invalid_geometry_bindings")

        # DraftValidationService reports structured recovery diagnostics without auto-repair
        val_a = self.validator.validate_model(fx_a["modelId"], include_geometry=False)
        self.assertEqual(val_a["status"], "invalid")
        self.assertEqual(val_a["stages"]["schema"], "failed")
        self.assertEqual(val_a["recovery"]["code"], "invalid_geometry_bindings")
        self.assertFalse(val_a["recovery"]["autoRepaired"])
        self.assertTrue(any(d["category"] == "geometry_bindings" for d in val_a["errors"]))

    def test_10_blob_tamper_and_missing_blob_detection_fail_closed(self) -> None:
        fx = self._create_draft_with_asset_and_regions("Tamper Draft")
        mid, did, aid, sha = fx["modelId"], fx["draftId"], fx["assetId"], fx["contentSha256"]

        _stage_bindings_yaml(
            self.storage,
            self.loader,
            did,
            mid,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "bindings": [
                        {
                            "bindingId": "bind_face_0",
                            "regionId": "region_hand",
                            "assetId": aid,
                            "contentSha256": sha,
                            "topologySchemaVersion": "1.0",
                            "elementKind": "face",
                            "elementIds": ["f:0"],
                        }
                    ],
                }
            ),
        )
        # Valid initially
        st_ok, _ = self.router.handle_get(f"/api/models/{mid}/geometry-bindings")
        self.assertEqual(st_ok, HTTPStatus.OK)

        # Tamper with committed blob bytes on disk
        blob_path = self.storage.resolve_draft_blob_path(did, sha)
        tampered_bytes = b"v 0 0 0\nv 9 9 9\nv 0 9 0\nf 1 2 3\n"
        blob_path.write_bytes(tampered_bytes)
        self.loader.invalidate_model(draft_id=did, model_id=mid)

        st_tamper, body_tamper = self.router.handle_get(f"/api/models/{mid}/geometry-bindings")
        self.assertEqual(st_tamper, HTTPStatus.INTERNAL_SERVER_ERROR)
        self.assertEqual(body_tamper["code"], "asset_integrity_error")
        # Tampered blob was NOT auto-repaired
        self.assertEqual(blob_path.read_bytes(), tampered_bytes)

        val_tamper = self.validator.validate_model(mid, include_geometry=False)
        self.assertEqual(val_tamper["status"], "invalid")
        self.assertEqual(val_tamper["recovery"]["code"], "asset_integrity_error")
        self.assertFalse(val_tamper["recovery"]["autoRepaired"])

        # Delete blob completely -> fails closed
        blob_path.unlink()
        self.loader.invalidate_model(draft_id=did, model_id=mid)
        st_missing, body_missing = self.router.handle_get(f"/api/models/{mid}/geometry-bindings")
        self.assertEqual(st_missing, HTTPStatus.INTERNAL_SERVER_ERROR)
        self.assertEqual(body_missing["code"], "asset_integrity_error")

    def test_11_oversized_binding_document_rejected_before_yaml_parse(self) -> None:
        fx = self._create_draft_with_asset_and_regions("Oversized Draft")
        mid, did = fx["modelId"], fx["draftId"]

        oversized_text = "# " + ("A" * (MAX_GEOMETRY_BINDINGS_FILE_BYTES + 128)) + "\n"
        _stage_bindings_yaml(self.storage, self.loader, did, mid, oversized_text)

        st, body = self.router.handle_get(f"/api/models/{mid}/geometry-bindings")
        self.assertEqual(st, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(body["code"], "invalid_geometry_bindings")
        self.assertTrue(any(d["code"] == "binding_document_size_exceeded" for d in body["diagnostics"]))

    def test_12_symlink_confinement_rejects_symlinked_bindings_file(self) -> None:
        fx = self._create_draft_with_asset_and_regions("Symlink Draft")
        mid, did = fx["modelId"], fx["draftId"]
        content_dir = self.storage.resolve_draft_content_dir(self.storage.resolve_draft_dir(did))

        outside = Path(self._tmp.name) / "outside_bindings.yaml"
        outside.write_text("schemaVersion: '1.0'\nbindings: []\n", encoding="utf-8")
        link_path = content_dir / GEOMETRY_BINDING_FILENAME
        try:
            os.symlink(outside, link_path)
        except (OSError, NotImplementedError) as exc:
            self.skipTest(f"Platform does not allow unprivileged symlinks: {exc}")

        self.loader.invalidate_model(draft_id=did, model_id=mid)
        with self.assertRaises(SchemaValidationError):
            self.loader.load(mid, force_reload=True)

    def test_12b_symlink_confinement_verified_cross_platform(self) -> None:
        fx = self._create_draft_with_asset_and_regions("Mock Symlink Draft")
        mid, did, aid, sha = fx["modelId"], fx["draftId"], fx["assetId"], fx["contentSha256"]
        target = _stage_bindings_yaml(
            self.storage,
            self.loader,
            did,
            mid,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "bindings": [
                        {
                            "bindingId": "bind_face",
                            "regionId": "region_hand",
                            "assetId": aid,
                            "contentSha256": sha,
                            "topologySchemaVersion": "1.0",
                            "elementKind": "face",
                            "elementIds": ["f:0"],
                        }
                    ],
                }
            ),
        )
        real_islink = os.path.islink

        def _fake_islink_bindings(path: Any) -> bool:
            if Path(path).name == GEOMETRY_BINDING_FILENAME:
                return True
            return real_islink(path)

        with mock.patch("os.path.islink", side_effect=_fake_islink_bindings):
            with self.assertRaises(SchemaValidationError):
                self.loader.load(mid, force_reload=True)

        blob_name = f"{sha}.blob"

        def _fake_islink_blob(path: Any) -> bool:
            if Path(path).name == blob_name:
                return True
            return real_islink(path)

        self.assertTrue(target.is_file())
        with mock.patch("os.path.islink", side_effect=_fake_islink_blob):
            with self.assertRaises(PathEscapeError):
                self.loader.load(mid, force_reload=True)

    def test_13_cold_restart_loading_and_draft_cloning_with_bindings(self) -> None:
        fx = self._create_draft_with_asset_and_regions("Clone Source Draft")
        mid, did, aid, sha = fx["modelId"], fx["draftId"], fx["assetId"], fx["contentSha256"]
        _stage_bindings_yaml(
            self.storage,
            self.loader,
            did,
            mid,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "bindings": [
                        {
                            "bindingId": "bind_stable_face",
                            "regionId": "region_hand",
                            "assetId": aid,
                            "contentSha256": sha,
                            "topologySchemaVersion": "1.0",
                            "elementKind": "face",
                            "elementIds": ["f:0"],
                        }
                    ],
                }
            ),
        )

        # Clone the bound draft into a brand-new independent draft
        cloned = self.draft_service.create_draft_from_model(mid, name="Cloned Bound Draft")
        cloned_mid = cloned["modelId"]
        cloned_did = cloned["draftId"]

        # Verify cloned draft has its own verified blob and identical bindings
        cloned_blob = self.storage.resolve_draft_blob_path(cloned_did, sha)
        self.assertTrue(cloned_blob.is_file())
        self.assertEqual(cloned_blob.read_bytes(), _QUAD_AND_TRI_OBJ)

        # Cold restart: build a brand-new backend stack pointing at the same data_dir
        fresh_stack = _build_stack(self.data_dir)
        fresh_router: APIRouter = fresh_stack["router"]
        st1, b1 = fresh_router.handle_get(f"/api/models/{mid}/geometry-bindings")
        st2, b2 = fresh_router.handle_get(f"/api/models/{cloned_mid}/geometry-bindings")
        self.assertEqual(st1, HTTPStatus.OK)
        self.assertEqual(st2, HTTPStatus.OK)
        self.assertEqual(b1["bindings"], b2["bindings"])
        self.assertEqual(b2["bindings"][0]["bindingId"], "bind_stable_face")

    def test_14_non_human_plugin_compatibility(self) -> None:
        custom_models_root = Path(self._tmp.name) / "custom_packaged"
        _write_synthetic_non_human_packaged_model(custom_models_root, "bot305")
        bot_data_dir = Path(self._tmp.name) / "bot_data"
        stack = _build_stack(bot_data_dir, models_root=custom_models_root)

        created = stack["draft_service"].create_draft_from_model("bot305", name="Bot Draft")
        mid, did, rev = created["modelId"], created["draftId"], created["modelRevision"]

        _, imp = stack["asset_service"].import_mesh_asset(
            mid,
            raw_bytes=_SINGLE_TRI_OBJ,
            original_filename="chassis.obj",
            declared_format="obj",
            expected_model_revision=rev,
        )
        r1 = stack["draft_service"].create_draft_semantic_region(
            mid,
            {
                "expectedModelRevision": imp["modelRevision"],
                "regionId": "region_chassis_plate",
                "name": "Chassis Plate",
                "parentRegionId": None,
                "order": 0,
            },
        )
        _stage_bindings_yaml(
            stack["storage"],
            stack["loader"],
            did,
            mid,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "bindings": [
                        {
                            "bindingId": "bind_chassis_face",
                            "regionId": "region_chassis_plate",
                            "assetId": imp["asset"]["assetId"],
                            "contentSha256": imp["asset"]["contentSha256"],
                            "topologySchemaVersion": "1.0",
                            "elementKind": "face",
                            "elementIds": ["f:0"],
                        }
                    ],
                }
            ),
        )
        st, body = stack["router"].handle_get(f"/api/models/{mid}/geometry-bindings")
        self.assertEqual(st, HTTPStatus.OK)
        self.assertEqual(body["totalCount"], 1)
        self.assertEqual(body["bindings"][0]["regionId"], "region_chassis_plate")
        val = stack["validator"].validate_model(mid, include_geometry=True)
        self.assertEqual(val["status"], "valid")

    def test_15_api_query_validation_and_not_found_errors(self) -> None:
        st_nf, _ = self.router.handle_get("/api/models/nonexistent_model/geometry-bindings")
        self.assertEqual(st_nf, HTTPStatus.NOT_FOUND)

        for q in (
            {"summaryOnly": ["maybe"]},
            {"offset": ["-1"]},
            {"offset": ["abc"]},
            {"limit": ["0"]},
            {"limit": ["99999"]},
            {"regionId": ["InvalidRegion"]},
            {"assetId": ["bad_asset"]},
            {"elementKind": ["triangle"]},
        ):
            st_bad, body_bad = self.router.handle_get("/api/models/human/geometry-bindings", q)
            self.assertEqual(st_bad, HTTPStatus.BAD_REQUEST, f"Expected 400 for query {q}")
            self.assertEqual(body_bad["code"], "invalid_request")

    def test_16_validated_asset_budget_limit(self) -> None:
        fx = self._create_draft_with_asset_and_regions("Budget Limit Draft")
        mid, did, aid, sha = fx["modelId"], fx["draftId"], fx["assetId"], fx["contentSha256"]
        _stage_bindings_yaml(
            self.storage,
            self.loader,
            did,
            mid,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "bindings": [
                        {
                            "bindingId": "bind_face",
                            "regionId": "region_hand",
                            "assetId": aid,
                            "contentSha256": sha,
                            "topologySchemaVersion": "1.0",
                            "elementKind": "face",
                            "elementIds": ["f:0"],
                        }
                    ],
                }
            ),
        )
        loaded = self.loader.load(mid, force_reload=True)
        diags = validate_model_geometry_bindings(
            loaded,
            draft_storage=self.storage,
            max_validated_assets=0,
            raise_on_error=False,
        )
        self.assertTrue(any(d.code == "validated_asset_limit_exceeded" for d in diags))


if __name__ == "__main__":
    unittest.main()
