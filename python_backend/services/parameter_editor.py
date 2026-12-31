"""Validation and YAML-preserving parameter definition editing for user-defined drafts (ANAT-224B).

All persistence routes strictly through ``DraftService.update_draft_files()`` so
parameter updates inherit model-wide optimistic concurrency, unified locking,
atomic snapshot commits, full pre-commit validation, rollback, and surgical
per-model cache invalidation.
"""

from __future__ import annotations

import copy
import math
import re
from typing import Any, Dict, FrozenSet, List, Mapping, Optional, Set, Tuple

from ..core.serialization.yaml_loader import YAMLLoadError, dump_yaml, load_yaml_string
from ..models.draft_storage import (
    MAX_DRAFT_DESCRIPTION_LENGTH,
    MAX_DRAFT_NAME_LENGTH,
    DraftStorageError,
    UnsafeIdentifierError,
    validate_metadata_description,
)
from ..schemas.model_schema import ModelDefinition
from ..schemas.parameter_schema import ParameterDefinition, SchemaValidationError

MAX_PARAM_LABEL_LENGTH = MAX_DRAFT_NAME_LENGTH  # 80
MAX_PARAM_DESCRIPTION_LENGTH = MAX_DRAFT_DESCRIPTION_LENGTH  # 500
MAX_PARAM_STRING_DEFAULT_LENGTH = 128
MAX_PARAM_ORDER = 10_000

_PARAM_ID_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")

COMMON_EDITABLE_FIELDS: FrozenSet[str] = frozenset({"label", "description", "category", "order"})
NUMERIC_BOUND_FIELDS: FrozenSet[str] = frozenset({"min", "max", "step"})

EDITABLE_FIELDS_BY_TYPE: Dict[str, FrozenSet[str]] = {
    "float": COMMON_EDITABLE_FIELDS | NUMERIC_BOUND_FIELDS | {"default"},
    "integer": COMMON_EDITABLE_FIELDS | NUMERIC_BOUND_FIELDS | {"default"},
    "boolean": COMMON_EDITABLE_FIELDS | {"default"},
    "enum": COMMON_EDITABLE_FIELDS | {"default"},
    "color": COMMON_EDITABLE_FIELDS | {"default"},
    "vector": COMMON_EDITABLE_FIELDS | NUMERIC_BOUND_FIELDS | {"default"},
    "string": COMMON_EDITABLE_FIELDS | {"default"},
}

ALL_EDITABLE_PARAMETER_FIELDS: FrozenSet[str] = (
    COMMON_EDITABLE_FIELDS | NUMERIC_BOUND_FIELDS | {"default"}
)

IMMUTABLE_PARAMETER_FIELDS: FrozenSet[str] = frozenset(
    {
        "id",
        "key",
        "type",
        "scope",
        "group",
        "component",
        "affectsComponents",
        "vectorSize",
        "options",
        "dependencies",
        "visibleWhen",
        "randomize",
        "unit",
        "advanced",
        "leftLabel",
        "rightLabel",
        "bindingStatus",
        "deprecated",
        "replacementParameter",
    }
)


def validate_parameter_identifier(raw_id: Any) -> str:
    """Validate a parameter identifier from a URL path segment."""
    if not isinstance(raw_id, str) or not raw_id or not _PARAM_ID_RE.match(raw_id) or not raw_id.isidentifier():
        raise UnsafeIdentifierError(f"Invalid parameter identifier {raw_id!r}.")
    return raw_id


def _validate_param_label(raw: Any) -> str:
    if not isinstance(raw, str):
        raise ValueError("Parameter label is required and must be a string.")
    cleaned = raw.strip()
    if not cleaned:
        raise ValueError("Parameter label cannot be empty.")
    if len(cleaned) > MAX_PARAM_LABEL_LENGTH:
        raise ValueError(f"Parameter label must be at most {MAX_PARAM_LABEL_LENGTH} characters.")
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cleaned):
        raise ValueError("Parameter label cannot contain control characters or line breaks.")
    return cleaned


def _validate_param_description(raw: Any) -> str:
    try:
        return validate_metadata_description(raw)
    except DraftStorageError as exc:
        raise ValueError(str(exc)) from exc


def _validate_param_order(raw: Any) -> int:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError("Display order must be a non-negative integer.")
    fval = float(raw)
    if not math.isfinite(fval) or not fval.is_integer():
        raise ValueError("Display order must be a finite integer.")
    ival = int(fval)
    if ival < 0 or ival > MAX_PARAM_ORDER:
        raise ValueError(f"Display order must be between 0 and {MAX_PARAM_ORDER}.")
    return ival


def _validate_optional_bound(
    raw: Any,
    *,
    field_name: str,
    require_integer: bool,
) -> Optional[float | int]:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError(
            f"{field_name.capitalize()} value must be a finite {'integer' if require_integer else 'number'}."
        )
    fval = float(raw)
    if not math.isfinite(fval):
        raise ValueError(f"{field_name.capitalize()} value must be finite.")
    if require_integer:
        if not fval.is_integer():
            raise ValueError(f"{field_name.capitalize()} value must be an integer.")
        return int(fval)
    return fval


def _validate_optional_step(
    raw: Any,
    *,
    require_integer: bool,
) -> Optional[float | int]:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise ValueError(
            f"Step must be a positive {'integer' if require_integer else 'number'}."
        )
    fval = float(raw)
    if not math.isfinite(fval) or fval <= 0:
        raise ValueError("Step must be a finite number greater than 0.")
    if require_integer:
        if not fval.is_integer():
            raise ValueError("Step must be a positive integer.")
        return int(fval)
    return fval


def check_allowed_parameter_change_keys(
    existing: ParameterDefinition,
    changes: Mapping[str, Any],
) -> Optional[str]:
    """Return an error string if `changes` contains immutable or unsupported keys."""
    allowed_for_type = EDITABLE_FIELDS_BY_TYPE.get(existing.type, COMMON_EDITABLE_FIELDS)
    disallowed = sorted(k for k in changes.keys() if k not in allowed_for_type)
    if not disallowed:
        return None

    immutable_hits = [k for k in disallowed if k in IMMUTABLE_PARAMETER_FIELDS]
    if immutable_hits:
        return (
            f"Immutable parameter field(s) cannot be modified: {', '.join(immutable_hits)}."
        )

    unsupported_for_type = [k for k in disallowed if k in ALL_EDITABLE_PARAMETER_FIELDS]
    if unsupported_for_type:
        return (
            f"Field(s) {', '.join(unsupported_for_type)} are not editable for parameter type '{existing.type}'."
        )

    return f"Unsupported parameter field(s): {', '.join(disallowed)}."


def validate_parameter_changes(
    model: ModelDefinition,
    existing: ParameterDefinition,
    changes: Mapping[str, Any],
) -> Tuple[Dict[str, Any], Dict[str, str]]:
    """Strictly validate incoming editable parameter changes without silently clamping.

    Returns ``(normalized_changes, field_errors)``.
    """
    normalized: Dict[str, Any] = {}
    field_errors: Dict[str, str] = {}

    category_ids: Set[str] = {c.id for c in model.categories}

    if "label" in changes:
        try:
            normalized["label"] = _validate_param_label(changes["label"])
        except ValueError as exc:
            field_errors["label"] = str(exc)

    if "description" in changes:
        try:
            normalized["description"] = _validate_param_description(changes["description"])
        except ValueError as exc:
            field_errors["description"] = str(exc)

    if "category" in changes:
        raw_cat = changes["category"]
        if not isinstance(raw_cat, str) or not raw_cat.strip():
            field_errors["category"] = "Category is required."
        else:
            cat_id = raw_cat.strip()
            if category_ids and cat_id not in category_ids:
                field_errors["category"] = f"Unknown category '{cat_id}'."
            else:
                normalized["category"] = cat_id

    if "order" in changes:
        try:
            normalized["order"] = _validate_param_order(changes["order"])
        except ValueError as exc:
            field_errors["order"] = str(exc)

    ptype = existing.type
    if ptype in ("float", "integer", "vector"):
        req_int = ptype == "integer"

        next_min: Optional[float | int] = (
            int(existing.min_value) if req_int and existing.min_value is not None else existing.min_value
        )
        next_max: Optional[float | int] = (
            int(existing.max_value) if req_int and existing.max_value is not None else existing.max_value
        )

        if "min" in changes:
            try:
                next_min = _validate_optional_bound(
                    changes["min"], field_name="minimum", require_integer=req_int
                )
                normalized["min"] = next_min
            except ValueError as exc:
                field_errors["min"] = str(exc)

        if "max" in changes:
            try:
                next_max = _validate_optional_bound(
                    changes["max"], field_name="maximum", require_integer=req_int
                )
                normalized["max"] = next_max
            except ValueError as exc:
                field_errors["max"] = str(exc)

        if "step" in changes:
            try:
                normalized["step"] = _validate_optional_step(
                    changes["step"], require_integer=req_int
                )
            except ValueError as exc:
                field_errors["step"] = str(exc)

        if (
            "min" not in field_errors
            and "max" not in field_errors
            and next_min is not None
            and next_max is not None
            and next_min > next_max
        ):
            msg = f"Minimum ({next_min}) cannot exceed maximum ({next_max})."
            field_errors["min"] = msg
            field_errors["max"] = msg

        if ptype in ("float", "integer"):
            effective_default = existing.default
            if "default" in changes:
                raw_def = changes["default"]
                if isinstance(raw_def, bool) or not isinstance(raw_def, (int, float)):
                    field_errors["default"] = (
                        f"Default value must be a finite {'integer' if req_int else 'number'}."
                    )
                else:
                    fdef = float(raw_def)
                    if not math.isfinite(fdef):
                        field_errors["default"] = "Default value must be finite."
                    elif req_int and not fdef.is_integer():
                        field_errors["default"] = "Default value must be an integer."
                    else:
                        effective_default = int(fdef) if req_int else fdef
                        normalized["default"] = effective_default

            if "default" not in field_errors and "min" not in field_errors and "max" not in field_errors:
                f_eff = float(effective_default)
                if next_min is not None and f_eff < float(next_min):
                    field_errors["default"] = (
                        f"Default value ({effective_default}) cannot be less than minimum ({next_min})."
                    )
                elif next_max is not None and f_eff > float(next_max):
                    field_errors["default"] = (
                        f"Default value ({effective_default}) cannot exceed maximum ({next_max})."
                    )

        else:  # vector
            expected_len = existing.vector_size or (
                len(existing.default) if isinstance(existing.default, (list, tuple)) else 0
            )
            effective_vec: List[float] = (
                [float(v) for v in existing.default]
                if isinstance(existing.default, (list, tuple))
                else []
            )
            if "default" in changes:
                raw_vec = changes["default"]
                if not isinstance(raw_vec, list):
                    field_errors["default"] = f"Default value must be a list of {expected_len} numbers."
                elif len(raw_vec) != expected_len:
                    field_errors["default"] = (
                        f"Vector dimension cannot be changed (expected {expected_len} values, got {len(raw_vec)})."
                    )
                else:
                    parsed_vec: List[float] = []
                    vec_err: Optional[str] = None
                    for idx, item in enumerate(raw_vec):
                        if isinstance(item, bool) or not isinstance(item, (int, float)):
                            vec_err = f"Vector component [{idx}] must be a finite number."
                            break
                        fitem = float(item)
                        if not math.isfinite(fitem):
                            vec_err = f"Vector component [{idx}] must be finite."
                            break
                        parsed_vec.append(fitem)
                    if vec_err:
                        field_errors["default"] = vec_err
                    else:
                        effective_vec = parsed_vec
                        normalized["default"] = parsed_vec

            if "default" not in field_errors and "min" not in field_errors and "max" not in field_errors:
                for idx, fitem in enumerate(effective_vec):
                    if next_min is not None and fitem < float(next_min):
                        field_errors["default"] = (
                            f"Vector component [{idx}] ({fitem}) cannot be less than minimum ({next_min})."
                        )
                        break
                    if next_max is not None and fitem > float(next_max):
                        field_errors["default"] = (
                            f"Vector component [{idx}] ({fitem}) cannot exceed maximum ({next_max})."
                        )
                        break

    elif ptype == "boolean":
        if "default" in changes:
            raw_bool = changes["default"]
            if not isinstance(raw_bool, bool):
                field_errors["default"] = "Default value must be a boolean (true or false)."
            else:
                normalized["default"] = raw_bool

    elif ptype == "enum":
        if "default" in changes:
            raw_enum = changes["default"]
            allowed_vals = {opt["value"] for opt in existing.options}
            if not isinstance(raw_enum, str) or raw_enum not in allowed_vals:
                field_errors["default"] = (
                    f"Default value must match one of the existing options: {', '.join(sorted(allowed_vals))}."
                )
            else:
                normalized["default"] = raw_enum

    elif ptype == "color":
        if "default" in changes:
            raw_color = changes["default"]
            if not isinstance(raw_color, str) or not _HEX_COLOR_RE.match(raw_color.strip()):
                field_errors["default"] = "Default color must be a valid hex color (#RRGGBB)."
            else:
                normalized["default"] = raw_color.strip()

    elif ptype == "string":
        if "default" in changes:
            raw_str = changes["default"]
            if not isinstance(raw_str, str):
                field_errors["default"] = "Default value must be a string."
            elif len(raw_str) > MAX_PARAM_STRING_DEFAULT_LENGTH:
                field_errors["default"] = (
                    f"Default string must be at most {MAX_PARAM_STRING_DEFAULT_LENGTH} characters."
                )
            elif any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw_str):
                field_errors["default"] = "Default string cannot contain control characters or line breaks."
            else:
                normalized["default"] = raw_str

    return normalized, field_errors


def apply_parameter_changes_to_yaml(
    parameters_yaml_text: str,
    parameter_id: str,
    normalized_changes: Mapping[str, Any],
) -> str:
    """Apply validated changes to a single parameter entry while preserving all unrelated YAML data."""
    raw_doc = load_yaml_string(parameters_yaml_text, source="parameters.yaml")
    if not isinstance(raw_doc, dict):
        raise SchemaValidationError("Draft parameters.yaml must be a YAML mapping.")

    params_map = raw_doc.get("parameters")
    if not isinstance(params_map, dict) or parameter_id not in params_map:
        raise KeyError(parameter_id)

    param_entry = params_map[parameter_id]
    if not isinstance(param_entry, dict):
        raise SchemaValidationError(f"Parameter '{parameter_id}' must be a YAML mapping.")

    # Deep copy so nothing mutates shared structures and every unrelated field/parameter is preserved
    updated_doc = copy.deepcopy(raw_doc)
    target_spec = updated_doc["parameters"][parameter_id]

    for field_name, value in normalized_changes.items():
        if field_name in ("min", "max", "step"):
            if value is None:
                target_spec.pop(field_name, None)
            else:
                target_spec[field_name] = value
        elif field_name == "description":
            if value == "":
                target_spec.pop("description", None)
            else:
                target_spec["description"] = value
        else:
            target_spec[field_name] = value

    serialized = dump_yaml(updated_doc)
    # Round-trip verify syntax before passing into transaction staging
    reparsed = load_yaml_string(serialized, source="parameters.yaml")
    if not isinstance(reparsed, dict) or not isinstance(reparsed.get("parameters"), dict):
        raise YAMLLoadError("Serialized parameters.yaml failed round-trip verification.")
    return serialized
