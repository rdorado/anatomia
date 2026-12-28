"""Unit tests for ANAT-206 model-aware backend generation, stats fallback, and OBJ export.

Uses strictly synthetic in-memory models and plugins so data/models/ and
python_backend/tests/fixtures/baseline.json remain untouched.
"""

from __future__ import annotations

from array import array
import unittest
from typing import Any, Dict

from python_backend.core.mesh import MeshData
from python_backend.models.base import (
    ComponentOutput,
    ComponentPlugin,
    GenerationOptions,
    ModelFamilyPlugin,
)
from python_backend.models.composition import CompositionEngine
from python_backend.models.registry import PluginRegistry
from python_backend.schemas.model_schema import (
    ComponentDescriptor,
    CoordinateSystemSpec,
    ModelDefinition,
)
from python_backend.schemas.parameter_schema import (
    CategoryDefinition,
    ParameterDefinition,
)
from python_backend.services.generation_service import GenerationService


def _make_box_mesh(width: float, height: float, y_offset: float = 0.0) -> MeshData:
    hw = width * 0.5
    positions = array(
        "f",
        [
            -hw, y_offset, 0.0,
            hw, y_offset, 0.0,
            hw, y_offset + height, 0.0,
            -hw, y_offset + height, 0.0,
        ],
    )
    normals = array("f", [0.0, 0.0, 1.0] * 4)
    uvs = array("f", [0.0, 0.0, 1.0, 0.0, 1.0, 1.0, 0.0, 1.0])
    indices = array("I", [0, 1, 2, 0, 2, 3])
    return MeshData(
        positions=positions,
        normals=normals,
        uvs=uvs,
        indices=indices,
    ).finalize()


class _SyntheticFamilyPlugin(ModelFamilyPlugin):
    family_id = "synthetic_mech"

    def get_component_plugins(self):
        return {
            "synthetic_chassis": _ChassisComponentPlugin(),
            "synthetic_wing": _WingComponentPlugin(),
        }

    def randomize_parameters(
        self, model: ModelDefinition, current: Dict[str, Any] | None = None
    ) -> Dict[str, Any]:
        return model.default_values()


class _ChassisComponentPlugin(ComponentPlugin):
    plugin_id = "synthetic_chassis"

    def generate(
        self,
        model: ModelDefinition,
        params: Dict[str, Any],
        options: GenerationOptions,
        required_attachments: Dict[str, Any],
    ) -> ComponentOutput:
        span = float(params.get("wingSpan", 2.0))
        y_base = -2.5 if options.resolution == "high" else -1.5
        hull = _make_box_mesh(span, 1.2, y_offset=y_base)
        return ComponentOutput(
            component_id="chassis",
            meshes={"hull": hull},
            metadata={"materials": {"hull": "Alloy_Matte"}},
        )


class _WingComponentPlugin(ComponentPlugin):
    plugin_id = "synthetic_wing"

    def generate(
        self,
        model: ModelDefinition,
        params: Dict[str, Any],
        options: GenerationOptions,
        required_attachments: Dict[str, Any],
    ) -> ComponentOutput:
        span = float(params.get("wingSpan", 2.0))
        wing = _make_box_mesh(span * 1.5, 0.4, y_offset=-0.2)
        return ComponentOutput(
            component_id="wing",
            meshes={"foil": wing},
            metadata={"material": "Carbon_Trim"},
        )


def _build_synthetic_model(
    model_id: str = "mech_drone",
    export_obj: bool = True,
    export_mtl: bool = True,
    default_span: float = 2.0,
) -> ModelDefinition:
    return ModelDefinition(
        schema_version="1.0",
        model_id=model_id,
        model_version="1.4.0",
        family="synthetic_mech",
        label="Synthetic Mech",
        description="Synthetic test model for ANAT-206.",
        plugin="synthetic_mech",
        coordinate_system=CoordinateSystemSpec(units="meters"),
        capabilities={
            "exportObj": export_obj,
            "exportMtl": export_mtl,
            "materials": True,
        },
        resolutions={"low": {"detail": 4}, "medium": {"detail": 8}, "high": {"detail": 16}},
        modes=[{"id": "chassis", "label": "Chassis", "component": "chassis", "defaultCategory": "frame"}],
        categories=[CategoryDefinition(id="frame", label="Frame", group="chassis", order=0, component="chassis")],
        parameters={
            "wingSpan": ParameterDefinition(
                id="wingSpan",
                type="float",
                scope="component",
                group="chassis",
                component="chassis",
                affects_components=("chassis", "wing"),
                category="frame",
                order=0,
                label="Wing Span",
                default=default_span,
                min_value=0.5,
                max_value=5.0,
            ),
            "armored": ParameterDefinition(
                id="armored",
                type="boolean",
                scope="component",
                group="chassis",
                component="chassis",
                affects_components=("chassis",),
                category="frame",
                order=1,
                label="Armored",
                default=True,
            ),
        },
        components={
            "chassis": ComponentDescriptor(
                id="chassis",
                label="Chassis",
                plugin="synthetic_chassis",
                optional=False,
                default_enabled=True,
                meshes=("hull",),
                parameter_groups=("chassis",),
            ),
            "wing": ComponentDescriptor(
                id="wing",
                label="Wing",
                plugin="synthetic_wing",
                optional=True,
                default_enabled=False,
                dependencies=("chassis",),
                meshes=("foil",),
                parameter_groups=("chassis",),
            ),
        },
        anatomy={},
        profiles={},
        materials={
            "mtl": {
                "Alloy_Matte": {"Ka": [0.1, 0.1, 0.1], "Kd": [0.6, 0.62, 0.65], "Ks": [0.2, 0.2, 0.2], "Ns": 32.0, "d": 1.0, "illum": 2},
                "Carbon_Trim": {"Ka": [0.05, 0.05, 0.05], "Kd": [0.18, 0.19, 0.2], "Ks": [0.1, 0.1, 0.1], "Ns": 20.0, "d": 1.0, "illum": 2},
            }
        },
        presets=[],
        migrations=[],
    )


class TestModelAwareGenerationAndExport(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = PluginRegistry()
        self.registry.register_family(_SyntheticFamilyPlugin())
        self.engine = CompositionEngine(self.registry)
        self.service = GenerationService(self.registry, self.engine)

    def test_generic_generation_computes_ground_y_and_ignores_human_keys(self) -> None:
        model = _build_synthetic_model()
        resp = self.service.generate(
            model,
            {
                "resolution": "high",
                "components": ["chassis", "wing"],
                "values": {"wingSpan": 3.5, "armored": False, "gender": -0.9},
            },
        )

        self.assertEqual(resp["modelId"], "mech_drone")
        self.assertEqual(resp["resolution"], "high")
        self.assertEqual(resp["groundY"], -2.5)
        self.assertIn("chassis", resp["components"])
        self.assertIn("wing", resp["components"])
        self.assertNotIn("head", resp)
        self.assertNotIn("body", resp)
        self.assertEqual(resp["vertexCount"], 8)
        self.assertEqual(resp["triangleCount"], 4)

    def test_estimate_stats_fallback_for_non_human_family(self) -> None:
        model = _build_synthetic_model()
        stats_single = self.service.estimate_stats(
            model, {"resolution": "medium", "components": ["chassis"]}
        )
        stats_both = self.service.estimate_stats(
            model, {"resolution": "medium", "components": ["chassis", "wing"]}
        )

        self.assertEqual(stats_single["vertices"], 4)
        self.assertEqual(stats_single["triangles"], 2)
        self.assertGreater(stats_single["approxMB"], 0.0)
        self.assertEqual(stats_both["vertices"], 8)
        self.assertEqual(stats_both["triangles"], 4)

    def test_model_aware_obj_export_uses_custom_materials_and_respects_capabilities(self) -> None:
        model = _build_synthetic_model()
        result = self.service.export_obj(
            model,
            {
                "resolution": "medium",
                "components": ["chassis", "wing"],
                "values": {"wingSpan": 3.0},
                "includeMtl": True,
                "filename": "recon-drone.obj",
            },
        )

        self.assertEqual(result["filename"], "recon-drone.obj")
        self.assertEqual(result["mtlFilename"], "recon-drone.mtl")
        self.assertIn("# Anatomia 3D Model Mesh Generator", result["objContent"])
        self.assertIn("# Model: mech_drone v1.4.0", result["objContent"])
        self.assertIn("# Scope: components (chassis, wing)", result["objContent"])
        self.assertIn("o chassis_hull", result["objContent"])
        self.assertIn("o wing_foil", result["objContent"])
        self.assertIn("usemtl Alloy_Matte", result["objContent"])
        self.assertIn("usemtl Carbon_Trim", result["objContent"])
        self.assertNotIn("Skin_Sculpt", result["objContent"])
        self.assertIn("newmtl Alloy_Matte", result["mtlContent"] or "")
        self.assertIn("newmtl Carbon_Trim", result["mtlContent"] or "")

        # Capability exportMtl: false disables MTL even if requested
        no_mtl_model = _build_synthetic_model(export_mtl=False)
        no_mtl_res = self.service.export_obj(
            no_mtl_model, {"resolution": "low", "includeMtl": True}
        )
        self.assertIsNone(no_mtl_res["mtlFilename"])
        self.assertIsNone(no_mtl_res["mtlContent"])
        self.assertNotIn("mtllib", no_mtl_res["objContent"])

        # Capability exportObj: false raises ValueError (HTTP 400 in router)
        no_obj_model = _build_synthetic_model(export_obj=False)
        with self.assertRaisesRegex(ValueError, "does not support OBJ export"):
            self.service.export_obj(no_obj_model, {"resolution": "low"})

    def test_cross_model_cache_isolation(self) -> None:
        model_a = _build_synthetic_model(model_id="drone_alpha", default_span=1.0)
        model_b = _build_synthetic_model(model_id="drone_beta", default_span=4.0)

        res_a = self.service.generate(model_a, {"resolution": "low"})
        res_b = self.service.generate(model_b, {"resolution": "low"})
        res_a_cached = self.service.generate(model_a, {"resolution": "low"})

        self.assertEqual(res_a["cacheMisses"], ["chassis"])
        self.assertEqual(res_b["cacheMisses"], ["chassis"])
        self.assertEqual(res_a_cached["cacheHits"], ["chassis"])
        self.assertNotEqual(
            res_a["components"]["chassis"]["meshes"]["hull"]["bboxMax"][0],
            res_b["components"]["chassis"]["meshes"]["hull"]["bboxMax"][0],
        )


if __name__ == "__main__":
    unittest.main()
