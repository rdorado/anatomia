"""Human model family plugin registering head & body component plugins."""

from __future__ import annotations

import math
import random
from typing import Any, Dict, List, Optional, Tuple

from ...core.math_utils import clamp
from ...models.base import ComponentPlugin, ModelFamilyPlugin
from ...schemas.model_schema import ModelDefinition
from .body import HumanBodyPlugin
from .head import HumanHeadPlugin
from .metrics import REQUIRED_BODY_METRICS, REQUIRED_HEAD_METRICS
from .profile_schema import (
    build_human_profile_schema,
    build_human_profile_summary_metadata,
)

# Conservative numeric bounds for editable human anatomical coefficients.
# Format: field_key -> (label, min_val, max_val, step, description)
_HUMAN_EDITABLE_SECTIONS: Dict[str, Dict[str, Any]] = {
    "headSculpt": {
        "id": "anatomy.headSculpt",
        "targetFile": "anatomy.yaml",
        "sectionKey": "headSculpt",
        "label": "Head Sculpt Coefficients",
        "description": "Localized facial sculpting relief, orbital recess, lip dome, and neck/clavicle contour coefficients.",
        "effect": "geometry",
        "editable": True,
        "fields": {
            "eyeHalfWRatio": ("Eye Half-Width Ratio", 0.60, 1.80, 0.01, "Ratio of eye opening half-width to eye radius."),
            "lidRadiusRatio": ("Eyelid Radius Ratio", 0.70, 1.80, 0.01, "Ratio of eyelid shell radius to eyeball radius."),
            "eyeDepthCenterOffset": ("Eye Depth Center Offset", 0.10, 1.20, 0.01, "Socket recession offset multiplier for eyeball center."),
            "larynxLerp": ("Larynx Vertical Position", 0.05, 0.95, 0.01, "Interpolation factor along neck stations for Adam's apple placement."),
            "browAoScale": ("Brow AO Scale", 0.0, 0.25, 0.005, "Vertex ambient-occlusion shading scale beneath brow ridge."),
            "orbitRecessBase": ("Orbit Recess Base", 0.0, 0.20, 0.005, "Base orbital socket recession depth."),
            "orbitRecessDepthGain": ("Orbit Recess Depth Gain", 0.0, 1.20, 0.01, "Scaling factor applied to eyeDepth parameter."),
            "orbitAoScale": ("Orbit AO Scale", 0.0, 0.30, 0.005, "Vertex ambient-occlusion shading scale inside eye sockets."),
            "nasionDepth": ("Nasion Depth", 0.0, 0.15, 0.005, "Recession depth at the nasal root between the brows."),
            "noseTipBulbBase": ("Nose Tip Bulb Base", 0.0, 0.20, 0.005, "Base nasal tip dome protrusion."),
            "noseTipBulbSizeGain": ("Nose Tip Bulb Size Gain", 0.0, 0.80, 0.01, "Gain applied to noseTipSize for nasal tip volume."),
            "alaBulbZ": ("Nasal Wing Forward Relief", 0.0, 0.25, 0.005, "Forward projection of nasal alae."),
            "alaBulbX": ("Nasal Wing Lateral Relief", 0.0, 0.15, 0.005, "Lateral projection of nasal alae."),
            "nostrilHoleDepth": ("Nostril Cavity Depth", 0.0, 0.20, 0.005, "Inward recession depth of nostril openings."),
            "lipScaleFullnessGain": ("Lip Scale Fullness Gain", 0.0, 0.15, 0.002, "Scaling gain on lip thickness from lipFullness."),
            "lipScaleBase": ("Lip Scale Base", 0.0, 0.10, 0.002, "Base lip volume offset."),
            "upperLipDomeScale": ("Upper Lip Dome Scale", 0.40, 2.00, 0.02, "Curvature multiplier for upper lip vermilion dome."),
            "lowerLipDomeScale": ("Lower Lip Dome Scale", 0.40, 2.00, 0.02, "Curvature multiplier for lower lip vermilion dome."),
            "lipSeamDepth": ("Lip Seam Depth", 0.0, 0.12, 0.002, "Recession depth along mouth closure seam."),
            "adamsAppleDepth": ("Adam's Apple Projection", 0.0, 0.25, 0.005, "Maximum laryngeal prominence forward projection."),
            "clavRidgeBase": ("Bust Clavicle Ridge Base", 0.0, 0.20, 0.005, "Base clavicle ridge elevation on bust."),
            "clavRidgeGain": ("Bust Clavicle Ridge Gain", 0.0, 0.25, 0.005, "Gain applied to collarbone parameter on bust ridge."),
            "clavHollowBase": ("Bust Clavicle Hollow Base", 0.0, 0.15, 0.005, "Base supraclavicular hollow depth on bust."),
            "clavHollowGain": ("Bust Clavicle Hollow Gain", 0.0, 0.20, 0.005, "Gain applied to collarbone parameter on bust hollow."),
            "notchBase": ("Suprasternal Notch Base", 0.0, 0.15, 0.005, "Base suprasternal notch depth."),
            "notchGain": ("Suprasternal Notch Gain", 0.0, 0.20, 0.005, "Gain applied to collarbone parameter on sternal notch."),
        },
        "readOnlyFields": {},
    },
    "bodySculpt": {
        "id": "anatomy.bodySculpt",
        "targetFile": "anatomy.yaml",
        "sectionKey": "bodySculpt",
        "label": "Body Sculpt Coefficients",
        "description": "Torso, clavicle, pectoral, bust, glute, arm, and leg anatomical relief coefficients.",
        "effect": "geometry",
        "editable": True,
        "fields": {
            "clavRidgeBase": ("Torso Clavicle Ridge Base", 0.0, 0.20, 0.005, "Base clavicle ridge elevation on full-body torso."),
            "clavRidgeGain": ("Torso Clavicle Ridge Gain", 0.0, 0.25, 0.005, "Gain applied to collarbone parameter on torso ridge."),
            "clavHollowBase": ("Torso Clavicle Hollow Base", 0.0, 0.15, 0.005, "Base supraclavicular hollow depth on torso."),
            "clavHollowGain": ("Torso Clavicle Hollow Gain", 0.0, 0.20, 0.005, "Gain applied to collarbone parameter on torso hollow."),
            "trapRise": ("Trapezius Elevation", 0.0, 0.30, 0.005, "Upper trapezius vertical rise along neck-shoulder slope."),
            "pecBase": ("Pectoral Base Relief", 0.0, 0.25, 0.005, "Base pectoral forward contour."),
            "pecMuscleGain": ("Pectoral Muscle Gain", 0.0, 0.35, 0.005, "Gain applied to muscleTone for pectoral definition."),
            "pecChestGain": ("Pectoral Chest Gain", 0.0, 0.30, 0.005, "Gain applied to chestSize for pectoral volume."),
            "bustProjScale": ("Bust Projection Scale", 0.30, 1.80, 0.02, "Forward projection multiplier for bust amplitude."),
            "bustSpreadX": ("Bust Lateral Spread", 0.0, 0.60, 0.01, "Lateral spread multiplier for bust contour."),
            "bustDropY": ("Bust Vertical Drop", -0.50, 0.20, 0.01, "Vertical drop offset multiplier for bust contour."),
            "gluteProjScale": ("Glute Projection Scale", 0.30, 1.80, 0.02, "Posterior projection multiplier for glute amplitude."),
            "cleftDepthBase": ("Gluteal Cleft Base Depth", 0.0, 0.30, 0.005, "Base posterior pelvic cleft depth."),
            "cleftGluteGain": ("Gluteal Cleft Gain", 0.0, 0.80, 0.01, "Gain applied to glute amplitude on posterior cleft."),
            "deltoidGain": ("Deltoid Relief Gain", 0.0, 0.25, 0.005, "Deltoid cap projection gain."),
            "bicepGain": ("Bicep Relief Gain", 0.0, 0.25, 0.005, "Anterior upper-arm bicep bulge gain."),
            "tricepGain": ("Tricep Relief Gain", 0.0, 0.25, 0.005, "Posterior upper-arm tricep bulge gain."),
            "patellaDepth": ("Patella Relief Depth", 0.0, 0.15, 0.005, "Anterior knee patella projection."),
            "calfSplitGain": ("Gastrocnemius Split Gain", 0.0, 0.15, 0.005, "Posterior calf gastrocnemius split contour."),
        },
        "readOnlyFields": {},
    },
    "ears": {
        "id": "anatomy.ears",
        "targetFile": "anatomy.yaml",
        "sectionKey": "ears",
        "label": "Ear Anatomical Coefficients",
        "description": "External ear thickness, attachment inset, rake angle, and helix/concha relief coefficients.",
        "effect": "geometry",
        "editable": True,
        "fields": {
            "thickBase": ("Base Ear Thickness", 0.005, 0.12, 0.002, "Base auricle shell thickness (strictly positive)."),
            "thickRefHalfHeight": ("Thickness Reference Half-Height", 0.05, 0.80, 0.01, "Reference half-height divisor for scaling ear thickness (strictly positive)."),
            "rake": ("Ear Rake Angle", -0.50, 0.50, 0.01, "Backward tilt angle factor of the auricle."),
            "attachZOffset": ("Attachment Z Offset", -0.10, 0.15, 0.005, "Fore-aft ear root placement offset."),
            "rootInset": ("Root Inset Depth", 0.0, 0.12, 0.002, "Inward embedding depth of ear root into cranium."),
            "pointYGain": ("Helix Point Y Gain", -0.40, 0.40, 0.01, "Vertical elongation multiplier for earPoint parameter."),
            "pointZGain": ("Helix Point Z Gain", -0.40, 0.40, 0.01, "Posterior sweep multiplier for earPoint parameter."),
            "helixGain": ("Helix Rim Gain", -0.15, 0.15, 0.002, "Outer helix rim elevation."),
            "scaphaGain": ("Scapha Groove Gain", -0.12, 0.12, 0.002, "Scaphoid fossa recession."),
            "antiHelixGain": ("Antihelix Ridge Gain", -0.12, 0.12, 0.002, "Antihelix ridge elevation."),
            "conchaGain": ("Concha Bowl Gain", -0.18, 0.05, 0.002, "Concha bowl recession depth."),
            "tragusGain": ("Tragus Projection Gain", -0.10, 0.12, 0.002, "Tragus prominence height."),
            "antiTragusGain": ("Antitragus Projection Gain", -0.10, 0.10, 0.002, "Antitragus prominence height."),
            "lobeGain": ("Earlobe Contour Gain", -0.10, 0.10, 0.002, "Earlobe contour fullness."),
        },
        "readOnlyFields": {},
    },
    "eyebrows": {
        "id": "anatomy.eyebrows",
        "targetFile": "anatomy.yaml",
        "sectionKey": "eyebrows",
        "label": "Eyebrow Shaping Coefficients",
        "description": "Eyebrow ribbon placement, length, arch, slope, and tuft width coefficients (topology counts remain read-only).",
        "effect": "geometry",
        "editable": True,
        "fields": {
            "baseHalfLen": ("Base Half-Length", 0.05, 0.45, 0.005, "Base horizontal half-span of eyebrow arch."),
            "lengthGain": ("Length Gain", -0.20, 0.20, 0.002, "Scaling gain on browLength parameter."),
            "genderLenGain": ("Gender Length Gain", -0.10, 0.10, 0.002, "Gender influence on eyebrow length."),
            "innerOffsetFromEye": ("Inner Eye Offset", 0.02, 0.35, 0.005, "Medial offset from eye center."),
            "minInnerX": ("Minimum Medial X", 0.01, 0.25, 0.002, "Minimum medial clearance from facial midline."),
            "outerSpanScale": ("Outer Span Scale", 0.80, 3.00, 0.02, "Multiplier from half-length to full brow span."),
            "baseThickY": ("Base Vertical Thickness", 0.004, 0.08, 0.001, "Base vertical brow thickness."),
            "thickGain": ("Thickness Gain", 0.0, 0.10, 0.002, "Scaling gain on browThickness parameter."),
            "genderThickGain": ("Gender Thickness Gain", -0.05, 0.05, 0.001, "Gender influence on eyebrow thickness."),
            "archBase": ("Base Arch Height", -0.10, 0.15, 0.002, "Base eyebrow arch curvature."),
            "archGain": ("Arch Gain", -0.15, 0.15, 0.002, "Scaling gain on browArch parameter."),
            "genderArchGain": ("Gender Arch Gain", -0.10, 0.10, 0.002, "Gender influence on eyebrow arch."),
            "slopeGain": ("Slope Gain", -0.15, 0.15, 0.002, "Scaling gain on browAngle parameter."),
            "tuftWidthBase": ("Base Strand Width", 0.001, 0.04, 0.001, "Base hair strand ribbon width."),
            "tuftWidthGain": ("Strand Width Gain", 0.0, 0.04, 0.0005, "Thickness-coupled strand ribbon width gain."),
        },
        "readOnlyFields": {
            "strandCount": ("Strand Count", "integer", "Topology-affecting integer count (read-only)."),
            "segLen": ("Segments Per Strand", "integer", "Topology-affecting integer count (read-only)."),
        },
    },
    "eyelashes": {
        "id": "anatomy.eyelashes",
        "targetFile": "anatomy.yaml",
        "sectionKey": "eyelashes",
        "label": "Eyelash Shaping Coefficients",
        "description": "Eyelash span, length, thickness, and curl coefficients (topology counts remain read-only).",
        "effect": "geometry",
        "editable": True,
        "fields": {
            "eyeHalfWRatio": ("Eyelash Eye Width Ratio", 0.60, 1.80, 0.01, "Ratio of lash lid span to eye radius."),
            "baseLen": ("Base Lash Length", 0.002, 0.10, 0.002, "Base eyelash strand length."),
            "lenGain": ("Length Gain", 0.0, 0.15, 0.002, "Scaling gain on lashLength parameter."),
            "baseThick": ("Base Lash Thickness", 0.0005, 0.02, 0.0005, "Base eyelash strand width."),
            "thickGain": ("Thickness Gain", 0.0, 0.02, 0.0005, "Density-coupled eyelash width gain."),
            "baseCurl": ("Base Lash Curl", -0.05, 0.10, 0.002, "Base upward eyelash curl."),
            "curlGain": ("Curl Gain", -0.10, 0.15, 0.002, "Scaling gain on lashCurl parameter."),
        },
        "readOnlyFields": {
            "upperCount": ("Upper Lash Count", "integer", "Topology-affecting integer count (read-only)."),
            "lowerCount": ("Lower Lash Count", "integer", "Topology-affecting integer count (read-only)."),
            "segLen": ("Segments Per Lash", "integer", "Topology-affecting integer count (read-only)."),
        },
    },
}

_HUMAN_EXPRESSION_SECTION_META: Dict[str, Tuple[str, str]] = {
    "derivedHeadMetrics": (
        "Derived Head Metric Expressions",
        "Declarative AST formulas computing cranial, facial, neck, and ear proportions (existing metric values only).",
    ),
    "derivedBodyMetrics": (
        "Derived Body Metric Expressions",
        "Declarative AST formulas computing height, torso, arm, and leg proportions (existing metric values only).",
    ),
}

_HUMAN_READONLY_SECTIONS: Tuple[Dict[str, Any], ...] = (
    {
        "id": "materials",
        "targetFile": "materials.yaml",
        "sectionKey": "materials",
        "label": "Materials & Palettes",
        "description": "Studio finishes, swatch palettes, appearance defaults, and Wavefront .mtl definitions.",
        "effect": "appearance",
        "editable": False,
        "readOnlyReason": "Material editing is outside ANAT-224E scope.",
        "fields": [],
    },
    {
        "id": "manifest.resolutions",
        "targetFile": "manifest.yaml",
        "sectionKey": "resolutions",
        "label": "Mesh Resolution Segments",
        "description": "Per-tier radial and vertical mesh segment counts controlling vertex/triangle budgets.",
        "effect": "geometry",
        "editable": False,
        "readOnlyReason": "Topology segment counts are read-only.",
        "fields": [],
    },
    {
        "id": "components",
        "targetFile": "components/*.yaml",
        "sectionKey": "components",
        "label": "Component Descriptors & Attachments",
        "description": "Component plugin bindings, dependency DAG, and neck_base attachment contract.",
        "effect": "structural",
        "editable": False,
        "readOnlyReason": "Component definitions and attachments are structural and read-only.",
        "fields": [],
    },
)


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

    # ------------------------------------------------------------------
    # ANAT-224E.2A Configuration Contracts & Family Validation Hooks
    # ------------------------------------------------------------------

    def get_expression_sections(self, model: ModelDefinition) -> Tuple[str, ...]:
        sections: List[str] = []
        if "head" in model.components or not model.components:
            sections.append("derivedHeadMetrics")
        if "body" in model.components or not model.components:
            sections.append("derivedBodyMetrics")
        return tuple(sections)

    def get_required_metric_outputs(self, model: ModelDefinition) -> Dict[str, Tuple[str, ...]]:
        required: Dict[str, Tuple[str, ...]] = {}
        if "head" in model.components:
            required["derivedHeadMetrics"] = REQUIRED_HEAD_METRICS
        if "body" in model.components:
            required["derivedBodyMetrics"] = REQUIRED_BODY_METRICS
        return required

    def get_profile_schema(self, model: ModelDefinition) -> Optional[Dict[str, Any]]:
        return build_human_profile_schema(model)

    def get_configuration_schema(self, model: ModelDefinition) -> Dict[str, Any]:
        sections: List[Dict[str, Any]] = []
        anatomy = model.anatomy if isinstance(model.anatomy, dict) else {}

        for sec_key, sec_meta in _HUMAN_EDITABLE_SECTIONS.items():
            raw_section = anatomy.get(sec_key)
            section_dict = raw_section if isinstance(raw_section, dict) else {}
            fields_list: List[Dict[str, Any]] = []

            for fkey, (flabel, fmin, fmax, fstep, fdesc) in sec_meta["fields"].items():
                cur_val = section_dict.get(fkey)
                num_val = (
                    float(cur_val)
                    if isinstance(cur_val, (int, float)) and not isinstance(cur_val, bool)
                    else None
                )
                fields_list.append(
                    {
                        "key": fkey,
                        "path": f"{sec_meta['id']}.{fkey}",
                        "label": flabel,
                        "description": fdesc,
                        "type": "float",
                        "min": fmin,
                        "max": fmax,
                        "step": fstep,
                        "default": num_val,
                        "value": num_val,
                        "effect": sec_meta["effect"],
                        "editable": True,
                    }
                )

            for rkey, (rlabel, rtype, rreason) in sec_meta["readOnlyFields"].items():
                cur_val = section_dict.get(rkey)
                fields_list.append(
                    {
                        "key": rkey,
                        "path": f"{sec_meta['id']}.{rkey}",
                        "label": rlabel,
                        "description": rreason,
                        "type": rtype,
                        "default": cur_val,
                        "value": cur_val,
                        "effect": sec_meta["effect"],
                        "editable": False,
                        "readOnlyReason": rreason,
                    }
                )

            sections.append(
                {
                    "id": sec_meta["id"],
                    "targetFile": sec_meta["targetFile"],
                    "sectionKey": sec_key,
                    "kind": "numeric",
                    "label": sec_meta["label"],
                    "description": sec_meta["description"],
                    "effect": sec_meta["effect"],
                    "editable": True,
                    "fields": fields_list,
                }
            )

        from ...services.expression_validator import build_expression_section_schema

        required_outputs = self.get_required_metric_outputs(model)
        allowed_inputs = self.get_allowed_expression_inputs(model)
        for expr_sec_key in self.get_expression_sections(model):
            sec_label, sec_desc = _HUMAN_EXPRESSION_SECTION_META.get(
                expr_sec_key, (None, None)
            )
            sections.append(
                build_expression_section_schema(
                    model,
                    expr_sec_key,
                    label=sec_label,
                    description=sec_desc,
                    required_outputs=required_outputs.get(expr_sec_key, ()),
                    plugin_allowed_inputs=allowed_inputs,
                )
            )

        from ...services.profile_validator import build_profile_configuration_sections

        prof_schema = self.get_profile_schema(model)
        if prof_schema:
            sections.extend(build_profile_configuration_sections(model, prof_schema))

        for ro_sec in _HUMAN_READONLY_SECTIONS:
            sections.append(dict(ro_sec))

        return {
            "schemaVersion": "1.0",
            "family": self.family_id,
            "modelId": model.model_id,
            "editable": True,
            "unknownFieldsPolicy": "read_only_preserve",
            "sections": sections,
        }

    def validate_configuration(self, model: ModelDefinition) -> List[Dict[str, Any]]:
        issues: List[Dict[str, Any]] = []
        anatomy = model.anatomy
        if not isinstance(anatomy, dict):
            issues.append(
                {
                    "severity": "error",
                    "code": "invalid_anatomy_root",
                    "path": "anatomy",
                    "message": "anatomy.yaml must be a mapping.",
                }
            )
            return issues

        for sec_key, sec_meta in _HUMAN_EDITABLE_SECTIONS.items():
            raw_sec = anatomy.get(sec_key)
            sec_path = sec_meta["id"]
            if not isinstance(raw_sec, dict):
                issues.append(
                    {
                        "severity": "error",
                        "code": "missing_configuration_section",
                        "path": sec_path,
                        "message": f"Required section '{sec_path}' must be a mapping.",
                    }
                )
                continue

            for fkey, (_, fmin, fmax, _, _) in sec_meta["fields"].items():
                fpath = f"{sec_path}.{fkey}"
                if fkey not in raw_sec:
                    issues.append(
                        {
                            "severity": "error",
                            "code": "missing_configuration_field",
                            "path": fpath,
                            "message": f"Required coefficient '{fpath}' is missing.",
                        }
                    )
                    continue
                val = raw_sec[fkey]
                if not isinstance(val, (int, float)) or isinstance(val, bool):
                    issues.append(
                        {
                            "severity": "error",
                            "code": "invalid_field_type",
                            "path": fpath,
                            "message": f"Coefficient '{fpath}' must be a finite number.",
                        }
                    )
                    continue
                fval = float(val)
                if not math.isfinite(fval):
                    issues.append(
                        {
                            "severity": "error",
                            "code": "non_finite_value",
                            "path": fpath,
                            "message": f"Coefficient '{fpath}' must be finite.",
                        }
                    )
                    continue
                if fval < fmin or fval > fmax:
                    issues.append(
                        {
                            "severity": "error",
                            "code": "value_out_of_bounds",
                            "path": fpath,
                            "message": f"Coefficient '{fpath}' ({fval}) must be within [{fmin}, {fmax}].",
                        }
                    )

            for rkey, (_, rtype, _) in sec_meta["readOnlyFields"].items():
                fpath = f"{sec_path}.{rkey}"
                if rkey not in raw_sec:
                    issues.append(
                        {
                            "severity": "error",
                            "code": "missing_configuration_field",
                            "path": fpath,
                            "message": f"Required topology field '{fpath}' is missing.",
                        }
                    )
                    continue
                rval = raw_sec[rkey]
                if rtype == "integer":
                    if not isinstance(rval, int) or isinstance(rval, bool) or rval <= 0:
                        issues.append(
                            {
                                "severity": "error",
                                "code": "invalid_topology_count",
                                "path": fpath,
                                "message": f"Topology count '{fpath}' must be a positive integer.",
                            }
                        )

        for expr_sec in self.get_expression_sections(model):
            if not isinstance(anatomy.get(expr_sec), dict) or not anatomy.get(expr_sec):
                issues.append(
                    {
                        "severity": "error",
                        "code": "missing_expression_section",
                        "path": f"anatomy.{expr_sec}",
                        "message": f"Required derived-metric section 'anatomy.{expr_sec}' is missing or empty.",
                    }
                )

        # Reuse ANAT-224E.4A profile invariants inside configuration validation/preview
        # while keeping profiles.yaml strictly read-only.
        issues.extend(self.validate_profiles(model))

        return issues

    def validate_assembly_geometry(
        self,
        model: ModelDefinition,
        assembly: Any,
    ) -> List[Dict[str, Any]]:
        issues: List[Dict[str, Any]] = []
        components = getattr(assembly, "components", {}) or {}
        attachments = getattr(assembly, "attachments", {}) or {}

        head_out = components.get("head")
        body_out = components.get("body")

        # Validate head eye transforms when present
        if head_out is not None and model.components.get("head") and model.components["head"].capabilities.get("eyeTransforms"):
            for eye_key in ("leftEye", "rightEye"):
                eye = head_out.metadata.get(eye_key)
                if not isinstance(eye, dict):
                    issues.append(
                        {
                            "severity": "error",
                            "code": "missing_eye_transform",
                            "componentId": "head",
                            "message": f"Head component metadata is missing '{eye_key}' transform.",
                        }
                    )
                    continue
                pos = eye.get("position")
                rad = eye.get("radius")
                pos_ok = (
                    isinstance(pos, (list, tuple))
                    and len(pos) == 3
                    and all(
                        isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))
                        for v in pos
                    )
                )
                rad_ok = (
                    isinstance(rad, (int, float))
                    and not isinstance(rad, bool)
                    and math.isfinite(float(rad))
                    and 0.01 <= float(rad) <= 0.60
                )
                if not pos_ok or not rad_ok:
                    issues.append(
                        {
                            "severity": "error",
                            "code": "invalid_eye_transform",
                            "componentId": "head",
                            "message": f"Head component '{eye_key}' transform has non-finite position or invalid radius.",
                        }
                    )

        # Validate body grounding metadata
        if body_out is not None:
            sole_y = body_out.metadata.get("soleY")
            top_y = body_out.metadata.get("topY")
            if (
                not isinstance(sole_y, (int, float))
                or not isinstance(top_y, (int, float))
                or not math.isfinite(float(sole_y))
                or not math.isfinite(float(top_y))
                or float(top_y) <= float(sole_y)
            ):
                issues.append(
                    {
                        "severity": "error",
                        "code": "invalid_body_grounding",
                        "componentId": "body",
                        "message": "Body component metadata has invalid or inverted soleY/topY bounds.",
                    }
                )

        # Validate head/body neck_base seam alignment when both components are generated
        if head_out is not None and body_out is not None:
            neck_att = attachments.get("neck_base")
            if neck_att is None:
                issues.append(
                    {
                        "severity": "error",
                        "code": "missing_neck_base_attachment",
                        "componentId": "body",
                        "message": "Head/body assembly is missing the required 'neck_base' attachment.",
                    }
                )
            else:
                neck_x = float(neck_att.position[0])
                neck_y = float(neck_att.position[1])
                neck_z = float(neck_att.position[2])
                raw_rx = neck_att.dimensions.get("rx")
                raw_rz_f = neck_att.dimensions.get("rzFront")
                raw_rz_b = neck_att.dimensions.get("rzBack")
                dims_valid = all(
                    isinstance(v, (int, float))
                    and not isinstance(v, bool)
                    and math.isfinite(float(v))
                    and 0.0 < float(v) <= 2.5
                    for v in (raw_rx, raw_rz_f, raw_rz_b)
                )
                seam_had_issue = False
                if not dims_valid:
                    seam_had_issue = True
                    issues.append(
                        {
                            "severity": "error",
                            "code": "invalid_neck_base_dimensions",
                            "componentId": "body",
                            "meshName": "torso",
                            "message": "Head/body 'neck_base' attachment must provide positive finite rx, rzFront, and rzBack radii within (0, 2.5].",
                        }
                    )

                torso_prof = (
                    model.profiles.get("body", {}).get("torso", {})
                    if isinstance(model.profiles, dict)
                    else {}
                )
                neck_offset = float(torso_prof.get("neckAttachYOffset", 0.08))
                expected_top_y = neck_y + neck_offset
                torso_mesh = body_out.meshes.get("torso")
                bust_mesh = head_out.meshes.get("bust")

                ring_x_mid: Optional[float] = None
                ring_z_mid: Optional[float] = None
                ring_rx: Optional[float] = None
                ring_rz_span: Optional[float] = None
                torso_top_y: Optional[float] = None

                if torso_mesh is not None:
                    torso_top_y = float(torso_mesh.bbox_max[1])
                    res_cfg = model.resolutions.get(getattr(assembly, "resolution", ""), {})
                    body_radial = int(res_cfg.get("bodyRadial", 0)) if isinstance(res_cfg, dict) else 0
                    ring_count = body_radial + 1 if body_radial > 0 else 0
                    pos = torso_mesh.positions
                    if ring_count > 1 and len(pos) >= ring_count * 3:
                        xs = [float(pos[i * 3]) for i in range(ring_count)]
                        ys = [float(pos[i * 3 + 1]) for i in range(ring_count)]
                        zs = [float(pos[i * 3 + 2]) for i in range(ring_count)]
                        if all(math.isfinite(v) for v in (*xs, *ys, *zs)):
                            torso_top_y = sum(ys) / len(ys)
                            ring_x_mid = 0.5 * (min(xs) + max(xs))
                            ring_z_mid = 0.5 * (min(zs) + max(zs))
                            ring_rx = 0.5 * (max(xs) - min(xs))
                            ring_rz_span = max(zs) - min(zs)

                    # Vertical alignment against neck_base + neckAttachYOffset.
                    # Rationale: packaged human baseline delta is ~0.000; > 0.22 signals
                    # noticeable collar shift (~0.5x neck radius), > 0.45 severs continuity.
                    seam_gap = abs(torso_top_y - expected_top_y)
                    raw_att_gap = abs(torso_top_y - neck_y)
                    if seam_gap > 0.45 or raw_att_gap > 0.60:
                        seam_had_issue = True
                        issues.append(
                            {
                                "severity": "error",
                                "code": "broken_neck_alignment",
                                "componentId": "body",
                                "meshName": "torso",
                                "message": f"Head/body neck_base alignment is broken (vertical seam delta={seam_gap:.3f}, attachment gap={raw_att_gap:.3f}).",
                                "details": {
                                    "verticalDelta": round(seam_gap, 4),
                                    "attachmentVerticalGap": round(raw_att_gap, 4),
                                },
                            }
                        )
                    elif seam_gap > 0.22:
                        seam_had_issue = True
                        issues.append(
                            {
                                "severity": "warning",
                                "code": "neck_alignment_drift",
                                "componentId": "body",
                                "meshName": "torso",
                                "message": f"Noticeable vertical seam offset at neck_base ({seam_gap:.3f}).",
                                "details": {"verticalDelta": round(seam_gap, 4)},
                            }
                        )

                    # Horizontal (X/Z) center alignment & cross-section radius continuity.
                    # Rationale: packaged human baseline horizontal offset is ~0.000 and
                    # radius ratio is 0.99 (neckScale); lateral shift > 0.35 or radius ratio
                    # outside [0.50, 1.60] creates a visibly broken collar ledge.
                    horiz_offset = 0.0
                    rx_ratio = 1.0
                    rz_ratio = 1.0
                    if (
                        dims_valid
                        and ring_x_mid is not None
                        and ring_z_mid is not None
                        and ring_rx is not None
                        and ring_rz_span is not None
                    ):
                        neck_rx = float(raw_rx)  # type: ignore[arg-type]
                        neck_rz_f = float(raw_rz_f)  # type: ignore[arg-type]
                        neck_rz_b = float(raw_rz_b)  # type: ignore[arg-type]
                        expected_z_mid = neck_z + 0.5 * (neck_rz_f - neck_rz_b)
                        horiz_offset = math.hypot(ring_x_mid - neck_x, ring_z_mid - expected_z_mid)
                        if horiz_offset > 0.35:
                            seam_had_issue = True
                            issues.append(
                                {
                                    "severity": "error",
                                    "code": "broken_neck_alignment",
                                    "componentId": "body",
                                    "meshName": "torso",
                                    "message": f"Torso top ring horizontal offset from neck_base ({horiz_offset:.3f}) exceeds blocking limit (0.35).",
                                    "details": {"horizontalOffset": round(horiz_offset, 4)},
                                }
                            )
                        elif horiz_offset > 0.12:
                            seam_had_issue = True
                            issues.append(
                                {
                                    "severity": "warning",
                                    "code": "neck_alignment_drift",
                                    "componentId": "body",
                                    "meshName": "torso",
                                    "message": f"Mild horizontal drift between torso top ring and neck_base ({horiz_offset:.3f}).",
                                    "details": {"horizontalOffset": round(horiz_offset, 4)},
                                }
                            )

                        att_rz_span = neck_rz_f + neck_rz_b
                        rx_ratio = ring_rx / neck_rx
                        rz_ratio = ring_rz_span / att_rz_span
                        if rx_ratio < 0.50 or rx_ratio > 1.60 or rz_ratio < 0.50 or rz_ratio > 1.60:
                            seam_had_issue = True
                            issues.append(
                                {
                                    "severity": "error",
                                    "code": "neck_seam_radius_mismatch",
                                    "componentId": "body",
                                    "meshName": "torso",
                                    "message": (
                                        f"Torso top ring cross-section ratios (rx={rx_ratio:.2f}, rz={rz_ratio:.2f}) "
                                        "fall outside blocking continuity bounds [0.50, 1.60]."
                                    ),
                                    "details": {
                                        "rxRatio": round(rx_ratio, 4),
                                        "rzRatio": round(rz_ratio, 4),
                                    },
                                }
                            )
                        elif rx_ratio < 0.80 or rx_ratio > 1.25 or rz_ratio < 0.80 or rz_ratio > 1.25:
                            seam_had_issue = True
                            issues.append(
                                {
                                    "severity": "warning",
                                    "code": "neck_seam_radius_drift",
                                    "componentId": "body",
                                    "meshName": "torso",
                                    "message": (
                                        f"Torso top ring cross-section ratios (rx={rx_ratio:.2f}, rz={rz_ratio:.2f}) "
                                        "show mild collar mismatch against neck_base."
                                    ),
                                    "details": {
                                        "rxRatio": round(rx_ratio, 4),
                                        "rzRatio": round(rz_ratio, 4),
                                    },
                                }
                            )

                    if bust_mesh is not None:
                        bust_bottom_y = float(bust_mesh.bbox_min[1])
                        if bust_bottom_y > float(torso_mesh.bbox_max[1]) + 0.15:
                            seam_had_issue = True
                            issues.append(
                                {
                                    "severity": "error",
                                    "code": "detached_head_body_seam",
                                    "componentId": "body",
                                    "meshName": "torso",
                                    "message": "Head bust bottom is vertically detached above torso top.",
                                }
                            )

                    if not seam_had_issue:
                        issues.append(
                            {
                                "severity": "info",
                                "code": "neck_seam_alignment_info",
                                "componentId": "body",
                                "meshName": "torso",
                                "message": (
                                    f"Head/body neck_base seam aligned "
                                    f"(verticalDelta={seam_gap:.4f}, horizontalOffset={horiz_offset:.4f}, "
                                    f"rxRatio={rx_ratio:.3f}, rzRatio={rz_ratio:.3f})."
                                ),
                                "details": {
                                    "verticalDelta": round(seam_gap, 4),
                                    "horizontalOffset": round(horiz_offset, 4),
                                    "rxRatio": round(rx_ratio, 4),
                                    "rzRatio": round(rz_ratio, 4),
                                },
                            }
                        )

        return issues
