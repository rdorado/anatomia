"""Pure transactional geometry binding mutation and bounded bulk engine (ANAT-305B).

Provides strictly validated, immutable copy-on-write transformations over
`GeometryBindingDocument` for editable user-defined model drafts:
- Create binding (including creating initial `geometry_bindings.yaml`)
- Update binding membership (`replace`, `add`, `remove`) preserving immutable identity
- Delete binding by `bindingId` (zero cascade; never deletes regions or asset blobs)
- Bounded atomic bulk operations (`create`, `replace`, `add`, `remove`, `delete`)

All operations:
- Validate complete resulting binding documents via ANAT-305A schema rules and
  cross-reference/blob-integrity/authoritative-topology checks using an
  invocation-local bounded asset-counts cache (never polluting shared caches).
- Preserve all unrelated bindings, semantic regions, asset blobs, topology IDs,
  parameters, components, `geometryConfigRevision`, and procedural caches.
- Strictly use Python 3.10+ standard library only (zero `eval`/`exec`).
"""

from __future__ import annotations

from dataclasses import replace as dataclass_replace
from http import HTTPStatus
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

from ..models.draft_storage import DraftStorage
from ..schemas.asset_schema import (
    ASSET_ID_RE,
    SHA256_HEX_RE,
    SUPPORTED_ASSET_FORMATS,
    derive_asset_id,
)
from ..schemas.geometry_binding_schema import (
    ALLOWED_BINDING_FIELDS,
    ELEMENT_KIND_PREFIX,
    GEOMETRY_BINDING_FILENAME,
    GEOMETRY_BINDING_SCHEMA_VERSION,
    MAX_ELEMENT_IDS_PER_BINDING,
    MAX_GEOMETRY_BINDINGS,
    MAX_GEOMETRY_BINDINGS_FILE_BYTES,
    MAX_TOTAL_ELEMENT_REFERENCES,
    MAX_VALIDATED_ASSETS_PER_MODEL,
    SUPPORTED_BINDING_TOPOLOGY_SCHEMA_VERSIONS,
    VALID_BINDING_ELEMENT_KINDS,
    GeometryBindingDiagnostic,
    GeometryBindingDocument,
    GeometryBindingRecord,
    dump_geometry_binding_yaml,
    is_valid_binding_id,
    parse_canonical_element_id,
    validate_geometry_binding_document,
)
from ..schemas.model_schema import ModelDefinition
from ..schemas.semantic_region_schema import is_valid_region_id
from .geometry_binding_service import (
    _resolve_blob_bytes_for_model,
    validate_model_geometry_bindings,
)
from .mesh_topology import (
    TOPOLOGY_SCHEMA_VERSION,
    MeshTopologyLimits,
    TopologyInspectionError,
    inspect_obj_topology,
)

MAX_BULK_BINDING_OPERATIONS = 64
VALID_MEMBERSHIP_OPERATIONS: Tuple[str, ...] = ("replace", "add", "remove")
VALID_BULK_OPERATIONS: Tuple[str, ...] = ("create", "replace", "add", "remove", "delete")

IMMUTABLE_BINDING_FIELDS: frozenset[str] = frozenset(
    {
        "bindingId",
        "regionId",
        "assetId",
        "contentSha256",
        "topologySchemaVersion",
        "elementKind",
    }
)

_CREATE_TOP_KEYS_NESTED: frozenset[str] = frozenset({"expectedModelRevision", "binding"})
_CREATE_TOP_KEYS_FLAT: frozenset[str] = frozenset({"expectedModelRevision"}) | ALLOWED_BINDING_FIELDS
_UPDATE_TOP_KEYS: frozenset[str] = frozenset({"expectedModelRevision", "operation", "elementIds"})
_DELETE_TOP_KEYS: frozenset[str] = frozenset({"expectedModelRevision"})
_BULK_TOP_KEYS: frozenset[str] = frozenset({"expectedModelRevision", "operations"})
_BULK_CREATE_KEYS: frozenset[str] = frozenset({"operation"}) | ALLOWED_BINDING_FIELDS
_BULK_MEMBERSHIP_KEYS: frozenset[str] = frozenset({"operation", "bindingId", "elementIds"})
_BULK_DELETE_KEYS: frozenset[str] = frozenset({"operation", "bindingId"})


class GeometryBindingOperationError(ValueError):
    """Structured error raised by geometry binding mutation operations."""

    def __init__(
        self,
        message: str,
        *,
        code: str,
        status_code: int = int(HTTPStatus.BAD_REQUEST),
        binding_id: Optional[str] = None,
        field_errors: Optional[Dict[str, str]] = None,
        diagnostics: Sequence[GeometryBindingDiagnostic] = (),
        extra: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = int(status_code)
        self.binding_id = binding_id
        self.field_errors: Dict[str, str] = dict(field_errors or {})
        self.diagnostics: Tuple[GeometryBindingDiagnostic, ...] = tuple(diagnostics)
        self.extra: Dict[str, Any] = dict(extra or {})


class BindingNotFoundError(GeometryBindingOperationError):
    """Raised when a target bindingId does not exist in the model."""

    def __init__(self, model_id: str, binding_id: str) -> None:
        super().__init__(
            f"Geometry binding '{binding_id}' not found in model '{model_id}'.",
            code="binding_not_found",
            status_code=int(HTTPStatus.NOT_FOUND),
            binding_id=binding_id,
        )


def extract_binding_expected_model_revision(payload: Any) -> Any:
    """Validate payload is a mapping and extract required `expectedModelRevision`."""
    if not isinstance(payload, Mapping):
        raise GeometryBindingOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
        )
    if "expectedModelRevision" not in payload:
        raise GeometryBindingOperationError(
            "Missing required 'expectedModelRevision' token. Reload the draft before saving.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            field_errors={"expectedModelRevision": "Required revision token is missing."},
        )
    return payload.get("expectedModelRevision")


def _resolve_asset_topology_counts(
    model: ModelDefinition,
    asset_id: str,
    content_sha256: str,
    *,
    draft_storage: Optional[DraftStorage],
    local_asset_counts: Dict[str, Tuple[int, int, int]],
    topology_limits: Optional[MeshTopologyLimits] = None,
    max_validated_assets: int = MAX_VALIDATED_ASSETS_PER_MODEL,
    binding_id: Optional[str] = None,
) -> Tuple[int, int, int]:
    """Verify asset existence, hash match, blob integrity, and return authoritative `(V, E, F)` counts."""
    asset_rec = model.assets.get(asset_id)
    if asset_rec is None:
        raise GeometryBindingOperationError(
            f"Referenced mesh asset '{asset_id}' is not registered in assets.yaml.",
            code="missing_asset_reference",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            binding_id=binding_id,
            field_errors={"assetId": f"Asset '{asset_id}' does not exist in this draft."},
        )

    if content_sha256 != asset_rec.content_sha256:
        raise GeometryBindingOperationError(
            f"contentSha256 does not match registered asset '{asset_id}'.",
            code="asset_hash_mismatch",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            binding_id=binding_id,
            field_errors={"contentSha256": "contentSha256 does not match registered asset."},
        )

    if asset_rec.format not in SUPPORTED_ASSET_FORMATS:
        raise GeometryBindingOperationError(
            f"Asset '{asset_id}' uses unsupported format '{asset_rec.format}'.",
            code="invalid_geometry_bindings",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            binding_id=binding_id,
        )

    cached = local_asset_counts.get(asset_id)
    if cached is not None:
        return cached

    if len(local_asset_counts) >= max_validated_assets:
        raise GeometryBindingOperationError(
            f"Distinct assets validated in one operation exceeds limit ({max_validated_assets}).",
            code="invalid_geometry_bindings",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            binding_id=binding_id,
        )

    # Propagates AssetIntegrityError / PathEscapeError fail-closed (never auto-repairs)
    blob_bytes = _resolve_blob_bytes_for_model(
        model,
        asset_rec,
        draft_storage=draft_storage,
    )
    try:
        topology = inspect_obj_topology(
            blob_bytes,
            asset_id=asset_rec.asset_id,
            content_sha256=asset_rec.content_sha256,
            limits=topology_limits or MeshTopologyLimits(),
        )
    except TopologyInspectionError as exc:
        raise GeometryBindingOperationError(
            f"Referenced asset '{asset_rec.asset_id}' failed topology inspection: {exc}",
            code="invalid_geometry_bindings",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            binding_id=binding_id,
        ) from exc

    counts = (topology.vertex_count, topology.edge_count, topology.face_count)
    local_asset_counts[asset_id] = counts
    return counts


def _parse_and_validate_element_ids_list(
    raw_element_ids: Any,
    element_kind: str,
    *,
    counts: Tuple[int, int, int],
    binding_id: Optional[str],
    allow_empty_as_invalid_request: bool = False,
) -> Tuple[str, ...]:
    """Strictly parse, deduplicate-reject, bounds-check, and canonically sort `elementIds`."""
    if not isinstance(raw_element_ids, list):
        raise GeometryBindingOperationError(
            "Field 'elementIds' must be a non-empty list of canonical source element IDs.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            binding_id=binding_id,
            field_errors={"elementIds": "Expected a list of canonical element IDs."},
        )
    if len(raw_element_ids) == 0:
        if allow_empty_as_invalid_request:
            raise GeometryBindingOperationError(
                "Field 'elementIds' must contain at least one canonical source element ID.",
                code="invalid_request",
                status_code=int(HTTPStatus.BAD_REQUEST),
                binding_id=binding_id,
                field_errors={"elementIds": "Must contain at least one element ID."},
            )
        raise GeometryBindingOperationError(
            "Empty geometry bindings are not allowed; provide at least one canonical element ID.",
            code="empty_binding_not_allowed",
            status_code=int(HTTPStatus.BAD_REQUEST),
            binding_id=binding_id,
            field_errors={"elementIds": "At least one canonical element ID is required."},
        )
    if len(raw_element_ids) > MAX_ELEMENT_IDS_PER_BINDING:
        raise GeometryBindingOperationError(
            f"Binding element count ({len(raw_element_ids)}) exceeds maximum allowed per binding ({MAX_ELEMENT_IDS_PER_BINDING}).",
            code="invalid_geometry_bindings",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            binding_id=binding_id,
            field_errors={"elementIds": f"At most {MAX_ELEMENT_IDS_PER_BINDING} elements per binding."},
        )

    limit_count = (
        counts[0] if element_kind == "vertex" else counts[1] if element_kind == "edge" else counts[2]
    )
    prefix = ELEMENT_KIND_PREFIX[element_kind]
    seen_indices: set[int] = set()
    parsed_pairs: List[Tuple[int, str]] = []

    for idx, raw_eid in enumerate(raw_element_ids):
        parsed_index = parse_canonical_element_id(raw_eid, element_kind)
        if parsed_index is None:
            raise GeometryBindingOperationError(
                f"Invalid {element_kind} elementId {raw_eid!r} at index {idx}: expected "
                f"canonical '{prefix}:<zero-based-index>' without leading zeros or GPU/triangle prefixes.",
                code="invalid_element_id",
                status_code=int(HTTPStatus.BAD_REQUEST),
                binding_id=binding_id,
                field_errors={"elementIds": f"Invalid {element_kind} elementId {raw_eid!r}."},
            )
        if parsed_index in seen_indices:
            raise GeometryBindingOperationError(
                f"Duplicate elementId '{raw_eid}' in elementIds payload; duplicate IDs are not merged.",
                code="invalid_element_id",
                status_code=int(HTTPStatus.BAD_REQUEST),
                binding_id=binding_id,
                field_errors={"elementIds": f"Duplicate elementId '{raw_eid}'."},
                diagnostics=[
                    GeometryBindingDiagnostic(
                        "error",
                        "duplicate_element_id",
                        f"elementIds[{idx}]",
                        f"Duplicate elementId '{raw_eid}'.",
                    )
                ],
            )
        if parsed_index >= limit_count:
            raise GeometryBindingOperationError(
                f"Element '{raw_eid}' is out of bounds for {element_kind} count ({limit_count}).",
                code="element_out_of_bounds",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                binding_id=binding_id,
                field_errors={"elementIds": f"Element '{raw_eid}' exceeds {element_kind} count ({limit_count})."},
                diagnostics=[
                    GeometryBindingDiagnostic(
                        "error",
                        "element_index_out_of_bounds",
                        f"elementIds[{idx}]",
                        f"Element '{raw_eid}' is out of bounds (authoritative {element_kind} count: {limit_count}).",
                    )
                ],
            )
        seen_indices.add(parsed_index)
        parsed_pairs.append((parsed_index, raw_eid))

    parsed_pairs.sort(key=lambda pair: pair[0])
    return tuple(eid for _, eid in parsed_pairs)


def _validate_candidate_document_and_refs(
    live_model: ModelDefinition,
    candidate_records: Sequence[GeometryBindingRecord],
    *,
    draft_storage: Optional[DraftStorage],
    schema_version: str = GEOMETRY_BINDING_SCHEMA_VERSION,
) -> GeometryBindingDocument:
    """Validate the complete candidate binding document (schema + cross-refs + bounds + YAML size)."""
    raw_doc = {
        "schemaVersion": schema_version,
        "bindings": [r.to_yaml_dict() for r in candidate_records],
    }
    validated, diags = validate_geometry_binding_document(
        raw_doc,
        source=GEOMETRY_BINDING_FILENAME,
        max_bindings=MAX_GEOMETRY_BINDINGS,
        max_elements_per_binding=MAX_ELEMENT_IDS_PER_BINDING,
        max_total_element_refs=MAX_TOTAL_ELEMENT_REFERENCES,
    )
    if validated is None:
        codes = [d.code for d in diags]
        first = diags[0] if diags else GeometryBindingDiagnostic(
            "error", "invalid_geometry_bindings", "", "Invalid geometry binding document."
        )
        if "duplicate_binding_id" in codes:
            raise GeometryBindingOperationError(
                first.message,
                code="duplicate_binding_id",
                status_code=int(HTTPStatus.BAD_REQUEST),
                diagnostics=diags,
            )
        if "duplicate_binding_record" in codes:
            raise GeometryBindingOperationError(
                first.message,
                code="duplicate_binding_record",
                status_code=int(HTTPStatus.BAD_REQUEST),
                diagnostics=diags,
            )
        if "invalid_binding_id" in codes:
            raise GeometryBindingOperationError(
                first.message,
                code="invalid_binding_id",
                status_code=int(HTTPStatus.BAD_REQUEST),
                diagnostics=diags,
            )
        if "empty_element_ids" in codes:
            raise GeometryBindingOperationError(
                first.message,
                code="empty_binding_not_allowed",
                status_code=int(HTTPStatus.BAD_REQUEST),
                diagnostics=diags,
            )
        if "invalid_element_id" in codes or "duplicate_element_id" in codes:
            raise GeometryBindingOperationError(
                first.message,
                code="invalid_element_id",
                status_code=int(HTTPStatus.BAD_REQUEST),
                diagnostics=diags,
            )
        if "unsupported_topology_schema_version" in codes:
            raise GeometryBindingOperationError(
                first.message,
                code="topology_schema_mismatch",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                diagnostics=diags,
            )
        if "asset_identity_mismatch" in codes:
            raise GeometryBindingOperationError(
                first.message,
                code="asset_hash_mismatch",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                diagnostics=diags,
            )
        raise GeometryBindingOperationError(
            first.message,
            code="invalid_geometry_bindings",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            diagnostics=diags,
        )

    # Cross-reference, blob integrity, and topology bounds check on copied ModelDefinition
    candidate_model = dataclass_replace(live_model, geometry_bindings=validated)
    ref_diags = validate_model_geometry_bindings(
        candidate_model,
        draft_storage=draft_storage,
        raise_on_error=False,
    )
    ref_errors = [d for d in ref_diags if d.severity == "error"]
    if ref_errors:
        # Re-run raise_on_error=True if blob integrity or symlink escape was hit so callers
        # receive fail-closed AssetIntegrityError / PathEscapeError cleanly.
        err_codes = [d.code for d in ref_errors]
        if "asset_integrity_error" in err_codes or "symlink_escape_detected" in err_codes:
            validate_model_geometry_bindings(
                candidate_model,
                draft_storage=draft_storage,
                raise_on_error=True,
            )
        first_ref = ref_errors[0]
        if "missing_region_reference" in err_codes:
            raise GeometryBindingOperationError(
                first_ref.message,
                code="missing_region_reference",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                diagnostics=ref_errors,
            )
        if "missing_asset_reference" in err_codes:
            raise GeometryBindingOperationError(
                first_ref.message,
                code="missing_asset_reference",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                diagnostics=ref_errors,
            )
        if "asset_hash_mismatch" in err_codes:
            raise GeometryBindingOperationError(
                first_ref.message,
                code="asset_hash_mismatch",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                diagnostics=ref_errors,
            )
        if "unsupported_topology_schema_version" in err_codes:
            raise GeometryBindingOperationError(
                first_ref.message,
                code="topology_schema_mismatch",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                diagnostics=ref_errors,
            )
        if "element_index_out_of_bounds" in err_codes:
            raise GeometryBindingOperationError(
                first_ref.message,
                code="element_out_of_bounds",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                diagnostics=ref_errors,
            )
        raise GeometryBindingOperationError(
            first_ref.message,
            code="invalid_geometry_bindings",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            diagnostics=ref_errors,
        )

    # Check serialized YAML byte budget before commit
    serialized = dump_geometry_binding_yaml(validated)
    if len(serialized.encode("utf-8")) > MAX_GEOMETRY_BINDINGS_FILE_BYTES:
        raise GeometryBindingOperationError(
            f"Serialized {GEOMETRY_BINDING_FILENAME} exceeds maximum allowed size "
            f"({MAX_GEOMETRY_BINDINGS_FILE_BYTES} bytes).",
            code="invalid_geometry_bindings",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            diagnostics=[
                GeometryBindingDiagnostic(
                    "error",
                    "binding_document_size_exceeded",
                    "",
                    f"Serialized binding document exceeds {MAX_GEOMETRY_BINDINGS_FILE_BYTES} bytes.",
                )
            ],
        )

    return validated


def _build_record_from_create_fields(
    live_model: ModelDefinition,
    raw_binding: Mapping[str, Any],
    existing_by_id: Mapping[str, GeometryBindingRecord],
    *,
    draft_storage: Optional[DraftStorage],
    local_asset_counts: Dict[str, Tuple[int, int, int]],
) -> GeometryBindingRecord:
    """Validate all create fields and construct an immutable `GeometryBindingRecord`."""
    unknown_fields = sorted(k for k in raw_binding.keys() if k not in ALLOWED_BINDING_FIELDS)
    if unknown_fields:
        raise GeometryBindingOperationError(
            f"Unsupported binding field(s): {', '.join(unknown_fields)}. "
            f"Allowed fields: {sorted(ALLOWED_BINDING_FIELDS)}.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
        )

    raw_bid = raw_binding.get("bindingId")
    if not is_valid_binding_id(raw_bid):
        raise GeometryBindingOperationError(
            f"Invalid bindingId {raw_bid!r}: must match ^[a-z][a-z0-9_]{{0,63}}$ "
            "and not be a reserved identifier (bindingId is never auto-generated).",
            code="invalid_binding_id",
            status_code=int(HTTPStatus.BAD_REQUEST),
            field_errors={"bindingId": "Must match ^[a-z][a-z0-9_]{0,63}$ and not be reserved."},
        )
    assert isinstance(raw_bid, str)

    if raw_bid in existing_by_id:
        raise GeometryBindingOperationError(
            f"Geometry binding '{raw_bid}' already exists.",
            code="duplicate_binding_id",
            status_code=int(HTTPStatus.BAD_REQUEST),
            binding_id=raw_bid,
            field_errors={"bindingId": f"Binding '{raw_bid}' already exists."},
        )

    raw_rid = raw_binding.get("regionId")
    if not is_valid_region_id(raw_rid):
        raise GeometryBindingOperationError(
            f"Invalid regionId {raw_rid!r}: must be a canonical semantic region identifier.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            binding_id=raw_bid,
            field_errors={"regionId": "Must be a valid canonical regionId."},
        )
    assert isinstance(raw_rid, str)
    if raw_rid not in live_model.semantic_regions.by_id():
        raise GeometryBindingOperationError(
            f"Semantic region '{raw_rid}' does not exist in model '{live_model.model_id}'.",
            code="missing_region_reference",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            binding_id=raw_bid,
            field_errors={"regionId": f"Region '{raw_rid}' does not exist."},
        )

    raw_topo = raw_binding.get("topologySchemaVersion")
    if (
        not isinstance(raw_topo, str)
        or raw_topo not in SUPPORTED_BINDING_TOPOLOGY_SCHEMA_VERSIONS
        or raw_topo != TOPOLOGY_SCHEMA_VERSION
    ):
        raise GeometryBindingOperationError(
            f"Unsupported topologySchemaVersion {raw_topo!r} (expected '{TOPOLOGY_SCHEMA_VERSION}').",
            code="topology_schema_mismatch",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            binding_id=raw_bid,
            field_errors={"topologySchemaVersion": f"Must equal '{TOPOLOGY_SCHEMA_VERSION}'."},
        )

    raw_aid = raw_binding.get("assetId")
    if not isinstance(raw_aid, str) or not ASSET_ID_RE.match(raw_aid):
        raise GeometryBindingOperationError(
            f"Invalid assetId {raw_aid!r}: expected 'asset_sha256_<24-lowercase-hex>'.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            binding_id=raw_bid,
            field_errors={"assetId": "Invalid canonical assetId format."},
        )

    raw_sha = raw_binding.get("contentSha256")
    if not isinstance(raw_sha, str) or not SHA256_HEX_RE.match(raw_sha):
        raise GeometryBindingOperationError(
            "Invalid contentSha256: expected 64-character lowercase hex digest.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            binding_id=raw_bid,
            field_errors={"contentSha256": "Expected 64-char lowercase hex SHA-256."},
        )

    if derive_asset_id(raw_sha) != raw_aid:
        raise GeometryBindingOperationError(
            f"assetId '{raw_aid}' does not match contentSha256 digest.",
            code="asset_hash_mismatch",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            binding_id=raw_bid,
            field_errors={"contentSha256": "contentSha256 does not match assetId."},
        )

    raw_kind = raw_binding.get("elementKind")
    if not isinstance(raw_kind, str) or raw_kind not in VALID_BINDING_ELEMENT_KINDS:
        raise GeometryBindingOperationError(
            f"Invalid elementKind {raw_kind!r}: expected one of {list(VALID_BINDING_ELEMENT_KINDS)}.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            binding_id=raw_bid,
            field_errors={"elementKind": f"Must be one of {list(VALID_BINDING_ELEMENT_KINDS)}."},
        )

    counts = _resolve_asset_topology_counts(
        live_model,
        raw_aid,
        raw_sha,
        draft_storage=draft_storage,
        local_asset_counts=local_asset_counts,
        binding_id=raw_bid,
    )

    canonical_eids = _parse_and_validate_element_ids_list(
        raw_binding.get("elementIds"),
        raw_kind,
        counts=counts,
        binding_id=raw_bid,
        allow_empty_as_invalid_request=False,
    )

    return GeometryBindingRecord(
        binding_id=raw_bid,
        region_id=raw_rid,
        asset_id=raw_aid,
        content_sha256=raw_sha,
        topology_schema_version=raw_topo,
        element_kind=raw_kind,
        element_ids=canonical_eids,
    )


def _apply_membership_op_to_record(
    live_model: ModelDefinition,
    existing: GeometryBindingRecord,
    operation: Any,
    raw_element_ids: Any,
    *,
    draft_storage: Optional[DraftStorage],
    local_asset_counts: Dict[str, Tuple[int, int, int]],
) -> Tuple[GeometryBindingRecord, bool]:
    """Apply `replace`, `add`, or `remove` to one existing binding without altering identity."""
    if not isinstance(operation, str) or operation not in VALID_MEMBERSHIP_OPERATIONS:
        raise GeometryBindingOperationError(
            f"Invalid membership operation {operation!r}: expected one of {list(VALID_MEMBERSHIP_OPERATIONS)}.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            binding_id=existing.binding_id,
            field_errors={"operation": f"Must be one of {list(VALID_MEMBERSHIP_OPERATIONS)}."},
        )

    counts = _resolve_asset_topology_counts(
        live_model,
        existing.asset_id,
        existing.content_sha256,
        draft_storage=draft_storage,
        local_asset_counts=local_asset_counts,
        binding_id=existing.binding_id,
    )

    incoming_eids = _parse_and_validate_element_ids_list(
        raw_element_ids,
        existing.element_kind,
        counts=counts,
        binding_id=existing.binding_id,
        allow_empty_as_invalid_request=(operation in ("add", "remove")),
    )

    current_set = set(existing.element_ids)
    incoming_set = set(incoming_eids)

    if operation == "replace":
        next_set = incoming_set
    elif operation == "add":
        next_set = current_set | incoming_set
    else:  # remove
        next_set = current_set - incoming_set
        if len(next_set) == 0:
            raise GeometryBindingOperationError(
                f"Cannot remove final element(s) from binding '{existing.binding_id}'. "
                "Empty bindings are not allowed; delete the binding explicitly instead.",
                code="empty_binding_not_allowed",
                status_code=int(HTTPStatus.BAD_REQUEST),
                binding_id=existing.binding_id,
                field_errors={"elementIds": "Removing the final element is not allowed."},
            )

    if len(next_set) > MAX_ELEMENT_IDS_PER_BINDING:
        raise GeometryBindingOperationError(
            f"Resulting binding element count ({len(next_set)}) exceeds maximum allowed per binding "
            f"({MAX_ELEMENT_IDS_PER_BINDING}).",
            code="invalid_geometry_bindings",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            binding_id=existing.binding_id,
        )

    sorted_next = tuple(
        sorted(
            next_set,
            key=lambda eid: parse_canonical_element_id(eid, existing.element_kind) or 0,
        )
    )
    if sorted_next == existing.element_ids:
        return existing, False

    updated = GeometryBindingRecord(
        binding_id=existing.binding_id,
        region_id=existing.region_id,
        asset_id=existing.asset_id,
        content_sha256=existing.content_sha256,
        topology_schema_version=existing.topology_schema_version,
        element_kind=existing.element_kind,
        element_ids=sorted_next,
    )
    return updated, True


def apply_create_binding(
    live_model: ModelDefinition,
    payload: Mapping[str, Any],
    *,
    draft_storage: Optional[DraftStorage] = None,
) -> Tuple[GeometryBindingDocument, GeometryBindingRecord]:
    """Validate and apply creation of a single geometry binding on a copied document."""
    if not isinstance(payload, Mapping):
        raise GeometryBindingOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
        )

    if "binding" in payload:
        unknown_top = sorted(k for k in payload.keys() if k not in _CREATE_TOP_KEYS_NESTED)
        if unknown_top:
            raise GeometryBindingOperationError(
                f"Unsupported top-level field(s): {', '.join(unknown_top)}.",
                code="invalid_request",
            )
        raw_binding = payload.get("binding")
        if not isinstance(raw_binding, Mapping):
            raise GeometryBindingOperationError(
                "Field 'binding' must be a JSON object.",
                code="invalid_request",
                field_errors={"binding": "Expected a binding object."},
            )
    else:
        unknown_top = sorted(k for k in payload.keys() if k not in _CREATE_TOP_KEYS_FLAT)
        if unknown_top:
            raise GeometryBindingOperationError(
                f"Unsupported field(s) in binding creation request: {', '.join(unknown_top)}.",
                code="invalid_request",
            )
        raw_binding = {k: v for k, v in payload.items() if k != "expectedModelRevision"}

    doc = live_model.geometry_bindings
    if len(doc.bindings) >= MAX_GEOMETRY_BINDINGS:
        raise GeometryBindingOperationError(
            f"Cannot create binding: maximum limit ({MAX_GEOMETRY_BINDINGS}) reached.",
            code="invalid_geometry_bindings",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            diagnostics=[
                GeometryBindingDiagnostic(
                    "error",
                    "binding_count_exceeded",
                    "bindings",
                    f"Binding count ({len(doc.bindings) + 1}) exceeds maximum allowed ({MAX_GEOMETRY_BINDINGS}).",
                )
            ],
        )

    local_asset_counts: Dict[str, Tuple[int, int, int]] = {}
    new_record = _build_record_from_create_fields(
        live_model,
        raw_binding,
        doc.by_id(),
        draft_storage=draft_storage,
        local_asset_counts=local_asset_counts,
    )

    candidate_records = list(doc.bindings) + [new_record]
    validated_doc = _validate_candidate_document_and_refs(
        live_model,
        candidate_records,
        draft_storage=draft_storage,
        schema_version=doc.schema_version,
    )
    return validated_doc, new_record


def apply_update_binding_membership(
    live_model: ModelDefinition,
    binding_id: str,
    payload: Mapping[str, Any],
    *,
    draft_storage: Optional[DraftStorage] = None,
) -> Tuple[GeometryBindingDocument, GeometryBindingRecord, bool]:
    """Validate and apply `replace` / `add` / `remove` membership update on a copied document."""
    if not isinstance(payload, Mapping):
        raise GeometryBindingOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
            binding_id=binding_id,
        )

    # Explicitly reject immutable identity field updates with a clear message
    immutable_attempted = sorted(k for k in payload.keys() if k in IMMUTABLE_BINDING_FIELDS)
    if immutable_attempted:
        raise GeometryBindingOperationError(
            f"Immutable binding field(s) cannot be modified: {', '.join(immutable_attempted)}. "
            "Delete the binding and create a new one to change region, asset, schema, or kind.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            binding_id=binding_id,
            field_errors={k: "Immutable field cannot be modified." for k in immutable_attempted},
        )

    unknown_top = sorted(k for k in payload.keys() if k not in _UPDATE_TOP_KEYS)
    if unknown_top:
        raise GeometryBindingOperationError(
            f"Unsupported field(s) in binding update request: {', '.join(unknown_top)}.",
            code="invalid_request",
            binding_id=binding_id,
        )

    doc = live_model.geometry_bindings
    existing = doc.by_id().get(binding_id)
    if existing is None:
        raise BindingNotFoundError(live_model.model_id, binding_id)

    local_asset_counts: Dict[str, Tuple[int, int, int]] = {}
    updated_record, changed = _apply_membership_op_to_record(
        live_model,
        existing,
        payload.get("operation"),
        payload.get("elementIds"),
        draft_storage=draft_storage,
        local_asset_counts=local_asset_counts,
    )
    if not changed:
        return doc, existing, False

    candidate_records = [
        updated_record if r.binding_id == binding_id else r for r in doc.bindings
    ]
    validated_doc = _validate_candidate_document_and_refs(
        live_model,
        candidate_records,
        draft_storage=draft_storage,
        schema_version=doc.schema_version,
    )
    return validated_doc, updated_record, True


def apply_delete_binding(
    live_model: ModelDefinition,
    binding_id: str,
    payload: Mapping[str, Any],
    *,
    draft_storage: Optional[DraftStorage] = None,
) -> Tuple[GeometryBindingDocument, GeometryBindingRecord]:
    """Validate and remove one binding by `bindingId` (zero cascade; never touches regions/blobs)."""
    if not isinstance(payload, Mapping):
        raise GeometryBindingOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
            binding_id=binding_id,
        )

    unknown_top = sorted(k for k in payload.keys() if k not in _DELETE_TOP_KEYS)
    if unknown_top:
        raise GeometryBindingOperationError(
            f"Unsupported field(s) in binding delete request: {', '.join(unknown_top)}.",
            code="invalid_request",
            binding_id=binding_id,
        )

    doc = live_model.geometry_bindings
    existing = doc.by_id().get(binding_id)
    if existing is None:
        raise BindingNotFoundError(live_model.model_id, binding_id)

    # ANAT-306A deletion guard: block deleting any binding referenced by an enabled parameter target
    from .parameter_target_service import inspect_binding_target_dependencies

    target_deps = inspect_binding_target_dependencies(live_model, binding_id)
    if not target_deps["deletable"]:
        raise GeometryBindingOperationError(
            (
                f"Geometry binding '{binding_id}' is referenced by {target_deps['targetCount']} "
                "enabled parameter target(s) and cannot be deleted until those targets are resolved."
            ),
            code="binding_referenced_by_targets",
            status_code=int(HTTPStatus.CONFLICT),
            binding_id=binding_id,
            extra={"targetIds": list(target_deps["targetIds"])},
        )

    remaining = [r for r in doc.bindings if r.binding_id != binding_id]
    validated_doc = _validate_candidate_document_and_refs(
        live_model,
        remaining,
        draft_storage=draft_storage,
        schema_version=doc.schema_version,
    )
    return validated_doc, existing


def apply_bulk_binding_operations(
    live_model: ModelDefinition,
    payload: Mapping[str, Any],
    *,
    draft_storage: Optional[DraftStorage] = None,
    max_operations: int = MAX_BULK_BINDING_OPERATIONS,
) -> Tuple[GeometryBindingDocument, bool, List[Dict[str, Any]]]:
    """Apply a bounded list of create/replace/add/remove/delete binding ops atomically in memory.

    All-or-nothing semantics:
    - Enforces `1 <= len(operations) <= max_operations` and cumulative element budget.
    - Rejects duplicate or conflicting `bindingId` targets within the same batch.
    - Validates every operation and the complete final document + cross-refs + blob
      integrity before returning.
    - Returns `(validated_doc, changed, operation_results)`.
    """
    if not isinstance(payload, Mapping):
        raise GeometryBindingOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
        )

    unknown_top = sorted(k for k in payload.keys() if k not in _BULK_TOP_KEYS)
    if unknown_top:
        raise GeometryBindingOperationError(
            f"Unsupported top-level field(s) in bulk request: {', '.join(unknown_top)}.",
            code="invalid_bulk_operation",
        )

    raw_ops = payload.get("operations")
    if not isinstance(raw_ops, list) or len(raw_ops) == 0:
        raise GeometryBindingOperationError(
            "Field 'operations' must be a non-empty list of binding operations.",
            code="invalid_bulk_operation",
            field_errors={"operations": "Provide between 1 and 64 operations."},
        )
    if len(raw_ops) > max_operations:
        raise GeometryBindingOperationError(
            f"Bulk operation count ({len(raw_ops)}) exceeds maximum allowed ({max_operations}).",
            code="invalid_bulk_operation",
            field_errors={"operations": f"At most {max_operations} operations per bulk request."},
        )

    # Pre-scan batch for structure, duplicate/conflicting bindingIds, and total incoming element budget
    seen_batch_binding_ids: Dict[str, int] = {}
    batch_incoming_elements = 0
    for idx, entry in enumerate(raw_ops):
        if not isinstance(entry, Mapping):
            raise GeometryBindingOperationError(
                f"Bulk operation at index {idx} must be a JSON object.",
                code="invalid_bulk_operation",
            )
        op_kind = entry.get("operation")
        if not isinstance(op_kind, str) or op_kind not in VALID_BULK_OPERATIONS:
            raise GeometryBindingOperationError(
                f"Invalid operation {op_kind!r} at operations[{idx}]: expected one of {list(VALID_BULK_OPERATIONS)}.",
                code="invalid_bulk_operation",
            )
        bid = entry.get("bindingId")
        if not is_valid_binding_id(bid):
            raise GeometryBindingOperationError(
                f"Invalid bindingId {bid!r} at operations[{idx}].",
                code="invalid_binding_id",
            )
        assert isinstance(bid, str)
        if bid in seen_batch_binding_ids:
            raise GeometryBindingOperationError(
                f"Conflicting bulk operations targeting the same bindingId '{bid}' "
                f"(operations[{seen_batch_binding_ids[bid]}] and operations[{idx}]).",
                code="invalid_bulk_operation",
                binding_id=bid,
            )
        seen_batch_binding_ids[bid] = idx

        if op_kind in ("create", "replace", "add", "remove"):
            eids = entry.get("elementIds")
            if isinstance(eids, list):
                batch_incoming_elements += len(eids)
                if batch_incoming_elements > MAX_TOTAL_ELEMENT_REFERENCES:
                    raise GeometryBindingOperationError(
                        f"Bulk request total element references ({batch_incoming_elements}) exceeds "
                        f"maximum budget ({MAX_TOTAL_ELEMENT_REFERENCES}).",
                        code="invalid_bulk_operation",
                    )

    doc = live_model.geometry_bindings
    working: Dict[str, GeometryBindingRecord] = dict(doc.by_id())
    local_asset_counts: Dict[str, Tuple[int, int, int]] = {}
    op_results: List[Dict[str, Any]] = []
    any_changed = False

    for idx, entry in enumerate(raw_ops):
        op_kind = str(entry["operation"])
        bid = str(entry["bindingId"])

        if op_kind == "create":
            unknown_keys = sorted(k for k in entry.keys() if k not in _BULK_CREATE_KEYS)
            if unknown_keys:
                raise GeometryBindingOperationError(
                    f"Unsupported field(s) in bulk create at operations[{idx}]: {', '.join(unknown_keys)}.",
                    code="invalid_bulk_operation",
                    binding_id=bid,
                )
            raw_create = {k: v for k, v in entry.items() if k != "operation"}
            created = _build_record_from_create_fields(
                live_model,
                raw_create,
                working,
                draft_storage=draft_storage,
                local_asset_counts=local_asset_counts,
            )
            working[bid] = created
            any_changed = True
            op_results.append({"operation": "create", "bindingId": bid, "changed": True})

        elif op_kind in ("replace", "add", "remove"):
            immutable_attempted = sorted(
                k for k in entry.keys() if k in IMMUTABLE_BINDING_FIELDS and k != "bindingId"
            )
            if immutable_attempted:
                raise GeometryBindingOperationError(
                    f"Immutable binding field(s) cannot be modified at operations[{idx}]: "
                    f"{', '.join(immutable_attempted)}.",
                    code="invalid_request",
                    binding_id=bid,
                )
            unknown_keys = sorted(k for k in entry.keys() if k not in _BULK_MEMBERSHIP_KEYS)
            if unknown_keys:
                raise GeometryBindingOperationError(
                    f"Unsupported field(s) in bulk {op_kind} at operations[{idx}]: {', '.join(unknown_keys)}.",
                    code="invalid_bulk_operation",
                    binding_id=bid,
                )
            existing = working.get(bid)
            if existing is None:
                raise BindingNotFoundError(live_model.model_id, bid)
            updated, changed = _apply_membership_op_to_record(
                live_model,
                existing,
                op_kind,
                entry.get("elementIds"),
                draft_storage=draft_storage,
                local_asset_counts=local_asset_counts,
            )
            working[bid] = updated
            if changed:
                any_changed = True
            op_results.append({"operation": op_kind, "bindingId": bid, "changed": changed})

        elif op_kind == "delete":
            unknown_keys = sorted(k for k in entry.keys() if k not in _BULK_DELETE_KEYS)
            if unknown_keys:
                raise GeometryBindingOperationError(
                    f"Unsupported field(s) in bulk delete at operations[{idx}]: {', '.join(unknown_keys)}.",
                    code="invalid_bulk_operation",
                    binding_id=bid,
                )
            if bid not in working:
                raise BindingNotFoundError(live_model.model_id, bid)
            from .parameter_target_service import inspect_binding_target_dependencies

            target_deps = inspect_binding_target_dependencies(live_model, bid)
            if not target_deps["deletable"]:
                raise GeometryBindingOperationError(
                    (
                        f"Geometry binding '{bid}' is referenced by {target_deps['targetCount']} "
                        "enabled parameter target(s) and cannot be deleted until those targets are resolved."
                    ),
                    code="binding_referenced_by_targets",
                    status_code=int(HTTPStatus.CONFLICT),
                    binding_id=bid,
                    extra={"targetIds": list(target_deps["targetIds"])},
                )
            del working[bid]
            any_changed = True
            op_results.append({"operation": "delete", "bindingId": bid, "changed": True})

    if not any_changed:
        return doc, False, op_results

    validated_doc = _validate_candidate_document_and_refs(
        live_model,
        list(working.values()),
        draft_storage=draft_storage,
        schema_version=doc.schema_version,
    )
    return validated_doc, True, op_results


def serialize_geometry_binding_file(doc: GeometryBindingDocument) -> str:
    """Serialize a validated GeometryBindingDocument to canonical deterministic YAML text."""
    return dump_geometry_binding_yaml(doc)
