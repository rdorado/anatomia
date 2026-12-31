"""Read-only geometry binding cross-reference validation, asset integrity, and dependency reporting (ANAT-305A).

Validates `geometry_bindings.yaml` records against the live model's:
- `semantic_regions.yaml` (`model.semantic_regions`)
- `assets.yaml` (`model.assets`)
- Confined, SHA-256-verified immutable asset blobs (`DraftStorage`)
- Authoritative source topology counts derived via ANAT-302A (`inspect_obj_topology`)

Also provides a strictly read-only dependency index mapping:
- Region -> referencing bindings (and deletion-guard readiness)
- Asset -> referencing bindings (and deletion-guard readiness)
- Binding -> region and asset references

Architectural Invariants:
- Never mutates disk, snapshots, CURRENT pointers, revisions, or shared caches
  (`CompositionEngine` and metric-graph caches are never touched).
- Uses strictly bounded, invocation-local validation caches so multiple bindings
  referencing the same asset parse the OBJ blob once per validation pass without
  populating any shared or persistent cache.
- Never trusts client-provided or cached YAML metadata counts for topology bounds;
  always verifies blob SHA-256 and derives authoritative counts from verified bytes.
- Pure Python 3.10+ standard library only; zero `eval`/`exec`; zero raw mesh logging.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from ..models.draft_storage import (
    AssetIntegrityError,
    DraftStorage,
    DraftStorageError,
    PathEscapeError,
    read_verified_blob_under_root,
    validate_safe_identifier,
)
from ..schemas.asset_schema import ASSET_ID_RE, SUPPORTED_ASSET_FORMATS, MeshAssetRecord
from ..schemas.geometry_binding_schema import (
    DEFAULT_BINDING_PAGE_LIMIT,
    GEOMETRY_BINDING_FILENAME,
    MAX_BINDING_PAGE_LIMIT,
    MAX_VALIDATED_ASSETS_PER_MODEL,
    VALID_BINDING_ELEMENT_KINDS,
    GeometryBindingDiagnostic,
    GeometryBindingDocument,
    GeometryBindingRecord,
    GeometryBindingValidationError,
    parse_canonical_element_id,
)
from ..schemas.model_schema import ORIGIN_USER_DEFINED, ModelDefinition
from ..schemas.semantic_region_schema import is_valid_region_id
from .mesh_topology import (
    TOPOLOGY_SCHEMA_VERSION,
    MeshTopologyLimits,
    TopologyInspectionError,
    inspect_obj_topology,
)
from .model_service import ModelService


def _resolve_blob_bytes_for_model(
    model: ModelDefinition,
    record: MeshAssetRecord,
    *,
    draft_storage: Optional[DraftStorage] = None,
    blob_root_override: Optional[Path] = None,
) -> bytes:
    """Read and verify an asset's immutable blob bytes under confined draft storage."""
    if blob_root_override is not None:
        return read_verified_blob_under_root(
            blob_root_override,
            record.content_sha256,
            expected_byte_length=record.byte_length,
        )
    if model.origin != ORIGIN_USER_DEFINED or not model.draft_id:
        raise AssetIntegrityError(
            f"Asset '{record.asset_id}' cannot be resolved outside confined draft storage."
        )
    if draft_storage is not None:
        return draft_storage.read_verified_draft_blob(
            model.draft_id,
            record.content_sha256,
            expected_byte_length=record.byte_length,
        )
    # Fallback for direct load_model_definition() calls without DraftStorage:
    # locate `<draft_root>` from `model.source_dir` when it is either `<draft_root>`
    # or `<draft_root>/revisions/<snap_id>`.
    source_path = Path(model.source_dir).resolve(strict=False)
    if source_path.parent.name == "revisions":
        draft_root = source_path.parent.parent
    else:
        draft_root = source_path
    return read_verified_blob_under_root(
        draft_root,
        record.content_sha256,
        expected_byte_length=record.byte_length,
    )


def validate_model_geometry_bindings(
    model: ModelDefinition,
    *,
    draft_storage: Optional[DraftStorage] = None,
    blob_root_override: Optional[Path] = None,
    topology_limits: Optional[MeshTopologyLimits] = None,
    max_validated_assets: int = MAX_VALIDATED_ASSETS_PER_MODEL,
    raise_on_error: bool = True,
) -> List[GeometryBindingDiagnostic]:
    """Validate all cross-document references, asset integrity, and topology bounds.

    Checks for every binding in `model.geometry_bindings.bindings`:
    1. `regionId` exists in `model.semantic_regions` (same model).
    2. `assetId` exists in `model.assets` (`assets.yaml`, same model).
    3. `contentSha256` matches registered asset's `content_sha256`.
    4. `topologySchemaVersion` equals `TOPOLOGY_SCHEMA_VERSION` (`"1.0"`).
    5. Registered asset format is supported (`"obj"`).
    6. Committed blob passes confinement, symlink, byte-length, and SHA-256 verification.
    7. Authoritative source topology counts (`vertices`, `edges`, `faces`) are derived
       via `inspect_obj_topology()` once per unique asset in a bounded local cache.
    8. Every canonical `elementId` index is strictly within `[0, authoritative_count)`.

    When `raise_on_error=True`:
    - Raises `PathEscapeError` / `AssetIntegrityError` for symlink escapes or
      missing/tampered committed blobs (fail-closed, never auto-repairs).
    - Raises `GeometryBindingValidationError` for missing regions/assets, hash
      mismatches, unsupported formats, invalid OBJ topology, or out-of-bounds IDs.
    """
    doc: GeometryBindingDocument = model.geometry_bindings
    if not doc.bindings:
        return []

    diagnostics: List[GeometryBindingDiagnostic] = []
    known_regions = model.semantic_regions.by_id()
    known_assets = model.assets

    # Invocation-local bounded cache: assetId -> (vertex_count, edge_count, face_count)
    # Never shared across requests and never touches CompositionEngine or _GRAPH_CACHE.
    local_asset_counts: Dict[str, Tuple[int, int, int]] = {}
    failed_assets: Dict[str, str] = {}
    limits = topology_limits or MeshTopologyLimits()

    for idx, binding in enumerate(doc.bindings):
        entry_path = f"bindings[{idx}]"

        # 1. Semantic region reference check (same model)
        if binding.region_id not in known_regions:
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="missing_region_reference",
                    path=f"{entry_path}.regionId",
                    message=(
                        f"Binding '{binding.binding_id}' references unknown semantic region "
                        f"'{binding.region_id}'."
                    ),
                )
            )

        # 2. Topology schema version check
        if binding.topology_schema_version != TOPOLOGY_SCHEMA_VERSION:
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="unsupported_topology_schema_version",
                    path=f"{entry_path}.topologySchemaVersion",
                    message=(
                        f"Binding '{binding.binding_id}' uses unsupported topologySchemaVersion "
                        f"{binding.topology_schema_version!r} (expected '{TOPOLOGY_SCHEMA_VERSION}')."
                    ),
                )
            )

        # 3. Asset manifest reference check (same model)
        asset_rec = known_assets.get(binding.asset_id)
        if asset_rec is None:
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="missing_asset_reference",
                    path=f"{entry_path}.assetId",
                    message=(
                        f"Binding '{binding.binding_id}' references unknown mesh asset "
                        f"'{binding.asset_id}' not registered in assets.yaml."
                    ),
                )
            )
            continue

        # 4. Content SHA-256 match against registered asset
        if binding.content_sha256 != asset_rec.content_sha256:
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="asset_hash_mismatch",
                    path=f"{entry_path}.contentSha256",
                    message=(
                        f"Binding '{binding.binding_id}' contentSha256 does not match registered "
                        f"asset '{binding.asset_id}'."
                    ),
                )
            )
            continue

        # 5. Asset format support
        if asset_rec.format not in SUPPORTED_ASSET_FORMATS:
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="unsupported_asset_format",
                    path=f"{entry_path}.assetId",
                    message=(
                        f"Binding '{binding.binding_id}' references asset '{binding.asset_id}' "
                        f"with unsupported format '{asset_rec.format}'."
                    ),
                )
            )
            continue

        # 6. Resolve authoritative source topology counts via bounded local cache
        counts = local_asset_counts.get(binding.asset_id)
        if counts is None:
            if binding.asset_id in failed_assets:
                diagnostics.append(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code=failed_assets[binding.asset_id],
                        path=f"{entry_path}.assetId",
                        message=(
                            f"Binding '{binding.binding_id}' references asset '{binding.asset_id}' "
                            f"which failed integrity or topology validation."
                        ),
                    )
                )
                continue

            if len(local_asset_counts) + len(failed_assets) >= max_validated_assets:
                diagnostics.append(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="validated_asset_limit_exceeded",
                        path="bindings",
                        message=(
                            f"Distinct assets referenced by geometry bindings exceeds maximum "
                            f"validation budget ({max_validated_assets})."
                        ),
                    )
                )
                break

            try:
                blob_bytes = _resolve_blob_bytes_for_model(
                    model,
                    asset_rec,
                    draft_storage=draft_storage,
                    blob_root_override=blob_root_override,
                )
            except PathEscapeError as exc:
                if raise_on_error:
                    raise
                failed_assets[binding.asset_id] = "symlink_escape_detected"
                diagnostics.append(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="symlink_escape_detected",
                        path=f"{entry_path}.assetId",
                        message=str(exc),
                    )
                )
                continue
            except (AssetIntegrityError, DraftStorageError) as exc:
                if raise_on_error:
                    raise
                failed_assets[binding.asset_id] = "asset_integrity_error"
                diagnostics.append(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="asset_integrity_error",
                        path=f"{entry_path}.assetId",
                        message=str(exc),
                    )
                )
                continue

            try:
                topology = inspect_obj_topology(
                    blob_bytes,
                    asset_id=asset_rec.asset_id,
                    content_sha256=asset_rec.content_sha256,
                    limits=limits,
                )
            except TopologyInspectionError as exc:
                failed_assets[binding.asset_id] = "asset_topology_invalid"
                diagnostics.append(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="asset_topology_invalid",
                        path=f"{entry_path}.assetId",
                        message=(
                            f"Referenced asset '{asset_rec.asset_id}' failed topology inspection: "
                            f"{exc}"
                        ),
                    )
                )
                continue

            counts = (topology.vertex_count, topology.edge_count, topology.face_count)
            local_asset_counts[binding.asset_id] = counts

        # 7. Authoritative bounds check for every canonical element ID
        if binding.element_kind == "vertex":
            limit_count = counts[0]
        elif binding.element_kind == "edge":
            limit_count = counts[1]
        else:
            limit_count = counts[2]

        oob_errors = 0
        for e_idx, eid in enumerate(binding.element_ids):
            parsed_index = parse_canonical_element_id(eid, binding.element_kind)
            if parsed_index is None:
                oob_errors += 1
                if oob_errors <= 8:
                    diagnostics.append(
                        GeometryBindingDiagnostic(
                            severity="error",
                            code="invalid_element_id",
                            path=f"{entry_path}.elementIds[{e_idx}]",
                            message=f"Binding '{binding.binding_id}' contains invalid elementId {eid!r}.",
                        )
                    )
                continue
            if parsed_index >= limit_count:
                oob_errors += 1
                if oob_errors <= 8:
                    diagnostics.append(
                        GeometryBindingDiagnostic(
                            severity="error",
                            code="element_index_out_of_bounds",
                            path=f"{entry_path}.elementIds[{e_idx}]",
                            message=(
                                f"Binding '{binding.binding_id}' references {binding.element_kind} "
                                f"'{eid}' which is out of bounds for asset '{binding.asset_id}' "
                                f"(authoritative {binding.element_kind} count: {limit_count})."
                            ),
                        )
                    )

    if raise_on_error and any(d.severity == "error" for d in diagnostics):
        first_msg = diagnostics[0].message
        raise GeometryBindingValidationError(
            f"{GEOMETRY_BINDING_FILENAME}: {first_msg}",
            diagnostics=diagnostics,
        )

    return diagnostics


def build_geometry_binding_dependency_index(model: ModelDefinition) -> Dict[str, Any]:
    """Build a strictly read-only deterministic dependency index for a model's geometry bindings.

    Maps:
    - `byRegion`: regionId -> referencing bindingIds, assetIds, element counts, and deletion guard
    - `byAsset`:  assetId -> referencing bindingIds, regionIds, element counts, and deletion guard
    - `byBinding`: bindingId -> regionId, assetId, contentSha256, topologySchemaVersion, kind, count
    - `summary`: overall binding/reference/protected counts
    """
    ordered = model.geometry_bindings.ordered_bindings()

    by_region: Dict[str, Dict[str, Any]] = {}
    by_asset: Dict[str, Dict[str, Any]] = {}
    by_binding: Dict[str, Dict[str, Any]] = {}
    counts_by_kind: Dict[str, int] = {"vertex": 0, "edge": 0, "face": 0}
    total_element_refs = 0

    for rec in ordered:
        elem_count = len(rec.element_ids)
        total_element_refs += elem_count
        if rec.element_kind in counts_by_kind:
            counts_by_kind[rec.element_kind] += elem_count

        by_binding[rec.binding_id] = {
            "bindingId": rec.binding_id,
            "regionId": rec.region_id,
            "assetId": rec.asset_id,
            "contentSha256": rec.content_sha256,
            "topologySchemaVersion": rec.topology_schema_version,
            "elementKind": rec.element_kind,
            "elementCount": elem_count,
        }

        r_entry = by_region.get(rec.region_id)
        if r_entry is None:
            r_entry = {
                "regionId": rec.region_id,
                "bindingIds": [],
                "assetIds": [],
                "bindingCount": 0,
                "elementCounts": {"vertex": 0, "edge": 0, "face": 0, "total": 0},
                "deletable": False,
                "blockingReason": "region_referenced_by_bindings",
            }
            by_region[rec.region_id] = r_entry
        r_entry["bindingIds"].append(rec.binding_id)
        if rec.asset_id not in r_entry["assetIds"]:
            r_entry["assetIds"].append(rec.asset_id)
        r_entry["bindingCount"] += 1
        r_entry["elementCounts"][rec.element_kind] += elem_count
        r_entry["elementCounts"]["total"] += elem_count

        a_entry = by_asset.get(rec.asset_id)
        if a_entry is None:
            a_entry = {
                "assetId": rec.asset_id,
                "bindingIds": [],
                "regionIds": [],
                "bindingCount": 0,
                "elementCounts": {"vertex": 0, "edge": 0, "face": 0, "total": 0},
                "deletable": False,
                "blockingReason": "asset_referenced_by_bindings",
            }
            by_asset[rec.asset_id] = a_entry
        a_entry["bindingIds"].append(rec.binding_id)
        if rec.region_id not in a_entry["regionIds"]:
            a_entry["regionIds"].append(rec.region_id)
        a_entry["bindingCount"] += 1
        a_entry["elementCounts"][rec.element_kind] += elem_count
        a_entry["elementCounts"]["total"] += elem_count

    for r_entry in by_region.values():
        r_entry["bindingIds"].sort()
        r_entry["assetIds"].sort()
    for a_entry in by_asset.values():
        a_entry["bindingIds"].sort()
        a_entry["regionIds"].sort()

    sorted_by_region = {rid: by_region[rid] for rid in sorted(by_region.keys())}
    sorted_by_asset = {aid: by_asset[aid] for aid in sorted(by_asset.keys())}
    sorted_by_binding = {bid: by_binding[bid] for bid in sorted(by_binding.keys())}

    return {
        "summary": {
            "totalBindings": len(ordered),
            "totalElementReferences": total_element_refs,
            "boundRegionCount": len(sorted_by_region),
            "boundAssetCount": len(sorted_by_asset),
            "countsByKind": counts_by_kind,
            "protectedRegionIds": list(sorted_by_region.keys()),
            "protectedAssetIds": list(sorted_by_asset.keys()),
        },
        "byRegion": sorted_by_region,
        "byAsset": sorted_by_asset,
        "byBinding": sorted_by_binding,
    }


def inspect_region_binding_dependencies(
    model: ModelDefinition,
    region_id: str,
) -> Dict[str, Any]:
    """Read-only deletion-guard check returning all geometry bindings targeting `region_id`."""
    index = build_geometry_binding_dependency_index(model)
    entry = index["byRegion"].get(region_id)
    if entry is None:
        return {
            "regionId": region_id,
            "bindingIds": [],
            "assetIds": [],
            "bindingCount": 0,
            "elementCounts": {"vertex": 0, "edge": 0, "face": 0, "total": 0},
            "deletable": True,
            "blockingReason": None,
        }
    return dict(entry)


def inspect_asset_binding_dependencies(
    model: ModelDefinition,
    asset_id: str,
) -> Dict[str, Any]:
    """Read-only deletion-guard check returning all geometry bindings referencing `asset_id`."""
    index = build_geometry_binding_dependency_index(model)
    entry = index["byAsset"].get(asset_id)
    if entry is None:
        return {
            "assetId": asset_id,
            "bindingIds": [],
            "regionIds": [],
            "bindingCount": 0,
            "elementCounts": {"vertex": 0, "edge": 0, "face": 0, "total": 0},
            "deletable": True,
            "blockingReason": None,
        }
    return dict(entry)


class GeometryBindingService:
    """Strictly read-only service exposing validated geometry bindings and dependency summaries."""

    def __init__(
        self,
        model_service: ModelService,
        *,
        draft_storage: Optional[DraftStorage] = None,
        topology_limits: Optional[MeshTopologyLimits] = None,
    ) -> None:
        self._models = model_service
        self._storage = draft_storage or model_service._loader.draft_storage
        self._limits = topology_limits or MeshTopologyLimits()

    def get_geometry_bindings(
        self,
        model_id: str,
        *,
        summary_only: bool = False,
        offset: int = 0,
        limit: int = DEFAULT_BINDING_PAGE_LIMIT,
        region_id: Optional[str] = None,
        asset_id: Optional[str] = None,
        element_kind: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Return read-only validated geometry bindings and dependency index for a model or draft.

        Strictly read-only: never creates `geometry_bindings.yaml`, never mutates
        snapshots, CURRENT pointers, revisions, or shared generation caches.
        """
        from .draft_service import InvalidDraftMetadataError

        clean_model_id = validate_safe_identifier(model_id, "model_id")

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
            or limit > MAX_BINDING_PAGE_LIMIT
        ):
            raise InvalidDraftMetadataError(
                f"'limit' must be an integer between 1 and {MAX_BINDING_PAGE_LIMIT}.",
                field_errors={"limit": f"Limit must be between 1 and {MAX_BINDING_PAGE_LIMIT}."},
                code="invalid_request",
            )
        if region_id is not None and not is_valid_region_id(region_id):
            raise InvalidDraftMetadataError(
                f"Invalid 'regionId' filter {region_id!r}.",
                field_errors={"regionId": "Invalid regionId format."},
                code="invalid_request",
            )
        if asset_id is not None and (not isinstance(asset_id, str) or not ASSET_ID_RE.match(asset_id)):
            raise InvalidDraftMetadataError(
                f"Invalid 'assetId' filter {asset_id!r}.",
                field_errors={"assetId": "Invalid assetId format."},
                code="invalid_request",
            )
        if element_kind is not None and element_kind not in VALID_BINDING_ELEMENT_KINDS:
            raise InvalidDraftMetadataError(
                f"Invalid 'elementKind' filter {element_kind!r}. Expected one of {list(VALID_BINDING_ELEMENT_KINDS)}.",
                field_errors={"elementKind": "Unsupported elementKind."},
                code="invalid_request",
            )

        model = self._models.get_model(clean_model_id)
        doc = model.geometry_bindings
        all_ordered: List[GeometryBindingRecord] = doc.ordered_bindings()

        filtered: List[GeometryBindingRecord] = []
        for rec in all_ordered:
            if region_id is not None and rec.region_id != region_id:
                continue
            if asset_id is not None and rec.asset_id != asset_id:
                continue
            if element_kind is not None and rec.element_kind != element_kind:
                continue
            filtered.append(rec)

        total_filtered = len(filtered)
        start = min(offset, total_filtered)
        end = min(start + limit, total_filtered)
        page_records = filtered[start:end]
        has_more = end < total_filtered

        dependencies = build_geometry_binding_dependency_index(model)

        payload: Dict[str, Any] = {
            "modelId": model.model_id,
            "modelVersion": model.model_version,
            "modelRevision": model.model_revision,
            "geometryConfigRevision": model.geometry_config_revision,
            "schemaVersion": doc.schema_version,
            "hasDocument": doc.has_document,
            "bindings": [r.to_json(summary_only=summary_only) for r in page_records],
            "count": len(page_records),
            "totalCount": len(all_ordered),
            "filteredCount": total_filtered,
            "pagination": {
                "offset": offset,
                "limit": limit,
                "total": total_filtered,
                "returned": len(page_records),
                "hasMore": has_more,
                "nextOffset": end if has_more else None,
            },
            "dependencies": dependencies,
            "validation": {
                "valid": True,
                "diagnostics": [],
            },
        }
        if model.draft_id is not None:
            payload["draftId"] = model.draft_id
        return payload
