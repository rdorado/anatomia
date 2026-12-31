"""Backend unit, integration, security, and isolation tests for ANAT-302A:
Read-Only Mesh Topology Inspection Contract and Stable Element Identifiers.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from python_backend.api.router import APIRouter
from python_backend.core.mesh import MeshData, build_uv_sphere
from python_backend.core.serialization.yaml_loader import dump_yaml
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
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.server import build_default_router
from python_backend.services.asset_service import MeshAssetService
from python_backend.services.draft_service import DraftService
from python_backend.services.generation_service import GenerationService
from python_backend.services.mesh_topology import (
    DEFAULT_TOPOLOGY_PAGE_LIMIT,
    MAX_TOPOLOGY_PAGE_LIMIT,
    TOPOLOGY_IDENTITY_SCOPE,
    TOPOLOGY_SCHEMA_VERSION,
    MeshTopologyLimits,
    TopologyInspectionError,
    inspect_obj_topology,
)
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService

MODELS_DIR = Path(__file__).resolve().parent.parent.parent / "data" / "models"


QUAD_OBJ = (
    b"# Single quad in XY plane\n"
    b"v 0.0 0.0 0.0\n"
    b"v 1.0 0.0 0.0\n"
    b"v 1.0 1.0 0.0\n"
    b"v 0.0 1.0 0.0\n"
    b"f 1 2 3 4\n"
)

QUAD_NEGATIVE_OBJ = (
    b"# Identical quad using negative OBJ indices\n"
    b"v 0.0 0.0 0.0\n"
    b"v 1.0 0.0 0.0\n"
    b"v 1.0 1.0 0.0\n"
    b"v 0.0 1.0 0.0\n"
    b"f -4 -3 -2 -1\n"
)

CLOSED_TETRA_OBJ = (
    b"# Consistently oriented closed tetrahedron (V=4, E=6, F=4, chi=2)\n"
    b"v 0.0 0.0 0.0\n"
    b"v 1.0 0.0 0.0\n"
    b"v 0.0 1.0 0.0\n"
    b"v 0.0 0.0 1.0\n"
    b"f 1 3 2\n"
    b"f 1 2 4\n"
    b"f 2 3 4\n"
    b"f 3 1 4\n"
)

CLOSED_CUBE_QUADS_OBJ = (
    b"# Closed quad cube (V=8, E=12, F=6, T=12, chi=2)\n"
    b"v 0 0 0\n"
    b"v 1 0 0\n"
    b"v 1 1 0\n"
    b"v 0 1 0\n"
    b"v 0 0 1\n"
    b"v 1 0 1\n"
    b"v 1 1 1\n"
    b"v 0 1 1\n"
    b"f 1 4 3 2\n"
    b"f 5 6 7 8\n"
    b"f 1 2 6 5\n"
    b"f 2 3 7 6\n"
    b"f 3 4 8 7\n"
    b"f 4 1 5 8\n"
)


class _SyntheticOrbComponent(ComponentPlugin):
    plugin_id = "orb302.shell"

    def generate(self, model, parameters, options: GenerationOptions, attachments):
        mesh: MeshData = build_uv_sphere(1.0, 18, 18, (0.0, 0.0, 0.0))
        return ComponentOutput(component_id="shell", meshes={"shell": mesh})


class _SyntheticFamilyPlugin(ModelFamilyPlugin):
    family_id = "orb302"

    def get_component_plugins(self):
        return {"orb302.shell": _SyntheticOrbComponent()}


def _snapshot_tree(root: Path) -> dict[str, tuple[int, str]]:
    """Record every file relative path, size, and SHA-256 under root for read-only verification."""
    state: dict[str, tuple[int, str]] = {}
    for dirpath, _, filenames in os.walk(root):
        for fn in filenames:
            fp = Path(dirpath) / fn
            rel = fp.relative_to(root).as_posix()
            raw = fp.read_bytes()
            state[rel] = (len(raw), hashlib.sha256(raw).hexdigest())
    return state


class MeshTopologyInspectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name)
        self.data_dir = self.tmp_dir / "data"
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.router = build_default_router(self.data_dir, MODELS_DIR)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _create_draft(self, name: str = "Topology Test Draft") -> dict:
        status, body = self.router.handle_post(
            "/api/models/human/drafts", {"name": name}
        )
        self.assertEqual(status, 201, body)
        return body

    def _import_obj(
        self,
        model_id: str,
        expected_rev: str,
        raw_bytes: bytes,
        filename: str = "mesh.obj",
    ) -> dict:
        status, body = self.router.handle_post(
            f"/api/models/{model_id}/assets/import",
            {
                "expectedModelRevision": expected_rev,
                "format": "obj",
                "filename": filename,
                "contentBase64": base64.b64encode(raw_bytes).decode("ascii"),
            },
        )
        self.assertIn(status, (200, 201), body)
        return body

    def _inspect(
        self,
        model_id: str,
        asset_id: str,
        query: dict[str, list[str]] | None = None,
    ) -> tuple[int, dict]:
        return self.router.handle_get(
            f"/api/models/{model_id}/assets/{asset_id}/topology",
            query=query,
        )

    # 1, 2, 3, 4, 5: Deterministic IDs, canonical edges, polygon ordering, triangulation provenance
    def test_01_to_05_ids_canonical_edges_polygon_order_and_triangulation_provenance(self) -> None:
        draft = self._create_draft()
        mid = draft["modelId"]
        imp = self._import_obj(mid, draft["modelRevision"], QUAD_OBJ, "quad.obj")
        aid = imp["asset"]["assetId"]
        sha = imp["asset"]["contentSha256"]

        status, topo = self._inspect(
            mid,
            aid,
            query={"includeAdjacency": ["true"], "includeTriangles": ["true"]},
        )
        self.assertEqual(status, 200, topo)
        self.assertEqual(topo["assetId"], aid)
        self.assertEqual(topo["contentSha256"], sha)
        self.assertEqual(topo["topologySchemaVersion"], TOPOLOGY_SCHEMA_VERSION)
        self.assertEqual(topo["identityScope"], TOPOLOGY_IDENTITY_SCOPE)
        self.assertEqual(topo["counts"], {
            "vertices": 4,
            "faces": 1,
            "edges": 4,
            "triangles": 2,
            "quads": 1,
            "ngons": 0,
        })

        # 1. Deterministic vertex IDs in original source order
        verts = topo["elements"]["vertices"]
        self.assertEqual([v["id"] for v in verts], ["v:0", "v:1", "v:2", "v:3"])
        self.assertEqual([v["index"] for v in verts], [0, 1, 2, 3])
        self.assertEqual(verts[2]["position"], [1.0, 1.0, 0.0])

        # 3. Canonical undirected edge IDs sorted lexicographically: (0,1), (0,3), (1,2), (2,3)
        edges = topo["elements"]["edges"]
        self.assertEqual([e["id"] for e in edges], ["e:0", "e:1", "e:2", "e:3"])
        self.assertEqual(
            [e["vertexIndices"] for e in edges],
            [[0, 1], [0, 3], [1, 2], [2, 3]],
        )
        self.assertEqual(edges[1]["vertexIds"], ["v:0", "v:3"])
        for e in edges:
            self.assertEqual(e["faceIndices"], [0])
            self.assertEqual(e["faceIds"], ["f:0"])

        # 2 & 4. Source polygon ordering & perimeter edge adjacency (0->1: e:0, 1->2: e:2, 2->3: e:3, 3->0: e:1)
        faces = topo["elements"]["faces"]
        self.assertEqual(len(faces), 1)
        self.assertEqual(faces[0]["id"], "f:0")
        self.assertEqual(faces[0]["vertexIndices"], [0, 1, 2, 3])
        self.assertEqual(faces[0]["vertexIds"], ["v:0", "v:1", "v:2", "v:3"])
        self.assertEqual(faces[0]["edgeIndices"], [0, 2, 3, 1])
        self.assertEqual(faces[0]["edgeIds"], ["e:0", "e:2", "e:3", "e:1"])
        self.assertEqual(faces[0]["triangleCount"], 2)

        # Vertex adjacency sorted deterministically
        self.assertEqual(verts[0]["edgeIndices"], [0, 1])
        self.assertEqual(verts[0]["edgeIds"], ["e:0", "e:1"])
        self.assertEqual(verts[0]["faceIndices"], [0])
        self.assertEqual(verts[0]["faceIds"], ["f:0"])

        # 5. Triangulation provenance: 2 derived triangles map back to f:0
        tri_section = topo["triangulation"]
        self.assertEqual(tri_section["policy"], "fan_ordered")
        self.assertIn("concave", tri_section["identityNote"].lower())
        tris = tri_section["triangles"]
        self.assertEqual(len(tris), 2)
        self.assertEqual(tris[0], {
            "triangleIndex": 0,
            "sourceFaceIndex": 0,
            "sourceFaceId": "f:0",
            "faceTriangleIndex": 0,
            "vertexIndices": [0, 1, 2],
            "vertexIds": ["v:0", "v:1", "v:2"],
            "degenerate": False,
        })
        self.assertEqual(tris[1], {
            "triangleIndex": 1,
            "sourceFaceIndex": 0,
            "sourceFaceId": "f:0",
            "faceTriangleIndex": 1,
            "vertexIndices": [0, 2, 3],
            "vertexIds": ["v:0", "v:2", "v:3"],
            "degenerate": False,
        })

    # 6. Duplicate vertex position preservation (no welding)
    def test_06_duplicate_vertex_positions_preserved_without_welding(self) -> None:
        dup_obj = (
            b"v 0 0 0\n"
            b"v 1 0 0\n"
            b"v 0 1 0\n"
            b"v 0 0 0\n"  # duplicate of v:0
            b"v 1 0 0\n"  # duplicate of v:1
            b"v 0 0 1\n"
            b"f 1 2 3\n"
            b"f 4 5 6\n"
        )
        topo = inspect_obj_topology(
            dup_obj,
            asset_id="asset_sha256_" + "a" * 24,
            content_sha256="a" * 64,
        ).to_response_json(include_adjacency=True)
        self.assertEqual(topo["counts"]["vertices"], 6)
        self.assertEqual(topo["counts"]["edges"], 6)
        self.assertEqual(topo["metrics"]["duplicateVertexPositions"], 2)
        self.assertEqual(topo["metrics"]["connectedComponents"], 2)
        self.assertEqual(topo["elements"]["vertices"][0]["position"], [0.0, 0.0, 0.0])
        self.assertEqual(topo["elements"]["vertices"][3]["position"], [0.0, 0.0, 0.0])
        codes = {d["code"] for d in topo["diagnostics"]}
        self.assertIn("duplicate_vertices_present", codes)

    # 7. Boundary edge detection
    def test_07_boundary_edge_detection(self) -> None:
        open_res = inspect_obj_topology(
            QUAD_OBJ,
            asset_id="asset_sha256_" + "b" * 24,
            content_sha256="b" * 64,
        ).to_response_json()
        self.assertEqual(open_res["metrics"]["boundaryEdges"], 4)
        self.assertEqual(open_res["metrics"]["manifoldInteriorEdges"], 0)
        self.assertTrue(all(e["isBoundary"] for e in open_res["elements"]["edges"]))
        b_diags = [d for d in open_res["diagnostics"] if d["code"] == "boundary_edges_present"]
        self.assertEqual(len(b_diags), 1)
        self.assertEqual(b_diags[0]["severity"], "info")

        closed_res = inspect_obj_topology(
            CLOSED_CUBE_QUADS_OBJ,
            asset_id="asset_sha256_" + "c" * 24,
            content_sha256="c" * 64,
        ).to_response_json()
        self.assertEqual(closed_res["metrics"]["boundaryEdges"], 0)
        self.assertEqual(closed_res["metrics"]["manifoldInteriorEdges"], 12)
        self.assertFalse(any(e["isBoundary"] for e in closed_res["elements"]["edges"]))

    # 8. Non-manifold edge detection
    def test_08_non_manifold_edge_detection(self) -> None:
        # Three triangles sharing edge (0, 1)
        non_manifold_obj = (
            b"v 0 0 0\n"
            b"v 1 0 0\n"
            b"v 0 1 0\n"
            b"v 0 -1 0\n"
            b"v 0 0 1\n"
            b"f 1 2 3\n"
            b"f 1 2 4\n"
            b"f 1 2 5\n"
        )
        res = inspect_obj_topology(
            non_manifold_obj,
            asset_id="asset_sha256_" + "d" * 24,
            content_sha256="d" * 64,
        ).to_response_json(include_adjacency=True)
        self.assertEqual(res["metrics"]["nonManifoldEdges"], 1)
        self.assertEqual(res["metrics"]["boundaryEdges"], 6)
        self.assertFalse(res["metrics"]["eulerApplicable"])
        nm_edges = [e for e in res["elements"]["edges"] if e["isNonManifold"]]
        self.assertEqual(len(nm_edges), 1)
        self.assertEqual(nm_edges[0]["vertexIndices"], [0, 1])
        self.assertEqual(nm_edges[0]["faceIndices"], [0, 1, 2])
        nm_diags = [d for d in res["diagnostics"] if d["code"] == "non_manifold_edges_detected"]
        self.assertEqual(len(nm_diags), 1)
        self.assertEqual(nm_diags[0]["severity"], "warning")
        self.assertEqual(nm_diags[0]["elementIds"], [nm_edges[0]["id"]])

    # 9. Isolated vertex detection
    def test_09_isolated_vertex_detection(self) -> None:
        iso_obj = (
            b"v 0 0 0\n"
            b"v 1 0 0\n"
            b"v 0 1 0\n"
            b"v 9 9 9\n"  # isolated v:3
            b"f 1 2 3\n"
        )
        res = inspect_obj_topology(
            iso_obj,
            asset_id="asset_sha256_" + "e" * 24,
            content_sha256="e" * 64,
        ).to_response_json(include_adjacency=True)
        self.assertEqual(res["metrics"]["isolatedVertices"], 1)
        self.assertFalse(res["metrics"]["eulerApplicable"])
        self.assertTrue(res["elements"]["vertices"][3]["isolated"])
        self.assertEqual(res["elements"]["vertices"][3]["faceIndices"], [])
        self.assertEqual(res["elements"]["vertices"][3]["edgeIndices"], [])
        iso_diags = [d for d in res["diagnostics"] if d["code"] == "isolated_vertices_detected"]
        self.assertEqual(len(iso_diags), 1)
        self.assertEqual(iso_diags[0]["severity"], "warning")
        self.assertEqual(iso_diags[0]["elementIds"], ["v:3"])

    # 10. Connected component detection (iterative BFS)
    def test_10_connected_component_detection(self) -> None:
        two_comp_obj = (
            b"v 0 0 0\nv 1 0 0\nv 0 1 0\n"
            b"v 5 0 0\nv 6 0 0\nv 5 1 0\n"
            b"v 10 0 0\nv 11 0 0\nv 10 1 0\n"
            b"f 1 2 3\n"
            b"f 4 5 6\n"
            b"f 7 8 9\n"
        )
        res = inspect_obj_topology(
            two_comp_obj,
            asset_id="asset_sha256_" + "f" * 24,
            content_sha256="f" * 64,
        ).to_response_json()
        self.assertEqual(res["metrics"]["connectedComponents"], 3)
        self.assertEqual(res["metrics"]["surfaceConnectedComponents"], 3)
        comp_diags = [d for d in res["diagnostics"] if d["code"] == "multiple_connected_components"]
        self.assertEqual(len(comp_diags), 1)
        self.assertEqual(comp_diags[0]["severity"], "info")
        self.assertEqual(comp_diags[0]["count"], 3)

    # 11. Euler characteristic
    def test_11_euler_characteristic_and_applicability(self) -> None:
        cube = inspect_obj_topology(
            CLOSED_CUBE_QUADS_OBJ,
            asset_id="asset_sha256_" + "1" * 24,
            content_sha256="1" * 64,
        ).to_response_json(summary_only=True)
        self.assertEqual(cube["metrics"]["eulerCharacteristic"], 2)  # 8 - 12 + 6 = 2
        self.assertTrue(cube["metrics"]["eulerApplicable"])

        tetra = inspect_obj_topology(
            CLOSED_TETRA_OBJ,
            asset_id="asset_sha256_" + "2" * 24,
            content_sha256="2" * 64,
        ).to_response_json(summary_only=True)
        self.assertEqual(tetra["metrics"]["eulerCharacteristic"], 2)  # 4 - 6 + 4 = 2
        self.assertTrue(tetra["metrics"]["eulerApplicable"])

        quad = inspect_obj_topology(
            QUAD_OBJ,
            asset_id="asset_sha256_" + "3" * 24,
            content_sha256="3" * 64,
        ).to_response_json(summary_only=True)
        self.assertEqual(quad["metrics"]["eulerCharacteristic"], 1)  # 4 - 4 + 1 = 1
        self.assertTrue(quad["metrics"]["eulerApplicable"])

    # 12. Winding inconsistency diagnostics
    def test_12_winding_inconsistency_diagnostics(self) -> None:
        # Both triangles traverse shared edge (0 -> 1) in the same direction => inconsistent!
        bad_winding_obj = (
            b"v 0 0 0\n"
            b"v 1 0 0\n"
            b"v 0 1 0\n"
            b"v 0 -1 0\n"
            b"f 1 2 3\n"
            b"f 1 2 4\n"
        )
        bad = inspect_obj_topology(
            bad_winding_obj,
            asset_id="asset_sha256_" + "4" * 24,
            content_sha256="4" * 64,
        ).to_response_json()
        self.assertEqual(bad["metrics"]["inconsistentWindingEdges"], 1)
        w_diags = [d for d in bad["diagnostics"] if d["code"] == "inconsistent_face_winding"]
        self.assertEqual(len(w_diags), 1)
        self.assertEqual(w_diags[0]["severity"], "warning")
        self.assertTrue(bad["elements"]["edges"][0]["hasInconsistentWinding"])

        # Consistently oriented closed tetrahedron => 0 inconsistent winding edges
        good = inspect_obj_topology(
            CLOSED_TETRA_OBJ,
            asset_id="asset_sha256_" + "5" * 24,
            content_sha256="5" * 64,
        ).to_response_json()
        self.assertEqual(good["metrics"]["inconsistentWindingEdges"], 0)
        self.assertFalse(any(d["code"] == "inconsistent_face_winding" for d in good["diagnostics"]))

    # 13. Degenerate polygon diagnostics
    def test_13_degenerate_polygon_diagnostics(self) -> None:
        degen_obj = (
            b"v 0 0 0\n"
            b"v 1 0 0\n"
            b"v 2 0 0\n"  # collinear with v:0, v:1
            b"v 0 1 0\n"
            b"f 1 2 3\n"  # degenerate triangle (f:0)
            b"f 1 2 4\n"  # valid triangle (f:1)
        )
        res = inspect_obj_topology(
            degen_obj,
            asset_id="asset_sha256_" + "6" * 24,
            content_sha256="6" * 64,
        ).to_response_json(include_triangles=True)
        self.assertEqual(res["metrics"]["degeneratePolygons"], 1)
        self.assertEqual(res["metrics"]["degenerateTriangles"], 1)
        self.assertTrue(res["elements"]["faces"][0]["degenerate"])
        self.assertFalse(res["elements"]["faces"][1]["degenerate"])
        self.assertTrue(res["triangulation"]["triangles"][0]["degenerate"])
        self.assertFalse(res["triangulation"]["triangles"][1]["degenerate"])
        d_diags = [d for d in res["diagnostics"] if d["code"] == "degenerate_polygons_detected"]
        self.assertEqual(len(d_diags), 1)
        self.assertEqual(d_diags[0]["severity"], "warning")
        self.assertEqual(d_diags[0]["elementIds"], ["f:0"])

    # 14. Negative OBJ index resolution
    def test_14_negative_obj_index_resolution(self) -> None:
        pos = inspect_obj_topology(
            QUAD_OBJ,
            asset_id="asset_sha256_" + "7" * 24,
            content_sha256="7" * 64,
        ).to_response_json(include_adjacency=True, include_triangles=True)
        neg = inspect_obj_topology(
            QUAD_NEGATIVE_OBJ,
            asset_id="asset_sha256_" + "8" * 24,
            content_sha256="8" * 64,
        ).to_response_json(include_adjacency=True, include_triangles=True)
        self.assertEqual(pos["elements"], neg["elements"])
        self.assertEqual(pos["triangulation"], neg["triangulation"])
        self.assertEqual(pos["counts"], neg["counts"])
        self.assertEqual(pos["metrics"], neg["metrics"])

    # 15, 16, 17, 18: Repeated determinism, cold restart stability, duplicate import, changed content
    def test_15_to_18_determinism_cold_restart_duplicate_and_changed_content(self) -> None:
        draft = self._create_draft("Restart Identity Draft")
        mid = draft["modelId"]
        imp1 = self._import_obj(mid, draft["modelRevision"], CLOSED_CUBE_QUADS_OBJ, "cube.obj")
        aid1 = imp1["asset"]["assetId"]
        rev1 = imp1["modelRevision"]

        # 15. Repeated inspection produces byte-identical JSON
        s1, t1 = self._inspect(mid, aid1, {"includeAdjacency": ["true"], "includeTriangles": ["true"]})
        s2, t2 = self._inspect(mid, aid1, {"includeAdjacency": ["true"], "includeTriangles": ["true"]})
        self.assertEqual(s1, 200)
        self.assertEqual(s2, 200)
        self.assertEqual(json.dumps(t1, sort_keys=True), json.dumps(t2, sort_keys=True))

        # 17. Duplicate re-import preserves identity with noOp=True and zero revision change
        imp_dup = self._import_obj(mid, rev1, CLOSED_CUBE_QUADS_OBJ, "cube_copy.obj")
        self.assertTrue(imp_dup["noOp"])
        self.assertEqual(imp_dup["asset"]["assetId"], aid1)
        self.assertEqual(imp_dup["modelRevision"], rev1)

        # 18. Changed content produces a different assetId and contentSha256
        modified_cube = CLOSED_CUBE_QUADS_OBJ + b"# minor comment change\n"
        imp2 = self._import_obj(mid, rev1, modified_cube, "cube_v2.obj")
        aid2 = imp2["asset"]["assetId"]
        self.assertNotEqual(aid1, aid2)
        s_new, t_new = self._inspect(mid, aid2, {"summaryOnly": ["true"]})
        self.assertEqual(s_new, 200)
        self.assertEqual(t_new["assetId"], aid2)
        self.assertNotEqual(t_new["contentSha256"], t1["contentSha256"])

        # 16. Cold restart (fresh router built from disk) preserves exact element IDs & topology
        restarted_router = build_default_router(self.data_dir, MODELS_DIR)
        s_re, t_re = restarted_router.handle_get(
            f"/api/models/{mid}/assets/{aid1}/topology",
            query={"includeAdjacency": ["true"], "includeTriangles": ["true"]},
        )
        self.assertEqual(s_re, 200)
        self.assertEqual(t_re["assetId"], aid1)
        self.assertEqual(t_re["contentSha256"], t1["contentSha256"])
        self.assertEqual(t_re["elements"], t1["elements"])
        self.assertEqual(t_re["triangulation"], t1["triangulation"])

    # 19. Asset tamper detection & symlink rejection
    def test_19_asset_tamper_detection_and_symlink_rejection(self) -> None:
        draft = self._create_draft("Tamper Check Draft")
        mid = draft["modelId"]
        draft_id = draft["draftId"]
        imp = self._import_obj(mid, draft["modelRevision"], QUAD_OBJ, "quad.obj")
        aid = imp["asset"]["assetId"]
        sha = imp["asset"]["contentSha256"]

        # Symlink check via mocked os.path.islink targeting the blob file specifically
        with mock.patch("os.path.islink", side_effect=lambda p: str(p).endswith(".blob")):
            s_link, b_link = self._inspect(mid, aid)
        self.assertEqual(s_link, 422, b_link)
        self.assertIn("symlink", b_link.get("error", "").lower())
        self.assertNotIn(str(self.data_dir), json.dumps(b_link))

        # Tamper blob bytes on disk -> fail closed with 500 asset_integrity_error
        blob_path = self.data_dir / "models" / "drafts" / draft_id / imp["asset"]["storagePath"]
        blob_path.write_bytes(QUAD_OBJ + b"TAMPERED")
        s_tamper, b_tamper = self._inspect(mid, aid)
        self.assertEqual(s_tamper, 500, b_tamper)
        self.assertEqual(b_tamper.get("code"), "asset_integrity_error")
        self.assertNotIn(str(self.data_dir), json.dumps(b_tamper))
        self.assertNotIn(sha[:8] + ".blob", b_tamper.get("error", "") if "\\" in b_tamper.get("error", "") else "")

        # Delete blob on disk -> fail closed with 500 asset_integrity_error
        blob_path.unlink()
        s_del, b_del = self._inspect(mid, aid)
        self.assertEqual(s_del, 500, b_del)
        self.assertEqual(b_del.get("code"), "asset_integrity_error")

    # 20. Cross-draft isolation
    def test_20_cross_draft_isolation(self) -> None:
        draft_a = self._create_draft("Draft Alpha")
        draft_b = self._create_draft("Draft Beta")
        imp_a = self._import_obj(
            draft_a["modelId"], draft_a["modelRevision"], QUAD_OBJ, "alpha.obj"
        )
        aid_a = imp_a["asset"]["assetId"]

        # Draft B cannot inspect Draft A's asset
        s_cross, b_cross = self._inspect(draft_b["modelId"], aid_a)
        self.assertEqual(s_cross, 404, b_cross)
        self.assertEqual(b_cross.get("code"), "asset_not_found")

        # Packaged human model cannot inspect Draft A's asset
        s_pkg, b_pkg = self._inspect("human", aid_a)
        self.assertEqual(s_pkg, 404, b_pkg)
        self.assertEqual(b_pkg.get("code"), "asset_not_found")

    # 21. Large mesh response bounding, pagination, summaryOnly, and query validation
    def test_21_large_mesh_bounding_pagination_and_edge_budget(self) -> None:
        # Build a 50x50 quad grid => 2,601 vertices, 2,500 quad faces, 5,100 edges, 5,000 derived triangles
        rows, cols = 50, 50
        lines = []
        for r in range(rows + 1):
            for c in range(cols + 1):
                lines.append(f"v {float(c)} {float(r)} 0.0")
        for r in range(rows):
            for c in range(cols):
                v0 = r * (cols + 1) + c + 1
                v1 = v0 + 1
                v2 = v1 + (cols + 1)
                v3 = v0 + (cols + 1)
                lines.append(f"f {v0} {v1} {v2} {v3}")
        grid_bytes = ("\n".join(lines) + "\n").encode("utf-8")

        draft = self._create_draft("Large Grid Draft")
        mid = draft["modelId"]
        imp = self._import_obj(mid, draft["modelRevision"], grid_bytes, "grid_50x50.obj")
        aid = imp["asset"]["assetId"]

        # Default request bounds response to DEFAULT_TOPOLOGY_PAGE_LIMIT (1000) without adjacency/triangles
        s_def, t_def = self._inspect(mid, aid)
        self.assertEqual(s_def, 200, t_def)
        self.assertEqual(t_def["counts"]["vertices"], 2601)
        self.assertEqual(t_def["counts"]["faces"], 2500)
        self.assertEqual(t_def["counts"]["edges"], 5100)
        self.assertEqual(t_def["counts"]["triangles"], 5000)
        self.assertEqual(len(t_def["elements"]["vertices"]), DEFAULT_TOPOLOGY_PAGE_LIMIT)
        self.assertEqual(len(t_def["elements"]["edges"]), DEFAULT_TOPOLOGY_PAGE_LIMIT)
        self.assertEqual(len(t_def["elements"]["faces"]), DEFAULT_TOPOLOGY_PAGE_LIMIT)
        self.assertEqual(t_def["triangulation"]["triangles"], [])
        self.assertTrue(t_def["pagination"]["truncated"])
        self.assertEqual(t_def["pagination"]["vertices"]["nextOffset"], DEFAULT_TOPOLOGY_PAGE_LIMIT)
        self.assertNotIn("edgeIndices", t_def["elements"]["vertices"][0])

        # Paginate last slice of vertices using elementKind=vertices
        s_last, t_last = self._inspect(
            mid,
            aid,
            query={"elementKind": ["vertices"], "offset": ["2500"], "limit": ["500"]},
        )
        self.assertEqual(s_last, 200, t_last)
        self.assertEqual(len(t_last["elements"]["vertices"]), 101)
        self.assertEqual(t_last["elements"]["vertices"][0]["id"], "v:2500")
        self.assertEqual(t_last["elements"]["vertices"][-1]["id"], "v:2600")
        self.assertEqual(t_last["elements"]["edges"], [])
        self.assertEqual(t_last["elements"]["faces"], [])
        self.assertFalse(t_last["pagination"]["vertices"]["hasMore"])

        # Paginate derived triangles mid-stream (offset=4995, limit=10)
        s_tri, t_tri = self._inspect(
            mid,
            aid,
            query={"elementKind": ["triangles"], "includeTriangles": ["true"], "offset": ["4995"], "limit": ["10"]},
        )
        self.assertEqual(s_tri, 200, t_tri)
        tris = t_tri["triangulation"]["triangles"]
        self.assertEqual(len(tris), 5)
        self.assertEqual([tr["triangleIndex"] for tr in tris], [4995, 4996, 4997, 4998, 4999])
        self.assertEqual(tris[-1]["sourceFaceId"], "f:2499")
        self.assertEqual(tris[-1]["faceTriangleIndex"], 1)

        # summaryOnly=true returns counts & metrics with no element arrays
        s_sum, t_sum = self._inspect(mid, aid, query={"summaryOnly": ["true"]})
        self.assertEqual(s_sum, 200, t_sum)
        self.assertTrue(t_sum["summaryOnly"])
        self.assertNotIn("elements", t_sum)
        self.assertEqual(t_sum["triangulation"]["triangles"], [])
        self.assertEqual(t_sum["metrics"]["boundaryEdges"], 200)
        self.assertEqual(t_sum["metrics"]["eulerCharacteristic"], 1)

        # Invalid query options rejected with 400
        for bad_q in (
            {"limit": [str(MAX_TOPOLOGY_PAGE_LIMIT + 1)]},
            {"limit": ["0"]},
            {"offset": ["-1"]},
            {"summaryOnly": ["maybe"]},
            {"elementKind": ["polygons"]},
        ):
            st_bad, body_bad = self._inspect(mid, aid, query=bad_q)
            self.assertEqual(st_bad, 400, (bad_q, body_bad))
            self.assertEqual(body_bad.get("code"), "invalid_request")

        # Strict edge budget enforcement
        with self.assertRaises(TopologyInspectionError) as ctx:
            inspect_obj_topology(
                grid_bytes,
                asset_id=aid,
                content_sha256=imp["asset"]["contentSha256"],
                limits=MeshTopologyLimits(max_edges=100),
            )
        self.assertEqual(ctx.exception.code, "edge_budget_exceeded")

    # 22. Strictly read-only: no disk, revision, or procedural cache mutation
    def test_22_strictly_read_only_no_disk_revision_or_cache_mutation(self) -> None:
        draft = self._create_draft("ReadOnly Invariance Draft")
        mid = draft["modelId"]
        imp = self._import_obj(mid, draft["modelRevision"], CLOSED_CUBE_QUADS_OBJ, "cube.obj")
        aid = imp["asset"]["assetId"]
        rev_before = imp["modelRevision"]
        geom_rev_before = imp["geometryConfigRevision"]

        # Warm the procedural geometry cache first
        s_gen1, gen1 = self.router.handle_post(
            f"/api/models/{mid}/generate", {"resolution": "low", "values": {}}
        )
        self.assertEqual(s_gen1, 200)
        disk_before = _snapshot_tree(self.data_dir)

        # Run multiple topology inspections
        for q in (
            None,
            {"summaryOnly": ["true"]},
            {"includeAdjacency": ["true"], "includeTriangles": ["true"]},
        ):
            st, body = self._inspect(mid, aid, query=q)
            self.assertEqual(st, 200, body)

        # Disk tree is byte-for-byte identical
        disk_after = _snapshot_tree(self.data_dir)
        self.assertEqual(disk_before, disk_after)

        # Revisions unchanged
        s_det, detail = self.router.handle_get(f"/api/models/{mid}")
        self.assertEqual(s_det, 200)
        self.assertEqual(detail["modelRevision"], rev_before)
        self.assertEqual(detail["geometryConfigRevision"], geom_rev_before)

        # Procedural cache still 100% warm (zero cache misses!)
        s_gen2, gen2 = self.router.handle_post(
            f"/api/models/{mid}/generate", {"resolution": "low", "values": {}}
        )
        self.assertEqual(s_gen2, 200)
        self.assertEqual(gen2["cacheMisses"], [])
        self.assertTrue(len(gen2["cacheHits"]) > 0)

    # 23. Non-human plugin compatibility
    def test_23_non_human_plugin_compatibility(self) -> None:
        storage = DraftStorage(self.data_dir, packaged_models_dir=MODELS_DIR)
        storage.ensure_initialized()
        registry = PluginRegistry()
        registry.register_family(HumanFamilyPlugin())
        registry.register_family(_SyntheticFamilyPlugin())
        loader = ModelLoader(MODELS_DIR, draft_storage=storage, registry=registry)
        engine = CompositionEngine(registry)
        model_svc = ModelService(loader, registry)
        preset_svc = PresetService(self.data_dir)
        draft_svc = DraftService(loader, registry, storage, composition_engine=engine, preset_service=preset_svc)
        asset_svc = MeshAssetService(model_svc, draft_svc, storage)
        gen_svc = GenerationService(registry, engine)
        custom_router = APIRouter(
            model_svc, preset_svc, gen_svc, draft_service=draft_svc, mesh_asset_service=asset_svc
        )

        orb_id = "orb302_draft"
        orb_dir = storage.drafts_dir / orb_id
        (orb_dir / "components").mkdir(parents=True, exist_ok=True)
        (orb_dir / "manifest.yaml").write_text(
            dump_yaml(
                {
                    "schema_version": "1.0",
                    "draft_id": orb_id,
                    "model_id": orb_id,
                    "model_version": "0.1.0",
                    "family": "orb302",
                    "label": "Orb 302 Draft",
                    "description": "Synthetic non-human draft for topology inspection",
                    "plugin": "orb302",
                    "status": "draft",
                    "origin": "user-defined",
                    "created_at": "2026-12-30T00:00:00Z",
                    "updated_at": "2026-12-30T00:00:00Z",
                    "resolutions": {"low": {"segs": 18}},
                    "modes": [],
                    "components": ["components/shell.yaml"],
                }
            ),
            encoding="utf-8",
        )
        (orb_dir / "parameters.yaml").write_text(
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
        (orb_dir / "anatomy.yaml").write_text(dump_yaml({"schema_version": "1.0"}), encoding="utf-8")
        (orb_dir / "profiles.yaml").write_text(dump_yaml({"schema_version": "1.0"}), encoding="utf-8")
        (orb_dir / "materials.yaml").write_text(dump_yaml({"schema_version": "1.0", "materials": {}}), encoding="utf-8")
        (orb_dir / "components" / "shell.yaml").write_text(
            dump_yaml(
                {
                    "id": "shell",
                    "label": "Shell",
                    "plugin": "orb302.shell",
                    "optional": False,
                    "defaultEnabled": True,
                    "dependencies": [],
                    "parameterGroups": ["face"],
                    "meshes": ["shell"],
                }
            ),
            encoding="utf-8",
        )

        st_det, det = custom_router.handle_get(f"/api/models/{orb_id}")
        self.assertEqual(st_det, 200, det)
        st_i, imp = custom_router.handle_post(
            f"/api/models/{orb_id}/assets/import",
            {
                "expectedModelRevision": det["modelRevision"],
                "format": "obj",
                "filename": "custom_quad.obj",
                "contentBase64": base64.b64encode(QUAD_OBJ).decode("ascii"),
            },
        )
        self.assertEqual(st_i, 201, imp)
        st_t, topo = custom_router.handle_get(
            f"/api/models/{orb_id}/assets/{imp['asset']['assetId']}/topology",
            query={"includeTriangles": ["true"]},
        )
        self.assertEqual(st_t, 200, topo)
        self.assertEqual(topo["counts"]["faces"], 1)
        self.assertEqual(topo["counts"]["triangles"], 2)
        self.assertEqual(topo["elements"]["faces"][0]["id"], "f:0")

    # 24. Existing asset API compatibility & malformed assetId rejection
    def test_24_existing_asset_api_compatibility_and_validation(self) -> None:
        draft = self._create_draft("Compat Draft")
        mid = draft["modelId"]
        imp = self._import_obj(mid, draft["modelRevision"], QUAD_OBJ, "compat.obj")
        aid = imp["asset"]["assetId"]

        # Existing ANAT-301 endpoints remain intact
        st_list, listed = self.router.handle_get(f"/api/models/{mid}/assets")
        self.assertEqual(st_list, 200)
        self.assertEqual(len(listed["assets"]), 1)

        st_get, got = self.router.handle_get(
            f"/api/models/{mid}/assets/{aid}", query={"includeContent": ["true"]}
        )
        self.assertEqual(st_get, 200)
        self.assertEqual(base64.b64decode(got["contentBase64"]), QUAD_OBJ)

        st_val, val = self.router.handle_get(
            f"/api/models/{mid}/validate", query={"includeGeometry": ["false"]}
        )
        self.assertEqual(st_val, 200)
        self.assertIn(val["status"], ("valid", "valid_with_warnings"))

        # Malformed asset ID rejected with 400 invalid_asset_id
        st_bad_id, body_bad_id = self._inspect(mid, "not_a_valid_asset_id")
        self.assertEqual(st_bad_id, 400)
        self.assertEqual(body_bad_id.get("code"), "invalid_asset_id")


if __name__ == "__main__":
    unittest.main()
