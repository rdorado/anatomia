"""Validation and YAML-preserving parameter lifecycle editing for user-defined drafts (ANAT-224D.3B).

Supports transactional, reversible updates to parameter lifecycle metadata
(`deprecated` and `replacementParameter`) while strictly protecting all other
parameter fields, validating the complete replacement graph across the model,
detecting no-op updates, and preserving unrelated YAML content.
"""

from __future__ import annotations

import copy
from dataclasses import replace as dataclass_replace
from typing import Any, Dict, FrozenSet, Mapping, Optional, Tuple

from ..core.serialization.yaml_loader import YAMLLoadError, dump_yaml, load_yaml_string
from ..schemas.model_schema import ModelDefinition
from ..schemas.parameter_schema import (
    ParameterDefinition,
    SchemaValidationError,
    _PARAM_ID_RE,
    parse_parameter_definitions,
    validate_parameter_replacements,
)

ALLOWED_LIFECYCLE_CHANGE_KEYS: FrozenSet[str] = frozenset(
    {"deprecated", "replacementParameter"}
)


def check_allowed_lifecycle_change_keys(changes: Mapping[str, Any]) -> Optional[str]:
    """Return an error message if `changes` contains any non-lifecycle or unknown field."""
    disallowed = sorted(k for k in changes.keys() if k not in ALLOWED_LIFECYCLE_CHANGE_KEYS)
    if not disallowed:
        return None
    return (
        f"Immutable or unsupported lifecycle field(s) cannot be modified via lifecycle update: "
        f"{', '.join(disallowed)}. Only 'deprecated' and 'replacementParameter' are allowed."
    )


def _classify_replacement_validation_error(
    message: str,
) -> Tuple[str, str]:
    """Map a `SchemaValidationError` message from replacement graph validation to (code, field_key)."""
    lower = message.lower()
    if "cannot reference itself" in lower:
        return "replacement_self_reference", "replacementParameter"
    if "circular parameter replacement chain" in lower:
        return "replacement_cycle", "replacementParameter"
    if "invalid parameter replacement chain" in lower:
        return "invalid_replacement_chain", "deprecated" if "terminal target" in lower else "replacementParameter"
    if "unknown parameter" in lower:
        return "replacement_not_found", "replacementParameter"
    if (
        "incompatible replacementparameter" in lower
        or "mismatched dimension" in lower
        or "option value(s)" in lower
        or "compatibility" in lower
    ):
        return "incompatible_replacement", "replacementParameter"
    if "invalid replacementparameter identifier" in lower:
        return "invalid_replacement_identifier", "replacementParameter"
    if "unless deprecated is true" in lower:
        return "invalid_lifecycle_field", "replacementParameter"
    return "invalid_lifecycle_field", "replacementParameter"


def resolve_and_validate_lifecycle_changes(
    model: ModelDefinition,
    existing: ParameterDefinition,
    raw_changes: Mapping[str, Any],
) -> Tuple[bool, Optional[str], bool, Dict[str, str], Optional[str]]:
    """Resolve PATCH lifecycle semantics and validate against the complete model replacement graph.

    Explicit PATCH field semantics:
    - `deprecated`:
        - Omitted: retains `existing.deprecated`.
        - Present: must be a strict boolean (`True` or `False`).
    - `replacementParameter`:
        - Present as `None`: clears replacement to `None`.
        - Present as non-`None`: must be a valid parameter identifier, and resulting `deprecated`
          must be `True`.
        - Omitted:
            - When resulting `deprecated` is `True`: retains `existing.replacement_parameter`.
            - When resulting `deprecated` is `False` (reactivating): clears replacement to `None`
              so an active parameter is never left with a replacement reference.

    Returns ``(next_deprecated, next_replacement, is_noop, field_errors, error_code)``.
    """
    field_errors: Dict[str, str] = {}
    error_code: Optional[str] = None

    # 1. Resolve `deprecated`
    next_deprecated: bool = existing.deprecated
    if "deprecated" in raw_changes:
        raw_dep = raw_changes["deprecated"]
        if not isinstance(raw_dep, bool):
            field_errors["deprecated"] = (
                f"'deprecated' must be a strict boolean (got {type(raw_dep).__name__})."
            )
            error_code = "invalid_lifecycle_field"
        else:
            next_deprecated = raw_dep

    # 2. Resolve `replacementParameter`
    next_replacement: Optional[str] = existing.replacement_parameter
    replacement_explicit = "replacementParameter" in raw_changes
    if replacement_explicit:
        raw_rep = raw_changes["replacementParameter"]
        if raw_rep is None:
            next_replacement = None
        else:
            if (
                not isinstance(raw_rep, str)
                or not raw_rep
                or raw_rep != raw_rep.strip()
                or not _PARAM_ID_RE.match(raw_rep)
                or not raw_rep.isidentifier()
            ):
                field_errors["replacementParameter"] = (
                    f"Invalid replacementParameter identifier {raw_rep!r}."
                )
                error_code = error_code or "invalid_replacement_identifier"
            else:
                next_replacement = raw_rep
    else:
        # Reactivating a deprecated parameter automatically clears any existing replacement reference.
        if not next_deprecated:
            next_replacement = None

    if field_errors:
        return next_deprecated, next_replacement, False, field_errors, error_code

    # 3. Enforce invariant: active (non-deprecated) parameters may never declare a replacement
    if next_replacement is not None and not next_deprecated:
        field_errors["replacementParameter"] = (
            f"Parameter '{existing.id}' cannot set replacementParameter '{next_replacement}' "
            "unless deprecated is true."
        )
        return next_deprecated, next_replacement, False, field_errors, "invalid_lifecycle_field"

    # 4. Detect no-op before touching disk or snapshots
    is_noop = (
        next_deprecated == existing.deprecated
        and next_replacement == existing.replacement_parameter
    )

    # 5. Validate complete resulting replacement graph across all model parameters
    candidate_params = dict(model.parameters)
    candidate_params[existing.id] = dataclass_replace(
        existing,
        deprecated=next_deprecated,
        replacement_parameter=next_replacement,
    )
    try:
        validate_parameter_replacements(candidate_params, "parameters.yaml")
    except SchemaValidationError as exc:
        msg = str(exc)
        code, fkey = _classify_replacement_validation_error(msg)
        # Strip leading "parameters.yaml: " prefix for clean API field errors
        clean_msg = msg.split(": ", 1)[1] if msg.startswith("parameters.yaml: ") else msg
        field_errors[fkey] = clean_msg
        return next_deprecated, next_replacement, False, field_errors, code

    return next_deprecated, next_replacement, is_noop, {}, None


def apply_parameter_lifecycle_to_yaml(
    parameters_yaml_text: str,
    parameter_id: str,
    *,
    deprecated: bool,
    replacement_parameter: Optional[str],
) -> str:
    """Apply validated lifecycle metadata to a single parameter in parameters.yaml.

    Preserves unrelated top-level YAML keys, all categories, all other parameter
    definitions, existing parameter insertion order, and all non-lifecycle fields
    on the target parameter. Validates the complete resulting document through
    ``parse_parameter_definitions()`` and round-trip YAML parsing.
    """
    raw_doc = load_yaml_string(parameters_yaml_text, source="parameters.yaml")
    if not isinstance(raw_doc, dict):
        raise SchemaValidationError("Draft parameters.yaml must be a YAML mapping.")

    params_map = raw_doc.get("parameters")
    if not isinstance(params_map, dict) or parameter_id not in params_map:
        raise KeyError(parameter_id)

    param_entry = params_map[parameter_id]
    if not isinstance(param_entry, dict):
        raise SchemaValidationError(f"Parameter '{parameter_id}' must be a YAML mapping.")

    updated_doc = copy.deepcopy(raw_doc)
    target_spec = updated_doc["parameters"][parameter_id]

    if deprecated:
        target_spec["deprecated"] = True
        if replacement_parameter is not None:
            target_spec["replacementParameter"] = replacement_parameter
        else:
            target_spec.pop("replacementParameter", None)
    else:
        target_spec.pop("deprecated", None)
        target_spec.pop("replacementParameter", None)

    # Validate complete parameter schema & replacement graph before serializing
    parse_parameter_definitions(updated_doc, "parameters.yaml")

    serialized = dump_yaml(updated_doc)
    reparsed = load_yaml_string(serialized, source="parameters.yaml")
    if not isinstance(reparsed, dict) or not isinstance(reparsed.get("parameters"), dict):
        raise YAMLLoadError("Serialized parameters.yaml failed round-trip verification.")
    parse_parameter_definitions(reparsed, "parameters.yaml")
    return serialized
