"""Capture deterministic baseline fixtures and benchmarks from the pre-refactor generators.

Run once before refactoring:
    python3 -m python_backend.tests.capture_baseline
"""

from __future__ import annotations

import hashlib
import json
import sys
import time
import tracemalloc
from pathlib import Path
from typing import Any, Dict, List

ROOT = Path(__file__).resolve().parent.parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from python_backend.body_generator import build_character_body
from python_backend.face_generator import build_head_bust
from python_backend.mesh_utils import MeshData
from python_backend.params import (
    BUILT_IN_PRESETS,
    DEFAULT_BODY_PARAMS,
    DEFAULT_FACE_PARAMS,
    ZERO_ONE_BODY_KEYS,
    ZERO_ONE_FACE_KEYS,
)

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "baseline.json"


def _sha256_array(arr: Any) -> str:
    return hashlib.sha256(arr.tobytes()).hexdigest()


def _mesh_digest(mesh: MeshData) -> Dict[str, Any]:
    pos = mesh.positions
    stride = max(3, (len(pos) // 3 // 24) * 3)
    sampled_pos = [
        [round(pos[i], 6), round(pos[i + 1], 6), round(pos[i + 2], 6)]
        for i in range(0, len(pos), stride)
    ][:24]
    col = mesh.colors
    sampled_col = []
    if col is not None:
        sampled_col = [
            [round(col[i], 6), round(col[i + 1], 6), round(col[i + 2], 6)]
            for i in range(0, len(col), stride)
        ][:24]
    uv = mesh.uvs
    uv_stride = max(2, (len(uv) // 2 // 16) * 2)
    sampled_uv = [[round(uv[i], 6), round(uv[i + 1], 6)] for i in range(0, len(uv), uv_stride)][:16]

    return {
        "vertexCount": mesh.vertex_count,
        "triangleCount": mesh.triangle_count,
        "positionsSha256": _sha256_array(mesh.positions),
        "uvsSha256": _sha256_array(mesh.uvs),
        "indicesSha256": _sha256_array(mesh.indices),
        "normalsSha256": _sha256_array(mesh.normals) if mesh.normals is not None else None,
        "colorsSha256": _sha256_array(mesh.colors) if mesh.colors is not None else None,
        "bboxMin": list(mesh.bbox_min),
        "bboxMax": list(mesh.bbox_max),
        "sampledPositions": sampled_pos,
        "sampledColors": sampled_col,
        "sampledUvs": sampled_uv,
    }


def _extreme_params(high: bool) -> Dict[str, Dict[str, float]]:
    val = 1.0 if high else -1.0
    face = {
        k: (1.0 if high else (0.0 if k in ZERO_ONE_FACE_KEYS else -1.0))
        for k in DEFAULT_FACE_PARAMS
    }
    body = {
        k: (1.0 if high else (0.0 if k in ZERO_ONE_BODY_KEYS else -1.0))
        for k in DEFAULT_BODY_PARAMS
    }
    # keep moderate extreme variation realistic for signed params
    if not high:
        face["headScaleX"] = -0.8
        face["headScaleY"] = -0.8
        body["height"] = -0.8
    else:
        face["headScaleX"] = 0.8
        face["headScaleY"] = 0.8
        body["height"] = 0.8
    _ = val
    return {"face": face, "body": body}


def build_cases() -> List[Dict[str, Any]]:
    preset_map = {p["id"]: p for p in BUILT_IN_PRESETS}
    ext_min = _extreme_params(False)
    ext_max = _extreme_params(True)
    return [
        {
            "id": "defaults_low_head",
            "resolution": "low",
            "includeBody": False,
            "face": dict(DEFAULT_FACE_PARAMS),
            "body": dict(DEFAULT_BODY_PARAMS),
        },
        {
            "id": "defaults_low_full",
            "resolution": "low",
            "includeBody": True,
            "face": dict(DEFAULT_FACE_PARAMS),
            "body": dict(DEFAULT_BODY_PARAMS),
        },
        {
            "id": "defaults_medium_head",
            "resolution": "medium",
            "includeBody": False,
            "face": dict(DEFAULT_FACE_PARAMS),
            "body": dict(DEFAULT_BODY_PARAMS),
        },
        {
            "id": "defaults_medium_full",
            "resolution": "medium",
            "includeBody": True,
            "face": dict(DEFAULT_FACE_PARAMS),
            "body": dict(DEFAULT_BODY_PARAMS),
        },
        {
            "id": "defaults_high_head",
            "resolution": "high",
            "includeBody": False,
            "face": dict(DEFAULT_FACE_PARAMS),
            "body": dict(DEFAULT_BODY_PARAMS),
        },
        {
            "id": "defaults_high_full",
            "resolution": "high",
            "includeBody": True,
            "face": dict(DEFAULT_FACE_PARAMS),
            "body": dict(DEFAULT_BODY_PARAMS),
        },
        {
            "id": "extreme_min_low_full",
            "resolution": "low",
            "includeBody": True,
            "face": ext_min["face"],
            "body": ext_min["body"],
        },
        {
            "id": "extreme_max_low_full",
            "resolution": "low",
            "includeBody": True,
            "face": ext_max["face"],
            "body": ext_max["body"],
        },
        {
            "id": "feminine_medium_full",
            "resolution": "medium",
            "includeBody": True,
            "face": dict(preset_map["feminine"]["face"]),
            "body": dict(preset_map["feminine"]["body"]),
        },
        {
            "id": "masculine_medium_full",
            "resolution": "medium",
            "includeBody": True,
            "face": dict(preset_map["masculine"]["face"]),
            "body": dict(preset_map["masculine"]["body"]),
        },
        {
            "id": "sylvan_low_head",
            "resolution": "low",
            "includeBody": False,
            "face": dict(preset_map["sylvan"]["face"]),
            "body": dict(preset_map["sylvan"]["body"]),
        },
    ]


def main() -> None:
    cases_out: Dict[str, Any] = {}
    benchmarks: Dict[str, Any] = {}

    for case in build_cases():
        cid = case["id"]
        res = case["resolution"]
        inc_body = case["includeBody"]
        face = case["face"]
        body = case["body"]

        trace_mem = cid in ("defaults_low_full", "defaults_medium_head")
        if trace_mem:
            tracemalloc.start()
        t0 = time.perf_counter()
        head = build_head_bust(
            params=face,
            resolution=res,
            trim_for_full_body=inc_body,
            lip_color_hex="#b66c65",
            lip_intensity=0.72,
            skin_tone_hex="#dfae8e",
        )
        t_head = (time.perf_counter() - t0) * 1000.0

        t_body = 0.0
        char_body = None
        if inc_body:
            tb0 = time.perf_counter()
            char_body = build_character_body(face, body, head.neck_joint, res)
            t_body = (time.perf_counter() - tb0) * 1000.0
        peak_mem = 0
        if trace_mem:
            _, peak_mem = tracemalloc.get_traced_memory()
            tracemalloc.stop()

        entry: Dict[str, Any] = {
            "resolution": res,
            "includeBody": inc_body,
            "face": face,
            "body": body,
            "head": {
                "bust": _mesh_digest(head.bust),
                "leftEar": _mesh_digest(head.left_ear),
                "rightEar": _mesh_digest(head.right_ear),
                "leftBrow": _mesh_digest(head.left_brow),
                "rightBrow": _mesh_digest(head.right_brow),
                "leftLash": _mesh_digest(head.left_lash),
                "rightLash": _mesh_digest(head.right_lash),
                "leftEye": {"position": list(head.left_eye.position), "radius": head.left_eye.radius},
                "rightEye": {"position": list(head.right_eye.position), "radius": head.right_eye.radius},
                "neckJoint": {
                    "y": head.neck_joint.y,
                    "rx": head.neck_joint.rx,
                    "rzFront": head.neck_joint.rzFront,
                    "rzBack": head.neck_joint.rzBack,
                    "zCenter": head.neck_joint.zCenter,
                },
                "bustBottomY": head.bust_bottom_y,
                "vertexCount": head.vertex_count,
                "triangleCount": head.triangle_count,
            },
        }
        if char_body is not None:
            entry["body"] = {
                "torso": _mesh_digest(char_body.torso),
                "leftArm": _mesh_digest(char_body.left_arm),
                "rightArm": _mesh_digest(char_body.right_arm),
                "leftLeg": _mesh_digest(char_body.left_leg),
                "rightLeg": _mesh_digest(char_body.right_leg),
                "soleY": char_body.sole_y,
                "topY": char_body.top_y,
                "vertexCount": char_body.vertex_count,
                "triangleCount": char_body.triangle_count,
            }
        cases_out[cid] = entry
        benchmarks[cid] = {
            "headMs": round(t_head, 2),
            "bodyMs": round(t_body, 2),
            "totalMs": round(t_head + t_body, 2),
            "peakKB": round(peak_mem / 1024.0, 1),
        }

    FIXTURE_PATH.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE_PATH.write_text(
        json.dumps({"version": 1, "cases": cases_out, "benchmarks": benchmarks}, indent=2),
        encoding="utf-8",
    )
    print(f"Captured {len(cases_out)} baseline fixtures to {FIXTURE_PATH}")
    for cid, bm in benchmarks.items():
        print(f"  {cid}: total={bm['totalMs']}ms (head={bm['headMs']}ms, body={bm['bodyMs']}ms), peak={bm['peakKB']}KB")


if __name__ == "__main__":
    main()
