"""Persistent semantic region schema and iterative hierarchy validation (ANAT-304A).

Defines the optional, model-independent `semantic_regions.yaml` document contract
(schemaVersion '1.0') representing conceptual model parts independently of mesh
assets, canonical vertex/edge/face topology IDs, and geometry bindings.

Architectural Invariants:
- Optional for all models; a missing file represents an empty region hierarchy
  without creating files on disk.
- Stable `regionId` is independent of display `name`, `parentRegionId`, and `order`.
  Never derived from `name` and never silently renamed or repaired.
- Parent links reference `regionId` (never display names).
- Strictly separates semantic regions from asset-scoped topology identities
  `(assetId, contentSha256, topologySchemaVersion, elementKind, elementId)` and
  future Phase 2.6 geometry bindings: embedded mesh/binding fields are rejected.
- Uses strictly iterative graph traversal (zero recursion) for cycle detection,
  depth validation, and deterministic tree-order traversal.
- Zero external dependencies (Python 3.10+ standard library only).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence, Tuple

from .parameter_schema import SchemaValidationError
from ..core.serialization.yaml_loader import dump_yaml

SEMANTIC_REGION_FILENAME = "semantic_regions.yaml"
SEMANTIC_REGION_SCHEMA_VERSION = "1.0"
SUPPORTED_SEMANTIC_REGION_SCHEMA_VERSIONS: Tuple[str, ...] = (
    SEMANTIC_REGION_SCHEMA_VERSION,
)

# Canonical lowercase ASCII identifier: starts with [a-z], 1..64 chars of [a-z0-9_]
REGION_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
RESERVED_REGION_IDS: frozenset[str] = frozenset(
    {
        "null",
        "none",
        "true",
        "false",
        "__proto__",
        "constructor",
        "prototype",
    }
)

MAX_REGION_ID_LENGTH = 64
MAX_REGION_NAME_LENGTH = 100
MAX_REGION_DESCRIPTION_LENGTH = 512
MAX_SEMANTIC_REGIONS = 512
MAX_SEMANTIC_REGION_DEPTH = 16  # 16 hierarchy levels: depth 0 (root) .. depth 15
MAX_SIBLING_ORDER = 1_000_000

ALLOWED_TOP_LEVEL_FIELDS: frozenset[str] = frozenset({"schemaVersion", "regions"})
ALLOWED_REGION_FIELDS: frozenset[str] = frozenset(
    {"regionId", "name", "parentRegionId", "description", "order"}
)


def _has_forbidden_control_chars(text: str, *, allow_multiline: bool = False) -> bool:
    for ch in text:
        code = ord(ch)
        if code == 0:
            return True
        if 0x202A <= code <= 0x202E or 0x2066 <= code <= 0x2069:
            return True
        if code == 0x7F:
            return True
        if code < 0x20:
            if allow_multiline and ch in ("\n", "\t"):
                continue
            return True
    return False


@dataclass(frozen=True)
class SemanticRegionDiagnostic:
    """Structured deterministic validation diagnostic for semantic region documents."""

    severity: str  # "error" | "warning" | "info"
    code: str
    path: str
    message: str

    def to_json(self) -> Dict[str, Any]:
        return {
            "severity": self.severity,
            "code": self.code,
            "path": self.path,
            "message": self.message,
        }


class SemanticRegionValidationError(SchemaValidationError):
    """Raised when `semantic_regions.yaml` fails schema or hierarchy validation."""

    def __init__(
        self,
        message: str,
        diagnostics: Sequence[SemanticRegionDiagnostic] = (),
    ) -> None:
        self.diagnostics: Tuple[SemanticRegionDiagnostic, ...] = tuple(diagnostics)
        super().__init__(message)


@dataclass(frozen=True)
class SemanticRegionRecord:
    """Immutable semantic region node independent of mesh topology or bindings."""

    region_id: str
    name: str
    parent_region_id: Optional[str] = None
    description: str = ""
    order: int = 0

    def to_json(self) -> Dict[str, Any]:
        return {
            "regionId": self.region_id,
            "name": self.name,
            "parentRegionId": self.parent_region_id,
            "description": self.description,
            "order": self.order,
        }

    def to_yaml_dict(self) -> Dict[str, Any]:
        return self.to_json()


@dataclass(frozen=True)
class SemanticRegionDocument:
    """Validated, immutable semantic region hierarchy document."""

    schema_version: str = SEMANTIC_REGION_SCHEMA_VERSION
    regions: Tuple[SemanticRegionRecord, ...] = ()
    has_document: bool = False

    def by_id(self) -> Dict[str, SemanticRegionRecord]:
        return {r.region_id: r for r in self.regions}

    def ordered_regions(self) -> List[SemanticRegionRecord]:
        """Return regions in deterministic iterative depth-first sibling order.

        Siblings under the same parent (including roots with `parentRegionId: None`)
        are ordered by `(order, regionId)`. Never mutates persisted order on disk.
        """
        if not self.regions:
            return []

        children_by_parent: Dict[Optional[str], List[SemanticRegionRecord]] = {}
        known_ids = {r.region_id for r in self.regions}
        for region in self.regions:
            parent_key = (
                region.parent_region_id
                if region.parent_region_id in known_ids
                else None
            )
            children_by_parent.setdefault(parent_key, []).append(region)

        for siblings in children_by_parent.values():
            siblings.sort(key=lambda r: (r.order, r.region_id))

        ordered: List[SemanticRegionRecord] = []
        visited: set[str] = set()
        # Explicit stack for iterative pre-order traversal (push reversed to pop in order)
        stack: List[SemanticRegionRecord] = list(
            reversed(children_by_parent.get(None, []))
        )
        while stack:
            node = stack.pop()
            if node.region_id in visited:
                continue
            visited.add(node.region_id)
            ordered.append(node)
            kids = children_by_parent.get(node.region_id)
            if kids:
                for child in reversed(kids):
                    if child.region_id not in visited:
                        stack.append(child)

        # Defensive fallback if called on an unvalidated document containing disconnected cycles
        if len(ordered) < len(self.regions):
            for region in sorted(self.regions, key=lambda r: (r.order, r.region_id)):
                if region.region_id not in visited:
                    visited.add(region.region_id)
                    ordered.append(region)

        return ordered

    def to_api_json(
        self,
        *,
        model_id: str,
        model_revision: Optional[str],
        model_version: Optional[str] = None,
    ) -> Dict[str, Any]:
        ordered = self.ordered_regions()
        payload: Dict[str, Any] = {
            "modelId": model_id,
            "modelRevision": model_revision,
            "schemaVersion": self.schema_version,
            "regions": [r.to_json() for r in ordered],
            "count": len(ordered),
        }
        if model_version is not None:
            payload["modelVersion"] = model_version
        return payload


def empty_semantic_region_document() -> SemanticRegionDocument:
    """Return canonical empty semantic region document (when optional file is absent)."""
    return SemanticRegionDocument(
        schema_version=SEMANTIC_REGION_SCHEMA_VERSION,
        regions=(),
        has_document=False,
    )


def is_valid_region_id(value: Any) -> bool:
    """Return True if value matches canonical immutable regionId syntax."""
    if not isinstance(value, str):
        return False
    if len(value) == 0 or len(value) > MAX_REGION_ID_LENGTH:
        return False
    if value in RESERVED_REGION_IDS:
        return False
    return bool(REGION_ID_RE.match(value))


def validate_semantic_region_hierarchy(
    regions: Sequence[SemanticRegionRecord],
    *,
    max_regions: int = MAX_SEMANTIC_REGIONS,
    max_depth: int = MAX_SEMANTIC_REGION_DEPTH,
) -> List[SemanticRegionDiagnostic]:
    """Validate hierarchy invariants over SemanticRegionRecords using strictly iterative traversal.

    Checks:
    - Node count budget (`<= max_regions`)
    - Duplicate `regionId`s
    - Self-parenting (`parentRegionId == regionId`)
    - Missing parent references
    - Sibling `order` collisions under the same parent (including roots)
    - Direct and transitive cycles (iterative 3-color parent-chain walk)
    - Maximum hierarchy depth (`<= max_depth` levels, root depth = 0)
    """
    diagnostics: List[SemanticRegionDiagnostic] = []

    if len(regions) > max_regions:
        diagnostics.append(
            SemanticRegionDiagnostic(
                severity="error",
                code="region_count_exceeded",
                path="regions",
                message=(
                    f"Region count ({len(regions)}) exceeds maximum allowed "
                    f"limit ({max_regions})."
                ),
            )
        )

    by_id: Dict[str, SemanticRegionRecord] = {}
    index_by_id: Dict[str, int] = {}
    for idx, region in enumerate(regions):
        rid = region.region_id
        if rid in by_id:
            diagnostics.append(
                SemanticRegionDiagnostic(
                    severity="error",
                    code="duplicate_region_id",
                    path=f"regions[{idx}].regionId",
                    message=f"Duplicate regionId '{rid}' (already declared at regions[{index_by_id[rid]}]).",
                )
            )
        else:
            by_id[rid] = region
            index_by_id[rid] = idx

    # Parent existence, self-parenting, and sibling order collision checks
    sibling_orders: Dict[Tuple[Optional[str], int], str] = {}
    for idx, region in enumerate(regions):
        rid = region.region_id
        pid = region.parent_region_id
        if pid is not None:
            if pid == rid:
                diagnostics.append(
                    SemanticRegionDiagnostic(
                        severity="error",
                        code="self_parent_region",
                        path=f"regions[{idx}].parentRegionId",
                        message=f"Region '{rid}' cannot reference itself as parentRegionId.",
                    )
                )
            elif pid not in by_id:
                diagnostics.append(
                    SemanticRegionDiagnostic(
                        severity="error",
                        code="missing_parent_region",
                        path=f"regions[{idx}].parentRegionId",
                        message=f"Region '{rid}' references unknown parentRegionId '{pid}'.",
                    )
                )

        # Sibling order uniqueness under same parent (None = root level)
        if pid is None or pid in by_id:
            order_key = (pid, region.order)
            existing_rid = sibling_orders.get(order_key)
            if existing_rid is not None and existing_rid != rid:
                scope_label = "root level" if pid is None else f"parent '{pid}'"
                diagnostics.append(
                    SemanticRegionDiagnostic(
                        severity="error",
                        code="duplicate_sibling_order",
                        path=f"regions[{idx}].order",
                        message=(
                            f"Duplicate sibling order {region.order} under {scope_label} "
                            f"(collides with region '{existing_rid}')."
                        ),
                    )
                )
            else:
                sibling_orders[order_key] = rid

    # Strictly iterative cycle detection and depth validation (zero recursion)
    # color: 0 = unvisited, 1 = visiting in current walk, 2 = resolved
    color: Dict[str, int] = {rid: 0 for rid in by_id}
    depth: Dict[str, Optional[int]] = {rid: None for rid in by_id}
    reported_cycles: set[frozenset[str]] = set()

    for start_id in by_id:
        if color[start_id] != 0:
            continue

        trail: List[str] = []
        trail_pos: Dict[str, int] = {}
        curr: Optional[str] = start_id

        while curr is not None and curr in by_id and color[curr] == 0:
            color[curr] = 1
            trail_pos[curr] = len(trail)
            trail.append(curr)
            parent = by_id[curr].parent_region_id
            if parent == curr:
                # Self-parent already reported above; stop walking this node
                curr = None
                break
            curr = parent

        if curr is not None and curr in by_id and color[curr] == 1:
            # Cycle discovered in current walk
            cycle_start = trail_pos[curr]
            cycle_nodes = trail[cycle_start:]
            cycle_key = frozenset(cycle_nodes)
            if cycle_key not in reported_cycles:
                reported_cycles.add(cycle_key)
                cycle_str = " -> ".join(cycle_nodes + [curr])
                first_idx = index_by_id.get(cycle_nodes[0], 0)
                diagnostics.append(
                    SemanticRegionDiagnostic(
                        severity="error",
                        code="region_hierarchy_cycle",
                        path=f"regions[{first_idx}].parentRegionId",
                        message=f"Circular semantic region hierarchy detected: {cycle_str}.",
                    )
                )
            for node_id in trail:
                color[node_id] = 2
                depth[node_id] = None
            continue

        # Otherwise curr is None (root), missing parent, or already resolved (color == 2)
        base_depth: Optional[int]
        if curr is None:
            base_depth = -1
        elif curr in by_id and color[curr] == 2:
            base_depth = depth[curr]
        else:
            base_depth = None

        # Unwind trail iteratively from top-most ancestor to start_id
        for node_id in reversed(trail):
            color[node_id] = 2
            if base_depth is None:
                depth[node_id] = None
            else:
                node_depth = base_depth + 1
                depth[node_id] = node_depth
                base_depth = node_depth

    # Depth budget check in deterministic declaration order
    for idx, region in enumerate(regions):
        rid = region.region_id
        if index_by_id.get(rid) != idx:
            continue
        node_depth = depth.get(rid)
        if node_depth is not None and node_depth >= max_depth:
            diagnostics.append(
                SemanticRegionDiagnostic(
                    severity="error",
                    code="region_hierarchy_depth_exceeded",
                    path=f"regions[{idx}].parentRegionId",
                    message=(
                        f"Region '{rid}' hierarchy depth ({node_depth + 1} levels) exceeds "
                        f"maximum allowed depth ({max_depth} levels)."
                    ),
                )
            )

    return diagnostics


def validate_semantic_region_document(
    raw: Any,
    source: str = SEMANTIC_REGION_FILENAME,
    *,
    max_regions: int = MAX_SEMANTIC_REGIONS,
    max_depth: int = MAX_SEMANTIC_REGION_DEPTH,
) -> Tuple[Optional[SemanticRegionDocument], List[SemanticRegionDiagnostic]]:
    """Validate a raw parsed YAML semantic region document and return structured diagnostics.

    Does not silently repair, rename, clamp, or sort invalid records.
    Returns `(SemanticRegionDocument, [])` on success, or `(None, diagnostics)` on failure.
    """
    diagnostics: List[SemanticRegionDiagnostic] = []

    if not isinstance(raw, dict):
        diagnostics.append(
            SemanticRegionDiagnostic(
                severity="error",
                code="invalid_document_type",
                path="",
                message=f"{SEMANTIC_REGION_FILENAME}: semantic region document must be a YAML mapping.",
            )
        )
        return None, diagnostics

    unknown_top = sorted(k for k in raw.keys() if k not in ALLOWED_TOP_LEVEL_FIELDS)
    for key in unknown_top:
        diagnostics.append(
            SemanticRegionDiagnostic(
                severity="error",
                code="unknown_document_field",
                path=str(key),
                message=f"Unsupported top-level field '{key}' in semantic region document.",
            )
        )

    if "schemaVersion" not in raw:
        diagnostics.append(
            SemanticRegionDiagnostic(
                severity="error",
                code="missing_schema_version",
                path="schemaVersion",
                message="Missing required field 'schemaVersion'.",
            )
        )
        schema_version = SEMANTIC_REGION_SCHEMA_VERSION
    else:
        raw_ver = raw.get("schemaVersion")
        if (
            not isinstance(raw_ver, str)
            or raw_ver not in SUPPORTED_SEMANTIC_REGION_SCHEMA_VERSIONS
        ):
            diagnostics.append(
                SemanticRegionDiagnostic(
                    severity="error",
                    code="unsupported_schema_version",
                    path="schemaVersion",
                    message=(
                        f"Unsupported semantic region schemaVersion {raw_ver!r} "
                        f"(supported: {list(SUPPORTED_SEMANTIC_REGION_SCHEMA_VERSIONS)})."
                    ),
                )
            )
            schema_version = SEMANTIC_REGION_SCHEMA_VERSION
        else:
            schema_version = raw_ver

    if "regions" not in raw:
        diagnostics.append(
            SemanticRegionDiagnostic(
                severity="error",
                code="missing_regions_field",
                path="regions",
                message="Missing required field 'regions'.",
            )
        )
        return None, diagnostics

    raw_regions = raw.get("regions")
    if not isinstance(raw_regions, list):
        diagnostics.append(
            SemanticRegionDiagnostic(
                severity="error",
                code="invalid_regions_type",
                path="regions",
                message="Field 'regions' must be a list of region mappings.",
            )
        )
        return None, diagnostics

    if len(raw_regions) > max_regions:
        diagnostics.append(
            SemanticRegionDiagnostic(
                severity="error",
                code="region_count_exceeded",
                path="regions",
                message=(
                    f"Region count ({len(raw_regions)}) exceeds maximum allowed "
                    f"limit ({max_regions})."
                ),
            )
        )
        return None, diagnostics

    parsed_records: List[SemanticRegionRecord] = []
    entry_errors = False

    for idx, entry in enumerate(raw_regions):
        entry_path = f"regions[{idx}]"
        if not isinstance(entry, dict):
            entry_errors = True
            diagnostics.append(
                SemanticRegionDiagnostic(
                    severity="error",
                    code="invalid_region_entry",
                    path=entry_path,
                    message=f"Region entry at index {idx} must be a YAML mapping.",
                )
            )
            continue

        unknown_fields = sorted(k for k in entry.keys() if k not in ALLOWED_REGION_FIELDS)
        if unknown_fields:
            entry_errors = True
            for field_name in unknown_fields:
                diagnostics.append(
                    SemanticRegionDiagnostic(
                        severity="error",
                        code="unknown_region_field",
                        path=f"{entry_path}.{field_name}",
                        message=(
                            f"Unsupported field '{field_name}' on region entry at index {idx}. "
                            f"Allowed fields: {sorted(ALLOWED_REGION_FIELDS)}."
                        ),
                    )
                )

        # regionId (required, canonical lowercase identifier, never trimmed/repaired)
        raw_rid = entry.get("regionId")
        if not is_valid_region_id(raw_rid):
            entry_errors = True
            diagnostics.append(
                SemanticRegionDiagnostic(
                    severity="error",
                    code="invalid_region_id",
                    path=f"{entry_path}.regionId",
                    message=(
                        f"Invalid regionId {raw_rid!r}: must match ^[a-z][a-z0-9_]{{0,63}}$ "
                        f"and not be a reserved identifier."
                    ),
                )
            )

        # name (required, non-empty, trimmed plain text, length-bounded)
        raw_name = entry.get("name")
        if (
            not isinstance(raw_name, str)
            or not raw_name.strip()
            or raw_name != raw_name.strip()
            or len(raw_name) > MAX_REGION_NAME_LENGTH
            or _has_forbidden_control_chars(raw_name, allow_multiline=False)
        ):
            entry_errors = True
            diagnostics.append(
                SemanticRegionDiagnostic(
                    severity="error",
                    code="invalid_region_name",
                    path=f"{entry_path}.name",
                    message=(
                        f"Invalid region name {raw_name!r}: must be a non-empty, trimmed "
                        f"plain-text string of at most {MAX_REGION_NAME_LENGTH} characters."
                    ),
                )
            )

        # description (optional, plain text, length-bounded)
        raw_desc = entry.get("description", "")
        if raw_desc is None:
            raw_desc = ""
        if (
            not isinstance(raw_desc, str)
            or len(raw_desc) > MAX_REGION_DESCRIPTION_LENGTH
            or _has_forbidden_control_chars(raw_desc, allow_multiline=True)
        ):
            entry_errors = True
            diagnostics.append(
                SemanticRegionDiagnostic(
                    severity="error",
                    code="invalid_region_description",
                    path=f"{entry_path}.description",
                    message=(
                        f"Invalid region description: must be plain text of at most "
                        f"{MAX_REGION_DESCRIPTION_LENGTH} characters without control characters."
                    ),
                )
            )

        # parentRegionId (required or optional None, must be None or valid canonical regionId)
        raw_parent = entry.get("parentRegionId", None)
        if raw_parent is not None and not is_valid_region_id(raw_parent):
            entry_errors = True
            diagnostics.append(
                SemanticRegionDiagnostic(
                    severity="error",
                    code="invalid_parent_region_id",
                    path=f"{entry_path}.parentRegionId",
                    message=(
                        f"Invalid parentRegionId {raw_parent!r}: must be null or a valid "
                        f"canonical regionId."
                    ),
                )
            )

        # order (required nonnegative integer, strictly rejecting booleans)
        if "order" not in entry:
            entry_errors = True
            diagnostics.append(
                SemanticRegionDiagnostic(
                    severity="error",
                    code="invalid_region_order",
                    path=f"{entry_path}.order",
                    message="Missing required nonnegative integer field 'order'.",
                )
            )
            raw_order = 0
        else:
            raw_order = entry.get("order")
            if (
                isinstance(raw_order, bool)
                or not isinstance(raw_order, int)
                or raw_order < 0
                or raw_order > MAX_SIBLING_ORDER
            ):
                entry_errors = True
                diagnostics.append(
                    SemanticRegionDiagnostic(
                        severity="error",
                        code="invalid_region_order",
                        path=f"{entry_path}.order",
                        message=(
                            f"Invalid region order {raw_order!r}: must be a nonnegative "
                            f"integer (0..{MAX_SIBLING_ORDER}), not a boolean."
                        ),
                    )
                )

        if not entry_errors and isinstance(raw_rid, str) and isinstance(raw_name, str) and isinstance(raw_desc, str) and isinstance(raw_order, int) and not isinstance(raw_order, bool):
            parsed_records.append(
                SemanticRegionRecord(
                    region_id=raw_rid,
                    name=raw_name,
                    parent_region_id=raw_parent,
                    description=raw_desc,
                    order=raw_order,
                )
            )

    if not entry_errors:
        hierarchy_diags = validate_semantic_region_hierarchy(
            parsed_records,
            max_regions=max_regions,
            max_depth=max_depth,
        )
        diagnostics.extend(hierarchy_diags)

    if any(d.severity == "error" for d in diagnostics):
        return None, diagnostics

    return (
        SemanticRegionDocument(
            schema_version=schema_version,
            regions=tuple(parsed_records),
            has_document=True,
        ),
        diagnostics,
    )


def parse_semantic_region_document(
    raw: Any,
    source: str = SEMANTIC_REGION_FILENAME,
    *,
    max_regions: int = MAX_SEMANTIC_REGIONS,
    max_depth: int = MAX_SEMANTIC_REGION_DEPTH,
) -> SemanticRegionDocument:
    """Strictly parse and validate a semantic region YAML document, raising on any error."""
    doc, diagnostics = validate_semantic_region_document(
        raw,
        source=source,
        max_regions=max_regions,
        max_depth=max_depth,
    )
    if doc is None:
        first_msg = diagnostics[0].message if diagnostics else "Invalid semantic region document."
        raise SemanticRegionValidationError(
            f"{SEMANTIC_REGION_FILENAME}: {first_msg}",
            diagnostics=diagnostics,
        )
    return doc


def serialize_semantic_region_document(
    doc: SemanticRegionDocument,
    *,
    max_regions: int = MAX_SEMANTIC_REGIONS,
    max_depth: int = MAX_SEMANTIC_REGION_DEPTH,
) -> Dict[str, Any]:
    """Validate and return a deterministic YAML-serializable mapping for `semantic_regions.yaml`."""
    raw_payload: Dict[str, Any] = {
        "schemaVersion": doc.schema_version,
        "regions": [r.to_yaml_dict() for r in doc.regions],
    }
    validated, diags = validate_semantic_region_document(
        raw_payload,
        source=SEMANTIC_REGION_FILENAME,
        max_regions=max_regions,
        max_depth=max_depth,
    )
    if validated is None:
        first_msg = diags[0].message if diags else "Invalid semantic region document."
        raise SemanticRegionValidationError(
            f"{SEMANTIC_REGION_FILENAME}: {first_msg}",
            diagnostics=diags,
        )

    ordered = validated.ordered_regions()
    return {
        "schemaVersion": validated.schema_version,
        "regions": [r.to_yaml_dict() for r in ordered],
    }


def dump_semantic_region_yaml(
    doc: SemanticRegionDocument,
    *,
    max_regions: int = MAX_SEMANTIC_REGIONS,
    max_depth: int = MAX_SEMANTIC_REGION_DEPTH,
) -> str:
    """Serialize a validated SemanticRegionDocument to canonical deterministic YAML text."""
    return dump_yaml(
        serialize_semantic_region_document(
            doc,
            max_regions=max_regions,
            max_depth=max_depth,
        )
    )
