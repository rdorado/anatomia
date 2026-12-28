"""Human body (torso, articulated arms/hands, legs/feet) component plugin.

Depends ONLY on the neutral `AttachmentPoint` (`neck_base`) contract — zero
direct import from the head/face generator. Reads anatomical coefficients,
station ratios, and digit/toe specs from validated YAML data.
"""

from __future__ import annotations

import math
from array import array
from typing import Any, Dict, List, Tuple

from ...core.math_utils import clamp, gauss, gauss2, lerp, sign, smoothstep
from ...core.mesh import (
    LoftStation,
    MeshData,
    build_tapered_tube,
    loft_tube_geometry,
    merge_meshes,
    sample_loft,
)
from ...models.attachments import AttachmentPoint
from ...models.base import ComponentOutput, ComponentPlugin, GenerationOptions
from ...schemas.model_schema import ModelDefinition
from .metrics import compute_body_metrics

_PI = math.pi


def _build_torso(
    params: Dict[str, Any],
    bm: Dict[str, float],
    torso_prof: Dict[str, Any],
    sculpt: Dict[str, Any],
    neck_att: AttachmentPoint,
    radial_segs: int,
    vertical_segs: int,
) -> Tuple[MeshData, float, float, float, float, float]:
    g = float(params["gender"])
    muscle = float(params["muscleTone"])
    h_scale = bm["hScale"]
    torso_len = bm["torsoLen"]

    neck_y_pos = neck_att.position[1]
    neck_zc = neck_att.position[2]
    neck_rx = float(neck_att.dimensions["rx"])
    neck_rz_f = float(neck_att.dimensions["rzFront"])
    neck_rz_b = float(neck_att.dimensions["rzBack"])

    neck_y = neck_y_pos + float(torso_prof["neckAttachYOffset"])
    shoulder_y = neck_y - float(torso_prof["shoulderDropBase"]) * h_scale
    chest_y = shoulder_y - torso_len * float(torso_prof["chestRatio"])
    ribs_y = shoulder_y - torso_len * float(torso_prof["ribsRatio"])
    waist_y = shoulder_y - torso_len * float(torso_prof["waistRatio"])
    hip_y = shoulder_y - torso_len * float(torso_prof["hipRatio"])
    pelvis_bottom_y = shoulder_y - torso_len * float(torso_prof["pelvisRatio"])

    shoulder_w = bm["shoulderW"]
    chest_w = bm["chestW"]
    waist_w = bm["waistW"]
    hip_w = bm["hipW"]
    chest_df = bm["chestDF"]
    chest_db = bm["chestDB"]
    waist_df = bm["waistDF"]
    waist_db = bm["waistDB"]
    hip_df = bm["hipDF"]
    hip_db = bm["hipDB"]
    bust_amp = bm["bustAmp"]
    glute_amp = bm["gluteAmp"]

    collarbone = float(params["collarbone"])
    chest_size = float(params["chestSize"])

    clav_ridge_base = float(sculpt["clavRidgeBase"])
    clav_ridge_gain = float(sculpt["clavRidgeGain"])
    clav_hollow_base = float(sculpt["clavHollowBase"])
    clav_hollow_gain = float(sculpt["clavHollowGain"])
    trap_rise = float(sculpt["trapRise"])
    pec_base = float(sculpt["pecBase"])
    pec_muscle_gain = float(sculpt["pecMuscleGain"])
    pec_chest_gain = float(sculpt["pecChestGain"])
    bust_proj_sc = float(sculpt["bustProjScale"])
    bust_spread_x = float(sculpt["bustSpreadX"])
    bust_drop_y = float(sculpt["bustDropY"])
    glute_proj_sc = float(sculpt["gluteProjScale"])
    cleft_base = float(sculpt["cleftDepthBase"])
    cleft_gain = float(sculpt["cleftGluteGain"])

    st_cfgs = torso_prof["stations"]
    stations = [
        LoftStation(float(st_cfgs[0]["s"]), 0.0, neck_y, neck_zc, neck_rx * float(st_cfgs[0]["neckScale"]), neck_rz_f * float(st_cfgs[0]["neckScale"]), neck_rz_b * float(st_cfgs[0]["neckScale"]), float(st_cfgs[0]["flat"])),
        LoftStation(float(st_cfgs[1]["s"]), 0.0, lerp(neck_y, shoulder_y, float(st_cfgs[1]["yLerp"])), float(st_cfgs[1]["z"]), lerp(neck_rx, shoulder_w * float(st_cfgs[1]["rxTarget"]), float(st_cfgs[1]["rxLerp"])), lerp(neck_rz_f, chest_df * float(st_cfgs[1]["dfTarget"]), float(st_cfgs[1]["dfLerp"])), lerp(neck_rz_b, chest_db * float(st_cfgs[1]["dbTarget"]), float(st_cfgs[1]["dbLerp"])), float(st_cfgs[1]["flat"])),
        LoftStation(float(st_cfgs[2]["s"]), 0.0, shoulder_y, float(st_cfgs[2]["z"]), shoulder_w * float(st_cfgs[2]["rxScale"]), chest_df * float(st_cfgs[2]["dfScale"]), chest_db * float(st_cfgs[2]["dbScale"]), float(st_cfgs[2]["flat"])),
        LoftStation(float(st_cfgs[3]["s"]), 0.0, chest_y, float(st_cfgs[3]["z"]), chest_w * float(st_cfgs[3]["rxScale"]), chest_df * float(st_cfgs[3]["dfScale"]), chest_db * float(st_cfgs[3]["dbScale"]), float(st_cfgs[3]["flat"])),
        LoftStation(float(st_cfgs[4]["s"]), 0.0, ribs_y, float(st_cfgs[4]["z"]), chest_w * float(st_cfgs[4]["rxScale"]), lerp(chest_df, waist_df, float(st_cfgs[4]["dfLerp"])), lerp(chest_db, waist_db, float(st_cfgs[4]["dbLerp"])), float(st_cfgs[4]["flat"])),
        LoftStation(float(st_cfgs[5]["s"]), 0.0, waist_y, float(st_cfgs[5]["z"]), waist_w * float(st_cfgs[5]["rxScale"]), waist_df * float(st_cfgs[5]["dfScale"]), waist_db * float(st_cfgs[5]["dbScale"]), float(st_cfgs[5]["flat"])),
        LoftStation(float(st_cfgs[6]["s"]), 0.0, hip_y, float(st_cfgs[6]["z"]), hip_w * float(st_cfgs[6]["rxScale"]), hip_df * float(st_cfgs[6]["dfScale"]), hip_db * float(st_cfgs[6]["dbScale"]), float(st_cfgs[6]["flat"])),
        LoftStation(float(st_cfgs[7]["s"]), 0.0, lerp(hip_y, pelvis_bottom_y, float(st_cfgs[7]["yLerp"])), float(st_cfgs[7]["z"]), hip_w * float(st_cfgs[7]["rxScale"]), hip_df * float(st_cfgs[7]["dfScale"]), hip_db * float(st_cfgs[7]["dbScale"]), float(st_cfgs[7]["flat"])),
        LoftStation(float(st_cfgs[8]["s"]), 0.0, pelvis_bottom_y, float(st_cfgs[8]["z"]), hip_w * float(st_cfgs[8]["rxScale"]), hip_df * float(st_cfgs[8]["dfScale"]), hip_db * float(st_cfgs[8]["dbScale"]), float(st_cfgs[8]["flat"])),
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
        st = sample_loft(stations, t)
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

            clav_y = shoulder_y + 0.06 - 0.075 * (clamp(abs_x / max(0.5, shoulder_w * 0.72), 0.0, 1.0) ** 1.35)
            clav_mask = smoothstep(0.12, 0.30, abs_x) * smoothstep(shoulder_w * 0.92, shoulder_w * 0.65, abs_x) * front_mask
            clav_ridge = gauss(y - clav_y, 0.095) * clav_mask
            clav_hollow = gauss(y - (clav_y + 0.14), 0.11) * clav_mask
            z += (clav_ridge_base + collarbone * clav_ridge_gain) * clav_ridge
            z -= (clav_hollow_base + collarbone * clav_hollow_gain) * clav_hollow

            notch = gauss2(abs_x, y - (shoulder_y + 0.08), 0.13, 0.11) * front_mask
            z -= (0.052 + collarbone * 0.048) * notch

            trap = gauss(abs_x - shoulder_w * 0.42, 0.28 * h_scale) * trap_env
            y += trap_rise * trap * (1.0 - front_mask * 0.4)

            if front_mask > 0.01 and 0.13 < t < 0.58:
                pec_x = chest_w * 0.44
                pec_y = chest_y + 0.14
                pec = gauss2(abs_x - pec_x, y - pec_y, chest_w * 0.37, 0.44 * h_scale)
                pec_outer = gauss2(abs_x - chest_w * 0.72, y - (chest_y + 0.24), 0.24 * h_scale, 0.30 * h_scale)
                z += (pec_base + muscle * pec_muscle_gain + max(0.0, chest_size) * pec_chest_gain) * pec * front_mask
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
                    proj_z = bust_amp * bust_proj_sc * dome * (0.90 + 0.16 * smoothstep(-0.2, 0.25, -by / ry_bot))
                    z += proj_z * front_mask
                    x += sx_dir * bust_amp * bust_spread_x * dome * lateral_w * front_mask
                    y += bust_drop_y * bust_amp * dome * front_mask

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

            trochanter = gauss2(abs_x - hip_w * 0.96, y - (hip_y - 0.24 * h_scale), 0.28 * h_scale, 0.42 * h_scale) * side_mask
            x += sx_dir * 0.072 * trochanter

            lat_flare = lat_env * smoothstep(0.25, 0.85, abs(sin_t)) * smoothstep(0.45, -0.35, cos_t)
            x += sx_dir * (0.03 + muscle * 0.14 + max(0.0, g) * 0.06) * lat_flare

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
                z -= glute_amp * glute_proj_sc * glute

                side_glute_hollow = gauss2(abs_x - hip_w * 0.82, y - (glute_y + 0.05 * h_scale), 0.22 * h_scale, 0.38 * h_scale) * back_mask
                z += (0.024 + muscle * 0.036) * side_glute_hollow

                cleft = gauss(abs_x, 0.082) * cleft_env * back_mask
                z += (cleft_base + glute_amp * cleft_gain) * cleft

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
    positions[top_cap * 3 + 2] = neck_zc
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
    params: Dict[str, Any],
    bm: Dict[str, float],
    arm_prof: Dict[str, Any],
    sculpt: Dict[str, Any],
    side: int,
    shoulder_x: float,
    shoulder_y: float,
    radial_segs: int,
    vertical_segs: int,
) -> MeshData:
    h_scale = bm["hScale"]
    arm_len = bm["armLen"]
    mults = {
        "bicep": bm["bicepMult"],
        "thick": bm["armThickBase"],
        "forearm": bm["forearmMult"],
        "hand": bm["handScale"],
    }
    hand_scale = bm["handScale"]
    muscle = float(params["muscleTone"])

    start_x = (shoulder_x - float(arm_prof["shoulderInsetX"])) * side
    start_y = shoulder_y + float(arm_prof["shoulderOffsetY"])
    wrist_x = (shoulder_x + arm_len * float(arm_prof["wristXRatio"])) * side
    wrist_y = start_y - arm_len * float(arm_prof["wristYRatio"])
    wrist_z = float(arm_prof["wristZBase"]) * h_scale

    stations: List[LoftStation] = []
    for raw in arm_prof["stations"]:
        m_val = mults[raw["mult"]]
        if "xOff" in raw:
            sx = start_x + float(raw["xOff"]) * side
            sy = start_y + float(raw["yOff"])
        elif "wristXOff" in raw:
            sx = wrist_x + float(raw["wristXOff"]) * side * hand_scale
            sy = wrist_y + float(raw["wristYOff"]) * hand_scale
        else:
            sx = lerp(start_x, wrist_x, float(raw["tx"]))
            sy = lerp(start_y, wrist_y, float(raw["ty"]))
        if "zWrist" in raw:
            sz = wrist_z * float(raw["zWrist"])
        elif "wristZOff" in raw:
            sz = wrist_z + float(raw["wristZOff"]) * hand_scale
        else:
            sz = float(raw["z"])
        stations.append(
            LoftStation(
                float(raw["s"]),
                sx,
                sy,
                sz,
                float(raw["rx"]) * m_val,
                float(raw["rzF"]) * m_val,
                float(raw["rzB"]) * m_val,
                float(raw["flat"]),
            )
        )

    deltoid_gain = float(sculpt["deltoidGain"])
    bicep_gain = float(sculpt["bicepGain"])
    tricep_gain = float(sculpt["tricepGain"])

    def deform(x: float, y: float, z: float, t: float, cos_t: float, sin_t: float) -> Tuple[float, float, float]:
        dx = 0.0
        dz = 0.0
        is_outer = sign(sin_t) == side
        deltoid = gauss(t - 0.11, 0.065)
        deltoid_wrap = smoothstep(-0.35, 0.4, cos_t) * 0.4 + smoothstep(0.15, 0.95, abs(sin_t)) * 0.6
        dx += sign(sin_t) * (0.03 + deltoid_gain * muscle) * deltoid * deltoid_wrap
        dz += (0.015 + 0.035 * muscle) * deltoid * smoothstep(0.2, 0.85, cos_t)
        dz -= (0.015 + 0.035 * muscle) * deltoid * smoothstep(-0.2, -0.85, cos_t)
        delt_pinch = gauss(t - 0.21, 0.032) * (1.0 if is_outer else 0.3)
        dx -= side * 0.025 * delt_pinch * (0.4 + 0.6 * muscle)

        bicep = gauss(t - 0.30, 0.095) * smoothstep(0.05, 0.72, cos_t)
        dz += (0.02 + muscle * bicep_gain) * bicep
        bicep_groove = gauss(t - 0.30, 0.11) * (1.0 if is_outer else 0.6) * gauss(cos_t, 0.28)
        dx -= side * muscle * 0.028 * bicep_groove

        tricep = gauss(t - 0.27, 0.105) * smoothstep(-0.08, -0.78, cos_t)
        dz -= (0.02 + muscle * tricep_gain) * tricep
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

    arm_tube = loft_tube_geometry(stations, radial_segs, vertical_segs, True, deform)
    parts: List[MeshData] = [arm_tube]
    d_segs = max(8, round(radial_segs * float(arm_prof["digitSegsRatio"])))

    hand_origin_x = wrist_x + float(arm_prof["handOriginOffsetX"]) * side * hand_scale
    hand_origin_y = wrist_y + float(arm_prof["handOriginOffsetY"]) * hand_scale
    hand_origin_z = wrist_z + float(arm_prof["handOriginOffsetZ"]) * hand_scale
    splay_axis_x = float(arm_prof["splayAxisX"]) * side
    f_scales = [float(v) for v in arm_prof["fingerRadiiScale"]]
    f_flat_z, f_flat_x = float(arm_prof["fingerFlatten"][0]), float(arm_prof["fingerFlatten"][1])

    for z_off, length_f, r_f, curl, splay in arm_prof["fingers"]:
        z0 = hand_origin_z + float(z_off) * hand_scale
        length = float(length_f) * hand_scale
        r0 = float(r_f) * hand_scale
        curl_f = float(curl)
        splay_f = float(splay)
        pts = [
            (hand_origin_x + 0.01 * side * hand_scale, hand_origin_y + 0.04 * hand_scale, z0),
            (hand_origin_x + (splay_axis_x * 0.42 - curl_f * 0.22 * side) * hand_scale, hand_origin_y - length * 0.42, z0 + splay_f * 0.35 * hand_scale),
            (hand_origin_x + (splay_axis_x * 0.78 - curl_f * 0.68 * side) * hand_scale, hand_origin_y - length * 0.78, z0 + splay_f * 0.7 * hand_scale),
            (hand_origin_x + (splay_axis_x * 1.00 - curl_f * 1.18 * side) * hand_scale, hand_origin_y - length, z0 + splay_f * hand_scale),
        ]
        parts.append(build_tapered_tube(pts, [r0 * fs for fs in f_scales], d_segs, 10, f_flat_z, f_flat_x))

    t_pts = [
        (wrist_x + 0.02 * side * hand_scale, wrist_y - 0.14 * hand_scale, wrist_z + 0.18 * hand_scale),
        (wrist_x + 0.01 * side * hand_scale, wrist_y - 0.30 * hand_scale, wrist_z + 0.39 * hand_scale),
        (wrist_x - 0.06 * side * hand_scale, wrist_y - 0.48 * hand_scale, wrist_z + 0.46 * hand_scale),
        (wrist_x - 0.11 * side * hand_scale, wrist_y - 0.60 * hand_scale, wrist_z + 0.46 * hand_scale),
    ]
    t_radii = [float(r) * hand_scale for r in arm_prof["thumbRadii"]]
    t_flat_z, t_flat_x = float(arm_prof["thumbFlatten"][0]), float(arm_prof["thumbFlatten"][1])
    parts.append(build_tapered_tube(t_pts, t_radii, d_segs, 10, t_flat_z, t_flat_x))
    return merge_meshes(parts)


def _build_leg(
    params: Dict[str, Any],
    bm: Dict[str, float],
    leg_prof: Dict[str, Any],
    sculpt: Dict[str, Any],
    side: int,
    hip_y: float,
    pelvis_bottom_y: float,
    hip_width: float,
    radial_segs: int,
    vertical_segs: int,
) -> Tuple[MeshData, float]:
    leg_len = bm["legLen"]
    stance = bm["stanceMult"]
    mults = {
        "thigh": bm["thighMult"],
        "calf": bm["calfMult"],
        "foot": bm["footScale"],
        "none": 1.0,
    }
    foot_scale = bm["footScale"]
    muscle = float(params["muscleTone"])

    hip_socket_x = hip_width * float(leg_prof["hipSocketXRatio"]) * side
    ankle_x = hip_socket_x * float(leg_prof["ankleXRatio"]) * stance
    start_y = lerp(hip_y, pelvis_bottom_y, float(leg_prof["startYLerp"]))
    sole_y = start_y - leg_len

    stations: List[LoftStation] = []
    for raw in leg_prof["stations"]:
        m_val = mults[raw["mult"]]
        if "xHipScale" in raw:
            sx = hip_socket_x * float(raw["xHipScale"])
        elif "xAnkleScale" in raw:
            sx = ankle_x * float(raw["xAnkleScale"])
        else:
            sx = lerp(hip_socket_x, ankle_x, float(raw["tx"]))
        if "yOff" in raw:
            sy = start_y + float(raw["yOff"])
        elif "yFrac" in raw:
            sy = start_y - leg_len * float(raw["yFrac"])
        elif "soleYOff" in raw:
            sy = sole_y + float(raw["soleYOff"]) * foot_scale
        else:
            sy = sole_y + float(raw["soleYAbs"])
        sz = float(raw["zFoot"]) * foot_scale if "zFoot" in raw else float(raw["z"])
        stations.append(
            LoftStation(
                float(raw["s"]),
                sx,
                sy,
                sz,
                float(raw["rx"]) * m_val,
                float(raw["rzF"]) * m_val,
                float(raw["rzB"]) * m_val,
                float(raw["flat"]),
            )
        )

    patella_depth = float(sculpt["patellaDepth"])
    calf_split_gain = float(sculpt["calfSplitGain"])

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
        dz += patella_depth * patella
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
        dz += (0.014 + muscle * calf_split_gain) * calf_split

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

    leg_tube = loft_tube_geometry(stations, radial_segs, vertical_segs, True, deform)
    parts: List[MeshData] = [leg_tube]
    d_segs = max(8, round(radial_segs * float(leg_prof["digitSegsRatio"])))
    foot_center_x = ankle_x * 1.02
    ball_z = float(leg_prof["ballZBase"]) * foot_scale
    t_scales = [float(v) for v in leg_prof["toeRadiiScale"]]
    t_flat_z, t_flat_x = float(leg_prof["toeFlatten"][0]), float(leg_prof["toeFlatten"][1])

    for x_off, length_f, r_f in leg_prof["toes"]:
        tx = foot_center_x + float(x_off) * foot_scale * side
        length = float(length_f) * foot_scale
        r = float(r_f) * foot_scale
        pts = [
            (tx, sole_y + r * 0.92, ball_z - 0.10 * foot_scale),
            (tx, sole_y + r * 0.88, ball_z + length * 0.45),
            (tx, sole_y + r * 0.72, ball_z + length * 0.85),
            (tx, sole_y + r * 0.56, ball_z + length),
        ]
        parts.append(build_tapered_tube(pts, [r * ts for ts in t_scales], d_segs, 10, t_flat_z, t_flat_x))

    return merge_meshes(parts), sole_y


class HumanBodyPlugin(ComponentPlugin):
    plugin_id = "human.body"

    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, AttachmentPoint],
    ) -> ComponentOutput:
        neck_att = attachments["neck_base"]
        segs = model.resolutions[options.resolution]
        body_prof = model.profiles["body"]
        sculpt = model.anatomy["bodySculpt"]
        bm = compute_body_metrics(model, parameters)

        torso, shoulder_x, shoulder_y, hip_y, pelvis_bottom_y, hip_w = _build_torso(
            parameters, bm, body_prof["torso"], sculpt, neck_att, segs["bodyRadial"], segs["bodyVertical"]
        )
        left_arm = _build_arm(parameters, bm, body_prof["arm"], sculpt, -1, shoulder_x, shoulder_y, segs["limbRadial"], segs["limbVertical"])
        right_arm = _build_arm(parameters, bm, body_prof["arm"], sculpt, 1, shoulder_x, shoulder_y, segs["limbRadial"], segs["limbVertical"])
        left_leg, sole_y = _build_leg(parameters, bm, body_prof["leg"], sculpt, -1, hip_y, pelvis_bottom_y, hip_w, segs["limbRadial"], segs["limbVertical"])
        right_leg, _ = _build_leg(parameters, bm, body_prof["leg"], sculpt, 1, hip_y, pelvis_bottom_y, hip_w, segs["limbRadial"], segs["limbVertical"])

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

        return ComponentOutput(
            component_id="body",
            meshes={
                "torso": torso,
                "leftArm": left_arm,
                "rightArm": right_arm,
                "leftLeg": left_leg,
                "rightLeg": right_leg,
            },
            attachments={},
            metadata={
                "soleY": sole_y,
                "topY": neck_att.position[1],
            },
            vertex_count=total_verts,
            triangle_count=total_tris,
        )
