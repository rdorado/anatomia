"""Human family procedural profile schema contract (ANAT-224E.4A / ANAT-224E.4B).

Declares fixed station counts, immutable structural fields, normalized station
invariants, conservative numeric dimension bounds, torso monotonic ratio
constraints, digit/toe tuple structures, exact symbolic derived-metric
references, and editable numeric shaping metadata for `data/models/human/profiles.yaml`.

Kept strictly inside `python_backend/plugins/human/` so generic validation,
preview, save, and UI layers never hardcode human anatomy or station counts.
"""

from __future__ import annotations

from typing import Any, Dict, List, Tuple

from ...schemas.model_schema import ModelDefinition

# Fixed human loft station counts (must remain immutable to match procedural plugins)
HUMAN_HEAD_STATION_COUNT = 15
HUMAN_TORSO_STATION_COUNT = 9
HUMAN_ARM_STATION_COUNT = 9
HUMAN_LEG_STATION_COUNT = 11
HUMAN_NECK_JOINT_STATION_INDEX = 12

# Exact symbolic landmark lookup table consumed by `plugins/human/head.py:_build_profile_stations`
# mapped to the exact underlying `derivedHeadMetrics` keys required at runtime.
_HEAD_Y_SYMBOL_TO_METRICS: Dict[str, Tuple[str, ...]] = {
    "crownY": ("crown_y",),
    "hairlineY": ("hairline_y",),
    "browY": ("brow_y",),
    "eyeY": ("eye_y",),
    "cheekY": ("cheek_y",),
    "mouthY": ("mouth_y",),
    "chinY": ("chin_y",),
    "neckTopY": ("chin_y",),
    "neckBottomY": ("chin_y", "neck_length"),
    "bustBottomY": ("chin_y", "neck_length"),
}

_HEAD_ZFRONT_SYMBOL_TO_METRICS: Dict[str, Tuple[str, ...]] = {
    "chinZFront": ("chin_proj", "head_sz"),
}

# Exact limb multiplier enum tags consumed by `plugins/human/body.py`
_ARM_MULT_TAG_TO_METRICS: Dict[str, Tuple[str, ...]] = {
    "bicep": ("bicepMult",),
    "thick": ("armThickBase",),
    "forearm": ("forearmMult",),
    "hand": ("handScale",),
}

_LEG_MULT_TAG_TO_METRICS: Dict[str, Tuple[str, ...]] = {
    "thigh": ("thighMult",),
    "calf": ("calfMult",),
    "foot": ("footScale",),
    "none": (),
}

# Per-index structural contracts for the 15 fixed head stations
_HEAD_PER_INDEX_SPECS: Tuple[Dict[str, Any], ...] = (
    {
        "label": "Crown Pole",
        "requiredKeys": ("s", "y", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness", "scaleAbs"),
        "allowedKeys": ("s", "y", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness", "scaleAbs"),
        "immutableValues": {"y": "crownY", "scaleAbs": True},
    },
    {
        "label": "Upper Cranium",
        "requiredKeys": ("s", "yOff", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "yOff", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
    },
    {
        "label": "Hairline",
        "requiredKeys": ("s", "yOff", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "yOff", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
    },
    {
        "label": "Forehead",
        "requiredKeys": ("s", "yScale", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "yScale", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
    },
    {
        "label": "Brow Ridge",
        "requiredKeys": ("s", "y", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "y", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
        "immutableValues": {"y": "browY"},
    },
    {
        "label": "Eye Line",
        "requiredKeys": ("s", "y", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "y", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
        "immutableValues": {"y": "eyeY"},
    },
    {
        "label": "Cheekbone",
        "requiredKeys": ("s", "y", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "y", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness"),
        "immutableValues": {"y": "cheekY"},
    },
    {
        "label": "Mouth / Upper Jaw",
        "requiredKeys": ("s", "y", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness", "jawLerp", "rxMin", "rxMax"),
        "allowedKeys": ("s", "y", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness", "jawLerp", "rxMin", "rxMax"),
        "immutableValues": {"y": "mouthY"},
    },
    {
        "label": "Lower Jaw / Chin",
        "requiredKeys": ("s", "yOff", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness", "jawLerp", "chinAdd", "rxMin", "rxMax"),
        "allowedKeys": ("s", "yOff", "rx", "zFront", "zBack", "zCenter", "faceFlat", "backFullness", "jawLerp", "chinAdd", "rxMin", "rxMax"),
        "immutableValues": {"zFront": "chinZFront"},
    },
    {
        "label": "Under Chin",
        "requiredKeys": ("s", "yOff", "rx", "zFrontRatio", "zBack", "zCenter", "faceFlat", "backFullness", "chinAdd", "rxMin", "rxMax"),
        "allowedKeys": ("s", "yOff", "rx", "zFrontRatio", "zBack", "zCenter", "faceFlat", "backFullness", "chinAdd", "rxMin", "rxMax"),
    },
    {
        "label": "Upper Neck",
        "requiredKeys": ("s", "yOff", "rxNeck", "zFrontNeck", "zBackNeck", "zCenter", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "yOff", "rxNeck", "zFrontNeck", "zBackNeck", "zCenter", "faceFlat", "backFullness"),
    },
    {
        "label": "Mid Neck",
        "requiredKeys": ("s", "yLerp", "rxNeck", "zFrontNeck", "zBackNeck", "zCenter", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "yLerp", "rxNeck", "zFrontNeck", "zBackNeck", "zCenter", "faceFlat", "backFullness"),
    },
    {
        "label": "Neck Base (Joint)",
        "requiredKeys": ("s", "y", "rxNeck", "zFrontNeck", "zBackNeck", "zCenter", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "y", "rxNeck", "zFrontNeck", "zBackNeck", "zCenter", "faceFlat", "backFullness"),
        "immutableValues": {"y": "neckBottomY"},
    },
    {
        "label": "Upper Bust",
        "requiredKeys": ("s", "yLerp", "rxShoulder", "zFrontAbs", "zBackAbs", "zCenterAbs", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "yLerp", "rxShoulder", "zFrontAbs", "zBackAbs", "zCenterAbs", "faceFlat", "backFullness"),
    },
    {
        "label": "Bust Base",
        "requiredKeys": ("s", "y", "rxShoulder", "zFrontAbs", "zBackAbs", "zCenterAbs", "faceFlat", "backFullness"),
        "allowedKeys": ("s", "y", "rxShoulder", "zFrontAbs", "zBackAbs", "zCenterAbs", "faceFlat", "backFullness"),
        "immutableValues": {"y": "bustBottomY"},
    },
)

# Per-index structural contracts for the 9 fixed torso stations
_TORSO_PER_INDEX_SPECS: Tuple[Dict[str, Any], ...] = (
    {"label": "Neck Collar", "requiredKeys": ("s", "flat", "neckScale"), "allowedKeys": ("s", "flat", "neckScale")},
    {
        "label": "Trapezius Blend",
        "requiredKeys": ("s", "yLerp", "z", "rxLerp", "rxTarget", "dfLerp", "dfTarget", "dbLerp", "dbTarget", "flat"),
        "allowedKeys": ("s", "yLerp", "z", "rxLerp", "rxTarget", "dfLerp", "dfTarget", "dbLerp", "dbTarget", "flat"),
    },
    {"label": "Shoulders", "requiredKeys": ("s", "z", "rxScale", "dfScale", "dbScale", "flat"), "allowedKeys": ("s", "z", "rxScale", "dfScale", "dbScale", "flat")},
    {"label": "Chest", "requiredKeys": ("s", "z", "rxScale", "dfScale", "dbScale", "flat"), "allowedKeys": ("s", "z", "rxScale", "dfScale", "dbScale", "flat")},
    {"label": "Lower Ribs", "requiredKeys": ("s", "z", "rxScale", "dfLerp", "dbLerp", "flat"), "allowedKeys": ("s", "z", "rxScale", "dfLerp", "dbLerp", "flat")},
    {"label": "Waist", "requiredKeys": ("s", "z", "rxScale", "dfScale", "dbScale", "flat"), "allowedKeys": ("s", "z", "rxScale", "dfScale", "dbScale", "flat")},
    {"label": "Hips", "requiredKeys": ("s", "z", "rxScale", "dfScale", "dbScale", "flat"), "allowedKeys": ("s", "z", "rxScale", "dfScale", "dbScale", "flat")},
    {"label": "Lower Pelvis", "requiredKeys": ("s", "yLerp", "z", "rxScale", "dfScale", "dbScale", "flat"), "allowedKeys": ("s", "yLerp", "z", "rxScale", "dfScale", "dbScale", "flat")},
    {"label": "Pelvis Base", "requiredKeys": ("s", "z", "rxScale", "dfScale", "dbScale", "flat"), "allowedKeys": ("s", "z", "rxScale", "dfScale", "dbScale", "flat")},
)

# Per-index structural contracts for the 9 fixed arm stations
_ARM_PER_INDEX_SPECS: Tuple[Dict[str, Any], ...] = (
    {"label": "Shoulder Root", "requiredKeys": ("s", "xOff", "yOff", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "xOff", "yOff", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "bicep"}},
    {"label": "Deltoid Cap", "requiredKeys": ("s", "tx", "ty", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "ty", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "bicep"}},
    {"label": "Mid Upper Arm", "requiredKeys": ("s", "tx", "ty", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "ty", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "bicep"}},
    {"label": "Elbow", "requiredKeys": ("s", "tx", "ty", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "ty", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "thick"}},
    {"label": "Upper Forearm", "requiredKeys": ("s", "tx", "ty", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "ty", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "forearm"}},
    {"label": "Lower Forearm", "requiredKeys": ("s", "tx", "ty", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "ty", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "forearm"}},
    {"label": "Wrist", "requiredKeys": ("s", "tx", "ty", "zWrist", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "ty", "zWrist", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "hand"}},
    {"label": "Mid Palm", "requiredKeys": ("s", "wristXOff", "wristYOff", "wristZOff", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "wristXOff", "wristYOff", "wristZOff", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "hand"}},
    {"label": "Knuckles", "requiredKeys": ("s", "wristXOff", "wristYOff", "wristZOff", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "wristXOff", "wristYOff", "wristZOff", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "hand"}},
)

# Per-index structural contracts for the 11 fixed leg stations
_LEG_PER_INDEX_SPECS: Tuple[Dict[str, Any], ...] = (
    {"label": "Hip Socket", "requiredKeys": ("s", "xHipScale", "yOff", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "xHipScale", "yOff", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "thigh"}},
    {"label": "Upper Thigh", "requiredKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "thigh"}},
    {"label": "Mid Thigh", "requiredKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "thigh"}},
    {"label": "Above Knee", "requiredKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "thigh"}},
    {"label": "Knee", "requiredKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "none"}},
    {"label": "Upper Calf", "requiredKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "calf"}},
    {"label": "Lower Shin", "requiredKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "tx", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "calf"}},
    {"label": "Ankle", "requiredKeys": ("s", "xAnkleScale", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "xAnkleScale", "yFrac", "z", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "none"}},
    {"label": "Heel / Arch", "requiredKeys": ("s", "xAnkleScale", "soleYOff", "zFoot", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "xAnkleScale", "soleYOff", "zFoot", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "foot"}},
    {"label": "Forefoot", "requiredKeys": ("s", "xAnkleScale", "soleYAbs", "zFoot", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "xAnkleScale", "soleYAbs", "zFoot", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "foot"}},
    {"label": "Sole Base", "requiredKeys": ("s", "xAnkleScale", "soleYAbs", "zFoot", "rx", "rzF", "rzB", "mult", "flat"), "allowedKeys": ("s", "xAnkleScale", "soleYAbs", "zFoot", "rx", "rzF", "rzB", "mult", "flat"), "immutableValues": {"mult": "foot"}},
)


def build_human_profile_schema(model: ModelDefinition) -> Dict[str, Any]:
    """Return the human family's profile validation and numeric editing contract."""
    has_head = "head" in model.components or not model.components
    has_body = "body" in model.components or not model.components

    # Always allow both known human top-level sections ("head" and "body") so
    # head-only human variants sharing the standard human profiles.yaml remain valid,
    # while still rejecting unknown top-level sections and requiring active sections.
    allowed_top: List[str] = ["schema_version", "head", "body"]

    sections: List[Dict[str, Any]] = []
    container_allowed: Dict[str, Tuple[str, ...]] = {}

    if has_head:
        sections.append(
            {
                "path": "head",
                "label": "Head & Bust Loft Profile",
                "description": "15-station cranial, facial, neck, and bust loft shaping coefficients (station count, ordering, and neck joint index are fixed).",
                "required": True,
                "editable": True,
                "stationCount": HUMAN_HEAD_STATION_COUNT,
                "stationCountLocked": True,
                "immutableFields": {
                    "neckJointStationIndex": {
                        "type": "integer",
                        "label": "Neck Joint Station Index",
                        "value": HUMAN_NECK_JOINT_STATION_INDEX,
                        "description": "Fixed station index emitting the neck_base AttachmentPoint.",
                        "readOnlyReason": "Immutable structural attachment station index.",
                    }
                },
                "scalars": {
                    "yOffset": {"type": "float", "label": "Head Vertical Offset", "description": "Global vertical shift applied to head and bust geometry.", "unit": "studio_m", "min": -2.0, "max": 2.0, "step": 0.01, "editable": True},
                    "fullBodyTrimS": {"type": "float", "label": "Full-Body Trim S", "description": "Upper s cutoff trimming bust geometry when assembled with body.", "unit": "ratio", "strictlyPositive": True, "min": 0.50, "max": 0.99, "step": 0.005, "editable": True},
                    "radialWarpK": {"type": "float", "label": "Radial Warp Factor", "description": "Azimuthal vertex density concentration toward the front face.", "unit": "ratio", "min": 0.0, "max": 0.95, "step": 0.01, "editable": True},
                    "focusTFullBody": {"type": "float", "label": "Vertical Focus (Full Body)", "description": "Normalized vertical focus band when body is attached.", "unit": "ratio", "min": 0.05, "max": 0.95, "step": 0.01, "editable": True},
                    "focusTBust": {"type": "float", "label": "Vertical Focus (Bust Only)", "description": "Normalized vertical focus band in bust-only mode.", "unit": "ratio", "min": 0.05, "max": 0.95, "step": 0.01, "editable": True},
                    "bustDropHeight": {"type": "float", "label": "Bust Drop Height", "description": "Vertical distance from neck base to bottom of bust.", "unit": "studio_m", "strictlyPositive": True, "min": 0.05, "max": 1.50, "step": 0.01, "editable": True},
                    "chinToNeckTopOffset": {"type": "float", "label": "Chin-to-Neck Offset", "description": "Vertical drop from chin landmark to upper neck station.", "unit": "studio_m", "strictlyPositive": True, "min": 0.02, "max": 0.60, "step": 0.005, "editable": True},
                    "jawBaseRefWidth": {"type": "float", "label": "Jaw Reference Width", "description": "Positive reference divisor scaling jaw width ratios.", "unit": "studio_m", "strictlyPositive": True, "isDivisor": True, "min": 0.15, "max": 1.50, "step": 0.005, "editable": True},
                    "chinBaseRefWidth": {"type": "float", "label": "Chin Reference Width", "description": "Positive reference width for chin lateral blending.", "unit": "studio_m", "strictlyPositive": True, "isDivisor": True, "min": 0.05, "max": 0.80, "step": 0.005, "editable": True},
                },
                "requiredMetricSections": [
                    {
                        "expressionSection": "derivedHeadMetrics",
                        "metrics": (
                            "head_sx",
                            "head_sy",
                            "head_sz",
                            "jaw_half_width",
                            "chin_half_width",
                            "neck_width",
                            "neck_depth",
                            "shoulder_width",
                        ),
                    }
                ],
                "stations": {
                    "expectedCount": HUMAN_HEAD_STATION_COUNT,
                    "perIndexSpecs": _HEAD_PER_INDEX_SPECS,
                    "strictlyLessPairs": (("rxMin", "rxMax"),),
                    "symbolicFields": {
                        "y": {
                            "expressionSection": "derivedHeadMetrics",
                            "symbols": _HEAD_Y_SYMBOL_TO_METRICS,
                            "isTag": False,
                        },
                        "zFront": {
                            "expressionSection": "derivedHeadMetrics",
                            "symbols": _HEAD_ZFRONT_SYMBOL_TO_METRICS,
                            "isTag": False,
                        },
                    },
                    "fieldSpecs": {
                        "rx": {"type": "float", "label": "Lateral Radius (rx)", "description": "Horizontal half-width multiplier for this station.", "unit": "ratio", "strictlyPositive": True, "min": 0.0005, "max": 3.0, "step": 0.005, "editable": True},
                        "zFront": {"type": "float", "label": "Front Depth (zFront)", "description": "Anterior depth radius multiplier for this station.", "unit": "ratio", "strictlyPositive": True, "min": 0.0005, "max": 3.0, "step": 0.005, "editable": True},
                        "zBack": {"type": "float", "label": "Back Depth (zBack)", "description": "Posterior depth radius multiplier for this station.", "unit": "ratio", "strictlyPositive": True, "min": 0.0005, "max": 3.0, "step": 0.005, "editable": True},
                        "rxNeck": {"type": "float", "label": "Neck Width Scale (rxNeck)", "description": "Neck-width multiplier for lateral station radius.", "unit": "ratio", "strictlyPositive": True, "min": 0.20, "max": 3.0, "step": 0.01, "editable": True},
                        "zFrontNeck": {"type": "float", "label": "Neck Front Scale", "description": "Neck-depth multiplier for anterior station radius.", "unit": "ratio", "strictlyPositive": True, "min": 0.20, "max": 3.0, "step": 0.01, "editable": True},
                        "zBackNeck": {"type": "float", "label": "Neck Back Scale", "description": "Neck-depth multiplier for posterior station radius.", "unit": "ratio", "strictlyPositive": True, "min": 0.20, "max": 3.0, "step": 0.01, "editable": True},
                        "rxShoulder": {"type": "float", "label": "Shoulder Width Scale", "description": "Shoulder-width multiplier for bust station width.", "unit": "ratio", "strictlyPositive": True, "min": 0.20, "max": 3.0, "step": 0.01, "editable": True},
                        "zFrontAbs": {"type": "float", "label": "Absolute Front Depth", "description": "Fixed anterior bust depth radius.", "unit": "studio_m", "strictlyPositive": True, "min": 0.05, "max": 3.0, "step": 0.01, "editable": True},
                        "zBackAbs": {"type": "float", "label": "Absolute Back Depth", "description": "Fixed posterior bust depth radius.", "unit": "studio_m", "strictlyPositive": True, "min": 0.05, "max": 3.0, "step": 0.01, "editable": True},
                        "zFrontRatio": {"type": "float", "label": "Chin Depth Ratio", "description": "Multiplier applied to chin front projection.", "unit": "ratio", "strictlyPositive": True, "min": 0.10, "max": 2.5, "step": 0.01, "editable": True},
                        "zCenter": {"type": "float", "label": "Center Z Offset", "description": "Fore-aft centerline shift for this station.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.005, "editable": True},
                        "zCenterAbs": {"type": "float", "label": "Absolute Center Z", "description": "Fixed fore-aft centerline offset on bust stations.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.005, "editable": True},
                        "faceFlat": {"type": "float", "label": "Front Flatness", "description": "Superellipse anterior flattening coefficient [0.0, 0.5].", "unit": "ratio", "min": 0.0, "max": 0.5, "step": 0.01, "editable": True},
                        "backFullness": {"type": "float", "label": "Back Fullness", "description": "Superellipse posterior fullness coefficient [0.0, 0.5].", "unit": "ratio", "min": 0.0, "max": 0.5, "step": 0.01, "editable": True},
                        "yOff": {"type": "float", "label": "Vertical Offset (yOff)", "description": "Vertical offset relative to nearest cranial/facial landmark.", "unit": "studio_m", "min": -0.8, "max": 0.8, "step": 0.005, "editable": True},
                        "yScale": {"type": "float", "label": "Vertical Scale (yScale)", "description": "Vertical height factor multiplied by headSY.", "unit": "ratio", "strictlyPositive": True, "min": 0.1, "max": 2.5, "step": 0.01, "editable": True},
                        "yLerp": {"type": "float", "label": "Vertical Blend (yLerp)", "description": "Interpolation factor between adjacent neck/bust landmarks [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                        "jawLerp": {"type": "float", "label": "Jaw Width Blend", "description": "Jaw width ratio influence weight [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                        "chinAdd": {"type": "float", "label": "Chin Width Gain", "description": "Additive contribution of chin half-width delta.", "unit": "ratio", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "rxMin": {"type": "float", "label": "Minimum Width Clamp", "description": "Lower horizontal radius clamp (must stay < rxMax).", "unit": "studio_m", "strictlyPositive": True, "min": 0.05, "max": 3.0, "step": 0.01, "editable": True},
                        "rxMax": {"type": "float", "label": "Maximum Width Clamp", "description": "Upper horizontal radius clamp (must stay > rxMin).", "unit": "studio_m", "strictlyPositive": True, "min": 0.05, "max": 3.0, "step": 0.01, "editable": True},
                    },
                },
            }
        )

    if has_body:
        container_allowed["body"] = ("torso", "arm", "leg")
        sections.append(
            {
                "path": "body.torso",
                "label": "Body Torso Loft Profile",
                "description": "9-station torso cross-sections, neck collar scale, and strictly ascending vertical landmark ratios.",
                "required": True,
                "editable": True,
                "stationCount": HUMAN_TORSO_STATION_COUNT,
                "stationCountLocked": True,
                "scalars": {
                    "neckAttachYOffset": {"type": "float", "label": "Neck Attach Y Offset", "description": "Vertical collar overlap relative to head neck_base attachment.", "unit": "studio_m", "min": -0.5, "max": 0.5, "step": 0.005, "editable": True},
                    "shoulderDropBase": {"type": "float", "label": "Shoulder Drop Base", "description": "Base vertical drop from neck collar to shoulder station.", "unit": "studio_m", "strictlyPositive": True, "min": 0.10, "max": 2.0, "step": 0.01, "editable": True},
                    "chestRatio": {"type": "float", "label": "Chest Landmark Ratio", "description": "Normalized vertical torso ratio for chest (must be < ribsRatio).", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 1.0, "step": 0.01, "editable": True},
                    "ribsRatio": {"type": "float", "label": "Ribs Landmark Ratio", "description": "Normalized vertical torso ratio for ribs (chest < ribs < waist).", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 1.0, "step": 0.01, "editable": True},
                    "waistRatio": {"type": "float", "label": "Waist Landmark Ratio", "description": "Normalized vertical torso ratio for waist (ribs < waist < hip).", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 1.0, "step": 0.01, "editable": True},
                    "hipRatio": {"type": "float", "label": "Hip Landmark Ratio", "description": "Normalized vertical torso ratio for hips (waist < hip < pelvis).", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 1.0, "step": 0.01, "editable": True},
                    "pelvisRatio": {"type": "float", "label": "Pelvis Landmark Ratio", "description": "Normalized vertical torso ratio for pelvis base (<= 1.0).", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 1.0, "step": 0.01, "editable": True},
                },
                "monotonicSequences": [
                    {
                        "keys": ("chestRatio", "ribsRatio", "waistRatio", "hipRatio", "pelvisRatio"),
                        "strictMin": 0.0,
                        "maxInclusive": 1.0,
                    }
                ],
                "requiredMetricSections": [
                    {
                        "expressionSection": "derivedBodyMetrics",
                        "metrics": (
                            "hScale",
                            "torsoLen",
                            "shoulderW",
                            "chestW",
                            "waistW",
                            "hipW",
                            "chestDF",
                            "chestDB",
                            "waistDF",
                            "waistDB",
                            "hipDF",
                            "hipDB",
                        ),
                    }
                ],
                "stations": {
                    "expectedCount": HUMAN_TORSO_STATION_COUNT,
                    "perIndexSpecs": _TORSO_PER_INDEX_SPECS,
                    "fieldSpecs": {
                        "flat": {"type": "float", "label": "Cross-Section Flatness", "description": "Superellipse flattening weight [0.0, 0.5].", "unit": "ratio", "min": 0.0, "max": 0.5, "step": 0.01, "editable": True},
                        "neckScale": {"type": "float", "label": "Neck Collar Scale", "description": "Radius multiplier matching torso top ring to neck_base.", "unit": "ratio", "strictlyPositive": True, "min": 0.40, "max": 2.0, "step": 0.01, "editable": True},
                        "yLerp": {"type": "float", "label": "Vertical Blend (yLerp)", "description": "Interpolation factor between adjacent torso landmarks [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                        "z": {"type": "float", "label": "Center Z Offset", "description": "Fore-aft centerline offset for this torso station.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "rxLerp": {"type": "float", "label": "Width Blend (rxLerp)", "description": "Lateral interpolation from neck toward shoulder width [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                        "rxTarget": {"type": "float", "label": "Width Target Scale", "description": "Target shoulder width scale for trapezius blend.", "unit": "ratio", "strictlyPositive": True, "min": 0.10, "max": 3.0, "step": 0.01, "editable": True},
                        "dfLerp": {"type": "float", "label": "Front Depth Blend", "description": "Anterior depth interpolation weight [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                        "dfTarget": {"type": "float", "label": "Front Depth Target", "description": "Anterior depth target scale for trapezius blend.", "unit": "ratio", "strictlyPositive": True, "min": 0.10, "max": 3.0, "step": 0.01, "editable": True},
                        "dbLerp": {"type": "float", "label": "Back Depth Blend", "description": "Posterior depth interpolation weight [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                        "dbTarget": {"type": "float", "label": "Back Depth Target", "description": "Posterior depth target scale for trapezius blend.", "unit": "ratio", "strictlyPositive": True, "min": 0.10, "max": 3.0, "step": 0.01, "editable": True},
                        "rxScale": {"type": "float", "label": "Width Scale (rxScale)", "description": "Horizontal cross-section width multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.05, "max": 3.0, "step": 0.01, "editable": True},
                        "dfScale": {"type": "float", "label": "Front Depth Scale", "description": "Anterior cross-section depth multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.05, "max": 3.0, "step": 0.01, "editable": True},
                        "dbScale": {"type": "float", "label": "Back Depth Scale", "description": "Posterior cross-section depth multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.05, "max": 3.0, "step": 0.01, "editable": True},
                    },
                },
            }
        )

        sections.append(
            {
                "path": "body.arm",
                "label": "Body Arm & Hand Profile",
                "description": "9-station arm and palm loft shaping coefficients (multiplier tags, digit tuple structures, and segment ratios remain read-only).",
                "required": True,
                "editable": True,
                "stationCount": HUMAN_ARM_STATION_COUNT,
                "stationCountLocked": True,
                "scalars": {
                    "shoulderInsetX": {"type": "float", "label": "Shoulder Inset X", "description": "Medial inset of arm root inside shoulder socket.", "unit": "studio_m", "min": -0.5, "max": 1.0, "step": 0.01, "editable": True},
                    "shoulderOffsetY": {"type": "float", "label": "Shoulder Offset Y", "description": "Vertical offset of arm root relative to shoulder landmark.", "unit": "studio_m", "min": -0.5, "max": 0.5, "step": 0.01, "editable": True},
                    "wristXRatio": {"type": "float", "label": "Wrist Lateral Ratio", "description": "Arm-length multiplier for lateral wrist flare.", "unit": "ratio", "min": -0.5, "max": 1.5, "step": 0.01, "editable": True},
                    "wristYRatio": {"type": "float", "label": "Wrist Drop Ratio", "description": "Arm-length multiplier for vertical wrist drop.", "unit": "ratio", "strictlyPositive": True, "min": 0.20, "max": 1.5, "step": 0.01, "editable": True},
                    "wristZBase": {"type": "float", "label": "Wrist Base Z", "description": "Base fore-aft wrist offset scaled by hScale.", "unit": "studio_m", "min": -1.0, "max": 1.0, "step": 0.01, "editable": True},
                    "handOriginOffsetY": {"type": "float", "label": "Hand Origin Offset Y", "description": "Vertical finger origin offset relative to wrist.", "unit": "studio_m", "min": -1.5, "max": 0.5, "step": 0.01, "editable": True},
                    "handOriginOffsetZ": {"type": "float", "label": "Hand Origin Offset Z", "description": "Fore-aft finger origin offset relative to wrist.", "unit": "studio_m", "min": -0.5, "max": 0.5, "step": 0.005, "editable": True},
                    "handOriginOffsetX": {"type": "float", "label": "Hand Origin Offset X", "description": "Lateral finger origin offset relative to wrist.", "unit": "studio_m", "min": -0.5, "max": 0.5, "step": 0.005, "editable": True},
                    "splayAxisX": {"type": "float", "label": "Finger Splay Axis X", "description": "Lateral splay offset along finger length.", "unit": "ratio", "min": -1.0, "max": 1.0, "step": 0.01, "editable": True},
                    "digitSegsRatio": {
                        "type": "float",
                        "label": "Digit Segment Ratio",
                        "description": "Ratio of finger radial segments to limbRadial.",
                        "unit": "ratio",
                        "strictlyPositive": True,
                        "min": 0.10,
                        "max": 1.5,
                        "step": 0.01,
                        "editable": False,
                        "readOnlyReason": "Topology-affecting digit segment count ratio (read-only).",
                    },
                },
                "tupleLists": {
                    "fingers": {
                        "expectedCount": 4,
                        "readOnlyReason": "Finger count and tuple structure are read-only.",
                        "tupleElements": (
                            {"name": "z_off", "type": "float", "min": -1.0, "max": 1.0},
                            {"name": "length_f", "type": "float", "strictlyPositive": True, "min": 0.05, "max": 1.5},
                            {"name": "r_f", "type": "float", "strictlyPositive": True, "min": 0.005, "max": 0.30},
                            {"name": "curl", "type": "float", "min": -1.0, "max": 1.5},
                            {"name": "splay", "type": "float", "min": -1.0, "max": 1.0},
                        ),
                    }
                },
                "fixedArrays": {
                    "thumbRadii": {
                        "expectedLength": 4,
                        "readOnlyReason": "Digit tuple and radii arrays are read-only.",
                        "elementSpec": {"type": "float", "strictlyPositive": True, "min": 0.005, "max": 0.35},
                    },
                    "fingerRadiiScale": {
                        "expectedLength": 4,
                        "readOnlyReason": "Digit tuple and radii arrays are read-only.",
                        "elementSpec": {"type": "float", "strictlyPositive": True, "min": 0.05, "max": 2.0},
                    },
                    "fingerFlatten": {
                        "expectedLength": 2,
                        "readOnlyReason": "Digit flattening arrays are read-only.",
                        "elementSpec": {"type": "float", "strictlyPositive": True, "min": 0.20, "max": 2.5},
                    },
                    "thumbFlatten": {
                        "expectedLength": 2,
                        "readOnlyReason": "Digit flattening arrays are read-only.",
                        "elementSpec": {"type": "float", "strictlyPositive": True, "min": 0.20, "max": 2.5},
                    },
                },
                "requiredMetricSections": [
                    {
                        "expressionSection": "derivedBodyMetrics",
                        "metrics": ("hScale", "armLen", "armThickBase", "bicepMult", "forearmMult", "handScale"),
                    }
                ],
                "stations": {
                    "expectedCount": HUMAN_ARM_STATION_COUNT,
                    "perIndexSpecs": _ARM_PER_INDEX_SPECS,
                    "symbolicFields": {
                        "mult": {
                            "expressionSection": "derivedBodyMetrics",
                            "symbols": _ARM_MULT_TAG_TO_METRICS,
                            "isTag": True,
                        }
                    },
                    "fieldSpecs": {
                        "xOff": {"type": "float", "label": "Root Offset X", "description": "Lateral arm root offset.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "yOff": {"type": "float", "label": "Root Offset Y", "description": "Vertical arm root offset.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "tx": {"type": "float", "label": "Axis Blend X (tx)", "description": "Lateral interpolation from shoulder to wrist [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                        "ty": {"type": "float", "label": "Axis Blend Y (ty)", "description": "Vertical interpolation from shoulder to wrist [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                        "z": {"type": "float", "label": "Center Z Offset", "description": "Fore-aft centerline shift for this arm station.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "zWrist": {"type": "float", "label": "Wrist Z Scale", "description": "Multiplier applied to wristZBase.", "unit": "ratio", "min": -2.0, "max": 2.0, "step": 0.01, "editable": True},
                        "wristXOff": {"type": "float", "label": "Wrist Offset X", "description": "Lateral palm offset relative to wrist.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "wristYOff": {"type": "float", "label": "Wrist Offset Y", "description": "Vertical palm offset relative to wrist.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "wristZOff": {"type": "float", "label": "Wrist Offset Z", "description": "Fore-aft palm offset relative to wrist.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "rx": {"type": "float", "label": "Lateral Radius (rx)", "description": "Arm cross-section lateral radius multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 2.5, "step": 0.01, "editable": True},
                        "rzF": {"type": "float", "label": "Front Radius (rzF)", "description": "Arm cross-section anterior radius multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 2.5, "step": 0.01, "editable": True},
                        "rzB": {"type": "float", "label": "Back Radius (rzB)", "description": "Arm cross-section posterior radius multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 2.5, "step": 0.01, "editable": True},
                        "flat": {"type": "float", "label": "Cross-Section Flatness", "description": "Superellipse flattening weight [0.0, 0.5].", "unit": "ratio", "min": 0.0, "max": 0.5, "step": 0.01, "editable": True},
                    },
                },
            }
        )

        sections.append(
            {
                "path": "body.leg",
                "label": "Body Leg & Foot Profile",
                "description": "11-station thigh, calf, ankle, and foot loft shaping coefficients (multiplier tags, toe tuple structures, and segment ratios remain read-only).",
                "required": True,
                "editable": True,
                "stationCount": HUMAN_LEG_STATION_COUNT,
                "stationCountLocked": True,
                "scalars": {
                    "hipSocketXRatio": {"type": "float", "label": "Hip Socket X Ratio", "description": "Hip-width multiplier locating the lateral hip socket.", "unit": "ratio", "strictlyPositive": True, "min": 0.10, "max": 1.5, "step": 0.01, "editable": True},
                    "ankleXRatio": {"type": "float", "label": "Ankle X Ratio", "description": "Hip-socket multiplier locating lateral ankle stance.", "unit": "ratio", "strictlyPositive": True, "min": 0.10, "max": 2.0, "step": 0.01, "editable": True},
                    "startYLerp": {"type": "float", "label": "Hip Start Y Blend", "description": "Vertical interpolation between hip and pelvis base [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                    "digitSegsRatio": {
                        "type": "float",
                        "label": "Toe Segment Ratio",
                        "description": "Ratio of toe radial segments to limbRadial.",
                        "unit": "ratio",
                        "strictlyPositive": True,
                        "min": 0.10,
                        "max": 1.5,
                        "step": 0.01,
                        "editable": False,
                        "readOnlyReason": "Topology-affecting toe segment count ratio (read-only).",
                    },
                    "ballZBase": {"type": "float", "label": "Ball of Foot Z Base", "description": "Forward foot length multiplier scaled by footScale.", "unit": "studio_m", "strictlyPositive": True, "min": 0.10, "max": 3.0, "step": 0.01, "editable": True},
                },
                "tupleLists": {
                    "toes": {
                        "expectedCount": 5,
                        "readOnlyReason": "Toe count and tuple structure are read-only.",
                        "tupleElements": (
                            {"name": "x_off", "type": "float", "min": -1.0, "max": 1.0},
                            {"name": "length_f", "type": "float", "strictlyPositive": True, "min": 0.05, "max": 1.5},
                            {"name": "r_f", "type": "float", "strictlyPositive": True, "min": 0.005, "max": 0.30},
                        ),
                    }
                },
                "fixedArrays": {
                    "toeRadiiScale": {
                        "expectedLength": 4,
                        "readOnlyReason": "Toe radii arrays are read-only.",
                        "elementSpec": {"type": "float", "strictlyPositive": True, "min": 0.05, "max": 2.0},
                    },
                    "toeFlatten": {
                        "expectedLength": 2,
                        "readOnlyReason": "Toe flattening arrays are read-only.",
                        "elementSpec": {"type": "float", "strictlyPositive": True, "min": 0.20, "max": 2.5},
                    },
                },
                "requiredMetricSections": [
                    {
                        "expressionSection": "derivedBodyMetrics",
                        "metrics": ("legLen", "stanceMult", "thighMult", "calfMult", "footScale"),
                    }
                ],
                "stations": {
                    "expectedCount": HUMAN_LEG_STATION_COUNT,
                    "perIndexSpecs": _LEG_PER_INDEX_SPECS,
                    "symbolicFields": {
                        "mult": {
                            "expressionSection": "derivedBodyMetrics",
                            "symbols": _LEG_MULT_TAG_TO_METRICS,
                            "isTag": True,
                        }
                    },
                    "fieldSpecs": {
                        "xHipScale": {"type": "float", "label": "Hip Socket X Scale", "description": "Lateral hip socket multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.20, "max": 2.5, "step": 0.01, "editable": True},
                        "xAnkleScale": {"type": "float", "label": "Ankle X Scale", "description": "Lateral ankle/foot position multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.20, "max": 2.5, "step": 0.01, "editable": True},
                        "tx": {"type": "float", "label": "Axis Blend X (tx)", "description": "Lateral interpolation from hip socket to ankle [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                        "yOff": {"type": "float", "label": "Hip Vertical Offset", "description": "Vertical leg root offset relative to startY.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "yFrac": {"type": "float", "label": "Leg Length Fraction", "description": "Normalized drop along legLen [0, 1].", "unit": "ratio", "min": 0.0, "max": 1.0, "step": 0.01, "editable": True},
                        "soleYOff": {"type": "float", "label": "Sole Offset Y", "description": "Height above sole scaled by footScale.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "soleYAbs": {"type": "float", "label": "Absolute Sole Y", "description": "Fixed vertical height above sole plane.", "unit": "studio_m", "min": -1.0, "max": 1.0, "step": 0.01, "editable": True},
                        "z": {"type": "float", "label": "Center Z Offset", "description": "Fore-aft centerline shift for this leg station.", "unit": "studio_m", "min": -1.5, "max": 1.5, "step": 0.01, "editable": True},
                        "zFoot": {"type": "float", "label": "Foot Forward Z", "description": "Forward foot offset scaled by footScale.", "unit": "studio_m", "min": -1.5, "max": 2.0, "step": 0.01, "editable": True},
                        "rx": {"type": "float", "label": "Lateral Radius (rx)", "description": "Leg cross-section lateral radius multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 2.5, "step": 0.01, "editable": True},
                        "rzF": {"type": "float", "label": "Front Radius (rzF)", "description": "Leg cross-section anterior radius multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 2.5, "step": 0.01, "editable": True},
                        "rzB": {"type": "float", "label": "Back Radius (rzB)", "description": "Leg cross-section posterior radius multiplier.", "unit": "ratio", "strictlyPositive": True, "min": 0.01, "max": 2.5, "step": 0.01, "editable": True},
                        "flat": {"type": "float", "label": "Cross-Section Flatness", "description": "Superellipse flattening weight [0.0, 0.5].", "unit": "ratio", "min": 0.0, "max": 0.5, "step": 0.01, "editable": True},
                    },
                },
            }
        )

    return {
        "schemaVersion": "1.0",
        "family": "human",
        "modelId": model.model_id,
        "targetFile": "profiles.yaml",
        "editable": True,
        "allowedTopLevelKeys": allowed_top,
        "containerAllowedKeys": container_allowed,
        "sections": sections,
    }


def build_human_profile_summary_metadata(model: ModelDefinition) -> Dict[str, Any]:
    """Return a compact, JSON-serializable profile summary."""
    schema = build_human_profile_schema(model)
    return {
        "schemaVersion": schema["schemaVersion"],
        "targetFile": schema["targetFile"],
        "editable": bool(schema.get("editable", False)),
        "sections": [
            {
                "path": sec["path"],
                "label": sec["label"],
                "stationCount": sec["stationCount"],
                "stationCountLocked": sec["stationCountLocked"],
                "immutableFields": sorted(sec.get("immutableFields", {}).keys()),
            }
            for sec in schema["sections"]
        ],
    }
