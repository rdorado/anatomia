"""Unit and integration tests for ANAT-304A: Semantic Region Schema & Hierarchy Validation.

Covers:
 1. Missing optional semantic_regions.yaml loads cleanly with empty region set
 2. Single-root valid hierarchy
 3. Multi-root valid hierarchy & repeated display names under different parents
 4. Deep valid hierarchy up to MAX_SEMANTIC_REGION_DEPTH (16 levels)
 5. Duplicate regionId rejection
 6. Missing parentRegionId rejection
 7. Self-parent rejection
 8. Direct 2-node cycle rejection
 9. Transitive 3+ node cycle rejection (iterative, no recursion)
10. Duplicate sibling order rejection (roots and under same parent)
11. Invalid regionId syntax & reserved identifier rejection
12. Invalid name / description validation (empty, untrimmed, control chars, length)
13. Boolean & negative & out-of-range order rejection
14. Unknown structural fields rejection (including embedded vertices/edges/faces/assetId/bindings)
15. Unsupported or missing schemaVersion rejection
16. Excessive region count and excessive hierarchy depth rejection
17. Deterministic serialization, depth-first sibling ordering, YAML round-trip, & duplicate YAML key rejection
18. No implicit mesh/geometry/selection binding
19. Existing packaged human model compatibility (no semantic_regions.yaml created, exact revision preserved)
20. Synthetic non-human plugin compatibility (zero human-specific assumptions)
21. Invalid semantic_regions.yaml catalog isolation & structured DraftValidationService diagnostics
22. Read-only GET /api/models/{model_id}/semantic-regions API behavior, 404/422, & zero host path leakage
23. Zero disk, snapshot, CURRENT, revision, or cache mutation during reads & validation
24. Historical snapshot compatibility, modelRevision advancement when added, and geometryConfigRevision / CompositionEngine invariance
25. Symlink rejection in user drafts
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
from typing import Any, Dict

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
    compute_model_revision,
)
from python_backend.models.loader import ModelLoader, load_model_definition
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.model_schema import (
    ORIGIN_PACKAGED,
    ORIGIN_USER_DEFINED,
    ModelDefinition,
    compute_geometry_config_revision,
)
from python_backend.schemas.parameter_schema import SchemaValidationError
from python_backend.schemas.semantic_region_schema import (
    MAX_REGION_DESCRIPTION_LENGTH,
    MAX_REGION_NAME_LENGTH,
    MAX_SEMANTIC_REGION_DEPTH,
    MAX_SEMANTIC_REGIONS,
    MAX_SIBLING_ORDER,
    SEMANTIC_REGION_FILENAME,
    SEMANTIC_REGION_SCHEMA_VERSION,
    SemanticRegionDocument,
    SemanticRegionRecord,
    SemanticRegionValidationError,
    dump_semantic_region_yaml,
    empty_semantic_region_document,
    is_valid_region_id,
    parse_semantic_region_document,
    serialize_semantic_region_document,
    validate_semantic_region_document,
    validate_semantic_region_hierarchy,
)
from python_backend.services.draft_service import DraftService
from python_backend.services.draft_validator import DraftValidationService
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService

REPO_ROOT = Path(__file__).resolve().parents[2]
PACKAGED_MODELS_DIR = REPO_ROOT / "data" / "models"


class _SyntheticChassisComponent(ComponentPlugin):
    plugin_id = "synthetic_robot.chassis"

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
    family_id = "synthetic_robot.family"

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


def _dir_tree_digest(root: Path) -> Dict[str, str]:
    out: Dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_file():
            out[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
        elif p.is_dir():
            out[rel + "/"] = "DIR"
    return out


def _write_synthetic_non_human_model(models_root: Path, model_id: str = "robot_mk1") -> Path:
    mdir = models_root / model_id
    (mdir / "components").mkdir(parents=True, exist_ok=True)
    (mdir / "manifest.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "model_id": model_id,
                "model_version": "1.0.0",
                "family": "robot",
                "label": "Robot Mk1",
                "description": "Synthetic non-human model",
                "plugin": "synthetic_robot.family",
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
                "plugin": "synthetic_robot.chassis",
                "meshes": ["chassis"],
            }
        ),
        encoding="utf-8",
    )
    return mdir


class SemanticRegionSchemaUnitTests(unittest.TestCase):
    """Pure schema parsing, hierarchy validation, and deterministic serialization tests."""

    def test_01_empty_document_defaults(self) -> None:
        doc = empty_semantic_region_document()
        self.assertEqual(doc.schema_version, SEMANTIC_REGION_SCHEMA_VERSION)
        self.assertEqual(doc.regions, ())
        self.assertFalse(doc.has_document)
        self.assertEqual(doc.ordered_regions(), [])
        api_json = doc.to_api_json(model_id="human", model_revision="sha256:" + "0" * 64)
        self.assertEqual(api_json["schemaVersion"], "1.0")
        self.assertEqual(api_json["regions"], [])
        self.assertEqual(api_json["count"], 0)

    def test_02_single_root_valid_hierarchy(self) -> None:
        raw = {
            "schemaVersion": "1.0",
            "regions": [
                {
                    "regionId": "region_right_hand",
                    "name": "Right Hand",
                    "parentRegionId": None,
                    "description": "Hand region",
                    "order": 0,
                },
                {
                    "regionId": "region_index_finger",
                    "name": "Index Finger",
                    "parentRegionId": "region_right_hand",
                    "description": "Index finger",
                    "order": 0,
                },
                {
                    "regionId": "region_index_finger_nail",
                    "name": "Nail",
                    "parentRegionId": "region_index_finger",
                    "description": "Fingernail",
                    "order": 0,
                },
            ],
        }
        doc = parse_semantic_region_document(raw)
        self.assertTrue(doc.has_document)
        self.assertEqual(len(doc.regions), 3)
        self.assertEqual(
            [r.region_id for r in doc.ordered_regions()],
            ["region_right_hand", "region_index_finger", "region_index_finger_nail"],
        )

    def test_03_multi_root_valid_hierarchy_and_repeated_names(self) -> None:
        raw = {
            "schemaVersion": "1.0",
            "regions": [
                {
                    "regionId": "region_left_hand",
                    "name": "Hand",
                    "parentRegionId": None,
                    "order": 1,
                },
                {
                    "regionId": "region_right_hand",
                    "name": "Hand",
                    "parentRegionId": None,
                    "order": 0,
                },
                {
                    "regionId": "region_right_index_nail",
                    "name": "Nail",
                    "parentRegionId": "region_right_hand",
                    "order": 1,
                },
                {
                    "regionId": "region_right_thumb_nail",
                    "name": "Nail",
                    "parentRegionId": "region_right_hand",
                    "order": 0,
                },
                {
                    "regionId": "region_left_thumb_nail",
                    "name": "Nail",
                    "parentRegionId": "region_left_hand",
                    "order": 0,
                },
            ],
        }
        doc = parse_semantic_region_document(raw)
        self.assertEqual(
            [r.region_id for r in doc.ordered_regions()],
            [
                "region_right_hand",
                "region_right_thumb_nail",
                "region_right_index_nail",
                "region_left_hand",
                "region_left_thumb_nail",
            ],
        )

    def test_04_deep_valid_hierarchy_at_exact_limit(self) -> None:
        regions = []
        for i in range(MAX_SEMANTIC_REGION_DEPTH):
            regions.append(
                {
                    "regionId": f"level_{i}",
                    "name": f"Level {i}",
                    "parentRegionId": None if i == 0 else f"level_{i - 1}",
                    "order": 0,
                }
            )
        doc = parse_semantic_region_document({"schemaVersion": "1.0", "regions": regions})
        self.assertEqual(len(doc.regions), MAX_SEMANTIC_REGION_DEPTH)

    def test_05_duplicate_region_id_rejected(self) -> None:
        raw = {
            "schemaVersion": "1.0",
            "regions": [
                {"regionId": "region_a", "name": "A", "parentRegionId": None, "order": 0},
                {"regionId": "region_a", "name": "A copy", "parentRegionId": None, "order": 1},
            ],
        }
        doc, diags = validate_semantic_region_document(raw)
        self.assertIsNone(doc)
        self.assertIn("duplicate_region_id", {d.code for d in diags})

    def test_06_missing_parent_rejected(self) -> None:
        raw = {
            "schemaVersion": "1.0",
            "regions": [
                {
                    "regionId": "region_child",
                    "name": "Child",
                    "parentRegionId": "region_missing",
                    "order": 0,
                }
            ],
        }
        doc, diags = validate_semantic_region_document(raw)
        self.assertIsNone(doc)
        self.assertIn("missing_parent_region", {d.code for d in diags})

    def test_07_self_parent_rejected(self) -> None:
        raw = {
            "schemaVersion": "1.0",
            "regions": [
                {
                    "regionId": "region_self",
                    "name": "Self",
                    "parentRegionId": "region_self",
                    "order": 0,
                }
            ],
        }
        doc, diags = validate_semantic_region_document(raw)
        self.assertIsNone(doc)
        self.assertIn("self_parent_region", {d.code for d in diags})

    def test_08_direct_cycle_rejected(self) -> None:
        raw = {
            "schemaVersion": "1.0",
            "regions": [
                {"regionId": "region_a", "name": "A", "parentRegionId": "region_b", "order": 0},
                {"regionId": "region_b", "name": "B", "parentRegionId": "region_a", "order": 0},
            ],
        }
        doc, diags = validate_semantic_region_document(raw)
        self.assertIsNone(doc)
        self.assertIn("region_hierarchy_cycle", {d.code for d in diags})

    def test_09_transitive_cycle_rejected_iteratively(self) -> None:
        # 5-node cycle plus a branch feeding into the cycle
        raw = {
            "schemaVersion": "1.0",
            "regions": [
                {"regionId": "n_0", "name": "N0", "parentRegionId": "n_4", "order": 0},
                {"regionId": "n_1", "name": "N1", "parentRegionId": "n_0", "order": 0},
                {"regionId": "n_2", "name": "N2", "parentRegionId": "n_1", "order": 0},
                {"regionId": "n_3", "name": "N3", "parentRegionId": "n_2", "order": 0},
                {"regionId": "n_4", "name": "N4", "parentRegionId": "n_3", "order": 0},
                {"regionId": "n_leaf", "name": "Leaf", "parentRegionId": "n_2", "order": 1},
            ],
        }
        doc, diags = validate_semantic_region_document(raw)
        self.assertIsNone(doc)
        cycle_diags = [d for d in diags if d.code == "region_hierarchy_cycle"]
        self.assertEqual(len(cycle_diags), 1)

    def test_10_duplicate_sibling_order_rejected(self) -> None:
        # Root collision
        raw_root = {
            "schemaVersion": "1.0",
            "regions": [
                {"regionId": "root_a", "name": "A", "parentRegionId": None, "order": 0},
                {"regionId": "root_b", "name": "B", "parentRegionId": None, "order": 0},
            ],
        }
        doc, diags = validate_semantic_region_document(raw_root)
        self.assertIsNone(doc)
        self.assertIn("duplicate_sibling_order", {d.code for d in diags})

        # Same non-root parent collision
        raw_child = {
            "schemaVersion": "1.0",
            "regions": [
                {"regionId": "root_a", "name": "A", "parentRegionId": None, "order": 0},
                {"regionId": "child_1", "name": "C1", "parentRegionId": "root_a", "order": 2},
                {"regionId": "child_2", "name": "C2", "parentRegionId": "root_a", "order": 2},
            ],
        }
        doc2, diags2 = validate_semantic_region_document(raw_child)
        self.assertIsNone(doc2)
        self.assertIn("duplicate_sibling_order", {d.code for d in diags2})

    def test_11_invalid_region_id_rejected(self) -> None:
        bad_ids = [
            "",
            "UpperCase",
            "1_starts_with_digit",
            "_leading_underscore",
            "has-hyphen",
            "has space",
            " region_trimmed",
            "region_trimmed ",
            "null",
            "true",
            "__proto__",
            "../escape",
            "a" * 65,
            123,
            None,
        ]
        for bad in bad_ids:
            self.assertFalse(is_valid_region_id(bad), f"Expected invalid regionId: {bad!r}")
            doc, diags = validate_semantic_region_document(
                {
                    "schemaVersion": "1.0",
                    "regions": [
                        {"regionId": bad, "name": "Bad", "parentRegionId": None, "order": 0}
                    ],
                }
            )
            self.assertIsNone(doc)
            self.assertIn("invalid_region_id", {d.code for d in diags})

    def test_12_invalid_name_and_description_rejected(self) -> None:
        for bad_name in ("", "   ", " Leading", "Trailing ", "Line\nBreak", "Null\x00Byte", "Bidi\u202eText", "x" * (MAX_REGION_NAME_LENGTH + 1), 42):
            doc, diags = validate_semantic_region_document(
                {
                    "schemaVersion": "1.0",
                    "regions": [
                        {"regionId": "region_ok", "name": bad_name, "parentRegionId": None, "order": 0}
                    ],
                }
            )
            self.assertIsNone(doc)
            self.assertIn("invalid_region_name", {d.code for d in diags})

        for bad_desc in ("Null\x00Desc", "Bidi\u202eDesc", "d" * (MAX_REGION_DESCRIPTION_LENGTH + 1), 99, ["list"]):
            doc, diags = validate_semantic_region_document(
                {
                    "schemaVersion": "1.0",
                    "regions": [
                        {
                            "regionId": "region_ok",
                            "name": "Valid Name",
                            "parentRegionId": None,
                            "description": bad_desc,
                            "order": 0,
                        }
                    ],
                }
            )
            self.assertIsNone(doc)
            self.assertIn("invalid_region_description", {d.code for d in diags})

        # Valid multiline description is allowed
        doc_ok, diags_ok = validate_semantic_region_document(
            {
                "schemaVersion": "1.0",
                "regions": [
                    {
                        "regionId": "region_ok",
                        "name": "Valid Name",
                        "parentRegionId": None,
                        "description": "Line 1\nLine 2",
                        "order": 0,
                    }
                ],
            }
        )
        self.assertIsNotNone(doc_ok)
        self.assertEqual(diags_ok, [])

    def test_13_boolean_negative_and_oversized_order_rejected(self) -> None:
        for bad_order in (True, False, -1, 1.5, "0", None, MAX_SIBLING_ORDER + 1):
            doc, diags = validate_semantic_region_document(
                {
                    "schemaVersion": "1.0",
                    "regions": [
                        {
                            "regionId": "region_ok",
                            "name": "Ok",
                            "parentRegionId": None,
                            "order": bad_order,
                        }
                    ],
                }
            )
            self.assertIsNone(doc)
            self.assertIn("invalid_region_order", {d.code for d in diags})

        # Missing order rejected
        doc_missing, diags_missing = validate_semantic_region_document(
            {
                "schemaVersion": "1.0",
                "regions": [
                    {"regionId": "region_ok", "name": "Ok", "parentRegionId": None}
                ],
            }
        )
        self.assertIsNone(doc_missing)
        self.assertIn("invalid_region_order", {d.code for d in diags_missing})

    def test_14_unknown_and_embedded_geometry_fields_rejected(self) -> None:
        # Unknown top-level field
        doc_top, diags_top = validate_semantic_region_document(
            {"schemaVersion": "1.0", "regions": [], "bindings": {}}
        )
        self.assertIsNone(doc_top)
        self.assertIn("unknown_document_field", {d.code for d in diags_top})

        # Embedded mesh/selection/binding fields strictly rejected on region records
        for forbidden_key, forbidden_val in (
            ("vertices", ["v:0", "v:1"]),
            ("edges", ["e:0"]),
            ("faces", ["f:0"]),
            ("assetId", "asset_sha256_" + "a" * 24),
            ("selection", {"vertices": ["v:0"]}),
            ("bindings", []),
            ("extraFlag", True),
        ):
            doc, diags = validate_semantic_region_document(
                {
                    "schemaVersion": "1.0",
                    "regions": [
                        {
                            "regionId": "region_hand",
                            "name": "Hand",
                            "parentRegionId": None,
                            "order": 0,
                            forbidden_key: forbidden_val,
                        }
                    ],
                }
            )
            self.assertIsNone(doc)
            self.assertIn("unknown_region_field", {d.code for d in diags})

    def test_15_unsupported_or_missing_schema_version_rejected(self) -> None:
        for raw in (
            {"regions": []},
            {"schemaVersion": "2.0", "regions": []},
            {"schemaVersion": 1.0, "regions": []},
            {"schemaVersion": None, "regions": []},
        ):
            doc, diags = validate_semantic_region_document(raw)
            self.assertIsNone(doc)
            codes = {d.code for d in diags}
            self.assertTrue(
                bool(codes & {"missing_schema_version", "unsupported_schema_version"}),
                f"Unexpected codes: {codes}",
            )

    def test_16_excessive_count_and_depth_rejected(self) -> None:
        # Count > MAX_SEMANTIC_REGIONS
        too_many = [
            {
                "regionId": f"r_{i}",
                "name": f"Region {i}",
                "parentRegionId": None,
                "order": i,
            }
            for i in range(MAX_SEMANTIC_REGIONS + 1)
        ]
        doc_count, diags_count = validate_semantic_region_document(
            {"schemaVersion": "1.0", "regions": too_many}
        )
        self.assertIsNone(doc_count)
        self.assertIn("region_count_exceeded", {d.code for d in diags_count})

        # Depth = MAX_SEMANTIC_REGION_DEPTH + 1 (17 levels)
        too_deep = [
            {
                "regionId": f"d_{i}",
                "name": f"Depth {i}",
                "parentRegionId": None if i == 0 else f"d_{i - 1}",
                "order": 0,
            }
            for i in range(MAX_SEMANTIC_REGION_DEPTH + 1)
        ]
        doc_deep, diags_deep = validate_semantic_region_document(
            {"schemaVersion": "1.0", "regions": too_deep}
        )
        self.assertIsNone(doc_deep)
        self.assertIn("region_hierarchy_depth_exceeded", {d.code for d in diags_deep})

        # Direct call to validate_semantic_region_hierarchy handles deep chains without recursion
        very_deep_records = [
            SemanticRegionRecord(
                region_id=f"deep_{i}",
                name=f"Deep {i}",
                parent_region_id=None if i == 0 else f"deep_{i - 1}",
                order=0,
            )
            for i in range(1200)
        ]
        diags_deep_iter = validate_semantic_region_hierarchy(
            very_deep_records, max_regions=2000, max_depth=16
        )
        self.assertIn("region_hierarchy_depth_exceeded", {d.code for d in diags_deep_iter})

    def test_17_deterministic_serialization_roundtrip_and_duplicate_yaml_keys(self) -> None:
        raw_unsorted = {
            "schemaVersion": "1.0",
            "regions": [
                {
                    "regionId": "region_nail",
                    "name": "Nail",
                    "parentRegionId": "region_index",
                    "description": "Fingernail",
                    "order": 0,
                },
                {
                    "regionId": "region_hand",
                    "name": "Right Hand",
                    "parentRegionId": None,
                    "description": "Hand region",
                    "order": 0,
                },
                {
                    "regionId": "region_index",
                    "name": "Index Finger",
                    "parentRegionId": "region_hand",
                    "description": "Index finger",
                    "order": 1,
                },
                {
                    "regionId": "region_thumb",
                    "name": "Thumb",
                    "parentRegionId": "region_hand",
                    "description": "Thumb",
                    "order": 0,
                },
            ],
        }
        doc = parse_semantic_region_document(raw_unsorted)
        yaml_text_1 = dump_semantic_region_yaml(doc)
        reparsed = parse_semantic_region_document(load_yaml_string(yaml_text_1, source=SEMANTIC_REGION_FILENAME))
        yaml_text_2 = dump_semantic_region_yaml(reparsed)
        self.assertEqual(yaml_text_1, yaml_text_2)
        self.assertEqual(
            [r.region_id for r in reparsed.regions],
            ["region_hand", "region_thumb", "region_index", "region_nail"],
        )

        # Duplicate YAML keys must be rejected by yaml_loader
        dup_yaml = (
            "schemaVersion: '1.0'\n"
            "regions:\n"
            "  - regionId: region_a\n"
            "    name: First\n"
            "    name: Second\n"
            "    parentRegionId: null\n"
            "    order: 0\n"
        )
        with self.assertRaises(YAMLLoadError):
            load_yaml_string(dup_yaml, source=SEMANTIC_REGION_FILENAME)

        # Programmatically invalid record rejected by serializer
        bad_doc = SemanticRegionDocument(
            schema_version="1.0",
            regions=(SemanticRegionRecord(region_id="BAD_ID", name="Bad", order=0),),
            has_document=True,
        )
        with self.assertRaises(SemanticRegionValidationError):
            serialize_semantic_region_document(bad_doc)


class SemanticRegionIntegrationTests(unittest.TestCase):
    """Loader, DraftStorage, DraftValidationService, CompositionEngine, and API integration."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="anat304a_")
        self.data_dir = Path(self._tmp.name)
        self.registry = PluginRegistry()
        self.registry.register_family(HumanFamilyPlugin())
        self.storage = DraftStorage(self.data_dir)
        self.loader = ModelLoader(
            PACKAGED_MODELS_DIR,
            draft_storage=self.storage,
            registry=self.registry,
        )
        self.engine = CompositionEngine(self.registry)
        self.models = ModelService(self.loader, self.registry)
        self.presets = PresetService(self.data_dir)
        self.generation = GenerationService(self.registry, self.engine)
        self.drafts = DraftService(
            self.loader,
            self.registry,
            self.storage,
            composition_engine=self.engine,
            preset_service=self.presets,
        )
        self.validator = DraftValidationService(
            self.models,
            self.registry,
            draft_storage=self.storage,
            preset_service=self.presets,
        )
        self.router = APIRouter(
            self.models,
            self.presets,
            self.generation,
            draft_service=self.drafts,
            draft_validation_service=self.validator,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_18_and_19_packaged_human_unchanged_and_no_implicit_binding(self) -> None:
        human_before = _dir_tree_digest(PACKAGED_MODELS_DIR / "human")
        self.assertFalse((PACKAGED_MODELS_DIR / "human" / SEMANTIC_REGION_FILENAME).exists())

        status, payload = self.router.handle_get("/api/models/human/semantic-regions")
        self.assertEqual(status, HTTPStatus.OK)
        self.assertEqual(payload["modelId"], "human")
        self.assertEqual(payload["schemaVersion"], "1.0")
        self.assertEqual(payload["regions"], [])
        self.assertEqual(payload["count"], 0)
        self.assertTrue(str(payload["modelRevision"]).startswith("sha256:"))

        # Confirm zero files created and packaged human bit-for-bit identical
        self.assertFalse((PACKAGED_MODELS_DIR / "human" / SEMANTIC_REGION_FILENAME).exists())
        self.assertEqual(human_before, _dir_tree_digest(PACKAGED_MODELS_DIR / "human"))

        # Confirm human validation passes cleanly
        report = self.validator.validate_model("human", include_geometry=False)
        self.assertEqual(report["status"], "valid")

    def test_20_synthetic_non_human_plugin_compatibility(self) -> None:
        custom_models_root = self.data_dir / "custom_packaged"
        mdir = _write_synthetic_non_human_model(custom_models_root, "robot_mk1")

        reg = PluginRegistry()
        reg.register_family(_SyntheticRobotFamily())

        # Loads without semantic_regions.yaml
        loader = ModelLoader(custom_models_root, registry=reg)
        model_no_regions = loader.load("robot_mk1")
        self.assertEqual(model_no_regions.semantic_regions.regions, ())
        self.assertFalse(model_no_regions.semantic_regions.has_document)

        # Loads with robot-specific semantic_regions.yaml (zero human assumptions)
        robot_regions = SemanticRegionDocument(
            schema_version="1.0",
            regions=(
                SemanticRegionRecord("chassis_frame", "Chassis Frame", None, "Main frame", 0),
                SemanticRegionRecord("left_actuator", "Actuator", "chassis_frame", "Left drive", 0),
                SemanticRegionRecord("right_actuator", "Actuator", "chassis_frame", "Right drive", 1),
            ),
            has_document=True,
        )
        (mdir / SEMANTIC_REGION_FILENAME).write_text(
            dump_semantic_region_yaml(robot_regions), encoding="utf-8"
        )
        loader.clear_cache()
        model_with_regions = loader.load("robot_mk1")
        self.assertTrue(model_with_regions.semantic_regions.has_document)
        self.assertEqual(len(model_with_regions.semantic_regions.regions), 3)

        svc = ModelService(loader, reg)
        validator = DraftValidationService(svc, reg)
        report = validator.validate_model("robot_mk1", include_geometry=True)
        self.assertEqual(report["status"], "valid")
        api_regions = svc.get_semantic_regions("robot_mk1")
        self.assertEqual(api_regions["count"], 3)
        self.assertEqual(api_regions["regions"][0]["regionId"], "chassis_frame")

    def test_21_and_22_catalog_isolation_validation_and_readonly_api(self) -> None:
        # Create two drafts: one valid with semantic regions, one invalid
        valid_draft = self.drafts.create_draft_from_model("human", name="Valid Regions Draft")
        bad_draft = self.drafts.create_draft_from_model("human", name="Broken Regions Draft")

        valid_id = valid_draft["modelId"]
        valid_draft_id = valid_draft["draftId"]
        bad_id = bad_draft["modelId"]
        bad_draft_id = bad_draft["draftId"]

        valid_content_dir = self.storage.resolve_draft_content_dir(
            self.storage.resolve_draft_dir(valid_draft_id)
        )
        valid_doc = SemanticRegionDocument(
            schema_version="1.0",
            regions=(
                SemanticRegionRecord("region_right_hand", "Right Hand", None, "Hand", 0),
                SemanticRegionRecord("region_index_finger", "Index Finger", "region_right_hand", "", 0),
                SemanticRegionRecord("region_index_finger_nail", "Nail", "region_index_finger", "", 0),
            ),
            has_document=True,
        )
        (valid_content_dir / SEMANTIC_REGION_FILENAME).write_text(
            dump_semantic_region_yaml(valid_doc), encoding="utf-8"
        )

        # Write broken semantic_regions.yaml (cycle + embedded mesh field) to bad draft
        bad_content_dir = self.storage.resolve_draft_content_dir(
            self.storage.resolve_draft_dir(bad_draft_id)
        )
        (bad_content_dir / SEMANTIC_REGION_FILENAME).write_text(
            dump_yaml(
                {
                    "schemaVersion": "1.0",
                    "regions": [
                        {
                            "regionId": "region_a",
                            "name": "A",
                            "parentRegionId": "region_b",
                            "order": 0,
                        },
                        {
                            "regionId": "region_b",
                            "name": "B",
                            "parentRegionId": "region_a",
                            "order": 0,
                        },
                    ],
                }
            ),
            encoding="utf-8",
        )
        self.loader.clear_cache()

        # Catalog isolates ONLY bad_id; human and valid_id stay healthy
        status, catalog = self.router.handle_get("/api/models")
        self.assertEqual(status, HTTPStatus.OK)
        healthy_ids = {m["modelId"] for m in catalog["models"]}
        self.assertIn("human", healthy_ids)
        self.assertIn(valid_id, healthy_ids)
        self.assertNotIn(bad_id, healthy_ids)

        bad_errors = [
            e for e in catalog["errors"] if e["modelId"] in (bad_id, bad_draft_id)
        ]
        self.assertEqual(len(bad_errors), 1)
        self.assertEqual(bad_errors[0]["code"], "invalid_model")
        self.assertEqual(bad_errors[0]["recoveryCode"], "invalid_semantic_regions")
        self.assertNotIn(str(self.data_dir), bad_errors[0]["error"])

        # Valid draft GET /semantic-regions succeeds with canonical order
        st_ok, ok_payload = self.router.handle_get(f"/api/models/{valid_id}/semantic-regions")
        self.assertEqual(st_ok, HTTPStatus.OK)
        self.assertEqual(ok_payload["modelId"], valid_id)
        self.assertEqual(ok_payload["schemaVersion"], "1.0")
        self.assertEqual(ok_payload["count"], 3)
        self.assertEqual(
            [r["regionId"] for r in ok_payload["regions"]],
            ["region_right_hand", "region_index_finger", "region_index_finger_nail"],
        )

        # Bad draft GET /semantic-regions returns 422 with structured diagnostics and NO host paths
        st_bad, bad_payload = self.router.handle_get(f"/api/models/{bad_id}/semantic-regions")
        self.assertEqual(st_bad, HTTPStatus.UNPROCESSABLE_ENTITY)
        self.assertEqual(bad_payload["code"], "invalid_semantic_regions")
        self.assertTrue(bad_payload["diagnostics"])
        self.assertIn("region_hierarchy_cycle", {d["code"] for d in bad_payload["diagnostics"]})
        serialized_bad = str(bad_payload)
        self.assertNotIn(str(self.data_dir), serialized_bad)

        # DraftValidationService reports structured semantic_regions diagnostics cleanly
        st_val, val_report = self.router.handle_get(
            f"/api/models/{bad_id}/validate", {"includeGeometry": ["false"]}
        )
        self.assertEqual(st_val, HTTPStatus.OK)
        self.assertEqual(val_report["status"], "invalid")
        self.assertEqual(val_report["stages"]["schema"], "failed")
        self.assertEqual(val_report["recovery"]["code"], "invalid_semantic_regions")
        self.assertIn("region_hierarchy_cycle", {d["code"] for d in val_report["diagnostics"]})

        # Unknown model -> 404
        st_404, _ = self.router.handle_get("/api/models/nonexistent_model_xyz/semantic-regions")
        self.assertEqual(st_404, HTTPStatus.NOT_FOUND)

        # Collection-level PATCH/DELETE without region_id remain 404; POST without revision is 400
        st_post, post_err = self.router.handle_post(f"/api/models/{valid_id}/semantic-regions", {})
        self.assertEqual(st_post, HTTPStatus.BAD_REQUEST)
        self.assertEqual(post_err.get("code"), "invalid_request")
        st_patch, _ = self.router.handle_patch(f"/api/models/{valid_id}/semantic-regions", {})
        self.assertEqual(st_patch, HTTPStatus.NOT_FOUND)
        st_del, _ = self.router.handle_delete(f"/api/models/{valid_id}/semantic-regions")
        self.assertEqual(st_del, HTTPStatus.NOT_FOUND)

    def test_23_and_24_zero_mutation_revisions_snapshots_and_geometry_cache_invariance(self) -> None:
        draft = self.drafts.create_draft_from_model("human", name="Snapshot Revision Draft")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]
        draft_root = self.storage.resolve_draft_dir(draft_id)
        content_dir = self.storage.resolve_draft_content_dir(draft_root)

        # Before adding semantic_regions.yaml: historical snapshot without file
        before_tree = _dir_tree_digest(draft_root)
        rev_before = compute_model_revision(content_dir)
        model_before = self.loader.load(model_id)
        geom_rev_before = model_before.geometry_config_revision

        # Read-only API & validation must not mutate disk, snapshots, CURRENT, or revisions
        st1, p1 = self.router.handle_get(f"/api/models/{model_id}/semantic-regions")
        self.assertEqual(st1, HTTPStatus.OK)
        self.assertEqual(p1["count"], 0)
        self.assertEqual(p1["modelRevision"], rev_before)
        val_before = self.validator.validate_model(model_id, include_geometry=False)
        self.assertEqual(val_before["status"], "valid")
        self.assertEqual(before_tree, _dir_tree_digest(draft_root))

        # Populate CompositionEngine cache before adding semantic_regions.yaml
        engine = CompositionEngine(self.registry)
        opts = GenerationOptions(resolution="low", enabled_components=("head",))
        result_before = engine.generate(model_before, model_before.default_values(), opts)
        cache_keys_before = list(engine._cache.keys())

        # Add semantic_regions.yaml -> modelRevision advances, geometryConfigRevision & procedural output/cache stay identical
        doc = SemanticRegionDocument(
            schema_version="1.0",
            regions=(
                SemanticRegionRecord("region_head", "Head", None, "Head region", 0),
                SemanticRegionRecord("region_nose", "Nose", "region_head", "Nose region", 0),
            ),
            has_document=True,
        )
        (content_dir / SEMANTIC_REGION_FILENAME).write_text(
            dump_semantic_region_yaml(doc), encoding="utf-8"
        )
        self.loader.clear_cache()

        rev_after = compute_model_revision(content_dir)
        model_after = self.loader.load(model_id)
        geom_rev_after = model_after.geometry_config_revision

        self.assertNotEqual(rev_before, rev_after)
        self.assertEqual(model_after.model_revision, rev_after)
        self.assertEqual(geom_rev_before, geom_rev_after)
        self.assertEqual(
            compute_geometry_config_revision(model_before),
            compute_geometry_config_revision(model_after),
        )

        # CompositionEngine cache key, cache hit, & geometry remain unchanged
        result_after = engine.generate(model_after, model_after.default_values(), opts)
        self.assertEqual(list(engine._cache.keys()), cache_keys_before)
        self.assertIn("head", result_after.cache_hits)
        meshes_before = result_before.components["head"].meshes
        meshes_after = result_after.components["head"].meshes
        self.assertEqual(set(meshes_before.keys()), set(meshes_after.keys()))
        for mesh_name in meshes_before:
            self.assertEqual(
                meshes_before[mesh_name].positions,
                meshes_after[mesh_name].positions,
            )

        # Cloning a draft that has semantic_regions.yaml preserves it cleanly
        cloned = self.drafts.create_draft_from_model(model_id, name="Cloned With Regions")
        st_clone, clone_payload = self.router.handle_get(
            f"/api/models/{cloned['modelId']}/semantic-regions"
        )
        self.assertEqual(st_clone, HTTPStatus.OK)
        self.assertEqual(clone_payload["count"], 2)
        self.assertEqual(
            [r["regionId"] for r in clone_payload["regions"]],
            ["region_head", "region_nose"],
        )

    def test_25_symlink_semantic_regions_rejected_in_user_draft(self) -> None:
        draft = self.drafts.create_draft_from_model("human", name="Symlink Test Draft")
        draft_id = draft["draftId"]
        content_dir = self.storage.resolve_draft_content_dir(
            self.storage.resolve_draft_dir(draft_id)
        )
        external = self.data_dir / "outside_regions.yaml"
        external.write_text("schemaVersion: '1.0'\nregions: []\n", encoding="utf-8")
        link_path = content_dir / SEMANTIC_REGION_FILENAME
        try:
            os.symlink(external, link_path)
        except (OSError, NotImplementedError):
            self.skipTest("OS does not permit unprivileged symlink creation.")

        self.loader.clear_cache()
        with self.assertRaises(SchemaValidationError):
            load_model_definition(
                content_dir,
                origin=ORIGIN_USER_DEFINED,
                expected_draft_id=draft_id,
                root_boundary=self.storage.drafts_dir,
                registry=self.registry,
            )


if __name__ == "__main__":
    unittest.main()
