"""Compiled declarative metric evaluation for the human family plugin.

Compiles and caches AST-validated metric graphs from `anatomy.yaml` outside
per-vertex loops so editing coefficients/formulas in YAML changes generated
geometry with minimal overhead.
"""

from __future__ import annotations

from contextlib import contextmanager
import hashlib
import json
import threading
from collections import OrderedDict
from typing import Any, Dict, Iterator, Set, Tuple

from ...core.expressions import CompiledMetricGraph
from ...schemas.model_schema import ModelDefinition
from ...services.expression_validator import get_allowed_expression_parameters

_BYPASS_GRAPH_CACHE = threading.local()


@contextmanager
def isolated_metric_graph_evaluation() -> Iterator[None]:
    """Thread-local guard preventing preview/validation runs from polluting `_GRAPH_CACHE`."""
    prev = getattr(_BYPASS_GRAPH_CACHE, "active", False)
    _BYPASS_GRAPH_CACHE.active = True
    try:
        yield
    finally:
        _BYPASS_GRAPH_CACHE.active = prev

REQUIRED_HEAD_METRICS: Tuple[str, ...] = (
    "head_sx",
    "head_sy",
    "head_sz",
    "crown_y",
    "hairline_y",
    "brow_y",
    "eye_y",
    "cheek_y",
    "nose_top_y",
    "nose_length",
    "nose_tip_y",
    "nose_base_y",
    "mouth_y",
    "chin_sulcus_y",
    "chin_y",
    "jaw_y",
    "eye_x",
    "eye_radius",
    "eye_openness",
    "eye_tilt_rad",
    "eye_depth",
    "brow_ridge",
    "nose_width",
    "nose_bridge_proj",
    "nose_tip_proj",
    "nose_tip_size",
    "nose_tip_angle",
    "nose_bump",
    "nostril_flare",
    "nostril_size",
    "mouth_half_width",
    "mouth_curve",
    "upper_lip_thick",
    "lower_lip_thick",
    "lip_fullness",
    "cupid_bow",
    "mouth_protrusion",
    "philtrum_depth",
    "forehead_slope",
    "cheekbone_width",
    "cheek_fullness",
    "jaw_half_width",
    "jaw_angle",
    "chin_half_width",
    "chin_proj",
    "neck_length",
    "neck_width",
    "neck_depth",
    "adams_apple",
    "shoulder_width",
    "collarbone_val",
    "ear_scale",
    "ear_top_y",
    "ear_bottom_y",
    "ear_center_y",
    "ear_center_z",
    "ear_height",
    "ear_width",
    "ear_flare",
    "ear_lobe_scale",
)

REQUIRED_BODY_METRICS: Tuple[str, ...] = (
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
    "bustAmp",
    "gluteAmp",
    "armLen",
    "armThickBase",
    "bicepMult",
    "forearmMult",
    "handScale",
    "legLen",
    "stanceMult",
    "thighMult",
    "calfMult",
    "footScale",
)

_MAX_GRAPH_CACHE = 64
_GRAPH_LOCK = threading.Lock()
_GRAPH_CACHE: "OrderedDict[Tuple[str, str], CompiledMetricGraph]" = OrderedDict()


def clear_graph_cache() -> None:
    """Clear all cached compiled metric graphs."""
    with _GRAPH_LOCK:
        _GRAPH_CACHE.clear()


def invalidate_model_graphs(model_id: str) -> int:
    """Evict cached compiled metric graphs belonging only to `model_id`."""
    prefix = f"{model_id}:"
    with _GRAPH_LOCK:
        keys = [k for k in _GRAPH_CACHE.keys() if k[0].startswith(prefix)]
        for k in keys:
            del _GRAPH_CACHE[k]
        return len(keys)


def graph_cache_size_for_model(model_id: str) -> int:
    """Return the number of compiled metric graphs currently cached for `model_id`."""
    prefix = f"{model_id}:"
    with _GRAPH_LOCK:
        return sum(1 for k in _GRAPH_CACHE.keys() if k[0].startswith(prefix))


def _get_compiled_graph(
    expressions: Dict[str, Any],
    allowed_inputs: Set[str],
    cache_tag: str,
) -> CompiledMetricGraph:
    if getattr(_BYPASS_GRAPH_CACHE, "active", False):
        return CompiledMetricGraph(expressions, allowed_inputs)
    sig = hashlib.sha256(
        json.dumps({"exprs": expressions, "inputs": sorted(allowed_inputs)}, sort_keys=True).encode("utf-8")
    ).hexdigest()
    key = (cache_tag, sig)
    with _GRAPH_LOCK:
        graph = _GRAPH_CACHE.get(key)
        if graph is None:
            graph = CompiledMetricGraph(expressions, allowed_inputs)
            _GRAPH_CACHE[key] = graph
            _GRAPH_CACHE.move_to_end(key)
            while len(_GRAPH_CACHE) > _MAX_GRAPH_CACHE:
                _GRAPH_CACHE.popitem(last=False)
        else:
            _GRAPH_CACHE.move_to_end(key)
        return graph


def compute_head_metrics(model: ModelDefinition, params: Dict[str, Any]) -> Dict[str, float]:
    allowed_params = get_allowed_expression_parameters(model.parameters)
    numeric_inputs = {pid: float(params[pid]) for pid in allowed_params}
    exprs = model.anatomy.get("derivedHeadMetrics", {})
    graph = _get_compiled_graph(exprs, set(numeric_inputs.keys()), f"{model.model_id}:head")
    derived = graph.evaluate(numeric_inputs)
    return {
        "g": numeric_inputs["gender"],
        "age": numeric_inputs["age"],
        "headSX": derived["head_sx"],
        "headSY": derived["head_sy"],
        "headSZ": derived["head_sz"],
        "crownY": derived["crown_y"],
        "hairlineY": derived["hairline_y"],
        "browY": derived["brow_y"],
        "eyeY": derived["eye_y"],
        "cheekY": derived["cheek_y"],
        "noseTopY": derived["nose_top_y"],
        "noseTipY": derived["nose_tip_y"],
        "noseBaseY": derived["nose_base_y"],
        "mouthY": derived["mouth_y"],
        "chinSulcusY": derived["chin_sulcus_y"],
        "chinY": derived["chin_y"],
        "jawY": derived["jaw_y"],
        "eyeX": derived["eye_x"],
        "eyeRadius": derived["eye_radius"],
        "eyeOpenness": derived["eye_openness"],
        "eyeTiltRad": derived["eye_tilt_rad"],
        "eyeDepth": derived["eye_depth"],
        "browRidge": derived["brow_ridge"],
        "browThickness": numeric_inputs["browThickness"],
        "browArch": numeric_inputs["browArch"],
        "browLength": numeric_inputs["browLength"],
        "browAngle": numeric_inputs["browAngle"],
        "lashLength": numeric_inputs["lashLength"],
        "lashDensity": numeric_inputs["lashDensity"],
        "lashCurl": numeric_inputs["lashCurl"],
        "noseWidth": derived["nose_width"],
        "noseBridgeProj": derived["nose_bridge_proj"],
        "noseTipProj": derived["nose_tip_proj"],
        "noseTipSize": derived["nose_tip_size"],
        "noseTipAngle": derived["nose_tip_angle"],
        "noseBump": derived["nose_bump"],
        "nostrilFlare": derived["nostril_flare"],
        "nostrilSize": derived["nostril_size"],
        "mouthHalfWidth": derived["mouth_half_width"],
        "mouthCurve": derived["mouth_curve"],
        "upperLipThick": derived["upper_lip_thick"],
        "lowerLipThick": derived["lower_lip_thick"],
        "lipFullness": derived["lip_fullness"],
        "cupidBow": derived["cupid_bow"],
        "mouthProtrusion": derived["mouth_protrusion"],
        "philtrumDepth": derived["philtrum_depth"],
        "foreheadSlope": derived["forehead_slope"],
        "cheekboneWidth": derived["cheekbone_width"],
        "cheekFullness": derived["cheek_fullness"],
        "jawHalfWidth": derived["jaw_half_width"],
        "jawAngle": derived["jaw_angle"],
        "chinHalfWidth": derived["chin_half_width"],
        "chinProj": derived["chin_proj"],
        "neckLength": derived["neck_length"],
        "neckWidth": derived["neck_width"],
        "neckDepth": derived["neck_depth"],
        "adamsApple": derived["adams_apple"],
        "shoulderWidth": derived["shoulder_width"],
        "collarbone": derived["collarbone_val"],
        "earTopY": derived["ear_top_y"],
        "earBottomY": derived["ear_bottom_y"],
        "earCenterY": derived["ear_center_y"],
        "earCenterZ": derived["ear_center_z"],
        "earHeight": derived["ear_height"],
        "earWidth": derived["ear_width"],
        "earFlare": derived["ear_flare"],
        "earLobeScale": derived["ear_lobe_scale"],
        "earPoint": numeric_inputs["earPoint"],
    }


def compute_body_metrics(model: ModelDefinition, params: Dict[str, Any]) -> Dict[str, float]:
    allowed_params = get_allowed_expression_parameters(model.parameters)
    numeric_inputs = {pid: float(params[pid]) for pid in allowed_params}
    exprs = model.anatomy.get("derivedBodyMetrics", {})
    graph = _get_compiled_graph(exprs, set(numeric_inputs.keys()), f"{model.model_id}:body")
    return graph.evaluate(numeric_inputs)
