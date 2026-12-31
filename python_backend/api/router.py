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
from ..models.draft_storage import (
    AssetIntegrityError,
    DraftStorageError,
    PathEscapeError,
    UnsafeIdentifierError,
)
from ..models.loader import ModelNotFoundError
from ..models.registry import PluginNotFoundError
from ..schemas.asset_schema import ASSET_ID_RE
from ..schemas.geometry_binding_schema import (
    DEFAULT_BINDING_PAGE_LIMIT,
    MAX_BINDING_PAGE_LIMIT,
    VALID_BINDING_ELEMENT_KINDS,
    GeometryBindingValidationError,
    is_valid_binding_id,
)
from ..schemas.parameter_schema import SchemaValidationError
from ..schemas.parameter_target_schema import (
    DEFAULT_TARGET_PAGE_LIMIT,
    MAX_TARGET_PAGE_LIMIT,
    VALID_PARAMETER_TARGET_MAPPING_TYPES,
    ParameterTargetValidationError,
)
from ..schemas.semantic_region_schema import (
    SemanticRegionValidationError,
    is_valid_region_id,
)
from ..services.geometry_binding_mutations import GeometryBindingOperationError
from ..services.geometry_binding_service import GeometryBindingService
from ..services.parameter_target_service import ParameterTargetService
from ..services.semantic_region_service import SemanticRegionOperationError
from ..services.asset_service import (
    AssetNotFoundError,
    AssetPayloadTooLargeError,
    AssetValidationError,
    MeshAssetService,
    decode_json_asset_upload,
)
from ..services.config_preview import (
    ConfigurationPreviewService,
    PreviewGeometryValidationError,
)
from ..services.draft_service import (
    DraftFilesystemError,
    DraftService,
    DuplicateDraftIdentifierError,
    DuplicateParameterIdError,
    ImmutableMetadataError,
    InvalidDraftMetadataError,
    InvalidDraftNameError,
    ParameterDeletionBlockedError,
    ParameterNotFoundError,
    ReadOnlyModelError,
    RevisionConflictError,
)
from ..services.draft_validator import DraftValidationService
from ..services.generation_service import GenerationService
from ..services.mesh_topology import (
    DEFAULT_TOPOLOGY_PAGE_LIMIT,
    MAX_TOPOLOGY_PAGE_LIMIT,
    VALID_ELEMENT_KINDS,
    TopologyInspectionError,
)
from ..services.model_service import ModelService
from ..services.parameter_dependencies import ParameterDependencyService
from ..services.preset_service import PresetService

_PRESET_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,80}$")
_MODEL_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
_PARAM_ID_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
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


def _semantic_region_operation_error_response(
    exc: SemanticRegionOperationError,
) -> Tuple[int, Dict[str, Any]]:
    body: Dict[str, Any] = {
        "error": _sanitize_api_error(str(exc), "Invalid semantic region operation."),
        "code": exc.code,
    }
    if exc.region_id is not None:
        body["regionId"] = exc.region_id
    if exc.field_errors:
        body["fieldErrors"] = {
            k: _sanitize_api_error(v, "Invalid field value.")
            for k, v in exc.field_errors.items()
        }
    if exc.diagnostics:
        body["diagnostics"] = [
            {
                **d.to_json(),
                "message": _sanitize_api_error(d.message, "Invalid semantic region field."),
            }
            for d in exc.diagnostics
        ]
    if exc.extra:
        body.update(exc.extra)
    return exc.status_code, body


def _geometry_binding_operation_error_response(
    exc: GeometryBindingOperationError,
) -> Tuple[int, Dict[str, Any]]:
    body: Dict[str, Any] = {
        "error": _sanitize_api_error(str(exc), "Invalid geometry binding operation."),
        "code": exc.code,
    }
    if exc.binding_id is not None:
        body["bindingId"] = exc.binding_id
    if exc.field_errors:
        body["fieldErrors"] = {
            k: _sanitize_api_error(v, "Invalid field value.")
            for k, v in exc.field_errors.items()
        }
    if exc.diagnostics:
        body["diagnostics"] = [
            {
                **d.to_json(),
                "message": _sanitize_api_error(d.message, "Invalid geometry binding field."),
            }
            for d in exc.diagnostics
        ]
    if exc.extra:
        body.update(exc.extra)
    return exc.status_code, body


class APIRouter:
    """Dispatches `/api/models/*` and backwards-compatible `/api/*` requests to services."""

    def __init__(
        self,
        model_service: ModelService,
        preset_service: PresetService,
        generation_service: GenerationService,
        default_model_id: str = DEFAULT_MODEL_ID,
        draft_service: Optional[DraftService] = None,
        parameter_dependency_service: Optional[ParameterDependencyService] = None,
        config_preview_service: Optional[ConfigurationPreviewService] = None,
        draft_validation_service: Optional[DraftValidationService] = None,
        mesh_asset_service: Optional[MeshAssetService] = None,
        geometry_binding_service: Optional[GeometryBindingService] = None,
        parameter_target_service: Optional[ParameterTargetService] = None,
    ) -> None:
        self.models = model_service
        self.presets = preset_service
        self.generation = generation_service
        self.drafts = draft_service
        self.parameter_dependencies = parameter_dependency_service or ParameterDependencyService(
            model_service, preset_service
        )
        self.config_preview = config_preview_service or ConfigurationPreviewService(
            model_service, model_service._registry
        )
        self.draft_validation = draft_validation_service or DraftValidationService(
            model_service,
            model_service._registry,
            preset_service=preset_service,
        )
        self.assets = mesh_asset_service or (
            MeshAssetService(
                model_service,
                draft_service,
                model_service._loader.draft_storage,
            )
            if model_service._loader.draft_storage is not None
            else None
        )
        self.geometry_bindings = geometry_binding_service or GeometryBindingService(
            model_service,
            draft_storage=model_service._loader.draft_storage,
        )
        self.parameter_targets = parameter_target_service or ParameterTargetService(
            model_service,
            draft_storage=model_service._loader.draft_storage,
        )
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
                if sub == "semantic-regions":
                    return HTTPStatus.OK, self.models.get_semantic_regions(model_id)
                if sub == "geometry-bindings":
                    q = query or {}
                    summary_only = False
                    if q.get("summaryOnly"):
                        raw_flag = q["summaryOnly"][0].strip().lower()
                        if raw_flag in ("1", "true", "yes"):
                            summary_only = True
                        elif raw_flag in ("0", "false", "no"):
                            summary_only = False
                        else:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'summaryOnly' query parameter; expected boolean.",
                                "code": "invalid_request",
                            }

                    offset = 0
                    if q.get("offset"):
                        try:
                            offset = int(q["offset"][0].strip())
                        except ValueError:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'offset' query parameter; expected non-negative integer.",
                                "code": "invalid_request",
                            }
                        if offset < 0:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "'offset' must be a non-negative integer.",
                                "code": "invalid_request",
                            }

                    limit = DEFAULT_BINDING_PAGE_LIMIT
                    if q.get("limit"):
                        try:
                            limit = int(q["limit"][0].strip())
                        except ValueError:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": f"Invalid 'limit' query parameter; expected integer in [1, {MAX_BINDING_PAGE_LIMIT}].",
                                "code": "invalid_request",
                            }
                        if limit < 1 or limit > MAX_BINDING_PAGE_LIMIT:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": f"'limit' must be between 1 and {MAX_BINDING_PAGE_LIMIT}.",
                                "code": "invalid_request",
                            }

                    region_filter: Optional[str] = None
                    if q.get("regionId"):
                        region_filter = q["regionId"][0].strip()
                        if not is_valid_region_id(region_filter):
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'regionId' query parameter.",
                                "code": "invalid_request",
                            }

                    asset_filter: Optional[str] = None
                    if q.get("assetId"):
                        asset_filter = q["assetId"][0].strip()
                        if not ASSET_ID_RE.match(asset_filter):
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'assetId' query parameter.",
                                "code": "invalid_request",
                            }

                    kind_filter: Optional[str] = None
                    if q.get("elementKind"):
                        kind_filter = q["elementKind"][0].strip().lower()
                        if kind_filter not in VALID_BINDING_ELEMENT_KINDS:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": f"Invalid 'elementKind' query parameter; expected one of {list(VALID_BINDING_ELEMENT_KINDS)}.",
                                "code": "invalid_request",
                            }

                    return HTTPStatus.OK, self.geometry_bindings.get_geometry_bindings(
                        model_id,
                        summary_only=summary_only,
                        offset=offset,
                        limit=limit,
                        region_id=region_filter,
                        asset_id=asset_filter,
                        element_kind=kind_filter,
                    )
                if sub == "parameter-targets":
                    q = query or {}
                    summary_only = False
                    if q.get("summaryOnly"):
                        raw_s = q["summaryOnly"][0].strip().lower()
                        if raw_s in ("1", "true", "yes"):
                            summary_only = True
                        elif raw_s in ("0", "false", "no"):
                            summary_only = False
                        else:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'summaryOnly' query parameter; expected boolean.",
                                "code": "invalid_request",
                            }

                    offset = 0
                    if q.get("offset"):
                        try:
                            offset = int(q["offset"][0].strip())
                        except ValueError:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'offset' query parameter; expected non-negative integer.",
                                "code": "invalid_request",
                            }
                        if offset < 0:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "'offset' must be a non-negative integer.",
                                "code": "invalid_request",
                            }

                    limit = DEFAULT_TARGET_PAGE_LIMIT
                    if q.get("limit"):
                        try:
                            limit = int(q["limit"][0].strip())
                        except ValueError:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": f"Invalid 'limit' query parameter; expected integer in [1, {MAX_TARGET_PAGE_LIMIT}].",
                                "code": "invalid_request",
                            }
                        if limit < 1 or limit > MAX_TARGET_PAGE_LIMIT:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": f"'limit' must be between 1 and {MAX_TARGET_PAGE_LIMIT}.",
                                "code": "invalid_request",
                            }

                    param_filter: Optional[str] = None
                    if q.get("parameterId"):
                        param_filter = q["parameterId"][0].strip()
                        if not _PARAM_ID_RE.match(param_filter):
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'parameterId' query parameter.",
                                "code": "invalid_request",
                            }

                    binding_filter: Optional[str] = None
                    if q.get("bindingId"):
                        binding_filter = q["bindingId"][0].strip()
                        if not is_valid_binding_id(binding_filter):
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'bindingId' query parameter.",
                                "code": "invalid_request",
                            }

                    mapping_filter: Optional[str] = None
                    if q.get("mappingType"):
                        mapping_filter = q["mappingType"][0].strip()
                        if mapping_filter not in VALID_PARAMETER_TARGET_MAPPING_TYPES:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": f"Invalid 'mappingType' query parameter; expected one of {list(VALID_PARAMETER_TARGET_MAPPING_TYPES)}.",
                                "code": "invalid_request",
                            }

                    enabled_filter: Optional[bool] = None
                    if q.get("enabled"):
                        raw_e = q["enabled"][0].strip().lower()
                        if raw_e in ("1", "true", "yes"):
                            enabled_filter = True
                        elif raw_e in ("0", "false", "no"):
                            enabled_filter = False
                        else:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'enabled' query parameter; expected boolean.",
                                "code": "invalid_request",
                            }

                    return HTTPStatus.OK, self.parameter_targets.get_parameter_targets(
                        model_id,
                        summary_only=summary_only,
                        offset=offset,
                        limit=limit,
                        parameter_id=param_filter,
                        binding_id=binding_filter,
                        mapping_type=mapping_filter,
                        enabled=enabled_filter,
                    )
                if sub == "presets":
                    model = self.models.get_model(model_id)
                    return HTTPStatus.OK, {"presets": self.presets.list_presets(model)}
                if sub == "assets":
                    if self.assets is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Mesh asset service is not configured.",
                            "code": "service_unavailable",
                        }
                    return HTTPStatus.OK, self.assets.list_assets(model_id)
                if len(parts) == 5 and parts[3] == "assets":
                    asset_id = parts[4]
                    if not ASSET_ID_RE.match(asset_id):
                        return HTTPStatus.BAD_REQUEST, {
                            "error": "Invalid asset id.",
                            "code": "invalid_asset_id",
                        }
                    if self.assets is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Mesh asset service is not configured.",
                            "code": "service_unavailable",
                        }
                    q = query or {}
                    inc_vals = q.get("includeContent")
                    include_content = False
                    if inc_vals:
                        raw_flag = inc_vals[0].strip().lower()
                        if raw_flag in ("1", "true", "yes"):
                            include_content = True
                        elif raw_flag in ("0", "false", "no"):
                            include_content = False
                        else:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'includeContent' query parameter; expected boolean.",
                                "code": "invalid_request",
                            }
                    return HTTPStatus.OK, self.assets.get_asset(
                        model_id, asset_id, include_content=include_content
                    )
                if len(parts) == 6 and parts[3] == "assets" and parts[5] == "topology":
                    asset_id = parts[4]
                    if not ASSET_ID_RE.match(asset_id):
                        return HTTPStatus.BAD_REQUEST, {
                            "error": "Invalid asset id.",
                            "code": "invalid_asset_id",
                        }
                    if self.assets is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Mesh asset service is not configured.",
                            "code": "service_unavailable",
                        }
                    q = query or {}

                    def _parse_bool_q(name: str, default: bool = False) -> Tuple[Optional[bool], Optional[str]]:
                        vals = q.get(name)
                        if not vals:
                            return default, None
                        raw_v = vals[0].strip().lower()
                        if raw_v in ("1", "true", "yes"):
                            return True, None
                        if raw_v in ("0", "false", "no"):
                            return False, None
                        return None, f"Invalid '{name}' query parameter; expected boolean."

                    summary_only, err = _parse_bool_q("summaryOnly", False)
                    if err:
                        return HTTPStatus.BAD_REQUEST, {"error": err, "code": "invalid_request"}
                    include_adj, err = _parse_bool_q("includeAdjacency", False)
                    if err:
                        return HTTPStatus.BAD_REQUEST, {"error": err, "code": "invalid_request"}
                    include_tris, err = _parse_bool_q("includeTriangles", False)
                    if err:
                        return HTTPStatus.BAD_REQUEST, {"error": err, "code": "invalid_request"}

                    offset = 0
                    if q.get("offset"):
                        try:
                            offset = int(q["offset"][0].strip())
                        except ValueError:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'offset' query parameter; expected non-negative integer.",
                                "code": "invalid_request",
                            }
                        if offset < 0:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "'offset' must be a non-negative integer.",
                                "code": "invalid_request",
                            }

                    limit = DEFAULT_TOPOLOGY_PAGE_LIMIT
                    if q.get("limit"):
                        try:
                            limit = int(q["limit"][0].strip())
                        except ValueError:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": f"Invalid 'limit' query parameter; expected integer in [1, {MAX_TOPOLOGY_PAGE_LIMIT}].",
                                "code": "invalid_request",
                            }
                        if limit < 1 or limit > MAX_TOPOLOGY_PAGE_LIMIT:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": f"'limit' must be between 1 and {MAX_TOPOLOGY_PAGE_LIMIT}.",
                                "code": "invalid_request",
                            }

                    element_kind = "all"
                    if q.get("elementKind"):
                        element_kind = q["elementKind"][0].strip().lower()
                        if element_kind not in VALID_ELEMENT_KINDS:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": f"Invalid 'elementKind' query parameter; expected one of {list(VALID_ELEMENT_KINDS)}.",
                                "code": "invalid_request",
                            }

                    return HTTPStatus.OK, self.assets.inspect_asset_topology(
                        model_id,
                        asset_id,
                        summary_only=bool(summary_only),
                        include_adjacency=bool(include_adj),
                        include_triangles=bool(include_tris),
                        offset=offset,
                        limit=limit,
                        element_kind=element_kind,
                    )
                if sub == "validate":
                    q = query or {}
                    include_geom = True
                    geom_vals = q.get("includeGeometry")
                    if geom_vals:
                        raw_flag = geom_vals[0].strip().lower()
                        if raw_flag in ("1", "true", "yes"):
                            include_geom = True
                        elif raw_flag in ("0", "false", "no"):
                            include_geom = False
                        else:
                            return HTTPStatus.BAD_REQUEST, {
                                "error": "Invalid 'includeGeometry' query parameter; expected boolean.",
                                "code": "invalid_request",
                            }
                    return HTTPStatus.OK, self.draft_validation.validate_model(
                        model_id, include_geometry=include_geom
                    )
                if len(parts) == 6 and parts[3] == "parameters" and parts[5] == "dependencies":
                    parameter_id = parts[4]
                    if not _PARAM_ID_RE.match(parameter_id):
                        return HTTPStatus.BAD_REQUEST, {
                            "error": "Invalid parameter id.",
                            "code": "invalid_parameter_id",
                        }
                    return HTTPStatus.OK, self.parameter_dependencies.analyze(
                        model_id, parameter_id
                    )
            except AssetNotFoundError as exc:
                return HTTPStatus.NOT_FOUND, {
                    "error": _sanitize_api_error(str(exc), "Asset not found."),
                    "code": "asset_not_found",
                    "assetId": exc.asset_id,
                }
            except AssetIntegrityError as exc:
                return HTTPStatus.INTERNAL_SERVER_ERROR, {
                    "error": _sanitize_api_error(str(exc), "Committed mesh asset failed integrity verification."),
                    "code": "asset_integrity_error",
                }
            except TopologyInspectionError as exc:
                return HTTPStatus.UNPROCESSABLE_ENTITY, {
                    "error": _sanitize_api_error(str(exc), "Mesh asset failed topology inspection."),
                    "code": exc.code,
                    "diagnostics": exc.diagnostics,
                }
            except InvalidDraftMetadataError as exc:
                return HTTPStatus.BAD_REQUEST, {
                    "error": _sanitize_api_error(str(exc), "Invalid request."),
                    "code": exc.code or "invalid_request",
                }
            except ParameterNotFoundError as exc:
                return HTTPStatus.NOT_FOUND, {
                    "error": _sanitize_api_error(str(exc), "Parameter not found."),
                    "code": "parameter_not_found",
                }
            except (ModelNotFoundError, FileNotFoundError):
                return HTTPStatus.NOT_FOUND, {"error": f"Model '{model_id}' not found."}
            except PermissionError:
                return HTTPStatus.FORBIDDEN, {
                    "error": f"Permission denied accessing model '{model_id}'."
                }
            except ParameterTargetValidationError as exc:
                return HTTPStatus.UNPROCESSABLE_ENTITY, {
                    "error": _sanitize_api_error(
                        str(exc), "Invalid parameter target document."
                    ),
                    "code": "invalid_parameter_targets",
                    "diagnostics": [
                        {
                            **d.to_json(),
                            "message": _sanitize_api_error(
                                d.message, "Invalid parameter target field."
                            ),
                        }
                        for d in exc.diagnostics
                    ],
                }
            except GeometryBindingValidationError as exc:
                return HTTPStatus.UNPROCESSABLE_ENTITY, {
                    "error": _sanitize_api_error(
                        str(exc), "Invalid geometry binding document."
                    ),
                    "code": "invalid_geometry_bindings",
                    "diagnostics": [
                        {
                            **d.to_json(),
                            "message": _sanitize_api_error(
                                d.message, "Invalid geometry binding field."
                            ),
                        }
                        for d in exc.diagnostics
                    ],
                }
            except SemanticRegionValidationError as exc:
                return HTTPStatus.UNPROCESSABLE_ENTITY, {
                    "error": _sanitize_api_error(
                        str(exc), "Invalid semantic region document."
                    ),
                    "code": "invalid_semantic_regions",
                    "diagnostics": [
                        {
                            **d.to_json(),
                            "message": _sanitize_api_error(
                                d.message, "Invalid semantic region field."
                            ),
                        }
                        for d in exc.diagnostics
                    ],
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
        is_semantic_region_route = (
            len(parts) >= 4
            and parts[0] == "api"
            and parts[1] == "models"
            and parts[3] == "semantic-regions"
        )
        is_geometry_binding_route = (
            len(parts) >= 4
            and parts[0] == "api"
            and parts[1] == "models"
            and parts[3] == "geometry-bindings"
        )
        is_strict_structured_route = is_semantic_region_route or is_geometry_binding_route
        try:
            if len(parts) >= 4 and parts[0] == "api" and parts[1] == "models":
                model_id = parts[2]
                if not _MODEL_ID_RE.match(model_id):
                    return HTTPStatus.BAD_REQUEST, {
                        "error": "Invalid model id.",
                        "code": "invalid_request",
                    }
                action = "/".join(parts[3:])

                if action == "geometry-bindings":
                    if self.drafts is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Draft geometry binding service is not configured.",
                            "code": "service_unavailable",
                        }
                    created_binding = self.drafts.create_draft_geometry_binding(model_id, body)
                    return HTTPStatus.CREATED, created_binding

                if action == "geometry-bindings/bulk":
                    if self.drafts is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Draft geometry binding service is not configured.",
                            "code": "service_unavailable",
                        }
                    bulk_result = self.drafts.bulk_update_draft_geometry_bindings(model_id, body)
                    return HTTPStatus.OK, bulk_result

                if action == "semantic-regions":
                    if self.drafts is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Draft semantic region service is not configured.",
                            "code": "service_unavailable",
                        }
                    created_region = self.drafts.create_draft_semantic_region(model_id, body)
                    return HTTPStatus.CREATED, created_region

                if action == "semantic-regions/reorder":
                    if self.drafts is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Draft semantic region service is not configured.",
                            "code": "service_unavailable",
                        }
                    reordered = self.drafts.reorder_draft_semantic_regions(model_id, body)
                    return HTTPStatus.OK, reordered

                if len(parts) == 6 and parts[3] == "semantic-regions" and parts[5] == "reparent":
                    region_id = parts[4]
                    if not is_valid_region_id(region_id):
                        return HTTPStatus.BAD_REQUEST, {
                            "error": "Invalid region id.",
                            "code": "invalid_region_id",
                        }
                    if self.drafts is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Draft semantic region service is not configured.",
                            "code": "service_unavailable",
                        }
                    reparented = self.drafts.reparent_draft_semantic_region(
                        model_id, region_id, body
                    )
                    return HTTPStatus.OK, reparented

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

                if action == "parameters":
                    if self.drafts is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Draft parameter service is not configured."
                        }
                    created_param = self.drafts.create_draft_parameter(model_id, body)
                    return HTTPStatus.CREATED, created_param

                if action == "configuration/preview":
                    preview_res = self.config_preview.preview_configuration(model_id, body)
                    return HTTPStatus.OK, preview_res

                if action == "assets/import":
                    if self.assets is None:
                        return HTTPStatus.SERVICE_UNAVAILABLE, {
                            "error": "Mesh asset service is not configured.",
                            "code": "service_unavailable",
                        }
                    raw_bytes, orig_name, decl_fmt, exp_rev = decode_json_asset_upload(body)
                    created_new, result = self.assets.import_mesh_asset(
                        model_id,
                        raw_bytes=raw_bytes,
                        original_filename=orig_name,
                        declared_format=decl_fmt,
                        expected_model_revision=exp_rev,
                    )
                    return (HTTPStatus.CREATED if created_new else HTTPStatus.OK), result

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
            if is_strict_structured_route:
                return HTTPStatus.NOT_FOUND, {"error": msg, "code": "model_not_found"}
            return HTTPStatus.NOT_FOUND, {"error": msg}
        except GeometryBindingOperationError as exc:
            return _geometry_binding_operation_error_response(exc)
        except GeometryBindingValidationError as exc:
            return HTTPStatus.UNPROCESSABLE_ENTITY, {
                "error": _sanitize_api_error(str(exc), "Invalid geometry binding document."),
                "code": "invalid_geometry_bindings",
                "diagnostics": [
                    {
                        **d.to_json(),
                        "message": _sanitize_api_error(
                            d.message, "Invalid geometry binding field."
                        ),
                    }
                    for d in exc.diagnostics
                ],
            }
        except SemanticRegionOperationError as exc:
            return _semantic_region_operation_error_response(exc)
        except SemanticRegionValidationError as exc:
            return HTTPStatus.UNPROCESSABLE_ENTITY, {
                "error": _sanitize_api_error(str(exc), "Invalid semantic region document."),
                "code": "invalid_semantic_regions",
                "diagnostics": [
                    {
                        **d.to_json(),
                        "message": _sanitize_api_error(
                            d.message, "Invalid semantic region field."
                        ),
                    }
                    for d in exc.diagnostics
                ],
            }
        except ReadOnlyModelError as exc:
            return HTTPStatus.FORBIDDEN, {
                "error": _sanitize_api_error(str(exc), "Model is read-only and cannot be modified."),
                "code": "model_not_editable" if is_strict_structured_route else "read_only_model",
            }
        except AssetPayloadTooLargeError as exc:
            return HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {
                "error": _sanitize_api_error(str(exc), "Uploaded asset payload too large."),
                "code": "asset_size_exceeded",
                "maxBytes": exc.max_bytes,
            }
        except AssetValidationError as exc:
            return HTTPStatus.UNPROCESSABLE_ENTITY, {
                "error": _sanitize_api_error(str(exc), "Uploaded mesh asset failed validation."),
                "code": exc.code,
                "valid": False,
                "validation": exc.validation,
            }
        except AssetIntegrityError as exc:
            if is_geometry_binding_route:
                return HTTPStatus.INTERNAL_SERVER_ERROR, {
                    "error": _sanitize_api_error(
                        str(exc), "Committed mesh asset failed integrity verification."
                    ),
                    "code": "asset_integrity_error",
                }
            return HTTPStatus.CONFLICT, {
                "error": _sanitize_api_error(str(exc), "Mesh asset integrity conflict detected."),
                "code": "asset_integrity_error",
            }
        except PreviewGeometryValidationError as exc:
            return HTTPStatus.UNPROCESSABLE_ENTITY, {
                "error": _sanitize_api_error(
                    str(exc), "Generated preview geometry failed safety validation."
                ),
                "code": "geometry_validation_failed",
                "modelId": exc.model_id,
                "draftId": exc.draft_id,
                "expectedModelRevision": exc.expected_model_revision,
                "modelRevision": exc.model_revision,
                "baseGeometryConfigRevision": exc.base_geometry_config_revision,
                "candidateGeometryConfigRevision": exc.candidate_geometry_config_revision,
                "requestSeq": exc.request_seq,
                "valid": False,
                "validation": exc.validation,
                "preview": None,
            }
        except PermissionError:
            return HTTPStatus.FORBIDDEN, {
                "error": "Permission denied while accessing model storage."
            }
        except DuplicateParameterIdError as exc:
            return HTTPStatus.CONFLICT, {
                "error": _sanitize_api_error(str(exc), "Parameter identifier already exists."),
                "code": "duplicate_parameter_id",
                "parameterId": exc.parameter_id,
            }
        except DuplicateDraftIdentifierError as exc:
            return HTTPStatus.CONFLICT, {
                "error": _sanitize_api_error(str(exc), "Draft identifier already exists.")
            }
        except RevisionConflictError as exc:
            conflict_resp: Dict[str, Any] = {
                "error": _sanitize_api_error(
                    str(exc), "Draft was modified concurrently. Reload before saving."
                ),
                "code": "revision_conflict",
                "currentRevision": exc.current_revision,
                "currentMetadata": exc.current_metadata,
            }
            if exc.current_manifest_revision is not None:
                conflict_resp["currentManifestRevision"] = exc.current_manifest_revision
            if exc.current_model_revision is not None:
                conflict_resp["currentModelRevision"] = exc.current_model_revision
            if isinstance(exc.current_metadata, dict) and exc.current_metadata.get("geometryConfigRevision"):
                conflict_resp["currentGeometryConfigRevision"] = exc.current_metadata["geometryConfigRevision"]
            if exc.current_configuration_schema is not None:
                conflict_resp["currentConfigurationSchema"] = exc.current_configuration_schema
            return HTTPStatus.CONFLICT, conflict_resp
        except ImmutableMetadataError as exc:
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(str(exc), "Unsupported or immutable field rejected.")
            }
        except InvalidDraftMetadataError as exc:
            err_body: Dict[str, Any] = {
                "error": _sanitize_api_error(str(exc), "Invalid parameter definition.")
            }
            if exc.code:
                err_body["code"] = exc.code
            if exc.field_errors:
                err_body["fieldErrors"] = {
                    k: _sanitize_api_error(v, "Invalid field value.")
                    for k, v in exc.field_errors.items()
                }
            return HTTPStatus.BAD_REQUEST, err_body
        except InvalidDraftNameError as exc:
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(str(exc), "Invalid draft name.")
            }
        except (UnsafeIdentifierError, PathEscapeError) as exc:
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(str(exc), "Unsafe identifier or path rejected.")
            }
        except DraftFilesystemError as exc:
            if is_strict_structured_route:
                return HTTPStatus.INTERNAL_SERVER_ERROR, {
                    "error": _sanitize_api_error(str(exc), "Internal storage error."),
                    "code": "internal_error",
                }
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

    def handle_patch(self, path: str, body: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
        parts = [unquote(p) for p in path.strip("/").split("/") if p]
        is_semantic_region_route = (
            len(parts) >= 4
            and parts[0] == "api"
            and parts[1] == "models"
            and parts[3] == "semantic-regions"
        )
        is_geometry_binding_route = (
            len(parts) >= 4
            and parts[0] == "api"
            and parts[1] == "models"
            and parts[3] == "geometry-bindings"
        )
        is_strict_structured_route = is_semantic_region_route or is_geometry_binding_route
        try:
            if len(parts) == 5 and parts[0] == "api" and parts[1] == "models" and parts[3] == "geometry-bindings":
                model_id = parts[2]
                binding_id = parts[4]
                if not _MODEL_ID_RE.match(model_id):
                    return HTTPStatus.BAD_REQUEST, {
                        "error": "Invalid model id.",
                        "code": "invalid_request",
                    }
                if not is_valid_binding_id(binding_id):
                    return HTTPStatus.BAD_REQUEST, {
                        "error": "Invalid binding id.",
                        "code": "invalid_binding_id",
                    }
                if self.drafts is None:
                    return HTTPStatus.SERVICE_UNAVAILABLE, {
                        "error": "Draft geometry binding service is not configured.",
                        "code": "service_unavailable",
                    }
                updated_binding = self.drafts.update_draft_geometry_binding(
                    model_id, binding_id, body
                )
                return HTTPStatus.OK, updated_binding

            if len(parts) == 5 and parts[0] == "api" and parts[1] == "models" and parts[3] == "semantic-regions":
                model_id = parts[2]
                region_id = parts[4]
                if not _MODEL_ID_RE.match(model_id):
                    return HTTPStatus.BAD_REQUEST, {
                        "error": "Invalid model id.",
                        "code": "invalid_request",
                    }
                if not is_valid_region_id(region_id):
                    return HTTPStatus.BAD_REQUEST, {
                        "error": "Invalid region id.",
                        "code": "invalid_region_id",
                    }
                if self.drafts is None:
                    return HTTPStatus.SERVICE_UNAVAILABLE, {
                        "error": "Draft semantic region service is not configured.",
                        "code": "service_unavailable",
                    }
                updated_region = self.drafts.update_draft_semantic_region(
                    model_id, region_id, body
                )
                return HTTPStatus.OK, updated_region

            if len(parts) == 4 and parts[0] == "api" and parts[1] == "models" and parts[3] == "metadata":
                model_id = parts[2]
                if not _MODEL_ID_RE.match(model_id):
                    return HTTPStatus.BAD_REQUEST, {"error": "Invalid model id."}
                if self.drafts is None:
                    return HTTPStatus.SERVICE_UNAVAILABLE, {
                        "error": "Draft metadata service is not configured."
                    }
                updated = self.drafts.update_draft_metadata(model_id, body)
                return HTTPStatus.OK, updated

            if len(parts) == 4 and parts[0] == "api" and parts[1] == "models" and parts[3] == "configuration":
                model_id = parts[2]
                if not _MODEL_ID_RE.match(model_id):
                    return HTTPStatus.BAD_REQUEST, {
                        "error": "Invalid model id.",
                        "code": "invalid_model_id",
                    }
                if self.drafts is None:
                    return HTTPStatus.SERVICE_UNAVAILABLE, {
                        "error": "Draft configuration service is not configured.",
                        "code": "service_unavailable",
                    }
                updated_config = self.drafts.update_draft_configuration(model_id, body)
                return HTTPStatus.OK, updated_config

            if len(parts) == 5 and parts[0] == "api" and parts[1] == "models" and parts[3] == "parameters":
                model_id = parts[2]
                parameter_id = parts[4]
                if not _MODEL_ID_RE.match(model_id):
                    return HTTPStatus.BAD_REQUEST, {
                        "error": "Invalid model id.",
                        "code": "invalid_model_id",
                    }
                if not _PARAM_ID_RE.match(parameter_id):
                    return HTTPStatus.BAD_REQUEST, {
                        "error": "Invalid parameter id.",
                        "code": "invalid_parameter_id",
                    }
                if self.drafts is None:
                    return HTTPStatus.SERVICE_UNAVAILABLE, {
                        "error": "Draft parameter service is not configured.",
                        "code": "service_unavailable",
                    }
                updated_param = self.drafts.update_draft_parameter(model_id, parameter_id, body)
                return HTTPStatus.OK, updated_param

            if (
                len(parts) == 6
                and parts[0] == "api"
                and parts[1] == "models"
                and parts[3] == "parameters"
                and parts[5] == "lifecycle"
            ):
                model_id = parts[2]
                parameter_id = parts[4]
                if not _MODEL_ID_RE.match(model_id):
                    return HTTPStatus.BAD_REQUEST, {
                        "error": "Invalid model id.",
                        "code": "invalid_model_id",
                    }
                if not _PARAM_ID_RE.match(parameter_id):
                    return HTTPStatus.BAD_REQUEST, {
                        "error": "Invalid parameter id.",
                        "code": "invalid_parameter_id",
                    }
                if self.drafts is None:
                    return HTTPStatus.SERVICE_UNAVAILABLE, {
                        "error": "Draft parameter service is not configured.",
                        "code": "service_unavailable",
                    }
                updated_lifecycle = self.drafts.update_draft_parameter_lifecycle(
                    model_id, parameter_id, body
                )
                return HTTPStatus.OK, updated_lifecycle

            return HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."}
        except (ModelNotFoundError, FileNotFoundError) as exc:
            msg = f"Model '{exc.model_id}' not found." if isinstance(exc, ModelNotFoundError) else "Model not found."
            return HTTPStatus.NOT_FOUND, {"error": msg, "code": "model_not_found"}
        except ParameterNotFoundError as exc:
            return HTTPStatus.NOT_FOUND, {
                "error": _sanitize_api_error(str(exc), "Parameter not found."),
                "code": "parameter_not_found",
                "parameterId": exc.parameter_id,
            }
        except GeometryBindingOperationError as exc:
            return _geometry_binding_operation_error_response(exc)
        except GeometryBindingValidationError as exc:
            return HTTPStatus.UNPROCESSABLE_ENTITY, {
                "error": _sanitize_api_error(str(exc), "Invalid geometry binding document."),
                "code": "invalid_geometry_bindings",
                "diagnostics": [
                    {
                        **d.to_json(),
                        "message": _sanitize_api_error(
                            d.message, "Invalid geometry binding field."
                        ),
                    }
                    for d in exc.diagnostics
                ],
            }
        except SemanticRegionOperationError as exc:
            return _semantic_region_operation_error_response(exc)
        except SemanticRegionValidationError as exc:
            return HTTPStatus.UNPROCESSABLE_ENTITY, {
                "error": _sanitize_api_error(str(exc), "Invalid semantic region document."),
                "code": "invalid_semantic_regions",
                "diagnostics": [
                    {
                        **d.to_json(),
                        "message": _sanitize_api_error(
                            d.message, "Invalid semantic region field."
                        ),
                    }
                    for d in exc.diagnostics
                ],
            }
        except ReadOnlyModelError as exc:
            return HTTPStatus.FORBIDDEN, {
                "error": _sanitize_api_error(str(exc), "Model is read-only and cannot be modified."),
                "code": "model_not_editable" if is_strict_structured_route else "read_only_model",
            }
        except AssetPayloadTooLargeError as exc:
            return HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {
                "error": _sanitize_api_error(str(exc), "Uploaded asset payload too large."),
                "code": "asset_size_exceeded",
                "maxBytes": exc.max_bytes,
            }
        except AssetValidationError as exc:
            return HTTPStatus.UNPROCESSABLE_ENTITY, {
                "error": _sanitize_api_error(str(exc), "Uploaded mesh asset failed validation."),
                "code": exc.code,
                "valid": False,
                "validation": exc.validation,
            }
        except AssetIntegrityError as exc:
            if is_geometry_binding_route:
                return HTTPStatus.INTERNAL_SERVER_ERROR, {
                    "error": _sanitize_api_error(
                        str(exc), "Committed mesh asset failed integrity verification."
                    ),
                    "code": "asset_integrity_error",
                }
            return HTTPStatus.CONFLICT, {
                "error": _sanitize_api_error(str(exc), "Mesh asset integrity conflict detected."),
                "code": "asset_integrity_error",
            }
        except PreviewGeometryValidationError as exc:
            return HTTPStatus.UNPROCESSABLE_ENTITY, {
                "error": _sanitize_api_error(
                    str(exc), "Generated geometry failed safety validation."
                ),
                "code": "geometry_validation_failed",
                "modelId": exc.model_id,
                "draftId": exc.draft_id,
                "expectedModelRevision": exc.expected_model_revision,
                "modelRevision": exc.model_revision,
                "baseGeometryConfigRevision": exc.base_geometry_config_revision,
                "candidateGeometryConfigRevision": exc.candidate_geometry_config_revision,
                "valid": False,
                "validation": exc.validation,
            }
        except PermissionError:
            return HTTPStatus.FORBIDDEN, {
                "error": "Permission denied while writing draft.",
                "code": "permission_denied",
            }
        except RevisionConflictError as exc:
            conflict_resp: Dict[str, Any] = {
                "error": _sanitize_api_error(
                    str(exc), "Draft was modified concurrently. Reload before saving."
                ),
                "code": "revision_conflict",
                "currentRevision": exc.current_revision,
                "currentMetadata": exc.current_metadata,
            }
            if exc.current_manifest_revision is not None:
                conflict_resp["currentManifestRevision"] = exc.current_manifest_revision
            if exc.current_model_revision is not None:
                conflict_resp["currentModelRevision"] = exc.current_model_revision
            if isinstance(exc.current_metadata, dict) and exc.current_metadata.get("geometryConfigRevision"):
                conflict_resp["currentGeometryConfigRevision"] = exc.current_metadata["geometryConfigRevision"]
            if exc.current_configuration_schema is not None:
                conflict_resp["currentConfigurationSchema"] = exc.current_configuration_schema
            if exc.current_parameter is not None:
                conflict_resp["currentParameter"] = exc.current_parameter
            return HTTPStatus.CONFLICT, conflict_resp
        except ImmutableMetadataError as exc:
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(str(exc), "Immutable fields cannot be modified."),
                "code": "immutable_field",
            }
        except InvalidDraftMetadataError as exc:
            resp: Dict[str, Any] = {
                "error": _sanitize_api_error(str(exc), "Invalid draft metadata."),
                "code": exc.code or "invalid_request",
            }
            if exc.field_errors:
                resp["fieldErrors"] = {
                    k: _sanitize_api_error(v, "Invalid value.")
                    for k, v in exc.field_errors.items()
                }
            return HTTPStatus.BAD_REQUEST, resp
        except (UnsafeIdentifierError, PathEscapeError) as exc:
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(str(exc), "Unsafe identifier or path rejected."),
                "code": "invalid_request",
            }
        except DraftFilesystemError as exc:
            return HTTPStatus.INTERNAL_SERVER_ERROR, {
                "error": _sanitize_api_error(str(exc), "Draft metadata persistence failed."),
                "code": "internal_error" if is_strict_structured_route else "storage_error",
            }
        except PluginNotFoundError as exc:
            msg = str(exc.args[0]) if exc.args else str(exc)
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(msg, "Required model plugin is unavailable."),
                "code": "plugin_unavailable",
            }
        except (ValueError, SchemaValidationError, YAMLLoadError, ExpressionError, DraftStorageError) as exc:
            return HTTPStatus.BAD_REQUEST, {
                "error": _sanitize_api_error(str(exc), "Invalid draft metadata update."),
                "code": "invalid_request",
            }

    def handle_delete(
        self,
        path: str,
        body: Optional[Dict[str, Any]] = None,
    ) -> Tuple[int, Dict[str, Any]]:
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

        if len(parts) == 5 and parts[0] == "api" and parts[1] == "models" and parts[3] == "geometry-bindings":
            model_id, binding_id = parts[2], parts[4]
            if not _MODEL_ID_RE.match(model_id):
                return HTTPStatus.BAD_REQUEST, {
                    "error": "Invalid model id.",
                    "code": "invalid_request",
                }
            if not is_valid_binding_id(binding_id):
                return HTTPStatus.BAD_REQUEST, {
                    "error": "Invalid binding id.",
                    "code": "invalid_binding_id",
                }
            if self.drafts is None:
                return HTTPStatus.SERVICE_UNAVAILABLE, {
                    "error": "Draft geometry binding service is not configured.",
                    "code": "service_unavailable",
                }
            try:
                result = self.drafts.delete_draft_geometry_binding(
                    model_id,
                    binding_id,
                    body if body is not None else {},
                )
                return HTTPStatus.OK, result
            except (ModelNotFoundError, FileNotFoundError) as exc:
                msg = (
                    f"Model '{exc.model_id}' not found."
                    if isinstance(exc, ModelNotFoundError)
                    else "Model not found."
                )
                return HTTPStatus.NOT_FOUND, {"error": msg, "code": "model_not_found"}
            except GeometryBindingOperationError as exc:
                return _geometry_binding_operation_error_response(exc)
            except ParameterTargetValidationError as exc:
                return HTTPStatus.UNPROCESSABLE_ENTITY, {
                    "error": _sanitize_api_error(
                        str(exc), "Invalid parameter target document."
                    ),
                    "code": "invalid_parameter_targets",
                    "diagnostics": [
                        {
                            **d.to_json(),
                            "message": _sanitize_api_error(
                                d.message, "Invalid parameter target field."
                            ),
                        }
                        for d in exc.diagnostics
                    ],
                }
            except GeometryBindingValidationError as exc:
                return HTTPStatus.UNPROCESSABLE_ENTITY, {
                    "error": _sanitize_api_error(
                        str(exc), "Invalid geometry binding document."
                    ),
                    "code": "invalid_geometry_bindings",
                    "diagnostics": [
                        {
                            **d.to_json(),
                            "message": _sanitize_api_error(
                                d.message, "Invalid geometry binding field."
                            ),
                        }
                        for d in exc.diagnostics
                    ],
                }
            except AssetIntegrityError as exc:
                return HTTPStatus.INTERNAL_SERVER_ERROR, {
                    "error": _sanitize_api_error(
                        str(exc), "Committed mesh asset failed integrity verification."
                    ),
                    "code": "asset_integrity_error",
                }
            except ReadOnlyModelError as exc:
                return HTTPStatus.FORBIDDEN, {
                    "error": _sanitize_api_error(
                        str(exc), "Model is read-only and cannot be modified."
                    ),
                    "code": "model_not_editable",
                }
            except PermissionError:
                return HTTPStatus.FORBIDDEN, {
                    "error": "Permission denied while modifying draft storage.",
                    "code": "permission_denied",
                }
            except RevisionConflictError as exc:
                conflict_resp = {
                    "error": _sanitize_api_error(
                        str(exc), "Draft was modified concurrently. Reload before deleting."
                    ),
                    "code": "revision_conflict",
                    "currentRevision": exc.current_revision,
                    "currentMetadata": exc.current_metadata,
                }
                if exc.current_manifest_revision is not None:
                    conflict_resp["currentManifestRevision"] = exc.current_manifest_revision
                if exc.current_model_revision is not None:
                    conflict_resp["currentModelRevision"] = exc.current_model_revision
                if isinstance(exc.current_metadata, dict) and exc.current_metadata.get("geometryConfigRevision"):
                    conflict_resp["currentGeometryConfigRevision"] = exc.current_metadata["geometryConfigRevision"]
                return HTTPStatus.CONFLICT, conflict_resp
            except (UnsafeIdentifierError, PathEscapeError) as exc:
                return HTTPStatus.BAD_REQUEST, {
                    "error": _sanitize_api_error(str(exc), "Unsafe identifier or path rejected."),
                    "code": "invalid_request",
                }
            except DraftFilesystemError as exc:
                return HTTPStatus.INTERNAL_SERVER_ERROR, {
                    "error": _sanitize_api_error(str(exc), "Internal storage error."),
                    "code": "internal_error",
                }
            except (
                ValueError,
                SchemaValidationError,
                YAMLLoadError,
                ExpressionError,
                DraftStorageError,
            ) as exc:
                return HTTPStatus.BAD_REQUEST, {
                    "error": _sanitize_api_error(str(exc), "Invalid geometry binding deletion request."),
                    "code": "invalid_request",
                }

        if len(parts) == 5 and parts[0] == "api" and parts[1] == "models" and parts[3] == "semantic-regions":
            model_id, region_id = parts[2], parts[4]
            if not _MODEL_ID_RE.match(model_id):
                return HTTPStatus.BAD_REQUEST, {
                    "error": "Invalid model id.",
                    "code": "invalid_request",
                }
            if not is_valid_region_id(region_id):
                return HTTPStatus.BAD_REQUEST, {
                    "error": "Invalid region id.",
                    "code": "invalid_region_id",
                }
            if self.drafts is None:
                return HTTPStatus.SERVICE_UNAVAILABLE, {
                    "error": "Draft semantic region service is not configured.",
                    "code": "service_unavailable",
                }
            try:
                result = self.drafts.delete_draft_semantic_region(
                    model_id,
                    region_id,
                    body if body is not None else {},
                )
                return HTTPStatus.OK, result
            except (ModelNotFoundError, FileNotFoundError) as exc:
                msg = (
                    f"Model '{exc.model_id}' not found."
                    if isinstance(exc, ModelNotFoundError)
                    else "Model not found."
                )
                return HTTPStatus.NOT_FOUND, {"error": msg, "code": "model_not_found"}
            except SemanticRegionOperationError as exc:
                return _semantic_region_operation_error_response(exc)
            except ParameterTargetValidationError as exc:
                return HTTPStatus.UNPROCESSABLE_ENTITY, {
                    "error": _sanitize_api_error(
                        str(exc), "Invalid parameter target document."
                    ),
                    "code": "invalid_parameter_targets",
                    "diagnostics": [
                        {
                            **d.to_json(),
                            "message": _sanitize_api_error(
                                d.message, "Invalid parameter target field."
                            ),
                        }
                        for d in exc.diagnostics
                    ],
                }
            except GeometryBindingValidationError as exc:
                return HTTPStatus.UNPROCESSABLE_ENTITY, {
                    "error": _sanitize_api_error(
                        str(exc), "Invalid geometry binding document."
                    ),
                    "code": "invalid_geometry_bindings",
                    "diagnostics": [
                        {
                            **d.to_json(),
                            "message": _sanitize_api_error(
                                d.message, "Invalid geometry binding field."
                            ),
                        }
                        for d in exc.diagnostics
                    ],
                }
            except SemanticRegionValidationError as exc:
                return HTTPStatus.UNPROCESSABLE_ENTITY, {
                    "error": _sanitize_api_error(str(exc), "Invalid semantic region document."),
                    "code": "invalid_semantic_regions",
                    "diagnostics": [
                        {
                            **d.to_json(),
                            "message": _sanitize_api_error(
                                d.message, "Invalid semantic region field."
                            ),
                        }
                        for d in exc.diagnostics
                    ],
                }
            except ReadOnlyModelError as exc:
                return HTTPStatus.FORBIDDEN, {
                    "error": _sanitize_api_error(
                        str(exc), "Model is read-only and cannot be modified."
                    ),
                    "code": "model_not_editable",
                }
            except PermissionError:
                return HTTPStatus.FORBIDDEN, {
                    "error": "Permission denied while modifying draft storage.",
                    "code": "permission_denied",
                }
            except RevisionConflictError as exc:
                conflict_resp = {
                    "error": _sanitize_api_error(
                        str(exc), "Draft was modified concurrently. Reload before deleting."
                    ),
                    "code": "revision_conflict",
                    "currentRevision": exc.current_revision,
                    "currentMetadata": exc.current_metadata,
                }
                if exc.current_manifest_revision is not None:
                    conflict_resp["currentManifestRevision"] = exc.current_manifest_revision
                if exc.current_model_revision is not None:
                    conflict_resp["currentModelRevision"] = exc.current_model_revision
                return HTTPStatus.CONFLICT, conflict_resp
            except (UnsafeIdentifierError, PathEscapeError) as exc:
                return HTTPStatus.BAD_REQUEST, {
                    "error": _sanitize_api_error(str(exc), "Unsafe identifier or path rejected."),
                    "code": "invalid_request",
                }
            except DraftFilesystemError as exc:
                return HTTPStatus.INTERNAL_SERVER_ERROR, {
                    "error": _sanitize_api_error(str(exc), "Internal storage error."),
                    "code": "internal_error",
                }
            except (
                ValueError,
                SchemaValidationError,
                YAMLLoadError,
                ExpressionError,
                DraftStorageError,
            ) as exc:
                return HTTPStatus.BAD_REQUEST, {
                    "error": _sanitize_api_error(str(exc), "Invalid semantic region deletion request."),
                    "code": "invalid_request",
                }

        if len(parts) == 5 and parts[0] == "api" and parts[1] == "models" and parts[3] == "parameters":
            model_id, parameter_id = parts[2], parts[4]
            if not _MODEL_ID_RE.match(model_id):
                return HTTPStatus.BAD_REQUEST, {
                    "error": "Invalid model id.",
                    "code": "invalid_model_id",
                }
            if not _PARAM_ID_RE.match(parameter_id):
                return HTTPStatus.BAD_REQUEST, {
                    "error": "Invalid parameter id.",
                    "code": "invalid_parameter_id",
                }
            if self.drafts is None:
                return HTTPStatus.SERVICE_UNAVAILABLE, {
                    "error": "Draft parameter service is not configured.",
                    "code": "service_unavailable",
                }
            try:
                result = self.drafts.delete_draft_parameter(
                    model_id,
                    parameter_id,
                    body if body is not None else {},
                )
                return HTTPStatus.OK, result
            except (ModelNotFoundError, FileNotFoundError) as exc:
                msg = (
                    f"Model '{exc.model_id}' not found."
                    if isinstance(exc, ModelNotFoundError)
                    else "Model not found."
                )
                return HTTPStatus.NOT_FOUND, {"error": msg, "code": "model_not_found"}
            except AssetNotFoundError as exc:
                return HTTPStatus.NOT_FOUND, {
                    "error": _sanitize_api_error(str(exc), "Asset not found."),
                    "code": "asset_not_found",
                    "assetId": exc.asset_id,
                }
            except AssetIntegrityError as exc:
                return HTTPStatus.INTERNAL_SERVER_ERROR, {
                    "error": _sanitize_api_error(str(exc), "Committed mesh asset failed integrity verification."),
                    "code": "asset_integrity_error",
                }
            except ParameterNotFoundError as exc:
                return HTTPStatus.NOT_FOUND, {
                    "error": _sanitize_api_error(str(exc), "Parameter not found."),
                    "code": "parameter_not_found",
                    "parameterId": exc.parameter_id,
                }
            except ReadOnlyModelError as exc:
                return HTTPStatus.FORBIDDEN, {
                    "error": _sanitize_api_error(
                        str(exc), "Model is read-only and cannot be modified."
                    ),
                    "code": "read_only_model",
                }
            except PermissionError:
                return HTTPStatus.FORBIDDEN, {
                    "error": "Permission denied while modifying draft storage.",
                    "code": "permission_denied",
                }
            except RevisionConflictError as exc:
                conflict_resp: Dict[str, Any] = {
                    "error": _sanitize_api_error(
                        str(exc), "Draft was modified concurrently. Reload before deleting."
                    ),
                    "code": "revision_conflict",
                    "currentRevision": exc.current_revision,
                    "currentMetadata": exc.current_metadata,
                }
                if exc.current_manifest_revision is not None:
                    conflict_resp["currentManifestRevision"] = exc.current_manifest_revision
                if exc.current_model_revision is not None:
                    conflict_resp["currentModelRevision"] = exc.current_model_revision
                if exc.current_parameter is not None:
                    conflict_resp["currentParameter"] = exc.current_parameter
                return HTTPStatus.CONFLICT, conflict_resp
            except ParameterDeletionBlockedError as exc:
                return HTTPStatus.CONFLICT, {
                    "error": _sanitize_api_error(
                        str(exc), "Parameter cannot be safely deleted."
                    ),
                    "code": exc.code,
                    "parameterId": exc.parameter_id,
                    "safetyStatus": exc.safety_status,
                    "blockingReasons": exc.blocking_reasons,
                    "warnings": exc.warnings,
                    "counts": exc.counts,
                    "incompleteSources": exc.incomplete_sources,
                    "dependencyReport": exc.dependency_report,
                }
            except ImmutableMetadataError as exc:
                return HTTPStatus.BAD_REQUEST, {
                    "error": _sanitize_api_error(
                        str(exc), "Unsupported request field rejected."
                    ),
                    "code": "invalid_request",
                }
            except InvalidDraftMetadataError as exc:
                err_resp: Dict[str, Any] = {
                    "error": _sanitize_api_error(str(exc), "Invalid parameter deletion request."),
                    "code": "invalid_request",
                }
                if exc.field_errors:
                    err_resp["fieldErrors"] = {
                        k: _sanitize_api_error(v, "Invalid field value.")
                        for k, v in exc.field_errors.items()
                    }
                return HTTPStatus.BAD_REQUEST, err_resp
            except (UnsafeIdentifierError, PathEscapeError) as exc:
                return HTTPStatus.BAD_REQUEST, {
                    "error": _sanitize_api_error(str(exc), "Unsafe identifier or path rejected."),
                    "code": "invalid_request",
                }
            except DraftFilesystemError as exc:
                return HTTPStatus.INTERNAL_SERVER_ERROR, {
                    "error": _sanitize_api_error(str(exc), "Draft parameter deletion failed."),
                    "code": "storage_error",
                }
            except PluginNotFoundError as exc:
                msg = str(exc.args[0]) if exc.args else str(exc)
                return HTTPStatus.BAD_REQUEST, {
                    "error": _sanitize_api_error(msg, "Required model plugin is unavailable."),
                    "code": "plugin_unavailable",
                }
            except (
                ValueError,
                SchemaValidationError,
                YAMLLoadError,
                ExpressionError,
                DraftStorageError,
            ) as exc:
                return HTTPStatus.BAD_REQUEST, {
                    "error": _sanitize_api_error(str(exc), "Invalid parameter deletion request."),
                    "code": "invalid_request",
                }

        if len(parts) == 3 and parts[0] == "api" and parts[1] == "presets":
            preset_id = parts[2]
            if not _PRESET_ID_RE.match(preset_id):
                return HTTPStatus.BAD_REQUEST, {"error": "Invalid preset id."}
            deleted = self.presets.delete_preset(self.default_model_id, preset_id)
            if not deleted:
                return HTTPStatus.NOT_FOUND, {"error": "Preset not found."}
            return HTTPStatus.OK, {"deleted": True, "id": preset_id}

        return HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."}
