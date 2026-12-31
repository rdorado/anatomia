"""Persistent geometry binding schema and strict validation (ANAT-305A).

Defines the optional, model-independent `geometry_bindings.yaml` document contract
(schemaVersion '1.0') connecting persistent semantic region identities:

    (modelId, regionId)

to immutable source mesh topology identities:

    (assetId, contentSha256, topologySchemaVersion, elementKind, elementId)

without embedding mesh element IDs inside `semantic_regions.yaml`.

Architectural Invariants:
- Optional for all models; a missing file represents an empty binding set without
  creating files on disk or altering historical `modelRevision` hashes.
- Stable `bindingId` is immutable after creation and independent of region display
  names, parent paths, or sibling order.
- Each binding targets exactly one `regionId`, one immutable `assetId` (+ matching
  `contentSha256`), one `topologySchemaVersion` ('1.0'), one `elementKind`
  ('vertex' | 'edge' | 'face'), and a non-empty list of unique canonical source
  element IDs (`v:<idx>`, `e:<idx>`, `f:<idx>`).
- Overlapping `elementIds` across different semantic regions are permitted because
  anatomical/conceptual regions may overlap.
- Exact duplicate binding records targeting the same `(regionId, assetId,
  contentSha256, topologySchemaVersion, elementKind, canonical elementIds)` are
  rejected (never silently merged).
- Strictly forbids raw vertex coordinates, derived triangle indices, GPU buffer
  indices, deformation operators, expressions, formulas, and external file paths.
- Iterative processing only (zero recursion); zero external dependencies (Python
  3.10+ standard library only).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence, Tuple

from ..core.serialization.yaml_loader import dump_yaml
from .asset_schema import ASSET_ID_RE, SHA256_HEX_RE, derive_asset_id
from .parameter_schema import SchemaValidationError
from .semantic_region_schema import is_valid_region_id

GEOMETRY_BINDING_FILENAME = "geometry_bindings.yaml"
GEOMETRY_BINDING_SCHEMA_VERSION = "1.0"
SUPPORTED_GEOMETRY_BINDING_SCHEMA_VERSIONS: Tuple[str, ...] = (
    GEOMETRY_BINDING_SCHEMA_VERSION,
)
SUPPORTED_BINDING_TOPOLOGY_SCHEMA_VERSIONS: Tuple[str, ...] = ("1.0",)
VALID_BINDING_ELEMENT_KINDS: Tuple[str, ...] = ("vertex", "edge", "face")
ELEMENT_KIND_PREFIX: Dict[str, str] = {
    "vertex": "v",
    "edge": "e",
    "face": "f",
}

# Canonical lowercase ASCII identifier: starts with [a-z], 1..64 chars of [a-z0-9_]
BINDING_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
RESERVED_BINDING_IDS: frozenset[str] = frozenset(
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

# Canonical zero-based non-negative integer without leading zeros (rejects -1, 01, 00, etc.)
_CANONICAL_NONNEG_INT_RE = re.compile(r"^(?:0|[1-9][0-9]*)$")

# Conservative resource & complexity bounds (enforced iteratively)
MAX_BINDING_ID_LENGTH = 64
MAX_GEOMETRY_BINDINGS = 512
MAX_ELEMENT_IDS_PER_BINDING = 10_000
MAX_TOTAL_ELEMENT_REFERENCES = 100_000
MAX_GEOMETRY_BINDINGS_FILE_BYTES = 2 * 1024 * 1024  # 2 MiB serialized YAML limit
MAX_VALIDATED_ASSETS_PER_MODEL = 32
DEFAULT_BINDING_PAGE_LIMIT = 100
MAX_BINDING_PAGE_LIMIT = 512

ALLOWED_TOP_LEVEL_FIELDS: frozenset[str] = frozenset({"schemaVersion", "bindings"})
ALLOWED_BINDING_FIELDS: frozenset[str] = frozenset(
    {
        "bindingId",
        "regionId",
        "assetId",
        "contentSha256",
        "topologySchemaVersion",
        "elementKind",
        "elementIds",
    }
)


@dataclass(frozen=True)
class GeometryBindingDiagnostic:
    """Structured deterministic validation diagnostic for geometry binding documents."""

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


class GeometryBindingValidationError(SchemaValidationError):
    """Raised when `geometry_bindings.yaml` fails schema, reference, or topology validation."""

    def __init__(
        self,
        message: str,
        diagnostics: Sequence[GeometryBindingDiagnostic] = (),
    ) -> None:
        self.diagnostics: Tuple[GeometryBindingDiagnostic, ...] = tuple(diagnostics)
        super().__init__(message)


def is_valid_binding_id(value: Any) -> bool:
    """Return True if `value` matches canonical immutable bindingId syntax."""
    if not isinstance(value, str):
        return False
    if len(value) == 0 or len(value) > MAX_BINDING_ID_LENGTH:
        return False
    if value in RESERVED_BINDING_IDS:
        return False
    return bool(BINDING_ID_RE.match(value))


def parse_canonical_element_id(value: Any, expected_kind: str) -> Optional[int]:
    """Parse a strict canonical source topology element ID for `expected_kind`.

    Accepts strictly:
    - `vertex`: `v:<0|[1-9][0-9]*>`
    - `edge`:   `e:<0|[1-9][0-9]*>`
    - `face`:   `f:<0|[1-9][0-9]*>`

    Rejects negatives, leading zeros (`v:01`, `v:00`), whitespace, wrong kind
    prefixes, derived triangle IDs (`t:0`), GPU buffer indices (`gpu:0`, bare
    integers), and non-strings.
    """
    prefix = ELEMENT_KIND_PREFIX.get(expected_kind)
    if prefix is None or not isinstance(value, str):
        return None
    if len(value) < 3 or len(value) > 24:
        return None
    if value[0] != prefix or value[1] != ":":
        return None
    index_str = value[2:]
    if not _CANONICAL_NONNEG_INT_RE.match(index_str):
        return None
    return int(index_str)


def format_canonical_element_id(element_kind: str, index: int) -> str:
    """Format a canonical zero-based element identifier (`v:<idx>`, `e:<idx>`, `f:<idx>`)."""
    prefix = ELEMENT_KIND_PREFIX.get(element_kind)
    if prefix is None:
        raise ValueError(f"Unsupported elementKind {element_kind!r}.")
    if isinstance(index, bool) or not isinstance(index, int) or index < 0:
        raise ValueError("Element index must be a non-negative integer.")
    return f"{prefix}:{index}"


@dataclass(frozen=True)
class GeometryBindingRecord:
    """Immutable geometry binding linking one semantic region to canonical source topology elements."""

    binding_id: str
    region_id: str
    asset_id: str
    content_sha256: str
    topology_schema_version: str
    element_kind: str
    element_ids: Tuple[str, ...]  # stored in canonical ascending numeric index order

    def parsed_indices(self) -> Tuple[int, ...]:
        """Return canonical sorted integer source indices for this binding."""
        out: List[int] = []
        for eid in self.element_ids:
            idx = parse_canonical_element_id(eid, self.element_kind)
            if idx is not None:
                out.append(idx)
        return tuple(out)

    def content_signature(self) -> Tuple[str, str, str, str, str, Tuple[str, ...]]:
        """Deterministic tuple identifying exact duplicate binding payloads."""
        return (
            self.region_id,
            self.asset_id,
            self.content_sha256,
            self.topology_schema_version,
            self.element_kind,
            self.element_ids,
        )

    def to_json(self, *, summary_only: bool = False) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "bindingId": self.binding_id,
            "regionId": self.region_id,
            "assetId": self.asset_id,
            "contentSha256": self.content_sha256,
            "topologySchemaVersion": self.topology_schema_version,
            "elementKind": self.element_kind,
            "elementCount": len(self.element_ids),
        }
        if not summary_only:
            payload["elementIds"] = list(self.element_ids)
        return payload

    def to_yaml_dict(self) -> Dict[str, Any]:
        return {
            "bindingId": self.binding_id,
            "regionId": self.region_id,
            "assetId": self.asset_id,
            "contentSha256": self.content_sha256,
            "topologySchemaVersion": self.topology_schema_version,
            "elementKind": self.element_kind,
            "elementIds": list(self.element_ids),
        }


@dataclass(frozen=True)
class GeometryBindingDocument:
    """Validated, immutable geometry binding document."""

    schema_version: str = GEOMETRY_BINDING_SCHEMA_VERSION
    bindings: Tuple[GeometryBindingRecord, ...] = ()
    has_document: bool = False

    def by_id(self) -> Dict[str, GeometryBindingRecord]:
        return {b.binding_id: b for b in self.bindings}

    def ordered_bindings(self) -> List[GeometryBindingRecord]:
        """Return bindings in deterministic stable order without mutating persisted files."""
        return sorted(
            self.bindings,
            key=lambda b: (b.region_id, b.asset_id, b.element_kind, b.binding_id),
        )


def empty_geometry_binding_document() -> GeometryBindingDocument:
    """Return canonical empty geometry binding document (when optional file is absent)."""
    return GeometryBindingDocument(
        schema_version=GEOMETRY_BINDING_SCHEMA_VERSION,
        bindings=(),
        has_document=False,
    )


def validate_geometry_binding_document(
    raw: Any,
    source: str = GEOMETRY_BINDING_FILENAME,
    *,
    max_bindings: int = MAX_GEOMETRY_BINDINGS,
    max_elements_per_binding: int = MAX_ELEMENT_IDS_PER_BINDING,
    max_total_element_refs: int = MAX_TOTAL_ELEMENT_REFERENCES,
) -> Tuple[Optional[GeometryBindingDocument], List[GeometryBindingDiagnostic]]:
    """Validate raw parsed YAML for `geometry_bindings.yaml` (schema, identity, duplicates, limits).

    Strictly iterative; does not silently repair, deduplicate, or merge invalid records.
    Cross-references to `semantic_regions.yaml`, `assets.yaml`, and verified OBJ topology
    bounds are validated separately by `services/geometry_binding_service.py`.
    """
    diagnostics: List[GeometryBindingDiagnostic] = []

    if not isinstance(raw, dict):
        diagnostics.append(
            GeometryBindingDiagnostic(
                severity="error",
                code="invalid_document_type",
                path="",
                message=f"{GEOMETRY_BINDING_FILENAME}: geometry binding document must be a YAML mapping.",
            )
        )
        return None, diagnostics

    unknown_top = sorted(k for k in raw.keys() if k not in ALLOWED_TOP_LEVEL_FIELDS)
    for key in unknown_top:
        diagnostics.append(
            GeometryBindingDiagnostic(
                severity="error",
                code="unknown_document_field",
                path=str(key),
                message=f"Unsupported top-level field '{key}' in geometry binding document.",
            )
        )

    if "schemaVersion" not in raw:
        diagnostics.append(
            GeometryBindingDiagnostic(
                severity="error",
                code="missing_schema_version",
                path="schemaVersion",
                message="Missing required field 'schemaVersion'.",
            )
        )
        schema_version = GEOMETRY_BINDING_SCHEMA_VERSION
    else:
        raw_ver = raw.get("schemaVersion")
        if (
            not isinstance(raw_ver, str)
            or raw_ver not in SUPPORTED_GEOMETRY_BINDING_SCHEMA_VERSIONS
        ):
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="unsupported_schema_version",
                    path="schemaVersion",
                    message=(
                        f"Unsupported geometry binding schemaVersion {raw_ver!r} "
                        f"(supported: {list(SUPPORTED_GEOMETRY_BINDING_SCHEMA_VERSIONS)})."
                    ),
                )
            )
            schema_version = GEOMETRY_BINDING_SCHEMA_VERSION
        else:
            schema_version = raw_ver

    if "bindings" not in raw:
        diagnostics.append(
            GeometryBindingDiagnostic(
                severity="error",
                code="missing_bindings_field",
                path="bindings",
                message="Missing required field 'bindings'.",
            )
        )
        return None, diagnostics

    raw_bindings = raw.get("bindings")
    if not isinstance(raw_bindings, list):
        diagnostics.append(
            GeometryBindingDiagnostic(
                severity="error",
                code="invalid_bindings_type",
                path="bindings",
                message="Field 'bindings' must be a list of binding mappings.",
            )
        )
        return None, diagnostics

    if len(raw_bindings) > max_bindings:
        diagnostics.append(
            GeometryBindingDiagnostic(
                severity="error",
                code="binding_count_exceeded",
                path="bindings",
                message=(
                    f"Binding count ({len(raw_bindings)}) exceeds maximum allowed "
                    f"limit ({max_bindings})."
                ),
            )
        )
        return None, diagnostics

    parsed_records: List[GeometryBindingRecord] = []
    seen_binding_ids: Dict[str, int] = {}
    seen_signatures: Dict[Tuple[str, str, str, str, str, Tuple[str, ...]], str] = {}
    total_element_refs = 0

    for idx, entry in enumerate(raw_bindings):
        entry_path = f"bindings[{idx}]"
        entry_ok = True

        if not isinstance(entry, dict):
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="invalid_binding_entry",
                    path=entry_path,
                    message=f"Binding entry at index {idx} must be a YAML mapping.",
                )
            )
            continue

        unknown_fields = sorted(k for k in entry.keys() if k not in ALLOWED_BINDING_FIELDS)
        if unknown_fields:
            entry_ok = False
            for fname in unknown_fields:
                diagnostics.append(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="unknown_binding_field",
                        path=f"{entry_path}.{fname}",
                        message=(
                            f"Unsupported field '{fname}' on binding entry at index {idx}. "
                            f"Allowed fields: {sorted(ALLOWED_BINDING_FIELDS)}."
                        ),
                    )
                )

        # bindingId
        raw_bid = entry.get("bindingId")
        if not is_valid_binding_id(raw_bid):
            entry_ok = False
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="invalid_binding_id",
                    path=f"{entry_path}.bindingId",
                    message=(
                        f"Invalid bindingId {raw_bid!r}: must match ^[a-z][a-z0-9_]{{0,63}}$ "
                        f"and not be a reserved identifier."
                    ),
                )
            )
        elif isinstance(raw_bid, str):
            if raw_bid in seen_binding_ids:
                entry_ok = False
                diagnostics.append(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="duplicate_binding_id",
                        path=f"{entry_path}.bindingId",
                        message=(
                            f"Duplicate bindingId '{raw_bid}' "
                            f"(already declared at bindings[{seen_binding_ids[raw_bid]}])."
                        ),
                    )
                )
            else:
                seen_binding_ids[raw_bid] = idx

        # regionId
        raw_rid = entry.get("regionId")
        if not is_valid_region_id(raw_rid):
            entry_ok = False
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="invalid_region_id",
                    path=f"{entry_path}.regionId",
                    message=f"Invalid regionId {raw_rid!r}: must be a canonical region identifier.",
                )
            )

        # assetId & contentSha256
        raw_aid = entry.get("assetId")
        aid_valid = isinstance(raw_aid, str) and bool(ASSET_ID_RE.match(raw_aid))
        if not aid_valid:
            entry_ok = False
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="invalid_asset_id",
                    path=f"{entry_path}.assetId",
                    message=(
                        f"Invalid assetId {raw_aid!r}: expected canonical format "
                        f"'asset_sha256_<24-lowercase-hex>'."
                    ),
                )
            )

        raw_sha = entry.get("contentSha256")
        sha_valid = isinstance(raw_sha, str) and bool(SHA256_HEX_RE.match(raw_sha))
        if not sha_valid:
            entry_ok = False
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="invalid_content_sha256",
                    path=f"{entry_path}.contentSha256",
                    message="Invalid contentSha256: expected 64-character lowercase hex digest.",
                )
            )

        if aid_valid and sha_valid and isinstance(raw_aid, str) and isinstance(raw_sha, str):
            expected_aid = derive_asset_id(raw_sha)
            if raw_aid != expected_aid:
                entry_ok = False
                diagnostics.append(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="asset_identity_mismatch",
                        path=f"{entry_path}.contentSha256",
                        message=(
                            f"assetId '{raw_aid}' does not match contentSha256 "
                            f"(expected '{expected_aid}')."
                        ),
                    )
                )

        # topologySchemaVersion
        raw_topo_ver = entry.get("topologySchemaVersion")
        if (
            not isinstance(raw_topo_ver, str)
            or raw_topo_ver not in SUPPORTED_BINDING_TOPOLOGY_SCHEMA_VERSIONS
        ):
            entry_ok = False
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="unsupported_topology_schema_version",
                    path=f"{entry_path}.topologySchemaVersion",
                    message=(
                        f"Unsupported topologySchemaVersion {raw_topo_ver!r} "
                        f"(supported: {list(SUPPORTED_BINDING_TOPOLOGY_SCHEMA_VERSIONS)})."
                    ),
                )
            )

        # elementKind
        raw_kind = entry.get("elementKind")
        kind_valid = isinstance(raw_kind, str) and raw_kind in VALID_BINDING_ELEMENT_KINDS
        if not kind_valid:
            entry_ok = False
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="invalid_element_kind",
                    path=f"{entry_path}.elementKind",
                    message=(
                        f"Invalid elementKind {raw_kind!r}: expected one of "
                        f"{list(VALID_BINDING_ELEMENT_KINDS)}."
                    ),
                )
            )

        # elementIds
        raw_eids = entry.get("elementIds")
        canonical_eids: Tuple[str, ...] = ()
        if not isinstance(raw_eids, list):
            entry_ok = False
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="invalid_element_ids_type",
                    path=f"{entry_path}.elementIds",
                    message="Field 'elementIds' must be a non-empty list of canonical source element IDs.",
                )
            )
        elif len(raw_eids) == 0:
            entry_ok = False
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="empty_element_ids",
                    path=f"{entry_path}.elementIds",
                    message="Field 'elementIds' must contain at least one canonical source element ID.",
                )
            )
        elif len(raw_eids) > max_elements_per_binding:
            entry_ok = False
            diagnostics.append(
                GeometryBindingDiagnostic(
                    severity="error",
                    code="binding_element_count_exceeded",
                    path=f"{entry_path}.elementIds",
                    message=(
                        f"Binding element count ({len(raw_eids)}) exceeds maximum allowed "
                        f"per binding ({max_elements_per_binding})."
                    ),
                )
            )
        else:
            total_element_refs += len(raw_eids)
            if total_element_refs > max_total_element_refs:
                diagnostics.append(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="total_element_references_exceeded",
                        path=f"{entry_path}.elementIds",
                        message=(
                            f"Total element references ({total_element_refs}) exceeds maximum "
                            f"allowed per model ({max_total_element_refs})."
                        ),
                    )
                )
                return None, diagnostics

            if kind_valid and isinstance(raw_kind, str):
                seen_elem_indices: set[int] = set()
                parsed_pairs: List[Tuple[int, str]] = []
                elem_errors = 0
                for e_idx, raw_eid in enumerate(raw_eids):
                    parsed_idx = parse_canonical_element_id(raw_eid, raw_kind)
                    if parsed_idx is None:
                        entry_ok = False
                        elem_errors += 1
                        if elem_errors <= 8:
                            prefix = ELEMENT_KIND_PREFIX[raw_kind]
                            diagnostics.append(
                                GeometryBindingDiagnostic(
                                    severity="error",
                                    code="invalid_element_id",
                                    path=f"{entry_path}.elementIds[{e_idx}]",
                                    message=(
                                        f"Invalid {raw_kind} elementId {raw_eid!r}: expected "
                                        f"canonical '{prefix}:<zero-based-index>' without leading "
                                        f"zeros or GPU/triangle prefixes."
                                    ),
                                )
                            )
                        continue
                    if parsed_idx in seen_elem_indices:
                        entry_ok = False
                        elem_errors += 1
                        if elem_errors <= 8:
                            diagnostics.append(
                                GeometryBindingDiagnostic(
                                    severity="error",
                                    code="duplicate_element_id",
                                    path=f"{entry_path}.elementIds[{e_idx}]",
                                    message=(
                                        f"Duplicate elementId '{raw_eid}' inside binding "
                                        f"{raw_bid!r}; duplicate IDs are not merged."
                                    ),
                                )
                            )
                        continue
                    seen_elem_indices.add(parsed_idx)
                    parsed_pairs.append((parsed_idx, raw_eid))

                if entry_ok:
                    parsed_pairs.sort(key=lambda pair: pair[0])
                    canonical_eids = tuple(eid for _, eid in parsed_pairs)

        if (
            entry_ok
            and isinstance(raw_bid, str)
            and isinstance(raw_rid, str)
            and isinstance(raw_aid, str)
            and isinstance(raw_sha, str)
            and isinstance(raw_topo_ver, str)
            and isinstance(raw_kind, str)
        ):
            rec = GeometryBindingRecord(
                binding_id=raw_bid,
                region_id=raw_rid,
                asset_id=raw_aid,
                content_sha256=raw_sha,
                topology_schema_version=raw_topo_ver,
                element_kind=raw_kind,
                element_ids=canonical_eids,
            )
            sig = rec.content_signature()
            existing_bid = seen_signatures.get(sig)
            if existing_bid is not None:
                diagnostics.append(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="duplicate_binding_record",
                        path=entry_path,
                        message=(
                            f"Binding '{raw_bid}' is an exact duplicate of '{existing_bid}' "
                            f"(same regionId, assetId, elementKind, and elementIds); "
                            f"duplicate bindings are not silently merged."
                        ),
                    )
                )
            else:
                seen_signatures[sig] = raw_bid
                parsed_records.append(rec)

    if any(d.severity == "error" for d in diagnostics):
        return None, diagnostics

    return (
        GeometryBindingDocument(
            schema_version=schema_version,
            bindings=tuple(parsed_records),
            has_document=True,
        ),
        diagnostics,
    )


def parse_geometry_binding_document(
    raw: Any,
    source: str = GEOMETRY_BINDING_FILENAME,
    *,
    max_bindings: int = MAX_GEOMETRY_BINDINGS,
    max_elements_per_binding: int = MAX_ELEMENT_IDS_PER_BINDING,
    max_total_element_refs: int = MAX_TOTAL_ELEMENT_REFERENCES,
) -> GeometryBindingDocument:
    """Strictly parse and validate a `geometry_bindings.yaml` mapping, raising on any error."""
    doc, diagnostics = validate_geometry_binding_document(
        raw,
        source=source,
        max_bindings=max_bindings,
        max_elements_per_binding=max_elements_per_binding,
        max_total_element_refs=max_total_element_refs,
    )
    if doc is None:
        first_msg = diagnostics[0].message if diagnostics else "Invalid geometry binding document."
        raise GeometryBindingValidationError(
            f"{GEOMETRY_BINDING_FILENAME}: {first_msg}",
            diagnostics=diagnostics,
        )
    return doc


def serialize_geometry_binding_document(
    doc: GeometryBindingDocument,
    *,
    max_bindings: int = MAX_GEOMETRY_BINDINGS,
    max_elements_per_binding: int = MAX_ELEMENT_IDS_PER_BINDING,
    max_total_element_refs: int = MAX_TOTAL_ELEMENT_REFERENCES,
) -> Dict[str, Any]:
    """Validate and return a deterministic YAML-serializable mapping for `geometry_bindings.yaml`."""
    raw_payload: Dict[str, Any] = {
        "schemaVersion": doc.schema_version,
        "bindings": [b.to_yaml_dict() for b in doc.bindings],
    }
    validated, diags = validate_geometry_binding_document(
        raw_payload,
        source=GEOMETRY_BINDING_FILENAME,
        max_bindings=max_bindings,
        max_elements_per_binding=max_elements_per_binding,
        max_total_element_refs=max_total_element_refs,
    )
    if validated is None:
        first_msg = diags[0].message if diags else "Invalid geometry binding document."
        raise GeometryBindingValidationError(
            f"{GEOMETRY_BINDING_FILENAME}: {first_msg}",
            diagnostics=diags,
        )

    ordered = validated.ordered_bindings()
    return {
        "schemaVersion": validated.schema_version,
        "bindings": [b.to_yaml_dict() for b in ordered],
    }


def dump_geometry_binding_yaml(
    doc: GeometryBindingDocument,
    *,
    max_bindings: int = MAX_GEOMETRY_BINDINGS,
    max_elements_per_binding: int = MAX_ELEMENT_IDS_PER_BINDING,
    max_total_element_refs: int = MAX_TOTAL_ELEMENT_REFERENCES,
) -> str:
    """Serialize a validated GeometryBindingDocument to canonical deterministic YAML text."""
    return dump_yaml(
        serialize_geometry_binding_document(
            doc,
            max_bindings=max_bindings,
            max_elements_per_binding=max_elements_per_binding,
            max_total_element_refs=max_total_element_refs,
        )
    )
