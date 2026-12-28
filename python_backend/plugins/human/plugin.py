"""Human model family plugin registering head & body component plugins."""

from __future__ import annotations

import random
from typing import Any, Dict, Optional

from ...core.math_utils import clamp
from ...models.base import ComponentPlugin, ModelFamilyPlugin
from ...schemas.model_schema import ModelDefinition
from .body import HumanBodyPlugin
from .head import HumanHeadPlugin


class HumanFamilyPlugin(ModelFamilyPlugin):
    family_id = "human"

    def __init__(self) -> None:
        self._components: Dict[str, ComponentPlugin] = {
            "human.head": HumanHeadPlugin(),
            "human.body": HumanBodyPlugin(),
        }

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return dict(self._components)

    def randomize_parameters(
        self,
        model: ModelDefinition,
        current_values: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        def rand(spread: float, center: float = 0.0) -> float:
            return round(clamp(center + (random.random() - 0.5) * 2.0 * spread, -1.0, 1.0), 2)

        def rand01(lo: float, hi: float) -> float:
            return round(clamp(lo + random.random() * (hi - lo), 0.0, 1.0), 2)

        raw_g = current_values.get("gender") if current_values else None
        g = clamp(float(raw_g), -1.0, 1.0) if isinstance(raw_g, (int, float)) else rand(0.95)

        out = model.default_values()
        correlated = {
            "gender": g,
            "age": rand01(0.05, 0.58),
            "headScaleX": rand(0.28),
            "headScaleY": rand(0.26),
            "headScaleZ": rand(0.24),
            "foreheadHeight": rand(0.45),
            "foreheadSlope": rand(0.45, g * 0.14),
            "cheekboneHeight": rand(0.55, -g * 0.1),
            "cheekboneWidth": rand(0.45),
            "cheekFullness": rand(0.45),
            "jawWidth": rand(0.45, g * 0.18),
            "jawAngle": rand(0.55, g * 0.2),
            "chinWidth": rand(0.45, g * 0.14),
            "chinHeight": rand(0.38),
            "chinProjection": rand(0.42),
            "eyeSize": rand(0.45, -g * 0.08),
            "eyeSpacing": rand(0.38),
            "eyeHeight": rand(0.32),
            "eyeDepth": rand(0.45, g * 0.1),
            "eyeTilt": rand(0.55, -g * 0.08),
            "eyelidOpenness": rand(0.42),
            "lashLength": rand01(0.22, max(0.45, 0.88 - g * 0.28)),
            "lashDensity": rand01(0.3, max(0.55, 0.9 - g * 0.2)),
            "lashCurl": rand01(0.25, 0.82),
            "browHeight": rand(0.45, -g * 0.12),
            "browRidge": rand(0.52, g * 0.22),
            "browThickness": rand01(0.28, 0.78 + g * 0.14),
            "browArch": rand(0.55, -g * 0.18),
            "browLength": rand(0.42),
            "browAngle": rand(0.45, g * 0.12),
            "noseLength": rand(0.48),
            "noseWidth": rand(0.48, g * 0.14),
            "noseBridge": rand(0.58),
            "noseBump": rand(0.6),
            "noseTipSize": rand(0.45),
            "noseTipAngle": rand(0.55, -g * 0.1),
            "nostrilFlare": rand(0.45),
            "nostrilSize": rand(0.42),
            "mouthWidth": rand(0.48),
            "mouthHeight": rand(0.3),
            "lipFullness": rand(0.52, -g * 0.1),
            "upperLipFullness": rand(0.42),
            "upperLipShape": rand(0.55),
            "lowerLipFullness": rand(0.45),
            "mouthCurve": rand(0.36, 0.1),
            "mouthProtrusion": rand(0.32),
            "philtrumDepth": rand(0.45, 0.15),
            "earSize": rand(0.38),
            "earHeight": rand(0.28),
            "earAngle": rand(0.42),
            "earLobeSize": rand(0.48),
            "earPoint": rand01(0.45, 1.0) if random.random() < 0.16 else 0.0,
            "neckLength": rand(0.35),
            "neckWidth": rand(0.42, g * 0.16),
            "neckDepth": rand(0.32, g * 0.1),
            "adamsApple": rand(0.42, g * 0.28),
            "shoulderWidth": rand(0.38, g * 0.24),
            "collarbone": rand(0.42, 0.2),
            "height": rand(0.45, g * 0.18),
            "muscleTone": rand01(0.18, 0.85),
            "bodyWeight": rand(0.42),
            "torsoLength": rand(0.35),
            "chestSize": rand(0.42, g * 0.22),
            "bustSize": rand01(0.22, 0.82) if g < 0.1 else rand01(0.0, 0.12),
            "waistWidth": rand(0.38, g * 0.18),
            "hipWidth": rand(0.42, -g * 0.24),
            "abdomenDepth": rand(0.32),
            "gluteVolume": rand(0.4, -g * 0.18),
            "armLength": rand(0.28),
            "armThickness": rand(0.38, g * 0.16),
            "bicepSize": rand(0.42, g * 0.2),
            "forearmSize": rand(0.35, g * 0.15),
            "handSize": rand(0.28, g * 0.12),
            "legLength": rand(0.32),
            "thighThickness": rand(0.38),
            "calfSize": rand(0.38),
            "stanceWidth": rand(0.32),
            "footSize": rand(0.28, g * 0.12),
        }
        for k, v in correlated.items():
            if k in out:
                out[k] = model.parameters[k].sanitize(v)

        # Schema-driven fallback for any new parameters added via YAML
        for pid, pdef in model.parameters.items():
            if pid not in correlated and pdef.type == "float" and pdef.min_value is not None and pdef.max_value is not None:
                center = float(pdef.default)
                spread = (pdef.max_value - pdef.min_value) * 0.25
                out[pid] = round(clamp(center + (random.random() - 0.5) * 2.0 * spread, pdef.min_value, pdef.max_value), 2)
        return out

    def estimate_export_stats(
        self,
        model: ModelDefinition,
        resolution: str,
        include_flags: Dict[str, bool],
    ) -> Dict[str, Any]:
        segs = model.resolutions[resolution]
        has_body_component = "body" in model.components and model.capabilities.get("fullBody", True) is not False
        include_body = bool(include_flags.get("includeBody", False)) and has_body_component
        include_ears = bool(include_flags.get("includeEars", True))
        include_eyes = bool(include_flags.get("includeEyes", True))
        include_brows = bool(include_flags.get("includeBrows", True))
        include_lashes = bool(include_flags.get("includeLashes", True))

        brow_cfg = model.anatomy["eyebrows"]
        lash_cfg = model.anatomy["eyelashes"]
        brow_verts = int(brow_cfg["strandCount"]) * (int(brow_cfg["segLen"]) + 1) * 2 * 2 if include_brows else 0
        brow_tris = int(brow_cfg["strandCount"]) * int(brow_cfg["segLen"]) * 2 * 2 if include_brows else 0
        lash_strands = int(lash_cfg["upperCount"]) + int(lash_cfg["lowerCount"])
        lash_verts = lash_strands * (int(lash_cfg["segLen"]) + 1) * 2 * 2 if include_lashes else 0
        lash_tris = lash_strands * int(lash_cfg["segLen"]) * 2 * 2 if include_lashes else 0

        bust_verts = (segs["vertical"] + 1) * (segs["radial"] + 1) + 1
        bust_tris = segs["vertical"] * segs["radial"] * 2 + segs["radial"]
        ear_verts = (segs["earV"] + 1) * (segs["earU"] + 1) * 2 if include_ears else 0
        ear_tris = segs["earV"] * segs["earU"] * 4 if include_ears else 0
        eye_verts = (segs["eyeSegs"] + 1) * (segs["eyeSegs"] + 1) * 2 if include_eyes else 0
        eye_tris = segs["eyeSegs"] * segs["eyeSegs"] * 4 if include_eyes else 0

        torso_verts = 0
        torso_tris = 0
        limb_verts = 0
        limb_tris = 0
        if include_body:
            torso_verts = (segs["bodyVertical"] + 1) * (segs["bodyRadial"] + 1) + 2
            torso_tris = segs["bodyVertical"] * segs["bodyRadial"] * 2 + segs["bodyRadial"] * 2
            arm_d_segs = max(8, round(segs["limbRadial"] * float(model.profiles["body"]["arm"]["digitSegsRatio"])))
            leg_d_segs = max(8, round(segs["limbRadial"] * float(model.profiles["body"]["leg"]["digitSegsRatio"])))
            arm_digits_v = (11 * (arm_d_segs + 1) + 2) * (len(model.profiles["body"]["arm"]["fingers"]) + 1)
            arm_digits_t = (10 * arm_d_segs * 2 + arm_d_segs * 2) * (len(model.profiles["body"]["arm"]["fingers"]) + 1)
            leg_digits_v = (11 * (leg_d_segs + 1) + 2) * len(model.profiles["body"]["leg"]["toes"])
            leg_digits_t = (10 * leg_d_segs * 2 + leg_d_segs * 2) * len(model.profiles["body"]["leg"]["toes"])
            limb_verts = ((segs["limbVertical"] + 1) * (segs["limbRadial"] + 1) + 2) * 4 + arm_digits_v * 2 + leg_digits_v * 2
            limb_tris = (
                (segs["limbVertical"] * segs["limbRadial"] * 2 + segs["limbRadial"] * 2) * 4
                + arm_digits_t * 2
                + leg_digits_t * 2
            )

        vertices = bust_verts + ear_verts + eye_verts + brow_verts + lash_verts + torso_verts + limb_verts
        triangles = bust_tris + ear_tris + eye_tris + brow_tris + lash_tris + torso_tris + limb_tris
        approx_bytes = vertices * 88 + triangles * 36
        return {
            "vertices": vertices,
            "triangles": triangles,
            "approxMB": round(approx_bytes / (1024 * 1024), 2),
        }
