"""Pure-stdlib API router for Anatomia model metadata, presets, generation, and export."""

from __future__ import annotations

import re
import sys
from http import HTTPStatus
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import unquote

from ..core.expressions import ExpressionError
from ..core.serialization.yaml_loader import YAMLLoadError
from ..models.attachments import AttachmentError
from ..models.draft_storage import DraftStorageError, PathEscapeError, UnsafeIdentifierError
from ..models.loader import ModelNotFoundError
from ..models.registry import PluginNotFoundError
from ..schemas.parameter_schema import SchemaValidationError
from ..services.draft_service import (
    DraftFilesystemError,
    DraftService,
    DuplicateDraftIdentifierError,
    InvalidDraftNameError,
)
from ..services.generation_service import GenerationService
from ..services.model_service import ModelService
from ..services.preset_service import PresetService

_PRESET_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,80}$")
_MODEL_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_ABS_POSIX_PATH_RE = re.compile(r"(?<![a-zA-Z0-9_])(?:/[a-zA-Z0-9._-]+){2,}")
_ABS_WIN_PATH_RE = re.compile(r"[a-zA-Z]:\\(?:[^\s'\":]+\\)*[^\s'\":]+")

DEFAULT_MODEL_ID = "human"


def _sanitize_api_error(message: str, fallback: str = "Request failed.") -> str:
    """Strip absolute internal filesystem paths and stack traces from API error strings."""
    if not message:
        return fallback
    first_line = str(message).splitlines()[0].strip()
    if not first_line or first_line.startswith("Traceback "):
        return fallback

    def _basename_posix(match: re.Match[str]) -> str:
        raw = match.group(0)
        # Preserve API route paths like /api/models/...
        if raw.startswith("/api/"):
            return raw
        parts = [p for p in raw.split("/") if p]
        return parts[-1] if parts else "file"

    def _basename_win(match: re.Match[str]) -> str:
        raw = match.group(0)
        parts = [p for p in raw.split("\\") if p]
        return parts[-1] if parts else "file"

    cleaned = _ABS_WIN_PATH_RE.sub(_basename_win, first_line)
    cleaned = _ABS_POSIX_PATH_RE.sub(_basename_posix, cleaned)
    return cleaned or fallback


class APIRouter:
    """Dispatches `/api/models/*` and backwards-compatible `/api/*` requests to services."""

    def __init__(
        self,
        model_service: ModelService,
        preset_service: PresetService,
        generation_service: GenerationService,
        default_model_id: str = DEFAULT_MODEL_ID,
        draft_service: Optional[DraftService] = None,
    ) -> None:
        self.models = model_service
        self.presets = preset_service
        self.generation = generation_service
        self.drafts = draft_service
        self.default_model_id = default_model_id

    def handle_get(
        self,
        path: str,
        query: Optional[Dict[str, List[str]]] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        if path == "/api/health":
            return HTTPStatus.OK, {
                "status": "ok",
                "engine": "python",
                "pythonVersion": sys.version.split()[0],
                "presetsFile": self.presets.storage_path(),
                "models": [m["modelId"] for m in self.models.list_models()],
            }

        if path == "/api/models":
            q = query or {}
            status_vals = q.get("status")
            status_filter = status_vals[0] if status_vals else None
            pub_vals = q.get("publishedOnly")
            published_only = bool(pub_vals and pub_vals[0].lower() in ("1", "true", "yes"))
            try:
                return HTTPStatus.OK, self.models.list_catalog(
                    status=status_filter,
                    published_only=published_only,
                )
            except ValueError as exc:
                return HTTPStatus.BAD_REQUEST, {"error": str(exc)}

        parts = [unquote(p) for p in path.strip("/").split("/") if p]
        if len(parts) >= 3 and parts[0] == "api" and parts[1] == "models":
            model_id = parts[2]
            if not _MODEL_ID_RE.match(model_id):
                return HTTPStatus.BAD_REQUEST, {"error": "Invalid model id."}
            try:
                if len(parts) == 3:
                    return HTTPStatus.OK, self.models.get_model_detail(model_id)
                sub = parts[3] if len(parts) == 4 else None
                if sub == "parameters":
                    return HTTPStatus.OK, self.models.get_parameters(model_id)
                if sub == "components":
                    return HTTPStatus.OK, self.models.get_components(model_id)
                if sub == "capabilities":
                    return HTTPStatus.OK, self.models.get_capabilities(model_id)
                if sub == "presets":
                    model = self.models.get_model(model_id)
                    return HTTPStatus.OK, {"presets": self.presets.list_presets(model)}
            except (ModelNotFoundError, FileNotFoundError):
                return HTTPStatus.NOT_FOUND, {"error": f"Model '{model_id}' not found."}
            except PermissionError:
                return HTTPStatus.FORBIDDEN, {
                    "error": f"Permission denied accessing model '{model_id}'."
                }
            except (YAMLLoadError, SchemaValidationError, ExpressionError, DraftStorageError) as exc:
                return HTTPStatus.UNPROCESSABLE_ENTITY, {
                    "error": _sanitize_api_error(str(exc), "Invalid model definition.")
                }

        # Backwards-compatible legacy routes
        if path == "/api/config":
            model = self.models.get_model(self.default_model_id)
            default_face, default_body = model.default_face_body()
            return HTTPStatus.OK, {
                "defaultFace": default_face,
                "defaultBody": default_body,
                "builtInPresets": [p.to_json(model.parameters) for p in model.presets],
                "model": model.to_detail_json(),
            }

        if path == "/api/presets":
            model = self.models.get_model(self.default_model_id)
            return HTTPStatus.OK, {"presets": self.presets.list_presets(model)}

        return HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."}

    def handle_post(self, path: str, body: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
        parts = [unquote(p) for p in path.strip("/").split("/") if p]
        try:
            if len(parts) >= 4 and parts[0] == "api" and parts[1] == "models":
                model_id = parts[2]
                if not _MODEL_ID_RE.match(model_id):
                    return HTTPStatus.BAD_REQUEST, {"error": "Invalid model id."}
                action = "/".join(parts[3:])

                if action == "drafts":
                    if self.drafts is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Draft creation service is not configured."
                        }
                    created_draft = self.drafts.create_draft_from_model(
                        model_id,
                        name=body.get("name"),
                        requested_model_id=body.get("modelId"),
                        requested_draft_id=body.get("draftId"),
                    )
                    return HTTPStatus.CREATED, created_draft

                model = self.models.get_model(model_id)

                if action == "presets":
                    name = body.get("name")
                    if not isinstance(name, str) or not name.strip():
                        return HTTPStatus.BAD_REQUEST, {"error": "Preset name is required."}
                    created = self.presets.create_preset(
                        model=model,
                        name=name,
                        raw_values=body.get("values"),
                        face=body.get("face"),
                        body=body.get("body"),
                        subtitle=str(body.get("subtitle") or "Custom"),
                    )
                    return HTTPStatus.CREATED, {"preset": created}

                if action == "generate":
                    return HTTPStatus.OK, self.generation.generate(model, body)

                if action == "randomize":
                    return HTTPStatus.OK, self.generation.randomize(model, body)

                if action == "stats":
                    return HTTPStatus.OK, self.generation.estimate_stats(model, body)

                if action == "export/obj":
                    return HTTPStatus.OK, self.generation.export_obj(model, body)

                return HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."}

            # Backwards-compatible legacy routes
            model = self.models.get_model(self.default_model_id)
            if path == "/api/presets":
                name = body.get("name")
                if not isinstance(name, str) or not name.strip():
                    return HTTPStatus.BAD_REQUEST, {"error": "Preset name is required."}
                created = self.presets.create_preset(
                    model=model,
                    name=name,
                    raw_values=body.get("values"),
                    face=body.get("face"),
                    body=body.get("body"),
                    subtitle=str(body.get("subtitle") or "Custom"),
                )
                return HTTPStatus.CREATED, {"preset": created}

            if path == "/api/randomize":
                return HTTPStatus.OK, self.generation.randomize(model, body)

            if path == "/api/mesh/stats":
                return HTTPStatus.OK, self.generation.estimate_stats(model, body)

            if path == "/api/mesh/generate":
                return HTTPStatus.OK, self.generation.generate(model, body)

            if path == "/api/export/obj":
                return HTTPStatus.OK, self.generation.export_obj(model, body)

            return HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."}
        except (ModelNotFoundError, FileNotFoundError) as exc:
            msg = f"Model '{exc.model_id}' not found." if isinstance(exc, ModelNotFoundError) else "Model not found."
            return HTTPStatus.NOT_FOUND, {"error": msg}
        except PermissionError:
            return HTTPStatus.FORBIDDEN, {
                "error": "Permission denied while accessing model storage."
            }
        except DuplicateDraftIdentifierError as exc:
            return HTTPStatus.CONFLICT, {
                "error": _sanitize_api_error(str(exc), "Draft identifier already exists.")
            }
        except InvalidDraftNameError as exc:
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(str(exc), "Invalid draft name.")
            }
        except (UnsafeIdentifierError, PathEscapeError) as exc:
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(str(exc), "Unsafe identifier or path rejected.")
            }
        except DraftFilesystemError as exc:
            return HTTPStatus.INTERNAL_SERVER_ERROR, {
                "error": _sanitize_api_error(str(exc), "Draft storage operation failed.")
            }
        except PluginNotFoundError as exc:
            msg = str(exc.args[0]) if exc.args else str(exc)
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(msg, "Required model plugin is unavailable.")
            }
        except (ValueError, AttachmentError, SchemaValidationError, YAMLLoadError, ExpressionError, DraftStorageError) as exc:
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(str(exc), "Invalid request or model definition.")
            }

    def handle_delete(self, path: str) -> Tuple[int, Dict[str, Any]]:
        parts = [unquote(p) for p in path.strip("/").split("/") if p]
        if len(parts) == 5 and parts[0] == "api" and parts[1] == "models" and parts[3] == "presets":
            model_id, preset_id = parts[2], parts[4]
            if not _MODEL_ID_RE.match(model_id):
                return HTTPStatus.BAD_REQUEST, {"error": "Invalid model id."}
            if not _PRESET_ID_RE.match(preset_id):
                return HTTPStatus.BAD_REQUEST, {"error": "Invalid preset id."}
            deleted = self.presets.delete_preset(model_id, preset_id)
            if not deleted:
                return HTTPStatus.NOT_FOUND, {"error": "Preset not found."}
            return HTTPStatus.OK, {"deleted": True, "id": preset_id, "modelId": model_id}

        if len(parts) == 3 and parts[0] == "api" and parts[1] == "presets":
            preset_id = parts[2]
            if not _PRESET_ID_RE.match(preset_id):
                return HTTPStatus.BAD_REQUEST, {"error": "Invalid preset id."}
            deleted = self.presets.delete_preset(self.default_model_id, preset_id)
            if not deleted:
                return HTTPStatus.NOT_FOUND, {"error": "Preset not found."}
            return HTTPStatus.OK, {"deleted": True, "id": preset_id}

        return HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."}
