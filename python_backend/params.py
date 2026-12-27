"""Parameter schemas, defaults, randomization, resolution config, and preset persistence."""

from __future__ import annotations

import json
import os
import random
import re
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_FACE_PARAMS: Dict[str, float] = {
    "gender": 0.0,
    "age": 0.14,
    "headScaleX": 0.0,
    "headScaleY": 0.0,
    "headScaleZ": 0.0,
    "foreheadHeight": 0.0,
    "foreheadSlope": 0.0,
    "cheekboneHeight": 0.08,
    "cheekboneWidth": 0.0,
    "cheekFullness": 0.0,
    "jawWidth": 0.0,
    "jawAngle": 0.0,
    "chinWidth": 0.0,
    "chinHeight": 0.0,
    "chinProjection": 0.0,
    "eyeSize": 0.04,
    "eyeSpacing": 0.0,
    "eyeHeight": 0.0,
    "eyeDepth": 0.0,
    "eyeTilt": 0.05,
    "eyelidOpenness": 0.05,
    "lashLength": 0.42,
    "lashDensity": 0.55,
    "lashCurl": 0.5,
    "browHeight": 0.0,
    "browRidge": 0.0,
    "browThickness": 0.48,
    "browArch": 0.18,
    "browLength": 0.05,
    "browAngle": 0.05,
    "noseLength": 0.0,
    "noseWidth": 0.0,
    "noseBridge": 0.0,
    "noseBump": 0.0,
    "noseTipSize": 0.0,
    "noseTipAngle": 0.0,
    "nostrilFlare": 0.0,
    "nostrilSize": 0.0,
    "mouthWidth": 0.0,
    "mouthHeight": 0.0,
    "lipFullness": 0.08,
    "upperLipFullness": 0.06,
    "upperLipShape": 0.15,
    "lowerLipFullness": 0.1,
    "mouthCurve": 0.1,
    "mouthProtrusion": 0.0,
    "philtrumDepth": 0.15,
    "earSize": 0.0,
    "earHeight": 0.0,
    "earAngle": 0.0,
    "earLobeSize": 0.0,
    "earPoint": 0.0,
    "neckLength": 0.0,
    "neckWidth": 0.0,
    "neckDepth": 0.0,
    "adamsApple": 0.0,
    "shoulderWidth": 0.0,
    "collarbone": 0.18,
}

DEFAULT_BODY_PARAMS: Dict[str, float] = {
    "height": 0.0,
    "muscleTone": 0.35,
    "bodyWeight": 0.0,
    "torsoLength": 0.0,
    "chestSize": 0.0,
    "bustSize": 0.18,
    "waistWidth": 0.0,
    "hipWidth": 0.0,
    "abdomenDepth": 0.0,
    "gluteVolume": 0.1,
    "armLength": 0.0,
    "armThickness": 0.0,
    "bicepSize": 0.0,
    "forearmSize": 0.0,
    "handSize": 0.0,
    "legLength": 0.0,
    "thighThickness": 0.0,
    "calfSize": 0.0,
    "stanceWidth": 0.0,
    "footSize": 0.0,
}

ZERO_ONE_FACE_KEYS = {"age", "lashLength", "lashDensity", "lashCurl", "browThickness", "earPoint"}
ZERO_ONE_BODY_KEYS = {"muscleTone", "bustSize"}

VALID_RESOLUTIONS = {"low", "medium", "high"}

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


def sanitize_hex_color(value: Any, fallback: str) -> str:
    if isinstance(value, str) and _HEX_COLOR_RE.match(value.strip()):
        return value.strip()
    return fallback


def sanitize_resolution(value: Any) -> str:
    if isinstance(value, str) and value in VALID_RESOLUTIONS:
        return value
    return "medium"


def sanitize_face_params(raw: Any) -> Dict[str, float]:
    out = dict(DEFAULT_FACE_PARAMS)
    if not isinstance(raw, dict):
        return out
    for key, default_val in DEFAULT_FACE_PARAMS.items():
        val = raw.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            fval = float(val)
            if fval == fval:  # filter NaN
                lo = 0.0 if key in ZERO_ONE_FACE_KEYS else -1.0
                out[key] = clamp(fval, lo, 1.0)
            else:
                out[key] = default_val
    return out


def sanitize_body_params(raw: Any) -> Dict[str, float]:
    out = dict(DEFAULT_BODY_PARAMS)
    if not isinstance(raw, dict):
        return out
    for key, default_val in DEFAULT_BODY_PARAMS.items():
        val = raw.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            fval = float(val)
            if fval == fval:
                lo = 0.0 if key in ZERO_ONE_BODY_KEYS else -1.0
                out[key] = clamp(fval, lo, 1.0)
            else:
                out[key] = default_val
    return out


def get_gender_label(gender: float) -> str:
    if gender <= -0.25:
        return "feminine"
    if gender >= 0.25:
        return "masculine"
    return "androgynous"


def get_resolution_segments(resolution: str) -> Dict[str, int]:
    if resolution == "low":
        return {
            "radial": 68,
            "vertical": 64,
            "earU": 16,
            "earV": 22,
            "eyeSegs": 16,
            "bodyRadial": 36,
            "bodyVertical": 40,
            "limbRadial": 16,
            "limbVertical": 28,
        }
    if resolution == "high":
        return {
            "radial": 168,
            "vertical": 144,
            "earU": 32,
            "earV": 44,
            "eyeSegs": 36,
            "bodyRadial": 92,
            "bodyVertical": 98,
            "limbRadial": 38,
            "limbVertical": 62,
        }
    return {
        "radial": 128,
        "vertical": 114,
        "earU": 24,
        "earV": 32,
        "eyeSegs": 24,
        "bodyRadial": 72,
        "bodyVertical": 76,
        "limbRadial": 30,
        "limbVertical": 50,
    }


def randomize_character_params(current_gender: Optional[float] = None) -> Dict[str, Dict[str, float]]:
    def rand(spread: float, center: float = 0.0) -> float:
        return round(clamp(center + (random.random() - 0.5) * 2.0 * spread, -1.0, 1.0), 2)

    def rand01(lo: float, hi: float) -> float:
        return round(clamp(lo + random.random() * (hi - lo), 0.0, 1.0), 2)

    g = clamp(float(current_gender), -1.0, 1.0) if current_gender is not None else rand(0.95)
    return {
        "face": {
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
        },
        "body": {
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
        },
    }


def _preset(pid: str, name: str, subtitle: str, face_overrides: Dict[str, float], body_overrides: Dict[str, float]) -> Dict[str, Any]:
    return {
        "id": pid,
        "name": name,
        "subtitle": subtitle,
        "face": {**DEFAULT_FACE_PARAMS, **face_overrides},
        "body": {**DEFAULT_BODY_PARAMS, **body_overrides},
        "custom": False,
    }


BUILT_IN_PRESETS: List[Dict[str, Any]] = [
    _preset("balanced", "Androgynous", "Neutral baseline", {}, {}),
    _preset(
        "feminine",
        "Feminine",
        "Soft high cheeks & hourglass",
        {
            "gender": -0.92, "age": 0.1, "headScaleX": -0.08,
            "cheekboneHeight": 0.32, "cheekboneWidth": 0.12, "cheekFullness": 0.14,
            "jawWidth": -0.22, "jawAngle": -0.32, "chinWidth": -0.22, "chinProjection": 0.0,
            "eyeSize": 0.22, "eyeTilt": 0.28, "eyelidOpenness": 0.18,
            "lashLength": 0.72, "lashDensity": 0.78, "lashCurl": 0.75,
            "browHeight": 0.24, "browRidge": -0.32, "browThickness": 0.38, "browArch": 0.52, "browLength": 0.12,
            "noseWidth": -0.25, "noseBridge": -0.1, "noseTipSize": -0.16, "noseTipAngle": 0.28, "noseBump": -0.18,
            "lipFullness": 0.35, "upperLipShape": 0.42, "lowerLipFullness": 0.28, "mouthCurve": 0.16,
            "neckWidth": -0.2, "adamsApple": -0.5, "shoulderWidth": -0.28, "collarbone": 0.35,
        },
        {
            "height": -0.18, "muscleTone": 0.28, "bodyWeight": -0.05, "chestSize": -0.18, "bustSize": 0.68,
            "waistWidth": -0.38, "hipWidth": 0.42, "gluteVolume": 0.45, "armThickness": -0.25,
            "bicepSize": -0.22, "forearmSize": -0.22, "handSize": -0.22, "thighThickness": 0.18,
            "calfSize": -0.06, "footSize": -0.24,
        },
    ),
    _preset(
        "masculine",
        "Masculine",
        "Broad shoulders & strong jaw",
        {
            "gender": 0.92, "age": 0.26, "headScaleX": 0.1, "foreheadSlope": 0.22,
            "cheekboneWidth": 0.12, "cheekFullness": -0.14, "jawWidth": 0.36, "jawAngle": 0.48,
            "chinWidth": 0.32, "chinHeight": 0.16, "chinProjection": 0.18, "eyeDepth": 0.26,
            "eyelidOpenness": -0.1, "lashLength": 0.24, "lashDensity": 0.35, "lashCurl": 0.22,
            "browHeight": -0.2, "browRidge": 0.48, "browThickness": 0.72, "browArch": -0.15, "browAngle": 0.32,
            "noseLength": 0.16, "noseWidth": 0.2, "noseBridge": 0.32, "noseBump": 0.2, "nostrilFlare": 0.14,
            "lipFullness": -0.14, "mouthWidth": 0.14, "neckWidth": 0.34, "neckDepth": 0.22,
            "adamsApple": 0.65, "shoulderWidth": 0.38,
        },
        {
            "height": 0.28, "muscleTone": 0.68, "bodyWeight": 0.12, "chestSize": 0.42, "bustSize": 0.0,
            "waistWidth": 0.12, "hipWidth": -0.22, "gluteVolume": 0.05, "armThickness": 0.36,
            "bicepSize": 0.45, "forearmSize": 0.32, "handSize": 0.22, "thighThickness": 0.22,
            "calfSize": 0.24, "footSize": 0.22,
        },
    ),
    _preset(
        "athletic",
        "Athletic",
        "Lean sculpted physique",
        {
            "gender": 0.32, "age": 0.18, "cheekboneHeight": 0.38, "cheekFullness": -0.25,
            "jawWidth": 0.22, "jawAngle": 0.34, "chinProjection": 0.16, "browThickness": 0.56,
            "browArch": 0.1, "browAngle": 0.22, "lashLength": 0.36, "noseBridge": 0.28,
            "lipFullness": 0.06, "neckWidth": 0.18, "shoulderWidth": 0.28, "collarbone": 0.4,
        },
        {
            "height": 0.22, "muscleTone": 0.92, "bodyWeight": -0.22, "chestSize": 0.28, "bustSize": 0.12,
            "waistWidth": -0.26, "hipWidth": -0.08, "abdomenDepth": -0.25, "gluteVolume": 0.32,
            "armThickness": 0.24, "bicepSize": 0.36, "forearmSize": 0.26, "legLength": 0.16,
            "thighThickness": 0.18, "calfSize": 0.34,
        },
    ),
    _preset(
        "editorial",
        "Editorial",
        "Tall slender silhouette",
        {
            "gender": -0.45, "age": 0.16, "headScaleX": -0.14, "headScaleY": 0.14,
            "cheekboneHeight": 0.56, "cheekboneWidth": 0.34, "cheekFullness": -0.38,
            "jawWidth": -0.08, "jawAngle": 0.3, "chinWidth": -0.26, "eyeTilt": 0.42,
            "lashLength": 0.85, "lashDensity": 0.85, "lashCurl": 0.82, "browHeight": 0.24,
            "browArch": 0.65, "browThickness": 0.44, "noseWidth": -0.22, "noseBridge": 0.25,
            "lipFullness": 0.42, "upperLipShape": 0.48, "neckLength": 0.26, "collarbone": 0.52,
        },
        {
            "height": 0.48, "muscleTone": 0.24, "bodyWeight": -0.45, "torsoLength": 0.12,
            "chestSize": -0.28, "bustSize": 0.35, "waistWidth": -0.45, "hipWidth": 0.14,
            "armLength": 0.18, "armThickness": -0.36, "legLength": 0.36, "thighThickness": -0.26,
            "calfSize": -0.22,
        },
    ),
    _preset(
        "sylvan",
        "Pointed",
        "Stylized fantasy profile",
        {
            "gender": -0.55, "age": 0.05, "headScaleX": -0.1, "headScaleY": 0.12,
            "cheekboneHeight": 0.45, "cheekFullness": -0.24, "jawWidth": -0.28, "chinWidth": -0.32,
            "eyeSize": 0.34, "eyeSpacing": 0.14, "eyeTilt": 0.42, "lashLength": 0.78,
            "lashDensity": 0.7, "lashCurl": 0.72, "browHeight": 0.28, "browArch": 0.42,
            "browThickness": 0.32, "noseWidth": -0.28, "noseBridge": 0.2, "noseTipAngle": 0.2,
            "lipFullness": 0.2, "earSize": 0.36, "earAngle": 0.3, "earPoint": 0.96,
            "neckLength": 0.24, "neckWidth": -0.16,
        },
        {
            "height": 0.32, "muscleTone": 0.32, "bodyWeight": -0.36, "bustSize": 0.42,
            "waistWidth": -0.38, "hipWidth": 0.18, "armLength": 0.16, "armThickness": -0.32,
            "legLength": 0.28, "thighThickness": -0.18,
        },
    ),
]


class PresetStore:
    """Thread-safe JSON file storage for user-defined character presets."""

    def __init__(self, data_dir: str) -> None:
        self._dir = Path(data_dir).expanduser().resolve()
        self._dir.mkdir(parents=True, exist_ok=True)
        self._file = self._dir / "presets.json"
        self._lock = threading.Lock()

    def _read_unlocked(self) -> List[Dict[str, Any]]:
        if not self._file.exists():
            return []
        try:
            raw = json.loads(self._file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return []
        if not isinstance(raw, list):
            return []
        cleaned: List[Dict[str, Any]] = []
        for item in raw:
            if (
                isinstance(item, dict)
                and isinstance(item.get("id"), str)
                and isinstance(item.get("name"), str)
                and isinstance(item.get("face"), dict)
                and isinstance(item.get("body"), dict)
            ):
                cleaned.append(
                    {
                        "id": item["id"],
                        "name": item["name"][:48],
                        "subtitle": str(item.get("subtitle") or "Custom character preset")[:120],
                        "face": sanitize_face_params(item["face"]),
                        "body": sanitize_body_params(item["body"]),
                        "custom": True,
                    }
                )
        return cleaned

    def _write_unlocked(self, presets: List[Dict[str, Any]]) -> None:
        tmp_path = self._file.with_suffix(".json.tmp")
        tmp_path.write_text(json.dumps(presets, indent=2), encoding="utf-8")
        os.replace(tmp_path, self._file)

    def list_presets(self) -> List[Dict[str, Any]]:
        with self._lock:
            return self._read_unlocked()

    def create_preset(self, name: str, face: Any, body: Any) -> Dict[str, Any]:
        safe_name = name.strip()[:36]
        if not safe_name:
            raise ValueError("Preset name cannot be empty.")
        entry = {
            "id": f"custom-{int(time.time() * 1000)}-{random.randint(100, 999)}",
            "name": safe_name,
            "subtitle": "Custom character preset",
            "face": sanitize_face_params(face),
            "body": sanitize_body_params(body),
            "custom": True,
        }
        with self._lock:
            presets = self._read_unlocked()
            presets.append(entry)
            self._write_unlocked(presets)
        return entry

    def delete_preset(self, preset_id: str) -> bool:
        with self._lock:
            presets = self._read_unlocked()
            filtered = [p for p in presets if p.get("id") != preset_id]
            if len(filtered) == len(presets):
                return False
            self._write_unlocked(filtered)
            return True

    def storage_path(self) -> str:
        return str(self._file)
