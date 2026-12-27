"""Wavefront OBJ and MTL exporter and geometry estimator (Python port)."""

from __future__ import annotations

import math
import re
from typing import Any, Dict, List, Optional, Tuple

from .body_generator import build_character_body
from .face_generator import build_head_bust
from .mesh_utils import MeshData, build_uv_sphere
from .params import get_gender_label, get_resolution_segments

_SAFE_NAME_RE = re.compile(r"[^a-zA-Z0-9_-]+")


def sanitize_filename(raw_name: str, default: str = "anatomia-character") -> str:
    base = re.sub(r"\.obj$", "", (raw_name or "").strip(), flags=re.IGNORECASE)
    cleaned = _SAFE_NAME_RE.sub("-", base).strip("-").lower()
    return f"{cleaned or default}.obj"


def _append_geometry_to_obj(
    lines: List[str],
    name: str,
    mesh: MeshData,
    vertex_offset: int,
    uv_offset: int,
    normal_offset: int,
    material_name: Optional[str] = None,
) -> Tuple[int, int, int, int]:
    lines.append(f"o {name}")
    lines.append(f"g {name}")
    if material_name:
        lines.append(f"usemtl {material_name}")

    pos = mesh.positions
    uv = mesh.uvs
    norm = mesh.normals
    idx = mesh.indices

    v_count = len(pos) // 3
    for i in range(0, len(pos), 3):
        lines.append(f"v {pos[i]:.5f} {pos[i + 1]:.5f} {pos[i + 2]:.5f}")

    uv_count = len(uv) // 2 if uv else 0
    if uv_count:
        for i in range(0, len(uv), 2):
            lines.append(f"vt {uv[i]:.5f} {uv[i + 1]:.5f}")

    n_count = len(norm) // 3 if norm else 0
    if n_count:
        for i in range(0, len(norm), 3):
            lines.append(f"vn {norm[i]:.5f} {norm[i + 1]:.5f} {norm[i + 2]:.5f}")

    has_uv = uv_count > 0
    has_n = n_count > 0

    tri_count = 0
    if has_uv and has_n:
        for i in range(0, len(idx), 3):
            a, b, c = idx[i], idx[i + 1], idx[i + 2]
            lines.append(
                f"f {a + vertex_offset}/{a + uv_offset}/{a + normal_offset} "
                f"{b + vertex_offset}/{b + uv_offset}/{b + normal_offset} "
                f"{c + vertex_offset}/{c + uv_offset}/{c + normal_offset}"
            )
            tri_count += 1
    elif has_uv:
        for i in range(0, len(idx), 3):
            a, b, c = idx[i], idx[i + 1], idx[i + 2]
            lines.append(
                f"f {a + vertex_offset}/{a + uv_offset} "
                f"{b + vertex_offset}/{b + uv_offset} "
                f"{c + vertex_offset}/{c + uv_offset}"
            )
            tri_count += 1
    elif has_n:
        for i in range(0, len(idx), 3):
            a, b, c = idx[i], idx[i + 1], idx[i + 2]
            lines.append(
                f"f {a + vertex_offset}//{a + normal_offset} "
                f"{b + vertex_offset}//{b + normal_offset} "
                f"{c + vertex_offset}//{c + normal_offset}"
            )
            tri_count += 1
    else:
        for i in range(0, len(idx), 3):
            a, b, c = idx[i], idx[i + 1], idx[i + 2]
            lines.append(f"f {a + vertex_offset} {b + vertex_offset} {c + vertex_offset}")
            tri_count += 1

    lines.append("")
    return v_count, uv_count, n_count, tri_count


def generate_obj(
    face: Dict[str, float],
    body: Dict[str, float],
    resolution: str,
    include_body: bool,
    include_ears: bool,
    include_eyes: bool,
    include_brows: bool,
    include_lashes: bool,
    include_mtl: bool,
    filename: str,
) -> Dict[str, Any]:
    obj_name = sanitize_filename(filename)
    base_name = obj_name[:-4]
    head_data = build_head_bust(face, resolution, include_body)
    segs = get_resolution_segments(resolution)

    lines: List[str] = [
        f"# Anatomia 3D {'Character' if include_body else 'Face'} Mesh Generator",
        f"# Gender profile: {get_gender_label(face['gender'])} ({face['gender']:.2f})",
        f"# Scope: {'full-character' if include_body else 'head-bust'}",
        f"# Resolution: {resolution}",
        "# Units: studio meters (Y-up, facing +Z)",
        "",
    ]

    if include_mtl:
        lines.append(f"mtllib {base_name}.mtl")
        lines.append("")

    v_off = 1
    uv_off = 1
    n_off = 1
    total_verts = 0
    total_tris = 0

    def append_part(name: str, mesh: MeshData, mat: Optional[str] = None) -> None:
        nonlocal v_off, uv_off, n_off, total_verts, total_tris
        vc, uvc, nc, tc = _append_geometry_to_obj(lines, name, mesh, v_off, uv_off, n_off, mat)
        v_off += vc
        uv_off += uvc
        n_off += nc
        total_verts += vc
        total_tris += tc

    append_part("Head_Neck" if include_body else "Head_Bust", head_data.bust, "Skin_Sculpt" if include_mtl else None)

    if include_ears:
        append_part("Ear_Left", head_data.left_ear, "Skin_Sculpt" if include_mtl else None)
        append_part("Ear_Right", head_data.right_ear, "Skin_Sculpt" if include_mtl else None)

    if include_eyes:
        eye_segs = segs["eyeSegs"]
        left_eye = build_uv_sphere(head_data.left_eye.radius, eye_segs, eye_segs, head_data.left_eye.position, -math.pi * 0.5)
        append_part("Eye_Left", left_eye, "Eye_Surface" if include_mtl else None)
        right_eye = build_uv_sphere(head_data.right_eye.radius, eye_segs, eye_segs, head_data.right_eye.position, -math.pi * 0.5)
        append_part("Eye_Right", right_eye, "Eye_Surface" if include_mtl else None)

    if include_brows:
        append_part("Eyebrow_Left", head_data.left_brow, "Hair_Sculpt" if include_mtl else None)
        append_part("Eyebrow_Right", head_data.right_brow, "Hair_Sculpt" if include_mtl else None)

    if include_lashes:
        append_part("Eyelash_Left", head_data.left_lash, "Hair_Sculpt" if include_mtl else None)
        append_part("Eyelash_Right", head_data.right_lash, "Hair_Sculpt" if include_mtl else None)

    if include_body:
        body_data = build_character_body(face, body, head_data.neck_joint, resolution)
        append_part("Torso", body_data.torso, "Skin_Sculpt" if include_mtl else None)
        append_part("Arm_Left", body_data.left_arm, "Skin_Sculpt" if include_mtl else None)
        append_part("Arm_Right", body_data.right_arm, "Skin_Sculpt" if include_mtl else None)
        append_part("Leg_Left", body_data.left_leg, "Skin_Sculpt" if include_mtl else None)
        append_part("Leg_Right", body_data.right_leg, "Skin_Sculpt" if include_mtl else None)

    obj_content = "\n".join(lines)
    byte_size = len(obj_content.encode("utf-8"))

    mtl_content: Optional[str] = None
    if include_mtl:
        mtl_lines = [
            "# Anatomia Material Library",
            "newmtl Skin_Sculpt",
            "Ka 0.25 0.20 0.17",
            "Kd 0.76 0.54 0.41",
            "Ks 0.18 0.16 0.15",
            "Ns 24.0",
            "d 1.0",
            "illum 2",
            "",
            "newmtl Eye_Surface",
            "Ka 0.22 0.22 0.22",
            "Kd 0.90 0.88 0.85",
            "Ks 0.85 0.85 0.85",
            "Ns 180.0",
            "d 1.0",
            "illum 2",
            "",
        ]
        if include_brows or include_lashes:
            mtl_lines.extend(
                [
                    "newmtl Hair_Sculpt",
                    "Ka 0.08 0.06 0.05",
                    "Kd 0.18 0.13 0.10",
                    "Ks 0.08 0.07 0.06",
                    "Ns 12.0",
                    "d 1.0",
                    "illum 2",
                    "",
                ]
            )
        mtl_content = "\n".join(mtl_lines)

    return {
        "filename": obj_name,
        "mtlFilename": f"{base_name}.mtl" if include_mtl else None,
        "objContent": obj_content,
        "mtlContent": mtl_content,
        "vertexCount": total_verts,
        "triangleCount": total_tris,
        "byteSize": byte_size,
    }


def estimate_export_stats(
    resolution: str,
    include_body: bool,
    include_ears: bool,
    include_eyes: bool,
    include_brows: bool,
    include_lashes: bool,
) -> Dict[str, Any]:
    segs = get_resolution_segments(resolution)
    bust_verts = (segs["vertical"] + 1) * (segs["radial"] + 1) + 1
    bust_tris = segs["vertical"] * segs["radial"] * 2 + segs["radial"]

    ear_verts = (segs["earV"] + 1) * (segs["earU"] + 1) * 2 if include_ears else 0
    ear_tris = segs["earV"] * segs["earU"] * 4 if include_ears else 0

    eye_verts = (segs["eyeSegs"] + 1) * (segs["eyeSegs"] + 1) * 2 if include_eyes else 0
    eye_tris = segs["eyeSegs"] * segs["eyeSegs"] * 4 if include_eyes else 0

    brow_verts = 368 * 2 if include_brows else 0
    brow_tris = 276 * 2 if include_brows else 0
    lash_verts = 352 * 2 if include_lashes else 0
    lash_tris = 264 * 2 if include_lashes else 0

    torso_verts = (segs["bodyVertical"] + 1) * (segs["bodyRadial"] + 1) + 2 if include_body else 0
    torso_tris = segs["bodyVertical"] * segs["bodyRadial"] * 2 + segs["bodyRadial"] * 2 if include_body else 0
    d_segs = max(8, round(segs["limbRadial"] * 0.45))
    digit_verts = (11 * (d_segs + 1) + 2) * 5
    digit_tris = (10 * d_segs * 2 + d_segs * 2) * 5
    limb_verts = ((segs["limbVertical"] + 1) * (segs["limbRadial"] + 1) + 2 + digit_verts) * 4 if include_body else 0
    limb_tris = (segs["limbVertical"] * segs["limbRadial"] * 2 + segs["limbRadial"] * 2 + digit_tris) * 4 if include_body else 0

    vertices = bust_verts + ear_verts + eye_verts + brow_verts + lash_verts + torso_verts + limb_verts
    triangles = bust_tris + ear_tris + eye_tris + brow_tris + lash_tris + torso_tris + limb_tris
    approx_bytes = vertices * 88 + triangles * 36

    return {
        "vertices": vertices,
        "triangles": triangles,
        "approxMB": round(approx_bytes / (1024 * 1024), 2),
    }
