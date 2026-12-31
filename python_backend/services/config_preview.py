"""Non-destructive, isolated configuration preview service (ANAT-224E.2A).

Builds an in-memory candidate ModelDefinition from strictly allow-listed plugin
configuration schema patches, runs Tier A (schema) and Tier B (semantic) validation,
generates low-resolution geometry through an isolated non-caching CompositionEngine,
and validates every generated mesh/attachment via Tier C geometry validation before
returning preview geometry.

Strictly read-only: never writes to draft files, CURRENT pointers, snapshots,
packaged models, user presets, or shared generation caches.
"""

from __future__ import annotations

import copy
import dataclasses
import hmac
import math
import re
from typing import Any, Dict, List, Mapping, Optional, Tuple

from ..core.expressions import ExpressionError
from ..core.mesh import MeshValidationError
from ..core.serialization.yaml_loader import dump_yaml, load_yaml_string
from ..models.attachments import AttachmentError
from ..models.base import GenerationOptions
from ..models.composition import AssemblyResult, CompositionEngine
from ..models.draft_storage import DraftStorageError, validate_revision_token
from ..models.loader import ModelNotFoundError
from ..models.registry import PluginRegistry
from ..plugins.human.metrics import isolated_metric_graph_evaluation
from ..schemas.model_schema import (
    ORIGIN_USER_DEFINED,
    ModelDefinition,
    compute_geometry_config_revision,
)
from ..schemas.parameter_schema import SchemaValidationError
from .draft_service import (
    InvalidDraftMetadataError,
    ReadOnlyModelError,
    RevisionConflictError,
)
from .expression_validator import validate_model_expressions
from .generation_service import sanitize_hex_color
from .geometry_validator import validate_assembly_geometry
from .model_service import ModelService

_MAX_PATCH_SECTIONS = 32
_MAX_PATCH_FIELDS = 128
_MAX_REQUEST_SEQ_STR_LEN = 64
_SAFE_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$")


class PreviewGeometryValidationError(ValueError):
    """Raised when Tier C geometry validation finds blocking errors in a candidate preview."""

    def __init__(
        self,
        message: str,
        *,
        validation: Dict[str, Any],
        model_id: str,
        draft_id: Optional[str],
        expected_model_revision: str,
        model_revision: Optional[str],
        base_geometry_config_revision: str,
        candidate_geometry_config_revision: str,
        request_seq: Any = None,
    ) -> None:
        super().__init__(message)
        self.validation = validation
        self.model_id = model_id
        self.draft_id = draft_id
        self.expected_model_revision = expected_model_revision
        self.model_revision = model_revision
        self.base_geometry_config_revision = base_geometry_config_revision
        self.candidate_geometry_config_revision = candidate_geometry_config_revision
        self.request_seq = request_seq


def _select_preview_resolution(model: ModelDefinition) -> str:
    if "low" in model.resolutions:
        return "low"
    # Pick the lowest-cost declared resolution tier deterministically
    return min(
        sorted(model.resolutions.keys()),
        key=lambda k: sum(int(v) for v in model.resolutions[k].values()),
    )


def _format_assembly_payload(
    assembly: AssemblyResult,
    include_body: bool,
) -> Dict[str, Any]:
    """Serialize `AssemblyResult` into the exact existing `/generate` mesh response contract."""
    components_payload: Dict[str, Any] = {}
    for cid, comp_out in assembly.components.items():
        components_payload[cid] = {
            "meshes": {name: mesh.to_payload() for name, mesh in comp_out.meshes.items()},
            "attachments": {name: att.to_json() for name, att in comp_out.attachments.items()},
            "metadata": comp_out.metadata,
            "vertexCount": comp_out.vertex_count,
            "triangleCount": comp_out.triangle_count,
        }

    response: Dict[str, Any] = {
        "modelId": assembly.model_id,
        "modelVersion": assembly.model_version,
        "resolution": assembly.resolution,
        "includeBody": include_body,
        "components": components_payload,
        "attachments": {name: att.to_json() for name, att in assembly.attachments.items()},
        "cacheHits": [],
        "cacheMisses": list(assembly.cache_misses),
        "vertexCount": assembly.vertex_count,
        "triangleCount": assembly.triangle_count,
        "groundY": assembly.ground_y,
        "generationMs": assembly.generation_ms,
    }

    if "head" in assembly.components:
        head_out = assembly.components["head"]
        head_payload: Dict[str, Any] = {
            name: mesh.to_payload() for name, mesh in head_out.meshes.items()
        }
        head_payload.update(head_out.metadata)
        response["head"] = head_payload

    if "body" in assembly.components:
        body_out = assembly.components["body"]
        body_payload: Dict[str, Any] = {
            name: mesh.to_payload() for name, mesh in body_out.meshes.items()
        }
        body_payload.update(body_out.metadata)
        response["body"] = body_payload

    return response


def _validate_request_seq(raw: Any) -> Any:
    if raw is None:
        return None
    if isinstance(raw, int) and not isinstance(raw, bool):
        if raw < 0 or raw > 2**53 - 1:
            raise InvalidDraftMetadataError(
                "requestSeq integer must be between 0 and 2^53 - 1.",
                code="invalid_request_seq",
            )
        return raw
    if isinstance(raw, str):
        cleaned = raw.strip()
        if not cleaned or len(cleaned) > _MAX_REQUEST_SEQ_STR_LEN:
            raise InvalidDraftMetadataError(
                f"requestSeq string must be 1..{_MAX_REQUEST_SEQ_STR_LEN} characters.",
                code="invalid_request_seq",
            )
        if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cleaned):
            raise InvalidDraftMetadataError(
                "requestSeq cannot contain control characters.",
                code="invalid_request_seq",
            )
        return cleaned
    raise InvalidDraftMetadataError(
        "requestSeq must be a non-negative integer or non-empty string.",
        code="invalid_request_seq",
    )


def _index_plugin_configuration_schema(
    schema: Dict[str, Any],
) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, Dict[str, Any]], set[str]]:
    """Index declared editable/read-only sections by `id` and `sectionKey`, plus all dot prefixes."""
    sections_by_alias: Dict[str, Dict[str, Any]] = {}
    readonly_aliases: Dict[str, Dict[str, Any]] = {}
    namespace_prefixes: set[str] = set()

    for sec in schema.get("sections", []):
        if not isinstance(sec, dict):
            continue
        sec_id = sec.get("id")
        sec_key = sec.get("sectionKey")
        is_editable = bool(sec.get("editable", False))
        target_map = sections_by_alias if is_editable else readonly_aliases
        if isinstance(sec_id, str) and sec_id:
            target_map[sec_id] = sec
            parts = sec_id.split(".")
            for i in range(1, len(parts)):
                namespace_prefixes.add(".".join(parts[:i]))
        if isinstance(sec_key, str) and sec_key:
            # Avoid overwriting dotted canonical keys with ambiguous bare aliases
            if sec_key not in target_map and sec_key not in namespace_prefixes:
                target_map[sec_key] = sec
    return sections_by_alias, readonly_aliases, namespace_prefixes


def _is_safe_config_key(raw: Any) -> bool:
    return (
        isinstance(raw, str)
        and bool(_SAFE_KEY_RE.match(raw))
        and ".." not in raw
        and "/" not in raw
        and "\\" not in raw
    )


def _parse_strict_station_index_key(raw_key: Any) -> Optional[int]:
    """Parse canonical non-negative integer station index keys (e.g. '0', '4', '12')."""
    if isinstance(raw_key, bool):
        return None
    if isinstance(raw_key, int):
        return raw_key if raw_key >= 0 else None
    if not isinstance(raw_key, str):
        return None
    if not raw_key or not raw_key.isdigit():
        return None
    # Reject leading-zero ambiguity like '04'
    if len(raw_key) > 1 and raw_key.startswith("0"):
        return None
    return int(raw_key)


def _flatten_configuration_changes(
    raw_changes: Any,
    editable_sections: Mapping[str, Dict[str, Any]],
    readonly_sections: Mapping[str, Dict[str, Any]],
    namespace_prefixes: set[str],
) -> List[Tuple[str, Any]]:
    """Support arbitrarily nested domain form (e.g. `{profiles: {body: {torso: {...}}}}`)
    and flat section form (`{'profiles.body.torso': {...}}`) without hardcoding family names."""
    if not isinstance(raw_changes, dict):
        raise InvalidDraftMetadataError(
            "'changes' must be a JSON object mapping section names to field updates.",
            code="invalid_configuration_patch",
        )

    flattened: List[Tuple[str, Any]] = []
    seen_keys: set[str] = set()

    def _walk(node: Mapping[str, Any], prefix: str, depth: int) -> None:
        if depth > 4:
            raise InvalidDraftMetadataError(
                "Configuration patch nesting depth exceeds maximum allowed limit.",
                code="invalid_configuration_patch",
            )
        for raw_key, raw_val in node.items():
            if not _is_safe_config_key(raw_key):
                raise InvalidDraftMetadataError(
                    "Invalid configuration section identifier.",
                    code="invalid_configuration_patch",
                )
            combined = f"{prefix}.{raw_key}" if prefix else raw_key
            if combined in editable_sections or combined in readonly_sections:
                if combined in seen_keys:
                    raise InvalidDraftMetadataError(
                        f"Duplicate configuration section '{combined}' in patch.",
                        code="invalid_configuration_patch",
                    )
                seen_keys.add(combined)
                flattened.append((combined, raw_val))
            elif combined in namespace_prefixes:
                if not isinstance(raw_val, dict):
                    raise InvalidDraftMetadataError(
                        f"Configuration domain '{combined}' must be a JSON object.",
                        field_errors={combined: f"Configuration domain '{combined}' must be an object."},
                        code="invalid_configuration_patch",
                    )
                if not raw_val:
                    raise InvalidDraftMetadataError(
                        f"Configuration domain '{combined}' must contain at least one section update.",
                        field_errors={combined: f"Configuration domain '{combined}' cannot be empty."},
                        code="invalid_configuration_patch",
                    )
                _walk(raw_val, combined, depth + 1)
            else:
                if combined in seen_keys:
                    raise InvalidDraftMetadataError(
                        f"Duplicate configuration section '{combined}' in patch.",
                        code="invalid_configuration_patch",
                    )
                seen_keys.add(combined)
                flattened.append((combined, raw_val))

    _walk(raw_changes, "", 0)

    if len(flattened) > _MAX_PATCH_SECTIONS:
        raise InvalidDraftMetadataError(
            f"Configuration patch exceeds maximum section limit ({_MAX_PATCH_SECTIONS}).",
            code="patch_too_large",
        )
    return flattened


def _resolve_nested_dict_mut(root: Dict[str, Any], dot_path: str) -> Optional[Dict[str, Any]]:
    curr: Any = root
    for part in dot_path.split("."):
        if not isinstance(curr, dict) or part not in curr:
            return None
        curr = curr[part]
    return curr if isinstance(curr, dict) else None


def _apply_numeric_field_value(
    fspec: Mapping[str, Any],
    fpath: str,
    raw_val: Any,
    existing_val: Any,
    field_errors: Dict[str, str],
) -> Tuple[bool, Any, bool]:
    """Validate a single numeric field against `fspec`.

    Returns ``(ok, coerced_value, changed)``.
    """
    ftype = fspec.get("type", "float")
    if ftype == "float":
        if not isinstance(raw_val, (int, float)) or isinstance(raw_val, bool):
            field_errors[fpath] = f"Field '{fpath}' must be a finite number."
            return False, None, False
        fval = float(raw_val)
        if not math.isfinite(fval):
            field_errors[fpath] = f"Field '{fpath}' must be finite."
            return False, None, False
        if fspec.get("strictlyPositive", False) and fval <= 0.0:
            field_errors[fpath] = f"Field '{fpath}' ({fval}) must be strictly positive (> 0)."
            return False, None, False
        fmin = fspec.get("min")
        fmax = fspec.get("max")
        if fmin is not None and fval < float(fmin):
            field_errors[fpath] = f"Field '{fpath}' ({fval}) must be >= {fmin}."
            return False, None, False
        if fmax is not None and fval > float(fmax):
            field_errors[fpath] = f"Field '{fpath}' ({fval}) must be <= {fmax}."
            return False, None, False
        changed = not (
            isinstance(existing_val, (int, float))
            and not isinstance(existing_val, bool)
            and math.isclose(fval, float(existing_val), rel_tol=0.0, abs_tol=1e-12)
        )
        return True, fval, changed

    if ftype == "integer":
        if not isinstance(raw_val, int) or isinstance(raw_val, bool):
            field_errors[fpath] = f"Field '{fpath}' must be an integer."
            return False, None, False
        if fspec.get("strictlyPositive", False) and raw_val <= 0:
            field_errors[fpath] = f"Field '{fpath}' ({raw_val}) must be strictly positive (> 0)."
            return False, None, False
        fmin = fspec.get("min")
        fmax = fspec.get("max")
        if fmin is not None and raw_val < int(fmin):
            field_errors[fpath] = f"Field '{fpath}' ({raw_val}) must be >= {fmin}."
            return False, None, False
        if fmax is not None and raw_val > int(fmax):
            field_errors[fpath] = f"Field '{fpath}' ({raw_val}) must be <= {fmax}."
            return False, None, False
        ival = int(raw_val)
        changed = not (
            isinstance(existing_val, int) and not isinstance(existing_val, bool) and ival == existing_val
        )
        return True, ival, changed

    field_errors[fpath] = f"Field type '{ftype}' is not editable."
    return False, None, False


def normalize_and_apply_configuration_patch(
    live_model: ModelDefinition,
    schema: Dict[str, Any],
    raw_changes: Any,
    registry: PluginRegistry,
    *,
    require_non_empty: bool = False,
) -> Tuple[ModelDefinition, Dict[str, Any], int, List[Dict[str, Any]]]:
    """Validate and apply strictly allow-listed configuration edits to an in-memory ModelDefinition clone.

    Supports both `anatomy.yaml` (numeric coefficients & derived expressions) and
    `profiles.yaml` (bounded numeric scalars & indexed station fields) declared by
    the model's plugin schema.

    Returns ``(candidate_model, updates_by_file, changed_count, semantic_issues)``
    where ``updates_by_file`` contains ``{"anatomy.yaml": ..., "profiles.yaml": ...}``.
    """
    if not isinstance(raw_changes, dict):
        raise InvalidDraftMetadataError(
            "'changes' must be a JSON object mapping section names to field updates.",
            code="invalid_configuration_patch",
        )
    if require_non_empty and not raw_changes:
        raise InvalidDraftMetadataError(
            "Configuration update requires a non-empty 'changes' object.",
            field_errors={"changes": "At least one editable configuration field must be provided."},
            code="invalid_configuration_patch",
        )

    if not schema.get("editable", False):
        raise InvalidDraftMetadataError(
            f"Model family '{live_model.plugin}' does not declare editable configuration sections.",
            code="configuration_not_editable",
        )

    editable_sections, readonly_sections, namespace_prefixes = _index_plugin_configuration_schema(schema)
    flattened_sections = _flatten_configuration_changes(
        raw_changes, editable_sections, readonly_sections, namespace_prefixes
    )
    if require_non_empty and not flattened_sections:
        raise InvalidDraftMetadataError(
            "Configuration update requires at least one editable configuration field.",
            field_errors={"changes": "At least one editable configuration field must be provided."},
            code="invalid_configuration_patch",
        )

    field_errors: Dict[str, str] = {}
    has_readonly_violation = False
    has_invalid_station_index = False
    total_fields = 0
    changed_count = 0
    seen_canonical_sections: set[str] = set()
    anatomy_updates_by_section_key: Dict[str, Dict[str, Any]] = {}
    profile_updates_by_path: Dict[str, Dict[str, Any]] = {}

    candidate_anatomy = copy.deepcopy(live_model.anatomy)
    if not isinstance(candidate_anatomy, dict):
        candidate_anatomy = {}
    candidate_profiles = copy.deepcopy(live_model.profiles)
    if not isinstance(candidate_profiles, dict):
        candidate_profiles = {}

    for raw_sec_key, raw_sec_patch in flattened_sections:
        if raw_sec_key in readonly_sections:
            has_readonly_violation = True
            reason = readonly_sections[raw_sec_key].get(
                "readOnlyReason", "This configuration section is read-only."
            )
            field_errors[raw_sec_key] = str(reason)
            continue

        sec_spec = editable_sections.get(raw_sec_key)
        if sec_spec is None:
            field_errors[raw_sec_key] = f"Unknown or unsupported configuration section '{raw_sec_key}'."
            continue

        target_file = str(sec_spec.get("targetFile", ""))
        if target_file not in ("anatomy.yaml", "profiles.yaml"):
            has_readonly_violation = True
            field_errors[raw_sec_key] = (
                f"Section '{raw_sec_key}' targets '{target_file}', which is read-only."
            )
            continue

        sec_id = str(sec_spec["id"])
        section_key = str(sec_spec["sectionKey"])
        if sec_id in seen_canonical_sections:
            raise InvalidDraftMetadataError(
                f"Duplicate configuration section '{sec_id}' in patch.",
                code="invalid_configuration_patch",
            )
        seen_canonical_sections.add(sec_id)

        if not isinstance(raw_sec_patch, dict):
            field_errors[sec_id] = f"Section patch for '{sec_id}' must be an object."
            continue

        if require_non_empty and not raw_sec_patch:
            field_errors[sec_id] = f"Section patch for '{sec_id}' must contain at least one field."
            continue

        if target_file == "profiles.yaml":
            profile_path = str(sec_spec.get("profilePath", section_key))
            target_section = _resolve_nested_dict_mut(candidate_profiles, profile_path)
            if target_section is None:
                field_errors[sec_id] = f"Model is missing profile section '{sec_id}'."
                continue

            # Index section-level fields (stationIndex is None) and station fields by (stationIndex, key)
            scalar_specs: Dict[str, Dict[str, Any]] = {}
            station_specs: Dict[Tuple[int, str], Dict[str, Any]] = {}
            for f in sec_spec.get("fields", []):
                if not isinstance(f, dict) or not isinstance(f.get("key"), str):
                    continue
                st_idx = f.get("stationIndex")
                if st_idx is None:
                    scalar_specs[f["key"]] = f
                else:
                    station_specs[(int(st_idx), f["key"])] = f

            sec_scalar_updates: Dict[str, Any] = {}
            sec_station_updates: Dict[int, Dict[str, Any]] = {}

            for raw_fkey, raw_val in raw_sec_patch.items():
                if raw_fkey == "stations":
                    if not isinstance(raw_val, dict):
                        field_errors[f"{sec_id}.stations"] = (
                            "Station updates must be an object mapping station indices to field patches; "
                            "adding, removing, or reordering stations is not allowed."
                        )
                        continue
                    if require_non_empty and not raw_val:
                        field_errors[f"{sec_id}.stations"] = (
                            f"Station patch for '{sec_id}.stations' must contain at least one station index."
                        )
                        continue
                    raw_stations_list = target_section.get("stations")
                    if not isinstance(raw_stations_list, list):
                        field_errors[f"{sec_id}.stations"] = (
                            f"Profile section '{sec_id}' does not contain a stations list."
                        )
                        continue
                    expected_st_count = sec_spec.get("stationCount")
                    max_count = (
                        int(expected_st_count)
                        if isinstance(expected_st_count, int)
                        else len(raw_stations_list)
                    )

                    for raw_idx_key, raw_st_patch in raw_val.items():
                        st_idx = _parse_strict_station_index_key(raw_idx_key)
                        if st_idx is None or st_idx < 0 or st_idx >= max_count or st_idx >= len(raw_stations_list):
                            has_invalid_station_index = True
                            field_errors[f"{sec_id}.stations.{raw_idx_key}"] = (
                                f"Invalid station index '{raw_idx_key}' for '{sec_id}' "
                                f"(valid range: 0..{max(0, max_count - 1)})."
                            )
                            continue
                        if not isinstance(raw_st_patch, dict):
                            field_errors[f"{sec_id}.stations.{st_idx}"] = (
                                f"Station patch at '{sec_id}.stations.{st_idx}' must be an object."
                            )
                            continue
                        if require_non_empty and not raw_st_patch:
                            field_errors[f"{sec_id}.stations.{st_idx}"] = (
                                f"Station patch at '{sec_id}.stations.{st_idx}' cannot be empty."
                            )
                            continue

                        total_fields += len(raw_st_patch)
                        if total_fields > _MAX_PATCH_FIELDS:
                            raise InvalidDraftMetadataError(
                                f"Configuration patch exceeds maximum field limit ({_MAX_PATCH_FIELDS}).",
                                code="patch_too_large",
                            )

                        target_station = raw_stations_list[st_idx]
                        if not isinstance(target_station, dict):
                            field_errors[f"{sec_id}.stations.{st_idx}"] = (
                                f"Station {st_idx} in '{sec_id}' is not a valid mapping."
                            )
                            continue

                        st_field_updates: Dict[str, Any] = {}
                        for st_fkey, st_fval in raw_st_patch.items():
                            if not _is_safe_config_key(st_fkey):
                                field_errors[f"{sec_id}.stations.{st_idx}.{st_fkey}"] = (
                                    "Invalid station field identifier."
                                )
                                continue
                            fpath = f"{sec_id}.stations.{st_idx}.{st_fkey}"
                            fspec = station_specs.get((st_idx, st_fkey))
                            if fspec is None:
                                field_errors[fpath] = (
                                    f"Unknown or unsupported station field '{fpath}'."
                                )
                                continue
                            if not fspec.get("editable", False):
                                has_readonly_violation = True
                                reason = fspec.get(
                                    "readOnlyReason", f"Station field '{fpath}' is read-only."
                                )
                                field_errors[fpath] = str(reason)
                                continue
                            if st_fkey not in target_station:
                                field_errors[fpath] = (
                                    f"Station field '{fpath}' does not exist in this draft; adding new fields is not supported."
                                )
                                continue

                            ok, coerced, changed = _apply_numeric_field_value(
                                fspec, fpath, st_fval, target_station[st_fkey], field_errors
                            )
                            if ok:
                                target_station[st_fkey] = coerced
                                if changed:
                                    changed_count += 1
                                    st_field_updates[st_fkey] = coerced

                        if st_field_updates:
                            sec_station_updates[st_idx] = st_field_updates
                    continue

                if not _is_safe_config_key(raw_fkey):
                    field_errors[f"{sec_id}.{raw_fkey}"] = "Invalid profile field identifier."
                    continue

                total_fields += 1
                if total_fields > _MAX_PATCH_FIELDS:
                    raise InvalidDraftMetadataError(
                        f"Configuration patch exceeds maximum field limit ({_MAX_PATCH_FIELDS}).",
                        code="patch_too_large",
                    )

                fpath = f"{sec_id}.{raw_fkey}"
                fspec = scalar_specs.get(raw_fkey)
                if fspec is None:
                    field_errors[fpath] = f"Unknown or unsupported profile field '{fpath}'."
                    continue
                if not fspec.get("editable", False):
                    has_readonly_violation = True
                    reason = fspec.get("readOnlyReason", f"Profile field '{fpath}' is read-only.")
                    field_errors[fpath] = str(reason)
                    continue
                if raw_fkey not in target_section:
                    field_errors[fpath] = (
                        f"Profile field '{fpath}' does not exist in this draft; adding new fields is not supported."
                    )
                    continue

                ok, coerced, changed = _apply_numeric_field_value(
                    fspec, fpath, raw_val, target_section[raw_fkey], field_errors
                )
                if ok:
                    target_section[raw_fkey] = coerced
                    if changed:
                        changed_count += 1
                        sec_scalar_updates[raw_fkey] = coerced

            if sec_scalar_updates or sec_station_updates:
                profile_updates_by_path[profile_path] = {
                    "scalars": sec_scalar_updates,
                    "stations": sec_station_updates,
                }
            continue

        # Target file: anatomy.yaml (numeric coefficients & derived metric expressions)
        total_fields += len(raw_sec_patch)
        if total_fields > _MAX_PATCH_FIELDS:
            raise InvalidDraftMetadataError(
                f"Configuration patch exceeds maximum field limit ({_MAX_PATCH_FIELDS}).",
                code="patch_too_large",
            )

        fields_by_key = {
            f["key"]: f
            for f in sec_spec.get("fields", [])
            if isinstance(f, dict) and isinstance(f.get("key"), str)
        }
        target_section = candidate_anatomy.get(section_key)
        if not isinstance(target_section, dict):
            field_errors[sec_id] = f"Model is missing configuration section '{sec_id}'."
            continue

        sec_updates: Dict[str, Any] = {}
        for raw_fkey, raw_val in raw_sec_patch.items():
            if not _is_safe_config_key(raw_fkey):
                field_errors[f"{sec_id}.{raw_fkey}"] = "Invalid configuration field identifier."
                continue

            fpath = f"{sec_id}.{raw_fkey}"
            fspec = fields_by_key.get(raw_fkey)
            if fspec is None:
                field_errors[fpath] = f"Unknown or unsupported configuration field '{fpath}'."
                continue
            if not fspec.get("editable", False):
                has_readonly_violation = True
                reason = fspec.get("readOnlyReason", f"Field '{fpath}' is read-only.")
                field_errors[fpath] = str(reason)
                continue
            if raw_fkey not in target_section:
                field_errors[fpath] = (
                    f"Field '{fpath}' does not exist in this draft; adding new fields is not supported."
                )
                continue

            ftype = fspec.get("type", "float")
            existing_val = target_section[raw_fkey]
            if ftype in ("float", "integer"):
                ok, coerced, changed = _apply_numeric_field_value(
                    fspec, fpath, raw_val, existing_val, field_errors
                )
                if ok:
                    target_section[raw_fkey] = coerced
                    if changed:
                        changed_count += 1
                        sec_updates[raw_fkey] = coerced
            elif ftype == "expression":
                if not isinstance(raw_val, str):
                    field_errors[fpath] = f"Expression '{fpath}' must be a non-empty formula string."
                    continue
                cleaned_expr = raw_val.strip()
                if not cleaned_expr:
                    field_errors[fpath] = f"Expression '{fpath}' cannot be empty."
                    continue
                existing_expr = (
                    existing_val.strip()
                    if isinstance(existing_val, str)
                    else repr(float(existing_val))
                    if isinstance(existing_val, (int, float)) and not isinstance(existing_val, bool)
                    else str(existing_val)
                )
                target_section[raw_fkey] = cleaned_expr
                if cleaned_expr != existing_expr:
                    changed_count += 1
                    sec_updates[raw_fkey] = cleaned_expr
            else:
                field_errors[fpath] = f"Field type '{ftype}' is not editable."

        if sec_updates:
            anatomy_updates_by_section_key[section_key] = sec_updates

    if field_errors:
        first_msg = next(iter(field_errors.values()))
        err_code = (
            "read_only_field"
            if has_readonly_violation
            else "invalid_station_index"
            if has_invalid_station_index
            else "invalid_configuration_patch"
        )
        raise InvalidDraftMetadataError(
            first_msg,
            field_errors=field_errors,
            code=err_code,
        )

    candidate_model = dataclasses.replace(
        live_model,
        anatomy=candidate_anatomy,
        profiles=candidate_profiles,
    )
    object.__setattr__(
        candidate_model,
        "geometry_config_revision",
        compute_geometry_config_revision(candidate_model),
    )

    family_plugin = registry.get_family(candidate_model.plugin)
    semantic_issues = family_plugin.validate_configuration(candidate_model)
    semantic_errors = [i for i in semantic_issues if i.get("severity") == "error"]
    if semantic_errors:
        sem_field_errors = {
            str(i.get("path", "configuration")): str(i.get("message", "Invalid configuration."))
            for i in semantic_errors
        }
        raise InvalidDraftMetadataError(
            str(semantic_errors[0].get("message", "Candidate configuration failed validation.")),
            field_errors=sem_field_errors,
            code="configuration_validation_failed",
        )

    # Tier B hardened derived metric expression AST, required-output, & boundary validation
    try:
        validate_model_expressions(candidate_model, registry=registry)
    except SchemaValidationError as exc:
        expr_cause = exc.__cause__ if isinstance(exc.__cause__, ExpressionError) else None
        err_msg = str(expr_cause) if expr_cause is not None else str(exc)
        expr_field_errors: Dict[str, str] = {}
        if expr_cause is not None and expr_cause.section and expr_cause.metric:
            expr_field_errors[f"anatomy.{expr_cause.section}.{expr_cause.metric}"] = err_msg
        elif expr_cause is not None and expr_cause.section:
            expr_field_errors[f"anatomy.{expr_cause.section}"] = err_msg
        raise InvalidDraftMetadataError(
            err_msg,
            field_errors=expr_field_errors,
            code="expression_validation_failed",
        ) from exc

    updates_by_file: Dict[str, Any] = {
        "anatomy.yaml": anatomy_updates_by_section_key,
        "profiles.yaml": profile_updates_by_path,
    }
    return candidate_model, updates_by_file, changed_count, semantic_issues


def run_isolated_geometry_validation(
    live_model: ModelDefinition,
    candidate_model: ModelDefinition,
    registry: PluginRegistry,
    *,
    enabled_components: Tuple[str, ...],
    include_body: bool,
    semantic_issues: List[Dict[str, Any]],
    expected_model_revision: str,
    request_seq: Any = None,
) -> Tuple[AssemblyResult, Dict[str, Any]]:
    """Generate temporary low-resolution geometry with zero shared caching and run Tier C validation."""
    preview_res = _select_preview_resolution(candidate_model)
    mat_defaults = (
        candidate_model.materials.get("defaults", {})
        if isinstance(candidate_model.materials, dict)
        else {}
    )
    raw_lip_int = mat_defaults.get("lipIntensity", 0.72)
    lip_intensity = (
        float(raw_lip_int)
        if isinstance(raw_lip_int, (int, float)) and not isinstance(raw_lip_int, bool)
        else 0.72
    )
    options = GenerationOptions(
        resolution=preview_res,
        enabled_components=enabled_components,
        include_body=include_body,
        skin_tone_hex=sanitize_hex_color(mat_defaults.get("skinTone"), "#dfae8e"),
        lip_color_hex=sanitize_hex_color(mat_defaults.get("lipColor"), "#b66c65"),
        lip_intensity=lip_intensity,
    )

    live_rev = live_model.model_revision or ""
    base_geom_rev = live_model.geometry_config_revision or compute_geometry_config_revision(live_model)
    cand_geom_rev = (
        candidate_model.geometry_config_revision
        or compute_geometry_config_revision(candidate_model)
    )

    # Strictly isolated, non-caching CompositionEngine & bypassed metric graph cache —
    # zero shared LRU or CompiledMetricGraph cache pollution
    isolated_engine = CompositionEngine(registry, max_cache_entries=0)
    try:
        with isolated_metric_graph_evaluation():
            assembly = isolated_engine.generate(
                candidate_model,
                candidate_model.default_values(),
                options,
                use_cache=False,
            )
    except (MeshValidationError, AttachmentError) as exc:
        err_code = (
            "attachment_validation_failed"
            if isinstance(exc, AttachmentError)
            else "mesh_validation_failed"
        )
        validation_json = {
            "valid": False,
            "errors": [
                {
                    "severity": "error",
                    "code": err_code,
                    "message": str(exc),
                }
            ],
            "warnings": [i for i in semantic_issues if i.get("severity") == "warning"],
            "info": [i for i in semantic_issues if i.get("severity") == "info"],
            "summary": {
                "resolution": preview_res,
                "componentCount": 0,
                "meshCount": 0,
                "vertexCount": 0,
                "triangleCount": 0,
                "errorCount": 1,
                "warningCount": sum(1 for i in semantic_issues if i.get("severity") == "warning"),
                "infoCount": sum(1 for i in semantic_issues if i.get("severity") == "info"),
            },
        }
        raise PreviewGeometryValidationError(
            str(exc),
            validation=validation_json,
            model_id=live_model.model_id,
            draft_id=live_model.draft_id,
            expected_model_revision=expected_model_revision.strip(),
            model_revision=live_rev,
            base_geometry_config_revision=base_geom_rev,
            candidate_geometry_config_revision=cand_geom_rev,
            request_seq=request_seq,
        ) from exc

    geom_report = validate_assembly_geometry(
        candidate_model,
        assembly,
        registry=registry,
    )
    for sem_issue in semantic_issues:
        geom_report.add_issue(sem_issue)

    validation_json = geom_report.to_json()
    if not geom_report.valid:
        first_err = geom_report.errors[0].get(
            "message", "Generated geometry failed safety validation."
        )
        raise PreviewGeometryValidationError(
            str(first_err),
            validation=validation_json,
            model_id=live_model.model_id,
            draft_id=live_model.draft_id,
            expected_model_revision=expected_model_revision.strip(),
            model_revision=live_rev,
            base_geometry_config_revision=base_geom_rev,
            candidate_geometry_config_revision=cand_geom_rev,
            request_seq=request_seq,
        )

    return assembly, validation_json


def apply_configuration_updates_to_yaml(
    original_yaml_text: str,
    updates_by_section_key: Mapping[str, Mapping[str, Any]],
) -> str:
    """Update only validated existing keys in `anatomy.yaml`, preserving all unrelated sections and ordering."""
    parsed = load_yaml_string(original_yaml_text, source="anatomy.yaml")
    if not isinstance(parsed, dict):
        raise ValueError("anatomy.yaml must be a YAML mapping.")

    for section_key, field_updates in updates_by_section_key.items():
        section = parsed.get(section_key)
        if not isinstance(section, dict):
            raise KeyError(f"Missing configuration section '{section_key}' in anatomy.yaml.")
        for field_key, new_val in field_updates.items():
            if field_key not in section:
                raise KeyError(
                    f"Missing configuration field '{section_key}.{field_key}' in anatomy.yaml."
                )
            section[field_key] = new_val

    return dump_yaml(parsed)


def apply_profile_updates_to_yaml(
    original_yaml_text: str,
    profile_updates_by_path: Mapping[str, Mapping[str, Any]],
) -> str:
    """Update only validated existing numeric scalars and indexed station fields in `profiles.yaml`.

    Strictly preserves station count, station order, immutable structural keys,
    symbolic landmarks, multiplier tags, digit structures, and all unrelated fields.
    """
    parsed = load_yaml_string(original_yaml_text, source="profiles.yaml")
    if not isinstance(parsed, dict):
        raise ValueError("profiles.yaml must be a YAML mapping.")

    for profile_path, sec_update in profile_updates_by_path.items():
        section = _resolve_nested_dict_mut(parsed, profile_path)
        if section is None:
            raise KeyError(f"Missing profile section '{profile_path}' in profiles.yaml.")

        scalar_updates = sec_update.get("scalars", {})
        for field_key, new_val in scalar_updates.items():
            if field_key not in section:
                raise KeyError(
                    f"Missing profile field '{profile_path}.{field_key}' in profiles.yaml."
                )
            section[field_key] = new_val

        station_updates = sec_update.get("stations", {})
        if station_updates:
            stations = section.get("stations")
            if not isinstance(stations, list):
                raise KeyError(f"Missing stations list at '{profile_path}.stations' in profiles.yaml.")
            for st_idx, st_fields in station_updates.items():
                idx = int(st_idx)
                if idx < 0 or idx >= len(stations) or not isinstance(stations[idx], dict):
                    raise IndexError(
                        f"Station index {idx} out of range for '{profile_path}.stations'."
                    )
                target_st = stations[idx]
                for fkey, fval in st_fields.items():
                    if fkey not in target_st:
                        raise KeyError(
                            f"Missing station field '{profile_path}.stations[{idx}].{fkey}' in profiles.yaml."
                        )
                    target_st[fkey] = fval

    return dump_yaml(parsed)


class ConfigurationPreviewService:
    """Strictly read-only, model-independent configuration preview orchestrator."""

    def __init__(
        self,
        model_service: ModelService,
        registry: PluginRegistry,
    ) -> None:
        self._models = model_service
        self._registry = registry

    def _resolve_preview_components(
        self,
        model: ModelDefinition,
        payload: Dict[str, Any],
    ) -> Tuple[Tuple[str, ...], bool]:
        req_comps = payload.get("components")
        if req_comps is not None:
            if not isinstance(req_comps, list) or not req_comps or not all(
                isinstance(c, str) and c.strip() for c in req_comps
            ):
                raise InvalidDraftMetadataError(
                    "'components' must be a non-empty list of component IDs.",
                    code="invalid_components",
                )
            requested = [c.strip() for c in req_comps]
            unknown = [c for c in requested if c not in model.components]
            if unknown:
                raise InvalidDraftMetadataError(
                    f"Unknown component ID(s): {', '.join(unknown)}.",
                    code="invalid_components",
                )
            enabled = tuple(dict.fromkeys(requested))
            return enabled, "body" in enabled

        raw_include_body = payload.get("includeBody")
        if raw_include_body is not None and not isinstance(raw_include_body, bool):
            raise InvalidDraftMetadataError(
                "'includeBody' must be a boolean when provided.",
                code="invalid_request",
            )
        # Default to all declared components so cross-component attachments (e.g., head+body) are validated.
        if raw_include_body is False:
            non_body = tuple(cid for cid in model.components.keys() if cid != "body")
            if non_body:
                return non_body, False
        all_comps = tuple(model.components.keys())
        return all_comps, "body" in all_comps

    def _apply_and_validate_candidate_patch(
        self,
        live_model: ModelDefinition,
        schema: Dict[str, Any],
        raw_changes: Any,
    ) -> Tuple[ModelDefinition, List[Dict[str, Any]]]:
        """Apply strictly allow-listed configuration patch to an in-memory ModelDefinition clone."""
        candidate_model, _, _, semantic_issues = normalize_and_apply_configuration_patch(
            live_model,
            schema,
            raw_changes,
            self._registry,
            require_non_empty=False,
        )
        return candidate_model, semantic_issues

    def preview_configuration(
        self,
        model_id: str,
        payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Validate and generate an isolated, non-caching low-resolution configuration preview."""
        if not isinstance(payload, dict):
            raise InvalidDraftMetadataError("Request body must be a JSON object.", code="invalid_request")

        request_seq = _validate_request_seq(payload.get("requestSeq"))

        # Load current model strictly read-only
        live_model = self._models.get_model(model_id)
        if live_model.origin != ORIGIN_USER_DEFINED or live_model.status != "draft":
            raise ReadOnlyModelError(
                f"Model '{model_id}' is read-only ({live_model.origin}/{live_model.status}). "
                "Configuration preview is only supported for editable user-defined drafts."
            )

        expected_rev_raw = payload.get("expectedModelRevision")
        try:
            expected_rev = validate_revision_token(expected_rev_raw, "expectedModelRevision")
        except DraftStorageError as exc:
            raise InvalidDraftMetadataError(
                str(exc),
                field_errors={"expectedModelRevision": str(exc)},
                code="invalid_revision",
            ) from exc

        live_rev = live_model.model_revision or ""
        if not live_rev or not hmac.compare_digest(expected_rev, live_rev):
            live_schema: Optional[Dict[str, Any]] = None
            try:
                live_schema = self._registry.get_family(live_model.plugin).get_configuration_schema(live_model)
            except Exception:
                live_schema = None
            raise RevisionConflictError(
                "Draft was modified since you loaded it. Reload the latest draft before previewing.",
                current_revision=live_model.manifest_revision or live_model.revision or "",
                current_metadata=live_model.to_summary_json(),
                current_manifest_revision=live_model.manifest_revision or live_model.revision,
                current_model_revision=live_rev or None,
                current_configuration_schema=live_schema,
            )

        family_plugin = self._registry.get_family(live_model.plugin)
        schema = family_plugin.get_configuration_schema(live_model)
        raw_changes = payload.get("changes")
        if raw_changes is None:
            raise InvalidDraftMetadataError(
                "'changes' object is required for configuration preview.",
                field_errors={"changes": "'changes' object is required."},
                code="invalid_configuration_patch",
            )

        candidate_model, semantic_issues = self._apply_and_validate_candidate_patch(
            live_model, schema, raw_changes
        )

        enabled_components, include_body = self._resolve_preview_components(candidate_model, payload)
        base_geom_rev = live_model.geometry_config_revision or compute_geometry_config_revision(live_model)
        cand_geom_rev = (
            candidate_model.geometry_config_revision
            or compute_geometry_config_revision(candidate_model)
        )

        assembly, validation_json = run_isolated_geometry_validation(
            live_model,
            candidate_model,
            self._registry,
            enabled_components=enabled_components,
            include_body=include_body,
            semantic_issues=semantic_issues,
            expected_model_revision=expected_rev,
            request_seq=request_seq,
        )

        preview_payload = _format_assembly_payload(assembly, include_body=include_body)
        return {
            "readOnlyPreview": True,
            "modelId": live_model.model_id,
            "draftId": live_model.draft_id,
            "expectedModelRevision": expected_rev.strip(),
            "modelRevision": live_rev,
            "baseGeometryConfigRevision": base_geom_rev,
            "candidateGeometryConfigRevision": cand_geom_rev,
            "requestSeq": request_seq,
            "valid": True,
            "validation": validation_json,
            "preview": preview_payload,
        }
