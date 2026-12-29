"""Unit tests for ANAT-222A backend component selection, dependency resolution, and invalid component handling.

Runs strictly against real packaged human model (read-only) and in-memory synthetic
models so data/models/ and python_backend/tests/fixtures/baseline.json remain untouched.
"""

from __future__ import annotations

from array import array
from pathlib import Path
import tempfile
import unittest
from typing import Any, Dict

from python_backend.api.router import APIRouter
from python_backend.core.mesh import MeshData
from python_backend.models.attachments import AttachmentPoint
from python_backend.models.base import (
    ComponentOutput,
    ComponentPlugin,
    GenerationOptions,
    ModelFamilyPlugin,
)
from python_backend.models.composition import CompositionEngine
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.model_schema import (
    AttachmentDecl,
    ComponentDescriptor,
    CoordinateSystemSpec,
    ModelDefinition,
)
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService


def _make_quad(y0: float, y1: float) -> MeshData:
    positions = array(
        "f",
        [
            -1.0, y0, 0.0,
            1.0, y0, 0.0,
            1.0, y1, 0.0,
            -1.0, y1, 0.0,
        ],
    )
    normals = array("f", [0.0, 0.0, 1.0] * 4)
    uvs = array("f", [0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0])
    indices = array("I", [0, 1, 2, 0, 2, 3])
    return MeshData(positions=positions, normals=normals, uvs=uvs, indices=indices).finalize()


class _ChainFamilyPlugin(ModelFamilyPlugin):
    family_id = "chain_mech"

    def get_component_plugins(self):
        return {
            "chain.chassis": _ChainChassisPlugin(),
            "chain.thrusters": _ChainThrustersPlugin(),
            "chain.wings": _ChainWingsPlugin(),
        }

    def randomize_parameters(
        self, model: ModelDefinition, current: Dict[str, Any] | None = None
    ) -> Dict[str, Any]:
        return model.default_values()


class _ChainChassisPlugin(ComponentPlugin):
    plugin_id = "chain.chassis"

    def generate(self, model, params, options, required_attachments) -> ComponentOutput:
        return ComponentOutput(
            component_id="chassis",
            meshes={"hull": _make_quad(0.0, 1.0)},
            attachments={
                "thruster_mount": AttachmentPoint(
                    name="thruster_mount",
                    kind="socket",
                    position=(0.0, 1.0, 0.0),
                )
            },
        )


class _ChainThrustersPlugin(ComponentPlugin):
    plugin_id = "chain.thrusters"

    def generate(self, model, params, options, required_attachments) -> ComponentOutput:
        mount = required_attachments["thruster_mount"]
        base_y = mount.position[1]
        return ComponentOutput(
            component_id="thrusters",
            meshes={"nozzles": _make_quad(base_y, base_y + 1.0)},
            attachments={
                "wing_pylon": AttachmentPoint(
                    name="wing_pylon",
                    kind="socket",
                    position=(0.0, base_y + 1.0, 0.0),
                )
            },
        )


class _ChainWingsPlugin(ComponentPlugin):
    plugin_id = "chain.wings"

    def generate(self, model, params, options, required_attachments) -> ComponentOutput:
        pylon = required_attachments["wing_pylon"]
        base_y = pylon.position[1]
        return ComponentOutput(
            component_id="wings",
            meshes={"foils": _make_quad(base_y, base_y + 0.5)},
        )


class TestDeveloperComponentPreviewBackend(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        repo_root = Path(__file__).resolve().parents[2]
        self.registry = PluginRegistry()
        self.registry.register_family(HumanFamilyPlugin())
        self.loader = ModelLoader(repo_root / "data" / "models")
        self.engine = CompositionEngine(self.registry)
        self.model_service = ModelService(self.loader, self.registry)
        self.preset_service = PresetService(Path(self._tmp.name) / "presets.json")
        self.generation_service = GenerationService(self.registry, self.engine)
        self.router = APIRouter(
            self.model_service,
            self.preset_service,
            self.generation_service,
        )

    def test_human_head_only_body_only_and_full_character_generation(self) -> None:
        # 1. Head only
        status_head, resp_head = self.router.handle_post(
            "/api/models/human/generate",
            {"resolution": "low", "components": ["head"]},
        )
        self.assertEqual(status_head, 200)
        self.assertIn("head", resp_head["components"])
        self.assertNotIn("body", resp_head["components"])
        self.assertEqual(resp_head["includeBody"], False)

        # 2. Body only -> backend resolves head dependency internally so body attaches to neck_base
        status_body, resp_body = self.router.handle_post(
            "/api/models/human/generate",
            {"resolution": "low", "components": ["body"]},
        )
        self.assertEqual(status_body, 200)
        self.assertIn("body", resp_body["components"])
        self.assertIn("head", resp_body["components"])
        self.assertEqual(resp_body["includeBody"], True)
        self.assertIn("torso", resp_body["components"]["body"]["meshes"])
        self.assertGreater(resp_body["components"]["body"]["vertexCount"], 0)

        # 3. Full character
        status_full, resp_full = self.router.handle_post(
            "/api/models/human/generate",
            {"resolution": "low", "components": ["head", "body"]},
        )
        self.assertEqual(status_full, 200)
        self.assertIn("head", resp_full["components"])
        self.assertIn("body", resp_full["components"])
        self.assertEqual(
            resp_body["components"]["body"]["vertexCount"],
            resp_full["components"]["body"]["vertexCount"],
        )

    def test_invalid_component_id_returns_http_400(self) -> None:
        status, payload = self.router.handle_post(
            "/api/models/human/generate",
            {"resolution": "low", "components": ["invalid_part"]},
        )
        self.assertEqual(status, 400)
        self.assertIn("Unknown component ID", payload.get("error", ""))
        self.assertIn("invalid_part", payload.get("error", ""))

    def test_transitive_dependency_resolution_for_synthetic_three_component_model(self) -> None:
        reg = PluginRegistry()
        reg.register_family(_ChainFamilyPlugin())
        engine = CompositionEngine(reg)
        service = GenerationService(reg, engine)

        model = ModelDefinition(
            schema_version="1.0",
            model_id="chain_drone",
            model_version="1.0.0",
            family="chain_mech",
            label="Chain Drone",
            description="Transitive dependency test model",
            plugin="chain_mech",
            coordinate_system=CoordinateSystemSpec(units="meters"),
            capabilities={},
            resolutions={"low": {"detail": 4}},
            modes=[],
            categories=[],
            parameters={},
            components={
                "chassis": ComponentDescriptor(
                    id="chassis",
                    label="Chassis",
                    plugin="chain.chassis",
                    optional=False,
                    default_enabled=True,
                    meshes=("hull",),
                    attachments=(
                        AttachmentDecl(name="thruster_mount", kind="socket", direction="provides"),
                    ),
                ),
                "thrusters": ComponentDescriptor(
                    id="thrusters",
                    label="Thrusters",
                    plugin="chain.thrusters",
                    optional=True,
                    default_enabled=False,
                    dependencies=("chassis",),
                    meshes=("nozzles",),
                    attachments=(
                        AttachmentDecl(name="thruster_mount", kind="socket", direction="requires"),
                        AttachmentDecl(name="wing_pylon", kind="socket", direction="provides"),
                    ),
                ),
                "wings": ComponentDescriptor(
                    id="wings",
                    label="Wings",
                    plugin="chain.wings",
                    optional=True,
                    default_enabled=False,
                    dependencies=("thrusters",),
                    meshes=("foils",),
                    attachments=(
                        AttachmentDecl(name="wing_pylon", kind="socket", direction="requires"),
                    ),
                ),
            },
            anatomy={},
            profiles={},
            materials={},
            presets=[],
            migrations=[],
        )

        # Requesting only 'wings' resolves chassis -> thrusters -> wings via attachments
        resp = service.generate(model, {"resolution": "low", "components": ["wings"]})
        self.assertEqual(list(resp["components"].keys()), ["chassis", "thrusters", "wings"])
        self.assertEqual(resp["components"]["wings"]["meshes"]["foils"]["bboxMin"][1], 2.0)
        self.assertEqual(resp["components"]["wings"]["meshes"]["foils"]["bboxMax"][1], 2.5)

        # Requesting unknown component raises ValueError
        with self.assertRaisesRegex(ValueError, "Unknown component ID"):
            service.generate(model, {"resolution": "low", "components": ["wings", "ghost"]})


if __name__ == "__main__":
    unittest.main()
