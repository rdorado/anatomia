"""Transactional, content-addressed mesh asset import and verified retrieval service (ANAT-301C / 301D).

Integrates strictly with `DraftService.update_draft_files()` and `DraftStorage`:
- Only editable user-defined drafts may import assets (packaged/published remain 403).
- Validates Wavefront OBJ syntax, geometry safety, and resource budgets in memory first.
- Stores immutable bytes in `<draft_root>/assets/blobs/sha256/<aa>/<sha256>.blob` with
  strict confinement, symlink rejection, and byte-equality verification on collision.
- Commits `assets.yaml` atomically inside the draft's unified transaction lock, advancing
  `modelRevision` while leaving `geometryConfigRevision`, procedural geometry, and shared
  generation/metric caches completely untouched (`invalidate_geometry_caches=False`).
- Re-importing identical bytes is a deterministic zero-snapshot no-op (`noOp: true`).
- Reads resolve strictly from the target draft's committed `CURRENT` snapshot and fail
  closed on missing, symlinked, or hash-mismatched blobs without auto-repair.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
from typing import Any, Dict, Mapping, Optional, Tuple

from ..core.serialization.yaml_loader import dump_yaml, load_yaml_string
from ..models.draft_storage import (
    AssetIntegrityError,
    DraftStorage,
    DraftStorageError,
    utc_now_iso,
    validate_revision_token,
    validate_safe_identifier,
)
from ..schemas.asset_schema import (
    ASSET_METADATA_SCHEMA_VERSION,
    SUPPORTED_ASSET_FORMATS,
    MeshAssetRecord,
    canonical_blob_relative_path,
    derive_asset_id,
    parse_asset_manifest,
    sanitize_display_filename,
    serialize_asset_manifest,
    validate_asset_id,
)
from ..schemas.model_schema import ORIGIN_USER_DEFINED, ModelDefinition
from ..schemas.parameter_schema import SchemaValidationError
from .draft_service import (
    DraftFilesystemError,
    DraftService,
    InvalidDraftMetadataError,
    ReadOnlyModelError,
    RevisionConflictError,
)
from .mesh_topology import (
    DEFAULT_TOPOLOGY_PAGE_LIMIT,
    MAX_TOPOLOGY_PAGE_LIMIT,
    VALID_ELEMENT_KINDS,
    MeshTopologyLimits,
    TopologyInspectionError,
    inspect_obj_topology,
)
from .model_service import ModelService
from .obj_mesh_parser import (
    DEFAULT_MAX_OBJ_BYTES,
    ObjParserLimits,
    parse_and_validate_obj,
)

MAX_ASSET_UPLOAD_BYTES = DEFAULT_MAX_OBJ_BYTES  # 10 MiB raw payload cap
MAX_ASSET_JSON_BODY_BYTES = 14 * 1024 * 1024    # 14 MiB JSON wrapper (for 10 MiB base64)


class AssetNotFoundError(KeyError):
    """Raised when a requested assetId is not declared in the model's committed snapshot."""

    def __init__(self, model_id: str, asset_id: str) -> None:
        self.model_id = model_id
        self.asset_id = asset_id
        super().__init__(f"Asset '{asset_id}' not found in model '{model_id}'.")

    def __str__(self) -> str:
        return str(self.args[0])


class AssetPayloadTooLargeError(ValueError):
    """Raised when uploaded mesh bytes exceed the configured byte budget (HTTP 413)."""

    def __init__(self, message: str, *, max_bytes: int) -> None:
        super().__init__(message)
        self.max_bytes = max_bytes


class AssetValidationError(ValueError):
    """Raised when uploaded mesh content fails format/geometry validation (HTTP 422)."""

    def __init__(
        self,
        message: str,
        *,
        validation: Dict[str, Any],
        code: str = "asset_validation_failed",
    ) -> None:
        super().__init__(message)
        self.validation = validation
        self.code = code


def decode_json_asset_upload(
    payload: Any,
    *,
    max_bytes: int = MAX_ASSET_UPLOAD_BYTES,
) -> Tuple[bytes, Optional[str], str, Any]:
    """Decode and validate a JSON base64 asset import request body.

    Returns ``(raw_bytes, original_filename, declared_format, expected_model_revision)``.
    """
    if not isinstance(payload, dict):
        raise InvalidDraftMetadataError(
            "Asset import payload must be a JSON object.",
            code="invalid_request",
        )

    allowed_keys = frozenset({"expectedModelRevision", "format", "filename", "contentBase64"})
    unknown = sorted(k for k in payload.keys() if k not in allowed_keys)
    if unknown:
        raise InvalidDraftMetadataError(
            f"Unsupported asset import field(s): {', '.join(unknown)}.",
            code="invalid_request",
        )

    expected_rev = payload.get("expectedModelRevision")
    raw_format = payload.get("format")
    if not isinstance(raw_format, str) or not raw_format.strip():
        raise InvalidDraftMetadataError(
            "Asset 'format' is required (supported: obj).",
            field_errors={"format": "Format is required."},
            code="unsupported_asset_format",
        )
    declared_format = raw_format.strip().lower()
    if declared_format not in SUPPORTED_ASSET_FORMATS:
        raise InvalidDraftMetadataError(
            f"Unsupported asset format '{declared_format}'. Only {list(SUPPORTED_ASSET_FORMATS)} is supported.",
            field_errors={"format": f"Unsupported format '{declared_format}'."},
            code="unsupported_asset_format",
        )

    raw_b64 = payload.get("contentBase64")
    if not isinstance(raw_b64, str) or not raw_b64.strip():
        raise InvalidDraftMetadataError(
            "'contentBase64' must be a non-empty base64 string.",
            field_errors={"contentBase64": "Uploaded mesh content is required."},
            code="empty_asset_payload",
        )

    # Pre-check base64 string length before decoding to prevent unbounded allocation
    max_b64_len = ((max_bytes + 2) // 3) * 4 + 1024
    if len(raw_b64) > max_b64_len:
        raise AssetPayloadTooLargeError(
            f"Uploaded asset payload exceeds maximum allowed size ({max_bytes} bytes).",
            max_bytes=max_bytes,
        )

    try:
        raw_bytes = base64.b64decode(raw_b64.encode("ascii"), validate=True)
    except (UnicodeEncodeError, binascii.Error, ValueError) as exc:
        raise InvalidDraftMetadataError(
            "Invalid base64 encoding in 'contentBase64'.",
            field_errors={"contentBase64": "Invalid base64 payload."},
            code="invalid_base64",
        ) from exc

    if len(raw_bytes) == 0:
        raise InvalidDraftMetadataError(
            "Uploaded asset payload cannot be empty.",
            field_errors={"contentBase64": "Uploaded asset payload is empty."},
            code="empty_asset_payload",
        )
    if len(raw_bytes) > max_bytes:
        raise AssetPayloadTooLargeError(
            f"Uploaded asset payload ({len(raw_bytes)} bytes) exceeds maximum allowed size ({max_bytes} bytes).",
            max_bytes=max_bytes,
        )

    raw_filename = payload.get("filename")
    if raw_filename is not None and not isinstance(raw_filename, str):
        raise InvalidDraftMetadataError(
            "'filename' must be a string when provided.",
            field_errors={"filename": "Filename must be a string."},
            code="invalid_request",
        )

    return raw_bytes, raw_filename, declared_format, expected_rev


class MeshAssetService:
    """Service managing content-addressed mesh asset import and verified retrieval for drafts."""

    def __init__(
        self,
        model_service: ModelService,
        draft_service: Optional[DraftService],
        draft_storage: DraftStorage,
        *,
        parser_limits: Optional[ObjParserLimits] = None,
    ) -> None:
        self._models = model_service
        self._drafts = draft_service
        self._storage = draft_storage
        self._limits = parser_limits or ObjParserLimits()

    def import_mesh_asset(
        self,
        model_id: str,
        *,
        raw_bytes: bytes,
        original_filename: Optional[str],
        declared_format: str,
        expected_model_revision: Any,
        limits: Optional[ObjParserLimits] = None,
    ) -> Tuple[bool, Dict[str, Any]]:
        """Validate, store, and transactionally commit a binary mesh asset to an editable draft.

        Returns ``(created_new_snapshot, response_payload)``.
        """
        if self._drafts is None:
            raise DraftFilesystemError("Draft service is not configured for asset imports.")

        clean_model_id = validate_safe_identifier(model_id, "model_id")
        cfg = limits or self._limits

        # Validate expectedModelRevision format early
        try:
            expected_rev = validate_revision_token(
                expected_model_revision, "expectedModelRevision"
            )
        except DraftStorageError as exc:
            raise InvalidDraftMetadataError(
                str(exc),
                field_errors={"expectedModelRevision": str(exc)},
                code="invalid_revision",
            ) from exc

        # Validate format
        fmt = declared_format.strip().lower() if isinstance(declared_format, str) else ""
        if fmt not in SUPPORTED_ASSET_FORMATS:
            raise InvalidDraftMetadataError(
                f"Unsupported asset format '{fmt}'. Only {list(SUPPORTED_ASSET_FORMATS)} is supported.",
                field_errors={"format": f"Unsupported format '{fmt}'."},
                code="unsupported_asset_format",
            )

        # Sanitize untrusted display filename (never used as storage path)
        try:
            safe_display_name = sanitize_display_filename(
                original_filename, default_format=fmt
            )
        except SchemaValidationError as exc:
            raise InvalidDraftMetadataError(
                str(exc),
                field_errors={"filename": str(exc)},
                code="invalid_filename",
            ) from exc

        # Enforce size bounds early
        if not isinstance(raw_bytes, (bytes, bytearray)) or len(raw_bytes) == 0:
            raise InvalidDraftMetadataError(
                "Uploaded asset payload cannot be empty.",
                code="empty_asset_payload",
            )
        payload_bytes = bytes(raw_bytes)
        if len(payload_bytes) > cfg.max_bytes:
            raise AssetPayloadTooLargeError(
                f"Uploaded asset payload ({len(payload_bytes)} bytes) exceeds maximum allowed size ({cfg.max_bytes} bytes).",
                max_bytes=cfg.max_bytes,
            )

        # Early read-only check before parsing so packaged/published models fail fast with 403
        pre_model = self._models.get_model(clean_model_id)
        if (
            pre_model.origin != ORIGIN_USER_DEFINED
            or pre_model.status != "draft"
            or not pre_model.draft_id
        ):
            raise ReadOnlyModelError(
                f"Model '{pre_model.model_id}' is read-only "
                f"({pre_model.origin}, {pre_model.status}) and cannot import mesh assets. "
                "Create a draft first."
            )

        # Validate OBJ strictly in memory before touching disk or acquiring transaction locks
        validation = parse_and_validate_obj(payload_bytes, limits=cfg)
        if not validation.valid:
            first_err = (
                validation.errors[0].get("message", "Uploaded OBJ failed validation.")
                if validation.errors
                else "Uploaded OBJ failed validation."
            )
            first_code = (
                str(validation.errors[0].get("code", "asset_validation_failed"))
                if validation.errors
                else "asset_validation_failed"
            )
            if first_code == "asset_size_exceeded":
                raise AssetPayloadTooLargeError(str(first_err), max_bytes=cfg.max_bytes)
            raise AssetValidationError(
                str(first_err),
                validation=validation.to_diagnostics_json(),
                code=first_code,
            )

        content_sha256 = hashlib.sha256(payload_bytes).hexdigest()
        asset_id = derive_asset_id(content_sha256)
        storage_path = canonical_blob_relative_path(content_sha256)

        committed_record_holder: list[MeshAssetRecord] = []
        already_imported_holder: list[bool] = [False]

        def _build_asset_changes(
            live_model: ModelDefinition,
            current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            assert live_model.draft_id is not None
            existing_records: Dict[str, MeshAssetRecord] = {}
            if "assets.yaml" in current_files:
                parsed = load_yaml_string(current_files["assets.yaml"], source="assets.yaml")
                existing_records = parse_asset_manifest(parsed, source="assets.yaml")

            # Deterministic duplicate / no-op check: if identical content already committed,
            # verify on-disk blob integrity and return empty changes (zero new snapshots!).
            existing = existing_records.get(asset_id)
            if existing is not None:
                if (
                    existing.content_sha256 != content_sha256
                    or existing.byte_length != len(payload_bytes)
                ):
                    raise AssetIntegrityError(
                        f"Asset identity conflict for '{asset_id}': committed digest or byte length differs."
                    )
                disk_bytes = self._storage.read_verified_draft_blob(
                    live_model.draft_id,
                    content_sha256,
                    expected_byte_length=len(payload_bytes),
                )
                if disk_bytes != payload_bytes:
                    raise AssetIntegrityError(
                        f"Committed blob bytes for '{asset_id}' do not match uploaded bytes."
                    )
                committed_record_holder.append(existing)
                already_imported_holder[0] = True
                return {}

            # Stage and atomically persist immutable content-addressed blob inside draft store
            # (verifies byte equality if blob already exists from a historical snapshot; fails closed!)
            try:
                self._storage.store_draft_blob(
                    live_model.draft_id,
                    content_sha256,
                    payload_bytes,
                )
            except (AssetIntegrityError, PermissionError):
                raise
            except OSError as exc:
                raise DraftFilesystemError(
                    f"Unable to persist mesh asset blob: {exc.strerror or 'storage error'}."
                ) from exc
            except DraftStorageError as exc:
                raise DraftFilesystemError(str(exc)) from exc

            new_record = MeshAssetRecord(
                asset_id=asset_id,
                content_sha256=content_sha256,
                storage_path=storage_path,
                original_filename=safe_display_name,
                format=fmt,
                byte_length=len(payload_bytes),
                imported_at=utc_now_iso(),
                validation_status="valid",
                metadata_schema_version=ASSET_METADATA_SCHEMA_VERSION,
                binding_status="unbound",
                metadata=dict(validation.metadata),
            )
            updated_records = dict(existing_records)
            updated_records[asset_id] = new_record
            committed_record_holder.append(new_record)

            return {"assets.yaml": dump_yaml(serialize_asset_manifest(updated_records))}

        # Execute atomically inside DraftService's unified lock; unbound asset import must NOT
        # invalidate procedural geometry caches or regenerate procedural meshes.
        tx_result = self._drafts.update_draft_files(
            clean_model_id,
            expected_rev,
            changes_builder=_build_asset_changes,
            allow_noop=True,
            invalidate_geometry_caches=False,
            validate_geometry=False,
        )

        is_noop = bool(tx_result.get("noOp", False))
        reloaded = self._models._loader.load(tx_result["modelId"], force_reload=not is_noop)
        record = committed_record_holder[0] if committed_record_holder else reloaded.assets[asset_id]

        response: Dict[str, Any] = {
            "draftId": reloaded.draft_id,
            "modelId": reloaded.model_id,
            "modelVersion": reloaded.model_version,
            "asset": record.to_json(),
            "imported": not is_noop,
            "noOp": is_noop,
            "alreadyImported": already_imported_holder[0],
            "revision": tx_result["manifestRevision"],
            "manifestRevision": tx_result["manifestRevision"],
            "modelRevision": tx_result["modelRevision"],
            "geometryConfigRevision": reloaded.geometry_config_revision,
            "updatedAt": tx_result["updatedAt"],
            "validation": validation.to_diagnostics_json(),
        }
        return (not is_noop), response

    def list_assets(self, model_id: str) -> Dict[str, Any]:
        """List committed mesh assets declared in the model's active CURRENT snapshot."""
        clean_model_id = validate_safe_identifier(model_id, "model_id")
        model = self._models.get_model(clean_model_id)
        ordered = [model.assets[aid].to_json() for aid in sorted(model.assets.keys())]
        return {
            "modelId": model.model_id,
            "draftId": model.draft_id,
            "modelVersion": model.model_version,
            "modelRevision": model.model_revision,
            "geometryConfigRevision": model.geometry_config_revision,
            "assets": ordered,
        }

    def _resolve_verified_asset(
        self,
        model_id: str,
        asset_id: str,
    ) -> Tuple[ModelDefinition, MeshAssetRecord, bytes]:
        clean_model_id = validate_safe_identifier(model_id, "model_id")
        clean_asset_id = validate_asset_id(asset_id)
        model = self._models.get_model(clean_model_id)
        record = model.assets.get(clean_asset_id)
        if record is None:
            raise AssetNotFoundError(model.model_id, clean_asset_id)
        if not model.draft_id or model.origin != ORIGIN_USER_DEFINED:
            raise AssetIntegrityError(
                f"Asset '{clean_asset_id}' cannot be resolved outside confined draft storage."
            )
        blob_bytes = self._storage.read_verified_draft_blob(
            model.draft_id,
            record.content_sha256,
            expected_byte_length=record.byte_length,
        )
        return model, record, blob_bytes

    def get_asset(
        self,
        model_id: str,
        asset_id: str,
        *,
        include_content: bool = False,
    ) -> Dict[str, Any]:
        """Retrieve committed asset metadata (and optionally base64 bytes) after SHA-256 verification."""
        model, record, blob_bytes = self._resolve_verified_asset(model_id, asset_id)
        payload: Dict[str, Any] = {
            "modelId": model.model_id,
            "draftId": model.draft_id,
            "modelRevision": model.model_revision,
            "integrityVerified": True,
            "asset": record.to_json(),
        }
        if include_content:
            payload["contentBase64"] = base64.b64encode(blob_bytes).decode("ascii")
        return payload

    def get_asset_content(
        self,
        model_id: str,
        asset_id: str,
    ) -> Tuple[MeshAssetRecord, bytes]:
        """Retrieve verified raw bytes for a committed mesh asset."""
        _, record, blob_bytes = self._resolve_verified_asset(model_id, asset_id)
        return record, blob_bytes

    def inspect_asset_topology(
        self,
        model_id: str,
        asset_id: str,
        *,
        summary_only: bool = False,
        include_adjacency: bool = False,
        include_triangles: bool = False,
        offset: int = 0,
        limit: int = DEFAULT_TOPOLOGY_PAGE_LIMIT,
        element_kind: str = "all",
        topology_limits: Optional[MeshTopologyLimits] = None,
    ) -> Dict[str, Any]:
        """Inspect read-only source topology for a committed, SHA-256-verified mesh asset.

        Strictly read-only: performs zero disk writes, zero revision changes, zero
        procedural generation, and zero shared cache mutations.
        """
        if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
            raise InvalidDraftMetadataError(
                "'offset' must be a non-negative integer.",
                field_errors={"offset": "Offset must be >= 0."},
                code="invalid_request",
            )
        if (
            isinstance(limit, bool)
            or not isinstance(limit, int)
            or limit < 1
            or limit > MAX_TOPOLOGY_PAGE_LIMIT
        ):
            raise InvalidDraftMetadataError(
                f"'limit' must be an integer between 1 and {MAX_TOPOLOGY_PAGE_LIMIT}.",
                field_errors={"limit": f"Limit must be between 1 and {MAX_TOPOLOGY_PAGE_LIMIT}."},
                code="invalid_request",
            )
        if element_kind not in VALID_ELEMENT_KINDS:
            raise InvalidDraftMetadataError(
                f"Invalid 'elementKind' '{element_kind}'. Expected one of {list(VALID_ELEMENT_KINDS)}.",
                field_errors={"elementKind": "Unsupported elementKind."},
                code="invalid_request",
            )

        model, record, blob_bytes = self._resolve_verified_asset(model_id, asset_id)

        if record.format != "obj":
            raise InvalidDraftMetadataError(
                f"Topology inspection is not supported for format '{record.format}' (supported: ['obj']).",
                field_errors={"format": f"Unsupported format '{record.format}'."},
                code="unsupported_asset_format",
            )

        cfg = topology_limits or MeshTopologyLimits(parser_limits=self._limits)
        topology = inspect_obj_topology(
            blob_bytes,
            asset_id=record.asset_id,
            content_sha256=record.content_sha256,
            limits=cfg,
        )
        response = topology.to_response_json(
            summary_only=summary_only,
            include_adjacency=include_adjacency,
            include_triangles=include_triangles,
            offset=offset,
            limit=limit,
            element_kind=element_kind,
        )
        response["modelId"] = model.model_id
        response["draftId"] = model.draft_id
        response["modelRevision"] = model.model_revision
        response["integrityVerified"] = True
        response["assetSummary"] = {
            "originalFilename": record.original_filename,
            "format": record.format,
            "byteLength": record.byte_length,
            "bindingStatus": record.binding_status,
        }
        return response
