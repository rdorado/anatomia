"""Human head, bust, ear, eyebrow, and eyelash component plugin.

Consumes validated YAML data (`anatomy.yaml`, `profiles.yaml`) and declarative
derived metrics while preserving the exact procedural deformation algorithms
and emitting a neutral `neck_base` AttachmentPoint.
"""

from __future__ import annotations

import math
from array import array
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Tuple

from ...core.math_utils import (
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
from ...core.mesh import MeshData
from ...models.attachments import AttachmentPoint, make_neck_base_attachment
from ...models.base import ComponentOutput, ComponentPlugin, GenerationOptions
from ...schemas.model_schema import ModelDefinition
from .metrics import compute_head_metrics

_PI = math.pi
_TWO_PI = math.pi * 2.0


@dataclass
class ProfileStation:
    s: float
    y: float
    rx: float
    zFront: float
    zBack: float
    zCenter: float
    faceFlat: float
    backFullness: float


def _sample_station(stations: List[ProfileStation], s: float) -> ProfileStation:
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
    return ProfileStation(
        s=sc,
        y=catmull_rom(s0.y, s1.y, s2.y, s3.y, t),
        rx=max(0.001, catmull_rom(s0.rx, s1.rx, s2.rx, s3.rx, t)),
        zFront=max(0.001, catmull_rom(s0.zFront, s1.zFront, s2.zFront, s3.zFront, t)),
        zBack=max(0.001, catmull_rom(s0.zBack, s1.zBack, s2.zBack, s3.zBack, t)),
        zCenter=catmull_rom(s0.zCenter, s1.zCenter, s2.zCenter, s3.zCenter, t),
        faceFlat=clamp(catmull_rom(s0.faceFlat, s1.faceFlat, s2.faceFlat, s3.faceFlat, t), 0.0, 0.5),
        backFullness=clamp(catmull_rom(s0.backFullness, s1.backFullness, s2.backFullness, s3.backFullness, t), 0.0, 0.5),
    )


def _evaluate_cross_section(st: ProfileStation, theta: float) -> Tuple[float, float]:
    sin_t = math.sin(theta)
    cos_t = math.cos(theta)
    if cos_t >= 0.0:
        p = 1.0 - st.faceFlat * 0.28
        rx = st.rx * (max(0.0, abs(sin_t)) ** p) * sign(sin_t)
        rz = st.zFront * (max(0.0, cos_t) ** p)
        return rx, st.zCenter + rz
    else:
        p = 1.0 - st.backFullness * 0.22
        rx = st.rx * (max(0.0, abs(sin_t)) ** p) * sign(sin_t)
        rz = st.zBack * (max(0.0, -cos_t) ** p)
        return rx, st.zCenter - rz


def _find_front_surface_at(stations: List[ProfileStation], target_y: float, target_x: float) -> float:
    lo = 0.04
    hi = 0.64
    for _ in range(18):
        mid = (lo + hi) * 0.5
        if _sample_station(stations, mid).y > target_y:
            lo = mid
        else:
            hi = mid
    st = _sample_station(stations, (lo + hi) * 0.5)
    nx = clamp(abs(target_x) / max(0.1, st.rx), 0.0, 0.99)
    p = 1.0 - st.faceFlat * 0.28
    sin_t = nx ** (1.0 / p)
    cos_t = math.sqrt(max(0.0, 1.0 - sin_t * sin_t))
    return st.zCenter + st.zFront * (cos_t ** p)


def _find_side_surface_x_at(stations: List[ProfileStation], target_y: float, target_z: float) -> float:
    lo = 0.04
    hi = 0.66
    for _ in range(18):
        mid = (lo + hi) * 0.5
        if _sample_station(stations, mid).y > target_y:
            lo = mid
        else:
            hi = mid
    st = _sample_station(stations, (lo + hi) * 0.5)
    dz = target_z - st.zCenter
    if dz >= 0.0:
        nz = clamp(dz / max(0.1, st.zFront), 0.0, 0.98)
        p = 1.0 - st.faceFlat * 0.28
        cos_t = nz ** (1.0 / p)
        sin_t = math.sqrt(max(0.0, 1.0 - cos_t * cos_t))
        return st.rx * (sin_t ** p)
    else:
        nz = clamp(-dz / max(0.1, st.zBack), 0.0, 0.98)
        p = 1.0 - st.backFullness * 0.22
        cos_t = nz ** (1.0 / p)
        sin_t = math.sqrt(max(0.0, 1.0 - cos_t * cos_t))
        return st.rx * (sin_t ** p)


def _build_profile_stations(m: Dict[str, float], head_prof: Dict[str, Any]) -> List[ProfileStation]:
    sx = m["headSX"]
    sy = m["headSY"]
    sz = m["headSZ"]
    jaw_ref = float(head_prof.get("jawBaseRefWidth", 0.57))
    chin_ref = float(head_prof.get("chinBaseRefWidth", 0.175))
    jaw_ratio = m["jawHalfWidth"] / (jaw_ref * sx)
    chin_z_front = (0.745 + m["chinProj"]) * sz
    neck_top_y = m["chinY"] - float(head_prof.get("chinToNeckTopOffset", 0.145))
    neck_bottom_y = neck_top_y - m["neckLength"]
    bust_bottom_y = neck_bottom_y - float(head_prof.get("bustDropHeight", 0.44))

    y_lookup = {
        "crownY": m["crownY"],
        "hairlineY": m["hairlineY"],
        "browY": m["browY"],
        "eyeY": m["eyeY"],
        "cheekY": m["cheekY"],
        "mouthY": m["mouthY"],
        "chinY": m["chinY"],
        "neckTopY": neck_top_y,
        "neckBottomY": neck_bottom_y,
        "bustBottomY": bust_bottom_y,
    }

    stations: List[ProfileStation] = []
    for raw in head_prof["stations"]:
        s = float(raw["s"])
        if "y" in raw:
            y_val = y_lookup[raw["y"]]
        elif "yOff" in raw:
            off = float(raw["yOff"])
            if s < 0.1:
                y_val = m["crownY"] + off * sy
            elif s < 0.2:
                y_val = m["hairlineY"] + off
            elif s < 0.62:
                y_val = m["chinY"] + off
            else:
                y_val = neck_top_y + off
        elif "yScale" in raw:
            y_val = float(raw["yScale"]) * sy
        elif "yLerp" in raw:
            t = float(raw["yLerp"])
            if s < 0.8:
                y_val = lerp(neck_top_y, neck_bottom_y, t)
            else:
                y_val = lerp(neck_bottom_y, bust_bottom_y, t)
        else:
            y_val = 0.0

        if raw.get("scaleAbs"):
            rx_val = float(raw["rx"])
            zf_val = float(raw["zFront"])
            zb_val = float(raw["zBack"])
            zc_val = float(raw["zCenter"]) * sz
        else:
            if "rxNeck" in raw:
                rx_val = m["neckWidth"] * float(raw["rxNeck"])
            elif "rxShoulder" in raw:
                rx_val = m["shoulderWidth"] * float(raw["rxShoulder"])
            elif "jawLerp" in raw:
                base_rx = float(raw["rx"]) * sx * lerp(1.0, jaw_ratio, float(raw["jawLerp"]))
                if "chinAdd" in raw:
                    base_rx += (m["chinHalfWidth"] - chin_ref) * float(raw["chinAdd"])
                rx_val = clamp(base_rx, float(raw["rxMin"]), float(raw["rxMax"]))
            elif "chinAdd" in raw:
                rx_val = clamp(
                    float(raw["rx"]) * sx + (m["chinHalfWidth"] - chin_ref) * float(raw["chinAdd"]),
                    float(raw["rxMin"]),
                    float(raw["rxMax"]),
                )
            else:
                rx_val = float(raw["rx"]) * sx

            if "zFrontNeck" in raw:
                zf_val = m["neckDepth"] * float(raw["zFrontNeck"])
            elif "zFrontAbs" in raw:
                zf_val = float(raw["zFrontAbs"])
            elif "zFrontRatio" in raw:
                zf_val = chin_z_front * float(raw["zFrontRatio"])
            elif raw.get("zFront") == "chinZFront":
                zf_val = chin_z_front
            else:
                zf_val = float(raw["zFront"]) * sz

            if "zBackNeck" in raw:
                zb_val = m["neckDepth"] * float(raw["zBackNeck"])
            elif "zBackAbs" in raw:
                zb_val = float(raw["zBackAbs"])
            else:
                zb_val = float(raw["zBack"]) * sz

            if "zCenterAbs" in raw:
                zc_val = float(raw["zCenterAbs"])
            else:
                zc_val = float(raw["zCenter"]) * sz

        stations.append(
            ProfileStation(
                s=s,
                y=y_val,
                rx=rx_val,
                zFront=zf_val,
                zBack=zb_val,
                zCenter=zc_val,
                faceFlat=float(raw["faceFlat"]),
                backFullness=float(raw["backFullness"]),
            )
        )
    return stations


def _build_eyebrow_geometry(
    m: Dict[str, float],
    cfg: Dict[str, Any],
    side: int,
    y_offset: float,
    sample_z: Callable[[float, float, float], float],
) -> MeshData:
    strand_count = int(cfg["strandCount"])
    seg_len = int(cfg["segLen"])
    verts: List[float] = []
    uvs: List[float] = []
    indices: List[int] = []

    half_len = float(cfg["baseHalfLen"]) + m["browLength"] * float(cfg["lengthGain"]) + m["g"] * float(cfg["genderLenGain"])
    inner_x = max(float(cfg["minInnerX"]), m["eyeX"] - float(cfg["innerOffsetFromEye"]))
    outer_x = inner_x + half_len * float(cfg["outerSpanScale"])
    base_thick_y = float(cfg["baseThickY"]) + m["browThickness"] * float(cfg["thickGain"]) + m["g"] * float(cfg["genderThickGain"])
    arch_height = float(cfg["archBase"]) + m["browArch"] * float(cfg["archGain"]) + m["g"] * float(cfg["genderArchGain"])
    slope_delta = m["browAngle"] * float(cfg["slopeGain"])
    tuft_width_base = float(cfg["tuftWidthBase"]) + m["browThickness"] * float(cfg["tuftWidthGain"])

    def get_brow_center_y(u: float) -> float:
        arch_bell = math.sin((u ** 0.85) * _PI)
        peak_shift = gauss(u - 0.65, 0.25) * 0.45 + arch_bell * 0.55
        return m["browY"] + 0.016 + arch_height * peak_shift + slope_delta * (0.5 - u) - 0.024 * (u ** 2.2)

    for i in range(strand_count):
        r0 = hash01(i * 3.17 + 1.1)
        r1 = hash01(i * 7.31 + 2.3)
        r2 = hash01(i * 11.43 + 4.7)

        u = clamp((i + (r0 - 0.5) * 0.65) / (strand_count - 1), 0.0, 0.99)
        head_round = smoothstep(0.0, 0.16, u)
        tail_taper = clamp(1.0 - (u - 0.42) / 0.58, 0.0, 1.0) ** 0.78
        band_env = lerp(0.58, 1.0, head_round) if u < 0.42 else lerp(1.0, 0.14, 1.0 - tail_taper)

        abs_x0 = lerp(inner_x, outer_x, u)
        row_jitter = (r1 - 0.5) * 1.18 * base_thick_y * band_env
        cy0 = get_brow_center_y(u) + row_jitter

        local_slope = (
            get_brow_center_y(min(1.0, u + 0.04)) - get_brow_center_y(max(0.0, u - 0.04))
        ) / max(0.01, (outer_x - inner_x) * 0.08)
        flow_up = lerp(0.88, 0.05, smoothstep(0.0, 0.36, u)) - smoothstep(0.58, 1.0, u) * 0.25
        strand_len = (0.040 + m["browThickness"] * 0.022) * lerp(0.72, 1.08, r2) * lerp(0.58, 1.0, band_env)

        dx = lerp(0.45, 0.98, smoothstep(0.0, 0.32, u))
        dy = flow_up * 0.68 + local_slope * 0.62 + (r0 - 0.5) * 0.22
        d_len = math.hypot(dx, dy) or 1.0
        dx /= d_len
        dy /= d_len

        px = -dy
        py = dx
        base_v = len(verts) // 3
        half_w0 = tuft_width_base * lerp(0.78, 1.16, r2) * lerp(0.65, 1.0, band_env)

        for s in range(seg_len + 1):
            f = s / seg_len
            sx_abs = abs_x0 + dx * strand_len * f
            sy = cy0 + dy * strand_len * f - 0.004 * f * f
            theta_hint = math.asin(clamp(sx_abs / (0.72 * m["headSX"]), -0.95, 0.95))
            surf_z = sample_z(sx_abs, sy, theta_hint)
            z_lift = surf_z + lerp(-0.003, 0.013 + m["browThickness"] * 0.005, math.sin(f * _PI * 0.62))
            w = half_w0 * (1.0 - f * 0.88)

            x_l = (sx_abs - px * w) * side
            y_l = sy - py * w + y_offset
            x_r = (sx_abs + px * w) * side
            y_r = sy + py * w + y_offset

            verts.extend((x_l, y_l, z_lift, x_r, y_r, z_lift))
            uvs.extend((u, f, u, f))

            if s < seg_len:
                a = base_v + s * 2
                b = a + 1
                c = a + 2
                d = a + 3
                if side == 1:
                    indices.extend((a, b, c, b, d, c))
                else:
                    indices.extend((a, c, b, b, c, d))

    return MeshData(positions=array("f", verts), uvs=array("f", uvs), indices=array("I", indices)).finalize()


def _build_eyelash_geometry(
    m: Dict[str, float],
    cfg: Dict[str, Any],
    eye_center_z: float,
    side: int,
    y_offset: float,
) -> MeshData:
    verts: List[float] = []
    uvs: List[float] = []
    indices: List[int] = []

    eye_half_w = m["eyeRadius"] * float(cfg["eyeHalfWRatio"])
    cos_e = math.cos(m["eyeTiltRad"])
    sin_e = math.sin(m["eyeTiltRad"])
    lash_len = float(cfg["baseLen"]) + m["lashLength"] * float(cfg["lenGain"])
    base_thick = float(cfg["baseThick"]) + m["lashDensity"] * float(cfg["thickGain"])
    curl_up = float(cfg["baseCurl"]) + m["lashCurl"] * float(cfg["curlGain"])
    seg_len = int(cfg["segLen"])

    def add_lash_row(count: int, is_upper: bool) -> None:
        for i in range(count):
            r0 = hash01(i * 5.13 + (1.7 if is_upper else 9.3))
            r1 = hash01(i * 8.71 + (3.1 if is_upper else 4.2))
            t = lerp(0.08, 0.96, (i + (r0 - 0.5) * 0.35) / max(1, count - 1))
            u_eye = t * 2.0 - 1.0
            abs_u = abs(u_eye)
            env = (max(0.0, 1.0 - u_eye * u_eye) ** 0.70) if abs_u < 1.0 else 0.0

            upper_arch = 1.08 - 0.14 * u_eye + 0.08 * gauss(u_eye + 0.18, 0.42)
            lower_arch = 0.76 + 0.12 * u_eye + 0.06 * gauss(u_eye - 0.22, 0.44)

            edx = u_eye * eye_half_w
            edy = m["eyeOpenness"] * env * upper_arch + 0.005 if is_upper else -m["eyeOpenness"] * env * lower_arch - 0.004

            raw_dx = edx * cos_e - edy * sin_e
            raw_dy = edx * sin_e + edy * cos_e
            root_x = (m["eyeX"] + raw_dx) * side
            root_y = m["eyeY"] + raw_dy

            r_lid = m["eyeRadius"] * 1.125
            d2 = min(r_lid * r_lid * 0.92, raw_dx * raw_dx + raw_dy * raw_dy)
            root_z = eye_center_z + math.sqrt(max(0.0001, r_lid * r_lid - d2)) + 0.004

            wing_boost = (
                lerp(0.45, 1.25, smoothstep(0.05, 0.85, t)) * smoothstep(1.02, 0.88, t)
                if is_upper
                else 0.42 * env
            )
            length = lash_len * (wing_boost if is_upper else 0.40 * env) * lerp(0.76, 1.16, r1)
            fan_out_x = (u_eye * 0.018 + (r0 - 0.5) * 0.006) * side * (1.0 if is_upper else 0.45)
            half_w0 = base_thick * (1.0 if is_upper else 0.56) * lerp(0.8, 1.2, r1)

            base_v = len(verts) // 3
            for s in range(seg_len + 1):
                f = s / seg_len
                w = half_w0 * (1.0 - f * 0.90)
                z_fwd = math.sin(f * _PI * 0.65) * length
                y_curl = f * f * curl_up * wing_boost + f * 0.006 if is_upper else -f * (length * 0.52 + 0.005)
                x = root_x + fan_out_x * (f ** 1.15)
                y = root_y + y_curl + y_offset
                z = root_z + z_fwd

                verts.extend((x - w, y, z, x + w, y, z))
                uvs.extend((t, f, t, f))
                if s < seg_len:
                    a = base_v + s * 2
                    indices.extend((a, a + 1, a + 2, a + 1, a + 3, a + 2))

    add_lash_row(int(cfg["upperCount"]), True)
    add_lash_row(int(cfg["lowerCount"]), False)
    return MeshData(positions=array("f", verts), uvs=array("f", uvs), indices=array("I", indices)).finalize()


def _build_ear_geometry(
    stations: List[ProfileStation],
    m: Dict[str, float],
    cfg: Dict[str, Any],
    side: int,
    y_offset: float,
    seg_u: int,
    seg_v: int,
) -> MeshData:
    vert_count = (seg_v + 1) * (seg_u + 1)
    positions = [0.0] * (vert_count * 3)
    uvs = [0.0] * (vert_count * 2)
    colors = [0.0] * (vert_count * 3)

    ear_h = m["earHeight"] * 0.5
    ear_w = m["earWidth"]
    ear_thick = float(cfg["thickBase"]) * (ear_h / float(cfg["thickRefHalfHeight"]))
    flare = m["earFlare"]
    lobe_scale = m["earLobeScale"]
    point_amt = m["earPoint"]
    rake = float(cfg["rake"])
    point_y_gain = float(cfg["pointYGain"])
    point_z_gain = float(cfg["pointZGain"])
    helix_gain = float(cfg["helixGain"])
    scapha_gain = float(cfg["scaphaGain"])
    anti_helix_gain = float(cfg["antiHelixGain"])
    concha_gain = float(cfg["conchaGain"])
    tragus_gain = float(cfg["tragusGain"])
    anti_tragus_gain = float(cfg["antiTragusGain"])
    lobe_gain = float(cfg["lobeGain"])
    root_inset = float(cfg["rootInset"])

    sin_f = math.sin(flare)
    cos_f = math.cos(flare)
    sin_r = math.sin(rake)
    cos_r = math.cos(rake)
    attach_z = m["earCenterZ"] + float(cfg["attachZOffset"])

    for iv in range(seg_v + 1):
        v = iv / seg_v
        phi = v * _TWO_PI
        sin_p = math.sin(phi)
        cos_p = math.cos(phi)

        is_top = clamp(sin_p, 0.0, 1.0)
        is_bot = clamp(-sin_p, 0.0, 1.0)
        is_rear = clamp(cos_p, 0.0, 1.0)

        width_profile = lerp(0.72, 1.12, smoothstep(-0.65, 0.72, sin_p))
        contour_z = -ear_w * (0.5 + 0.5 * cos_p) * width_profile
        contour_y = ear_h * sin_p * (1.0 - is_bot * (0.12 - 0.12 * lobe_scale))

        contour_z += 0.032 * is_bot * (1.0 - is_rear * 0.5)
        contour_y -= 0.025 * is_bot * (lobe_scale - 0.5)

        if point_amt > 0.001:
            point_dir = clamp(is_top * 0.62 + is_rear * 0.78 - 0.08, 0.0, 1.0) ** 2.8
            contour_y += point_amt * point_y_gain * point_dir
            contour_z += point_amt * point_z_gain * point_dir

        for iu in range(seg_u + 1):
            u = iu / seg_u
            alpha = u * _PI
            radial = math.sin(alpha)
            face_sign = math.cos(alpha)

            ly_base = contour_y * radial
            lz_base = lerp(-ear_w * 0.42, contour_z, radial)
            lx = ear_thick * face_sign * (radial ** 0.35)

            if face_sign > 0.0:
                w = face_sign
                helix = (
                    gauss(radial - 0.88, 0.10)
                    * smoothstep(-0.35, 0.3, cos_p * 0.85 + sin_p * 0.65)
                    * smoothstep(1.0, 0.88, radial)
                )
                lx += helix_gain * helix * w
                scapha = gauss(radial - 0.68, 0.10) * smoothstep(-0.25, 0.4, cos_p + sin_p * 0.6)
                lx += scapha_gain * scapha * w
                anti_helix = gauss(radial - 0.48, 0.085) * smoothstep(-0.4, 0.4, cos_p * 0.85 + sin_p * 0.45)
                lx += anti_helix_gain * anti_helix * w
                concha = gauss2(lz_base + ear_w * 0.36, ly_base + 0.025, ear_w * 0.25, ear_h * 0.32)
                lx += concha_gain * concha * w
                tragus = gauss2(lz_base + ear_w * 0.08, ly_base + 0.03, ear_w * 0.12, ear_h * 0.15)
                lx += tragus_gain * tragus * w
                anti_tragus = gauss2(lz_base + ear_w * 0.26, ly_base + ear_h * 0.28, ear_w * 0.11, ear_h * 0.12)
                lx += anti_tragus_gain * anti_tragus * w
                lobe = gauss2(lz_base + ear_w * 0.34, ly_base + ear_h * 0.62, ear_w * 0.26, ear_h * 0.30 * lobe_scale)
                lx += lobe_gain * lobe * w
            else:
                lx -= 0.015 * (1.0 - radial * radial)

            r_y = ly_base * cos_r - lz_base * sin_r
            r_z = ly_base * sin_r + lz_base * cos_r
            wy = m["earCenterY"] + r_y
            wz = m["earCenterZ"] + r_z

            flare_out = max(0.0, -r_z) * sin_f + 0.028 * radial
            rot_x = lx * cos_f + flare_out

            skull_x_anchor = _find_side_surface_x_at(stations, wy, attach_z)
            skull_x_vertex = _find_side_surface_x_at(stations, wy, wz)
            root_x = max(skull_x_anchor, skull_x_vertex) - root_inset
            wx = (root_x + rot_x) * side

            rim_warm = clamp(radial * 0.6 - 0.2, 0.0, 1.0)
            concha_ao = (
                gauss2(lz_base + ear_w * 0.36, ly_base + 0.025, ear_w * 0.25, ear_h * 0.32) * 0.28
                if face_sign > 0.0
                else 0.09
            )

            idx = iv * (seg_u + 1) + iu
            p3 = idx * 3
            p2 = idx * 2
            positions[p3] = wx
            positions[p3 + 1] = wy + y_offset
            positions[p3 + 2] = wz
            uvs[p2] = u
            uvs[p2 + 1] = v
            colors[p3] = clamp(0.98 + rim_warm * 0.04 - concha_ao * 0.72, 0.0, 1.0)
            colors[p3 + 1] = clamp(0.92 - rim_warm * 0.04 - concha_ao * 0.94, 0.0, 1.0)
            colors[p3 + 2] = clamp(0.89 - rim_warm * 0.04 - concha_ao * 0.96, 0.0, 1.0)

    indices = array("I")
    for iv in range(seg_v):
        row = iv * (seg_u + 1)
        for iu in range(seg_u):
            a = row + iu
            b = a + seg_u + 1
            c = b + 1
            d = a + 1
            if side == 1:
                indices.extend((a, d, b, b, d, c))
            else:
                indices.extend((a, b, d, b, c, d))

    return MeshData(
        positions=array("f", positions),
        uvs=array("f", uvs),
        colors=array("f", colors),
        indices=indices,
    ).finalize()


class HumanHeadPlugin(ComponentPlugin):
    plugin_id = "human.head"

    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, AttachmentPoint],
    ) -> ComponentOutput:
        segs = model.resolutions[options.resolution]
        head_prof = model.profiles["head"]
        sculpt = model.anatomy["headSculpt"]
        m = compute_head_metrics(model, parameters)
        stations = _build_profile_stations(m, head_prof)

        sr, sg, sb = hex_to_linear_rgb(options.skin_tone_hex)
        lr, lg, lb = hex_to_linear_rgb(options.lip_color_hex)
        lip_mul_r = clamp(lr / max(0.08, sr), 0.12, 1.85)
        lip_mul_g = clamp(lg / max(0.08, sg), 0.06, 1.65)
        lip_mul_b = clamp(lb / max(0.08, sb), 0.06, 1.65)
        lip_strength = clamp(options.lip_intensity, 0.0, 1.0)

        radial_segs = segs["radial"]
        vertical_segs = segs["vertical"]

        eye_surf_z = _find_front_surface_at(stations, m["eyeY"], m["eyeX"])
        eye_center_z = eye_surf_z - m["eyeDepth"] - m["eyeRadius"] * float(sculpt["eyeDepthCenterOffset"])
        left_eye_pos = (-m["eyeX"], m["eyeY"], eye_center_z)
        right_eye_pos = (m["eyeX"], m["eyeY"], eye_center_z)

        trim_for_full_body = options.include_body
        y_offset = float(head_prof.get("yOffset", 0.20))
        max_s = float(head_prof.get("fullBodyTrimS", 0.83)) if trim_for_full_body else 1.0
        bust_bottom_y = _sample_station(stations, max_s).y

        neck_idx = int(head_prof.get("neckJointStationIndex", 12))
        neck_st = stations[neck_idx]
        neck_attachment = make_neck_base_attachment(
            y=neck_st.y + y_offset,
            rx=neck_st.rx,
            rz_front=neck_st.zFront,
            rz_back=neck_st.zBack,
            z_center=neck_st.zCenter,
            space="world",
        )

        vert_count = (vertical_segs + 1) * (radial_segs + 1) + 1
        positions = [0.0] * (vert_count * 3)
        uvs = [0.0] * (vert_count * 2)
        colors = [0.0] * (vert_count * 3)

        _cos = math.cos
        _sin = math.sin
        _sqrt = math.sqrt
        _exp = math.exp
        _abs = abs
        _g = m["g"]
        _age = m["age"]
        _head_sx = m["headSX"]
        _crown_y = m["crownY"]
        _brow_y = m["browY"]
        _eye_y = m["eyeY"]
        _cheek_y = m["cheekY"]
        _nose_top_y = m["noseTopY"]
        _nose_tip_y = m["noseTipY"]
        _nose_base_y = m["noseBaseY"]
        _mouth_y = m["mouthY"]
        _chin_sulcus_y = m["chinSulcusY"]
        _chin_y = m["chinY"]
        _jaw_y = m["jawY"]
        _eye_x = m["eyeX"]
        _eye_r = m["eyeRadius"]
        _eye_open = m["eyeOpenness"]
        _eye_tilt = m["eyeTiltRad"]
        _eye_depth = m["eyeDepth"]
        _brow_ridge = m["browRidge"]
        _nose_w = m["noseWidth"]
        _nose_bridge = m["noseBridgeProj"]
        _nose_tip_proj = m["noseTipProj"]
        _nose_tip_sz = m["noseTipSize"]
        _nose_tip_ang = m["noseTipAngle"]
        _nose_bump = m["noseBump"]
        _nostril_flare = m["nostrilFlare"]
        _nostril_sz = m["nostrilSize"]
        _mouth_hw = m["mouthHalfWidth"]
        _mouth_curve = m["mouthCurve"]
        _upper_lip_t = m["upperLipThick"]
        _lower_lip_t = m["lowerLipThick"]
        _lip_full = m["lipFullness"]
        _cupid_bow = m["cupidBow"]
        _mouth_prot = m["mouthProtrusion"]
        _philtrum_d = m["philtrumDepth"]
        _fh_slope = m["foreheadSlope"]
        _cb_w = m["cheekboneWidth"]
        _cheek_full = m["cheekFullness"]
        _jaw_hw = m["jawHalfWidth"]
        _jaw_ang = m["jawAngle"]
        _chin_hw = m["chinHalfWidth"]
        _adams = m["adamsApple"]
        _collar = m["collarbone"]

        _brow_ao_scale = float(sculpt["browAoScale"])
        _orbit_recess_base = float(sculpt["orbitRecessBase"])
        _orbit_recess_gain = float(sculpt["orbitRecessDepthGain"])
        _orbit_ao_scale = float(sculpt["orbitAoScale"])
        _nasion_d = float(sculpt["nasionDepth"])
        _tip_bulb_base = float(sculpt["noseTipBulbBase"])
        _tip_bulb_gain = float(sculpt["noseTipBulbSizeGain"])
        _ala_z = float(sculpt["alaBulbZ"])
        _ala_x = float(sculpt["alaBulbX"])
        _nost_depth = float(sculpt["nostrilHoleDepth"])
        _lip_scale_gain = float(sculpt["lipScaleFullnessGain"])
        _lip_scale_base = float(sculpt["lipScaleBase"])
        _upper_dome_sc = float(sculpt["upperLipDomeScale"])
        _lower_dome_sc = float(sculpt["lowerLipDomeScale"])
        _seam_depth = float(sculpt["lipSeamDepth"])
        _adams_depth = float(sculpt["adamsAppleDepth"])
        _clav_ridge_base = float(sculpt["clavRidgeBase"])
        _clav_ridge_gain = float(sculpt["clavRidgeGain"])
        _clav_hollow_base = float(sculpt["clavHollowBase"])
        _clav_hollow_gain = float(sculpt["clavHollowGain"])
        _notch_base = float(sculpt["notchBase"])
        _notch_gain = float(sculpt["notchGain"])

        cos_e = _cos(-_eye_tilt)
        sin_e = _sin(-_eye_tilt)
        eye_half_w = _eye_r * float(sculpt["eyeHalfWRatio"])
        r_lid = _eye_r * float(sculpt["lidRadiusRatio"])
        r_lid_sq = r_lid * r_lid
        nose_span = max(0.18, _nose_top_y - _nose_tip_y)
        larynx_y = lerp(stations[10].y, stations[neck_idx].y, float(sculpt["larynxLerp"]))
        neck_bot_y = stations[neck_idx].y
        focus_t = float(head_prof.get("focusTFullBody" if trim_for_full_body else "focusTBust", 0.39))

        def evaluate_brow_surface_z(x_in: float, y_in: float, theta_hint: float = 0.0) -> float:
            z_base = _find_front_surface_at(stations, y_in, x_in)
            abs_x = _abs(x_in)
            front_mask = smoothstep(-0.08, 0.42, _cos(theta_hint))
            z = z_base
            bx = abs_x - _eye_x
            brow_curve_y = _brow_y + 0.022 * gauss(bx - 0.025, 0.125) - 0.028 * (clamp(bx / 0.22, 0.0, 1.0) ** 2)
            brow_band = gauss(y_in - brow_curve_y, 0.058) * smoothstep(0.02, 0.085, abs_x) * smoothstep(0.60, 0.38, abs_x)
            glabella = gauss2(abs_x, y_in - (_brow_y - 0.015), 0.095, 0.062)
            z += (_brow_ridge * 0.88 + 0.032) * brow_band * front_mask
            z += (_brow_ridge * 0.45 + 0.018) * glabella * front_mask
            fh_prog = clamp((y_in - _brow_y) / max(0.2, _crown_y - _brow_y), 0.0, 1.0)
            z -= _fh_slope * fh_prog * smoothstep(_brow_y, _brow_y + 0.25, y_in)
            return z

        k = float(head_prof.get("radialWarpK", 0.50))
        u_table = []
        for iu in range(radial_segs + 1):
            u = iu / radial_segs
            u_signed = u * 2.0 - 1.0
            theta = (u_signed - (k * _sin(u_signed * _PI)) / _PI) * _PI
            cos_t = _cos(theta)
            sin_t = _sin(theta)
            front_mask = smoothstep(-0.08, 0.42, cos_t)
            side_mask = 1.0 - _abs(cos_t)
            back_mask = smoothstep(0.15, -0.45, cos_t)
            u_table.append((u, theta, cos_t, sin_t, front_mask, side_mask, back_mask))

        for iv in range(vertical_segs + 1):
            t = iv / vertical_segs
            warped_t = clamp(t - 0.052 * _sin((t - focus_t) * _TWO_PI) * gauss(t - focus_t, 0.28), 0.0, 1.0)
            s = warped_t * max_s
            st = _sample_station(stations, s)
            s_in_face_band = smoothstep(0.62, 0.54, s) * smoothstep(0.08, 0.17, s)
            row_offset = iv * (radial_segs + 1)
            bust_edge = smoothstep(0.86, 1.0, s) if (not trim_for_full_body and s > 0.86) else 0.0
            in_cranium = 0.06 < s < 0.64
            in_neck = s > 0.61
            nt_neck = clamp((s - 0.61) / 0.22, 0.0, 1.0) if in_neck else 0.0
            scm_x = lerp(0.32 * _head_sx, 0.072, nt_neck)
            scm_env = smoothstep(0.0, 0.14, nt_neck) * smoothstep(1.08, 0.85, nt_neck)
            fh_mask_s = smoothstep(0.28, 0.18, s) * smoothstep(0.07, 0.14, s)
            under_jaw_s = smoothstep(0.54, 0.61, s) * smoothstep(0.67, 0.60, s) * 0.18

            for iu, (u, theta, cos_t, sin_t, front_mask, side_mask, back_mask) in enumerate(u_table):
                x, z = _evaluate_cross_section(st, theta)
                y = st.y
                abs_x = _abs(x)

                if bust_edge > 0.0:
                    y += (0.11 * (sin_t * sin_t) - 0.04 * cos_t) * bust_edge

                face_mask = front_mask * s_in_face_band
                cr = 1.0
                cg = 0.96
                cb = 0.93

                if in_cranium:
                    fh_mask = fh_mask_s * front_mask
                    fh_prog = clamp((y - _brow_y) / max(0.2, _crown_y - _brow_y), 0.0, 1.0)
                    z -= _fh_slope * fh_prog * fh_mask
                    frontal_boss = gauss2(abs_x - 0.24 * _head_sx, y - (_brow_y + 0.34), 0.18, 0.15) * front_mask
                    z += 0.016 * frontal_boss

                    temple = gauss2(abs_x - 0.56 * _head_sx, y - (_eye_y + 0.20), 0.14, 0.17) * smoothstep(-0.15, 0.45, cos_t)
                    sx_dir = sign(x)
                    x -= sx_dir * 0.040 * temple
                    z -= 0.026 * temple

                    cheek = gauss2(abs_x - 0.44 * _head_sx, y - _cheek_y, 0.18, 0.12)
                    cheek_side = smoothstep(-0.18, 0.35, cos_t)
                    x += sx_dir * (_cb_w + 0.026) * cheek * cheek_side
                    z += (_cb_w * 0.44 + 0.032) * cheek * front_mask

                    buccal = gauss2(abs_x - 0.41 * _head_sx, y - (_mouth_y + 0.10), 0.15, 0.13)
                    buccal_base = -0.014 - max(0.0, _g) * 0.010 - _age * 0.012
                    x += sx_dir * (_cheek_full * 0.65 + buccal_base * 0.55) * buccal * cheek_side
                    z += (_cheek_full * 0.42 + buccal_base * 0.6) * buccal * front_mask

                    tear_trough = gauss2(abs_x - (_eye_x - 0.02), y - (_eye_y - 0.125), 0.125, 0.032) * smoothstep(0.05, 0.22, abs_x) * front_mask
                    z -= (0.010 + _age * 0.012) * tear_trough
                    cr -= tear_trough * 0.04
                    cg -= tear_trough * 0.065
                    cb -= tear_trough * 0.055

                    nl_dist = _abs(abs_x - (_nostril_flare + 0.058 + (_nose_base_y - y) * 0.46))
                    nl_mask = smoothstep(_nose_base_y + 0.04, _nose_base_y - 0.03, y) * smoothstep(_mouth_y - 0.11, _mouth_y + 0.02, y) * front_mask
                    nl_fold = gauss(nl_dist, 0.024) * nl_mask * (0.14 + _age * 0.65)
                    z -= 0.013 * nl_fold

                    gonial_mask = gauss2(abs_x - 0.53 * _head_sx, y - (_jaw_y + 0.025), 0.17, 0.15) * smoothstep(-0.35, 0.22, cos_t)
                    x += sx_dir * (0.022 + _jaw_ang * 0.068) * gonial_mask
                    z += (0.01 + _jaw_ang * 0.024) * gonial_mask * front_mask

                    jaw_line_y = lerp(_chin_y + 0.05, _jaw_y - 0.02, clamp(abs_x / max(0.25, _jaw_hw), 0.0, 1.0))
                    jaw_bone = (
                        gauss(y - jaw_line_y, 0.042)
                        * smoothstep(0.08, 0.22, abs_x)
                        * smoothstep(_jaw_hw * 1.12, _jaw_hw * 0.85, abs_x)
                        * smoothstep(-0.25, 0.30, cos_t)
                    )
                    z += 0.016 * jaw_bone * front_mask
                    x += sx_dir * 0.012 * jaw_bone * side_mask

                    chin_pad = gauss2(abs_x, y - (_chin_y + 0.085), _chin_hw + 0.07, 0.095) * front_mask
                    chin_square = gauss2(abs_x - _chin_hw * 0.78, y - (_chin_y + 0.085), 0.08, 0.075) * front_mask
                    z += (0.036 + _g * 0.014) * chin_pad
                    z += (_jaw_ang * 0.018 + max(0.0, _g) * 0.016) * chin_square

                    nuchal = gauss2(abs_x, y - (_jaw_y + 0.02), 0.28, 0.14) * back_mask
                    z += 0.032 * nuchal

                    under_jaw_ao = under_jaw_s * front_mask
                    cr -= under_jaw_ao * 0.78
                    cg -= under_jaw_ao * 0.94
                    cb -= under_jaw_ao

                if face_mask > 0.001:
                    bx = abs_x - _eye_x
                    brow_curve_y = _brow_y + 0.022 * gauss(bx - 0.025, 0.125) - 0.028 * (clamp(bx / 0.22, 0.0, 1.0) ** 2)
                    brow_band = gauss(y - brow_curve_y, 0.058) * smoothstep(0.02, 0.085, abs_x) * smoothstep(0.60, 0.38, abs_x)
                    glabella = gauss2(abs_x, y - (_brow_y - 0.015), 0.095, 0.062)
                    z += (_brow_ridge * 0.88 + 0.032) * brow_band * front_mask
                    z += (_brow_ridge * 0.45 + 0.018) * glabella * front_mask

                    brow_ao = brow_band * _brow_ao_scale * front_mask
                    cr -= brow_ao * 0.65
                    cg -= brow_ao * 0.8
                    cb -= brow_ao * 0.9

                    raw_dx = abs_x - _eye_x
                    raw_dy = y - _eye_y
                    edx = raw_dx * cos_e - raw_dy * sin_e
                    edy = raw_dx * sin_e + raw_dy * cos_e

                    orbit_recess = gauss2(edx * 0.88, edy + 0.006, 0.172, 0.118)
                    brow_socket_shadow = gauss2(edx * 0.95, edy - 0.055, 0.145, 0.055)
                    z -= (_orbit_recess_base + _eye_depth * _orbit_recess_gain) * orbit_recess * front_mask
                    z -= 0.016 * brow_socket_shadow * front_mask

                    u_eye = edx / eye_half_w
                    abs_u_eye = _abs(u_eye)

                    if abs_u_eye < 1.58 and _abs(edy) < _eye_r * 1.92:
                        env = (max(0.0, 1.0 - u_eye * u_eye) ** 0.70) if abs_u_eye < 1.0 else 0.0
                        upper_arch = 1.08 - 0.14 * u_eye + 0.08 * gauss(u_eye + 0.18, 0.42)
                        lower_arch = 0.76 + 0.12 * u_eye + 0.06 * gauss(u_eye - 0.22, 0.44)
                        upper_y = _eye_open * env * upper_arch
                        lower_y = -_eye_open * env * lower_arch

                        d2 = raw_dx * raw_dx + raw_dy * raw_dy
                        if d2 < r_lid_sq:
                            sphere_z = eye_center_z + _sqrt(r_lid_sq - d2)
                        else:
                            sphere_z = eye_center_z + r_lid * 0.15 * _exp(-(d2 - r_lid_sq) / (r_lid_sq * 0.85))

                        in_x = smoothstep(1.02, 0.87, abs_u_eye)
                        in_top = smoothstep(upper_y + 0.008, upper_y - 0.007, edy)
                        in_bot = smoothstep(lower_y - 0.008, lower_y + 0.007, edy)
                        aperture = in_x * in_top * in_bot

                        lid_zone = gauss2(u_eye * 0.76, edy / (_eye_r * 1.04), 0.80, 0.76)
                        outer_pad = smoothstep(-0.15, 0.85, u_eye) * 0.020
                        target_lid_z = sphere_z + 0.015 + outer_pad
                        z = lerp(z, max(z, target_lid_z), lid_zone * (1.0 - aperture) * 0.92)

                        socket_floor = eye_center_z + _eye_r * 0.14
                        z = lerp(z, min(z, socket_floor), aperture * 0.97)

                        upper_rim = gauss(edy - (upper_y + 0.010), 0.012) * smoothstep(1.08, 0.78, abs_u_eye)
                        lower_rim = gauss(edy - (lower_y - 0.008), 0.012) * smoothstep(1.06, 0.76, abs_u_eye)
                        z += (upper_rim * 0.024 + lower_rim * 0.017) * front_mask

                        crease = gauss(edy - (upper_y + 0.042), 0.012) * smoothstep(1.04, 0.25, abs_u_eye)
                        z -= 0.022 * crease * front_mask

                        lower_bag = gauss(edy - (lower_y - 0.036), 0.022) * smoothstep(0.95, 0.20, abs_u_eye)
                        z += 0.009 * lower_bag * front_mask

                        inner_corner = gauss2(u_eye + 0.98, edy + 0.004, 0.15, 0.12)
                        z -= 0.018 * inner_corner * front_mask

                        lid_ao = (aperture * 0.24 + crease * 0.085 + inner_corner * 0.11 + brow_socket_shadow * 0.06) * front_mask
                        cr -= lid_ao * 0.78
                        cg -= lid_ao * 0.94
                        cb -= lid_ao

                    orbit_ao = orbit_recess * _orbit_ao_scale * front_mask
                    cr -= orbit_ao * 0.65
                    cg -= orbit_ao * 0.85
                    cb -= orbit_ao * 0.90

                    nasion = gauss2(abs_x, y - (_nose_top_y + 0.024), 0.082, 0.050)
                    z -= _nasion_d * nasion * front_mask

                    nt = (_nose_top_y - y) / nose_span
                    if -0.22 < nt < 1.42:
                        ridge_env = smoothstep(-0.14, 0.14, nt) * smoothstep(1.22, 0.82, nt)
                        nt_c = clamp(nt, 0.0, 1.0)
                        bridge_sigma = lerp(_nose_w * 0.76, _nose_tip_sz * 0.88, nt_c ** 0.78)
                        bridge_profile = gauss(abs_x, bridge_sigma * 1.15) * 0.72 + gauss(abs_x, bridge_sigma * 0.42) * 0.28
                        ramp = lerp(_nose_bridge * 0.46, _nose_tip_proj, nt_c ** 0.86)
                        hump = _nose_bump * _sin(nt_c * _PI) * smoothstep(0.06, 0.28, nt)
                        z += (ramp + hump) * ridge_env * bridge_profile * front_mask

                        side_wall = gauss(abs_x - bridge_sigma * 1.45, 0.036) * ridge_env * smoothstep(0.12, 0.45, nt) * smoothstep(0.95, 0.65, nt)
                        z -= 0.012 * side_wall * front_mask

                        tip_y = _nose_tip_y + _nose_tip_ang * 0.65
                        tip_bulb = gauss2(abs_x, y - tip_y, _nose_tip_sz * 0.90, _nose_tip_sz * 0.80)
                        tip_twin = gauss2(abs_x - 0.022, y - (tip_y + 0.005), 0.026, 0.032)
                        z += (_tip_bulb_base + _nose_tip_sz * _tip_bulb_gain) * tip_bulb * front_mask
                        z += 0.010 * tip_twin * front_mask
                        y += _nose_tip_ang * 0.42 * tip_bulb * front_mask

                        ala_x = _nostril_flare * 1.12
                        ala_y = _nose_base_y + 0.046
                        ala_bulb = gauss2(abs_x - ala_x, y - ala_y, 0.056, 0.046)
                        z += _ala_z * ala_bulb * front_mask
                        x += sign(x) * _ala_x * ala_bulb * front_mask

                        ala_crease = gauss2(abs_x - (ala_x + 0.052), y - (ala_y + 0.012), 0.024, 0.052)
                        z -= 0.030 * ala_crease * front_mask

                        columella = gauss2(abs_x, y - (_nose_base_y + 0.008), 0.020, 0.044)
                        z += 0.048 * columella * front_mask
                        y -= 0.008 * columella * front_mask

                        nost_x = _nostril_flare * 0.57
                        nost_y = _nose_base_y - 0.010
                        nost_hole = gauss2((abs_x - nost_x) * 0.92 + (y - nost_y) * 0.35, y - nost_y, _nostril_sz * 0.88, _nostril_sz * 0.54)
                        z -= _nost_depth * nost_hole * front_mask
                        y += 0.016 * nost_hole * front_mask

                        tip_warm = clamp(tip_bulb * 0.9 + ala_bulb * 0.38, 0.0, 1.0) * front_mask
                        cr += tip_warm * 0.048
                        cg -= tip_warm * 0.036
                        cb -= tip_warm * 0.044

                        under_nose_ao = (
                            nost_hole * 0.42
                            + ala_crease * 0.14
                            + gauss2(abs_x, y - (_nose_base_y - 0.026), _nostril_flare + 0.04, 0.030) * 0.15
                        ) * front_mask
                        cr -= under_nose_ao * 0.72
                        cg -= under_nose_ao * 0.92
                        cb -= under_nose_ao * 0.96

                    barrel = gauss2(abs_x, y - (_mouth_y + 0.008), _mouth_hw + 0.17, 0.21)
                    z += (0.022 + _mouth_prot * 0.68) * barrel * front_mask

                    philtrum_span = smoothstep(_nose_base_y + 0.006, _nose_base_y - 0.032, y) * smoothstep(_mouth_y + _upper_lip_t * 0.65, _mouth_y + _upper_lip_t * 1.25, y)
                    philtrum_groove = gauss(abs_x, 0.024) * philtrum_span
                    philtrum_ridges = gauss(abs_x - 0.042, 0.019) * philtrum_span
                    z -= _philtrum_d * 0.85 * philtrum_groove * front_mask
                    z += _philtrum_d * 0.50 * philtrum_ridges * front_mask

                    um = abs_x / max(0.08, _mouth_hw)
                    if um < 1.42 and _abs(y - _mouth_y) < 0.24:
                        corner_lift = _mouth_curve * (clamp(um, 0.0, 1.08) ** 1.65)
                        seam_y = _mouth_y + corner_lift - 0.0055 * gauss(um, 0.28) + 0.0035 * gauss(um - 0.54, 0.24)
                        lip_env_u = (max(0.0, 1.0 - um * um) ** 0.72) if um < 1.0 else 0.0
                        bow_peak = gauss(um - 0.22, 0.16) * _cupid_bow - gauss(um, 0.11) * _cupid_bow * 0.82
                        upper_border_y = seam_y + _upper_lip_t * (1.02 * lip_env_u) + bow_peak * lip_env_u
                        lower_um = um / 0.91
                        lower_env_u = (max(0.0, 1.0 - lower_um * lower_um) ** 0.66) if lower_um < 1.0 else 0.0
                        lower_border_y = seam_y - _lower_lip_t * (1.04 * lower_env_u)

                        upper_inside = (
                            smoothstep(1.06, 0.72, um)
                            * smoothstep(upper_border_y + 0.012, upper_border_y - 0.011, y)
                            * smoothstep(seam_y - 0.008, seam_y + 0.009, y)
                        )
                        lower_inside = (
                            smoothstep(1.07, 0.70, lower_um)
                            * smoothstep(lower_border_y - 0.013, lower_border_y + 0.011, y)
                            * smoothstep(seam_y + 0.008, seam_y - 0.009, y)
                        )

                        u_h = clamp((y - seam_y) / max(0.012, upper_border_y - seam_y), 0.0, 1.0)
                        l_h = clamp((seam_y - y) / max(0.012, seam_y - lower_border_y), 0.0, 1.0)
                        upper_dome = _sin(u_h * _PI) * upper_inside
                        lower_dome = _sin(l_h * _PI) * lower_inside

                        tubercle = gauss2(abs_x, y - (seam_y + _upper_lip_t * 0.36), 0.048, _upper_lip_t * 0.44)
                        lower_pair = gauss2(abs_x - 0.056, y - (seam_y - _lower_lip_t * 0.44), 0.068, _lower_lip_t * 0.48)
                        lower_split = gauss(abs_x, 0.022) * lower_inside

                        arch_wrap = clamp(um, 0.0, 1.15) ** 2.0
                        z -= 0.026 * arch_wrap * smoothstep(0.18, 0.0, _abs(y - seam_y)) * front_mask

                        lip_scale = _lip_scale_gain * _lip_full + _lip_scale_base
                        z += (lip_scale * _upper_dome_sc * upper_dome + 0.011 * tubercle) * front_mask
                        z += (lip_scale * _lower_dome_sc * lower_dome + 0.009 * lower_pair - 0.005 * lower_split) * front_mask

                        white_roll = gauss(y - (upper_border_y + 0.009), 0.010) * smoothstep(0.88, 0.12, um)
                        z += 0.0055 * white_roll * front_mask

                        seam_line = gauss(y - seam_y, 0.011) * smoothstep(1.05, 0.78, um)
                        z -= _seam_depth * seam_line * front_mask

                        corner_dimple = gauss2(um - 1.00, (y - seam_y) / 0.052, 0.15, 0.72)
                        z -= 0.022 * corner_dimple * front_mask

                        lip_mask = clamp(max(upper_inside, lower_inside) * 1.12, 0.0, 1.0) * front_mask
                        tint_amt = lip_mask * lip_strength
                        cr = lerp(cr, clamp(cr * lip_mul_r, 0.08, 1.05), tint_amt)
                        cg = lerp(cg, clamp(cg * lip_mul_g, 0.04, 1.0), tint_amt)
                        cb = lerp(cb, clamp(cb * lip_mul_b, 0.04, 1.0), tint_amt)

                        seam_ao = (seam_line * 0.28 + corner_dimple * 0.16) * front_mask
                        cr -= seam_ao
                        cg -= seam_ao * 1.04
                        cb -= seam_ao * 1.04

                    sulcus = gauss2(abs_x, y - _chin_sulcus_y, _mouth_hw * 0.88, 0.050)
                    z -= 0.028 * sulcus * front_mask
                    cr -= 0.042 * sulcus * front_mask
                    cg -= 0.056 * sulcus * front_mask
                    cb -= 0.058 * sulcus * front_mask

                if in_neck:
                    scm_band = gauss(abs_x - scm_x, 0.054) * scm_env
                    z += 0.036 * scm_band * smoothstep(-0.3, 0.28, cos_t)
                    x += sign(x) * 0.020 * scm_band * side_mask

                    trap_back = gauss(abs_x - 0.14, 0.075) * back_mask * smoothstep(0.1, 0.3, nt_neck)
                    z -= 0.026 * trap_back
                    neck_furrow = gauss(abs_x, 0.045) * back_mask * smoothstep(0.05, 0.25, nt_neck)
                    z += 0.020 * neck_furrow

                    larynx = gauss2(abs_x, y - larynx_y, 0.058, 0.068) * front_mask
                    z += _adams * _adams_depth * larynx

                    if not trim_for_full_body:
                        clav_center_y = neck_bot_y - 0.12 - 0.034 * (clamp(abs_x / 0.85, 0.0, 1.0) ** 1.4)
                        clav_mask = smoothstep(0.09, 0.25, abs_x) * smoothstep(1.05, 0.72, abs_x) * front_mask
                        clav_ridge = gauss(y - clav_center_y, 0.038) * clav_mask
                        clav_hollow = gauss(y - (clav_center_y + 0.075), 0.046) * clav_mask
                        z += (_clav_ridge_base + _collar * _clav_ridge_gain) * clav_ridge
                        z -= (_clav_hollow_base + _collar * _clav_hollow_gain) * clav_hollow

                        notch = gauss2(abs_x, y - (neck_bot_y - 0.06), 0.080, 0.064) * front_mask
                        z -= (_notch_base + _collar * _notch_gain) * notch
                        notch_ao = (notch * 0.16 + clav_hollow * 0.12) * front_mask
                        cr -= notch_ao * 0.8
                        cg -= notch_ao * 0.92
                        cb -= notch_ao

                blush = gauss2(abs_x - 0.38 * _head_sx, y - _cheek_y, 0.17, 0.115) * front_mask * 0.48
                cr += blush * 0.052
                cg -= blush * 0.032
                cb -= blush * 0.040

                if not trim_for_full_body:
                    base_ao = smoothstep(bust_bottom_y + 0.22, bust_bottom_y, y) * 0.08
                    cr -= base_ao
                    cg -= base_ao
                    cb -= base_ao

                idx = row_offset + iu
                p3 = idx * 3
                p2 = idx * 2
                positions[p3] = x
                positions[p3 + 1] = y + y_offset
                positions[p3 + 2] = z
                uvs[p2] = u
                uvs[p2 + 1] = 1.0 - t
                colors[p3] = clamp(cr, 0.0, 1.0)
                colors[p3 + 1] = clamp(cg, 0.0, 1.0)
                colors[p3 + 2] = clamp(cb, 0.0, 1.0)

        cap_idx = (vertical_segs + 1) * (radial_segs + 1)
        p3 = cap_idx * 3
        p2 = cap_idx * 2
        positions[p3] = 0.0
        positions[p3 + 1] = bust_bottom_y + (0.0 if trim_for_full_body else 0.02) + y_offset
        positions[p3 + 2] = neck_attachment.position[2] if trim_for_full_body else -0.05
        uvs[p2] = 0.5
        uvs[p2 + 1] = 0.0
        colors[p3] = 0.86
        colors[p3 + 1] = 0.83
        colors[p3 + 2] = 0.81

        indices = array("I")
        stride = radial_segs + 1
        for iv in range(vertical_segs):
            row = iv * stride
            for iu in range(radial_segs):
                a = row + iu
                b = a + stride
                c = b + 1
                d = a + 1
                indices.extend((a, b, d, b, c, d))

        last_row = vertical_segs * stride
        for iu in range(radial_segs):
            a = last_row + iu
            indices.extend((cap_idx, a + 1, a))

        bust = MeshData(
            positions=array("f", positions),
            uvs=array("f", uvs),
            colors=array("f", colors),
            indices=indices,
        ).finalize()

        ear_cfg = model.anatomy["ears"]
        brow_cfg = model.anatomy["eyebrows"]
        lash_cfg = model.anatomy["eyelashes"]

        right_ear = _build_ear_geometry(stations, m, ear_cfg, 1, y_offset, segs["earU"], segs["earV"])
        left_ear = _build_ear_geometry(stations, m, ear_cfg, -1, y_offset, segs["earU"], segs["earV"])

        right_brow = _build_eyebrow_geometry(m, brow_cfg, 1, y_offset, evaluate_brow_surface_z)
        left_brow = _build_eyebrow_geometry(m, brow_cfg, -1, y_offset, evaluate_brow_surface_z)

        right_lash = _build_eyelash_geometry(m, lash_cfg, eye_center_z, 1, y_offset)
        left_lash = _build_eyelash_geometry(m, lash_cfg, eye_center_z, -1, y_offset)

        eye_segs = segs["eyeSegs"]
        eye_verts = (eye_segs + 1) * (eye_segs + 1) * 2
        eye_tris = eye_segs * eye_segs * 2 * 2

        total_verts = (
            bust.vertex_count
            + right_ear.vertex_count * 2
            + right_brow.vertex_count * 2
            + right_lash.vertex_count * 2
            + eye_verts
        )
        total_tris = (
            bust.triangle_count
            + right_ear.triangle_count * 2
            + right_brow.triangle_count * 2
            + right_lash.triangle_count * 2
            + eye_tris
        )

        return ComponentOutput(
            component_id="head",
            meshes={
                "bust": bust,
                "leftEar": left_ear,
                "rightEar": right_ear,
                "leftBrow": left_brow,
                "rightBrow": right_brow,
                "leftLash": left_lash,
                "rightLash": right_lash,
            },
            attachments={"neck_base": neck_attachment},
            metadata={
                "leftEye": {
                    "position": [left_eye_pos[0], left_eye_pos[1] + y_offset, left_eye_pos[2]],
                    "radius": m["eyeRadius"],
                },
                "rightEye": {
                    "position": [right_eye_pos[0], right_eye_pos[1] + y_offset, right_eye_pos[2]],
                    "radius": m["eyeRadius"],
                },
                "neckJoint": neck_attachment.to_legacy_neck_joint_dict(),
                "bustBottomY": bust_bottom_y + y_offset,
            },
            vertex_count=total_verts,
            triangle_count=total_tris,
        )
