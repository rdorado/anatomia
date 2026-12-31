"""Tier C post-generation geometry validation service (ANAT-224E.2A).

Model-independent validation of every generated component mesh, attribute buffer,
bounding box, vertex/triangle budget, degenerate triangle rate, and attachment
contract, layered with optional family-plugin assembly validation hooks.

Explicitly scans every vertex coordinate, normal, UV, and color value so NaN/Inf
defects are detected even when cached `bbox_min`/`bbox_max` appear finite.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

from ..core.mesh import MeshData
from ..models.attachments import AttachmentPoint
from ..models.composition import AssemblyResult
from ..models.registry import PluginNotFoundError, PluginRegistry
from ..schemas.model_schema import ModelDefinition

# Conservative resolution-aware geometry budgets (vertices, triangles)
_DEFAULT_BUDGETS: Dict[str, Tuple[int, int]] = {
    "low": (75_000, 150_000),
    "medium": (150_000, 300_000),
    "high": (300_000, 600_000),
}
_FALLBACK_BUDGET: Tuple[int, int] = (200_000, 400_000)

# Scale thresholds in model studio units
_COLLAPSED_EXTENT_THRESHOLD = 1e-4
_WARNING_EXTENT_THRESHOLD = 40.0
_EXPLODED_EXTENT_THRESHOLD = 100.0

# Baseline-aware polar-cap degeneracy thresholds (fraction of triangles).
# Note: pinched UV-grid shells (e.g., low-res ear shells at 1/16 = 6.25%)
# naturally contain polar-cap triangles; treat <= 7% as informational.
_DEGENERATE_AREA_EPS = 1e-10
_DEGENERATE_INFO_MAX_RATIO = 0.07
_DEGENERATE_WARN_MAX_RATIO = 0.25

# Zero-length normal tolerance (fraction of vertices, allowing pole caps)
_ZERO_NORMAL_LEN_SQ_EPS = 1e-12
_ZERO_NORMAL_INFO_MAX_RATIO = 0.02

# Attachment dimension keys that must be strictly positive when present
_POSITIVE_ATTACHMENT_DIM_KEYS = frozenset({"rx", "ry", "rz", "rzFront", "rzBack", "radius"})


@dataclass
class GeometryValidationReport:
    errors: List[Dict[str, Any]] = field(default_factory=list)
    warnings: List[Dict[str, Any]] = field(default_factory=list)
    info: List[Dict[str, Any]] = field(default_factory=list)
    summary: Dict[str, Any] = field(default_factory=dict)

    @property
    def valid(self) -> bool:
        return len(self.errors) == 0

    def add_issue(self, issue: Dict[str, Any]) -> None:
        severity = str(issue.get("severity", "error")).lower()
        normalized = dict(issue)
        if severity == "error":
            normalized["severity"] = "error"
            self.errors.append(normalized)
        elif severity == "warning":
            normalized["severity"] = "warning"
            self.warnings.append(normalized)
        else:
            normalized["severity"] = "info"
            self.info.append(normalized)

    def to_json(self) -> Dict[str, Any]:
        summary = dict(self.summary)
        summary["errorCount"] = len(self.errors)
        summary["warningCount"] = len(self.warnings)
        summary["infoCount"] = len(self.info)
        return {
            "valid": self.valid,
            "errors": list(self.errors),
            "warnings": list(self.warnings),
            "info": list(self.info),
            "summary": summary,
        }


def _make_issue(
    severity: str,
    code: str,
    message: str,
    *,
    component_id: Optional[str] = None,
    mesh_name: Optional[str] = None,
    details: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "severity": severity,
        "code": code,
        "message": message,
    }
    if component_id is not None:
        out["componentId"] = component_id
    if mesh_name is not None:
        out["meshName"] = mesh_name
    if details:
        out["details"] = details
    return out


def validate_mesh(
    mesh: MeshData,
    *,
    component_id: str,
    mesh_name: str,
    report: GeometryValidationReport,
    baseline_counts: Optional[Tuple[int, int]] = None,
) -> None:
    """Validate every coordinate, index, normal, UV, color, bbox, and triangle of `mesh`."""
    pos = mesh.positions
    idx = mesh.indices
    uvs = mesh.uvs
    norms = mesh.normals
    colors = mesh.colors

    if len(pos) % 3 != 0:
        report.add_issue(
            _make_issue(
                "error",
                "invalid_positions_length",
                f"Mesh '{component_id}.{mesh_name}' positions length ({len(pos)}) is not divisible by 3.",
                component_id=component_id,
                mesh_name=mesh_name,
            )
        )
        return

    v_count = len(pos) // 3
    if v_count <= 0:
        report.add_issue(
            _make_issue(
                "error",
                "empty_mesh",
                f"Mesh '{component_id}.{mesh_name}' has zero vertices.",
                component_id=component_id,
                mesh_name=mesh_name,
            )
        )
        return

    # Full per-vertex coordinate finite scan + true bounding box recomputation
    non_finite_pos = 0
    min_x = math.inf
    min_y = math.inf
    min_z = math.inf
    max_x = -math.inf
    max_y = -math.inf
    max_z = -math.inf
    isfinite = math.isfinite

    for i in range(0, len(pos), 3):
        x = pos[i]
        y = pos[i + 1]
        z = pos[i + 2]
        if not (isfinite(x) and isfinite(y) and isfinite(z)):
            non_finite_pos += 1
            continue
        if x < min_x:
            min_x = x
        if x > max_x:
            max_x = x
        if y < min_y:
            min_y = y
        if y > max_y:
            max_y = y
        if z < min_z:
            min_z = z
        if z > max_z:
            max_z = z

    if non_finite_pos > 0:
        report.add_issue(
            _make_issue(
                "error",
                "non_finite_position",
                f"Mesh '{component_id}.{mesh_name}' contains {non_finite_pos} vertex/vertices with NaN or Inf coordinates.",
                component_id=component_id,
                mesh_name=mesh_name,
                details={"nonFiniteVertexCount": non_finite_pos},
            )
        )

    # Check stored bbox_min/bbox_max as well as true recomputed extent
    if any(not isfinite(c) for c in (*mesh.bbox_min, *mesh.bbox_max)):
        report.add_issue(
            _make_issue(
                "error",
                "non_finite_bbox",
                f"Mesh '{component_id}.{mesh_name}' has non-finite bounding box metadata.",
                component_id=component_id,
                mesh_name=mesh_name,
            )
        )

    if non_finite_pos == 0:
        ext_x = max_x - min_x
        ext_y = max_y - min_y
        ext_z = max_z - min_z
        max_extent = max(ext_x, ext_y, ext_z)
        if max_extent < _COLLAPSED_EXTENT_THRESHOLD:
            report.add_issue(
                _make_issue(
                    "error",
                    "collapsed_geometry",
                    f"Mesh '{component_id}.{mesh_name}' collapsed to near-zero extent ({max_extent:.6g}).",
                    component_id=component_id,
                    mesh_name=mesh_name,
                    details={"maxExtent": max_extent},
                )
            )
        elif max_extent > _EXPLODED_EXTENT_THRESHOLD:
            report.add_issue(
                _make_issue(
                    "error",
                    "exploded_geometry",
                    f"Mesh '{component_id}.{mesh_name}' bounding box extent ({max_extent:.2f}) exceeds safety limit ({_EXPLODED_EXTENT_THRESHOLD}).",
                    component_id=component_id,
                    mesh_name=mesh_name,
                    details={"maxExtent": max_extent},
                )
            )
        elif max_extent > _WARNING_EXTENT_THRESHOLD:
            report.add_issue(
                _make_issue(
                    "warning",
                    "unusual_scale",
                    f"Mesh '{component_id}.{mesh_name}' has unusually large bounding box extent ({max_extent:.2f}).",
                    component_id=component_id,
                    mesh_name=mesh_name,
                    details={"maxExtent": max_extent},
                )
            )

    # UV buffer checks
    if len(uvs) != v_count * 2:
        report.add_issue(
            _make_issue(
                "error",
                "invalid_uv_length",
                f"Mesh '{component_id}.{mesh_name}' UV buffer length ({len(uvs)}) does not match {v_count * 2}.",
                component_id=component_id,
                mesh_name=mesh_name,
            )
        )
    else:
        non_finite_uvs = sum(1 for v in uvs if not isfinite(v))
        if non_finite_uvs > 0:
            report.add_issue(
                _make_issue(
                    "error",
                    "non_finite_uv",
                    f"Mesh '{component_id}.{mesh_name}' contains {non_finite_uvs} non-finite UV value(s).",
                    component_id=component_id,
                    mesh_name=mesh_name,
                    details={"nonFiniteUvCount": non_finite_uvs},
                )
            )

    # Normal buffer checks
    if norms is not None:
        if len(norms) != v_count * 3:
            report.add_issue(
                _make_issue(
                    "error",
                    "invalid_normal_length",
                    f"Mesh '{component_id}.{mesh_name}' normals buffer length ({len(norms)}) does not match {v_count * 3}.",
                    component_id=component_id,
                    mesh_name=mesh_name,
                )
            )
        else:
            non_finite_norms = 0
            zero_norms = 0
            for i in range(0, len(norms), 3):
                nx = norms[i]
                ny = norms[i + 1]
                nz = norms[i + 2]
                if not (isfinite(nx) and isfinite(ny) and isfinite(nz)):
                    non_finite_norms += 1
                elif nx * nx + ny * ny + nz * nz < _ZERO_NORMAL_LEN_SQ_EPS:
                    zero_norms += 1
            if non_finite_norms > 0:
                report.add_issue(
                    _make_issue(
                        "error",
                        "non_finite_normal",
                        f"Mesh '{component_id}.{mesh_name}' contains {non_finite_norms} non-finite normal(s).",
                        component_id=component_id,
                        mesh_name=mesh_name,
                        details={"nonFiniteNormalCount": non_finite_norms},
                    )
                )
            if zero_norms > 0:
                zero_ratio = zero_norms / v_count
                sev = "warning" if zero_ratio > _ZERO_NORMAL_INFO_MAX_RATIO else "info"
                report.add_issue(
                    _make_issue(
                        sev,
                        "zero_length_normals",
                        f"Mesh '{component_id}.{mesh_name}' has {zero_norms} zero-length normal(s) ({zero_ratio * 100:.2f}%).",
                        component_id=component_id,
                        mesh_name=mesh_name,
                        details={"zeroNormalCount": zero_norms, "ratio": round(zero_ratio, 6)},
                    )
                )

    # Color buffer checks
    if colors is not None:
        if len(colors) != v_count * 3:
            report.add_issue(
                _make_issue(
                    "error",
                    "invalid_color_length",
                    f"Mesh '{component_id}.{mesh_name}' colors buffer length ({len(colors)}) does not match {v_count * 3}.",
                    component_id=component_id,
                    mesh_name=mesh_name,
                )
            )
        else:
            non_finite_colors = sum(1 for c in colors if not isfinite(c))
            if non_finite_colors > 0:
                report.add_issue(
                    _make_issue(
                        "error",
                        "non_finite_color",
                        f"Mesh '{component_id}.{mesh_name}' contains {non_finite_colors} non-finite vertex color value(s).",
                        component_id=component_id,
                        mesh_name=mesh_name,
                        details={"nonFiniteColorCount": non_finite_colors},
                    )
                )

    # Index & triangle checks
    if len(idx) % 3 != 0:
        report.add_issue(
            _make_issue(
                "error",
                "invalid_indices_length",
                f"Mesh '{component_id}.{mesh_name}' indices length ({len(idx)}) is not divisible by 3.",
                component_id=component_id,
                mesh_name=mesh_name,
            )
        )
        return

    tri_count = len(idx) // 3
    if tri_count <= 0:
        report.add_issue(
            _make_issue(
                "error",
                "empty_indices",
                f"Mesh '{component_id}.{mesh_name}' has zero triangles.",
                component_id=component_id,
                mesh_name=mesh_name,
            )
        )
        return

    oob_count = 0
    degenerate_count = 0
    can_measure_area = non_finite_pos == 0

    for i in range(0, len(idx), 3):
        a = idx[i]
        b = idx[i + 1]
        c = idx[i + 2]
        if a < 0 or b < 0 or c < 0 or a >= v_count or b >= v_count or c >= v_count:
            oob_count += 1
            continue
        if a == b or b == c or c == a:
            degenerate_count += 1
            continue
        if can_measure_area:
            ia = a * 3
            ib = b * 3
            ic = c * 3
            abx = pos[ib] - pos[ia]
            aby = pos[ib + 1] - pos[ia + 1]
            abz = pos[ib + 2] - pos[ia + 2]
            acx = pos[ic] - pos[ia]
            acy = pos[ic + 1] - pos[ia + 1]
            acz = pos[ic + 2] - pos[ia + 2]
            cx = aby * acz - abz * acy
            cy = abz * acx - abx * acz
            cz = abx * acy - aby * acx
            area_sq = 0.25 * (cx * cx + cy * cy + cz * cz)
            if area_sq < _DEGENERATE_AREA_EPS * _DEGENERATE_AREA_EPS:
                degenerate_count += 1

    if oob_count > 0:
        report.add_issue(
            _make_issue(
                "error",
                "index_out_of_bounds",
                f"Mesh '{component_id}.{mesh_name}' contains {oob_count} triangle(s) with out-of-bounds vertex indices.",
                component_id=component_id,
                mesh_name=mesh_name,
                details={"outOfBoundsTriangleCount": oob_count},
            )
        )

    if degenerate_count > 0:
        deg_ratio = degenerate_count / tri_count
        if deg_ratio > _DEGENERATE_WARN_MAX_RATIO:
            report.add_issue(
                _make_issue(
                    "error",
                    "excessive_degenerate_triangles",
                    f"Mesh '{component_id}.{mesh_name}' has excessive degenerate triangles ({degenerate_count}/{tri_count}, {deg_ratio * 100:.1f}%).",
                    component_id=component_id,
                    mesh_name=mesh_name,
                    details={"degenerateCount": degenerate_count, "ratio": round(deg_ratio, 6)},
                )
            )
        elif deg_ratio > _DEGENERATE_INFO_MAX_RATIO:
            report.add_issue(
                _make_issue(
                    "warning",
                    "elevated_degenerate_triangles",
                    f"Mesh '{component_id}.{mesh_name}' has elevated degenerate triangles ({degenerate_count}/{tri_count}, {deg_ratio * 100:.2f}%).",
                    component_id=component_id,
                    mesh_name=mesh_name,
                    details={"degenerateCount": degenerate_count, "ratio": round(deg_ratio, 6)},
                )
            )
        else:
            report.add_issue(
                _make_issue(
                    "info",
                    "polar_cap_degeneracies",
                    f"Mesh '{component_id}.{mesh_name}' contains {degenerate_count} minor polar-cap degenerate triangle(s) ({deg_ratio * 100:.2f}%).",
                    component_id=component_id,
                    mesh_name=mesh_name,
                    details={"degenerateCount": degenerate_count, "ratio": round(deg_ratio, 6)},
                )
            )

    # Optional topology stability check against baseline counts
    if baseline_counts is not None:
        base_v, base_t = baseline_counts
        if v_count != base_v or tri_count != base_t:
            report.add_issue(
                _make_issue(
                    "warning",
                    "unexpected_topology_change",
                    f"Mesh '{component_id}.{mesh_name}' topology changed from ({base_v} verts, {base_t} tris) to ({v_count} verts, {tri_count} tris).",
                    component_id=component_id,
                    mesh_name=mesh_name,
                    details={
                        "baselineVertices": base_v,
                        "baselineTriangles": base_t,
                        "vertices": v_count,
                        "triangles": tri_count,
                    },
                )
            )


def _validate_attachment(
    att: AttachmentPoint,
    *,
    model: Optional[ModelDefinition] = None,
    component_id: Optional[str],
    report: GeometryValidationReport,
) -> None:
    isfinite = math.isfinite
    for vec_name, vec in (("position", att.position), ("rotation", att.rotation), ("scale", att.scale)):
        if (
            not isinstance(vec, (list, tuple))
            or len(vec) != 3
            or any(not isinstance(v, (int, float)) or isinstance(v, bool) or not isfinite(float(v)) for v in vec)
        ):
            report.add_issue(
                _make_issue(
                    "error",
                    "non_finite_attachment",
                    f"Attachment '{att.name}' has invalid or non-finite {vec_name}.",
                    component_id=component_id,
                    details={"attachment": att.name, "field": vec_name},
                )
            )
            continue

        if vec_name == "scale" and any(float(v) <= 0.0 for v in vec):
            report.add_issue(
                _make_issue(
                    "error",
                    "invalid_attachment_scale",
                    f"Attachment '{att.name}' scale components must be strictly positive (got {list(vec)}).",
                    component_id=component_id,
                    details={"attachment": att.name, "scale": [float(v) for v in vec]},
                )
            )
        elif vec_name == "position" and any(abs(float(v)) > _EXPLODED_EXTENT_THRESHOLD for v in vec):
            report.add_issue(
                _make_issue(
                    "error",
                    "extreme_attachment_offset",
                    f"Attachment '{att.name}' position {list(vec)} exceeds extreme offset safety limit ({_EXPLODED_EXTENT_THRESHOLD}).",
                    component_id=component_id,
                    details={"attachment": att.name, "position": [float(v) for v in vec]},
                )
            )

    if model is not None:
        cs = model.coordinate_system
        mismatches: Dict[str, Dict[str, str]] = {}
        if att.units != cs.units:
            mismatches["units"] = {"expected": cs.units, "actual": att.units}
        if att.up_axis != cs.up_axis:
            mismatches["upAxis"] = {"expected": cs.up_axis, "actual": att.up_axis}
        if att.forward_axis != cs.forward_axis:
            mismatches["forwardAxis"] = {"expected": cs.forward_axis, "actual": att.forward_axis}
        if att.handedness != cs.handedness:
            mismatches["handedness"] = {"expected": cs.handedness, "actual": att.handedness}
        if mismatches:
            report.add_issue(
                _make_issue(
                    "error",
                    "attachment_coordinate_mismatch",
                    f"Attachment '{att.name}' coordinate convention does not match model coordinateSystem ({', '.join(sorted(mismatches.keys()))}).",
                    component_id=component_id,
                    details={"attachment": att.name, "mismatches": mismatches},
                )
            )

    for dim_key, dim_val in att.dimensions.items():
        if not isinstance(dim_val, (int, float)) or isinstance(dim_val, bool) or not isfinite(float(dim_val)):
            report.add_issue(
                _make_issue(
                    "error",
                    "non_finite_attachment_dimension",
                    f"Attachment '{att.name}' dimension '{dim_key}' is non-finite.",
                    component_id=component_id,
                    details={"attachment": att.name, "dimension": dim_key},
                )
            )
        elif dim_key in _POSITIVE_ATTACHMENT_DIM_KEYS and float(dim_val) <= 0.0:
            report.add_issue(
                _make_issue(
                    "error",
                    "non_positive_attachment_dimension",
                    f"Attachment '{att.name}' dimension '{dim_key}' must be strictly positive (got {dim_val}).",
                    component_id=component_id,
                    details={"attachment": att.name, "dimension": dim_key, "value": float(dim_val)},
                )
            )


def validate_assembly_geometry(
    model: ModelDefinition,
    assembly: AssemblyResult,
    *,
    registry: Optional[PluginRegistry] = None,
    baseline_topology: Optional[Dict[str, Tuple[int, int]]] = None,
    max_vertices: Optional[int] = None,
    max_triangles: Optional[int] = None,
) -> GeometryValidationReport:
    """Run Tier C generic + family-specific validation on a generated `AssemblyResult`."""
    report = GeometryValidationReport()

    if not assembly.components:
        report.add_issue(
            _make_issue(
                "error",
                "empty_assembly",
                f"Model '{model.model_id}' generated zero components.",
            )
        )

    total_verts = 0
    total_tris = 0
    mesh_count = 0

    for cid, comp_out in sorted(assembly.components.items()):
        comp_spec = model.components.get(cid)
        if not comp_out.meshes:
            report.add_issue(
                _make_issue(
                    "error",
                    "empty_component_meshes",
                    f"Component '{cid}' generated zero meshes.",
                    component_id=cid,
                )
            )
        for mname, mesh in sorted(comp_out.meshes.items()):
            mesh_count += 1
            total_verts += mesh.vertex_count
            total_tris += mesh.triangle_count
            base_counts = (
                baseline_topology.get(f"{cid}.{mname}")
                if baseline_topology is not None
                else None
            )
            validate_mesh(
                mesh,
                component_id=cid,
                mesh_name=mname,
                report=report,
                baseline_counts=base_counts,
            )

        # Verify declared provided/required attachments exist and match contracts
        if comp_spec is not None:
            for att_decl in comp_spec.attachments:
                if att_decl.direction == "provides":
                    provided_att = comp_out.attachments.get(att_decl.name)
                    if provided_att is None:
                        report.add_issue(
                            _make_issue(
                                "error",
                                "missing_provided_attachment",
                                f"Component '{cid}' did not emit declared attachment '{att_decl.name}'.",
                                component_id=cid,
                                details={"attachment": att_decl.name},
                            )
                        )
                    else:
                        if provided_att.kind != att_decl.kind or provided_att.space != att_decl.space:
                            report.add_issue(
                                _make_issue(
                                    "error",
                                    "incompatible_attachment",
                                    f"Component '{cid}' emitted attachment '{att_decl.name}' with mismatched kind/space.",
                                    component_id=cid,
                                    details={"attachment": att_decl.name},
                                )
                            )
                        _validate_attachment(provided_att, model=model, component_id=cid, report=report)
                elif att_decl.direction == "requires":
                    req_att = assembly.attachments.get(att_decl.name)
                    if req_att is None:
                        report.add_issue(
                            _make_issue(
                                "error",
                                "missing_required_attachment",
                                f"Component '{cid}' requires missing attachment '{att_decl.name}'.",
                                component_id=cid,
                                details={"attachment": att_decl.name},
                            )
                        )
                    elif req_att.kind != att_decl.kind or req_att.space != att_decl.space:
                        report.add_issue(
                            _make_issue(
                                "error",
                                "incompatible_attachment",
                                f"Component '{cid}' required attachment '{att_decl.name}' has mismatched kind/space.",
                                component_id=cid,
                                details={"attachment": att_decl.name},
                            )
                        )

    # Validate any additional emitted attachments not already checked via provides
    seen_att_names = {
        att_decl.name
        for cid in assembly.components
        if cid in model.components
        for att_decl in model.components[cid].attachments
        if att_decl.direction == "provides"
    }
    for aname, att in sorted(assembly.attachments.items()):
        if aname not in seen_att_names:
            _validate_attachment(att, model=model, component_id=None, report=report)

    # Resolution-aware geometry budget check
    budget_v, budget_t = _DEFAULT_BUDGETS.get(assembly.resolution, _FALLBACK_BUDGET)
    eff_max_v = max_vertices if max_vertices is not None else budget_v
    eff_max_t = max_triangles if max_triangles is not None else budget_t
    if total_verts > eff_max_v or total_tris > eff_max_t:
        report.add_issue(
            _make_issue(
                "error",
                "geometry_budget_exceeded",
                f"Generated geometry ({total_verts} verts, {total_tris} tris) exceeds '{assembly.resolution}' budget ({eff_max_v} verts, {eff_max_t} tris).",
                details={
                    "vertices": total_verts,
                    "triangles": total_tris,
                    "maxVertices": eff_max_v,
                    "maxTriangles": eff_max_t,
                },
            )
        )

    if not math.isfinite(assembly.ground_y):
        report.add_issue(
            _make_issue(
                "error",
                "non_finite_ground_y",
                "Generated assembly has non-finite groundY.",
            )
        )

    # Family-specific assembly validation hook
    if registry is not None:
        try:
            family_plugin = registry.get_family(model.plugin)
        except PluginNotFoundError:
            family_plugin = None
        if family_plugin is not None:
            for issue in family_plugin.validate_assembly_geometry(model, assembly):
                report.add_issue(issue)

    report.summary = {
        "resolution": assembly.resolution,
        "componentCount": len(assembly.components),
        "meshCount": mesh_count,
        "vertexCount": total_verts,
        "triangleCount": total_tris,
        "groundY": assembly.ground_y,
    }
    return report
