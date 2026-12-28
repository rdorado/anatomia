"""Parametric 3D human body (torso, articulated arms/hands, legs/feet) generator (Python port)."""

from __future__ import annotations

import math
from array import array
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Protocol, Tuple

from .models.attachments import AttachmentPoint
from .mesh_utils import (
    MeshData,
    catmull_rom,
    clamp,
    gauss,
    gauss2,
    lerp,
    merge_meshes,
    sign,
    smoothstep,
)
from .params import get_resolution_segments

_PI = math.pi


@dataclass
class LoftStation:
    s: float
    x: float
    y: float
    z: float
    rx: float
    rzFront: float
    rzBack: float
    flat: float


@dataclass
class GeneratedBodyData:
    torso: MeshData
    left_arm: MeshData
    right_arm: MeshData
    left_leg: MeshData
    right_leg: MeshData
    sole_y: float
    top_y: float
    vertex_count: int
    triangle_count: int


def _sample_loft(stations: List[LoftStation], s: float) -> LoftStation:
    sc = clamp(s, 0.0, 1.0)
    n = len(stations)
    idx = 0
    for i in range(n - 1):
        if stations[i].s <= sc <= stations[i + 1].s:
            idx = i
            break
    i0 = max(0, idx - 1)
    i1 = idx
    i2 = min(n - 1, idx + 1)
    i3 = min(n - 1, idx + 2)

    span = stations[i2].s - stations[i1].s
    t = clamp((sc - stations[i1].s) / span, 0.0, 1.0) if span > 1e-6 else 0.0
    s0, s1, s2, s3 = stations[i0], stations[i1], stations[i2], stations[i3]
    return LoftStation(
        s=sc,
        x=catmull_rom(s0.x, s1.x, s2.x, s3.x, t),
        y=catmull_rom(s0.y, s1.y, s2.y, s3.y, t),
        z=catmull_rom(s0.z, s1.z, s2.z, s3.z, t),
        rx=max(0.01, catmull_rom(s0.rx, s1.rx, s2.rx, s3.rx, t)),
        rzFront=max(0.01, catmull_rom(s0.rzFront, s1.rzFront, s2.rzFront, s3.rzFront, t)),
        rzBack=max(0.01, catmull_rom(s0.rzBack, s1.rzBack, s2.rzBack, s3.rzBack, t)),
        flat=clamp(catmull_rom(s0.flat, s1.flat, s2.flat, s3.flat, t), 0.0, 0.5),
    )


DeformerFn = Callable[[float, float, float, float, float, float], Tuple[float, float, float]]


def _loft_tube_geometry(
    stations: List[LoftStation],
    radial_segs: int,
    vertical_segs: int,
    capped: bool = True,
    deformer: Optional[DeformerFn] = None,
) -> MeshData:
    vert_count = (vertical_segs + 1) * (radial_segs + 1) + (2 if capped else 0)
    positions = [0.0] * (vert_count * 3)
    uvs = [0.0] * (vert_count * 2)
    colors = [0.0] * (vert_count * 3)

    u_table = []
    for iu in range(radial_segs + 1):
        u = iu / radial_segs
        theta = (u * 2.0 - 1.0) * _PI
        u_table.append((u, math.sin(theta), math.cos(theta)))

    stride = radial_segs + 1
    for iv in range(vertical_segs + 1):
        t = iv / vertical_segs
        st = _sample_loft(stations, t)
        p = 1.0 - st.flat * 0.24
        end_shade = smoothstep(0.0, 0.12, t) * smoothstep(1.0, 0.92, t)
        shade = lerp(0.92, 1.0, end_shade)
        cr = shade
        cg = 0.96 * shade
        cb = 0.93 * shade
        row_off = iv * stride

        for iu, (u, sin_t, cos_t) in enumerate(u_table):
            x = st.x + st.rx * (max(0.0, abs(sin_t)) ** p) * sign(sin_t)
            y = st.y
            z = st.z + st.rzFront * (max(0.0, cos_t) ** p) if cos_t >= 0.0 else st.z - st.rzBack * (max(0.0, -cos_t) ** p)
            if deformer is not None:
                x, y, z = deformer(x, y, z, t, cos_t, sin_t)

            idx = row_off + iu
            p3 = idx * 3
            p2 = idx * 2
            positions[p3] = x
            positions[p3 + 1] = y
            positions[p3 + 2] = z
            uvs[p2] = u
            uvs[p2 + 1] = 1.0 - t
            colors[p3] = cr
            colors[p3 + 1] = cg
            colors[p3 + 2] = cb

    indices = array("I")
    for iv in range(vertical_segs):
        row = iv * stride
        for iu in range(radial_segs):
            a = row + iu
            b = a + stride
            c = b + 1
            d = a + 1
            indices.extend((a, b, d, b, c, d))

    if capped:
        top_cap = (vertical_segs + 1) * stride
        bot_cap = top_cap + 1
        first = stations[0]
        last = stations[-1]

        tp3 = top_cap * 3
        positions[tp3] = first.x
        positions[tp3 + 1] = first.y
        positions[tp3 + 2] = first.z
        uvs[top_cap * 2] = 0.5
        uvs[top_cap * 2 + 1] = 1.0
        colors[tp3] = 0.94
        colors[tp3 + 1] = 0.90
        colors[tp3 + 2] = 0.88

        bp3 = bot_cap * 3
        positions[bp3] = last.x
        positions[bp3 + 1] = last.y
        positions[bp3 + 2] = last.z
        uvs[bot_cap * 2] = 0.5
        uvs[bot_cap * 2 + 1] = 0.0
        colors[bp3] = 0.90
        colors[bp3 + 1] = 0.86
        colors[bp3 + 2] = 0.84

        for iu in range(radial_segs):
            indices.extend((top_cap, iu, iu + 1))
        last_row = vertical_segs * stride
        for iu in range(radial_segs):
            indices.extend((bot_cap, last_row + iu + 1, last_row + iu))

    return MeshData(
        positions=array("f", positions),
        uvs=array("f", uvs),
        colors=array("f", colors),
        indices=indices,
    ).finalize()


def _build_digit_geometry(
    points: List[Tuple[float, float, float]],
    radii: List[float],
    radial_segs: int,
    flatten_z: float = 1.0,
    flatten_x: float = 1.0,
) -> MeshData:
    n_pts = len(points)
    stations = [
        LoftStation(
            s=i / (n_pts - 1),
            x=points[i][0],
            y=points[i][1],
            z=points[i][2],
            rx=radii[i] * flatten_x,
            rzFront=radii[i] * flatten_z,
            rzBack=radii[i] * flatten_z,
            flat=0.08,
        )
        for i in range(n_pts)
    ]
    return _loft_tube_geometry(stations, radial_segs, 10, True)


class NeckJointLike(Protocol):
    y: float
    rx: float
    rzFront: float
    rzBack: float
    zCenter: float


def _normalize_neck_joint(neck_joint: NeckJointLike | AttachmentPoint) -> Any:
    if isinstance(neck_joint, AttachmentPoint):
        return type(
            "_NeckView",
            (),
            {
                "y": neck_joint.position[1],
                "zCenter": neck_joint.position[2],
                "rx": float(neck_joint.dimensions["rx"]),
                "rzFront": float(neck_joint.dimensions["rzFront"]),
                "rzBack": float(neck_joint.dimensions["rzBack"]),
            },
        )()
    return neck_joint


def _build_torso(
    face: Dict[str, float],
    body: Dict[str, float],
    neck_joint: NeckJointLike | AttachmentPoint,
    radial_segs: int,
    vertical_segs: int,
) -> Tuple[MeshData, float, float, float, float, float]:
    neck_joint = _normalize_neck_joint(neck_joint)
    g = face["gender"]
    weight = body["bodyWeight"]
    muscle = body["muscleTone"]
    h_scale = 1.0 + body["height"] * 0.14
    torso_len = (5.45 + body["torsoLength"] * 0.72) * h_scale

    neck_y = neck_joint.y + 0.08
    shoulder_y = neck_y - 0.56 * h_scale
    chest_y = shoulder_y - torso_len * 0.24
    ribs_y = shoulder_y - torso_len * 0.44
    waist_y = shoulder_y - torso_len * 0.62
    hip_y = shoulder_y - torso_len * 0.80
    pelvis_bottom_y = shoulder_y - torso_len * 1.00

    shoulder_w = (1.84 + g * 0.24 + face["shoulderWidth"] * 0.26 + muscle * 0.11 + weight * 0.13) * h_scale
    chest_w = (1.44 + g * 0.16 + body["chestSize"] * 0.22 + weight * 0.20 + muscle * 0.09) * h_scale
    waist_w = (1.06 + g * 0.10 + body["waistWidth"] * 0.24 + weight * 0.28 - muscle * 0.06) * h_scale
    hip_w = (1.38 - g * 0.16 + body["hipWidth"] * 0.26 + weight * 0.24) * h_scale

    chest_df = (0.86 + body["chestSize"] * 0.14 + muscle * 0.09 + weight * 0.14) * h_scale
    chest_db = (0.84 + body["chestSize"] * 0.08 + muscle * 0.10 + weight * 0.12) * h_scale
    waist_df = (0.71 + body["abdomenDepth"] * 0.16 + weight * 0.22 - muscle * 0.05) * h_scale
    waist_db = (0.70 + weight * 0.16) * h_scale
    hip_df = (0.78 + body["abdomenDepth"] * 0.08 + weight * 0.16) * h_scale
    hip_db = (0.90 - g * 0.10 + body["gluteVolume"] * 0.25 + weight * 0.18) * h_scale

    bust_amp = clamp(body["bustSize"] * 0.58 + max(0.0, -g) * 0.12, 0.0, 0.72) * h_scale
    glute_amp = clamp(0.22 - g * 0.12 + body["gluteVolume"] * 0.34, 0.0, 0.68) * h_scale
    collarbone = face["collarbone"]
    chest_size = body["chestSize"]

    stations = [
        LoftStation(0.00, 0.0, neck_y, neck_joint.zCenter, neck_joint.rx * 0.99, neck_joint.rzFront * 0.99, neck_joint.rzBack * 0.99, 0.06),
        LoftStation(0.08, 0.0, lerp(neck_y, shoulder_y, 0.52), -0.09, lerp(neck_joint.rx, shoulder_w * 0.86, 0.56), lerp(neck_joint.rzFront, chest_df * 0.78, 0.56), lerp(neck_joint.rzBack, chest_db * 0.85, 0.56), 0.14),
        LoftStation(0.16, 0.0, shoulder_y, -0.14, shoulder_w, chest_df * 0.90, chest_db * 0.98, 0.25),
        LoftStation(0.30, 0.0, chest_y, -0.16, chest_w * 1.05, chest_df * 1.02, chest_db * 1.03, 0.28),
        LoftStation(0.46, 0.0, ribs_y, -0.08, chest_w * 0.89, lerp(chest_df, waist_df, 0.56), lerp(chest_db, waist_db, 0.56), 0.24),
        LoftStation(0.62, 0.0, waist_y, 0.06, waist_w, waist_df, waist_db * 0.90, 0.20),
        LoftStation(0.78, 0.0, hip_y, -0.06, hip_w, hip_df, hip_db, 0.18),
        LoftStation(0.91, 0.0, lerp(hip_y, pelvis_bottom_y, 0.70), -0.12, hip_w * 0.87, hip_df * 0.80, hip_db * 1.02, 0.14),
        LoftStation(1.00, 0.0, pelvis_bottom_y, -0.05, hip_w * 0.26, hip_df * 0.30, hip_db * 0.32, 0.04),
    ]

    stride = radial_segs + 1
    vert_count = (vertical_segs + 1) * stride + 2
    positions = [0.0] * (vert_count * 3)
    uvs = [0.0] * (vert_count * 2)
    colors = [0.0] * (vert_count * 3)

    u_table = []
    for iu in range(radial_segs + 1):
        u = iu / radial_segs
        theta = (u * 2.0 - 1.0) * _PI
        sin_t = math.sin(theta)
        cos_t = math.cos(theta)
        u_table.append((u, sin_t, cos_t, smoothstep(-0.1, 0.38, cos_t), smoothstep(0.1, -0.38, cos_t), 1.0 - abs(cos_t)))

    for iv in range(vertical_segs + 1):
        t = iv / vertical_segs
        st = _sample_loft(stations, t)
        row_off = iv * stride
        p_front = 1.0 - st.flat * 0.28
        p_back = 1.0 - st.flat * 0.22
        trap_env = smoothstep(0.0, 0.06, t) * smoothstep(0.20, 0.10, t)
        lat_env = smoothstep(0.18, 0.34, t) * smoothstep(0.62, 0.40, t)
        spine_env = smoothstep(0.06, 0.18, t) * smoothstep(0.86, 0.72, t)
        erector_env = smoothstep(0.14, 0.30, t) * smoothstep(0.82, 0.62, t)
        trap_width_t = lerp(0.18, 0.78, smoothstep(0.04, 0.20, t)) if t < 0.20 else lerp(0.78, 0.12, smoothstep(0.20, 0.48, t))
        trap_d_env = smoothstep(0.02, 0.10, t) * smoothstep(0.50, 0.32, t)
        lat_center_x = lerp(waist_w * 0.52, chest_w * 0.88, smoothstep(0.60, 0.28, t))
        lat_back_env = smoothstep(0.62, 0.42, t) * smoothstep(0.20, 0.34, t)
        cleft_env = smoothstep(0.69, 0.78, t) * smoothstep(0.98, 0.90, t)

        for iu, (u, sin_t, cos_t, front_mask, back_mask, side_mask) in enumerate(u_table):
            p = p_front if cos_t >= 0.0 else p_back
            x = st.rx * (max(0.0, abs(sin_t)) ** p) * sign(sin_t)
            y = st.y
            z = st.z + st.rzFront * (max(0.0, cos_t) ** p) if cos_t >= 0.0 else st.z - st.rzBack * (max(0.0, -cos_t) ** p)

            abs_x = abs(x)
            sx_dir = sign(x)
            cr, cg, cb = 1.0, 0.96, 0.93

            # 1. Clavicles, Trapezius & Notch
            clav_y = shoulder_y + 0.06 - 0.075 * (clamp(abs_x / max(0.5, shoulder_w * 0.72), 0.0, 1.0) ** 1.35)
            clav_mask = smoothstep(0.12, 0.30, abs_x) * smoothstep(shoulder_w * 0.92, shoulder_w * 0.65, abs_x) * front_mask
            clav_ridge = gauss(y - clav_y, 0.095) * clav_mask
            clav_hollow = gauss(y - (clav_y + 0.14), 0.11) * clav_mask
            z += (0.055 + collarbone * 0.072) * clav_ridge
            z -= (0.032 + collarbone * 0.042) * clav_hollow

            notch = gauss2(abs_x, y - (shoulder_y + 0.08), 0.13, 0.11) * front_mask
            z -= (0.052 + collarbone * 0.048) * notch

            trap = gauss(abs_x - shoulder_w * 0.42, 0.28 * h_scale) * trap_env
            y += 0.085 * trap * (1.0 - front_mask * 0.4)

            # 2. Pectorals, Bust & Serratus
            if front_mask > 0.01 and 0.13 < t < 0.58:
                pec_x = chest_w * 0.44
                pec_y = chest_y + 0.14
                pec = gauss2(abs_x - pec_x, y - pec_y, chest_w * 0.37, 0.44 * h_scale)
                pec_outer = gauss2(abs_x - chest_w * 0.72, y - (chest_y + 0.24), 0.24 * h_scale, 0.30 * h_scale)
                z += (0.06 + muscle * 0.125 + max(0.0, chest_size) * 0.07) * pec * front_mask
                z += (0.03 + muscle * 0.06) * pec_outer * front_mask

                pec_crease = gauss(y - (pec_y - 0.38 * h_scale), 0.085 * h_scale) * smoothstep(0.16, 0.40, abs_x) * smoothstep(chest_w * 0.94, chest_w * 0.65, abs_x) * front_mask
                z -= (0.024 + muscle * 0.055) * pec_crease * (1.0 if bust_amp < 0.08 else 0.35)

                if bust_amp > 0.01:
                    b_peak_x = chest_w * 0.44
                    b_peak_y = chest_y - 0.24 * h_scale
                    bx = abs_x - b_peak_x
                    by = y - b_peak_y
                    rx_w = 0.42 * h_scale + bust_amp * 0.20
                    ry_top = 0.66 * h_scale + bust_amp * 0.18
                    ry_bot = 0.29 * h_scale + bust_amp * 0.16
                    ry_use = ry_top if by >= 0.0 else ry_bot
                    rad_sq = (bx * bx) / (rx_w * rx_w) + (by * by) / (ry_use * ry_use)
                    dome = math.exp(-rad_sq * 1.12)
                    lateral_w = smoothstep(0.0, 0.48 * h_scale, abs_x)
                    proj_z = bust_amp * 0.98 * dome * (0.90 + 0.16 * smoothstep(-0.2, 0.25, -by / ry_bot))
                    z += proj_z * front_mask
                    x += sx_dir * bust_amp * 0.20 * dome * lateral_w * front_mask
                    y += -0.15 * bust_amp * dome * front_mask

                    imf_y = b_peak_y - ry_bot * 1.12 - 0.06 * bust_amp
                    imf_curve = imf_y + 0.08 * h_scale * (clamp(bx / (rx_w * 0.92), -1.0, 1.0) ** 2)
                    imf_crease = gauss(y - imf_curve, 0.085 * h_scale) * smoothstep(0.08, 0.26, abs_x) * smoothstep(b_peak_x + rx_w * 0.95, b_peak_x + rx_w * 0.45, abs_x) * front_mask
                    z -= bust_amp * 0.14 * imf_crease

                    under_bust_ao = (imf_crease * 0.26 + gauss(abs_x, 0.11) * dome * 0.18) * bust_amp * front_mask
                    cr -= under_bust_ao * 0.78
                    cg -= under_bust_ao * 0.96
                    cb -= under_bust_ao

                    apex = gauss2(abs_x - (b_peak_x + 0.08 * bust_amp), y - (b_peak_y - 0.08 * bust_amp), 0.14 * h_scale, 0.14 * h_scale) * bust_amp * front_mask
                    cr += apex * 0.04
                    cg -= apex * 0.055
                    cb -= apex * 0.055

                sternum = gauss(abs_x, 0.085) * gauss(y - (chest_y - 0.06), 0.74 * h_scale) * front_mask
                z -= (0.038 + muscle * 0.042 + bust_amp * 0.11) * sternum

                if muscle > 0.25:
                    serr_mask = (
                        smoothstep(chest_w * 0.56, chest_w * 0.80, abs_x)
                        * smoothstep(chest_w * 1.05, chest_w * 0.88, abs_x)
                        * smoothstep(chest_y - 0.15 * h_scale, chest_y - 0.48 * h_scale, y)
                        * smoothstep(waist_y + 0.12 * h_scale, waist_y + 0.45 * h_scale, y)
                    )
                    serr_wave = math.sin((y - chest_y) * 14.5 / h_scale - abs_x * 2.2) * 0.5 + 0.5
                    z += muscle * 0.028 * serr_wave * serr_mask * smoothstep(-0.2, 0.35, cos_t)

            # 3. Rectus Abdominis, Obliques & Inguinal V-line
            if front_mask > 0.01 and 0.40 < t < 0.86:
                ab_span = smoothstep(ribs_y + 0.28, ribs_y - 0.20, y) * smoothstep(hip_y - 0.32, hip_y + 0.28, y)
                linea_alba = gauss(abs_x, 0.06) * ab_span * front_mask
                linea_semi = gauss(abs_x - waist_w * 0.44, 0.085 * h_scale) * ab_span * front_mask
                rectus = gauss(abs_x - waist_w * 0.24, 0.17 * h_scale) * ab_span * front_mask
                obliques = gauss(abs_x - waist_w * 0.64, 0.18 * h_scale) * ab_span * front_mask

                ab_bands = (
                    gauss(y - (ribs_y - 0.12 * h_scale), 0.075 * h_scale)
                    + gauss(y - (waist_y + 0.38 * h_scale), 0.075 * h_scale)
                    + gauss(y - (waist_y - 0.04 * h_scale), 0.075 * h_scale)
                ) * rectus

                z -= (0.024 + muscle * 0.062) * linea_alba
                z -= (0.012 + muscle * 0.042) * linea_semi
                z += muscle * 0.056 * rectus
                z -= muscle * 0.032 * ab_bands
                z += (0.018 + muscle * 0.058) * obliques

                ing_y = lerp(hip_y + 0.20 * h_scale, pelvis_bottom_y + 0.46 * h_scale, 1.0 - clamp(abs_x / max(0.4, hip_w * 0.74), 0.0, 1.0))
                ing_line = gauss(y - ing_y, 0.075 * h_scale) * smoothstep(0.14, 0.34, abs_x) * smoothstep(hip_w * 0.92, hip_w * 0.62, abs_x) * front_mask
                z -= (0.022 + muscle * 0.046) * ing_line

                navel = gauss2(abs_x, y - (waist_y - 0.26 * h_scale), 0.058, 0.085) * front_mask
                z -= 0.068 * navel
                cr -= navel * 0.28 + ing_line * 0.06 + linea_alba * muscle * 0.05
                cg -= navel * 0.32 + ing_line * 0.075 + linea_alba * muscle * 0.06
                cb -= navel * 0.32 + ing_line * 0.075 + linea_alba * muscle * 0.06

            # 4. Trochanter & Lat Flare
            trochanter = gauss2(abs_x - hip_w * 0.96, y - (hip_y - 0.24 * h_scale), 0.28 * h_scale, 0.42 * h_scale) * side_mask
            x += sx_dir * 0.072 * trochanter

            lat_flare = lat_env * smoothstep(0.25, 0.85, abs(sin_t)) * smoothstep(0.45, -0.35, cos_t)
            x += sx_dir * (0.03 + muscle * 0.14 + max(0.0, g) * 0.06) * lat_flare

            # 5. Back Anatomy
            if back_mask > 0.01:
                spine = gauss(abs_x, 0.085) * spine_env * back_mask
                z += (0.065 + muscle * 0.072) * spine
                erector = gauss(abs_x - 0.27 * h_scale, 0.17 * h_scale) * erector_env * back_mask
                z -= (0.038 + muscle * 0.078) * erector

                trap_diamond = smoothstep(trap_width_t * shoulder_w * 0.72, trap_width_t * shoulder_w * 0.32, abs_x) * trap_d_env * back_mask
                z -= (0.028 + muscle * 0.065) * trap_diamond

                scap = gauss2(abs_x - shoulder_w * 0.39, y - (chest_y + 0.22 * h_scale), 0.38 * h_scale, 0.52 * h_scale) * back_mask
                scap_spine_y = chest_y + 0.42 * h_scale + 0.22 * (abs_x - shoulder_w * 0.24)
                scap_ridge = gauss(y - scap_spine_y, 0.075 * h_scale) * smoothstep(shoulder_w * 0.18, shoulder_w * 0.36, abs_x) * smoothstep(shoulder_w * 0.85, shoulder_w * 0.65, abs_x) * back_mask
                scap_hollow = gauss2(abs_x - shoulder_w * 0.46, y - (chest_y + 0.04 * h_scale), 0.24 * h_scale, 0.26 * h_scale) * back_mask
                z -= (0.056 + muscle * 0.078) * scap
                z -= (0.022 + muscle * 0.045) * scap_ridge
                z += (0.018 + muscle * 0.032) * scap_hollow

                lat_back = gauss(abs_x - lat_center_x, 0.26 * h_scale) * lat_back_env * back_mask
                z -= (0.024 + muscle * 0.072) * lat_back

                dimple = gauss2(abs_x - hip_w * 0.24, y - (hip_y + 0.20 * h_scale), 0.085, 0.085) * back_mask
                sacrum_flat = gauss2(abs_x, y - (hip_y + 0.04 * h_scale), hip_w * 0.22, 0.28 * h_scale) * back_mask
                z += 0.052 * dimple
                z += 0.022 * sacrum_flat

                glute_x = hip_w * 0.39
                glute_y = lerp(hip_y, pelvis_bottom_y, 0.45)
                glute = gauss2(abs_x - glute_x, y - glute_y, hip_w * 0.37, 0.78 * h_scale) * back_mask
                z -= glute_amp * 1.04 * glute

                side_glute_hollow = gauss2(abs_x - hip_w * 0.82, y - (glute_y + 0.05 * h_scale), 0.22 * h_scale, 0.38 * h_scale) * back_mask
                z += (0.024 + muscle * 0.036) * side_glute_hollow

                cleft = gauss(abs_x, 0.082) * cleft_env * back_mask
                z += (0.105 + glute_amp * 0.30) * cleft

                inf_glute_y = glute_y - 0.62 * h_scale
                inf_glute = gauss(y - inf_glute_y, 0.095 * h_scale) * smoothstep(0.08, 0.28, abs_x) * smoothstep(hip_w * 0.85, hip_w * 0.56, abs_x) * back_mask
                z += (0.035 + glute_amp * 0.16) * inf_glute

                back_ao = (cleft * 0.22 + inf_glute * 0.14 + dimple * 0.12 + spine * 0.085) * back_mask
                cr -= back_ao * 0.82
                cg -= back_ao
                cb -= back_ao

            socket_ao = notch * 0.16 + clav_hollow * 0.11 + gauss2(abs_x - shoulder_w * 0.95, y - shoulder_y, 0.38, 0.45) * 0.09
            idx = row_off + iu
            p3 = idx * 3
            p2 = idx * 2
            positions[p3] = x
            positions[p3 + 1] = y
            positions[p3 + 2] = z
            uvs[p2] = u
            uvs[p2 + 1] = 1.0 - t
            colors[p3] = clamp(cr - socket_ao * 0.75, 0.0, 1.0)
            colors[p3 + 1] = clamp(cg - socket_ao * 0.9, 0.0, 1.0)
            colors[p3 + 2] = clamp(cb - socket_ao * 0.95, 0.0, 1.0)

    top_cap = (vertical_segs + 1) * stride
    bot_cap = top_cap + 1
    positions[top_cap * 3] = 0.0
    positions[top_cap * 3 + 1] = neck_y
    positions[top_cap * 3 + 2] = neck_joint.zCenter
    uvs[top_cap * 2] = 0.5
    uvs[top_cap * 2 + 1] = 1.0
    colors[top_cap * 3 : top_cap * 3 + 3] = [0.95, 0.92, 0.90]

    positions[bot_cap * 3] = 0.0
    positions[bot_cap * 3 + 1] = pelvis_bottom_y - 0.02
    positions[bot_cap * 3 + 2] = -0.05
    uvs[bot_cap * 2] = 0.5
    uvs[bot_cap * 2 + 1] = 0.0
    colors[bot_cap * 3 : bot_cap * 3 + 3] = [0.85, 0.82, 0.80]

    indices = array("I")
    for iv in range(vertical_segs):
        row = iv * stride
        for iu in range(radial_segs):
            a = row + iu
            b = a + stride
            c = b + 1
            d = a + 1
            indices.extend((a, b, d, b, c, d))
    for iu in range(radial_segs):
        indices.extend((top_cap, iu, iu + 1))
    last_row = vertical_segs * stride
    for iu in range(radial_segs):
        indices.extend((bot_cap, last_row + iu + 1, last_row + iu))

    geo = MeshData(positions=array("f", positions), uvs=array("f", uvs), colors=array("f", colors), indices=indices).finalize()
    return geo, shoulder_w * 0.90, shoulder_y - 0.14 * h_scale, hip_y, pelvis_bottom_y, hip_w


def _build_arm(
    face: Dict[str, float],
    body: Dict[str, float],
    side: int,
    shoulder_x: float,
    shoulder_y: float,
    radial_segs: int,
    vertical_segs: int,
) -> MeshData:
    g = face["gender"]
    h_scale = 1.0 + body["height"] * 0.14
    arm_len = (4.65 + body["armLength"] * 0.58) * h_scale
    thick_base = 1.0 + body["armThickness"] * 0.22 + body["bodyWeight"] * 0.14 + g * 0.05
    bicep_mult = thick_base * (1.0 + body["bicepSize"] * 0.26 + body["muscleTone"] * 0.14)
    forearm_mult = thick_base * (1.0 + body["forearmSize"] * 0.24 + body["muscleTone"] * 0.10)
    hand_scale = (1.0 + body["handSize"] * 0.22 + g * 0.05) * h_scale
    muscle = body["muscleTone"]

    start_x = (shoulder_x - 0.22) * side
    start_y = shoulder_y + 0.10
    wrist_x = (shoulder_x + arm_len * 0.27) * side
    wrist_y = start_y - arm_len * 0.96
    wrist_z = 0.08 * h_scale

    stations = [
        LoftStation(0.00, start_x - 0.16 * side, start_y + 0.14, -0.10, 0.36 * bicep_mult, 0.36 * bicep_mult, 0.38 * bicep_mult, 0.0),
        LoftStation(0.10, lerp(start_x, wrist_x, 0.06), lerp(start_y, wrist_y, 0.07), -0.09, 0.53 * bicep_mult, 0.50 * bicep_mult, 0.52 * bicep_mult, 0.05),
        LoftStation(0.28, lerp(start_x, wrist_x, 0.26), lerp(start_y, wrist_y, 0.26), -0.06, 0.43 * bicep_mult, 0.48 * bicep_mult, 0.46 * bicep_mult, 0.05),
        LoftStation(0.47, lerp(start_x, wrist_x, 0.48), lerp(start_y, wrist_y, 0.48), -0.11, 0.35 * thick_base, 0.32 * thick_base, 0.37 * thick_base, 0.08),
        LoftStation(0.60, lerp(start_x, wrist_x, 0.60), lerp(start_y, wrist_y, 0.60), -0.03, 0.39 * forearm_mult, 0.39 * forearm_mult, 0.38 * forearm_mult, 0.06),
        LoftStation(0.80, lerp(start_x, wrist_x, 0.82), lerp(start_y, wrist_y, 0.82), 0.04, 0.27 * forearm_mult, 0.25 * forearm_mult, 0.25 * forearm_mult, 0.10),
        LoftStation(0.90, lerp(start_x, wrist_x, 0.92), lerp(start_y, wrist_y, 0.92), wrist_z * 0.85, 0.21 * hand_scale, 0.25 * hand_scale, 0.24 * hand_scale, 0.16),
        LoftStation(0.97, wrist_x + 0.06 * side * hand_scale, wrist_y - 0.34 * hand_scale, wrist_z + 0.05 * hand_scale, 0.13 * hand_scale, 0.34 * hand_scale, 0.26 * hand_scale, 0.28),
        LoftStation(1.00, wrist_x + 0.07 * side * hand_scale, wrist_y - 0.44 * hand_scale, wrist_z + 0.05 * hand_scale, 0.11 * hand_scale, 0.31 * hand_scale, 0.22 * hand_scale, 0.26),
    ]

    def deform(x: float, y: float, z: float, t: float, cos_t: float, sin_t: float) -> Tuple[float, float, float]:
        dx = 0.0
        dz = 0.0
        is_outer = sign(sin_t) == side
        deltoid = gauss(t - 0.11, 0.065)
        deltoid_wrap = smoothstep(-0.35, 0.4, cos_t) * 0.4 + smoothstep(0.15, 0.95, abs(sin_t)) * 0.6
        dx += sign(sin_t) * (0.03 + 0.065 * muscle) * deltoid * deltoid_wrap
        dz += (0.015 + 0.035 * muscle) * deltoid * smoothstep(0.2, 0.85, cos_t)
        dz -= (0.015 + 0.035 * muscle) * deltoid * smoothstep(-0.2, -0.85, cos_t)
        delt_pinch = gauss(t - 0.21, 0.032) * (1.0 if is_outer else 0.3)
        dx -= side * 0.025 * delt_pinch * (0.4 + 0.6 * muscle)

        bicep = gauss(t - 0.30, 0.095) * smoothstep(0.05, 0.72, cos_t)
        dz += (0.02 + muscle * 0.072) * bicep
        bicep_groove = gauss(t - 0.30, 0.11) * (1.0 if is_outer else 0.6) * gauss(cos_t, 0.28)
        dx -= side * muscle * 0.028 * bicep_groove

        tricep = gauss(t - 0.27, 0.105) * smoothstep(-0.08, -0.78, cos_t)
        dz -= (0.02 + muscle * 0.062) * tricep
        dx += sign(sin_t) * muscle * 0.028 * tricep * (1.0 if is_outer else 0.7)

        olecranon = gauss(t - 0.478, 0.028) * smoothstep(-0.5, -0.98, cos_t)
        dz -= 0.036 * olecranon
        cubital = gauss(t - 0.47, 0.03) * smoothstep(0.45, 0.95, cos_t)
        dz += -0.024 * cubital

        brachio = gauss(t - 0.59, 0.085) * (1.0 if is_outer else 0.25) * smoothstep(-0.2, 0.75, cos_t)
        dx += side * (0.018 + muscle * 0.052) * brachio
        dz += (0.014 + muscle * 0.036) * brachio

        styloid = gauss(t - 0.89, 0.02) * smoothstep(-0.5, -0.95, cos_t)
        dz -= 0.022 * styloid
        return x + dx, y, z + dz

    arm_tube = _loft_tube_geometry(stations, radial_segs, vertical_segs, True, deform)
    parts: List[MeshData] = [arm_tube]
    d_segs = max(8, round(radial_segs * 0.45))

    hand_origin_x = wrist_x + 0.065 * side * hand_scale
    hand_origin_y = wrist_y - 0.39 * hand_scale
    hand_origin_z = wrist_z + 0.05 * hand_scale
    splay_axis_x = 0.22 * side

    finger_specs = [
        (0.22, 0.49, 0.065, 0.14, 0.045),
        (0.07, 0.55, 0.067, 0.17, 0.00),
        (-0.075, 0.50, 0.063, 0.19, -0.03),
        (-0.20, 0.40, 0.053, 0.21, -0.055),
    ]
    for z_off, length_f, r_f, curl, splay in finger_specs:
        z0 = hand_origin_z + z_off * hand_scale
        length = length_f * hand_scale
        r0 = r_f * hand_scale
        pts = [
            (hand_origin_x + 0.01 * side * hand_scale, hand_origin_y + 0.04 * hand_scale, z0),
            (hand_origin_x + (splay_axis_x * 0.42 - curl * 0.22 * side) * hand_scale, hand_origin_y - length * 0.42, z0 + splay * 0.35 * hand_scale),
            (hand_origin_x + (splay_axis_x * 0.78 - curl * 0.68 * side) * hand_scale, hand_origin_y - length * 0.78, z0 + splay * 0.7 * hand_scale),
            (hand_origin_x + (splay_axis_x * 1.00 - curl * 1.18 * side) * hand_scale, hand_origin_y - length, z0 + splay * hand_scale),
        ]
        parts.append(_build_digit_geometry(pts, [r0, r0 * 0.90, r0 * 0.78, r0 * 0.46], d_segs, 1.0, 0.92))

    t_pts = [
        (wrist_x + 0.02 * side * hand_scale, wrist_y - 0.14 * hand_scale, wrist_z + 0.18 * hand_scale),
        (wrist_x + 0.01 * side * hand_scale, wrist_y - 0.30 * hand_scale, wrist_z + 0.39 * hand_scale),
        (wrist_x - 0.06 * side * hand_scale, wrist_y - 0.48 * hand_scale, wrist_z + 0.46 * hand_scale),
        (wrist_x - 0.11 * side * hand_scale, wrist_y - 0.60 * hand_scale, wrist_z + 0.46 * hand_scale),
    ]
    parts.append(_build_digit_geometry(t_pts, [0.088 * hand_scale, 0.080 * hand_scale, 0.070 * hand_scale, 0.046 * hand_scale], d_segs, 1.05, 0.95))
    return merge_meshes(parts)


def _build_leg(
    face: Dict[str, float],
    body: Dict[str, float],
    side: int,
    hip_y: float,
    pelvis_bottom_y: float,
    hip_width: float,
    radial_segs: int,
    vertical_segs: int,
) -> Tuple[MeshData, float]:
    g = face["gender"]
    h_scale = 1.0 + body["height"] * 0.14
    leg_len = (7.25 + body["legLength"] * 0.85) * h_scale
    stance = 1.0 + body["stanceWidth"] * 0.28
    thigh_mult = 1.0 + body["thighThickness"] * 0.25 + body["bodyWeight"] * 0.18 + max(0.0, -g) * 0.06
    calf_mult = 1.0 + body["calfSize"] * 0.26 + body["bodyWeight"] * 0.12 + body["muscleTone"] * 0.14
    foot_scale = (1.0 + body["footSize"] * 0.24 + g * 0.06) * h_scale
    muscle = body["muscleTone"]

    hip_socket_x = hip_width * 0.50 * side
    ankle_x = hip_socket_x * 0.96 * stance
    start_y = lerp(hip_y, pelvis_bottom_y, 0.36)
    sole_y = start_y - leg_len

    stations = [
        LoftStation(0.00, hip_socket_x * 0.86, start_y + 0.34, -0.07, 0.62 * thigh_mult, 0.64 * thigh_mult, 0.74 * thigh_mult, 0.04),
        LoftStation(0.12, lerp(hip_socket_x, ankle_x, 0.10), start_y - leg_len * 0.10, -0.02, 0.67 * thigh_mult, 0.70 * thigh_mult, 0.76 * thigh_mult, 0.08),
        LoftStation(0.29, lerp(hip_socket_x, ankle_x, 0.28), start_y - leg_len * 0.28, 0.04, 0.56 * thigh_mult, 0.62 * thigh_mult, 0.58 * thigh_mult, 0.08),
        LoftStation(0.44, lerp(hip_socket_x, ankle_x, 0.45), start_y - leg_len * 0.45, 0.04, 0.44 * thigh_mult * 0.95, 0.47 * thigh_mult * 0.95, 0.44 * thigh_mult * 0.95, 0.10),
        LoftStation(0.51, lerp(hip_socket_x, ankle_x, 0.52), start_y - leg_len * 0.52, 0.07, 0.39, 0.43, 0.36, 0.14),
        LoftStation(0.64, lerp(hip_socket_x, ankle_x, 0.64), start_y - leg_len * 0.64, -0.08, 0.44 * calf_mult, 0.41 * calf_mult, 0.59 * calf_mult, 0.08),
        LoftStation(0.79, lerp(hip_socket_x, ankle_x, 0.80), start_y - leg_len * 0.80, -0.06, 0.29 * calf_mult * 0.94, 0.30 * calf_mult * 0.94, 0.34 * calf_mult * 0.94, 0.08),
        LoftStation(0.885, ankle_x, start_y - leg_len * 0.90, -0.05, 0.24, 0.29, 0.27, 0.10),
        LoftStation(0.945, ankle_x * 1.01, sole_y + 0.36 * foot_scale, 0.22 * foot_scale, 0.30 * foot_scale, 0.68 * foot_scale, 0.44 * foot_scale, 0.20),
        LoftStation(0.985, ankle_x * 1.02, sole_y + 0.10, 0.40 * foot_scale, 0.33 * foot_scale, 0.72 * foot_scale, 0.46 * foot_scale, 0.26),
        LoftStation(1.00, ankle_x * 1.02, sole_y, 0.36 * foot_scale, 0.22 * foot_scale, 0.48 * foot_scale, 0.28 * foot_scale, 0.20),
    ]

    def deform(x: float, y: float, z: float, t: float, cos_t: float, sin_t: float) -> Tuple[float, float, float]:
        dx = 0.0
        dz = 0.0
        is_outer = sign(sin_t) == side

        if is_outer and 0.12 < t < 0.42:
            dx += side * (0.02 + muscle * 0.058) * gauss(t - 0.25, 0.10) * smoothstep(0.35, 0.95, abs(sin_t))
        if not is_outer and 0.32 < t < 0.48:
            dz += (0.032 + muscle * 0.068) * gauss(t - 0.415, 0.044) * smoothstep(0.05, 0.65, cos_t)
            dx -= side * (0.014 + muscle * 0.03) * gauss(t - 0.415, 0.044) * smoothstep(0.2, 0.85, abs(sin_t))

        dz += (0.018 + muscle * 0.055) * gauss(t - 0.26, 0.11) * smoothstep(0.55, 0.98, cos_t)
        if is_outer and 0.18 < t < 0.46:
            it_groove = gauss(cos_t, 0.28) * gauss(t - 0.33, 0.11)
            dx -= side * (0.012 + muscle * 0.034) * it_groove

        ham_back = smoothstep(-0.2, -0.82, cos_t)
        ham_bell = gauss(t - 0.28, 0.12) * ham_back
        dz -= (0.018 + muscle * 0.052) * ham_bell * smoothstep(0.15, 0.68, abs(sin_t))
        pop_hollow = gauss(t - 0.505, 0.032) * smoothstep(-0.6, -0.98, cos_t)
        dz += 0.042 * pop_hollow

        patella = gauss(t - 0.508, 0.024) * smoothstep(0.62, 0.98, cos_t)
        dz += 0.044 * patella
        knee_dimple = gauss(t - 0.508, 0.022) * gauss(abs(sin_t) - 0.48, 0.16) * smoothstep(0.3, 0.9, cos_t)
        dz -= 0.022 * knee_dimple

        shin_span = smoothstep(0.54, 0.62, t) * smoothstep(0.90, 0.80, t)
        shin_crest = shin_span * smoothstep(0.68, 0.98, cos_t) * (0.35 if is_outer else 1.0)
        dz += 0.028 * shin_crest
        if is_outer:
            dx += side * (0.015 + muscle * 0.032) * gauss(t - 0.66, 0.08) * smoothstep(0.2, 0.85, abs(sin_t))

        calf_back = smoothstep(-0.18, -0.84, cos_t)
        gastro_peak = 0.620 if is_outer else 0.648
        gastro_amp = 0.045 if is_outer else 0.068
        dz -= (0.024 + muscle * gastro_amp) * gauss(t - gastro_peak, 0.052) * calf_back * smoothstep(0.14, 0.68, abs(sin_t))
        calf_split = gauss(t - 0.625, 0.058) * smoothstep(-0.78, -0.99, cos_t)
        dz += (0.014 + muscle * 0.038) * calf_split

        achilles_cord = gauss(t - 0.845, 0.052) * smoothstep(-0.80, -0.99, cos_t)
        achilles_hollow = gauss(t - 0.855, 0.045) * gauss(abs(sin_t) - 0.44, 0.16) * smoothstep(-0.2, -0.85, cos_t)
        dz -= 0.026 * achilles_cord
        dz += 0.032 * achilles_hollow

        ankle_y = 0.892 if is_outer else 0.876
        malleolus = gauss(t - ankle_y, 0.018) * smoothstep(0.55, 0.95, abs(sin_t))
        dx += sign(sin_t) * 0.036 * malleolus

        if not is_outer and 0.95 < t < 0.995:
            dx -= side * 0.038 * gauss(t - 0.972, 0.014) * smoothstep(0.1, 0.8, abs(sin_t))

        return x + dx, y, z + dz

    leg_tube = _loft_tube_geometry(stations, radial_segs, vertical_segs, True, deform)
    parts: List[MeshData] = [leg_tube]
    d_segs = max(8, round(radial_segs * 0.42))
    foot_center_x = ankle_x * 1.02
    ball_z = 0.40 * foot_scale + 0.66 * foot_scale

    toe_specs = [
        (-0.20, 0.36, 0.095),
        (-0.06, 0.34, 0.068),
        (0.06, 0.29, 0.062),
        (0.17, 0.24, 0.056),
        (0.27, 0.19, 0.048),
    ]
    for x_off, length_f, r_f in toe_specs:
        tx = foot_center_x + x_off * foot_scale * side
        length = length_f * foot_scale
        r = r_f * foot_scale
        pts = [
            (tx, sole_y + r * 0.92, ball_z - 0.10 * foot_scale),
            (tx, sole_y + r * 0.88, ball_z + length * 0.45),
            (tx, sole_y + r * 0.72, ball_z + length * 0.85),
            (tx, sole_y + r * 0.56, ball_z + length),
        ]
        parts.append(_build_digit_geometry(pts, [r * 0.96, r * 0.90, r * 0.78, r * 0.45], d_segs, 0.85, 0.95))

    return merge_meshes(parts), sole_y


def build_character_body(
    face: Dict[str, float],
    body: Dict[str, float],
    neck_joint: NeckJointLike | AttachmentPoint,
    resolution: str = "medium",
) -> GeneratedBodyData:
    neck_joint = _normalize_neck_joint(neck_joint)
    segs = get_resolution_segments(resolution)
    torso, shoulder_x, shoulder_y, hip_y, pelvis_bottom_y, hip_w = _build_torso(
        face, body, neck_joint, segs["bodyRadial"], segs["bodyVertical"]
    )
    left_arm = _build_arm(face, body, -1, shoulder_x, shoulder_y, segs["limbRadial"], segs["limbVertical"])
    right_arm = _build_arm(face, body, 1, shoulder_x, shoulder_y, segs["limbRadial"], segs["limbVertical"])
    left_leg, sole_y = _build_leg(face, body, -1, hip_y, pelvis_bottom_y, hip_w, segs["limbRadial"], segs["limbVertical"])
    right_leg, _ = _build_leg(face, body, 1, hip_y, pelvis_bottom_y, hip_w, segs["limbRadial"], segs["limbVertical"])

    total_verts = (
        torso.vertex_count
        + left_arm.vertex_count
        + right_arm.vertex_count
        + left_leg.vertex_count
        + right_leg.vertex_count
    )
    total_tris = (
        torso.triangle_count
        + left_arm.triangle_count
        + right_arm.triangle_count
        + left_leg.triangle_count
        + right_leg.triangle_count
    )

    return GeneratedBodyData(
        torso=torso,
        left_arm=left_arm,
        right_arm=right_arm,
        left_leg=left_leg,
        right_leg=right_leg,
        sole_y=sole_y,
        top_y=neck_joint.y,
        vertex_count=total_verts,
        triangle_count=total_tris,
    )
