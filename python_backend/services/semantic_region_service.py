"""Pure transactional semantic region mutation helpers (ANAT-304B).

Provides strictly validated, immutable hierarchy transformations over
`SemanticRegionDocument` for user-defined model drafts:
- Create region (including creating initial `semantic_regions.yaml`)
- Update region metadata (`name`, `description`; `regionId` strictly immutable)
- Reparent region (with iterative cycle & depth verification and explicit order policy)
- Reorder complete sibling group deterministically
- Delete leaf region (conservative non-cascade policy; non-leaf rejected with `409 region_has_children`)

All operations:
- Operate on copies and validate the complete resulting hierarchy via ANAT-304A
  (`validate_semantic_region_document`, `validate_semantic_region_hierarchy`,
  `dump_semantic_region_yaml`).
- Use strictly iterative graph traversals (zero recursion).
- Preserve unrelated regions, asset blobs, topology identities, parameters,
  components, and `geometryConfigRevision`.
- Strictly use Python 3.10+ standard library only.
"""

from __future__ import annotations

from http import HTTPStatus
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

from ..schemas.semantic_region_schema import (
    ALLOWED_REGION_FIELDS,
    MAX_REGION_DESCRIPTION_LENGTH,
    MAX_REGION_NAME_LENGTH,
    MAX_SEMANTIC_REGION_DEPTH,
    MAX_SEMANTIC_REGIONS,
    MAX_SIBLING_ORDER,
    SEMANTIC_REGION_FILENAME,
    SEMANTIC_REGION_SCHEMA_VERSION,
    SemanticRegionDiagnostic,
    SemanticRegionDocument,
    SemanticRegionRecord,
    _has_forbidden_control_chars,
    dump_semantic_region_yaml,
    is_valid_region_id,
    validate_semantic_region_document,
    validate_semantic_region_hierarchy,
)

_EDITABLE_METADATA_FIELDS: frozenset[str] = frozenset({"name", "description"})
_CREATE_TOP_KEYS_NESTED: frozenset[str] = frozenset({"expectedModelRevision", "region"})
_CREATE_TOP_KEYS_FLAT: frozenset[str] = frozenset({"expectedModelRevision"}) | ALLOWED_REGION_FIELDS
_UPDATE_TOP_KEYS_NESTED: frozenset[str] = frozenset({"expectedModelRevision", "changes"})
_UPDATE_TOP_KEYS_FLAT: frozenset[str] = frozenset(
    {"expectedModelRevision", "name", "description"}
)
_REPARENT_TOP_KEYS: frozenset[str] = frozenset(
    {"expectedModelRevision", "parentRegionId", "order"}
)
_REORDER_TOP_KEYS: frozenset[str] = frozenset(
    {"expectedModelRevision", "parentRegionId", "regionIds"}
)
_DELETE_TOP_KEYS: frozenset[str] = frozenset({"expectedModelRevision"})


class SemanticRegionOperationError(ValueError):
    """Structured error raised by semantic region mutation operations."""

    def __init__(
        self,
        message: str,
        *,
        code: str,
        status_code: int = int(HTTPStatus.BAD_REQUEST),
        region_id: Optional[str] = None,
        field_errors: Optional[Dict[str, str]] = None,
        diagnostics: Sequence[SemanticRegionDiagnostic] = (),
        extra: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = int(status_code)
        self.region_id = region_id
        self.field_errors: Dict[str, str] = dict(field_errors or {})
        self.diagnostics: Tuple[SemanticRegionDiagnostic, ...] = tuple(diagnostics)
        self.extra: Dict[str, Any] = dict(extra or {})


class RegionNotFoundError(SemanticRegionOperationError):
    """Raised when a target semantic region ID does not exist in the model."""

    def __init__(self, model_id: str, region_id: str) -> None:
        super().__init__(
            f"Semantic region '{region_id}' not found in model '{model_id}'.",
            code="region_not_found",
            status_code=int(HTTPStatus.NOT_FOUND),
            region_id=region_id,
        )


class RegionHasChildrenError(SemanticRegionOperationError):
    """Raised when attempting to delete a non-leaf semantic region."""

    def __init__(self, region_id: str, child_region_ids: Sequence[str]) -> None:
        kids = list(child_region_ids)
        super().__init__(
            f"Semantic region '{region_id}' cannot be deleted because it has "
            f"{len(kids)} child region(s). Remove or reparent children first.",
            code="region_has_children",
            status_code=int(HTTPStatus.CONFLICT),
            region_id=region_id,
            extra={"childRegionIds": kids},
        )
        self.child_region_ids: Tuple[str, ...] = tuple(kids)


def extract_expected_model_revision(payload: Any) -> Any:
    """Validate payload is a mapping and extract required `expectedModelRevision`."""
    if not isinstance(payload, Mapping):
        raise SemanticRegionOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
        )
    if "expectedModelRevision" not in payload:
        raise SemanticRegionOperationError(
            "Missing required 'expectedModelRevision' token. Reload the draft before saving.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            field_errors={"expectedModelRevision": "Required revision token is missing."},
        )
    return payload.get("expectedModelRevision")


def _validate_name(raw_name: Any) -> str:
    if (
        not isinstance(raw_name, str)
        or not raw_name.strip()
        or raw_name != raw_name.strip()
        or len(raw_name) > MAX_REGION_NAME_LENGTH
        or _has_forbidden_control_chars(raw_name, allow_multiline=False)
    ):
        raise SemanticRegionOperationError(
            f"Invalid region name {raw_name!r}: must be a non-empty, trimmed "
            f"plain-text string of at most {MAX_REGION_NAME_LENGTH} characters.",
            code="invalid_region_name",
            status_code=int(HTTPStatus.BAD_REQUEST),
            field_errors={
                "name": (
                    f"Must be a non-empty, trimmed plain-text string "
                    f"(max {MAX_REGION_NAME_LENGTH} chars)."
                )
            },
        )
    return raw_name


def _validate_description(raw_desc: Any) -> str:
    if raw_desc is None:
        return ""
    if (
        not isinstance(raw_desc, str)
        or len(raw_desc) > MAX_REGION_DESCRIPTION_LENGTH
        or _has_forbidden_control_chars(raw_desc, allow_multiline=True)
    ):
        raise SemanticRegionOperationError(
            f"Invalid region description: must be plain text of at most "
            f"{MAX_REGION_DESCRIPTION_LENGTH} characters without control characters.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            field_errors={
                "description": (
                    f"Must be plain text of at most {MAX_REGION_DESCRIPTION_LENGTH} characters."
                )
            },
        )
    return raw_desc


def _validate_order(raw_order: Any) -> int:
    if (
        isinstance(raw_order, bool)
        or not isinstance(raw_order, int)
        or raw_order < 0
        or raw_order > MAX_SIBLING_ORDER
    ):
        raise SemanticRegionOperationError(
            f"Invalid region order {raw_order!r}: must be a nonnegative integer "
            f"(0..{MAX_SIBLING_ORDER}), not a boolean.",
            code="invalid_request",
            status_code=int(HTTPStatus.BAD_REQUEST),
            field_errors={
                "order": f"Must be a nonnegative integer between 0 and {MAX_SIBLING_ORDER}."
            },
        )
    return raw_order


def _validate_full_document_or_raise(
    regions: Sequence[SemanticRegionRecord],
    *,
    schema_version: str = SEMANTIC_REGION_SCHEMA_VERSION,
) -> SemanticRegionDocument:
    """Validate the complete candidate document with ANAT-304A rules and map errors accurately."""
    raw_doc = {
        "schemaVersion": schema_version,
        "regions": [r.to_yaml_dict() for r in regions],
    }
    validated, diags = validate_semantic_region_document(
        raw_doc,
        source=SEMANTIC_REGION_FILENAME,
        max_regions=MAX_SEMANTIC_REGIONS,
        max_depth=MAX_SEMANTIC_REGION_DEPTH,
    )
    if validated is not None:
        return validated

    codes = [d.code for d in diags]
    first = diags[0] if diags else SemanticRegionDiagnostic(
        "error", "invalid_semantic_regions", "", "Invalid semantic region hierarchy."
    )

    if "region_hierarchy_cycle" in codes or "self_parent_region" in codes:
        raise SemanticRegionOperationError(
            first.message,
            code="hierarchy_cycle",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            diagnostics=diags,
        )
    if "region_hierarchy_depth_exceeded" in codes:
        raise SemanticRegionOperationError(
            first.message,
            code="hierarchy_depth_exceeded",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            diagnostics=diags,
        )
    if "region_count_exceeded" in codes:
        raise SemanticRegionOperationError(
            first.message,
            code="invalid_semantic_regions",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            diagnostics=diags,
        )
    if "duplicate_region_id" in codes:
        raise SemanticRegionOperationError(
            first.message,
            code="duplicate_region_id",
            status_code=int(HTTPStatus.BAD_REQUEST),
            diagnostics=diags,
        )
    if "duplicate_sibling_order" in codes:
        raise SemanticRegionOperationError(
            first.message,
            code="duplicate_sibling_order",
            status_code=int(HTTPStatus.BAD_REQUEST),
            diagnostics=diags,
        )
    if "invalid_region_id" in codes:
        raise SemanticRegionOperationError(
            first.message,
            code="invalid_region_id",
            status_code=int(HTTPStatus.BAD_REQUEST),
            diagnostics=diags,
        )
    if "invalid_region_name" in codes:
        raise SemanticRegionOperationError(
            first.message,
            code="invalid_region_name",
            status_code=int(HTTPStatus.BAD_REQUEST),
            diagnostics=diags,
        )
    raise SemanticRegionOperationError(
        first.message,
        code="invalid_semantic_regions",
        status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
        diagnostics=diags,
    )


def _node_depth_iterative(
    by_id: Mapping[str, SemanticRegionRecord],
    region_id: str,
) -> int:
    """Compute 0-based depth of `region_id` iteratively (root = 0)."""
    depth = 0
    visited: set[str] = set()
    curr: Optional[str] = region_id
    while curr is not None:
        if curr in visited:
            raise SemanticRegionOperationError(
                f"Circular semantic region hierarchy detected at '{curr}'.",
                code="hierarchy_cycle",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            )
        visited.add(curr)
        rec = by_id.get(curr)
        if rec is None or rec.parent_region_id is None:
            break
        curr = rec.parent_region_id
        depth += 1
    return depth


def _subtree_max_height_iterative(
    regions: Sequence[SemanticRegionRecord],
    root_region_id: str,
) -> int:
    """Compute maximum downward edge height of subtree rooted at `root_region_id` (leaf = 0)."""
    children: Dict[str, List[str]] = {}
    for rec in regions:
        if rec.parent_region_id is not None:
            children.setdefault(rec.parent_region_id, []).append(rec.region_id)

    max_height = 0
    visited: set[str] = set()
    stack: List[Tuple[str, int]] = [(root_region_id, 0)]
    while stack:
        nid, h = stack.pop()
        if nid in visited:
            continue
        visited.add(nid)
        if h > max_height:
            max_height = h
        for child_id in children.get(nid, ()):
            if child_id not in visited:
                stack.append((child_id, h + 1))
    return max_height


def _is_descendant_iterative(
    by_id: Mapping[str, SemanticRegionRecord],
    candidate_descendant_id: str,
    ancestor_id: str,
) -> bool:
    """Return True if `candidate_descendant_id` is inside `ancestor_id`'s subtree."""
    visited: set[str] = set()
    curr: Optional[str] = candidate_descendant_id
    while curr is not None:
        if curr == ancestor_id:
            return True
        if curr in visited:
            return False
        visited.add(curr)
        rec = by_id.get(curr)
        if rec is None:
            return False
        curr = rec.parent_region_id
    return False


def apply_create_region(
    doc: SemanticRegionDocument,
    payload: Mapping[str, Any],
) -> Tuple[SemanticRegionDocument, SemanticRegionRecord]:
    """Validate and apply creation of a single semantic region on a copied document."""
    if not isinstance(payload, Mapping):
        raise SemanticRegionOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
        )

    if "region" in payload:
        unknown_top = sorted(k for k in payload.keys() if k not in _CREATE_TOP_KEYS_NESTED)
        if unknown_top:
            raise SemanticRegionOperationError(
                f"Unsupported top-level field(s): {', '.join(unknown_top)}.",
                code="invalid_request",
            )
        raw_region = payload.get("region")
        if not isinstance(raw_region, Mapping):
            raise SemanticRegionOperationError(
                "Field 'region' must be a JSON object.",
                code="invalid_request",
                field_errors={"region": "Expected a region object."},
            )
    else:
        unknown_top = sorted(k for k in payload.keys() if k not in _CREATE_TOP_KEYS_FLAT)
        if unknown_top:
            raise SemanticRegionOperationError(
                f"Unsupported field(s) in region creation request: {', '.join(unknown_top)}.",
                code="invalid_request",
            )
        raw_region = {k: v for k, v in payload.items() if k != "expectedModelRevision"}

    unknown_fields = sorted(k for k in raw_region.keys() if k not in ALLOWED_REGION_FIELDS)
    if unknown_fields:
        raise SemanticRegionOperationError(
            f"Unsupported region field(s): {', '.join(unknown_fields)}. "
            f"Allowed fields: {sorted(ALLOWED_REGION_FIELDS)}.",
            code="invalid_request",
        )

    if len(doc.regions) >= MAX_SEMANTIC_REGIONS:
        raise SemanticRegionOperationError(
            f"Cannot create region: maximum limit ({MAX_SEMANTIC_REGIONS}) reached.",
            code="invalid_semantic_regions",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            diagnostics=[
                SemanticRegionDiagnostic(
                    "error",
                    "region_count_exceeded",
                    "regions",
                    f"Region count ({len(doc.regions) + 1}) exceeds maximum allowed limit ({MAX_SEMANTIC_REGIONS}).",
                )
            ],
        )

    raw_rid = raw_region.get("regionId")
    if not is_valid_region_id(raw_rid):
        raise SemanticRegionOperationError(
            f"Invalid regionId {raw_rid!r}: must match ^[a-z][a-z0-9_]{{0,63}}$ "
            "and not be a reserved identifier.",
            code="invalid_region_id",
            field_errors={
                "regionId": "Must match ^[a-z][a-z0-9_]{0,63}$ and not be reserved."
            },
        )
    assert isinstance(raw_rid, str)

    by_id = doc.by_id()
    if raw_rid in by_id:
        raise SemanticRegionOperationError(
            f"Semantic region '{raw_rid}' already exists.",
            code="duplicate_region_id",
            region_id=raw_rid,
            field_errors={"regionId": f"Region '{raw_rid}' already exists."},
        )

    name = _validate_name(raw_region.get("name"))
    description = _validate_description(raw_region.get("description", ""))

    raw_parent = raw_region.get("parentRegionId", None)
    if raw_parent is not None:
        if not is_valid_region_id(raw_parent):
            raise SemanticRegionOperationError(
                f"Invalid parentRegionId {raw_parent!r}: must be null or a valid canonical regionId.",
                code="invalid_region_id",
                field_errors={"parentRegionId": "Must be null or a valid canonical regionId."},
            )
        if raw_parent == raw_rid:
            raise SemanticRegionOperationError(
                f"Region '{raw_rid}' cannot reference itself as parentRegionId.",
                code="hierarchy_cycle",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                region_id=raw_rid,
            )
        if raw_parent not in by_id:
            raise SemanticRegionOperationError(
                f"Unknown parentRegionId '{raw_parent}'.",
                code="invalid_request",
                field_errors={"parentRegionId": f"Parent region '{raw_parent}' does not exist."},
            )
        parent_depth = _node_depth_iterative(by_id, raw_parent)
        if parent_depth + 1 >= MAX_SEMANTIC_REGION_DEPTH:
            raise SemanticRegionOperationError(
                f"Cannot create region under '{raw_parent}': depth ({parent_depth + 2} levels) "
                f"exceeds maximum allowed depth ({MAX_SEMANTIC_REGION_DEPTH} levels).",
                code="hierarchy_depth_exceeded",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                region_id=raw_rid,
            )

    if "order" not in raw_region:
        raise SemanticRegionOperationError(
            "Missing required nonnegative integer field 'order'.",
            code="invalid_request",
            field_errors={"order": "Required nonnegative integer."},
        )
    order = _validate_order(raw_region.get("order"))

    # Sibling order collision check under same parent
    for existing in doc.regions:
        if existing.parent_region_id == raw_parent and existing.order == order:
            scope = "root level" if raw_parent is None else f"parent '{raw_parent}'"
            raise SemanticRegionOperationError(
                f"Duplicate sibling order {order} under {scope} "
                f"(collides with region '{existing.region_id}').",
                code="duplicate_sibling_order",
                region_id=raw_rid,
                field_errors={"order": f"Order {order} is already used under {scope}."},
            )

    new_record = SemanticRegionRecord(
        region_id=raw_rid,
        name=name,
        parent_region_id=raw_parent,
        description=description,
        order=order,
    )
    next_doc = _validate_full_document_or_raise(
        [*doc.regions, new_record],
        schema_version=doc.schema_version,
    )
    return next_doc, new_record


def apply_update_region_metadata(
    doc: SemanticRegionDocument,
    model_id: str,
    region_id: str,
    payload: Mapping[str, Any],
) -> Tuple[SemanticRegionDocument, SemanticRegionRecord, bool]:
    """Update editable metadata (`name`, `description`) on an existing region.

    `regionId`, `parentRegionId`, and `order` are strictly rejected here.
    Returns `(next_doc, updated_record, changed)`.
    """
    if not is_valid_region_id(region_id):
        raise SemanticRegionOperationError(
            f"Invalid regionId {region_id!r}.",
            code="invalid_region_id",
        )
    if not isinstance(payload, Mapping):
        raise SemanticRegionOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
        )

    if "changes" in payload:
        unknown_top = sorted(k for k in payload.keys() if k not in _UPDATE_TOP_KEYS_NESTED)
        if unknown_top:
            raise SemanticRegionOperationError(
                f"Unsupported top-level field(s): {', '.join(unknown_top)}.",
                code="invalid_request",
            )
        raw_changes = payload.get("changes")
        if not isinstance(raw_changes, Mapping) or not raw_changes:
            raise SemanticRegionOperationError(
                "Field 'changes' must be a non-empty JSON object containing 'name' and/or 'description'.",
                code="invalid_request",
            )
    else:
        raw_changes = {k: v for k, v in payload.items() if k != "expectedModelRevision"}
        if not raw_changes:
            raise SemanticRegionOperationError(
                "Update requires at least one editable field ('name' or 'description').",
                code="invalid_request",
            )

    if "regionId" in raw_changes:
        raise SemanticRegionOperationError(
            "Field 'regionId' is immutable after creation and cannot be modified.",
            code="invalid_request",
            region_id=region_id,
            field_errors={"regionId": "regionId is immutable after creation."},
        )

    unknown_fields = sorted(k for k in raw_changes.keys() if k not in _EDITABLE_METADATA_FIELDS)
    if unknown_fields:
        raise SemanticRegionOperationError(
            f"Unsupported field(s) for region metadata update: {', '.join(unknown_fields)}. "
            "Only 'name' and 'description' may be updated here.",
            code="invalid_request",
            region_id=region_id,
        )

    by_id = doc.by_id()
    current = by_id.get(region_id)
    if current is None:
        raise RegionNotFoundError(model_id, region_id)

    next_name = _validate_name(raw_changes["name"]) if "name" in raw_changes else current.name
    next_desc = (
        _validate_description(raw_changes["description"])
        if "description" in raw_changes
        else current.description
    )

    if next_name == current.name and next_desc == current.description:
        return doc, current, False

    updated = SemanticRegionRecord(
        region_id=current.region_id,
        name=next_name,
        parent_region_id=current.parent_region_id,
        description=next_desc,
        order=current.order,
    )
    next_regions = [updated if r.region_id == region_id else r for r in doc.regions]
    next_doc = _validate_full_document_or_raise(
        next_regions,
        schema_version=doc.schema_version,
    )
    return next_doc, updated, True


def apply_reparent_region(
    doc: SemanticRegionDocument,
    model_id: str,
    region_id: str,
    payload: Mapping[str, Any],
) -> Tuple[SemanticRegionDocument, SemanticRegionRecord, bool]:
    """Move a region (preserving its subtree and `regionId`) to a new parent or root.

    Explicit destination sibling order policy:
    - If `order` is provided: validates nonnegative integer and requires no sibling
      collision under the destination parent (unrelated siblings are never shifted).
    - If `order` is omitted and destination parent equals current parent: no-op
      (preserves existing `order`).
    - If `order` is omitted and destination parent differs: appends deterministically
      at `(max(dest_sibling.order) + 1)` if destination siblings exist, else `0`,
      preserving all existing sibling orders in both source and destination groups.
    """
    if not is_valid_region_id(region_id):
        raise SemanticRegionOperationError(
            f"Invalid regionId {region_id!r}.",
            code="invalid_region_id",
        )
    if not isinstance(payload, Mapping):
        raise SemanticRegionOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
        )

    unknown_top = sorted(k for k in payload.keys() if k not in _REPARENT_TOP_KEYS)
    if unknown_top:
        raise SemanticRegionOperationError(
            f"Unsupported field(s) in reparent request: {', '.join(unknown_top)}.",
            code="invalid_request",
            region_id=region_id,
        )

    if "parentRegionId" not in payload:
        raise SemanticRegionOperationError(
            "Missing required field 'parentRegionId' (use null to move to root).",
            code="invalid_request",
            region_id=region_id,
            field_errors={"parentRegionId": "Required field (string regionId or null)."},
        )

    by_id = doc.by_id()
    current = by_id.get(region_id)
    if current is None:
        raise RegionNotFoundError(model_id, region_id)

    target_parent = payload.get("parentRegionId")
    if target_parent is not None:
        if not is_valid_region_id(target_parent):
            raise SemanticRegionOperationError(
                f"Invalid parentRegionId {target_parent!r}: must be null or a valid canonical regionId.",
                code="invalid_region_id",
                region_id=region_id,
                field_errors={"parentRegionId": "Must be null or a valid canonical regionId."},
            )
        if target_parent == region_id:
            raise SemanticRegionOperationError(
                f"Region '{region_id}' cannot be reparented to itself.",
                code="hierarchy_cycle",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                region_id=region_id,
            )
        if target_parent not in by_id:
            raise SemanticRegionOperationError(
                f"Unknown destination parentRegionId '{target_parent}'.",
                code="invalid_request",
                region_id=region_id,
                field_errors={"parentRegionId": f"Parent region '{target_parent}' does not exist."},
            )
        if _is_descendant_iterative(by_id, target_parent, region_id):
            raise SemanticRegionOperationError(
                f"Cannot reparent region '{region_id}' under its own descendant '{target_parent}'.",
                code="hierarchy_cycle",
                status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
                region_id=region_id,
            )

    # Check resulting subtree depth iteratively before committing
    subtree_height = _subtree_max_height_iterative(doc.regions, region_id)
    new_root_depth = (
        0 if target_parent is None else _node_depth_iterative(by_id, target_parent) + 1
    )
    if new_root_depth + subtree_height >= MAX_SEMANTIC_REGION_DEPTH:
        raise SemanticRegionOperationError(
            f"Reparenting '{region_id}' would exceed maximum hierarchy depth "
            f"({new_root_depth + subtree_height + 1} levels > {MAX_SEMANTIC_REGION_DEPTH}).",
            code="hierarchy_depth_exceeded",
            status_code=int(HTTPStatus.UNPROCESSABLE_ENTITY),
            region_id=region_id,
        )

    dest_siblings = [
        r for r in doc.regions if r.parent_region_id == target_parent and r.region_id != region_id
    ]

    if "order" in payload and payload.get("order") is not None:
        next_order = _validate_order(payload.get("order"))
        for sib in dest_siblings:
            if sib.order == next_order:
                scope = "root level" if target_parent is None else f"parent '{target_parent}'"
                raise SemanticRegionOperationError(
                    f"Duplicate sibling order {next_order} under {scope} "
                    f"(collides with region '{sib.region_id}').",
                    code="duplicate_sibling_order",
                    region_id=region_id,
                    field_errors={"order": f"Order {next_order} is already used under {scope}."},
                )
    elif "order" in payload and payload.get("order") is None:
        raise SemanticRegionOperationError(
            "Field 'order' cannot be null; omit 'order' to append deterministically.",
            code="invalid_request",
            region_id=region_id,
            field_errors={"order": "Must be a nonnegative integer or omitted."},
        )
    else:
        if target_parent == current.parent_region_id:
            return doc, current, False
        next_order = max((s.order for s in dest_siblings), default=-1) + 1
        if next_order > MAX_SIBLING_ORDER:
            raise SemanticRegionOperationError(
                f"Cannot append sibling under destination parent: order exceeds {MAX_SIBLING_ORDER}.",
                code="invalid_request",
                region_id=region_id,
            )

    if target_parent == current.parent_region_id and next_order == current.order:
        return doc, current, False

    updated = SemanticRegionRecord(
        region_id=current.region_id,
        name=current.name,
        parent_region_id=target_parent,
        description=current.description,
        order=next_order,
    )
    next_regions = [updated if r.region_id == region_id else r for r in doc.regions]
    next_doc = _validate_full_document_or_raise(
        next_regions,
        schema_version=doc.schema_version,
    )
    return next_doc, updated, True


def apply_reorder_siblings(
    doc: SemanticRegionDocument,
    payload: Mapping[str, Any],
) -> Tuple[SemanticRegionDocument, Optional[str], bool]:
    """Deterministically reorder one complete sibling group (`0..n-1`).

    Requires:
    - `parentRegionId`: `null` (root group) or an existing `regionId`.
    - `regionIds`: complete, duplicate-free ordered list matching every sibling
      currently under `parentRegionId` (rejects partial lists, duplicates, or
      foreign IDs).
    - Preserves all other sibling groups verbatim.
    """
    if not isinstance(payload, Mapping):
        raise SemanticRegionOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
        )

    unknown_top = sorted(k for k in payload.keys() if k not in _REORDER_TOP_KEYS)
    if unknown_top:
        raise SemanticRegionOperationError(
            f"Unsupported field(s) in reorder request: {', '.join(unknown_top)}.",
            code="invalid_reorder_payload",
        )

    if "parentRegionId" not in payload:
        raise SemanticRegionOperationError(
            "Missing required field 'parentRegionId' (use null for root siblings).",
            code="invalid_reorder_payload",
            field_errors={"parentRegionId": "Required field (string regionId or null)."},
        )
    if "regionIds" not in payload:
        raise SemanticRegionOperationError(
            "Missing required field 'regionIds'.",
            code="invalid_reorder_payload",
            field_errors={"regionIds": "Required ordered list of sibling regionIds."},
        )

    by_id = doc.by_id()
    parent_id = payload.get("parentRegionId")
    if parent_id is not None:
        if not is_valid_region_id(parent_id):
            raise SemanticRegionOperationError(
                f"Invalid parentRegionId {parent_id!r}.",
                code="invalid_region_id",
                field_errors={"parentRegionId": "Must be null or a valid canonical regionId."},
            )
        if parent_id not in by_id:
            raise SemanticRegionOperationError(
                f"Unknown parentRegionId '{parent_id}'.",
                code="invalid_reorder_payload",
                field_errors={"parentRegionId": f"Parent region '{parent_id}' does not exist."},
            )

    raw_ids = payload.get("regionIds")
    if not isinstance(raw_ids, list):
        raise SemanticRegionOperationError(
            "Field 'regionIds' must be a list of canonical regionIds.",
            code="invalid_reorder_payload",
            field_errors={"regionIds": "Must be an array of regionId strings."},
        )

    seen: set[str] = set()
    ordered_ids: List[str] = []
    for idx, item in enumerate(raw_ids):
        if not is_valid_region_id(item):
            raise SemanticRegionOperationError(
                f"Invalid regionId {item!r} at regionIds[{idx}].",
                code="invalid_region_id",
                field_errors={"regionIds": f"Invalid regionId at index {idx}."},
            )
        assert isinstance(item, str)
        if item in seen:
            raise SemanticRegionOperationError(
                f"Duplicate regionId '{item}' in reorder payload.",
                code="invalid_reorder_payload",
                field_errors={"regionIds": f"Duplicate regionId '{item}'."},
            )
        seen.add(item)
        ordered_ids.append(item)

    expected_siblings = [r for r in doc.regions if r.parent_region_id == parent_id]
    expected_ids = {r.region_id for r in expected_siblings}

    foreign = [rid for rid in ordered_ids if rid not in expected_ids]
    if foreign:
        scope = "root level" if parent_id is None else f"parent '{parent_id}'"
        raise SemanticRegionOperationError(
            f"Reorder payload contains region(s) not belonging to {scope}: {', '.join(foreign)}.",
            code="invalid_reorder_payload",
            field_errors={"regionIds": f"Region(s) do not belong to {scope}: {', '.join(foreign)}."},
        )

    missing = sorted(expected_ids - seen)
    if missing:
        scope = "root level" if parent_id is None else f"parent '{parent_id}'"
        raise SemanticRegionOperationError(
            f"Reorder payload must include all siblings under {scope}; missing: {', '.join(missing)}.",
            code="invalid_reorder_payload",
            field_errors={"regionIds": f"Missing sibling region(s): {', '.join(missing)}."},
        )

    new_order_by_id = {rid: idx for idx, rid in enumerate(ordered_ids)}
    changed = any(r.order != new_order_by_id[r.region_id] for r in expected_siblings)
    if not changed:
        return doc, parent_id, False

    next_regions: List[SemanticRegionRecord] = []
    for rec in doc.regions:
        if rec.region_id in new_order_by_id:
            next_regions.append(
                SemanticRegionRecord(
                    region_id=rec.region_id,
                    name=rec.name,
                    parent_region_id=rec.parent_region_id,
                    description=rec.description,
                    order=new_order_by_id[rec.region_id],
                )
            )
        else:
            next_regions.append(rec)

    next_doc = _validate_full_document_or_raise(
        next_regions,
        schema_version=doc.schema_version,
    )
    return next_doc, parent_id, True


def apply_delete_region(
    doc: SemanticRegionDocument,
    model_id: str,
    region_id: str,
    payload: Mapping[str, Any],
) -> Tuple[SemanticRegionDocument, SemanticRegionRecord]:
    """Delete a leaf semantic region conservatively (no implicit cascade deletion).

    Rejects non-leaf regions with `RegionHasChildrenError` (`409 region_has_children`).
    Preserves all unrelated regions and their existing sibling `order` values.
    """
    if not is_valid_region_id(region_id):
        raise SemanticRegionOperationError(
            f"Invalid regionId {region_id!r}.",
            code="invalid_region_id",
        )
    if not isinstance(payload, Mapping):
        raise SemanticRegionOperationError(
            "Request body must be a JSON object.",
            code="invalid_request",
        )
    unknown_top = sorted(k for k in payload.keys() if k not in _DELETE_TOP_KEYS)
    if unknown_top:
        raise SemanticRegionOperationError(
            f"Unsupported field(s) in delete request: {', '.join(unknown_top)}.",
            code="invalid_request",
            region_id=region_id,
        )

    by_id = doc.by_id()
    target = by_id.get(region_id)
    if target is None:
        raise RegionNotFoundError(model_id, region_id)

    children = [r.region_id for r in doc.ordered_regions() if r.parent_region_id == region_id]
    if children:
        raise RegionHasChildrenError(region_id, children)

    next_regions = [r for r in doc.regions if r.region_id != region_id]
    next_doc = _validate_full_document_or_raise(
        next_regions,
        schema_version=doc.schema_version,
    )
    return next_doc, target


def serialize_semantic_region_file(doc: SemanticRegionDocument) -> str:
    """Validate and serialize a SemanticRegionDocument into canonical `semantic_regions.yaml` text."""
    return dump_semantic_region_yaml(doc)
