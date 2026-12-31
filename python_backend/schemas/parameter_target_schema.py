"""Persistent parameter-to-binding target schema and strict validation (ANAT-306A).

Defines the optional, model-independent `parameter_targets.yaml` document contract
(schemaVersion '1.0') connecting existing model parameters:

    (modelId, parameterId)

to persistent geometry bindings:

    (modelId, bindingId)

without modifying `parameters.yaml`, `semantic_regions.yaml`, or `geometry_bindings.yaml`.

Architectural Invariants:
- Optional for all models; a missing file represents an empty target set without
  creating files on disk or altering historical `modelRevision` hashes.
- Stable `targetId` is immutable after creation (`^[a-z][a-z0-9_]{0,63}$`, reserved
  IDs rejected, never derived from UI labels, and never auto-generated).
- Initial `mappingType` is `"deformation_input"`, declaring intent that a parameter
  may drive a future deformation operator acting on `bindingId` without defining or
  executing that operator.
- Multiple parameters may target one binding, and one parameter may target multiple
  bindings. Exact duplicate active (`enabled: true`) mappings sharing
  `(parameterId, bindingId, mappingType)` are rejected (never silently merged).
- Disabled targets (`enabled: false`) remain in the document and must still satisfy
  schema/reference rules, but do not conflict with active mappings and do not
  participate in active dependency reporting or deletion guards.
- Strictly forbids vertex coordinates, geometry transforms, deformation matrices,
  executable formulas, Python expressions, GPU indices, raw OBJ paths, and direct
  topology element IDs (`elementIds`).
- Iterative processing only (zero recursion); zero external dependencies (Python
  3.10+ standard library only).
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence, Tuple

from ..core.serialization.yaml_loader import dump_yaml
from .geometry_binding_schema import is_valid_binding_id
from .parameter_schema import SchemaValidationError

PARAMETER_TARGET_FILENAME = "parameter_targets.yaml"
PARAMETER_TARGET_SCHEMA_VERSION = "1.0"
SUPPORTED_PARAMETER_TARGET_SCHEMA_VERSIONS: Tuple[str, ...] = (
    PARAMETER_TARGET_SCHEMA_VERSION,
)
DEFAULT_MAPPING_TYPE = "deformation_input"
VALID_PARAMETER_TARGET_MAPPING_TYPES: Tuple[str, ...] = (DEFAULT_MAPPING_TYPE,)

# Canonical lowercase ASCII identifier: starts with [a-z], 1..64 chars of [a-z0-9_]
TARGET_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
PARAM_ID_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
METADATA_KEY_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$")

RESERVED_TARGET_IDS: frozenset[str] = frozenset(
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

# Forbidden metadata keys that could smuggle geometry, formulas, transforms, or file paths
FORBIDDEN_METADATA_KEYS: frozenset[str] = frozenset(
    {
        "vertices",
        "edges",
        "faces",
        "triangles",
        "elementids",
        "element_ids",
        "gpuindices",
        "gpu_indices",
        "coordinates",
        "positions",
        "transform",
        "transforms",
        "matrix",
        "matrices",
        "formula",
        "formulas",
        "expression",
        "expressions",
        "script",
        "code",
        "eval",
        "exec",
        "path",
        "filepath",
        "file_path",
        "storagepath",
        "storage_path",
        "objpath",
        "obj_path",
        "__proto__",
        "constructor",
        "prototype",
    }
)

# Conservative iterative resource & complexity limits
MAX_TARGET_ID_LENGTH = 64
MAX_PARAMETER_TARGETS = 512
MAX_PARAMETER_TARGETS_FILE_BYTES = 1 * 1024 * 1024  # 1 MiB serialized YAML limit
MAX_TARGET_METADATA_KEYS = 8
MAX_TARGET_METADATA_KEY_LENGTH = 64
MAX_TARGET_METADATA_STRING_LENGTH = 256
MAX_TARGET_METADATA_BYTES = 1024
DEFAULT_TARGET_PAGE_LIMIT = 100
MAX_TARGET_PAGE_LIMIT = 512

ALLOWED_TOP_LEVEL_FIELDS: frozenset[str] = frozenset({"schemaVersion", "targets"})
ALLOWED_TARGET_FIELDS: frozenset[str] = frozenset(
    {
        "targetId",
        "parameterId",
        "bindingId",
        "mappingType",
        "enabled",
        "metadata",
    }
)


@dataclass(frozen=True)
class ParameterTargetDiagnostic:
    """Structured deterministic validation diagnostic for parameter target documents."""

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


class ParameterTargetValidationError(SchemaValidationError):
    """Raised when `parameter_targets.yaml` fails schema, reference, or compatibility validation."""

    def __init__(
        self,
        message: str,
        diagnostics: Sequence[ParameterTargetDiagnostic] = (),
    ) -> None:
        self.diagnostics: Tuple[ParameterTargetDiagnostic, ...] = tuple(diagnostics)
        super().__init__(message)


def is_valid_target_id(value: Any) -> bool:
    """Return True if `value` matches canonical immutable targetId syntax."""
    if not isinstance(value, str):
        return False
    if len(value) == 0 or len(value) > MAX_TARGET_ID_LENGTH:
        return False
    if value in RESERVED_TARGET_IDS:
        return False
    return bool(TARGET_ID_RE.match(value))


def _has_forbidden_text_chars(text: str) -> bool:
    """Reject NUL, ASCII control characters (except standard spaces), and Unicode BiDi overrides."""
    for ch in text:
        code = ord(ch)
        if code < 0x20 or code == 0x7F:
            return True
        if 0x202A <= code <= 0x202E or 0x2066 <= code <= 0x2069:
            return True
    return False


def _validate_target_metadata(
    raw_metadata: Any,
    *,
    path_prefix: str,
    diagnostics: List[ParameterTargetDiagnostic],
) -> Tuple[Tuple[str, Any], ...]:
    """Validate optional strictly bounded flat metadata mapping on a target record."""
    if raw_metadata is None:
        return ()
    if not isinstance(raw_metadata, dict):
        diagnostics.append(
            ParameterTargetDiagnostic(
                severity="error",
                code="invalid_target_metadata",
                path=f"{path_prefix}.metadata",
                message="Target 'metadata' must be a flat YAML mapping of scalar values when provided.",
            )
        )
        return ()

    if len(raw_metadata) > MAX_TARGET_METADATA_KEYS:
        diagnostics.append(
            ParameterTargetDiagnostic(
                severity="error",
                code="target_metadata_limit_exceeded",
                path=f"{path_prefix}.metadata",
                message=(
                    f"Target 'metadata' has {len(raw_metadata)} keys, exceeding the maximum "
                    f"allowed limit ({MAX_TARGET_METADATA_KEYS})."
                ),
            )
        )
        return ()

    clean_pairs: List[Tuple[str, Any]] = []
    for raw_key in sorted(raw_metadata.keys(), key=lambda k: str(k)):
        raw_val = raw_metadata[raw_key]
        if (
            not isinstance(raw_key, str)
            or len(raw_key) > MAX_TARGET_METADATA_KEY_LENGTH
            or not METADATA_KEY_RE.match(raw_key)
        ):
            diagnostics.append(
                ParameterTargetDiagnostic(
                    severity="error",
                    code="invalid_target_metadata_key",
                    path=f"{path_prefix}.metadata",
                    message=(
                        f"Metadata key {raw_key!r} must match ^[a-zA-Z][a-zA-Z0-9_.-]{{0,63}}$."
                    ),
                )
            )
            continue

        if raw_key.lower() in FORBIDDEN_METADATA_KEYS:
            diagnostics.append(
                ParameterTargetDiagnostic(
                    severity="error",
                    code="forbidden_target_metadata_key",
                    path=f"{path_prefix}.metadata.{raw_key}",
                    message=(
                        f"Metadata key '{raw_key}' is forbidden; geometry data, formulas, "
                        "transforms, and file paths are not allowed in parameter_targets.yaml."
                    ),
                )
            )
            continue

        if isinstance(raw_val, bool):
            clean_pairs.append((raw_key, raw_val))
        elif isinstance(raw_val, int):
            clean_pairs.append((raw_key, raw_val))
        elif isinstance(raw_val, float):
            if not math.isfinite(raw_val):
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="invalid_target_metadata_value",
                        path=f"{path_prefix}.metadata.{raw_key}",
                        message=f"Metadata numeric value for '{raw_key}' must be finite.",
                    )
                )
                continue
            clean_pairs.append((raw_key, raw_val))
        elif isinstance(raw_val, str):
            if len(raw_val) > MAX_TARGET_METADATA_STRING_LENGTH:
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="target_metadata_limit_exceeded",
                        path=f"{path_prefix}.metadata.{raw_key}",
                        message=(
                            f"Metadata string for '{raw_key}' exceeds maximum length "
                            f"({MAX_TARGET_METADATA_STRING_LENGTH} chars)."
                        ),
                    )
                )
                continue
            if _has_forbidden_text_chars(raw_val):
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="invalid_target_metadata_value",
                        path=f"{path_prefix}.metadata.{raw_key}",
                        message=(
                            f"Metadata string for '{raw_key}' contains forbidden control "
                            "or bidirectional override characters."
                        ),
                    )
                )
                continue
            clean_pairs.append((raw_key, raw_val))
        else:
            diagnostics.append(
                ParameterTargetDiagnostic(
                    severity="error",
                    code="invalid_target_metadata_value",
                    path=f"{path_prefix}.metadata.{raw_key}",
                    message=(
                        f"Metadata value for '{raw_key}' must be a scalar "
                        "(string, integer, finite float, or boolean); nested structures are forbidden."
                    ),
                )
            )

    if clean_pairs:
        encoded = json.dumps(dict(clean_pairs), separators=(",", ":"), ensure_ascii=True).encode(
            "utf-8"
        )
        if len(encoded) > MAX_TARGET_METADATA_BYTES:
            diagnostics.append(
                ParameterTargetDiagnostic(
                    severity="error",
                    code="target_metadata_limit_exceeded",
                    path=f"{path_prefix}.metadata",
                    message=(
                        f"Serialized metadata size ({len(encoded)} bytes) exceeds maximum "
                        f"allowed limit ({MAX_TARGET_METADATA_BYTES} bytes)."
                    ),
                )
            )

    return tuple(clean_pairs)


@dataclass(frozen=True)
class ParameterTargetRecord:
    """Immutable persistent parameter-to-binding target record."""

    target_id: str
    parameter_id: str
    binding_id: str
    mapping_type: str
    enabled: bool
    metadata: Tuple[Tuple[str, Any], ...] = ()

    def metadata_dict(self) -> Dict[str, Any]:
        return {k: v for k, v in self.metadata}

    def to_json(self) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "targetId": self.target_id,
            "parameterId": self.parameter_id,
            "bindingId": self.binding_id,
            "mappingType": self.mapping_type,
            "enabled": self.enabled,
        }
        if self.metadata:
            out["metadata"] = self.metadata_dict()
        return out

    def to_yaml_dict(self) -> Dict[str, Any]:
        return self.to_json()


@dataclass(frozen=True)
class ParameterTargetDocument:
    """Validated, immutable parameter target document (`parameter_targets.yaml`)."""

    schema_version: str = PARAMETER_TARGET_SCHEMA_VERSION
    targets: Tuple[ParameterTargetRecord, ...] = ()
    has_document: bool = False

    def by_id(self) -> Dict[str, ParameterTargetRecord]:
        return {rec.target_id: rec for rec in self.targets}

    def ordered_targets(self) -> List[ParameterTargetRecord]:
        """Return targets in deterministic canonical order."""
        return sorted(
            self.targets,
            key=lambda r: (
                r.parameter_id,
                r.binding_id,
                r.mapping_type,
                r.target_id,
            ),
        )

    def to_json(self) -> Dict[str, Any]:
        ordered = self.ordered_targets()
        return {
            "schemaVersion": self.schema_version,
            "hasDocument": self.has_document,
            "targets": [rec.to_json() for rec in ordered],
            "count": len(ordered),
        }


def empty_parameter_target_document() -> ParameterTargetDocument:
    """Return the canonical empty document when optional `parameter_targets.yaml` is absent."""
    return ParameterTargetDocument(
        schema_version=PARAMETER_TARGET_SCHEMA_VERSION,
        targets=(),
        has_document=False,
    )


def parse_parameter_target_document(
    raw: Any,
    *,
    source: str = PARAMETER_TARGET_FILENAME,
    max_targets: int = MAX_PARAMETER_TARGETS,
    allowed_mapping_types: Optional[Sequence[str]] = None,
) -> ParameterTargetDocument:
    """Parse and strictly validate raw YAML data for `parameter_targets.yaml` (iterative only)."""
    diagnostics: List[ParameterTargetDiagnostic] = []
    valid_mapping_types = (
        tuple(allowed_mapping_types)
        if allowed_mapping_types is not None
        else VALID_PARAMETER_TARGET_MAPPING_TYPES
    )

    if not isinstance(raw, dict):
        diag = ParameterTargetDiagnostic(
            severity="error",
            code="invalid_document_type",
            path="",
            message=f"{PARAMETER_TARGET_FILENAME}: parameter target document must be a YAML mapping.",
        )
        raise ParameterTargetValidationError(diag.message, [diag])

    unknown_top = sorted(k for k in raw.keys() if k not in ALLOWED_TOP_LEVEL_FIELDS)
    for key in unknown_top:
        diagnostics.append(
            ParameterTargetDiagnostic(
                severity="error",
                code="unknown_document_field",
                path=str(key),
                message=(
                    f"Unknown top-level field '{key}' in {PARAMETER_TARGET_FILENAME}. "
                    f"Allowed fields: {sorted(ALLOWED_TOP_LEVEL_FIELDS)}."
                ),
            )
        )

    if "schemaVersion" not in raw:
        diagnostics.append(
            ParameterTargetDiagnostic(
                severity="error",
                code="missing_schema_version",
                path="schemaVersion",
                message=f"Missing required field 'schemaVersion' in {PARAMETER_TARGET_FILENAME}.",
            )
        )
        schema_version = ""
    else:
        raw_ver = raw["schemaVersion"]
        if not isinstance(raw_ver, str) or raw_ver not in SUPPORTED_PARAMETER_TARGET_SCHEMA_VERSIONS:
            diagnostics.append(
                ParameterTargetDiagnostic(
                    severity="error",
                    code="unsupported_schema_version",
                    path="schemaVersion",
                    message=(
                        f"Unsupported schemaVersion {raw_ver!r}; expected one of "
                        f"{list(SUPPORTED_PARAMETER_TARGET_SCHEMA_VERSIONS)}."
                    ),
                )
            )
            schema_version = str(raw_ver)
        else:
            schema_version = raw_ver

    if "targets" not in raw:
        diagnostics.append(
            ParameterTargetDiagnostic(
                severity="error",
                code="missing_targets_field",
                path="targets",
                message=f"Missing required field 'targets' in {PARAMETER_TARGET_FILENAME}.",
            )
        )
        raw_targets: Any = None
    else:
        raw_targets = raw["targets"]
        if not isinstance(raw_targets, list):
            diagnostics.append(
                ParameterTargetDiagnostic(
                    severity="error",
                    code="invalid_targets_type",
                    path="targets",
                    message="'targets' must be a YAML list of target records.",
                )
            )
            raw_targets = None

    if raw_targets is not None and len(raw_targets) > max_targets:
        diagnostics.append(
            ParameterTargetDiagnostic(
                severity="error",
                code="target_count_exceeded",
                path="targets",
                message=(
                    f"Parameter target count ({len(raw_targets)}) exceeds maximum allowed "
                    f"limit ({max_targets})."
                ),
            )
        )
        raw_targets = raw_targets[:max_targets]

    parsed_records: List[ParameterTargetRecord] = []
    seen_target_ids: Dict[str, int] = {}
    seen_active_mappings: Dict[Tuple[str, str, str], str] = {}

    if raw_targets is not None:
        for idx, entry in enumerate(raw_targets):
            epath = f"targets[{idx}]"
            if not isinstance(entry, dict):
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="invalid_target_entry",
                        path=epath,
                        message="Each target entry must be a YAML mapping.",
                    )
                )
                continue

            unknown_entry = sorted(k for k in entry.keys() if k not in ALLOWED_TARGET_FIELDS)
            for key in unknown_entry:
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="unknown_target_field",
                        path=f"{epath}.{key}",
                        message=(
                            f"Unknown field '{key}' in target entry; geometry data, transforms, "
                            "expressions, elementIds, and file paths are forbidden."
                        ),
                    )
                )

            # targetId
            raw_tid = entry.get("targetId")
            tid_valid = is_valid_target_id(raw_tid)
            if not tid_valid:
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="invalid_target_id",
                        path=f"{epath}.targetId",
                        message=(
                            f"Invalid targetId {raw_tid!r}; must match ^[a-z][a-z0-9_]{{0,63}}$ "
                            "and not be a reserved identifier."
                        ),
                    )
                )
                tid = ""
            else:
                tid = str(raw_tid)
                if tid in seen_target_ids:
                    diagnostics.append(
                        ParameterTargetDiagnostic(
                            severity="error",
                            code="duplicate_target_id",
                            path=f"{epath}.targetId",
                            message=(
                                f"Duplicate targetId '{tid}' (already declared at "
                                f"targets[{seen_target_ids[tid]}])."
                            ),
                        )
                    )
                else:
                    seen_target_ids[tid] = idx

            # parameterId
            raw_pid = entry.get("parameterId")
            if not isinstance(raw_pid, str) or not PARAM_ID_RE.match(raw_pid):
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="invalid_parameter_id",
                        path=f"{epath}.parameterId",
                        message=(
                            f"Invalid parameterId {raw_pid!r}; expected a valid parameter identifier."
                        ),
                    )
                )
                pid = ""
            else:
                pid = raw_pid

            # bindingId
            raw_bid = entry.get("bindingId")
            if not is_valid_binding_id(raw_bid):
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="invalid_binding_id",
                        path=f"{epath}.bindingId",
                        message=(
                            f"Invalid bindingId {raw_bid!r}; must match ^[a-z][a-z0-9_]{{0,63}}$."
                        ),
                    )
                )
                bid = ""
            else:
                bid = str(raw_bid)

            # mappingType
            raw_mtype = entry.get("mappingType")
            if not isinstance(raw_mtype, str) or raw_mtype not in valid_mapping_types:
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="unsupported_mapping_type",
                        path=f"{epath}.mappingType",
                        message=(
                            f"Unsupported mappingType {raw_mtype!r}; expected one of "
                            f"{list(valid_mapping_types)}."
                        ),
                    )
                )
                mtype = ""
            else:
                mtype = raw_mtype

            # enabled (strict boolean only; never accept 0/1/"true")
            raw_enabled = entry.get("enabled")
            if type(raw_enabled) is not bool:
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="invalid_enabled_value",
                        path=f"{epath}.enabled",
                        message=(
                            f"Field 'enabled' must be a strict boolean (true or false), "
                            f"got {type(raw_enabled).__name__}."
                        ),
                    )
                )
                enabled = False
            else:
                enabled = raw_enabled

            # optional strictly bounded metadata
            metadata_pairs = _validate_target_metadata(
                entry.get("metadata"),
                path_prefix=epath,
                diagnostics=diagnostics,
            )

            # Duplicate active mapping check: (parameterId, bindingId, mappingType)
            if tid and pid and bid and mtype and enabled:
                active_key = (pid, bid, mtype)
                if active_key in seen_active_mappings:
                    diagnostics.append(
                        ParameterTargetDiagnostic(
                            severity="error",
                            code="duplicate_active_mapping",
                            path=epath,
                            message=(
                                f"Duplicate active mapping ({pid}, {bid}, {mtype}) on target "
                                f"'{tid}' (already declared on active target "
                                f"'{seen_active_mappings[active_key]}')."
                            ),
                        )
                    )
                else:
                    seen_active_mappings[active_key] = tid

            if tid and pid and bid and mtype and type(raw_enabled) is bool:
                parsed_records.append(
                    ParameterTargetRecord(
                        target_id=tid,
                        parameter_id=pid,
                        binding_id=bid,
                        mapping_type=mtype,
                        enabled=enabled,
                        metadata=metadata_pairs,
                    )
                )

    errors = [d for d in diagnostics if d.severity == "error"]
    if errors:
        first = errors[0]
        raise ParameterTargetValidationError(
            f"{PARAMETER_TARGET_FILENAME}: {first.message}",
            diagnostics,
        )

    ordered = sorted(
        parsed_records,
        key=lambda r: (
            r.parameter_id,
            r.binding_id,
            r.mapping_type,
            r.target_id,
        ),
    )
    return ParameterTargetDocument(
        schema_version=schema_version,
        targets=tuple(ordered),
        has_document=True,
    )


def serialize_parameter_target_document(doc: ParameterTargetDocument) -> Dict[str, Any]:
    """Return canonical YAML-serializable mapping for `doc` after strict validation."""
    ordered = doc.ordered_targets()
    payload: Dict[str, Any] = {
        "schemaVersion": doc.schema_version,
        "targets": [rec.to_yaml_dict() for rec in ordered],
    }
    # Re-validate canonical payload to guarantee round-trip integrity
    parse_parameter_target_document(payload, source=PARAMETER_TARGET_FILENAME)
    return payload


def dump_parameter_target_yaml(doc: ParameterTargetDocument) -> str:
    """Serialize `doc` into deterministic, safe YAML using `core/serialization/yaml_loader.py`."""
    payload = serialize_parameter_target_document(doc)
    text = dump_yaml(payload)
    if len(text.encode("utf-8")) > MAX_PARAMETER_TARGETS_FILE_BYTES:
        diag = ParameterTargetDiagnostic(
            severity="error",
            code="target_document_size_exceeded",
            path="",
            message=(
                f"Serialized {PARAMETER_TARGET_FILENAME} exceeds maximum allowed size "
                f"({MAX_PARAMETER_TARGETS_FILE_BYTES} bytes)."
            ),
        )
        raise ParameterTargetValidationError(diag.message, [diag])
    return text
