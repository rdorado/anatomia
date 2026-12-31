"""Automated tests for ANAT-225A: Complete Draft Validation Contract."""

from __future__ import annotations

import copy
import dataclasses
import shutil
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, Tuple

from python_backend.api.router import APIRouter
from python_backend.core.mesh import MeshData, build_uv_sphere
from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_file
from python_backend.models.base import (
    ComponentOutput,
    ComponentPlugin,
    GenerationOptions,
    ModelFamilyPlugin,
)
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import DraftStorage
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human import metrics as human_metrics
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.model_schema import ModelDefinition
from python_backend.services.draft_service import DraftService
from python_backend.services.draft_validator import (
    STATUS_INVALID,
    STATUS_VALID,
    STATUS_VALID_WITH_WARNINGS,
    STATUS_VALIDATION_FAILED,
    DraftValidationService,
    validate_model_definition_complete,
)
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


class _MinimalNonHumanComponent(ComponentPlugin):
    plugin_id = "minimal_orb.shell"

    def generate(
        self,
        model: ModelDefinition,
        params: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, Any],
    ) -> ComponentOutput:
        radius = float(params.get("radius", 1.0))
        segs = int(model.resolutions[options.resolution].get("segs", 8))
        mesh: MeshData = build_uv_sphere(radius, segs, segs, (0.0, 0.0, 0.0))
        return ComponentOutput(component_id="shell", meshes={"shell": mesh})


class _MinimalNonHumanFamily(ModelFamilyPlugin):
    family_id = "minimal_orb"

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {"minimal_orb.shell": _MinimalNonHumanComponent()}


class _ExplodingValidatorFamily(ModelFamilyPlugin):
    family_id = "exploding_orb"

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {"minimal_orb.shell": _MinimalNonHumanComponent()}

    def validate_configuration(self, model: ModelDefinition):
        raise RuntimeError("Simulated unexpected plugin validator crash")


def _write_minimal_orb_model(root: Path, *, plugin: str = "minimal_orb", model_id: str = "orb_draft") -> Path:
    model_dir = root / model_id
    (model_dir / "components").mkdir(parents=True, exist_ok=True)
    (model_dir / "manifest.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "draft_id": model_id,
                "model_id": model_id,
                "model_version": "0.1.0",
                "family": "orb",
                "label": "Minimal Orb Draft",
                "description": "Synthetic non-human model",
                "plugin": plugin,
                "status": "draft",
                "origin": "user-defined",
                "created_at": "2026-12-29T00:00:00Z",
                "updated_at": "2026-12-29T00:00:00Z",
                "resolutions": {"low": {"segs": 18}},
                "modes": [],
                "components": ["components/shell.yaml"],
            }
        ),
        encoding="utf-8",
    )
    (model_dir / "parameters.yaml").write_text(
        dump_yaml(
            {
                "schema_version": "1.0",
                "categories": [{"id": "shape", "label": "Shape", "mode": "face", "order": 1}],
                "parameters": {
                    "radius": {
                        "type": "float",
                        "label": "Radius",
                        "category": "shape",
                        "group": "face",
                        "order": 1,
                        "default": 1.0,
                        "min": 0.2,
                        "max": 3.0,
                        "step": 0.05,
                    }
                },
            }
        ),
        encoding="utf-8",
    )
    (model_dir / "components" / "shell.yaml").write_text(
        dump_yaml(
            {
                "id": "shell",
                "label": "Shell",
                "plugin": "minimal_orb.shell",
                "optional": False,
                "defaultEnabled": True,
                "dependencies": [],
                "parameterGroups": ["face"],
                "meshes": ["shell"],
            }
        ),
        encoding="utf-8",
    )
    return model_dir


class DraftValidationContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name) / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.storage = DraftStorage(self.data_dir, packaged_models_dir=_PACKAGED_MODELS_DIR)
        self.storage.ensure_initialized()
        self.registry = PluginRegistry()
        self.registry.register_family(HumanFamilyPlugin())
        self.registry.register_family(_MinimalNonHumanFamily())
        self.registry.register_family(_ExplodingValidatorFamily())
        self.loader = ModelLoader(_PACKAGED_MODELS_DIR, draft_storage=self.storage, registry=self.registry)
        self.engine = CompositionEngine(self.registry)
        self.model_service = ModelService(self.loader, self.registry)
        self.preset_service = PresetService(self.data_dir)
        self.draft_service = DraftService(
            self.loader,
            self.registry,
            self.storage,
            composition_engine=self.engine,
            preset_service=self.preset_service,
        )
        self.validator = DraftValidationService(
            self.model_service,
            self.registry,
            draft_storage=self.storage,
            preset_service=self.preset_service,
        )
        self.router = APIRouter(
            self.model_service,
            self.preset_service,
            GenerationService(self.registry, self.engine),
            draft_service=self.draft_service,
            draft_validation_service=self.validator,
        )

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _snapshot_tree(self, root: Path) -> Dict[str, bytes]:
        snap: Dict[str, bytes] = {}
        for p in sorted(root.rglob("*")):
            if p.is_file():
                snap[str(p.relative_to(root))] = p.read_bytes()
        return snap

    def test_01_valid_human_draft_deterministic_and_readiness_separation(self) -> None:
        created = self.draft_service.create_draft_from_model("human", name="ANAT 225A Valid")
        model_id = created["modelId"]

        status1, rep1 = self.router.handle_get(f"/api/models/{model_id}/validate")
        status2, rep2 = self.router.handle_get(f"/api/models/{model_id}/validate")

        self.assertEqual(status1, 200)
        self.assertEqual(status2, 200)
        self.assertEqual(rep1["status"], STATUS_VALID)
        self.assertTrue(rep1["valid"])
        self.assertTrue(rep1["readiness"]["readyToSave"])
        self.assertEqual(rep1["readiness"]["saveStatus"], "ready")
        self.assertFalse(rep1["readiness"]["publishingEvaluated"])
        self.assertIn("Publishing", rep1["readiness"]["publishingNote"])
        self.assertEqual(rep1["summary"]["errorCount"], 0)
        self.assertEqual(rep1["summary"]["warningCount"], 0)
        self.assertEqual(rep1["stages"]["geometry"], "passed")
        self.assertEqual(rep1, rep2)

        # includeGeometry=false works and skips geometry stage cleanly
        s_fast, rep_fast = self.router.handle_get(
            f"/api/models/{model_id}/validate", {"includeGeometry": ["false"]}
        )
        self.assertEqual(s_fast, 200)
        self.assertEqual(rep_fast["status"], STATUS_VALID)
        self.assertEqual(rep_fast["stages"]["geometry"], "skipped")

        # Invalid query flag & unknown model
        s_bad, _ = self.router.handle_get(
            f"/api/models/{model_id}/validate", {"includeGeometry": ["maybe"]}
        )
        self.assertEqual(s_bad, 400)
        s_missing, _ = self.router.handle_get("/api/models/nonexistent_225a/validate")
        self.assertEqual(s_missing, 404)

    def test_02_valid_with_warnings_distinguished_from_valid_and_invalid(self) -> None:
        created = self.draft_service.create_draft_from_model("human", name="ANAT 225A Warn")
        model_id = created["modelId"]
        model = self.loader.load(model_id)

        # Mild neck collar scale drift (0.72 < 0.80 warning threshold, >= 0.50 blocking threshold)
        warn_profiles = copy.deepcopy(model.profiles)
        warn_profiles["body"]["torso"]["stations"][0]["neckScale"] = 0.72
        cand = dataclasses.replace(model, profiles=warn_profiles)

        rep = validate_model_definition_complete(
            cand,
            registry=self.registry,
            preset_service=self.preset_service,
            include_geometry=True,
        )
        self.assertEqual(rep["status"], STATUS_VALID_WITH_WARNINGS)
        self.assertTrue(rep["valid"])
        self.assertTrue(rep["readiness"]["readyToSave"])
        self.assertEqual(rep["readiness"]["saveStatus"], "ready_with_warnings")
        self.assertGreaterEqual(rep["summary"]["warningCount"], 1)
        self.assertEqual(rep["summary"]["errorCount"], 0)
        self.assertTrue(any(w["code"] == "neck_seam_radius_drift" for w in rep["warnings"]))

    def test_03_invalid_expression_profile_and_attachment_diagnostics(self) -> None:
        created = self.draft_service.create_draft_from_model("human", name="ANAT 225A Invalid")
        model = self.loader.load(created["modelId"])

        # 1. Invalid expression (division by zero / unknown identifier)
        bad_anatomy = copy.deepcopy(model.anatomy)
        bad_anatomy["derivedHeadMetrics"]["nose_width"] = "1.0 / 0.0"
        rep_expr = validate_model_definition_complete(
            dataclasses.replace(model, anatomy=bad_anatomy),
            registry=self.registry,
            include_geometry=True,
        )
        self.assertEqual(rep_expr["status"], STATUS_INVALID)
        self.assertFalse(rep_expr["valid"])
        self.assertFalse(rep_expr["readiness"]["readyToSave"])
        self.assertEqual(rep_expr["readiness"]["saveStatus"], "blocked")
        self.assertTrue(any(e["code"] == "expression_validation_failed" for e in rep_expr["errors"]))
        self.assertEqual(rep_expr["stages"]["expressions"], "failed")
        self.assertEqual(rep_expr["stages"]["geometry"], "skipped")

        # 2. Invalid profile (reversed torso ratios)
        bad_profiles = copy.deepcopy(model.profiles)
        bad_profiles["body"]["torso"]["chestRatio"] = 0.60
        bad_profiles["body"]["torso"]["ribsRatio"] = 0.30
        rep_prof = validate_model_definition_complete(
            dataclasses.replace(model, profiles=bad_profiles),
            registry=self.registry,
            include_geometry=True,
        )
        self.assertEqual(rep_prof["status"], STATUS_INVALID)
        self.assertFalse(rep_prof["readiness"]["readyToSave"])
        self.assertEqual(rep_prof["stages"]["profiles"], "failed")
        self.assertTrue(any(e["category"] == "profile" for e in rep_prof["errors"]))

        # 3. Broken attachment / neck_base seam (passes Tier B schema bounds [-0.5, 0.5], triggers blocking Tier C error)
        broken_seam = copy.deepcopy(model.profiles)
        broken_seam["body"]["torso"]["neckAttachYOffset"] = -0.45
        rep_seam = validate_model_definition_complete(
            dataclasses.replace(model, profiles=broken_seam),
            registry=self.registry,
            include_geometry=True,
        )
        self.assertEqual(rep_seam["status"], STATUS_INVALID)
        self.assertFalse(rep_seam["readiness"]["readyToSave"])
        self.assertEqual(rep_seam["stages"]["geometry"], "failed")
        self.assertTrue(
            any(e["category"] == "attachment" and e["severity"] == "error" for e in rep_seam["errors"])
        )

    def test_04_missing_plugin_and_validator_exception(self) -> None:
        # 1. Missing plugin on synthetic draft
        _write_minimal_orb_model(self.storage.drafts_dir, plugin="missing_family_xyz", model_id="missing_plug_draft")
        status, rep_missing = self.router.handle_get("/api/models/missing_plug_draft/validate")
        self.assertEqual(status, 200)
        self.assertEqual(rep_missing["status"], STATUS_INVALID)
        self.assertFalse(rep_missing["readiness"]["readyToSave"])
        self.assertTrue(any(e["code"] == "plugin_unavailable" for e in rep_missing["errors"]))

        # 2. Unexpected validator exception -> validation_failed
        _write_minimal_orb_model(self.storage.drafts_dir, plugin="exploding_orb", model_id="exploding_draft")
        status_ex, rep_ex = self.router.handle_get("/api/models/exploding_draft/validate")
        self.assertEqual(status_ex, 200)
        self.assertEqual(rep_ex["status"], STATUS_VALIDATION_FAILED)
        self.assertFalse(rep_ex["valid"])
        self.assertFalse(rep_ex["readiness"]["readyToSave"])
        self.assertTrue(any(e["code"] == "validator_exception" for e in rep_ex["errors"]))

    def test_05_strict_non_destructive_isolation_and_non_human_compatibility(self) -> None:
        # Non-human plugin without human-specific schemas
        _write_minimal_orb_model(self.storage.drafts_dir, plugin="minimal_orb", model_id="clean_orb_draft")
        s_orb, rep_orb = self.router.handle_get("/api/models/clean_orb_draft/validate")
        self.assertEqual(s_orb, 200)
        self.assertEqual(rep_orb["status"], STATUS_VALID)
        self.assertTrue(rep_orb["readiness"]["readyToSave"])
        self.assertEqual(rep_orb["stages"]["geometry"], "passed")
        self.assertGreater(rep_orb["summary"]["vertexCount"], 0)

        # Isolation check on human draft: zero disk writes, zero cache pollution
        created = self.draft_service.create_draft_from_model("human", name="ANAT 225A Isolation")
        model_id = created["modelId"]

        self.loader.clear_cache()
        self.engine.clear_cache()
        human_metrics._GRAPH_CACHE.clear()
        before_disk = self._snapshot_tree(self.data_dir)

        s_val, rep_val = self.router.handle_get(f"/api/models/{model_id}/validate")
        self.assertEqual(s_val, 200)
        self.assertEqual(rep_val["status"], STATUS_VALID)

        after_disk = self._snapshot_tree(self.data_dir)
        self.assertEqual(before_disk, after_disk)
        self.assertEqual(len(self.loader._cache), 0)
        self.assertEqual(len(self.engine._cache), 0)
        self.assertEqual(len(human_metrics._GRAPH_CACHE), 0)


if __name__ == "__main__":
    unittest.main()
