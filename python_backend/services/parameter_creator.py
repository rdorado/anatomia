"""Focused validation and YAML serialization for creating new draft parameters (ANAT-224C.1).

Reuses existing parameter schema validation (`parse_parameter_definitions`) and
shared field validators from `parameter_editor.py` while guaranteeing that
newly created parameters are explicitly marked ``bindingStatus: unbound``,
do not imply geometry dependency, and preserve all existing YAML content.
"""

from __future__ import annotations

import copy
import keyword
import math
from typing import Any, Dict, FrozenSet, List, Mapping, Optional, Set, Tuple

from ..core.serialization.yaml_loader import YAMLLoadError, dump_yaml, load_yaml_string
from ..schemas.model_schema import ModelDefinition
from ..schemas.parameter_schema import (
    VALID_PARAM_SCOPES,
    VALID_PARAM_TYPES,
    SchemaValidationError,
    parse_parameter_definitions,
)
from .parameter_editor import (
    MAX_PARAM_STRING_DEFAULT_LENGTH,
    _HEX_COLOR_RE,
    _PARAM_ID_RE,
    _validate_optional_bound,
    _validate_optional_step,
    _validate_param_description,
    _validate_param_label,
    _validate_param_order,
)

MAX_ENUM_OPTIONS = 100
MAX_ENUM_OPTION_LENGTH = 80
MAX_VECTOR_SIZE = 16
MAX_SHORT_TEXT_LENGTH = 40
MAX_GROUP_LENGTH = 64

# Reserved identifiers that must not be used for new parameter IDs because they
# collide with schema keys, API envelopes, or language literals.
RESERVED_PARAMETER_IDS: FrozenSet[str] = frozenset(
    {
        "id",
        "key",
        "type",
        "scope",
        "default",
        "min",
        "max",
        "step",
        "category",
        "categories",
        "group",
        "component",
        "components",
        "affectsComponents",
        "dependencies",
        "visibleWhen",
        "options",
        "vectorSize",
        "bindingStatus",
        "order",
        "label",
        "description",
        "unit",
        "advanced",
        "leftLabel",
        "rightLabel",
        "randomize",
        "values",
        "face",
        "body",
        "resolution",
        "includeBody",
        "skinTone",
        "lipColor",
        "lipIntensity",
        "modelId",
        "modelVersion",
        "draftId",
        "revision",
        "manifestRevision",
        "modelRevision",
        "expectedRevision",
        "expectedModelRevision",
        "parameter",
        "parameters",
        "changes",
    }
)

_RESERVED_LITERALS_LOWER: FrozenSet[str] = frozenset({"none", "null", "true", "false"})

COMMON_CREATE_FIELDS: FrozenSet[str] = frozenset(
    {
        "id",
        "type",
        "label",
        "description",
        "category",
        "scope",
        "group",
        "component",
        "affectsComponents",
        "order",
        "unit",
        "advanced",
        "leftLabel",
        "rightLabel",
        "bindingStatus",
    }
)

NUMERIC_CREATE_FIELDS: FrozenSet[str] = frozenset({"min", "max", "step"})

CREATE_FIELDS_BY_TYPE: Dict[str, FrozenSet[str]] = {
    "float": COMMON_CREATE_FIELDS | NUMERIC_CREATE_FIELDS | {"default"},
    "integer": COMMON_CREATE_FIELDS | NUMERIC_CREATE_FIELDS | {"default"},
    "boolean": COMMON_CREATE_FIELDS | {"default"},
    "enum": COMMON_CREATE_FIELDS | {"default", "options"},
    "color": COMMON_CREATE_FIELDS | {"default"},
    "vector": COMMON_CREATE_FIELDS | NUMERIC_CREATE_FIELDS | {"default", "vectorSize"},
    "string": COMMON_CREATE_FIELDS | {"default"},
}

ALL_KNOWN_CREATE_FIELDS: FrozenSet[str] = frozenset().union(*CREATE_FIELDS_BY_TYPE.values())


def validate_new_parameter_id(raw_id: Any) -> str:
    """Strictly validate a new parameter identifier without silently normalizing or renaming."""
    if not isinstance(raw_id, str) or not raw_id:
        raise ValueError("Parameter id is required and must be a non-empty string.")
    if raw_id != raw_id.strip():
        raise ValueError("Parameter id cannot contain leading or trailing whitespace.")
    if not _PARAM_ID_RE.match(raw_id) or not raw_id.isidentifier():
        raise ValueError(
            "Parameter id must start with a letter or underscore, contain only ASCII letters, "
            "digits, and underscores, and be at most 64 characters."
        )
    if raw_id.startswith("__"):
        raise ValueError("Parameter id cannot start with a double underscore ('__').")
    if keyword.iskeyword(raw_id) or raw_id.lower() in _RESERVED_LITERALS_LOWER:
        raise ValueError(f"Parameter id '{raw_id}' is a reserved keyword and cannot be used.")
    if raw_id in RESERVED_PARAMETER_IDS:
        raise ValueError(f"Parameter id '{raw_id}' is a reserved identifier and cannot be used.")
    return raw_id


def check_allowed_parameter_create_keys(raw_param: Mapping[str, Any]) -> Optional[str]:
    """Return an error string if the creation payload contains unsupported or mismatched fields."""
    raw_type = raw_param.get("type")
    if isinstance(raw_type, str) and raw_type in CREATE_FIELDS_BY_TYPE:
        allowed = CREATE_FIELDS_BY_TYPE[raw_type]
        disallowed = sorted(k for k in raw_param.keys() if k not in allowed)
        if not disallowed:
            return None
        type_mismatch = [k for k in disallowed if k in ALL_KNOWN_CREATE_FIELDS]
        if type_mismatch:
            return (
                f"Field(s) {', '.join(type_mismatch)} are not supported for parameter type '{raw_type}'."
            )
        return f"Unsupported parameter field(s): {', '.join(disallowed)}."

    disallowed_unknown = sorted(k for k in raw_param.keys() if k not in ALL_KNOWN_CREATE_FIELDS)
    if disallowed_unknown:
        return f"Unsupported parameter field(s): {', '.join(disallowed_unknown)}."
    return None


def _validate_optional_short_text(raw: Any, field_name: str, max_len: int = MAX_SHORT_TEXT_LENGTH) -> Optional[str]:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError(f"{field_name} must be a string.")
    cleaned = raw.strip()
    if not cleaned:
        return None
    if len(cleaned) > max_len:
        raise ValueError(f"{field_name} must be at most {max_len} characters.")
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cleaned):
        raise ValueError(f"{field_name} cannot contain control characters or line breaks.")
    return cleaned


def _validate_enum_options(raw_options: Any) -> List[Dict[str, str]]:
    if not isinstance(raw_options, list) or not raw_options:
        raise ValueError("Enum parameter requires a non-empty 'options' list.")
    if len(raw_options) > MAX_ENUM_OPTIONS:
        raise ValueError(f"Enum parameter supports at most {MAX_ENUM_OPTIONS} options.")

    normalized: List[Dict[str, str]] = []
    seen_values: Set[str] = set()
    for idx, opt in enumerate(raw_options):
        if isinstance(opt, str):
            val = opt.strip()
            lbl = val
        elif isinstance(opt, dict):
            unknown_opt_keys = sorted(k for k in opt.keys() if k not in ("value", "label"))
            if unknown_opt_keys:
                raise ValueError(
                    f"Option #{idx} contains unsupported field(s): {', '.join(unknown_opt_keys)}."
                )
            raw_val = opt.get("value")
            if not isinstance(raw_val, str):
                raise ValueError(f"Option #{idx} requires a string 'value'.")
            val = raw_val.strip()
            raw_lbl = opt.get("label", val)
            if not isinstance(raw_lbl, str):
                raise ValueError(f"Option #{idx} 'label' must be a string.")
            lbl = raw_lbl.strip()
        else:
            raise ValueError(f"Option #{idx} must be a string or an object with 'value' and 'label'.")

        if not val:
            raise ValueError(f"Option #{idx} value cannot be empty.")
        if not lbl:
            raise ValueError(f"Option #{idx} label cannot be empty.")
        if len(val) > MAX_ENUM_OPTION_LENGTH or len(lbl) > MAX_ENUM_OPTION_LENGTH:
            raise ValueError(
                f"Option #{idx} value and label must be at most {MAX_ENUM_OPTION_LENGTH} characters."
            )
        if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in val + lbl):
            raise ValueError(f"Option #{idx} cannot contain control characters or line breaks.")
        if val in seen_values:
            raise ValueError(f"Duplicate enum option value '{val}'.")
        seen_values.add(val)
        normalized.append({"value": val, "label": lbl})

    return normalized


def validate_new_parameter_definition(
    model: ModelDefinition,
    raw_param: Mapping[str, Any],
) -> Tuple[Optional[str], Dict[str, Any], Dict[str, str]]:
    """Strictly validate a new parameter definition against model metadata and schema rules.

    Returns ``(parameter_id, yaml_spec_dict, field_errors)``.
    Never silently clamps invalid bounds/defaults or renames invalid identifiers.
    """
    field_errors: Dict[str, str] = {}

    # 1. Identifier
    param_id: Optional[str] = None
    try:
        param_id = validate_new_parameter_id(raw_param.get("id"))
    except ValueError as exc:
        field_errors["id"] = str(exc)

    # 2. Type
    raw_type = raw_param.get("type")
    ptype: Optional[str] = None
    if not isinstance(raw_type, str) or raw_type not in VALID_PARAM_TYPES:
        field_errors["type"] = (
            f"Parameter type is required and must be one of: {', '.join(sorted(VALID_PARAM_TYPES))}."
        )
    else:
        ptype = raw_type

    # 3. Label
    label: Optional[str] = None
    try:
        label = _validate_param_label(raw_param.get("label"))
    except ValueError as exc:
        field_errors["label"] = str(exc)

    # 4. Description (optional)
    description = ""
    if "description" in raw_param:
        try:
            description = _validate_param_description(raw_param.get("description"))
        except ValueError as exc:
            field_errors["description"] = str(exc)

    # 5. Category (must belong to model.categories)
    categories_by_id = {c.id: c for c in model.categories}
    raw_cat = raw_param.get("category")
    category_id: Optional[str] = None
    if not isinstance(raw_cat, str) or not raw_cat.strip():
        field_errors["category"] = "Category is required."
    else:
        cand_cat = raw_cat.strip()
        if not categories_by_id or cand_cat not in categories_by_id:
            field_errors["category"] = f"Unknown category '{cand_cat}' for model '{model.model_id}'."
        else:
            category_id = cand_cat

    # 6. Scope (optional, defaults to 'component')
    raw_scope = raw_param.get("scope", "component")
    scope = "component"
    if not isinstance(raw_scope, str) or raw_scope not in VALID_PARAM_SCOPES:
        field_errors["scope"] = (
            f"Scope must be one of: {', '.join(sorted(VALID_PARAM_SCOPES))}."
        )
    else:
        scope = raw_scope

    # 7. Component (optional; validated against model.components when provided)
    component_id: Optional[str] = None
    if "component" in raw_param and raw_param.get("component") is not None:
        raw_comp = raw_param.get("component")
        if not isinstance(raw_comp, str) or not raw_comp.strip():
            field_errors["component"] = "Component must be a valid component identifier or omitted."
        else:
            cand_comp = raw_comp.strip()
            if cand_comp not in model.components:
                field_errors["component"] = (
                    f"Unknown component '{cand_comp}' for model '{model.model_id}'."
                )
            else:
                component_id = cand_comp

    # 8. affectsComponents (optional; NEVER auto-populated for unbound parameters)
    affects_components: List[str] = []
    if "affectsComponents" in raw_param and raw_param.get("affectsComponents") is not None:
        raw_affects = raw_param.get("affectsComponents")
        if not isinstance(raw_affects, list):
            field_errors["affectsComponents"] = "affectsComponents must be a list of component IDs."
        else:
            seen_affects: Set[str] = set()
            for item in raw_affects:
                if not isinstance(item, str) or not item.strip():
                    field_errors["affectsComponents"] = (
                        "affectsComponents must contain valid component ID strings."
                    )
                    break
                cid = item.strip()
                if cid not in model.components:
                    field_errors["affectsComponents"] = (
                        f"affectsComponents references unknown component '{cid}' for model '{model.model_id}'."
                    )
                    break
                if cid not in seen_affects:
                    seen_affects.add(cid)
                    affects_components.append(cid)

    # 9. bindingStatus (optional; if provided MUST be 'unbound' — new parameters are always unbound)
    if "bindingStatus" in raw_param and raw_param.get("bindingStatus") is not None:
        raw_binding = raw_param.get("bindingStatus")
        if raw_binding != "unbound":
            field_errors["bindingStatus"] = (
                "Newly created parameters must have bindingStatus 'unbound'."
            )

    # 10. Group (optional; defaults to category's group without hardcoding human names)
    group_val: Optional[str] = None
    if "group" in raw_param and raw_param.get("group") is not None:
        try:
            group_val = _validate_optional_short_text(
                raw_param.get("group"), "Group", max_len=MAX_GROUP_LENGTH
            )
            if group_val is None:
                field_errors["group"] = "Group cannot be empty when specified."
        except ValueError as exc:
            field_errors["group"] = str(exc)
    elif category_id is not None and category_id in categories_by_id:
        group_val = categories_by_id[category_id].group
    else:
        group_val = "general"

    # 11. Display order (optional; defaults to next order within category)
    parsed_order: int = 0
    if "order" in raw_param and raw_param.get("order") is not None:
        try:
            parsed_order = _validate_param_order(raw_param.get("order"))
        except ValueError as exc:
            field_errors["order"] = str(exc)
    elif category_id is not None:
        existing_orders = [p.order for p in model.parameters.values() if p.category == category_id]
        parsed_order = (max(existing_orders) + 1) if existing_orders else 0
    else:
        parsed_order = len(model.parameters)

    # 12. Optional UI hint fields (unit, leftLabel, rightLabel, advanced)
    unit_val: Optional[str] = None
    if "unit" in raw_param:
        try:
            unit_val = _validate_optional_short_text(raw_param.get("unit"), "Unit")
        except ValueError as exc:
            field_errors["unit"] = str(exc)

    left_label: Optional[str] = None
    if "leftLabel" in raw_param:
        try:
            left_label = _validate_optional_short_text(raw_param.get("leftLabel"), "Left label")
        except ValueError as exc:
            field_errors["leftLabel"] = str(exc)

    right_label: Optional[str] = None
    if "rightLabel" in raw_param:
        try:
            right_label = _validate_optional_short_text(raw_param.get("rightLabel"), "Right label")
        except ValueError as exc:
            field_errors["rightLabel"] = str(exc)

    advanced_val = False
    if "advanced" in raw_param and raw_param.get("advanced") is not None:
        if not isinstance(raw_param.get("advanced"), bool):
            field_errors["advanced"] = "Advanced flag must be a boolean."
        else:
            advanced_val = bool(raw_param.get("advanced"))

    # 13. Type-specific validation (default, bounds, step, options, vectorSize)
    min_val: Optional[float | int] = None
    max_val: Optional[float | int] = None
    step_val: Optional[float | int] = None
    default_val: Any = None
    options_val: Optional[List[Dict[str, str]]] = None
    vector_size_val: Optional[int] = None

    if ptype is not None:
        if "default" not in raw_param:
            field_errors["default"] = "Default value is required."
        else:
            raw_default = raw_param["default"]

            if ptype in ("float", "integer"):
                req_int = ptype == "integer"
                if "min" in raw_param:
                    try:
                        min_val = _validate_optional_bound(
                            raw_param["min"], field_name="minimum", require_integer=req_int
                        )
                    except ValueError as exc:
                        field_errors["min"] = str(exc)

                if "max" in raw_param:
                    try:
                        max_val = _validate_optional_bound(
                            raw_param["max"], field_name="maximum", require_integer=req_int
                        )
                    except ValueError as exc:
                        field_errors["max"] = str(exc)

                if "step" in raw_param:
                    try:
                        step_val = _validate_optional_step(
                            raw_param["step"], require_integer=req_int
                        )
                    except ValueError as exc:
                        field_errors["step"] = str(exc)

                if (
                    "min" not in field_errors
                    and "max" not in field_errors
                    and min_val is not None
                    and max_val is not None
                    and min_val > max_val
                ):
                    msg = f"Minimum ({min_val}) cannot exceed maximum ({max_val})."
                    field_errors["min"] = msg
                    field_errors["max"] = msg

                if isinstance(raw_default, bool) or not isinstance(raw_default, (int, float)):
                    field_errors["default"] = (
                        f"Default value must be a finite {'integer' if req_int else 'number'}."
                    )
                else:
                    fdef = float(raw_default)
                    if not math.isfinite(fdef):
                        field_errors["default"] = "Default value must be finite."
                    elif req_int and not fdef.is_integer():
                        field_errors["default"] = "Default value must be an integer."
                    else:
                        default_val = int(fdef) if req_int else fdef
                        if "min" not in field_errors and min_val is not None and fdef < float(min_val):
                            field_errors["default"] = (
                                f"Default value ({default_val}) cannot be less than minimum ({min_val})."
                            )
                        elif "max" not in field_errors and max_val is not None and fdef > float(max_val):
                            field_errors["default"] = (
                                f"Default value ({default_val}) cannot exceed maximum ({max_val})."
                            )

            elif ptype == "boolean":
                if not isinstance(raw_default, bool):
                    field_errors["default"] = "Default value must be a boolean (true or false)."
                else:
                    default_val = raw_default

            elif ptype == "enum":
                try:
                    options_val = _validate_enum_options(raw_param.get("options"))
                except ValueError as exc:
                    field_errors["options"] = str(exc)

                if options_val is not None:
                    allowed_vals = {opt["value"] for opt in options_val}
                    if not isinstance(raw_default, str) or raw_default not in allowed_vals:
                        field_errors["default"] = (
                            f"Default value must match one of the declared options: {', '.join(sorted(allowed_vals))}."
                        )
                    else:
                        default_val = raw_default

            elif ptype == "color":
                if not isinstance(raw_default, str) or not _HEX_COLOR_RE.match(raw_default.strip()):
                    field_errors["default"] = "Default color must be a valid hex color (#RRGGBB)."
                else:
                    default_val = raw_default.strip()

            elif ptype == "vector":
                if "min" in raw_param:
                    try:
                        min_val = _validate_optional_bound(
                            raw_param["min"], field_name="minimum", require_integer=False
                        )
                    except ValueError as exc:
                        field_errors["min"] = str(exc)

                if "max" in raw_param:
                    try:
                        max_val = _validate_optional_bound(
                            raw_param["max"], field_name="maximum", require_integer=False
                        )
                    except ValueError as exc:
                        field_errors["max"] = str(exc)

                if "step" in raw_param:
                    try:
                        step_val = _validate_optional_step(
                            raw_param["step"], require_integer=False
                        )
                    except ValueError as exc:
                        field_errors["step"] = str(exc)

                if (
                    "min" not in field_errors
                    and "max" not in field_errors
                    and min_val is not None
                    and max_val is not None
                    and min_val > max_val
                ):
                    msg = f"Minimum ({min_val}) cannot exceed maximum ({max_val})."
                    field_errors["min"] = msg
                    field_errors["max"] = msg

                if "vectorSize" in raw_param and raw_param.get("vectorSize") is not None:
                    raw_vs = raw_param.get("vectorSize")
                    if (
                        isinstance(raw_vs, bool)
                        or not isinstance(raw_vs, (int, float))
                        or not math.isfinite(float(raw_vs))
                        or not float(raw_vs).is_integer()
                        or int(raw_vs) < 1
                        or int(raw_vs) > MAX_VECTOR_SIZE
                    ):
                        field_errors["vectorSize"] = (
                            f"vectorSize must be an integer between 1 and {MAX_VECTOR_SIZE}."
                        )
                    else:
                        vector_size_val = int(raw_vs)

                if not isinstance(raw_default, list) or not raw_default:
                    field_errors["default"] = "Vector default must be a non-empty list of finite numbers."
                elif len(raw_default) > MAX_VECTOR_SIZE:
                    field_errors["default"] = (
                        f"Vector default supports at most {MAX_VECTOR_SIZE} components."
                    )
                elif vector_size_val is not None and len(raw_default) != vector_size_val:
                    field_errors["default"] = (
                        f"Vector default length ({len(raw_default)}) must match vectorSize ({vector_size_val})."
                    )
                else:
                    parsed_vec: List[float] = []
                    for idx, item in enumerate(raw_default):
                        if isinstance(item, bool) or not isinstance(item, (int, float)):
                            field_errors["default"] = f"Vector component [{idx}] must be a finite number."
                            break
                        fitem = float(item)
                        if not math.isfinite(fitem):
                            field_errors["default"] = f"Vector component [{idx}] must be finite."
                            break
                        if "min" not in field_errors and min_val is not None and fitem < float(min_val):
                            field_errors["default"] = (
                                f"Vector component [{idx}] ({fitem}) cannot be less than minimum ({min_val})."
                            )
                            break
                        if "max" not in field_errors and max_val is not None and fitem > float(max_val):
                            field_errors["default"] = (
                                f"Vector component [{idx}] ({fitem}) cannot exceed maximum ({max_val})."
                            )
                            break
                        parsed_vec.append(fitem)

                    if "default" not in field_errors:
                        default_val = parsed_vec
                        if vector_size_val is None:
                            vector_size_val = len(parsed_vec)

            elif ptype == "string":
                if not isinstance(raw_default, str):
                    field_errors["default"] = "Default value must be a string."
                elif len(raw_default) > MAX_PARAM_STRING_DEFAULT_LENGTH:
                    field_errors["default"] = (
                        f"Default string must be at most {MAX_PARAM_STRING_DEFAULT_LENGTH} characters."
                    )
                elif any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw_default):
                    field_errors["default"] = (
                        "Default string cannot contain control characters or line breaks."
                    )
                else:
                    default_val = raw_default

    if field_errors:
        return param_id, {}, field_errors

    spec: Dict[str, Any] = {
        "type": ptype,
        "scope": scope,
        "group": group_val,
        "category": category_id,
        "order": parsed_order,
        "label": label,
        "default": default_val,
        "affectsComponents": affects_components,
        "bindingStatus": "unbound",
    }
    if description:
        spec["description"] = description
    if component_id is not None:
        spec["component"] = component_id
    if min_val is not None:
        spec["min"] = min_val
    if max_val is not None:
        spec["max"] = max_val
    if step_val is not None:
        spec["step"] = step_val
    if unit_val is not None:
        spec["unit"] = unit_val
    if advanced_val:
        spec["advanced"] = True
    if left_label is not None:
        spec["leftLabel"] = left_label
    if right_label is not None:
        spec["rightLabel"] = right_label
    if options_val is not None:
        spec["options"] = options_val
    if vector_size_val is not None:
        spec["vectorSize"] = vector_size_val

    return param_id, spec, {}


def append_parameter_to_yaml(
    parameters_yaml_text: str,
    parameter_id: str,
    parameter_spec: Mapping[str, Any],
) -> str:
    """Append a validated parameter definition to parameters.yaml while preserving existing entries.

    Reuses `parse_parameter_definitions` to validate the full resulting schema
    before returning serialized YAML.
    """
    raw_doc = load_yaml_string(parameters_yaml_text, source="parameters.yaml")
    if not isinstance(raw_doc, dict):
        raise SchemaValidationError("Draft parameters.yaml must be a YAML mapping.")

    params_map = raw_doc.get("parameters")
    if not isinstance(params_map, dict):
        raise SchemaValidationError("Draft parameters.yaml must contain a 'parameters' mapping.")

    if parameter_id in params_map:
        raise FileExistsError(parameter_id)

    # Deep copy preserves all top-level keys, categories, existing parameters, and insertion order.
    updated_doc = copy.deepcopy(raw_doc)
    updated_doc["parameters"][parameter_id] = copy.deepcopy(dict(parameter_spec))

    # Reuse the canonical parameter schema validator on the complete document.
    parse_parameter_definitions(updated_doc, "parameters.yaml")

    serialized = dump_yaml(updated_doc)
    reparsed = load_yaml_string(serialized, source="parameters.yaml")
    if not isinstance(reparsed, dict) or not isinstance(reparsed.get("parameters"), dict):
        raise YAMLLoadError("Serialized parameters.yaml failed round-trip verification.")
    parse_parameter_definitions(reparsed, "parameters.yaml")
    return serialized
