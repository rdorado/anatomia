"""Unit and integration tests for ANAT-306A: Dynamic Parameter-to-Binding Schema, Validation & Dependency Contracts.

Covers all 24 required backend scenarios:
 1. Optional absence compatibility (packaged & draft without parameter_targets.yaml)
 2. Valid scalar target (float & integer with finite bounds + optional bounded metadata)
 3. Multiple targets per parameter (p1 -> b1, p1 -> b2)
 4. Multiple parameters per binding (p1 -> b1, p2 -> b1)
 5. Duplicate targetId rejection
 6. Duplicate active mapping rejection (while disabled targets do not conflict with active)
 7. Invalid parameter rejection (unknown parameterId & malformed syntax)
 8. Invalid binding rejection (missing binding, cross-draft, corrupt binding dependency)
 9. Deprecated parameter handling (enabled rejected with replacement hint; disabled permitted with warning; invalid lifecycle rejected)
10. Unsupported parameter type (boolean, string, enum, color, vector rejected for deformation_input)
11. Invalid numeric bounds & incompatible parameter scope rejection
12. Disabled target behavior (strict boolean check, excluded from active dependency reporting & guards)
13. Dependency index (byParameter, byBinding, byTarget, summary)
14. Parameter deletion guard (ParameterDependencyService + DELETE /parameters blocked 409)
15. Binding deletion guard (DELETE /geometry-bindings & bulk delete blocked 409 binding_referenced_by_targets)
16. Invalid target document (unknown fields, forbidden geometry/formula/elementIds/path fields, schema version, metadata limits, count limits)
17. Oversized document rejection (pre-parse > 1 MiB)
18. Symlink/path confinement (symlinked parameter_targets.yaml + cross-platform mocked check)
19. Catalog isolation & DraftValidationService structured diagnostics (invalid_parameter_targets)
20. Deterministic serialization (canonical ordering, YAML round-trip, duplicate YAML key rejection)
21. Cold restart loading & draft cloning with assets + bindings + parameter targets
22. Non-human plugin compatibility + plugin-extensible compatibility hook
23. Read-only API isolation (GET /parameter-targets pagination, summaryOnly, filters, 400/404/422, no mutation routes, no host path leakage)
24. Model revision advancement & geometryConfigRevision + CompositionEngine cache invariance
"""

from __future__ import annotations

from array import array
from dataclasses import replace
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
    DraftStorage,
    PathEscapeError,
    compute_model_revision,
)
from python_backend.models.loader import ModelLoader, load_model_definition
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.geometry_binding_schema import GEOMETRY_BINDING_FILENAME
from python_backend.schemas.model_schema import (
    ORIGIN_PACKAGED,
    ORIGIN_USER_DEFINED,
    ModelDefinition,
    compute_geometry_config_revision,
)
from python_backend.schemas.parameter_schema import ParameterDefinition, SchemaValidationError
from python_backend.schemas.parameter_target_schema import (
    DEFAULT_MAPPING_TYPE,
    MAX_PARAMETER_TARGETS,
    MAX_PARAMETER_TARGETS_FILE_BYTES,
    PARAMETER_TARGET_FILENAME,
    PARAMETER_TARGET_SCHEMA_VERSION,
    ParameterTargetDocument,
    ParameterTargetRecord,
    ParameterTargetValidationError,
    dump_parameter_target_yaml,
    empty_parameter_target_document,
    is_valid_target_id,
    parse_parameter_target_document,
    serialize_parameter_target_document,
)
from python_backend.services.asset_service import MeshAssetService
from python_backend.services.draft_service import DraftService
from python_backend.services.draft_validator import DraftValidationService
from python_backend.services.generation_service import GenerationService
from python_backend.services.geometry_binding_service import GeometryBindingService
from python_backend.services.model_service import ModelService
from python_backend.services.parameter_dependencies import ParameterDependencyService
from python_backend.services.parameter_target_service import (
    ParameterTargetService,
    build_parameter_target_dependency_index,
    inspect_binding_target_dependencies,
    inspect_parameter_target_dependencies,
    validate_model_parameter_targets,
)
from python_backend.services.preset_service import PresetService

REPO_ROOT = Path(__file__).resolve().parents[2]
PACKAGED_MODELS_DIR = REPO_ROOT / "data" / "models"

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


class _DummyCompPlugin(ComponentPlugin):
    plugin_id = "synth_mech.arm"

    def generate(
        self,
        model: ModelDefinition,
        params: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, Any],
    ) -> ComponentOutput:
        mesh = MeshData(
            positions=array("f", [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]),
            uvs=array("f", [0.0, 0.0, 1.0, 0.0, 0.0, 1.0]),
            indices=array("I", [0, 1, 2]),
        )
        mesh.finalize()
        return ComponentOutput(
            component_id="arm",
            meshes={"arm": mesh},
            attachments={},
            metadata={},
        )


class _SynthMechFamilyPlugin(ModelFamilyPlugin):
    family_id = "synth_mech"

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {"synth_mech.arm": _DummyCompPlugin()}

    def randomize_parameters(self, model: ModelDefinition, rng: Any) -> Dict[str, Any]:
        return model.default_values()


class _SynthVectorAwareMechPlugin(_SynthMechFamilyPlugin):
    """Demonstrates plugin-extensible compatibility allowing vector mappingType."""

    family_id = "synth_mech_ext"

    def get_parameter_target_compatibility(self, model: ModelDefinition) -> Dict[str, Any]:
        return {
            "mappingTypes": {
                "deformation_input": {
                    "allowedParameterTypes": ("float", "integer"),
                    "requireFiniteBounds": True,
                },
                "vector_offset": {
                    "allowedParameterTypes": ("vector",),
                    "requireFiniteBounds": False,
                },
            },
            "allowDeprecatedActiveTargets": False,
        }


def _build_stack(
    data_dir: Path,
    *,
    models_root: Path = PACKAGED_MODELS_DIR,
    extra_family_plugins: List[ModelFamilyPlugin] | None = None,
) -> Dict[str, Any]:
    registry = PluginRegistry()
    registry.register_family(HumanFamilyPlugin())
    for fam in extra_family_plugins or []:
        registry.register_family(fam)

    storage = DraftStorage(data_dir)
    loader = ModelLoader(models_root, draft_storage=storage, registry=registry)
    model_service = ModelService(loader, registry)
    preset_service = PresetService(data_dir / "presets.json")
    engine = CompositionEngine(registry, max_cache_entries=32)
    gen_service = GenerationService(registry, engine)
    draft_service = DraftService(
        loader,
        registry,
        storage,
        composition_engine=engine,
        preset_service=preset_service,
    )
    asset_service = MeshAssetService(model_service, draft_service, storage)
    binding_service = GeometryBindingService(model_service, draft_storage=storage)
    target_service = ParameterTargetService(model_service, draft_storage=storage)
    dep_service = ParameterDependencyService(model_service, preset_service)
    validator_service = DraftValidationService(model_service, registry, preset_service=preset_service)
    router = APIRouter(
        model_service=model_service,
        preset_service=preset_service,
        generation_service=gen_service,
        draft_service=draft_service,
        parameter_dependency_service=dep_service,
        draft_validation_service=validator_service,
        mesh_asset_service=asset_service,
        geometry_binding_service=binding_service,
        parameter_target_service=target_service,
    )
    return {
        "registry": registry,
        "storage": storage,
        "loader": loader,
        "models": model_service,
        "presets": preset_service,
        "engine": engine,
        "generation": gen_service,
        "drafts": draft_service,
        "assets": asset_service,
        "bindings": binding_service,
        "targets": target_service,
        "deps": dep_service,
        "validator": validator_service,
        "router": router,
    }


def _active_content_dir(storage: DraftStorage, draft_id: str) -> Path:
    return storage.resolve_draft_content_dir(storage.drafts_dir / draft_id)


def _write_targets_into_active_snapshot(
    storage: DraftStorage,
    draft_id: str,
    yaml_text: str,
) -> Path:
    """Write `parameter_targets.yaml` directly into the draft's active snapshot (test fixture helper)."""
    content_dir = _active_content_dir(storage, draft_id)
    target = content_dir / PARAMETER_TARGET_FILENAME
    target.write_text(yaml_text, encoding="utf-8")
    return target


def _dir_tree_digest(root: Path) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        if p.is_file():
            rel = p.relative_to(root).as_posix()
            out[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


class ParameterTargetSchemaUnitTests(unittest.TestCase):
    """Pure schema, identity, duplicate, limit, and serialization tests."""

    def test_01_empty_document_and_target_id_validation(self) -> None:
        empty = empty_parameter_target_document()
        self.assertFalse(empty.has_document)
        self.assertEqual(empty.schema_version, PARAMETER_TARGET_SCHEMA_VERSION)
        self.assertEqual(empty.targets, ())
        self.assertEqual(empty.to_json()["count"], 0)

        self.assertTrue(is_valid_target_id("target_hand_curl"))
        self.assertTrue(is_valid_target_id("a"))
        self.assertTrue(is_valid_target_id("t_" + "0" * 62))
        for bad in (
            "",
            "UpperStart",
            "1digit",
            "has-dash",
            "has space",
            "null",
            "none",
            "true",
            "false",
            "__proto__",
            "constructor",
            "prototype",
            "a" * 65,
            123,
            None,
        ):
            self.assertFalse(is_valid_target_id(bad), f"Expected invalid targetId: {bad!r}")

    def test_02_duplicate_target_id_and_duplicate_active_mapping(self) -> None:
        # Duplicate targetId rejected
        with self.assertRaises(ParameterTargetValidationError) as ctx:
            parse_parameter_target_document(
                {
                    "schemaVersion": "1.0",
                    "targets": [
                        {
                            "targetId": "target_dup",
                            "parameterId": "p_one",
                            "bindingId": "bind_a",
                            "mappingType": "deformation_input",
                            "enabled": True,
                        },
                        {
                            "targetId": "target_dup",
                            "parameterId": "p_two",
                            "bindingId": "bind_b",
                            "mappingType": "deformation_input",
                            "enabled": True,
                        },
                    ],
                }
            )
        self.assertTrue(any(d.code == "duplicate_target_id" for d in ctx.exception.diagnostics))

        # Exact duplicate active mapping (parameterId, bindingId, mappingType) rejected
        with self.assertRaises(ParameterTargetValidationError) as ctx2:
            parse_parameter_target_document(
                {
                    "schemaVersion": "1.0",
                    "targets": [
                        {
                            "targetId": "target_a",
                            "parameterId": "p_one",
                            "bindingId": "bind_a",
                            "mappingType": "deformation_input",
                            "enabled": True,
                        },
                        {
                            "targetId": "target_b",
                            "parameterId": "p_one",
                            "bindingId": "bind_a",
                            "mappingType": "deformation_input",
                            "enabled": True,
                        },
                    ],
                }
            )
        self.assertTrue(
            any(d.code == "duplicate_active_mapping" for d in ctx2.exception.diagnostics)
        )

        # Disabled target sharing the same triple does NOT conflict with an active target
        doc = parse_parameter_target_document(
            {
                "schemaVersion": "1.0",
                "targets": [
                    {
                        "targetId": "target_active",
                        "parameterId": "p_one",
                        "bindingId": "bind_a",
                        "mappingType": "deformation_input",
                        "enabled": True,
                    },
                    {
                        "targetId": "target_disabled",
                        "parameterId": "p_one",
                        "bindingId": "bind_a",
                        "mappingType": "deformation_input",
                        "enabled": False,
                    },
                ],
            }
        )
        self.assertEqual(len(doc.targets), 2)

    def test_03_invalid_fields_enabled_metadata_and_limits(self) -> None:
        # Unknown top-level field & unsupported schemaVersion
        with self.assertRaises(ParameterTargetValidationError) as ctx:
            parse_parameter_target_document(
                {"schemaVersion": "2.0", "targets": [], "extra": 1}
            )
        codes = {d.code for d in ctx.exception.diagnostics}
        self.assertIn("unknown_document_field", codes)
        self.assertIn("unsupported_schema_version", codes)

        # Forbidden geometry/formula/elementIds/path fields & non-bool enabled
        with self.assertRaises(ParameterTargetValidationError) as ctx2:
            parse_parameter_target_document(
                {
                    "schemaVersion": "1.0",
                    "targets": [
                        {
                            "targetId": "target_bad",
                            "parameterId": "p_one",
                            "bindingId": "bind_a",
                            "mappingType": "deformation_input",
                            "enabled": 1,  # strict bool required!
                            "elementIds": ["v:0"],
                            "formula": "x * 2",
                            "matrix": [1, 0, 0, 1],
                        }
                    ],
                }
            )
        codes2 = {d.code for d in ctx2.exception.diagnostics}
        self.assertIn("invalid_enabled_value", codes2)
        self.assertIn("unknown_target_field", codes2)

        # Forbidden metadata keys, nested metadata, control/BiDi chars, oversized metadata
        with self.assertRaises(ParameterTargetValidationError) as ctx3:
            parse_parameter_target_document(
                {
                    "schemaVersion": "1.0",
                    "targets": [
                        {
                            "targetId": "target_meta_bad",
                            "parameterId": "p_one",
                            "bindingId": "bind_a",
                            "mappingType": "deformation_input",
                            "enabled": True,
                            "metadata": {
                                "formula": "x+1",
                                "nested": {"a": 1},
                                "note": "bad\u202eoverride",
                                "huge": "x" * 300,
                            },
                        }
                    ],
                }
            )
        codes3 = {d.code for d in ctx3.exception.diagnostics}
        self.assertIn("forbidden_target_metadata_key", codes3)
        self.assertIn("invalid_target_metadata_value", codes3)
        self.assertIn("target_metadata_limit_exceeded", codes3)

        # Target count limit enforced iteratively
        too_many = [
            {
                "targetId": f"target_{i}",
                "parameterId": f"param_{i}",
                "bindingId": "bind_a",
                "mappingType": "deformation_input",
                "enabled": True,
            }
            for i in range(MAX_PARAMETER_TARGETS + 1)
        ]
        with self.assertRaises(ParameterTargetValidationError) as ctx4:
            parse_parameter_target_document({"schemaVersion": "1.0", "targets": too_many})
        self.assertTrue(any(d.code == "target_count_exceeded" for d in ctx4.exception.diagnostics))

    def test_04_deterministic_serialization_and_duplicate_yaml_keys(self) -> None:
        doc = ParameterTargetDocument(
            schema_version="1.0",
            has_document=True,
            targets=(
                ParameterTargetRecord(
                    target_id="target_z",
                    parameter_id="p_beta",
                    binding_id="bind_b",
                    mapping_type="deformation_input",
                    enabled=True,
                    metadata=(("channel", "bend"), ("priority", 2)),
                ),
                ParameterTargetRecord(
                    target_id="target_a",
                    parameter_id="p_alpha",
                    binding_id="bind_a",
                    mapping_type="deformation_input",
                    enabled=False,
                ),
            ),
        )
        yaml_1 = dump_parameter_target_yaml(doc)
        yaml_2 = dump_parameter_target_yaml(doc)
        self.assertEqual(yaml_1, yaml_2)
        parsed = parse_parameter_target_document(
            load_yaml_string(yaml_1, source=PARAMETER_TARGET_FILENAME)
        )
        self.assertEqual([t.target_id for t in parsed.targets], ["target_a", "target_z"])
        self.assertEqual(parsed.targets[1].metadata_dict(), {"channel": "bend", "priority": 2})

        # Duplicate YAML keys rejected by safe yaml_loader
        dup_yaml = (
            "schemaVersion: '1.0'\n"
            "targets:\n"
            "  - targetId: target_x\n"
            "    targetId: target_y\n"
            "    parameterId: p_alpha\n"
            "    bindingId: bind_a\n"
            "    mappingType: deformation_input\n"
            "    enabled: true\n"
        )
        with self.assertRaises(YAMLLoadError):
            load_yaml_string(dup_yaml, source=PARAMETER_TARGET_FILENAME)


class ParameterTargetIntegrationTests(unittest.TestCase):
    """End-to-end backend validation, dependency, guard, isolation, cloning & API tests."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="anatomia_anat306a_")
        self.data_dir = Path(self._tmp.name) / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.stack = _build_stack(self.data_dir)
        self.router: APIRouter = self.stack["router"]
        self.storage: DraftStorage = self.stack["storage"]
        self.loader: ModelLoader = self.stack["loader"]

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _create_draft_with_bindings_and_params(
        self,
        name: str = "Target Test Draft",
    ) -> Dict[str, Any]:
        """Create editable human draft with imported OBJ, region, 2 bindings, and typed unbound params."""
        st, created = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(st, HTTPStatus.CREATED)
        mid = created["modelId"]
        did = created["draftId"]
        rev = created["modelRevision"]

        # Create unbound parameters across types: float, integer, boolean, string, enum, color, vector
        for pdef in (
            {
                "id": "custom_bend",
                "type": "float",
                "label": "Custom Bend",
                "category": "identity",
                "default": 0.0,
                "min": -1.0,
                "max": 1.0,
                "step": 0.05,
            },
            {
                "id": "custom_steps",
                "type": "integer",
                "label": "Custom Steps",
                "category": "identity",
                "default": 2,
                "min": 0,
                "max": 10,
                "step": 1,
            },
            {
                "id": "custom_flag",
                "type": "boolean",
                "label": "Custom Flag",
                "category": "identity",
                "default": False,
            },
            {
                "id": "custom_label",
                "type": "string",
                "label": "Custom Label",
                "category": "identity",
                "default": "ok",
            },
            {
                "id": "custom_mode",
                "type": "enum",
                "label": "Custom Mode",
                "category": "identity",
                "default": "soft",
                "options": [
                    {"value": "soft", "label": "Soft"},
                    {"value": "sharp", "label": "Sharp"},
                ],
            },
            {
                "id": "custom_tint",
                "type": "color",
                "label": "Custom Tint",
                "category": "identity",
                "default": "#ffaa88",
            },
            {
                "id": "custom_vec",
                "type": "vector",
                "label": "Custom Vec",
                "category": "identity",
                "vectorSize": 3,
                "default": [0.0, 0.0, 0.0],
                "min": -1.0,
                "max": 1.0,
            },
        ):
            st_p, body_p = self.router.handle_post(
                f"/api/models/{mid}/parameters",
                {"expectedModelRevision": rev, "parameter": pdef},
            )
            self.assertEqual(st_p, HTTPStatus.CREATED, body_p)
            rev = body_p["modelRevision"]

        # Import OBJ
        _created_flag, imp = self.stack["assets"].import_mesh_asset(
            mid,
            raw_bytes=_QUAD_AND_TRI_OBJ,
            original_filename="hand.obj",
            declared_format="obj",
            expected_model_revision=rev,
        )
        aid = imp["asset"]["assetId"]
        sha = imp["asset"]["contentSha256"]
        rev = imp["modelRevision"]

        # Create semantic region
        st_r, body_r = self.router.handle_post(
            f"/api/models/{mid}/semantic-regions",
            {
                "expectedModelRevision": rev,
                "regionId": "region_hand",
                "name": "Hand",
                "parentRegionId": None,
                "order": 0,
            },
        )
        self.assertEqual(st_r, HTTPStatus.CREATED, body_r)
        rev = body_r["modelRevision"]

        # Create two geometry bindings (bind_hand_faces & bind_hand_verts)
        st_b1, body_b1 = self.router.handle_post(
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
        self.assertEqual(st_b1, HTTPStatus.CREATED, body_b1)
        rev = body_b1["modelRevision"]

        st_b2, body_b2 = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_hand_verts",
                "regionId": "region_hand",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "vertex",
                "elementIds": ["v:0", "v:2"],
            },
        )
        self.assertEqual(st_b2, HTTPStatus.CREATED, body_b2)
        rev = body_b2["modelRevision"]

        return {
            "modelId": mid,
            "draftId": did,
            "assetId": aid,
            "sha": sha,
            "rev": rev,
            "geomRev": body_b2["geometryConfigRevision"],
        }

    def test_05_optional_absence_packaged_invariance_and_readonly_api(self) -> None:
        packaged_before = _dir_tree_digest(PACKAGED_MODELS_DIR / "human")
        rev_before = compute_model_revision(PACKAGED_MODELS_DIR / "human")

        st, body = self.router.handle_get("/api/models/human/parameter-targets")
        self.assertEqual(st, HTTPStatus.OK)
        self.assertEqual(body["schemaVersion"], "1.0")
        self.assertFalse(body["hasDocument"])
        self.assertEqual(body["targets"], [])
        self.assertEqual(body["count"], 0)
        self.assertEqual(body["modelRevision"], rev_before)
        self.assertTrue(body["validation"]["valid"])
        self.assertFalse((PACKAGED_MODELS_DIR / "human" / PARAMETER_TARGET_FILENAME).exists())
        self.assertEqual(_dir_tree_digest(PACKAGED_MODELS_DIR / "human"), packaged_before)

        # No mutation endpoints exist for parameter-targets in ANAT-306A
        st_post, _ = self.router.handle_post("/api/models/human/parameter-targets", {})
        self.assertEqual(st_post, HTTPStatus.NOT_FOUND)
        st_patch, _ = self.router.handle_patch("/api/models/human/parameter-targets/target_a", {})
        self.assertEqual(st_patch, HTTPStatus.NOT_FOUND)
        st_del, _ = self.router.handle_delete("/api/models/human/parameter-targets/target_a", {})
        self.assertEqual(st_del, HTTPStatus.NOT_FOUND)

    def test_06_valid_targets_multi_mapping_disabled_guards_revision_and_cache(self) -> None:
        ctx = self._create_draft_with_bindings_and_params()
        mid, did, geom_rev0 = ctx["modelId"], ctx["draftId"], ctx["geomRev"]

        # Warm procedural CompositionEngine cache before adding parameter_targets.yaml
        st_g1, gen1 = self.router.handle_post(
            f"/api/models/{mid}/generate",
            {"resolution": "low", "components": ["head"], "values": {}},
        )
        self.assertEqual(st_g1, HTTPStatus.OK)
        rev_before_targets = self.loader.load(mid, force_reload=True).model_revision

        # Add parameter_targets.yaml with:
        # - 2 targets for custom_bend (multi-target per parameter: faces + verts)
        # - 2 parameters targeting bind_hand_faces (multi-param per binding: custom_bend + custom_steps)
        # - 1 disabled target for custom_steps -> bind_hand_verts
        yaml_text = dump_yaml(
            {
                "schemaVersion": "1.0",
                "targets": [
                    {
                        "targetId": "target_bend_faces",
                        "parameterId": "custom_bend",
                        "bindingId": "bind_hand_faces",
                        "mappingType": "deformation_input",
                        "enabled": True,
                        "metadata": {"axis": "y"},
                    },
                    {
                        "targetId": "target_bend_verts",
                        "parameterId": "custom_bend",
                        "bindingId": "bind_hand_verts",
                        "mappingType": "deformation_input",
                        "enabled": True,
                    },
                    {
                        "targetId": "target_steps_faces",
                        "parameterId": "custom_steps",
                        "bindingId": "bind_hand_faces",
                        "mappingType": "deformation_input",
                        "enabled": True,
                    },
                    {
                        "targetId": "target_steps_verts_off",
                        "parameterId": "custom_steps",
                        "bindingId": "bind_hand_verts",
                        "mappingType": "deformation_input",
                        "enabled": False,
                    },
                ],
            }
        )
        _write_targets_into_active_snapshot(self.storage, did, yaml_text)
        self.loader.invalidate_model(model_id=mid)

        # Model revision advances; geometryConfigRevision & warm procedural cache remain invariant
        reloaded = self.loader.load(mid, force_reload=True)
        self.assertNotEqual(reloaded.model_revision, rev_before_targets)
        self.assertEqual(reloaded.geometry_config_revision, geom_rev0)
        st_g2, gen2 = self.router.handle_post(
            f"/api/models/{mid}/generate",
            {"resolution": "low", "components": ["head"], "values": {}},
        )
        self.assertEqual(st_g2, HTTPStatus.OK)
        self.assertEqual(gen2.get("cacheMisses", []), [])

        # Read-only GET with filters, summaryOnly, and pagination
        st_all, body_all = self.router.handle_get(f"/api/models/{mid}/parameter-targets")
        self.assertEqual(st_all, HTTPStatus.OK)
        self.assertTrue(body_all["hasDocument"])
        self.assertEqual(body_all["count"], 4)
        self.assertEqual(body_all["totalCount"], 4)
        deps = body_all["dependencies"]
        self.assertEqual(deps["summary"]["totalTargets"], 4)
        self.assertEqual(deps["summary"]["enabledTargets"], 3)
        self.assertEqual(deps["summary"]["disabledTargets"], 1)
        self.assertEqual(deps["summary"]["protectedParameterIds"], ["custom_bend", "custom_steps"])
        self.assertEqual(deps["summary"]["protectedBindingIds"], ["bind_hand_faces", "bind_hand_verts"])
        # Disabled target does not participate in active dependency reporting
        self.assertFalse(deps["byTarget"]["target_steps_verts_off"]["participatesInDependencies"])
        self.assertEqual(deps["byBinding"]["bind_hand_verts"]["targetIds"], ["target_bend_verts"])
        self.assertEqual(
            deps["byParameter"]["custom_steps"]["targetIds"], ["target_steps_faces"]
        )

        # Query filters & pagination & summaryOnly
        st_f, body_f = self.router.handle_get(
            f"/api/models/{mid}/parameter-targets",
            query={"parameterId": ["custom_bend"], "enabled": ["true"], "limit": ["1"], "offset": ["0"], "summaryOnly": ["true"]},
        )
        self.assertEqual(st_f, HTTPStatus.OK)
        self.assertEqual(body_f["count"], 1)
        self.assertEqual(body_f["filteredCount"], 2)
        self.assertTrue(body_f["pagination"]["hasMore"])
        self.assertEqual(body_f["pagination"]["nextOffset"], 1)
        self.assertIn("hasMetadata", body_f["targets"][0])

        # ParameterDependencyService reports enabled target & blocks DELETE /parameters
        st_dep, dep_report = self.router.handle_get(
            f"/api/models/{mid}/parameters/custom_bend/dependencies"
        )
        self.assertEqual(st_dep, HTTPStatus.OK)
        self.assertEqual(dep_report["counts"]["bindingReferences"], 2)
        self.assertEqual(dep_report["deletionSafety"]["safetyStatus"], "blocked")
        self.assertFalse(dep_report["deletionSafety"]["deletable"])

        st_del_p, del_p_body = self.router.handle_delete(
            f"/api/models/{mid}/parameters/custom_bend",
            {"expectedModelRevision": reloaded.model_revision},
        )
        self.assertEqual(st_del_p, HTTPStatus.CONFLICT, del_p_body)

        # Binding deletion guard blocks both single DELETE and bulk delete with 409 binding_referenced_by_targets
        st_del_b, del_b_body = self.router.handle_delete(
            f"/api/models/{mid}/geometry-bindings/bind_hand_faces",
            {"expectedModelRevision": reloaded.model_revision},
        )
        self.assertEqual(st_del_b, HTTPStatus.CONFLICT, del_b_body)
        self.assertEqual(del_b_body["code"], "binding_referenced_by_targets")
        self.assertEqual(
            del_b_body["targetIds"], ["target_bend_faces", "target_steps_faces"]
        )

        st_bulk_del, bulk_del_body = self.router.handle_post(
            f"/api/models/{mid}/geometry-bindings/bulk",
            {
                "expectedModelRevision": reloaded.model_revision,
                "operations": [{"operation": "delete", "bindingId": "bind_hand_verts"}],
            },
        )
        self.assertEqual(st_bulk_del, HTTPStatus.CONFLICT, bulk_del_body)
        self.assertEqual(bulk_del_body["code"], "binding_referenced_by_targets")

        # DraftValidationService passes with status valid
        val_report = self.stack["validator"].validate_model(mid, include_geometry=False)
        self.assertEqual(val_report["status"], "valid")

    def test_07_unsupported_types_bounds_scope_missing_refs_and_deprecated_lifecycle(self) -> None:
        ctx = self._create_draft_with_bindings_and_params(name="Compat Draft")
        mid, did = ctx["modelId"], ctx["draftId"]

        # Unsupported types: boolean, string, enum, color, vector all rejected for deformation_input
        for pid in ("custom_flag", "custom_label", "custom_mode", "custom_tint", "custom_vec"):
            _write_targets_into_active_snapshot(
                self.storage,
                did,
                dump_yaml(
                    {
                        "schemaVersion": "1.0",
                        "targets": [
                            {
                                "targetId": f"target_{pid}",
                                "parameterId": pid,
                                "bindingId": "bind_hand_faces",
                                "mappingType": "deformation_input",
                                "enabled": True,
                            }
                        ],
                    }
                ),
            )
            self.loader.invalidate_model(model_id=mid)
            st, body = self.router.handle_get(f"/api/models/{mid}/parameter-targets")
            self.assertEqual(st, HTTPStatus.UNPROCESSABLE_ENTITY, f"Expected 422 for {pid}: {body}")
            self.assertEqual(body["code"], "invalid_parameter_targets")
            self.assertTrue(
                any(d["code"] == "incompatible_parameter_type" for d in body["diagnostics"]),
                body,
            )

        # Missing parameter & missing binding rejected
        _write_targets_into_active_snapshot(
            self.storage,
            did,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "targets": [
                        {
                            "targetId": "target_missing",
                            "parameterId": "no_such_param",
                            "bindingId": "bind_missing",
                            "mappingType": "deformation_input",
                            "enabled": True,
                        }
                    ],
                }
            ),
        )
        self.loader.invalidate_model(model_id=mid)
        st_m, body_m = self.router.handle_get(f"/api/models/{mid}/parameter-targets")
        self.assertEqual(st_m, HTTPStatus.UNPROCESSABLE_ENTITY)
        mcodes = {d["code"] for d in body_m["diagnostics"]}
        self.assertIn("missing_parameter_reference", mcodes)
        self.assertIn("missing_binding_reference", mcodes)

        # Remove bad file, deprecate custom_bend with replacementParameter = noseWidth, then test enabled vs disabled
        (_active_content_dir(self.storage, did) / PARAMETER_TARGET_FILENAME).unlink()
        self.loader.invalidate_model(model_id=mid)
        live_rev = self.loader.load(mid, force_reload=True).model_revision
        st_lc, body_lc = self.router.handle_patch(
            f"/api/models/{mid}/parameters/custom_bend/lifecycle",
            {
                "expectedModelRevision": live_rev,
                "changes": {"deprecated": True, "replacementParameter": "noseWidth"},
            },
        )
        self.assertEqual(st_lc, HTTPStatus.OK, body_lc)

        # Enabled target on deprecated parameter -> rejected with replacement hint
        _write_targets_into_active_snapshot(
            self.storage,
            did,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "targets": [
                        {
                            "targetId": "target_dep_on",
                            "parameterId": "custom_bend",
                            "bindingId": "bind_hand_faces",
                            "mappingType": "deformation_input",
                            "enabled": True,
                        }
                    ],
                }
            ),
        )
        self.loader.invalidate_model(model_id=mid)
        st_dep_on, body_dep_on = self.router.handle_get(f"/api/models/{mid}/parameter-targets")
        self.assertEqual(st_dep_on, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertTrue(
            any(
                d["code"] == "deprecated_parameter_target" and "noseWidth" in d["message"]
                for d in body_dep_on["diagnostics"]
            )
        )

        # Disabled target on deprecated parameter -> permitted with non-blocking warning
        _write_targets_into_active_snapshot(
            self.storage,
            did,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "targets": [
                        {
                            "targetId": "target_dep_off",
                            "parameterId": "custom_bend",
                            "bindingId": "bind_hand_faces",
                            "mappingType": "deformation_input",
                            "enabled": False,
                        }
                    ],
                }
            ),
        )
        self.loader.invalidate_model(model_id=mid)
        st_dep_off, body_dep_off = self.router.handle_get(f"/api/models/{mid}/parameter-targets")
        self.assertEqual(st_dep_off, HTTPStatus.OK, body_dep_off)
        self.assertTrue(
            any(
                d["code"] == "deprecated_parameter_disabled_target" and d["severity"] == "warning"
                for d in body_dep_off["validation"]["diagnostics"]
            )
        )
        # Disabled target does not show up as active dependency in ParameterDependencyService
        dep_off = self.stack["deps"].analyze(mid, "custom_bend")
        self.assertEqual(dep_off["counts"]["bindingReferences"], 0)
        self.assertTrue(inspect_parameter_target_dependencies(self.loader.load(mid), "custom_bend")["deletable"])
        self.assertTrue(inspect_binding_target_dependencies(self.loader.load(mid), "bind_hand_faces")["deletable"])

        # Direct validation checks for invalid numeric bounds, invalid scope, and inconsistent lifecycle
        base_model = self.loader.load(mid, force_reload=True)
        bad_bounds_param = replace(
            base_model.parameters["custom_steps"], min_value=5.0, max_value=5.0, default=5
        )
        bad_scope_param = replace(
            base_model.parameters["custom_steps"],
            scope="component",
            component="nonexistent_component",
        )
        bad_lifecycle_param = replace(
            base_model.parameters["custom_steps"],
            deprecated=False,
            replacement_parameter="noseWidth",
        )
        target_doc_steps = ParameterTargetDocument(
            schema_version="1.0",
            has_document=True,
            targets=(
                ParameterTargetRecord(
                    target_id="target_steps_check",
                    parameter_id="custom_steps",
                    binding_id="bind_hand_faces",
                    mapping_type="deformation_input",
                    enabled=True,
                ),
            ),
        )
        for bad_param, expected_code in (
            (bad_bounds_param, "invalid_parameter_bounds"),
            (bad_scope_param, "incompatible_parameter_scope"),
            (bad_lifecycle_param, "invalid_parameter_lifecycle"),
        ):
            mut_params = dict(base_model.parameters)
            mut_params["custom_steps"] = bad_param
            mut_model = replace(base_model, parameters=mut_params, parameter_targets=target_doc_steps)
            with self.assertRaises(ParameterTargetValidationError) as ctx_err:
                validate_model_parameter_targets(mut_model, validate_bindings=False, raise_on_error=True)
            self.assertTrue(
                any(d.code == expected_code for d in ctx_err.exception.diagnostics),
                f"Expected {expected_code}, got {ctx_err.exception.diagnostics}",
            )

    def test_08_oversized_symlink_catalog_isolation_and_corrupt_binding_dependency(self) -> None:
        bad_ctx = self._create_draft_with_bindings_and_params(name="Broken Target Draft")
        good_ctx = self._create_draft_with_bindings_and_params(name="Healthy Sibling Draft")
        bad_mid, bad_did = bad_ctx["modelId"], bad_ctx["draftId"]
        good_mid = good_ctx["modelId"]

        # Oversized parameter_targets.yaml rejected BEFORE YAML parse
        oversized = "# " + ("A" * (MAX_PARAMETER_TARGETS_FILE_BYTES + 128)) + "\n"
        _write_targets_into_active_snapshot(self.storage, bad_did, oversized)
        self.loader.invalidate_model(model_id=bad_mid)
        st_ov, body_ov = self.router.handle_get(f"/api/models/{bad_mid}/parameter-targets")
        self.assertEqual(st_ov, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(body_ov["code"], "invalid_parameter_targets")
        self.assertTrue(any(d["code"] == "target_document_size_exceeded" for d in body_ov["diagnostics"]))
        self.assertNotIn(str(self.data_dir), str(body_ov))

        # Catalog isolation: only bad_mid in errors; packaged human & good_mid unaffected
        st_cat, cat = self.router.handle_get("/api/models")
        self.assertEqual(st_cat, HTTPStatus.OK)
        ok_ids = {m["modelId"] for m in cat["models"]}
        self.assertIn("human", ok_ids)
        self.assertIn(good_mid, ok_ids)
        self.assertNotIn(bad_mid, ok_ids)
        err_entry = [e for e in cat["errors"] if e["modelId"] == bad_did]
        self.assertEqual(len(err_entry), 1)
        self.assertEqual(err_entry[0]["recoveryCode"], "invalid_parameter_targets")

        val_bad = self.stack["validator"].validate_model(bad_mid, include_geometry=False)
        self.assertEqual(val_bad["status"], "invalid")
        self.assertEqual(val_bad["recovery"]["code"], "invalid_parameter_targets")
        self.assertFalse(val_bad["recovery"]["autoRepaired"])
        self.assertEqual(val_bad["stages"]["schema"], "failed")

        # Cross-platform symlink confinement check (mocked os.path.islink)
        target_path = _active_content_dir(self.storage, bad_did) / PARAMETER_TARGET_FILENAME
        target_path.write_text("schemaVersion: '1.0'\ntargets: []\n", encoding="utf-8")
        real_islink = os.path.islink

        def _fake_islink(p: Any) -> bool:
            if Path(p).name == PARAMETER_TARGET_FILENAME:
                return True
            return real_islink(p)

        self.loader.invalidate_model(model_id=bad_mid)
        with mock.patch("os.path.islink", side_effect=_fake_islink):
            with self.assertRaises((PathEscapeError, SchemaValidationError)):
                load_model_definition(
                    _active_content_dir(self.storage, bad_did),
                    origin=ORIGIN_USER_DEFINED,
                    draft_storage=self.storage,
                )

        # Corrupt geometry_bindings.yaml fails closed even when parameter_targets.yaml is valid
        _write_targets_into_active_snapshot(
            self.storage,
            bad_did,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "targets": [
                        {
                            "targetId": "target_valid",
                            "parameterId": "custom_bend",
                            "bindingId": "bind_hand_faces",
                            "mappingType": "deformation_input",
                            "enabled": True,
                        }
                    ],
                }
            ),
        )
        (_active_content_dir(self.storage, bad_did) / GEOMETRY_BINDING_FILENAME).write_text(
            "schemaVersion: '1.0'\nbindings:\n  - bindingId: bind_hand_faces\n    regionId: no_region\n    assetId: asset_sha256_000000000000000000000000\n    contentSha256: '0000000000000000000000000000000000000000000000000000000000000000'\n    topologySchemaVersion: '1.0'\n    elementKind: face\n    elementIds: ['f:0']\n",
            encoding="utf-8",
        )
        self.loader.invalidate_model(model_id=bad_mid)
        st_cb, body_cb = self.router.handle_get(f"/api/models/{bad_mid}/parameter-targets")
        self.assertEqual(st_cb, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(body_cb["code"], "invalid_geometry_bindings")

    def test_09_symlink_os_level_when_supported(self) -> None:
        ctx = self._create_draft_with_bindings_and_params(name="Symlink Target Draft")
        mid, did = ctx["modelId"], ctx["draftId"]
        outside = Path(self._tmp.name) / "outside_targets.yaml"
        outside.write_text("schemaVersion: '1.0'\ntargets: []\n", encoding="utf-8")
        link_path = _active_content_dir(self.storage, did) / PARAMETER_TARGET_FILENAME
        try:
            os.symlink(outside, link_path)
        except (OSError, NotImplementedError):
            self.skipTest("OS does not permit unprivileged symlink creation.")
        self.loader.invalidate_model(model_id=mid)
        with self.assertRaises((PathEscapeError, SchemaValidationError)):
            load_model_definition(
                _active_content_dir(self.storage, did),
                origin=ORIGIN_USER_DEFINED,
                draft_storage=self.storage,
            )

    def test_10_cold_restart_cloning_and_query_validation(self) -> None:
        ctx = self._create_draft_with_bindings_and_params(name="Clone Source Draft")
        mid, did = ctx["modelId"], ctx["draftId"]
        _write_targets_into_active_snapshot(
            self.storage,
            did,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "targets": [
                        {
                            "targetId": "target_persist",
                            "parameterId": "custom_bend",
                            "bindingId": "bind_hand_faces",
                            "mappingType": "deformation_input",
                            "enabled": True,
                        }
                    ],
                }
            ),
        )
        self.loader.invalidate_model(model_id=mid)

        # Clone draft -> parameter_targets.yaml + bindings + blobs copy cleanly
        st_clone, cloned = self.router.handle_post(
            f"/api/models/{mid}/drafts", {"name": "Cloned With Targets"}
        )
        self.assertEqual(st_clone, HTTPStatus.CREATED, cloned)
        cloned_mid = cloned["modelId"]

        # Cold restart (brand new stack on same data_dir)
        fresh = _build_stack(self.data_dir)
        st_orig, orig_body = fresh["router"].handle_get(f"/api/models/{mid}/parameter-targets")
        self.assertEqual(st_orig, HTTPStatus.OK)
        self.assertEqual(orig_body["count"], 1)
        self.assertEqual(orig_body["targets"][0]["targetId"], "target_persist")

        st_cl, cl_body = fresh["router"].handle_get(f"/api/models/{cloned_mid}/parameter-targets")
        self.assertEqual(st_cl, HTTPStatus.OK)
        self.assertEqual(cl_body["count"], 1)
        self.assertEqual(cl_body["targets"][0]["targetId"], "target_persist")

        # Invalid query params -> 400; missing model -> 404
        for q in (
            {"summaryOnly": ["maybe"]},
            {"offset": ["-1"]},
            {"limit": ["0"]},
            {"parameterId": ["bad-param"]},
            {"bindingId": ["BAD_BIND"]},
            {"mappingType": ["unknown_map"]},
            {"enabled": ["notabool"]},
        ):
            st_q, _ = fresh["router"].handle_get(
                f"/api/models/{mid}/parameter-targets", query=q
            )
            self.assertEqual(st_q, HTTPStatus.BAD_REQUEST, f"Expected 400 for query {q}")

        st_404, _ = fresh["router"].handle_get("/api/models/nonexistent_model_xyz/parameter-targets")
        self.assertEqual(st_404, HTTPStatus.NOT_FOUND)

    def test_11_non_human_plugin_and_extensible_compatibility_hook(self) -> None:
        custom_models_root = Path(self._tmp.name) / "custom_packaged"
        mech_dir = custom_models_root / "mech_arm"
        (mech_dir / "components").mkdir(parents=True, exist_ok=True)
        (mech_dir / "manifest.yaml").write_text(
            dump_yaml(
                {
                    "schema_version": "1.0",
                    "model_id": "mech_arm",
                    "model_version": "1.0.0",
                    "family": "synth_mech",
                    "label": "Mech Arm",
                    "description": "Non-human test model",
                    "plugin": "synth_mech",
                    "status": "published",
                    "resolutions": {"low": {"segs": 8}},
                    "modes": [{"id": "arm", "label": "Arm", "defaultCategory": "actuator"}],
                    "components": ["components/arm.yaml"],
                }
            ),
            encoding="utf-8",
        )
        (mech_dir / "components" / "arm.yaml").write_text(
            dump_yaml(
                {
                    "id": "arm",
                    "label": "Arm",
                    "plugin": "synth_mech.arm",
                    "optional": False,
                    "defaultEnabled": True,
                    "dependencies": [],
                    "meshes": ["arm"],
                    "parameterGroups": ["actuator"],
                }
            ),
            encoding="utf-8",
        )
        (mech_dir / "parameters.yaml").write_text(
            dump_yaml(
                {
                    "categories": [{"id": "actuator", "label": "Actuator", "mode": "arm"}],
                    "parameters": {
                        "actuatorFlex": {
                            "type": "float",
                            "label": "Actuator Flex",
                            "category": "actuator",
                            "group": "actuator",
                            "scope": "component",
                            "component": "arm",
                            "default": 0.0,
                            "min": -1.0,
                            "max": 1.0,
                            "step": 0.1,
                            "order": 0,
                        },
                        "offsetVec": {
                            "type": "vector",
                            "label": "Offset Vector",
                            "category": "actuator",
                            "group": "actuator",
                            "scope": "component",
                            "component": "arm",
                            "vectorSize": 3,
                            "default": [0.0, 0.0, 0.0],
                            "min": -1.0,
                            "max": 1.0,
                            "order": 1,
                        },
                    },
                }
            ),
            encoding="utf-8",
        )

        mech_data = Path(self._tmp.name) / "mech_data"
        mech_data.mkdir(parents=True, exist_ok=True)
        mech_stack = _build_stack(
            mech_data,
            models_root=custom_models_root,
            extra_family_plugins=[_SynthMechFamilyPlugin(), _SynthVectorAwareMechPlugin()],
        )
        st_d, d = mech_stack["router"].handle_post("/api/models/mech_arm/drafts", {"name": "Mech Draft"})
        self.assertEqual(st_d, HTTPStatus.CREATED, d)
        mid, did, rev = d["modelId"], d["draftId"], d["modelRevision"]

        _created_mech, imp = mech_stack["assets"].import_mesh_asset(
            mid,
            raw_bytes=_QUAD_AND_TRI_OBJ,
            original_filename="mech.obj",
            declared_format="obj",
            expected_model_revision=rev,
        )
        aid, sha, rev = imp["asset"]["assetId"], imp["asset"]["contentSha256"], imp["modelRevision"]
        _, r = mech_stack["router"].handle_post(
            f"/api/models/{mid}/semantic-regions",
            {"expectedModelRevision": rev, "regionId": "actuator_zone", "name": "Actuator", "parentRegionId": None, "order": 0},
        )
        rev = r["modelRevision"]
        _, b = mech_stack["router"].handle_post(
            f"/api/models/{mid}/geometry-bindings",
            {
                "expectedModelRevision": rev,
                "bindingId": "bind_actuator_faces",
                "regionId": "actuator_zone",
                "assetId": aid,
                "contentSha256": sha,
                "topologySchemaVersion": "1.0",
                "elementKind": "face",
                "elementIds": ["f:0"],
            },
        )
        self.assertEqual(b["binding"]["bindingId"], "bind_actuator_faces")

        _write_targets_into_active_snapshot(
            mech_stack["storage"],
            did,
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "targets": [
                        {
                            "targetId": "target_actuator_flex",
                            "parameterId": "actuatorFlex",
                            "bindingId": "bind_actuator_faces",
                            "mappingType": "deformation_input",
                            "enabled": True,
                        }
                    ],
                }
            ),
        )
        mech_stack["loader"].invalidate_model(model_id=mid)
        st_gt, gt = mech_stack["router"].handle_get(f"/api/models/{mid}/parameter-targets")
        self.assertEqual(st_gt, HTTPStatus.OK, gt)
        self.assertEqual(gt["count"], 1)

        # Verify plugin-extensible compatibility hook works for custom mappingType
        model_ext = replace(
            mech_stack["loader"].load(mid, force_reload=True),
            plugin="synth_mech_ext",
            parameter_targets=ParameterTargetDocument(
                schema_version="1.0",
                has_document=True,
                targets=(
                    ParameterTargetRecord(
                        target_id="target_vec_custom",
                        parameter_id="offsetVec",
                        binding_id="bind_actuator_faces",
                        mapping_type="vector_offset",
                        enabled=True,
                    ),
                ),
            ),
        )
        diags = validate_model_parameter_targets(
            model_ext,
            registry=mech_stack["registry"],
            validate_bindings=False,
            raise_on_error=True,
        )
        self.assertEqual(diags, [])


if __name__ == "__main__":
    unittest.main()
