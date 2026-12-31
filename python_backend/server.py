"""Local HTTP API server exposing Anatomia's data-driven Python character backend."""

from __future__ import annotations

import argparse
import json
import os
import re
import signal
import sys
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.parse import parse_qs, urlparse

# Support running both as `python3 -m python_backend.server` and `python3 python_backend/server.py`
if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from python_backend.api.router import APIRouter
from python_backend.models.composition import CompositionEngine
from python_backend.models.draft_storage import DraftStorage, DraftStorageError
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.services.asset_service import (
    MAX_ASSET_JSON_BODY_BYTES,
    MAX_ASSET_UPLOAD_BYTES,
    AssetNotFoundError,
    AssetPayloadTooLargeError,
    AssetValidationError,
    MeshAssetService,
)
from python_backend.services.config_preview import ConfigurationPreviewService
from python_backend.services.draft_service import (
    DraftFilesystemError,
    DraftService,
    InvalidDraftMetadataError,
    ReadOnlyModelError,
    RevisionConflictError,
)
from python_backend.services.draft_validator import DraftValidationService
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.parameter_dependencies import ParameterDependencyService
from python_backend.services.preset_service import PresetService

MAX_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB
_LOCAL_ORIGIN_RE = re.compile(r"^https?://(127\.0\.0\.1|localhost)(:\d+)?$")
_DEFAULT_MODELS_DIR = Path(__file__).resolve().parent.parent / "data" / "models"


def _is_allowed_origin(origin: Optional[str]) -> bool:
    if not origin:
        return True
    if origin == "null":
        # Packaged Electron loads renderer from file:// which reports Origin: null
        return True
    return bool(_LOCAL_ORIGIN_RE.match(origin))


def build_default_router(
    data_dir: str | Path,
    models_dir: Optional[str | Path] = None,
) -> APIRouter:
    resolved_models_dir = Path(models_dir) if models_dir else _DEFAULT_MODELS_DIR
    draft_storage = DraftStorage(data_dir, packaged_models_dir=resolved_models_dir)
    try:
        draft_storage.ensure_initialized()
    except DraftStorageError as exc:
        sys.stderr.write(f"[anatomia-python] Warning: draft storage initialization deferred: {exc}\n")
        sys.stderr.flush()

    registry = PluginRegistry()
    registry.register_family(HumanFamilyPlugin())
    loader = ModelLoader(resolved_models_dir, draft_storage=draft_storage, registry=registry)
    engine = CompositionEngine(registry)

    model_service = ModelService(loader, registry)
    preset_service = PresetService(data_dir)
    draft_service = DraftService(
        loader,
        registry,
        draft_storage,
        composition_engine=engine,
        preset_service=preset_service,
    )
    parameter_dependency_service = ParameterDependencyService(model_service, preset_service)
    config_preview_service = ConfigurationPreviewService(model_service, registry)
    draft_validation_service = DraftValidationService(
        model_service,
        registry,
        draft_storage=draft_storage,
        preset_service=preset_service,
    )
    mesh_asset_service = MeshAssetService(
        model_service,
        draft_service,
        draft_storage,
    )
    generation_service = GenerationService(registry, engine)
    return APIRouter(
        model_service,
        preset_service,
        generation_service,
        draft_service=draft_service,
        parameter_dependency_service=parameter_dependency_service,
        config_preview_service=config_preview_service,
        draft_validation_service=draft_validation_service,
        mesh_asset_service=mesh_asset_service,
    )


_CLIENT_DISCONNECT_ERRORS = (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)


class AnatomiaRequestHandler(BaseHTTPRequestHandler):
    server_version = "AnatomiaPythonBackend/2.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A002
        # Keep stdout clean for READY signal and avoid noisy per-slider request logs.
        return

    @property
    def router(self) -> APIRouter:
        return self.server.router  # type: ignore[attr-defined]

    def _set_cors_headers(self) -> None:
        origin = self.headers.get("Origin")
        if origin and _is_allowed_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
            self.send_header(
                "Access-Control-Allow-Headers",
                "Content-Type, X-Expected-Model-Revision, X-Asset-Format, X-Original-Filename",
            )

    def _send_json(self, status: int, payload: Dict[str, Any]) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self._set_cors_headers()
            self.end_headers()
            self.wfile.write(body)
        except _CLIENT_DISCONNECT_ERRORS:
            # Expected when the frontend aborts an in-flight request via AbortController.
            self.close_connection = True

    def _send_binary(
        self,
        status: int,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
        download_filename: Optional[str] = None,
    ) -> None:
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            if download_filename:
                self.send_header(
                    "Content-Disposition",
                    f'attachment; filename="{download_filename}"',
                )
            self._set_cors_headers()
            self.end_headers()
            self.wfile.write(data)
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True

    def _read_json_body(self, max_bytes: int = MAX_BODY_BYTES) -> Optional[Dict[str, Any]]:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return {}
        try:
            length = int(raw_len)
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid Content-Length header."})
            return None
        if length < 0 or length > max_bytes:
            self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "Request payload too large."})
            return None
        try:
            data = self.rfile.read(length) if length > 0 else b"{}"
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True
            return None
        try:
            parsed = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body."})
            return None
        if not isinstance(parsed, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON payload must be an object."})
            return None
        return parsed

    def _read_raw_asset_body(self) -> Optional[bytes]:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Content-Length header is required for binary asset uploads.", "code": "invalid_request"},
            )
            return None
        try:
            length = int(raw_len)
        except ValueError:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Invalid Content-Length header.", "code": "invalid_request"},
            )
            return None
        if length <= 0:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Uploaded asset payload cannot be empty.", "code": "empty_asset_payload"},
            )
            return None
        if length > MAX_ASSET_UPLOAD_BYTES:
            self._send_json(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                {
                    "error": f"Uploaded asset payload ({length} bytes) exceeds maximum allowed size ({MAX_ASSET_UPLOAD_BYTES} bytes).",
                    "code": "asset_size_exceeded",
                    "maxBytes": MAX_ASSET_UPLOAD_BYTES,
                },
            )
            return None
        try:
            return self.rfile.read(length)
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True
            return None

    def do_OPTIONS(self) -> None:  # noqa: N802
        origin = self.headers.get("Origin")
        try:
            if not _is_allowed_origin(origin):
                self.send_response(HTTPStatus.FORBIDDEN)
                self.end_headers()
                return
            self.send_response(HTTPStatus.NO_CONTENT)
            self._set_cors_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)
        try:
            # Raw verified binary download endpoint: GET /api/models/{id}/assets/{asset_id}/content
            parts = [p for p in path.strip("/").split("/") if p]
            if (
                len(parts) == 6
                and parts[0] == "api"
                and parts[1] == "models"
                and parts[3] == "assets"
                and parts[5] == "content"
            ):
                from urllib.parse import unquote
                from python_backend.api.router import _MODEL_ID_RE, _sanitize_api_error
                from python_backend.models.draft_storage import AssetIntegrityError
                from python_backend.models.loader import ModelNotFoundError
                from python_backend.schemas.asset_schema import ASSET_ID_RE

                model_id = unquote(parts[2])
                asset_id = unquote(parts[4])
                if not _MODEL_ID_RE.match(model_id):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid model id.", "code": "invalid_model_id"})
                    return
                if not ASSET_ID_RE.match(asset_id):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid asset id.", "code": "invalid_asset_id"})
                    return
                if self.router.assets is None:
                    self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "Mesh asset service is not configured.", "code": "service_unavailable"})
                    return
                try:
                    record, raw_bytes = self.router.assets.get_asset_content(model_id, asset_id)
                except AssetNotFoundError as exc:
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": _sanitize_api_error(str(exc), "Asset not found."), "code": "asset_not_found", "assetId": exc.asset_id})
                    return
                except (ModelNotFoundError, FileNotFoundError):
                    self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Model '{model_id}' not found.", "code": "model_not_found"})
                    return
                except PermissionError:
                    self._send_json(HTTPStatus.FORBIDDEN, {"error": f"Permission denied accessing model '{model_id}'.", "code": "permission_denied"})
                    return
                except AssetIntegrityError as exc:
                    self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": _sanitize_api_error(str(exc), "Committed mesh asset failed integrity verification."), "code": "asset_integrity_error"})
                    return
                # Never use untrusted originalFilename in Content-Disposition header
                self._send_binary(
                    HTTPStatus.OK,
                    raw_bytes,
                    content_type="application/octet-stream",
                    download_filename=f"{record.asset_id}.{record.format}",
                )
                return

            status, payload = self.router.handle_get(path, query=query)
            self._send_json(status, payload)
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True
        except Exception as exc:  # pragma: no cover - defensive runtime boundary
            sys.stderr.write(f"[anatomia-python] GET {path} error: {exc}\n")
            sys.stderr.flush()
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Internal backend error."})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/")
        query = parse_qs(parsed.query)
        parts = [p for p in path.strip("/").split("/") if p]
        is_asset_import = (
            len(parts) == 5
            and parts[0] == "api"
            and parts[1] == "models"
            and parts[3] == "assets"
            and parts[4] == "import"
        )
        content_type = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()

        if is_asset_import and content_type in ("application/octet-stream", "text/plain"):
            raw_bytes = self._read_raw_asset_body()
            if raw_bytes is None:
                return
            try:
                from urllib.parse import unquote
                from python_backend.api.router import _MODEL_ID_RE, _sanitize_api_error
                from python_backend.models.draft_storage import AssetIntegrityError, DraftStorageError, PathEscapeError, UnsafeIdentifierError
                from python_backend.models.loader import ModelNotFoundError

                model_id = unquote(parts[2])
                if not _MODEL_ID_RE.match(model_id):
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid model id.", "code": "invalid_model_id"})
                    return
                if self.router.assets is None:
                    self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "Mesh asset service is not configured.", "code": "service_unavailable"})
                    return
                exp_rev = self.headers.get("X-Expected-Model-Revision") or (query.get("expectedModelRevision", [None])[0])
                decl_fmt = self.headers.get("X-Asset-Format") or (query.get("format", [""])[0])
                orig_name = self.headers.get("X-Original-Filename") or (query.get("filename", [None])[0])
                created_new, result = self.router.assets.import_mesh_asset(
                    model_id,
                    raw_bytes=raw_bytes,
                    original_filename=orig_name,
                    declared_format=str(decl_fmt),
                    expected_model_revision=exp_rev,
                )
                self._send_json(HTTPStatus.CREATED if created_new else HTTPStatus.OK, result)
            except _CLIENT_DISCONNECT_ERRORS:
                self.close_connection = True
            except (ModelNotFoundError, FileNotFoundError) as exc:
                msg = f"Model '{exc.model_id}' not found." if isinstance(exc, ModelNotFoundError) else "Model not found."
                self._send_json(HTTPStatus.NOT_FOUND, {"error": msg, "code": "model_not_found"})
            except ReadOnlyModelError as exc:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": _sanitize_api_error(str(exc), "Model is read-only."), "code": "read_only_model"})
            except PermissionError:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Permission denied while writing draft storage.", "code": "permission_denied"})
            except AssetPayloadTooLargeError as exc:
                self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": _sanitize_api_error(str(exc), "Uploaded asset payload too large."), "code": "asset_size_exceeded", "maxBytes": exc.max_bytes})
            except AssetValidationError as exc:
                self._send_json(HTTPStatus.UNPROCESSABLE_ENTITY, {"error": _sanitize_api_error(str(exc), "Uploaded mesh asset failed validation."), "code": exc.code, "valid": False, "validation": exc.validation})
            except RevisionConflictError as exc:
                self._send_json(
                    HTTPStatus.CONFLICT,
                    {
                        "error": _sanitize_api_error(str(exc), "Draft was modified concurrently."),
                        "code": "revision_conflict",
                        "currentRevision": exc.current_revision,
                        "currentManifestRevision": exc.current_manifest_revision,
                        "currentModelRevision": exc.current_model_revision,
                        "currentMetadata": exc.current_metadata,
                    },
                )
            except AssetIntegrityError as exc:
                self._send_json(HTTPStatus.CONFLICT, {"error": _sanitize_api_error(str(exc), "Mesh asset integrity conflict."), "code": "asset_integrity_error"})
            except InvalidDraftMetadataError as exc:
                err_body: Dict[str, Any] = {"error": _sanitize_api_error(str(exc), "Invalid asset import request."), "code": exc.code or "invalid_request"}
                if exc.field_errors:
                    err_body["fieldErrors"] = {k: _sanitize_api_error(v, "Invalid field.") for k, v in exc.field_errors.items()}
                self._send_json(HTTPStatus.BAD_REQUEST, err_body)
            except (UnsafeIdentifierError, PathEscapeError, DraftStorageError, ValueError) as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": _sanitize_api_error(str(exc), "Invalid asset import request."), "code": "invalid_request"})
            except DraftFilesystemError as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": _sanitize_api_error(str(exc), "Draft storage operation failed."), "code": "storage_error"})
            except Exception as exc:  # pragma: no cover - defensive runtime boundary
                # Never log raw uploaded mesh bytes
                sys.stderr.write(f"[anatomia-python] POST {path} binary import error: {type(exc).__name__}\n")
                sys.stderr.flush()
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Internal backend error."})
            return

        body = self._read_json_body(
            max_bytes=MAX_ASSET_JSON_BODY_BYTES if is_asset_import else MAX_BODY_BYTES
        )
        if body is None:
            return
        try:
            status, payload = self.router.handle_post(path, body)
            self._send_json(status, payload)
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True
        except Exception as exc:  # pragma: no cover - defensive runtime boundary
            sys.stderr.write(f"[anatomia-python] POST {path} error: {type(exc).__name__}\n")
            sys.stderr.flush()
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Internal backend error."})

    def do_PATCH(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/")
        body = self._read_json_body()
        if body is None:
            return
        try:
            status, payload = self.router.handle_patch(path, body)
            self._send_json(status, payload)
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True
        except Exception as exc:  # pragma: no cover - defensive runtime boundary
            sys.stderr.write(f"[anatomia-python] PATCH {path} error: {exc}\n")
            sys.stderr.flush()
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Internal backend error."})

    def do_DELETE(self) -> None:  # noqa: N802
        path = urlparse(self.path).path.rstrip("/")
        body = self._read_json_body()
        if body is None:
            return
        try:
            status, payload = self.router.handle_delete(path, body=body)
            self._send_json(status, payload)
        except _CLIENT_DISCONNECT_ERRORS:
            self.close_connection = True
        except Exception as exc:  # pragma: no cover - defensive runtime boundary
            sys.stderr.write(f"[anatomia-python] DELETE {path} error: {exc}\n")
            sys.stderr.flush()
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "Internal backend error."})


class AnatomiaHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], router: APIRouter) -> None:
        super().__init__(server_address, AnatomiaRequestHandler)
        self.router = router

    def handle_error(self, request: Any, client_address: Any) -> None:
        exc_type = sys.exc_info()[0]
        if exc_type is not None and issubclass(exc_type, _CLIENT_DISCONNECT_ERRORS):
            return
        super().handle_error(request, client_address)


def main() -> None:
    parser = argparse.ArgumentParser(description="Anatomia Python backend server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("ANATOMIA_PY_PORT", "0")), help="Bind port (0 for auto)")
    parser.add_argument(
        "--data-dir",
        default=os.environ.get("ANATOMIA_DATA_DIR", str(Path.home() / ".anatomia")),
        help="Directory for persistent preset storage",
    )
    parser.add_argument(
        "--models-dir",
        default=os.environ.get("ANATOMIA_MODELS_DIR", str(_DEFAULT_MODELS_DIR)),
        help="Directory containing versioned YAML model definitions",
    )
    args = parser.parse_args()

    router = build_default_router(args.data_dir, args.models_dir)
    httpd = AnatomiaHTTPServer((args.host, args.port), router)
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
