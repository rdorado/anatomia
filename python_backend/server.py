"""Local HTTP API server exposing Anatomia's Python mesh, preset, and export backend."""

from __future__ import annotations

import argparse
import json
import os
import re
import signal
import sys
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.parse import unquote, urlparse

# Support running both as `python3 -m python_backend.server` and `python3 python_backend/server.py`
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from python_backend.body_generator import build_character_body
from python_backend.face_generator import build_head_bust
from python_backend.obj_exporter import estimate_export_stats, generate_obj
from python_backend.params import (
    BUILT_IN_PRESETS,
    DEFAULT_BODY_PARAMS,
    DEFAULT_FACE_PARAMS,
    PresetStore,
    randomize_character_params,
    sanitize_body_params,
    sanitize_face_params,
    sanitize_hex_color,
    sanitize_resolution,
)

MAX_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB
_PRESET_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,80}$")
_LOCAL_ORIGIN_RE = re.compile(r"^https?://(127\.0\.0\.1|localhost)(:\d+)?$")


def _is_allowed_origin(origin: Optional[str]) -> bool:
    if not origin:
        return True
    if origin == "null":
        # Packaged Electron loads renderer from file:// which reports Origin: null
        return True
    return bool(_LOCAL_ORIGIN_RE.match(origin))


class AnatomiaRequestHandler(BaseHTTPRequestHandler):
    server_version = "AnatomiaPythonBackend/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A002
        # Keep stdout clean for READY signal and avoid noisy per-slider request logs.
        return

    @property
    def store(self) -> PresetStore:
        return self.server.preset_store  # type: ignore[attr-defined]

    def _set_cors_headers(self) -> None:
        origin = self.headers.get("Origin")
        if origin and _is_allowed_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self._set_cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> Optional[Dict[str, Any]]:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return {}
        try:
            length = int(raw_len)
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid Content-Length header."})
            return None
        if length < 0 or length > MAX_BODY_BYTES:
            self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "Request payload too large."})
            return None
        data = self.rfile.read(length) if length > 0 else b"{}"
        try:
            parsed = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body."})
            return None
        if not isinstance(parsed, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON payload must be an object."})
            return None
        return parsed

    def do_OPTIONS(self) -> None:  # noqa: N802
        origin = self.headers.get("Origin")
        if not _is_allowed_origin(origin):
            self.send_response(HTTPStatus.FORBIDDEN)
            self.end_headers()
            return
        self.send_response(HTTPStatus.NO_CONTENT)
        self._set_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/") or "/"
        try:
            if path == "/api/health":
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "status": "ok",
                        "engine": "python",
                        "pythonVersion": sys.version.split()[0],
                        "presetsFile": self.store.storage_path(),
                    },
                )
                return

            if path == "/api/config":
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "defaultFace": DEFAULT_FACE_PARAMS,
                        "defaultBody": DEFAULT_BODY_PARAMS,
                        "builtInPresets": BUILT_IN_PRESETS,
                    },
                )
                return

            if path == "/api/presets":
                self._send_json(HTTPStatus.OK, {"presets": self.store.list_presets()})
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."})
        except Exception as exc:  # pragma: no cover - defensive runtime boundary
            sys.stderr.write(f"[anatomia-python] GET {path} error: {exc}\n")
            sys.stderr.flush()
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Internal backend error."})

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/")
        body = self._read_json_body()
        if body is None:
            return

        try:
            if path == "/api/presets":
                name = body.get("name")
                if not isinstance(name, str) or not name.strip():
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Preset name is required."})
                    return
                created = self.store.create_preset(name, body.get("face"), body.get("body"))
                self._send_json(HTTPStatus.CREATED, {"preset": created})
                return

            if path == "/api/randomize":
                raw_gender = body.get("currentGender")
                current_gender: Optional[float] = None
                if isinstance(raw_gender, (int, float)) and not isinstance(raw_gender, bool):
                    current_gender = float(raw_gender)
                result = randomize_character_params(current_gender)
                self._send_json(HTTPStatus.OK, result)
                return

            if path == "/api/mesh/stats":
                resolution = sanitize_resolution(body.get("resolution"))
                stats = estimate_export_stats(
                    resolution=resolution,
                    include_body=bool(body.get("includeBody", False)),
                    include_ears=bool(body.get("includeEars", True)),
                    include_eyes=bool(body.get("includeEyes", True)),
                    include_brows=bool(body.get("includeBrows", True)),
                    include_lashes=bool(body.get("includeLashes", True)),
                )
                self._send_json(HTTPStatus.OK, stats)
                return

            if path == "/api/mesh/generate":
                t0 = time.perf_counter()
                face = sanitize_face_params(body.get("face"))
                body_params = sanitize_body_params(body.get("body"))
                resolution = sanitize_resolution(body.get("resolution"))
                include_body = bool(body.get("includeBody", False))
                lip_color = sanitize_hex_color(body.get("lipColor"), "#b66c65")
                raw_lip_int = body.get("lipIntensity", 0.72)
                lip_intensity = float(raw_lip_int) if isinstance(raw_lip_int, (int, float)) and not isinstance(raw_lip_int, bool) else 0.72
                skin_tone = sanitize_hex_color(body.get("skinTone"), "#dfae8e")

                head = build_head_bust(
                    params=face,
                    resolution=resolution,
                    trim_for_full_body=include_body,
                    lip_color_hex=lip_color,
                    lip_intensity=lip_intensity,
                    skin_tone_hex=skin_tone,
                )

                total_verts = head.vertex_count
                total_tris = head.triangle_count
                ground_y = head.bust.bbox_min[1]

                response: Dict[str, Any] = {
                    "resolution": resolution,
                    "includeBody": include_body,
                    "head": {
                        "bust": head.bust.to_payload(),
                        "leftEar": head.left_ear.to_payload(),
                        "rightEar": head.right_ear.to_payload(),
                        "leftBrow": head.left_brow.to_payload(),
                        "rightBrow": head.right_brow.to_payload(),
                        "leftLash": head.left_lash.to_payload(),
                        "rightLash": head.right_lash.to_payload(),
                        "leftEye": {
                            "position": list(head.left_eye.position),
                            "radius": head.left_eye.radius,
                        },
                        "rightEye": {
                            "position": list(head.right_eye.position),
                            "radius": head.right_eye.radius,
                        },
                        "neckJoint": {
                            "y": head.neck_joint.y,
                            "rx": head.neck_joint.rx,
                            "rzFront": head.neck_joint.rzFront,
                            "rzBack": head.neck_joint.rzBack,
                            "zCenter": head.neck_joint.zCenter,
                        },
                        "bustBottomY": head.bust_bottom_y,
                    },
                }

                if include_body:
                    char_body = build_character_body(face, body_params, head.neck_joint, resolution)
                    response["body"] = {
                        "torso": char_body.torso.to_payload(),
                        "leftArm": char_body.left_arm.to_payload(),
                        "rightArm": char_body.right_arm.to_payload(),
                        "leftLeg": char_body.left_leg.to_payload(),
                        "rightLeg": char_body.right_leg.to_payload(),
                        "soleY": char_body.sole_y,
                        "topY": char_body.top_y,
                    }
                    total_verts += char_body.vertex_count
                    total_tris += char_body.triangle_count
                    ground_y = char_body.sole_y

                response["vertexCount"] = total_verts
                response["triangleCount"] = total_tris
                response["groundY"] = ground_y
                response["generationMs"] = round((time.perf_counter() - t0) * 1000.0, 2)

                self._send_json(HTTPStatus.OK, response)
                return

            if path == "/api/export/obj":
                face = sanitize_face_params(body.get("face"))
                body_params = sanitize_body_params(body.get("body"))
                resolution = sanitize_resolution(body.get("resolution"))
                filename = body.get("filename") if isinstance(body.get("filename"), str) else "anatomia-character.obj"
                result = generate_obj(
                    face=face,
                    body=body_params,
                    resolution=resolution,
                    include_body=bool(body.get("includeBody", False)),
                    include_ears=bool(body.get("includeEars", True)),
                    include_eyes=bool(body.get("includeEyes", True)),
                    include_brows=bool(body.get("includeBrows", True)),
                    include_lashes=bool(body.get("includeLashes", True)),
                    include_mtl=bool(body.get("includeMtl", False)),
                    filename=filename,
                )
                self._send_json(HTTPStatus.OK, result)
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."})
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except Exception as exc:  # pragma: no cover - defensive runtime boundary
            sys.stderr.write(f"[anatomia-python] POST {path} error: {exc}\n")
            sys.stderr.flush()
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Internal backend error."})

    def do_DELETE(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/")
        if path.startswith("/api/presets/"):
            preset_id = unquote(path[len("/api/presets/") :])
            if not _PRESET_ID_RE.match(preset_id):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid preset id."})
                return
            deleted = self.store.delete_preset(preset_id)
            if not deleted:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Preset not found."})
                return
            self._send_json(HTTPStatus.OK, {"deleted": True, "id": preset_id})
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."})


class AnatomiaHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], preset_store: PresetStore) -> None:
        super().__init__(server_address, AnatomiaRequestHandler)
        self.preset_store = preset_store


def main() -> None:
    parser = argparse.ArgumentParser(description="Anatomia Python backend server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("ANATOMIA_PY_PORT", "0")), help="Bind port (0 for auto)")
    parser.add_argument(
        "--data-dir",
        default=os.environ.get("ANATOMIA_DATA_DIR", str(Path.home() / ".anatomia")),
        help="Directory for persistent preset storage",
    )
    args = parser.parse_args()

    store = PresetStore(args.data_dir)
    httpd = AnatomiaHTTPServer((args.host, args.port), store)
    bound_port = httpd.server_address[1]

    def _shutdown(signum: int, frame: Any) -> None:
        httpd.server_close()
        sys.exit(0)

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    # Handshake line parsed by Electron main process and web server bridge
    print(f"ANATOMIA_SERVER_READY port={bound_port}", flush=True)
    try:
        httpd.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
