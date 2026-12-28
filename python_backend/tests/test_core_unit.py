"""Unit tests for core math, mesh primitives, YAML parser, expressions, schema, loader, and registry."""

from __future__ import annotations

import base64
import math
import shutil
import tempfile
import unittest
from array import array
from pathlib import Path

from python_backend.core.expressions import CompiledMetricGraph, ExpressionError
from python_backend.core.math_utils import (
    catmull_rom,
    clamp,
    gauss,
    gauss2,
    hash01,
    hex_to_linear_rgb,
    lerp,
    sign,
    smoothstep,
)
from python_backend.core.mesh import (
    LoftStation,
    MeshData,
    MeshValidationError,
    build_tapered_tube,
    build_uv_sphere,
    loft_tube_geometry,
    merge_meshes,
    sample_loft,
)
from python_backend.core.serialization.yaml_loader import YAMLLoadError, load_yaml_string
from python_backend.models.loader import ModelLoader, ModelNotFoundError
from python_backend.models.registry import PluginNotFoundError, PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.parameter_schema import (
    ParameterDefinition,
    SchemaValidationError,
    parse_parameter_definitions,
)

ROOT = Path(__file__).resolve().parent.parent.parent
MODELS_DIR = ROOT / "data" / "models"


class MathUtilsTests(unittest.TestCase):
    def test_scalar_helpers(self) -> None:
        self.assertEqual(clamp(-2.0, 0.0, 1.0), 0.0)
        self.assertEqual(clamp(2.0, 0.0, 1.0), 1.0)
        self.assertEqual(clamp(0.4, 0.0, 1.0), 0.4)
        self.assertAlmostEqual(lerp(10.0, 20.0, 0.25), 12.5)
        self.assertEqual(smoothstep(0.0, 1.0, -1.0), 0.0)
        self.assertEqual(smoothstep(0.0, 1.0, 2.0), 1.0)
        self.assertAlmostEqual(smoothstep(0.0, 1.0, 0.5), 0.5)
        self.assertAlmostEqual(gauss(0.0, 1.0), 1.0)
        self.assertAlmostEqual(gauss(1.0, 1.0), math.exp(-0.5))
        self.assertAlmostEqual(gauss2(0.0, 0.0, 1.0, 2.0), 1.0)
        self.assertEqual(sign(-3.0), -1.0)
        self.assertEqual(sign(0.0), 0.0)
        self.assertEqual(sign(3.0), 1.0)
        h = hash01(42.0)
        self.assertGreaterEqual(h, 0.0)
        self.assertLess(h, 1.0)
        self.assertEqual(h, hash01(42.0))
        self.assertAlmostEqual(catmull_rom(0.0, 1.0, 2.0, 3.0, 0.0), 1.0)
        self.assertAlmostEqual(catmull_rom(0.0, 1.0, 2.0, 3.0, 1.0), 2.0)
        self.assertAlmostEqual(catmull_rom(0.0, 1.0, 2.0, 3.0, 0.5), 1.5)

    def test_hex_to_linear_rgb(self) -> None:
        self.assertEqual(hex_to_linear_rgb("#000000"), (0.0, 0.0, 0.0))
        r, g, b = hex_to_linear_rgb("#ffffff")
        self.assertAlmostEqual(r, 1.0, places=5)
        self.assertAlmostEqual(g, 1.0, places=5)
        self.assertAlmostEqual(b, 1.0, places=5)
        # Mid grey in sRGB converts darker in linear space
        mr, _, _ = hex_to_linear_rgb("#808080")
        self.assertTrue(0.20 < mr < 0.23)
        # Invalid fallback returns white
        self.assertEqual(hex_to_linear_rgb("bad"), (1.0, 1.0, 1.0))
        self.assertEqual(hex_to_linear_rgb("#zzzzzz"), (1.0, 1.0, 1.0))


class MeshPrimitivesTests(unittest.TestCase):
    def test_mesh_data_finalize_validate_and_payload_roundtrip(self) -> None:
        mesh = build_uv_sphere(0.5, 8, 6, (1.0, 2.0, 3.0))
        mesh.validate("sphere")
        self.assertEqual(mesh.vertex_count, 9 * 7)
        self.assertGreater(mesh.triangle_count, 0)
        self.assertIsNotNone(mesh.normals)
        # Bounding box centered around (1, 2, 3) with radius 0.5
        self.assertAlmostEqual(mesh.bbox_min[1], 1.5, places=5)
        self.assertAlmostEqual(mesh.bbox_max[1], 2.5, places=5)

        payload = mesh.to_payload()
        self.assertEqual(payload["vertexCount"], mesh.vertex_count)
        self.assertEqual(base64.b64decode(payload["positions"]), mesh.positions.tobytes())
        self.assertEqual(base64.b64decode(payload["uvs"]), mesh.uvs.tobytes())
        self.assertEqual(base64.b64decode(payload["indices"]), mesh.indices.tobytes())
        self.assertEqual(base64.b64decode(payload["normals"]), mesh.normals.tobytes())

    def test_mesh_validate_rejects_invalid_buffers(self) -> None:
        bad_pos = MeshData(positions=array("f", [0.0, 1.0]), uvs=array("f"), indices=array("I"))
        with self.assertRaises(MeshValidationError):
            bad_pos.validate("bad_pos")

        bad_idx_len = MeshData(
            positions=array("f", [0.0, 0.0, 0.0]),
            uvs=array("f", [0.0, 0.0]),
            indices=array("I", [0, 0]),
        )
        with self.assertRaises(MeshValidationError):
            bad_idx_len.validate("bad_idx_len")

        bad_uv = MeshData(
            positions=array("f", [0.0, 0.0, 0.0]),
            uvs=array("f", [0.0]),
            indices=array("I"),
        )
        with self.assertRaises(MeshValidationError):
            bad_uv.validate("bad_uv")

        bad_norm = MeshData(
            positions=array("f", [0.0, 0.0, 0.0]),
            uvs=array("f", [0.0, 0.0]),
            normals=array("f", [0.0, 1.0]),
            indices=array("I"),
        )
        with self.assertRaises(MeshValidationError):
            bad_norm.validate("bad_norm")

        bad_col = MeshData(
            positions=array("f", [0.0, 0.0, 0.0]),
            uvs=array("f", [0.0, 0.0]),
            colors=array("f", [1.0]),
            indices=array("I"),
        )
        with self.assertRaises(MeshValidationError):
            bad_col.validate("bad_col")

        oob = MeshData(
            positions=array("f", [0.0, 0.0, 0.0]),
            uvs=array("f", [0.0, 0.0]),
            indices=array("I", [0, 0, 5]),
        )
        with self.assertRaises(MeshValidationError):
            oob.validate("oob")

        nan_bbox = MeshData(
            positions=array("f", [0.0, 0.0, 0.0]),
            uvs=array("f", [0.0, 0.0]),
            indices=array("I"),
            bbox_min=(math.nan, 0.0, 0.0),
        )
        with self.assertRaises(MeshValidationError):
            nan_bbox.validate("nan_bbox")

    def test_merge_loft_and_tapered_tube(self) -> None:
        s1 = build_uv_sphere(0.2, 6, 4, (0.0, 0.0, 0.0))
        s2 = build_uv_sphere(0.2, 6, 4, (1.0, 0.0, 0.0))
        merged = merge_meshes([s1, s2])
        merged.validate("merged")
        self.assertEqual(merged.vertex_count, s1.vertex_count + s2.vertex_count)
        self.assertEqual(merged.triangle_count, s1.triangle_count + s2.triangle_count)
        self.assertIsNotNone(merged.colors)

        stations = [
            LoftStation(s=0.0, x=0.0, y=1.0, z=0.0, rx=0.2, rzFront=0.2, rzBack=0.2, flat=0.0),
            LoftStation(s=0.5, x=0.0, y=0.5, z=0.0, rx=0.3, rzFront=0.25, rzBack=0.25, flat=0.1),
            LoftStation(s=1.0, x=0.0, y=0.0, z=0.0, rx=0.1, rzFront=0.1, rzBack=0.1, flat=0.0),
        ]
        mid = sample_loft(stations, 0.5)
        self.assertAlmostEqual(mid.y, 0.5, places=5)
        loft = loft_tube_geometry(stations, radial_segs=8, vertical_segs=6, capped=True)
        loft.validate("loft")
        self.assertEqual(loft.vertex_count, 7 * 9 + 2)

        tube = build_tapered_tube([(0.0, 0.0, 0.0), (0.0, 1.0, 0.0)], [0.1, 0.05], radial_segs=8, vertical_segs=4)
        tube.validate("tube")
        self.assertGreater(tube.triangle_count, 0)


class YAMLLoaderTests(unittest.TestCase):
    def test_valid_yaml_constructs(self) -> None:
        doc = """
        # comment
        schema_version: "1.0"
        count: 42
        ratio: 0.75
        enabled: true
        disabled: false
        empty_val: null
        items:
          - one
          - {name: two, vals: [1, 2.5, true]}
        """
        parsed = load_yaml_string(doc, source="valid.yaml")
        self.assertEqual(parsed["schema_version"], "1.0")
        self.assertEqual(parsed["count"], 42)
        self.assertAlmostEqual(parsed["ratio"], 0.75)
        self.assertTrue(parsed["enabled"])
        self.assertFalse(parsed["disabled"])
        self.assertIsNone(parsed["empty_val"])
        self.assertEqual(parsed["items"][0], "one")
        self.assertEqual(parsed["items"][1]["vals"], [1, 2.5, True])

    def test_malformed_and_unsafe_yaml_rejected(self) -> None:
        bad_docs = [
            "x: !!python/object/apply:os.system ['echo hi']\n",
            "a: &anc 1\nb: *anc\n",
            "a: 1\na: 2\n",
            "a:\n\tb: 1\n",
            "x: .inf\n",
            "x: -.inf\n",
            "x: .nan\n",
            's: "unterminated\n',
            "arr: [1, 2, 3\n",
            "map: {a: 1\n",
        ]
        for doc in bad_docs:
            with self.assertRaises(YAMLLoadError, msg=doc):
                load_yaml_string(doc, source="bad.yaml")


class ExpressionGraphTests(unittest.TestCase):
    def test_valid_expressions_and_topological_order(self) -> None:
        graph = CompiledMetricGraph(
            {
                "derived_b": "derived_a * 2 + lerp(0, 1, 0.5)",
                "derived_a": "clamp(x, 0, 1) + sqrt(4) + abs(-1) + min(2, 3) + max(1, 4)",
                "trig": "sin(0) + cos(0) + gauss(0, 1) + gauss2(0, 0, 1, 1) + smoothstep(0, 1, 0.5)",
                "const_num": 3.5,
            },
            allowed_inputs={"x"},
        )
        out = graph.evaluate({"x": 1.5})
        self.assertAlmostEqual(out["derived_a"], 10.0)
        self.assertAlmostEqual(out["derived_b"], 20.5)
        self.assertAlmostEqual(out["trig"], 3.5)
        self.assertAlmostEqual(out["const_num"], 3.5)

    def test_expression_errors(self) -> None:
        cases = [
            ({"bad": "1 +"}, set()),
            ({"bad": "x / 0"}, {"x"}),
            ({"bad": "10 ** 1000"}, set()),
            ({"bad": "2 ** 2000"}, set()),
            ({"bad": "sqrt(-1)"}, set()),
            ({"bad": "sqrt(-0.001)"}, set()),
            ({"bad": "__import__('os').system('id')"}, set()),
            ({"bad": "open('/etc/passwd')"}, set()),
            ({"bad": "x.attr"}, {"x"}),
            ({"bad": "x[0]"}, {"x"}),
            ({"bad": "clamp(1, 2)"}, set()),
            ({"a": "b + 1", "b": "a + 1"}, set()),
            ({"a": "unknown_var + 1"}, {"x"}),
            ({"x": "x + 1"}, {"x"}),
            ({"1bad": "1"}, set()),
            ({"bad": ""}, set()),
        ]
        for exprs, inputs in cases:
            with self.assertRaises(ExpressionError, msg=str(exprs)):
                g = CompiledMetricGraph(exprs, inputs)
                g.evaluate({"x": 1.0})

    def test_expression_non_finite_and_boundary_values(self) -> None:
        g = CompiledMetricGraph({"y": "clamp(x, 0, 1) + sqrt(0) + lerp(0, 2, 0.5)"}, {"x"})
        out = g.evaluate({"x": 0.0})
        self.assertAlmostEqual(out["y"], 1.0)
        for bad in (float("inf"), float("-inf"), float("nan")):
            with self.assertRaises(ExpressionError, msg=f"input={bad}"):
                g.evaluate({"x": bad})

        overflow_mul = CompiledMetricGraph({"y": "x * 1e308"}, {"x"})
        with self.assertRaises(ExpressionError):
            overflow_mul.evaluate({"x": 1e10})

        human = ModelLoader(MODELS_DIR).load("human")
        defaults = {
            pid: float(pdef.default)
            for pid, pdef in human.parameters.items()
            if pdef.type in ("float", "integer")
        }
        head_graph = CompiledMetricGraph(human.anatomy["derivedHeadMetrics"], set(defaults))
        head_out = head_graph.evaluate(defaults)
        self.assertTrue(all(math.isfinite(v) for v in head_out.values()))
        body_graph = CompiledMetricGraph(human.anatomy["derivedBodyMetrics"], set(defaults))
        body_out = body_graph.evaluate(defaults)
        self.assertTrue(all(math.isfinite(v) for v in body_out.values()))


class ParameterSchemaTests(unittest.TestCase):
    def test_all_seven_parameter_types_sanitize(self) -> None:
        cases = [
            (ParameterDefinition(id="f", type="float", scope="component", default=0.0, category="c", label="F", min_value=-1.0, max_value=1.0), 5.0, 1.0),
            (ParameterDefinition(id="f", type="float", scope="component", default=0.25, category="c", label="F", min_value=0.0, max_value=1.0), "bad", 0.25),
            (ParameterDefinition(id="i", type="integer", scope="component", default=2, category="c", label="I", min_value=0, max_value=5), 9.6, 5),
            (ParameterDefinition(id="i", type="integer", scope="component", default=2, category="c", label="I", min_value=0, max_value=5), True, 2),
            (ParameterDefinition(id="b", type="boolean", scope="component", default=False, category="c", label="B"), True, True),
            (ParameterDefinition(id="b", type="boolean", scope="component", default=True, category="c", label="B"), "yes", True),
            (ParameterDefinition(id="e", type="enum", scope="component", default="a", category="c", label="E", options=({"value": "a", "label": "A"}, {"value": "b", "label": "B"})), "b", "b"),
            (ParameterDefinition(id="e", type="enum", scope="component", default="a", category="c", label="E", options=({"value": "a", "label": "A"}, {"value": "b", "label": "B"})), "z", "a"),
            (ParameterDefinition(id="c", type="color", scope="component", default="#112233", category="c", label="C"), "#aabbcc", "#aabbcc"),
            (ParameterDefinition(id="c", type="color", scope="component", default="#112233", category="c", label="C"), "red", "#112233"),
            (ParameterDefinition(id="v", type="vector", scope="component", default=[0.0, 0.0], category="c", label="V", vector_size=2, min_value=-1.0, max_value=1.0), [2.0, -3.0], [1.0, -1.0]),
            (ParameterDefinition(id="v", type="vector", scope="component", default=[0.0, 0.0], category="c", label="V", vector_size=2), [1.0], [0.0, 0.0]),
            (ParameterDefinition(id="s", type="string", scope="component", default="hi", category="c", label="S"), "x" * 200, "x" * 128),
        ]
        for pdef, raw, expected in cases:
            self.assertEqual(pdef.sanitize(raw), expected, pdef.id)

    def test_invalid_parameter_schema_rejected(self) -> None:
        bad = {
            "categories": [{"id": "c", "label": "C", "group": "g"}],
            "parameters": {
                "badType": {"type": "matrix", "scope": "component", "category": "c", "label": "X", "default": 0}
            },
        }
        with self.assertRaises(SchemaValidationError):
            parse_parameter_definitions(bad, "test.yaml")

    def test_enum_canonical_contract_and_strict_validation(self) -> None:
        doc = {
            "categories": [{"id": "c", "label": "C", "group": "g"}],
            "parameters": {
                "style": {
                    "type": "enum",
                    "scope": "component",
                    "category": "c",
                    "label": "Style",
                    "default": "soft",
                    "options": ["soft", {"value": "sharp", "label": "Sharp Edge"}],
                }
            },
        }
        _, params = parse_parameter_definitions(doc, "enum.yaml")
        style = params["style"]
        expected_opts = [{"value": "soft", "label": "soft"}, {"value": "sharp", "label": "Sharp Edge"}]
        self.assertEqual(list(style.options), expected_opts)
        self.assertEqual(style.to_json()["options"], expected_opts)
        self.assertEqual(style.validate_value("sharp"), "sharp")
        with self.assertRaises(ValueError):
            style.validate_value("unknown")

        bad_enums = [
            ["a", "a"],
            ["a", {"value": "a", "label": "Duplicate A"}],
            [{"value": "a", "label": "  "}],
            [{"value": "", "label": "Empty"}],
        ]
        for bad_opts in bad_enums:
            with self.assertRaises(SchemaValidationError, msg=str(bad_opts)):
                parse_parameter_definitions(
                    {
                        "categories": [{"id": "c", "label": "C", "group": "g"}],
                        "parameters": {
                            "e": {"type": "enum", "scope": "component", "category": "c", "label": "E", "default": "a", "options": bad_opts}
                        },
                    },
                    "bad_enum.yaml",
                )

        # validate_value checks across all types
        fdef = ParameterDefinition(id="f", type="float", scope="component", default=0.0, category="c", label="F", min_value=-1.0, max_value=1.0)
        self.assertEqual(fdef.validate_value(0.5), 0.5)
        for bad_val in (True, "0.5", 2.0, -2.0, math.nan, math.inf):
            with self.assertRaises(ValueError, msg=str(bad_val)):
                fdef.validate_value(bad_val)

        idef = ParameterDefinition(id="i", type="integer", scope="component", default=2, category="c", label="I", min_value=0, max_value=5)
        self.assertEqual(idef.validate_value(3), 3)
        self.assertEqual(idef.validate_value(3.0), 3)
        for bad_val in (True, 3.5, 6, -1, math.nan):
            with self.assertRaises(ValueError, msg=str(bad_val)):
                idef.validate_value(bad_val)

        bdef = ParameterDefinition(id="b", type="boolean", scope="component", default=False, category="c", label="B")
        self.assertIs(bdef.validate_value(True), True)
        with self.assertRaises(ValueError):
            bdef.validate_value("true")

        cdef = ParameterDefinition(id="c", type="color", scope="component", default="#112233", category="c", label="C")
        self.assertEqual(cdef.validate_value("#aabbcc"), "#aabbcc")
        with self.assertRaises(ValueError):
            cdef.validate_value("red")

        vdef = ParameterDefinition(id="v", type="vector", scope="component", default=[0.0, 0.0], category="c", label="V", vector_size=2, min_value=-1.0, max_value=1.0)
        self.assertEqual(vdef.validate_value([0.0, 0.5]), [0.0, 0.5])
        for bad_val in ([0.0], [0.0, 2.0], [0.0, True], [0.0, math.nan]):
            with self.assertRaises(ValueError, msg=str(bad_val)):
                vdef.validate_value(bad_val)

        sdef = ParameterDefinition(id="s", type="string", scope="component", default="hi", category="c", label="S")
        self.assertEqual(sdef.validate_value("ok"), "ok")
        with self.assertRaises(ValueError):
            sdef.validate_value(123)
        with self.assertRaises(ValueError):
            sdef.validate_value("x" * 129)


class RegistryAndLoaderTests(unittest.TestCase):
    def test_plugin_registry(self) -> None:
        reg = PluginRegistry()
        self.assertEqual(reg.list_families(), [])
        self.assertEqual(reg.list_components(), [])
        with self.assertRaises(PluginNotFoundError):
            reg.get_family("missing")
        with self.assertRaises(PluginNotFoundError):
            reg.get_component("missing.comp")
        reg.register_family(HumanFamilyPlugin())
        self.assertEqual(reg.list_families(), ["human"])
        self.assertEqual(reg.list_components(), ["human.body", "human.head"])

    def test_model_loader_caching_traversal_and_missing(self) -> None:
        loader = ModelLoader(MODELS_DIR)
        self.assertIn("human", loader.list_model_ids())
        m1 = loader.load("human")
        m2 = loader.load("human")
        self.assertIs(m1, m2)
        m3 = loader.load("human", force_reload=True)
        self.assertIsNot(m1, m3)
        loader.clear_cache()
        m4 = loader.load("human")
        self.assertIsNot(m3, m4)

        for bad_id in ("../etc", "a/b", "a\\b", ".."):
            with self.assertRaises(SchemaValidationError):
                loader.load(bad_id)

        with self.assertRaises(ModelNotFoundError) as ctx:
            loader.load("does_not_exist")
        self.assertIsInstance(ctx.exception, KeyError)
        self.assertEqual(ctx.exception.model_id, "does_not_exist")

        with tempfile.TemporaryDirectory() as tmp:
            bad_dir = Path(tmp) / "broken"
            bad_dir.mkdir()
            tmp_loader = ModelLoader(tmp)
            with self.assertRaises(SchemaValidationError):
                tmp_loader.load("broken")

            shutil.copytree(MODELS_DIR / "human", Path(tmp) / "noparams")
            (Path(tmp) / "noparams" / "parameters.yaml").unlink()
            with self.assertRaises(SchemaValidationError):
                tmp_loader.load("noparams")

            # Verify file-size change invalidates cache even when mtime is unchanged
            import os

            shutil.copytree(MODELS_DIR / "human", Path(tmp) / "human")
            m_before = tmp_loader.load("human")
            manifest = Path(tmp) / "human" / "manifest.yaml"
            orig_stat = manifest.stat()
            manifest.write_text(manifest.read_text(encoding="utf-8") + "\n# size bump\n", encoding="utf-8")
            os.utime(manifest, ns=(orig_stat.st_atime_ns, orig_stat.st_mtime_ns))
            m_after = tmp_loader.load("human")
            self.assertIsNot(m_before, m_after)


if __name__ == "__main__":
    unittest.main()
