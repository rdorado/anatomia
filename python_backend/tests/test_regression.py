"""Comprehensive regression, validation, caching, plugin, migration, and API tests."""

from __future__ import annotations

import hashlib
import json
import shutil
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict

from python_backend.core.expressions import CompiledMetricGraph, ExpressionError
from python_backend.core.mesh import MeshData, build_uv_sphere
from python_backend.core.serialization.yaml_loader import YAMLLoadError, load_yaml_string
from python_backend.models.attachments import (
    AttachmentError,
    AttachmentPoint,
    validate_attachment_compatibility,
)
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
    validate_component_graph,
)
from python_backend.schemas.parameter_schema import SchemaValidationError
from python_backend.server import AnatomiaHTTPServer, build_default_router
from python_backend.services.preset_service import PresetService
from python_backend.tests.capture_baseline import build_cases

ROOT = Path(__file__).resolve().parent.parent.parent
MODELS_DIR = ROOT / "data" / "models"
BASELINE_PATH = Path(__file__).resolve().parent / "fixtures" / "baseline.json"


def _sha256(arr: Any) -> str:
    return hashlib.sha256(arr.tobytes()).hexdigest()


class BaselineRegressionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        with BASELINE_PATH.open("r", encoding="utf-8") as handle:
            cls.baseline = json.load(handle)
        cls.loader = ModelLoader(MODELS_DIR)
        cls.model = cls.loader.load("human")
        cls.registry = PluginRegistry()
        cls.registry.register_family(HumanFamilyPlugin())
        cls.engine = CompositionEngine(cls.registry)

    def test_exact_equivalence_all_11_baseline_cases(self) -> None:
        for case in build_cases():
            cid = case["id"]
            exp = self.baseline["cases"][cid]
            include_body = bool(case["includeBody"])
            params = {**case["face"], **case["body"]}
            comps = ("head", "body") if include_body else ("head",)
            opts = GenerationOptions(
                resolution=case["resolution"],
                enabled_components=comps,
                include_body=include_body,
                skin_tone_hex="#dfae8e",
                lip_color_hex="#b66c65",
                lip_intensity=0.72,
            )
            result = self.engine.generate(self.model, params, opts, use_cache=False)

            head = result.components["head"]
            self.assertEqual(head.vertex_count, exp["head"]["vertexCount"], cid)
            self.assertEqual(head.triangle_count, exp["head"]["triangleCount"], cid)
            for part in ("bust", "leftEar", "rightEar", "leftBrow", "rightBrow", "leftLash", "rightLash"):
                m = head.meshes[part]
                pexp = exp["head"][part]
                self.assertEqual(m.vertex_count, pexp["vertexCount"], f"{cid}.head.{part}")
                self.assertEqual(m.triangle_count, pexp["triangleCount"], f"{cid}.head.{part}")
                self.assertEqual(_sha256(m.positions), pexp["positionsSha256"], f"{cid}.head.{part}.pos")
                self.assertEqual(_sha256(m.uvs), pexp["uvsSha256"], f"{cid}.head.{part}.uv")
                self.assertEqual(_sha256(m.indices), pexp["indicesSha256"], f"{cid}.head.{part}.idx")
                self.assertEqual(_sha256(m.normals), pexp["normalsSha256"], f"{cid}.head.{part}.nrm")
                if pexp.get("colorsSha256"):
                    self.assertEqual(_sha256(m.colors), pexp["colorsSha256"], f"{cid}.head.{part}.col")
                for i in range(3):
                    self.assertAlmostEqual(m.bbox_min[i], pexp["bboxMin"][i], places=6)
                    self.assertAlmostEqual(m.bbox_max[i], pexp["bboxMax"][i], places=6)

            self.assertEqual(head.metadata["leftEye"], exp["head"]["leftEye"], f"{cid}.leftEye")
            self.assertEqual(head.metadata["rightEye"], exp["head"]["rightEye"], f"{cid}.rightEye")
            self.assertEqual(head.metadata["neckJoint"], exp["head"]["neckJoint"], f"{cid}.neckJoint")
            self.assertEqual(head.metadata["bustBottomY"], exp["head"]["bustBottomY"], f"{cid}.bustBottomY")

            if include_body:
                body = result.components["body"]
                self.assertEqual(body.vertex_count, exp["body"]["vertexCount"], cid)
                self.assertEqual(body.triangle_count, exp["body"]["triangleCount"], cid)
                for part in ("torso", "leftArm", "rightArm", "leftLeg", "rightLeg"):
                    m = body.meshes[part]
                    pexp = exp["body"][part]
                    self.assertEqual(m.vertex_count, pexp["vertexCount"], f"{cid}.body.{part}")
                    self.assertEqual(m.triangle_count, pexp["triangleCount"], f"{cid}.body.{part}")
                    self.assertEqual(_sha256(m.positions), pexp["positionsSha256"], f"{cid}.body.{part}.pos")
                    self.assertEqual(_sha256(m.uvs), pexp["uvsSha256"], f"{cid}.body.{part}.uv")
                    self.assertEqual(_sha256(m.indices), pexp["indicesSha256"], f"{cid}.body.{part}.idx")
                    self.assertEqual(_sha256(m.normals), pexp["normalsSha256"], f"{cid}.body.{part}.nrm")
                    if pexp.get("colorsSha256"):
                        self.assertEqual(_sha256(m.colors), pexp["colorsSha256"], f"{cid}.body.{part}.col")
                self.assertEqual(body.metadata["soleY"], exp["body"]["soleY"], f"{cid}.soleY")
                self.assertEqual(body.metadata["topY"], exp["body"]["topY"], f"{cid}.topY")

    def test_dependency_aware_cache_invalidation(self) -> None:
        engine = CompositionEngine(self.registry)
        params = self.model.default_values()
        opts = GenerationOptions(resolution="low", enabled_components=("head", "body"), include_body=True)

        # First run: both miss
        r1 = engine.generate(self.model, params, opts, use_cache=True)
        self.assertEqual(r1.cache_hits, [])
        self.assertEqual(sorted(r1.cache_misses), ["body", "head"])

        # Same params: both hit
        r2 = engine.generate(self.model, params, opts, use_cache=True)
        self.assertEqual(sorted(r2.cache_hits), ["body", "head"])
        self.assertEqual(r2.cache_misses, [])

        # Change body-only param -> head hits cache, body rebuilds
        body_changed = dict(params)
        body_changed["waistWidth"] = 0.55
        r3 = engine.generate(self.model, body_changed, opts, use_cache=True)
        self.assertEqual(r3.cache_hits, ["head"])
        self.assertEqual(r3.cache_misses, ["body"])

        # Change shared family param -> both rebuild
        shared_changed = dict(body_changed)
        shared_changed["gender"] = 0.65
        r4 = engine.generate(self.model, shared_changed, opts, use_cache=True)
        self.assertEqual(r4.cache_hits, [])
        self.assertEqual(sorted(r4.cache_misses), ["body", "head"])

        # Change shared shoulderWidth -> both rebuild
        shoulder_changed = dict(shared_changed)
        shoulder_changed["shoulderWidth"] = 0.45
        r5 = engine.generate(self.model, shoulder_changed, opts, use_cache=True)
        self.assertEqual(r5.cache_hits, [])
        self.assertEqual(sorted(r5.cache_misses), ["body", "head"])

    def test_parameter_scope_invalidation_mutation_safety_and_concurrency(self) -> None:
        from python_backend.plugins.human import metrics as human_metrics

        engine = CompositionEngine(self.registry)
        base = self.model.default_values()
        opts = GenerationOptions(resolution="low", enabled_components=("head", "body"), include_body=True)

        # Warm cache
        r0 = engine.generate(self.model, base, opts, use_cache=True)
        orig_pos0 = r0.components["head"].meshes["bust"].positions[0]
        orig_sole_y = r0.components["body"].metadata["soleY"]
        orig_rx = r0.components["head"].attachments["neck_base"].dimensions["rx"]

        # Mutating returned outputs must NOT corrupt cached entries
        r0.components["head"].meshes["bust"].positions[0] = 999.0
        r0.components["body"].metadata["soleY"] = -999.0
        r0.components["head"].attachments["neck_base"].dimensions["rx"] = 999.0
        r_hit = engine.generate(self.model, base, opts, use_cache=True)
        self.assertEqual(sorted(r_hit.cache_hits), ["body", "head"])
        self.assertEqual(r_hit.components["head"].meshes["bust"].positions[0], orig_pos0)
        self.assertEqual(r_hit.components["body"].metadata["soleY"], orig_sole_y)
        self.assertEqual(r_hit.components["head"].attachments["neck_base"].dimensions["rx"], orig_rx)

        # Fixed body-only params (height, muscleTone, bodyWeight) hit head cache and rebuild only body
        for body_only in ("height", "muscleTone", "bodyWeight"):
            cur = dict(base)
            cur[body_only] = 0.7
            r = engine.generate(self.model, cur, opts, use_cache=True)
            self.assertEqual(r.cache_hits, ["head"], body_only)
            self.assertEqual(r.cache_misses, ["body"], body_only)

        # Shared params invalidate both head and body
        for shared in ("collarbone", "neckLength", "neckWidth", "neckDepth"):
            cur = dict(base)
            cur[shared] = 0.6
            r = engine.generate(self.model, cur, opts, use_cache=True)
            self.assertEqual(r.cache_hits, [], shared)
            self.assertEqual(sorted(r.cache_misses), ["body", "head"], shared)

        # Head-only param (age) hits body cache when neck_base is unchanged
        age_changed = dict(base)
        age_changed["age"] = 0.8
        r_age = engine.generate(self.model, age_changed, opts, use_cache=True)
        self.assertEqual(r_age.cache_hits, ["body"])
        self.assertEqual(r_age.cache_misses, ["head"])

        # chinHeight moves neck_base attachment Y -> head rebuilds and body invalidates via attachment change
        chin_changed = dict(base)
        chin_changed["chinHeight"] = 0.85
        r_chin = engine.generate(self.model, chin_changed, opts, use_cache=True)
        self.assertEqual(r_chin.cache_hits, [])
        self.assertEqual(sorted(r_chin.cache_misses), ["body", "head"])

        # Resolution change invalidates both components
        med_opts = GenerationOptions(resolution="medium", enabled_components=("head", "body"), include_body=True)
        r_med = engine.generate(self.model, base, med_opts, use_cache=True)
        self.assertEqual(r_med.cache_hits, [])
        self.assertEqual(sorted(r_med.cache_misses), ["body", "head"])

        # Concurrent generate calls stay consistent
        errors: list[BaseException] = []
        results: list[tuple[int, float]] = []
        lock = threading.Lock()

        def worker() -> None:
            try:
                res = engine.generate(self.model, base, opts, use_cache=True)
                with lock:
                    results.append((res.vertex_count, res.components["head"].meshes["bust"].positions[0]))
            except BaseException as exc:
                with lock:
                    errors.append(exc)

        threads = [threading.Thread(target=worker) for _ in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errors, [])
        self.assertEqual(len(results), 6)
        self.assertTrue(all(v == results[0][0] and p == results[0][1] for v, p in results))

        # Bounded metric graph cache and clear helper
        human_metrics.clear_graph_cache()
        self.assertEqual(len(human_metrics._GRAPH_CACHE), 0)
        for idx in range(human_metrics._MAX_GRAPH_CACHE + 10):
            human_metrics._get_compiled_graph({"y": f"x + {idx}"}, {"x"}, f"test:{idx}")
        self.assertLessEqual(len(human_metrics._GRAPH_CACHE), human_metrics._MAX_GRAPH_CACHE)
        human_metrics.clear_graph_cache()

    def test_human_model_schema_integrity(self) -> None:
        m = self.model
        self.assertEqual(len(m.parameters), 78)
        self.assertEqual(len(m.presets), 6)
        for pid in ("height", "muscleTone", "bodyWeight"):
            self.assertEqual(m.parameters[pid].scope, "component", pid)
            self.assertEqual(m.parameters[pid].affects_components, ("body",), pid)
        for pdef in m.parameters.values():
            pj = pdef.to_json()
            if pdef.type == "enum":
                for opt in pj["options"]:
                    self.assertIsInstance(opt, dict)
                    self.assertIn("value", opt)
                    self.assertIn("label", opt)
        for preset in m.presets:
            for k, v in preset.values.items():
                self.assertIn(k, m.parameters, f"{preset.id}.{k}")
                m.parameters[k].validate_value(v)

    def test_benchmarks_against_baseline(self) -> None:
        samples = [
            ("defaults_low_head", False, "low"),
            ("defaults_medium_full", True, "medium"),
            ("defaults_high_head", False, "high"),
            ("defaults_high_full", True, "high"),
        ]
        params = self.model.default_values()
        for cid, inc_body, res_name in samples:
            opts = GenerationOptions(
                resolution=res_name,
                enabled_components=("head", "body") if inc_body else ("head",),
                include_body=inc_body,
            )
            t0 = time.perf_counter()
            out = self.engine.generate(self.model, params, opts, use_cache=False)
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.assertGreater(out.vertex_count, 0)
            print(f"[BENCH] {cid}: {elapsed_ms:.1f}ms (verts={out.vertex_count}, tris={out.triangle_count})")


class SecurityAndValidationTests(unittest.TestCase):
    def test_yaml_rejects_unsafe_constructs(self) -> None:
        bad_docs = [
            "x: !!python/object/apply:os.system ['echo hi']\n",
            "a: &anchor 1\nb: *anchor\n",
            "a: 1\na: 2\n",
            "a:\n\tb: 1\n",
            "x: .inf\n",
            "x: .nan\n",
        ]
        for doc in bad_docs:
            with self.assertRaises(YAMLLoadError, msg=doc):
                load_yaml_string(doc, source="test.yaml")

    def test_expressions_reject_unsafe_cycles_and_missing(self) -> None:
        with self.assertRaises(ExpressionError):
            CompiledMetricGraph({"bad": "__import__('os').system('id')"}, set())
        with self.assertRaises(ExpressionError):
            CompiledMetricGraph({"bad": "eval('1+1')"}, set())
        with self.assertRaises(ExpressionError):
            CompiledMetricGraph({"bad": "x.real"}, {"x"})
        with self.assertRaises(ExpressionError):
            CompiledMetricGraph({"bad": "x[0]"}, {"x"})
        with self.assertRaises(ExpressionError):
            CompiledMetricGraph({"a": "b + 1", "b": "a + 1"}, set())
        with self.assertRaises(ExpressionError):
            CompiledMetricGraph({"a": "missing_sym + 1"}, {"x"})
        with self.assertRaises(ExpressionError):
            CompiledMetricGraph({"x": "x + 1"}, {"x"})

    def test_component_graph_rejects_cycles_and_attachment_mismatches(self) -> None:
        a = ComponentDescriptor(id="a", label="A", plugin="p.a", dependencies=("b",))
        b = ComponentDescriptor(id="b", label="B", plugin="p.b", dependencies=("a",))
        with self.assertRaises(SchemaValidationError):
            validate_component_graph({"a": a, "b": b}, "test")

        prov = ComponentDescriptor(
            id="head",
            label="Head",
            plugin="p.h",
            attachments=(AttachmentDecl(name="neck_base", kind="elliptic_ring", direction="provides", space="world"),),
        )
        req_bad_kind = ComponentDescriptor(
            id="body",
            label="Body",
            plugin="p.b",
            dependencies=("head",),
            attachments=(AttachmentDecl(name="neck_base", kind="point", direction="requires", space="world"),),
        )
        with self.assertRaises(SchemaValidationError):
            validate_component_graph({"head": prov, "body": req_bad_kind}, "test")

        att = AttachmentPoint(name="neck_base", kind="elliptic_ring", space="world", position=(0.0, 0.0, 0.0))
        with self.assertRaises(AttachmentError):
            validate_attachment_compatibility(att, "neck_base", "elliptic_ring", "local")


class DataDrivenAndExtensibilityTests(unittest.TestCase):
    def test_yaml_edit_changes_mesh_and_new_param_appears_in_metadata(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_models = Path(tmp) / "models"
            shutil.copytree(MODELS_DIR, tmp_models)
            human_dir = tmp_models / "human"

            # Baseline
            loader = ModelLoader(tmp_models)
            reg = PluginRegistry()
            reg.register_family(HumanFamilyPlugin())
            eng = CompositionEngine(reg)
            m0 = loader.load("human")
            opts = GenerationOptions(resolution="low", enabled_components=("head",), include_body=False)
            r0 = eng.generate(m0, m0.default_values(), opts, use_cache=False)

            # Edit an anatomical coefficient in anatomy.yaml without touching Python
            anat_path = human_dir / "anatomy.yaml"
            anat_txt = anat_path.read_text(encoding="utf-8")
            anat_txt = anat_txt.replace(
                'nose_tip_proj: "0.275 + gender * 0.022 + noseBridge * 0.048 + noseTipSize * 0.016"',
                'nose_tip_proj: "0.425 + gender * 0.022 + noseBridge * 0.048 + noseTipSize * 0.016"',
            )
            anat_path.write_text(anat_txt, encoding="utf-8")

            # Add a new supported parameter in parameters.yaml
            params_path = human_dir / "parameters.yaml"
            params_txt = params_path.read_text(encoding="utf-8")
            params_txt += (
                '\n  stylizedMode: {type: boolean, scope: component, group: face, component: head, '
                'affectsComponents: [head], category: identity, order: 99, label: Stylized Mode, '
                'description: "Example YAML-added toggle", default: false}\n'
            )
            params_path.write_text(params_txt, encoding="utf-8")

            m1 = loader.load("human", force_reload=True)
            self.assertIn("stylizedMode", m1.parameters)
            self.assertFalse(m1.sanitize_values({"stylizedMode": False})["stylizedMode"])
            self.assertTrue(m1.sanitize_values({"stylizedMode": True})["stylizedMode"])

            detail_json = m1.to_detail_json()
            self.assertTrue(any(p["id"] == "stylizedMode" for p in detail_json["parameters"]))

            r1 = eng.generate(m1, m1.default_values(), opts, use_cache=False)
            self.assertNotEqual(
                _sha256(r0.components["head"].meshes["bust"].positions),
                _sha256(r1.components["head"].meshes["bust"].positions),
            )

    def test_preset_rejects_unknown_parameter(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_models = Path(tmp) / "models"
            shutil.copytree(MODELS_DIR, tmp_models)
            bad_preset = tmp_models / "human" / "presets" / "bad.yaml"
            bad_preset.write_text(
                'schema_version: "1.0"\n'
                'id: bad\n'
                'modelId: human\n'
                'modelVersion: "1.0.0"\n'
                'name: Bad\n'
                'values:\n'
                '  doesNotExist: 0.5\n',
                encoding="utf-8",
            )
            loader = ModelLoader(tmp_models)
            with self.assertRaises(SchemaValidationError):
                loader.load("human", force_reload=True)

    def test_custom_family_plugin_registration_without_core_changes(self) -> None:
        class OrbComponentPlugin(ComponentPlugin):
            plugin_id = "orb.core"

            def generate(self, model: Any, parameters: Dict[str, Any], options: GenerationOptions, attachments: Dict[str, AttachmentPoint]) -> ComponentOutput:
                r = float(parameters.get("radius", 1.0))
                mesh: MeshData = build_uv_sphere(r, 12, 8, (0.0, 0.0, 0.0))
                return ComponentOutput(
                    component_id="core",
                    meshes={"sphere": mesh},
                    attachments={},
                    metadata={},
                    vertex_count=mesh.vertex_count,
                    triangle_count=mesh.triangle_count,
                )

        class OrbFamilyPlugin(ModelFamilyPlugin):
            family_id = "orb"

            def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
                return {"orb.core": OrbComponentPlugin()}

            def randomize_parameters(self, model: Any, current_values: Any = None) -> Dict[str, Any]:
                return {"radius": 1.25}

            def estimate_export_stats(self, model: Any, resolution: str, include_flags: Dict[str, bool]) -> Dict[str, Any]:
                return {"vertices": 117, "triangles": 192, "approxMB": 0.02}

        with tempfile.TemporaryDirectory() as tmp:
            orb_dir = Path(tmp) / "orb"
            (orb_dir / "components").mkdir(parents=True)
            (orb_dir / "presets").mkdir(parents=True)
            (orb_dir / "manifest.yaml").write_text(
                'schema_version: "1.0"\n'
                'model_id: orb\n'
                'model_version: "1.0.0"\n'
                'family: orb\n'
                'label: Orb\n'
                'description: Test family\n'
                'plugin: orb\n'
                'components:\n  - components/core.yaml\n'
                'resolutions:\n  low: {segs: 12}\n'
                'modes:\n  - {id: shape, label: Shape}\n'
                'capabilities: {fullBody: false}\n',
                encoding="utf-8",
            )
            (orb_dir / "parameters.yaml").write_text(
                'schema_version: "1.0"\n'
                'categories:\n  - {id: main, label: Main, group: shape, order: 0, component: core}\n'
                'parameters:\n  radius: {type: float, scope: component, group: shape, component: core, category: main, order: 0, label: Radius, default: 1.0, min: 0.2, max: 3.0, step: 0.1}\n',
                encoding="utf-8",
            )
            (orb_dir / "anatomy.yaml").write_text('schema_version: "1.0"\n', encoding="utf-8")
            (orb_dir / "profiles.yaml").write_text('schema_version: "1.0"\n', encoding="utf-8")
            (orb_dir / "materials.yaml").write_text('schema_version: "1.0"\nfinishes: []\ndefaults: {}\n', encoding="utf-8")
            (orb_dir / "components" / "core.yaml").write_text(
                'schema_version: "1.0"\nid: core\nlabel: Core\nplugin: orb.core\ndefaultEnabled: true\nmeshes: [sphere]\n',
                encoding="utf-8",
            )

            loader = ModelLoader(tmp)
            reg = PluginRegistry()
            reg.register_family(OrbFamilyPlugin())
            eng = CompositionEngine(reg)
            orb_model = loader.load("orb")
            res = eng.generate(orb_model, {"radius": 1.5}, GenerationOptions(resolution="low", enabled_components=("core",), include_body=False))
            self.assertIn("sphere", res.components["core"].meshes)
            self.assertGreater(res.vertex_count, 50)

    def test_legacy_preset_migration_to_sparse_versioned_format(self) -> None:
        loader = ModelLoader(MODELS_DIR)
        model = loader.load("human")
        with tempfile.TemporaryDirectory() as tmp:
            pfile = Path(tmp) / "presets.json"
            legacy = [
                {
                    "id": "custom-legacy-1",
                    "name": "Legacy Hero",
                    "subtitle": "Imported",
                    "face": {"gender": 0.72, "age": 0.14, "noseBridge": 0.4},
                    "body": {"height": 0.35, "waistWidth": -0.25},
                }
            ]
            pfile.write_text(json.dumps(legacy), encoding="utf-8")

            svc = PresetService(tmp)
            listed = svc.list_presets(model, include_built_in=False)
            self.assertEqual(len(listed), 1)
            self.assertEqual(listed[0]["modelId"], "human")
            self.assertEqual(listed[0]["modelVersion"], model.model_version)
            self.assertEqual(listed[0]["values"]["gender"], 0.72)
            self.assertEqual(listed[0]["values"]["height"], 0.35)
            # Default age=0.14 omitted in sparse format
            self.assertNotIn("age", listed[0]["values"])

            migrated = svc.migrate_all_legacy_records(model)
            self.assertEqual(migrated, 1)
            stored = json.loads(pfile.read_text(encoding="utf-8"))
            self.assertEqual(stored["schemaVersion"], "1.0")
            self.assertNotIn("face", stored["presets"][0])
            self.assertIn("values", stored["presets"][0])


class HttpApiSmokeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.tmp = tempfile.TemporaryDirectory()
        router = build_default_router(cls.tmp.name, MODELS_DIR)
        cls.server = AnatomiaHTTPServer(("127.0.0.1", 0), router)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def _req(self, method: str, path: str, body: Any = None) -> tuple[int, Dict[str, Any]]:
        url = f"http://127.0.0.1:{self.port}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read().decode("utf-8"))

    def test_metadata_generation_presets_and_legacy_routes(self) -> None:
        st, health = self._req("GET", "/api/health")
        self.assertEqual(st, 200)
        self.assertIn("human", health["models"])

        st, models = self._req("GET", "/api/models")
        self.assertEqual(st, 200)
        self.assertEqual(models["models"][0]["modelId"], "human")

        st, detail = self._req("GET", "/api/models/human")
        self.assertEqual(st, 200)
        self.assertEqual(len(detail["parameters"]), 78)
        self.assertGreaterEqual(len(detail["presets"]), 6)

        st, params = self._req("GET", "/api/models/human/parameters")
        self.assertEqual(st, 200)
        self.assertEqual(len(params["parameters"]), 78)

        st, comps = self._req("GET", "/api/models/human/components")
        self.assertEqual(st, 200)
        self.assertEqual([c["id"] for c in comps["components"]], ["head", "body"])

        st, caps = self._req("GET", "/api/models/human/capabilities")
        self.assertEqual(st, 200)
        self.assertIn("capabilities", caps)

        st, gen = self._req("POST", "/api/models/human/generate", {"resolution": "low", "includeBody": True})
        self.assertEqual(st, 200)
        self.assertIn("components", gen)
        self.assertIn("head", gen)
        self.assertIn("body", gen)
        self.assertIn("neck_base", gen["attachments"])

        st, rand = self._req("POST", "/api/models/human/randomize", {"currentGender": -0.5})
        self.assertEqual(st, 200)
        self.assertIn("values", rand)

        st, stats = self._req("POST", "/api/models/human/stats", {"resolution": "low", "includeBody": True})
        self.assertEqual(st, 200)
        self.assertGreater(stats["vertices"], 0)

        st, exp = self._req(
            "POST",
            "/api/models/human/export/obj",
            {"resolution": "low", "includeBody": False, "includeMtl": True, "filename": "smoke.obj"},
        )
        self.assertEqual(st, 200)
        self.assertEqual(exp["filename"], "smoke.obj")
        self.assertIn("newmtl Skin_Sculpt", exp["mtlContent"])

        st, created = self._req(
            "POST",
            "/api/models/human/presets",
            {"name": "API Test", "values": {"gender": -0.4, "earPoint": 0.8}},
        )
        self.assertEqual(st, 201)
        pid = created["preset"]["id"]

        st, listed = self._req("GET", "/api/models/human/presets")
        self.assertEqual(st, 200)
        self.assertTrue(any(p["id"] == pid for p in listed["presets"]))

        st, deleted = self._req("DELETE", f"/api/models/human/presets/{pid}")
        self.assertEqual(st, 200)
        self.assertTrue(deleted["deleted"])

        # Legacy endpoints still work
        st, cfg = self._req("GET", "/api/config")
        self.assertEqual(st, 200)
        self.assertIn("defaultFace", cfg)
        st, lgen = self._req("POST", "/api/mesh/generate", {"resolution": "low", "includeBody": False})
        self.assertEqual(st, 200)
        self.assertIn("head", lgen)


if __name__ == "__main__":
    unittest.main()
