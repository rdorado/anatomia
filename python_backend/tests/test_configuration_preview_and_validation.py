"""Automated tests for ANAT-224E.2A: plugin configuration contracts, Tier C
geometry validation, geometryConfigRevision, and isolated non-destructive preview.
"""

from __future__ import annotations

import copy
import dataclasses
import hashlib
import math
import tempfile
import threading
import unittest
from array import array
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from python_backend.core.mesh import MeshData, build_uv_sphere
from python_backend.models.attachments import AttachmentPoint
from python_backend.models.base import (
    ComponentOutput,
    ComponentPlugin,
    GenerationOptions,
    ModelFamilyPlugin,
)
from python_backend.models.composition import AssemblyResult, CompositionEngine
from python_backend.models.draft_storage import DraftStorage
from python_backend.models.loader import ModelLoader, load_model_definition
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.model_schema import (
    CoordinateSystemSpec,
    ModelDefinition,
    compute_geometry_config_revision,
)
from python_backend.server import build_default_router
from python_backend.services.config_preview import ConfigurationPreviewService
from python_backend.services.geometry_validator import (
    GeometryValidationReport,
    validate_assembly_geometry,
    validate_mesh,
)
from python_backend.services.model_service import ModelService

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


def _dir_sha256_snapshot(directory: Path) -> Dict[str, str]:
    snap: Dict[str, str] = {}
    if not directory.exists():
        return snap
    for p in sorted(directory.rglob("*")):
        if p.is_file():
            snap[str(p.relative_to(directory))] = hashlib.sha256(p.read_bytes()).hexdigest()
    return snap


class _LegacyMinimalComponentPlugin(ComponentPlugin):
    plugin_id = "minimal.orb"

    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, AttachmentPoint],
    ) -> ComponentOutput:
        mesh = build_uv_sphere(0.5, 8, 8, (0.0, 0.0, 0.0))
        return ComponentOutput(component_id="orb", meshes={"orb": mesh})


class _LegacyMinimalFamilyPlugin(ModelFamilyPlugin):
    """Plugin intentionally NOT overriding any ANAT-224E.2A hooks."""

    family_id = "minimal"

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {"minimal.orb": _LegacyMinimalComponentPlugin()}


class _NanFaultyComponentPlugin(ComponentPlugin):
    """Synthetic component that injects a NaN vertex while leaving vertex 0 finite."""

    plugin_id = "faulty.shell"

    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, AttachmentPoint],
    ) -> ComponentOutput:
        mesh = build_uv_sphere(0.5, 8, 8, (0.0, 0.0, 0.0))
        inject_nan = float(model.anatomy.get("shellConfig", {}).get("gain", 0.0)) > 0.5
        if inject_nan:
            # Vertex 0 stays finite so MeshData.compute_bounding_box() & MeshData.validate()
            # would miss this NaN, proving Tier C full per-vertex scan catches it!
            mesh.positions[3] = float("nan")
        return ComponentOutput(component_id="shell", meshes={"shell": mesh})


class _FaultyFamilyPlugin(ModelFamilyPlugin):
    family_id = "faulty"

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {"faulty.shell": _NanFaultyComponentPlugin()}

    def get_configuration_schema(self, model: ModelDefinition) -> Dict[str, Any]:
        return {
            "schemaVersion": "1.0",
            "family": self.family_id,
            "modelId": model.model_id,
            "editable": True,
            "unknownFieldsPolicy": "read_only_preserve",
            "sections": [
                {
                    "id": "anatomy.shellConfig",
                    "targetFile": "anatomy.yaml",
                    "sectionKey": "shellConfig",
                    "label": "Shell Config",
                    "effect": "geometry",
                    "editable": True,
                    "fields": [
                        {
                            "key": "gain",
                            "path": "anatomy.shellConfig.gain",
                            "label": "Gain",
                            "type": "float",
                            "min": 0.0,
                            "max": 1.0,
                            "step": 0.1,
                            "default": 0.0,
                            "effect": "geometry",
                            "editable": True,
                        }
                    ],
                }
            ],
        }


def _write_synthetic_draft(
    data_dir: Path,
    draft_id: str,
    plugin_id: str,
    comp_id: str,
    comp_plugin: str,
    anatomy_yaml: str = 'schema_version: "1.0"\n',
) -> Path:
    draft_dir = data_dir / "models" / "drafts" / draft_id
    (draft_dir / "components").mkdir(parents=True, exist_ok=True)
    (draft_dir / "manifest.yaml").write_text(
        f'schema_version: "1.0"\n'
        f"model_id: {draft_id}\n"
        f'model_version: "1.0.0"\n'
        f"family: {plugin_id}\n"
        f"label: Synthetic {draft_id}\n"
        f"description: Synthetic draft for testing.\n"
        f"plugin: {plugin_id}\n"
        f"status: draft\n"
        f"origin: user-defined\n"
        f"draft_id: {draft_id}\n"
        f'created_at: "2026-12-29T00:00:00Z"\n'
        f'updated_at: "2026-12-29T00:00:00Z"\n'
        f"resolutions:\n"
        f"  low:\n"
        f"    segs: 8\n"
        f"components:\n"
        f"  - components/{comp_id}.yaml\n",
        encoding="utf-8",
    )
    (draft_dir / "components" / f"{comp_id}.yaml").write_text(
        f"id: {comp_id}\n"
        f"label: {comp_id.title()}\n"
        f"plugin: {comp_plugin}\n"
        f"optional: false\n"
        f"defaultEnabled: true\n"
        f"dependencies: []\n"
        f"meshes: [{comp_id}]\n",
        encoding="utf-8",
    )
    (draft_dir / "parameters.yaml").write_text(
        'schema_version: "1.0"\n'
        "categories:\n"
        f"  - {{id: main, label: Main, group: main, order: 0, component: {comp_id}}}\n"
        "parameters:\n"
        f"  scale: {{type: float, scope: component, group: main, component: {comp_id}, affectsComponents: [{comp_id}], category: main, order: 0, label: Scale, default: 1.0, min: 0.5, max: 2.0, step: 0.1}}\n",
        encoding="utf-8",
    )
    (draft_dir / "anatomy.yaml").write_text(anatomy_yaml, encoding="utf-8")
    (draft_dir / "profiles.yaml").write_text('schema_version: "1.0"\n', encoding="utf-8")
    (draft_dir / "materials.yaml").write_text('schema_version: "1.0"\n', encoding="utf-8")
    return draft_dir


class ConfigurationPreviewAndValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name)
        self.router = build_default_router(self.data_dir, _PACKAGED_MODELS_DIR)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _create_human_draft(self, name: str = "Config Preview Draft") -> Tuple[str, str, str]:
        st, created = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(st, 201, created)
        return created["modelId"], created["draftId"], created["modelRevision"]

    # 1. Optional plugin hooks preserve backward compatibility & human schema metadata is complete
    def test_01_plugin_hooks_backward_compatibility_and_human_schema(self) -> None:
        minimal = _LegacyMinimalFamilyPlugin()
        human_model = load_model_definition(_PACKAGED_MODELS_DIR / "human")

        # Default hooks on legacy plugin return safe non-editable defaults
        min_schema = minimal.get_configuration_schema(human_model)
        self.assertIs(min_schema["editable"], False)
        self.assertEqual(min_schema["unknownFieldsPolicy"], "read_only_preserve")
        self.assertEqual(min_schema["sections"], [])
        self.assertEqual(minimal.validate_configuration(human_model), [])
        self.assertEqual(minimal.validate_assembly_geometry(human_model, None), [])
        self.assertEqual(minimal.get_expression_sections(human_model), ())

        # Human plugin declares editable numeric sections and read-only structural/topology sections
        human_plugin = HumanFamilyPlugin()
        self.assertEqual(
            human_plugin.get_expression_sections(human_model),
            ("derivedHeadMetrics", "derivedBodyMetrics"),
        )
        schema = human_plugin.get_configuration_schema(human_model)
        self.assertIs(schema["editable"], True)
        self.assertEqual(schema["unknownFieldsPolicy"], "read_only_preserve")
        by_id = {s["id"]: s for s in schema["sections"]}

        for editable_id in (
            "anatomy.headSculpt",
            "anatomy.bodySculpt",
            "anatomy.ears",
            "anatomy.eyebrows",
            "anatomy.eyelashes",
        ):
            self.assertIn(editable_id, by_id)
            self.assertIs(by_id[editable_id]["editable"], True)

        # Topology counts inside eyebrows/eyelashes must be explicitly read-only
        brow_fields = {f["key"]: f for f in by_id["anatomy.eyebrows"]["fields"]}
        self.assertIs(brow_fields["strandCount"]["editable"], False)
        self.assertIs(brow_fields["segLen"]["editable"], False)
        self.assertIs(brow_fields["baseHalfLen"]["editable"], True)

        lash_fields = {f["key"]: f for f in by_id["anatomy.eyelashes"]["fields"]}
        self.assertIs(lash_fields["upperCount"]["editable"], False)
        self.assertIs(lash_fields["lowerCount"]["editable"], False)
        self.assertIs(lash_fields["segLen"]["editable"], False)
        self.assertIs(lash_fields["baseLen"]["editable"], True)

        # Derived expressions (ANAT-224E.3B) & profile numeric shaping (ANAT-224E.4B) are editable;
        # materials, resolutions, and components remain strictly read-only.
        for expr_id in ("anatomy.derivedHeadMetrics", "anatomy.derivedBodyMetrics"):
            self.assertIn(expr_id, by_id)
            self.assertIs(by_id[expr_id]["editable"], True)
            self.assertEqual(by_id[expr_id]["kind"], "expressions")
        for prof_id in ("profiles.head", "profiles.body.torso", "profiles.body.arm", "profiles.body.leg"):
            self.assertIn(prof_id, by_id)
            self.assertIs(by_id[prof_id]["editable"], True)
            self.assertEqual(by_id[prof_id]["kind"], "profile")
        for ro_id in (
            "materials",
            "manifest.resolutions",
            "components",
        ):
            self.assertIn(ro_id, by_id)
            self.assertIs(by_id[ro_id]["editable"], False)

        # Baseline packaged human model passes Tier B validation with zero errors
        self.assertEqual(human_plugin.validate_configuration(human_model), [])

    # 2. Tier C Geometry Validator: finite scan (NaN blind spot), indices, attributes, budgets, polar caps, seam alignment
    def test_02_tier_c_geometry_validator_catches_nan_and_mesh_and_attachment_defects(self) -> None:
        human_model = load_model_definition(_PACKAGED_MODELS_DIR / "human")
        registry = PluginRegistry()
        registry.register_family(HumanFamilyPlugin())
        engine = CompositionEngine(registry)

        # Baseline human full-body (head + body) passes Tier C with ZERO errors and ZERO warnings
        assembly = engine.generate(
            human_model,
            human_model.default_values(),
            GenerationOptions(resolution="low", enabled_components=("head", "body"), include_body=True),
            use_cache=False,
        )
        base_report = validate_assembly_geometry(human_model, assembly, registry=registry)
        self.assertTrue(base_report.valid, base_report.to_json())
        self.assertEqual(base_report.errors, [])
        self.assertEqual(base_report.warnings, [])

        # NaN in non-first vertex while bbox_min/bbox_max stay finite (MeshData.validate() blind spot!)
        nan_mesh = build_uv_sphere(0.5, 8, 8, (0.0, 0.0, 0.0))
        nan_mesh.positions[3] = float("nan")
        nan_mesh.compute_bounding_box()
        nan_mesh.validate("blind_spot_check")  # Legacy validate() misses this!
        rep_nan = GeometryValidationReport()
        validate_mesh(nan_mesh, component_id="test", mesh_name="nan_sphere", report=rep_nan)
        self.assertFalse(rep_nan.valid)
        self.assertTrue(any(e["code"] == "non_finite_position" for e in rep_nan.errors))

        # Out-of-bounds index, non-finite UV, non-finite normal, non-finite color
        bad_mesh = MeshData(
            positions=array("f", [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0]),
            uvs=array("f", [0.0, float("inf"), 1.0, 0.0, 0.0, 1.0]),
            indices=array("I", [0, 1, 99]),
            normals=array("f", [0.0, 0.0, 1.0, float("nan"), 0.0, 1.0, 0.0, 0.0, 1.0]),
            colors=array("f", [1.0, 1.0, 1.0, 1.0, float("-inf"), 1.0, 1.0, 1.0, 1.0]),
            bbox_min=(0.0, 0.0, 0.0),
            bbox_max=(1.0, 1.0, 0.0),
        )
        rep_bad = GeometryValidationReport()
        validate_mesh(bad_mesh, component_id="test", mesh_name="bad", report=rep_bad)
        err_codes = {e["code"] for e in rep_bad.errors}
        self.assertIn("index_out_of_bounds", err_codes)
        self.assertIn("non_finite_uv", err_codes)
        self.assertIn("non_finite_normal", err_codes)
        self.assertIn("non_finite_color", err_codes)

        # Collapsed & exploded meshes
        collapsed = MeshData(
            positions=array("f", [0.0, 0.0, 0.0, 1e-6, 0.0, 0.0, 0.0, 1e-6, 0.0]),
            uvs=array("f", [0.0, 0.0, 1.0, 0.0, 0.0, 1.0]),
            indices=array("I", [0, 1, 2]),
        ).finalize()
        rep_col = GeometryValidationReport()
        validate_mesh(collapsed, component_id="test", mesh_name="collapsed", report=rep_col)
        self.assertTrue(any(e["code"] == "collapsed_geometry" for e in rep_col.errors))

        exploded = MeshData(
            positions=array("f", [0.0, 0.0, 0.0, 250.0, 0.0, 0.0, 0.0, 250.0, 0.0]),
            uvs=array("f", [0.0, 0.0, 1.0, 0.0, 0.0, 1.0]),
            indices=array("I", [0, 1, 2]),
        ).finalize()
        rep_exp = GeometryValidationReport()
        validate_mesh(exploded, component_id="test", mesh_name="exploded", report=rep_exp)
        self.assertTrue(any(e["code"] == "exploded_geometry" for e in rep_exp.errors))

        # Geometry budget exceeded
        budget_rep = validate_assembly_geometry(
            human_model, assembly, registry=registry, max_vertices=100, max_triangles=100
        )
        self.assertFalse(budget_rep.valid)
        self.assertTrue(any(e["code"] == "geometry_budget_exceeded" for e in budget_rep.errors))

        # Broken head/body neck_base alignment & non-positive attachment radius
        broken_assembly = copy.deepcopy(assembly)
        neck_att = broken_assembly.attachments["neck_base"]
        broken_neck = AttachmentPoint(
            name=neck_att.name,
            kind=neck_att.kind,
            position=(0.0, neck_att.position[1] + 2.5, 0.0),
            rotation=neck_att.rotation,
            scale=neck_att.scale,
            dimensions={"rx": -0.2, "rzFront": 0.3, "rzBack": 0.3},
            space=neck_att.space,
        )
        broken_assembly.attachments["neck_base"] = broken_neck
        broken_assembly.components["head"].attachments["neck_base"] = broken_neck
        seam_rep = validate_assembly_geometry(human_model, broken_assembly, registry=registry)
        seam_codes = {e["code"] for e in seam_rep.errors}
        self.assertIn("non_positive_attachment_dimension", seam_codes)
        self.assertIn("broken_neck_alignment", seam_codes)

    # 3. Deterministic geometryConfigRevision: changes on geometry edits, stable on metadata/lifecycle edits
    def test_03_geometry_config_revision_determinism_and_stability(self) -> None:
        model_id, _, rev0 = self._create_human_draft("Geom Rev Draft")

        st, detail0 = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st, 200)
        geom_rev0 = detail0["geometryConfigRevision"]
        self.assertTrue(geom_rev0.startswith("sha256:"))
        self.assertEqual(len(geom_rev0), 7 + 64)

        # Prime shared CompositionEngine caches
        model_live = self.router.models.get_model(model_id)
        gen0 = self.router.generation.generate(
            model_live, {"resolution": "low", "includeBody": True, "values": {}}
        )
        self.assertGreater(gen0["vertexCount"], 0)

        # Metadata-only edit changes modelRevision but MUST NOT change geometryConfigRevision
        st_meta, meta_res = self.router.handle_patch(
            f"/api/models/{model_id}/metadata",
            {
                "name": "Renamed Geom Rev Draft",
                "description": "Metadata-only edit",
                "tags": ["test"],
                "expectedRevision": detail0["manifestRevision"],
            },
        )
        self.assertEqual(st_meta, 200, meta_res)
        self.assertEqual(meta_res["geometryConfigRevision"], geom_rev0)
        rev1 = meta_res["modelRevision"]
        self.assertNotEqual(rev1, rev0)

        # Prime shared CompositionEngine caches right before lifecycle-only edit
        model_before_lc = self.router.models.get_model(model_id)
        gen_before_lc = self.router.generation.generate(
            model_before_lc, {"resolution": "low", "includeBody": True, "values": {}}
        )
        self.assertGreater(gen_before_lc["vertexCount"], 0)

        # Lifecycle-only edit changes modelRevision but MUST NOT change geometryConfigRevision or bust cache
        st_lc, lc_res = self.router.handle_patch(
            f"/api/models/{model_id}/parameters/noseWidth/lifecycle",
            {
                "expectedModelRevision": rev1,
                "changes": {"deprecated": True, "replacementParameter": "noseLength"},
            },
        )
        self.assertEqual(st_lc, 200, lc_res)
        self.assertEqual(lc_res["model"]["geometryConfigRevision"], geom_rev0)

        model_after_lc = self.router.models.get_model(model_id)
        gen_after_lc = self.router.generation.generate(
            model_after_lc, {"resolution": "low", "includeBody": True, "values": {}}
        )
        self.assertEqual(sorted(gen_after_lc["cacheHits"]), ["body", "head"])
        self.assertEqual(gen_after_lc["cacheMisses"], [])

        # Geometry-affecting config mutations MUST change geometryConfigRevision
        m = self.router.models.get_model(model_id)
        m_anat = dataclasses.replace(m, anatomy=copy.deepcopy(m.anatomy))
        m_anat.anatomy["headSculpt"]["nasionDepth"] = 0.055
        self.assertNotEqual(compute_geometry_config_revision(m_anat), geom_rev0)

        m_prof = dataclasses.replace(m, profiles=copy.deepcopy(m.profiles))
        m_prof.profiles["head"]["yOffset"] = 0.28
        self.assertNotEqual(compute_geometry_config_revision(m_prof), geom_rev0)

        m_res = dataclasses.replace(m, resolutions=copy.deepcopy(m.resolutions))
        m_res.resolutions["low"]["radial"] = 72
        self.assertNotEqual(compute_geometry_config_revision(m_res), geom_rev0)

        m_cs = dataclasses.replace(
            m,
            coordinate_system=CoordinateSystemSpec(
                units="centimeters", up_axis="Y", forward_axis="+Z", right_axis="+X", handedness="right"
            ),
        )
        self.assertNotEqual(compute_geometry_config_revision(m_cs), geom_rev0)

    # 4. Non-destructive POST /configuration/preview: valid patch, zero disk/cache mutation, errors, concurrency
    def test_04_configuration_preview_valid_invalid_isolation_and_concurrency(self) -> None:
        model_id, draft_id, rev0 = self._create_human_draft("Isolated Preview Draft")

        # Prime shared cache and record exact on-disk SHA-256 snapshot of draft & data dir
        live_model = self.router.models.get_model(model_id)
        self.router.generation.generate(
            live_model, {"resolution": "low", "includeBody": True, "values": {}}
        )
        cache_before = self.router.generation._engine.cache_size_for_model(model_id)
        disk_before = _dir_sha256_snapshot(self.data_dir)
        packaged_before = _dir_sha256_snapshot(_PACKAGED_MODELS_DIR / "human")

        # Valid preview patch on editable numeric sections
        st, res = self.router.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {
                "expectedModelRevision": rev0,
                "requestSeq": 42,
                "changes": {
                    "anatomy.headSculpt": {"nasionDepth": 0.06, "noseTipBulbBase": 0.09},
                    "bodySculpt": {"pecBase": 0.11},
                },
            },
        )
        self.assertEqual(st, 200, res)
        self.assertIs(res["readOnlyPreview"], True)
        self.assertIs(res["valid"], True)
        self.assertEqual(res["modelId"], model_id)
        self.assertEqual(res["draftId"], draft_id)
        self.assertEqual(res["expectedModelRevision"], rev0)
        self.assertEqual(res["requestSeq"], 42)
        self.assertNotEqual(res["candidateGeometryConfigRevision"], res["baseGeometryConfigRevision"])
        self.assertTrue(res["validation"]["valid"])
        self.assertEqual(res["preview"]["resolution"], "low")
        self.assertIn("head", res["preview"]["components"])
        self.assertIn("body", res["preview"]["components"])

        # ZERO disk writes & ZERO shared CompositionEngine cache pollution
        self.assertEqual(_dir_sha256_snapshot(self.data_dir), disk_before)
        self.assertEqual(_dir_sha256_snapshot(_PACKAGED_MODELS_DIR / "human"), packaged_before)
        self.assertEqual(
            self.router.generation._engine.cache_size_for_model(model_id), cache_before
        )

        # Read-only topology field rejected with 400 read_only_field
        st_ro, ro_err = self.router.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {
                "expectedModelRevision": rev0,
                "changes": {"anatomy.eyebrows": {"strandCount": 80}},
            },
        )
        self.assertEqual(st_ro, 400, ro_err)
        self.assertEqual(ro_err["code"], "read_only_field")

        # Read-only sections (materials / components) & immutable profile fields rejected with 400 read_only_field
        for ro_sec in ("materials", "components"):
            st_sec, sec_err = self.router.handle_post(
                f"/api/models/{model_id}/configuration/preview",
                {"expectedModelRevision": rev0, "changes": {ro_sec: {"x": 1.0}}},
            )
            self.assertEqual(st_sec, 400, sec_err)
            self.assertEqual(sec_err["code"], "read_only_field")

        # Out-of-bounds value & arbitrary file path rejected with 400
        st_oob, oob_err = self.router.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {
                "expectedModelRevision": rev0,
                "changes": {"anatomy.headSculpt": {"nasionDepth": 99.0}},
            },
        )
        self.assertEqual(st_oob, 400, oob_err)
        self.assertIn("anatomy.headSculpt.nasionDepth", oob_err.get("fieldErrors", {}))

        st_path, _ = self.router.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {
                "expectedModelRevision": rev0,
                "changes": {"../manifest.yaml": {"label": "hacked"}},
            },
        )
        self.assertEqual(st_path, 400)

        # Stale expectedModelRevision returns 409 revision_conflict with currentGeometryConfigRevision
        st_stale, stale_err = self.router.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {
                "expectedModelRevision": "sha256:" + "0" * 64,
                "changes": {"anatomy.headSculpt": {"nasionDepth": 0.04}},
            },
        )
        self.assertEqual(st_stale, 409, stale_err)
        self.assertEqual(stale_err["code"], "revision_conflict")
        self.assertEqual(stale_err["currentModelRevision"], rev0)
        self.assertIn("currentGeometryConfigRevision", stale_err)

        # Packaged human model is protected (403 read_only_model)
        st_pkg, pkg_err = self.router.handle_post(
            "/api/models/human/configuration/preview",
            {
                "expectedModelRevision": rev0,
                "changes": {"anatomy.headSculpt": {"nasionDepth": 0.04}},
            },
        )
        self.assertEqual(st_pkg, 403, pkg_err)
        self.assertEqual(pkg_err["code"], "read_only_model")

        # Unknown model returns 404
        st_404, _ = self.router.handle_post(
            "/api/models/nonexistent_model/configuration/preview",
            {"expectedModelRevision": rev0, "changes": {}},
        )
        self.assertEqual(st_404, 404)

        # Concurrent preview isolation: 2 simultaneous previews with different patches do not interfere
        results: List[Tuple[int, Dict[str, Any]]] = []
        errors: List[Exception] = []

        def _worker(nasion_val: float, seq: int) -> None:
            try:
                results.append(
                    self.router.handle_post(
                        f"/api/models/{model_id}/configuration/preview",
                        {
                            "expectedModelRevision": rev0,
                            "requestSeq": seq,
                            "includeBody": False,
                            "changes": {"anatomy.headSculpt": {"nasionDepth": nasion_val}},
                        },
                    )
                )
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        t1 = threading.Thread(target=_worker, args=(0.02, 101))
        t2 = threading.Thread(target=_worker, args=(0.12, 102))
        t1.start()
        t2.start()
        t1.join()
        t2.join()

        self.assertEqual(errors, [])
        self.assertEqual(len(results), 2)
        by_seq = {body["requestSeq"]: (code, body) for code, body in results}
        self.assertEqual(by_seq[101][0], 200)
        self.assertEqual(by_seq[102][0], 200)
        self.assertNotEqual(
            by_seq[101][1]["candidateGeometryConfigRevision"],
            by_seq[102][1]["candidateGeometryConfigRevision"],
        )
        self.assertNotEqual(
            by_seq[101][1]["preview"]["head"]["bust"]["positions"],
            by_seq[102][1]["preview"]["head"]["bust"]["positions"],
        )
        self.assertEqual(_dir_sha256_snapshot(self.data_dir), disk_before)

    # 5. Synthetic non-human models: non-editable legacy plugin rejected cleanly, faulty NaN preview blocked with 422
    def test_05_synthetic_plugins_non_editable_and_tier_c_blocking_422(self) -> None:
        _write_synthetic_draft(
            self.data_dir, "synth_min", "minimal", "orb", "minimal.orb"
        )
        _write_synthetic_draft(
            self.data_dir,
            "synth_faulty",
            "faulty",
            "shell",
            "faulty.shell",
            anatomy_yaml='schema_version: "1.0"\nshellConfig:\n  gain: 0.0\n',
        )

        storage = DraftStorage(self.data_dir, packaged_models_dir=_PACKAGED_MODELS_DIR)
        loader = ModelLoader(_PACKAGED_MODELS_DIR, draft_storage=storage)
        registry = PluginRegistry()
        registry.register_family(HumanFamilyPlugin())
        registry.register_family(_LegacyMinimalFamilyPlugin())
        registry.register_family(_FaultyFamilyPlugin())
        model_service = ModelService(loader, registry)
        preview_service = ConfigurationPreviewService(model_service, registry)
        from python_backend.api.router import APIRouter
        from python_backend.services.generation_service import GenerationService
        from python_backend.services.preset_service import PresetService

        router = APIRouter(
            model_service,
            PresetService(self.data_dir),
            GenerationService(registry, CompositionEngine(registry)),
            config_preview_service=preview_service,
        )

        # Legacy minimal plugin without config schema -> 400 configuration_not_editable
        min_detail = model_service.get_model_detail("synth_min")
        st_min, min_err = router.handle_post(
            "/api/models/synth_min/configuration/preview",
            {"expectedModelRevision": min_detail["modelRevision"], "changes": {}},
        )
        self.assertEqual(st_min, 400, min_err)
        self.assertEqual(min_err["code"], "configuration_not_editable")

        # Faulty plugin with safe gain=0.2 -> 200 valid preview
        faulty_detail = model_service.get_model_detail("synth_faulty")
        st_ok, ok_res = router.handle_post(
            "/api/models/synth_faulty/configuration/preview",
            {
                "expectedModelRevision": faulty_detail["modelRevision"],
                "requestSeq": "safe-1",
                "changes": {"anatomy.shellConfig": {"gain": 0.2}},
            },
        )
        self.assertEqual(st_ok, 200, ok_res)
        self.assertTrue(ok_res["valid"])

        # Faulty plugin with gain=0.9 injects NaN vertex -> blocked by Tier C with HTTP 422 & preview=None
        st_422, err_422 = router.handle_post(
            "/api/models/synth_faulty/configuration/preview",
            {
                "expectedModelRevision": faulty_detail["modelRevision"],
                "requestSeq": "nan-2",
                "changes": {"anatomy.shellConfig": {"gain": 0.9}},
            },
        )
        self.assertEqual(st_422, 422, err_422)
        self.assertEqual(err_422["code"], "geometry_validation_failed")
        self.assertIs(err_422["valid"], False)
        self.assertIsNone(err_422["preview"])
        self.assertEqual(err_422["requestSeq"], "nan-2")
        self.assertTrue(
            any(e["code"] == "non_finite_position" for e in err_422["validation"]["errors"])
        )


if __name__ == "__main__":
    unittest.main()
