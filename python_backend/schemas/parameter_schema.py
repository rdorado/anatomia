"""Typed parameter schema definitions, validation, and sanitization."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

VALID_PARAM_TYPES = {"float", "integer", "boolean", "enum", "color", "vector", "string"}
VALID_PARAM_SCOPES = {"global", "family", "component"}
VALID_BINDING_STATUSES = {"bound", "unbound"}
DEFAULT_BINDING_STATUS = "bound"

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_PARAM_ID_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")


class SchemaValidationError(ValueError):
    """Raised when a model definition, parameter schema, or preset fails validation."""


@dataclass(frozen=True)
class ParameterDefinition:
    id: str
    type: str
    scope: str
    default: Any
    category: str
    label: str
    description: str = ""
    group: str = "face"  # legacy transport group ('face' | 'body' | 'appearance' | custom)
    component: Optional[str] = None
    affects_components: Tuple[str, ...] = ()
    min_value: Optional[float] = None
    max_value: Optional[float] = None
    step: Optional[float] = None
    unit: Optional[str] = None
    order: int = 0
    advanced: bool = False
    left_label: Optional[str] = None
    right_label: Optional[str] = None
    options: Tuple[Dict[str, str], ...] = ()
    vector_size: Optional[int] = None
    visible_when: Optional[Dict[str, Any]] = None
    dependencies: Tuple[str, ...] = ()
    randomize: Optional[Dict[str, Any]] = None
    binding_status: str = DEFAULT_BINDING_STATUS
    deprecated: bool = False
    replacement_parameter: Optional[str] = None

    def sanitize(self, value: Any) -> Any:
        if self.type == "float":
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                fval = float(value)
                if math.isfinite(fval):
                    lo = self.min_value if self.min_value is not None else -math.inf
                    hi = self.max_value if self.max_value is not None else math.inf
                    return lo if fval < lo else hi if fval > hi else fval
            return float(self.default)

        if self.type == "integer":
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                fval = float(value)
                if math.isfinite(fval):
                    ival = int(round(fval))
                    lo = int(self.min_value) if self.min_value is not None else ival
                    hi = int(self.max_value) if self.max_value is not None else ival
                    return lo if ival < lo else hi if ival > hi else ival
            return int(self.default)

        if self.type == "boolean":
            if isinstance(value, bool):
                return value
            return bool(self.default)

        if self.type == "enum":
            allowed = {opt["value"] for opt in self.options}
            if isinstance(value, str) and value in allowed:
                return value
            return self.default

        if self.type == "color":
            if isinstance(value, str) and _HEX_COLOR_RE.match(value.strip()):
                return value.strip()
            return str(self.default)

        if self.type == "vector":
            size = self.vector_size or len(self.default)
            if isinstance(value, (list, tuple)) and len(value) == size:
                out: List[float] = []
                for idx, item in enumerate(value):
                    if isinstance(item, (int, float)) and not isinstance(item, bool) and math.isfinite(float(item)):
                        fval = float(item)
                        if self.min_value is not None:
                            fval = max(self.min_value, fval)
                        if self.max_value is not None:
                            fval = min(self.max_value, fval)
                        out.append(fval)
                    else:
                        out.append(float(self.default[idx]))
                return out
            return list(self.default)

        if self.type == "string":
            if isinstance(value, str):
                return value[:128]
            return str(self.default)

        return self.default

    def validate_value(self, value: Any) -> Any:
        """Strictly validate a single parameter value, raising ValueError on invalid input."""
        if self.type == "float":
            if not isinstance(value, (int, float)) or isinstance(value, bool):
                raise ValueError(f"Parameter '{self.id}' must be a finite number.")
            fval = float(value)
            if not math.isfinite(fval):
                raise ValueError(f"Parameter '{self.id}' must be finite.")
            if self.min_value is not None and fval < self.min_value:
                raise ValueError(f"Parameter '{self.id}' ({fval}) is below minimum {self.min_value}.")
            if self.max_value is not None and fval > self.max_value:
                raise ValueError(f"Parameter '{self.id}' ({fval}) exceeds maximum {self.max_value}.")
            return fval

        if self.type == "integer":
            if not isinstance(value, (int, float)) or isinstance(value, bool):
                raise ValueError(f"Parameter '{self.id}' must be an integer.")
            fval = float(value)
            if not math.isfinite(fval) or not fval.is_integer():
                raise ValueError(f"Parameter '{self.id}' must be a finite integer.")
            ival = int(fval)
            if self.min_value is not None and ival < int(self.min_value):
                raise ValueError(f"Parameter '{self.id}' ({ival}) is below minimum {int(self.min_value)}.")
            if self.max_value is not None and ival > int(self.max_value):
                raise ValueError(f"Parameter '{self.id}' ({ival}) exceeds maximum {int(self.max_value)}.")
            return ival

        if self.type == "boolean":
            if not isinstance(value, bool):
                raise ValueError(f"Parameter '{self.id}' must be a boolean.")
            return value

        if self.type == "enum":
            allowed = {opt["value"] for opt in self.options}
            if not isinstance(value, str) or value not in allowed:
                raise ValueError(
                    f"Parameter '{self.id}' value {value!r} is not allowed. Expected one of: {sorted(allowed)}."
                )
            return value

        if self.type == "color":
            if not isinstance(value, str) or not _HEX_COLOR_RE.match(value.strip()):
                raise ValueError(f"Parameter '{self.id}' must be a hex color (#RRGGBB).")
            return value.strip()

        if self.type == "vector":
            size = self.vector_size or len(self.default)
            if not isinstance(value, (list, tuple)) or len(value) != size:
                raise ValueError(f"Parameter '{self.id}' must be a vector of length {size}.")
            out: List[float] = []
            for idx, item in enumerate(value):
                if not isinstance(item, (int, float)) or isinstance(item, bool):
                    raise ValueError(f"Parameter '{self.id}[{idx}]' must be a finite number.")
                fval = float(item)
                if not math.isfinite(fval):
                    raise ValueError(f"Parameter '{self.id}[{idx}]' must be finite.")
                if self.min_value is not None and fval < self.min_value:
                    raise ValueError(f"Parameter '{self.id}[{idx}]' ({fval}) is below minimum {self.min_value}.")
                if self.max_value is not None and fval > self.max_value:
                    raise ValueError(f"Parameter '{self.id}[{idx}]' ({fval}) exceeds maximum {self.max_value}.")
                out.append(fval)
            return out

        if self.type == "string":
            if not isinstance(value, str):
                raise ValueError(f"Parameter '{self.id}' must be a string.")
            if len(value) > 128:
                raise ValueError(f"Parameter '{self.id}' exceeds maximum length of 128 characters.")
            return value

        return value

    def to_json(self) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "id": self.id,
            "key": self.id,
            "type": self.type,
            "scope": self.scope,
            "default": self.default,
            "category": self.category,
            "group": self.group,
            "label": self.label,
            "description": self.description,
            "order": self.order,
            "advanced": self.advanced,
            "affectsComponents": list(self.affects_components),
            "bindingStatus": self.binding_status,
            "deprecated": self.deprecated,
            "replacementParameter": self.replacement_parameter,
        }
        if self.component is not None:
            payload["component"] = self.component
        if self.min_value is not None:
            payload["min"] = self.min_value
        if self.max_value is not None:
            payload["max"] = self.max_value
        if self.step is not None:
            payload["step"] = self.step
        if self.unit is not None:
            payload["unit"] = self.unit
        if self.left_label is not None:
            payload["leftLabel"] = self.left_label
        if self.right_label is not None:
            payload["rightLabel"] = self.right_label
        if self.options:
            payload["options"] = [dict(o) for o in self.options]
        if self.vector_size is not None:
            payload["vectorSize"] = self.vector_size
        if self.visible_when is not None:
            payload["visibleWhen"] = dict(self.visible_when)
        if self.dependencies:
            payload["dependencies"] = list(self.dependencies)
        return payload


@dataclass(frozen=True)
class CategoryDefinition:
    id: str
    label: str
    group: str
    order: int = 0
    component: Optional[str] = None
    description: str = ""

    def to_json(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "label": self.label,
            "group": self.group,
            "order": self.order,
            "component": self.component,
            "description": self.description,
        }


def parse_parameter_definitions(raw: Any, source: str) -> Tuple[List[CategoryDefinition], Dict[str, ParameterDefinition]]:
    if not isinstance(raw, dict):
        raise SchemaValidationError(f"{source}: root must be a mapping.")

    categories_raw = raw.get("categories", [])
    categories: List[CategoryDefinition] = []
    seen_cats: set[str] = set()
    if not isinstance(categories_raw, list):
        raise SchemaValidationError(f"{source}: 'categories' must be a list.")
    for idx, c in enumerate(categories_raw):
        if not isinstance(c, dict):
            raise SchemaValidationError(f"{source}: category #{idx} must be a mapping.")
        cid = c.get("id")
        label = c.get("label")
        group = c.get("group", "face")
        if not isinstance(cid, str) or not cid:
            raise SchemaValidationError(f"{source}: category #{idx} missing valid 'id'.")
        if cid in seen_cats:
            raise SchemaValidationError(f"{source}: duplicate category id '{cid}'.")
        if not isinstance(label, str) or not label:
            raise SchemaValidationError(f"{source}: category '{cid}' missing valid 'label'.")
        seen_cats.add(cid)
        categories.append(
            CategoryDefinition(
                id=cid,
                label=label,
                group=str(group),
                order=int(c.get("order", idx)),
                component=c.get("component"),
                description=str(c.get("description", "")),
            )
        )

    params_raw = raw.get("parameters")
    if not isinstance(params_raw, dict):
        raise SchemaValidationError(f"{source}: 'parameters' must be a mapping.")

    params: Dict[str, ParameterDefinition] = {}
    for order_idx, (pid, spec) in enumerate(params_raw.items()):
        if not isinstance(pid, str) or not pid.isidentifier():
            raise SchemaValidationError(f"{source}: invalid parameter id {pid!r}.")
        if not isinstance(spec, dict):
            raise SchemaValidationError(f"{source}: parameter '{pid}' must be a mapping.")

        ptype = spec.get("type", "float")
        if ptype not in VALID_PARAM_TYPES:
            raise SchemaValidationError(
                f"{source}: parameter '{pid}' has unsupported type '{ptype}'. Allowed: {sorted(VALID_PARAM_TYPES)}."
            )

        scope = spec.get("scope", "component")
        if scope not in VALID_PARAM_SCOPES:
            raise SchemaValidationError(
                f"{source}: parameter '{pid}' has invalid scope '{scope}'. Allowed: {sorted(VALID_PARAM_SCOPES)}."
            )

        category = spec.get("category")
        if not isinstance(category, str) or not category:
            raise SchemaValidationError(f"{source}: parameter '{pid}' missing 'category'.")
        if seen_cats and category not in seen_cats:
            raise SchemaValidationError(f"{source}: parameter '{pid}' references unknown category '{category}'.")

        label = spec.get("label")
        if not isinstance(label, str) or not label:
            raise SchemaValidationError(f"{source}: parameter '{pid}' missing 'label'.")

        if "default" not in spec:
            raise SchemaValidationError(f"{source}: parameter '{pid}' missing 'default'.")
        default_val = spec["default"]

        min_val: Optional[float] = None
        max_val: Optional[float] = None
        step_val: Optional[float] = None
        options: List[Dict[str, str]] = []
        vec_size: Optional[int] = None

        if ptype in ("float", "integer"):
            if "min" in spec and spec["min"] is not None:
                raw_min = spec["min"]
                if not isinstance(raw_min, (int, float)) or isinstance(raw_min, bool):
                    raise SchemaValidationError(f"{source}: parameter '{pid}' min must be numeric.")
                min_val = float(raw_min)
                if not math.isfinite(min_val):
                    raise SchemaValidationError(f"{source}: parameter '{pid}' min must be finite.")
                if ptype == "integer" and not min_val.is_integer():
                    raise SchemaValidationError(f"{source}: integer parameter '{pid}' min must be an integer.")
            if "max" in spec and spec["max"] is not None:
                raw_max = spec["max"]
                if not isinstance(raw_max, (int, float)) or isinstance(raw_max, bool):
                    raise SchemaValidationError(f"{source}: parameter '{pid}' max must be numeric.")
                max_val = float(raw_max)
                if not math.isfinite(max_val):
                    raise SchemaValidationError(f"{source}: parameter '{pid}' max must be finite.")
                if ptype == "integer" and not max_val.is_integer():
                    raise SchemaValidationError(f"{source}: integer parameter '{pid}' max must be an integer.")
            if min_val is not None and max_val is not None and min_val > max_val:
                raise SchemaValidationError(f"{source}: parameter '{pid}' has min ({min_val}) > max ({max_val}).")
            if not isinstance(default_val, (int, float)) or isinstance(default_val, bool):
                raise SchemaValidationError(f"{source}: parameter '{pid}' default must be numeric.")
            fdef = float(default_val)
            if not math.isfinite(fdef):
                raise SchemaValidationError(f"{source}: parameter '{pid}' default must be finite.")
            if ptype == "integer" and not fdef.is_integer():
                raise SchemaValidationError(f"{source}: integer parameter '{pid}' default must be an integer.")
            if (min_val is not None and fdef < min_val) or (max_val is not None and fdef > max_val):
                raise SchemaValidationError(
                    f"{source}: parameter '{pid}' default ({fdef}) outside bounds [{min_val}, {max_val}]."
                )
            default_val = int(fdef) if ptype == "integer" else fdef
            if "step" in spec and spec["step"] is not None:
                raw_step = spec["step"]
                if not isinstance(raw_step, (int, float)) or isinstance(raw_step, bool):
                    raise SchemaValidationError(f"{source}: parameter '{pid}' step must be numeric.")
                step_val = float(raw_step)
                if not math.isfinite(step_val) or step_val <= 0:
                    raise SchemaValidationError(f"{source}: parameter '{pid}' step must be finite and > 0.")
                if ptype == "integer" and not step_val.is_integer():
                    raise SchemaValidationError(f"{source}: integer parameter '{pid}' step must be a positive integer.")

        elif ptype == "boolean":
            if not isinstance(default_val, bool):
                raise SchemaValidationError(f"{source}: parameter '{pid}' default must be boolean.")

        elif ptype == "enum":
            opts_raw = spec.get("options")
            if not isinstance(opts_raw, list) or not opts_raw:
                raise SchemaValidationError(f"{source}: enum parameter '{pid}' must declare non-empty 'options'.")
            allowed_vals = set()
            for opt in opts_raw:
                if isinstance(opt, str):
                    if not opt.strip():
                        raise SchemaValidationError(f"{source}: empty option value in enum '{pid}'.")
                    opt_val, opt_label = opt, opt
                elif isinstance(opt, dict) and isinstance(opt.get("value"), str):
                    opt_val = opt["value"]
                    if not opt_val.strip():
                        raise SchemaValidationError(f"{source}: empty option value in enum '{pid}'.")
                    raw_label = opt.get("label", opt_val)
                    if not isinstance(raw_label, str) or not raw_label.strip():
                        raise SchemaValidationError(
                            f"{source}: invalid label {raw_label!r} for option {opt_val!r} in enum '{pid}'."
                        )
                    opt_label = raw_label
                else:
                    raise SchemaValidationError(f"{source}: invalid option {opt!r} in enum '{pid}'.")
                if opt_val in allowed_vals:
                    raise SchemaValidationError(f"{source}: duplicate option value {opt_val!r} in enum '{pid}'.")
                options.append({"value": opt_val, "label": opt_label})
                allowed_vals.add(opt_val)
            if not isinstance(default_val, str) or default_val not in allowed_vals:
                raise SchemaValidationError(f"{source}: enum '{pid}' default {default_val!r} not in options.")

        elif ptype == "color":
            if not isinstance(default_val, str) or not _HEX_COLOR_RE.match(default_val.strip()):
                raise SchemaValidationError(f"{source}: color '{pid}' default {default_val!r} must be #RRGGBB.")
            default_val = default_val.strip()

        elif ptype == "vector":
            if not isinstance(default_val, list) or not default_val or not all(
                isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))
                for v in default_val
            ):
                raise SchemaValidationError(f"{source}: vector '{pid}' default must be a finite numeric list.")
            vec_size = int(spec.get("vectorSize", len(default_val)))
            if vec_size != len(default_val):
                raise SchemaValidationError(f"{source}: vector '{pid}' default length does not match vectorSize.")
            if "min" in spec and spec["min"] is not None:
                raw_min = spec["min"]
                if not isinstance(raw_min, (int, float)) or isinstance(raw_min, bool) or not math.isfinite(float(raw_min)):
                    raise SchemaValidationError(f"{source}: vector '{pid}' min must be a finite number.")
                min_val = float(raw_min)
            if "max" in spec and spec["max"] is not None:
                raw_max = spec["max"]
                if not isinstance(raw_max, (int, float)) or isinstance(raw_max, bool) or not math.isfinite(float(raw_max)):
                    raise SchemaValidationError(f"{source}: vector '{pid}' max must be a finite number.")
                max_val = float(raw_max)
            if min_val is not None and max_val is not None and min_val > max_val:
                raise SchemaValidationError(f"{source}: vector '{pid}' has min ({min_val}) > max ({max_val}).")
            if "step" in spec and spec["step"] is not None:
                raw_step = spec["step"]
                if not isinstance(raw_step, (int, float)) or isinstance(raw_step, bool) or not math.isfinite(float(raw_step)) or float(raw_step) <= 0:
                    raise SchemaValidationError(f"{source}: vector '{pid}' step must be finite and > 0.")
                step_val = float(raw_step)
            default_val = [float(v) for v in default_val]
            for idx, item in enumerate(default_val):
                if (min_val is not None and item < min_val) or (max_val is not None and item > max_val):
                    raise SchemaValidationError(
                        f"{source}: vector '{pid}[{idx}]' default ({item}) outside bounds [{min_val}, {max_val}]."
                    )

        elif ptype == "string":
            if not isinstance(default_val, str):
                raise SchemaValidationError(f"{source}: string '{pid}' default must be a string.")
            if len(default_val) > 128:
                raise SchemaValidationError(f"{source}: string '{pid}' default exceeds maximum length of 128 characters.")

        affects_raw = spec.get("affectsComponents", [])
        if not isinstance(affects_raw, list) or not all(isinstance(x, str) for x in affects_raw):
            raise SchemaValidationError(f"{source}: parameter '{pid}' affectsComponents must be a list of strings.")

        deps_raw = spec.get("dependencies", [])
        if not isinstance(deps_raw, list) or not all(isinstance(x, str) for x in deps_raw):
            raise SchemaValidationError(f"{source}: parameter '{pid}' dependencies must be a list of strings.")

        raw_order = spec.get("order", order_idx)
        if isinstance(raw_order, bool) or not isinstance(raw_order, (int, float)) or not math.isfinite(float(raw_order)) or not float(raw_order).is_integer() or int(raw_order) < 0:
            raise SchemaValidationError(f"{source}: parameter '{pid}' order must be a non-negative integer.")
        parsed_order = int(raw_order)

        raw_binding_status = spec.get("bindingStatus", DEFAULT_BINDING_STATUS)
        if not isinstance(raw_binding_status, str) or raw_binding_status not in VALID_BINDING_STATUSES:
            raise SchemaValidationError(
                f"{source}: parameter '{pid}' has invalid bindingStatus {raw_binding_status!r}. "
                f"Allowed: {sorted(VALID_BINDING_STATUSES)}."
            )

        if "deprecated" in spec:
            raw_deprecated = spec["deprecated"]
            if not isinstance(raw_deprecated, bool):
                raise SchemaValidationError(
                    f"{source}: parameter '{pid}' 'deprecated' must be a boolean (got {raw_deprecated!r})."
                )
            parsed_deprecated = raw_deprecated
        else:
            parsed_deprecated = False

        parsed_replacement: Optional[str] = None
        if "replacementParameter" in spec:
            raw_replacement = spec["replacementParameter"]
            if raw_replacement is not None:
                if (
                    not isinstance(raw_replacement, str)
                    or not raw_replacement
                    or raw_replacement != raw_replacement.strip()
                    or not _PARAM_ID_RE.match(raw_replacement)
                    or not raw_replacement.isidentifier()
                ):
                    raise SchemaValidationError(
                        f"{source}: parameter '{pid}' has invalid replacementParameter identifier {raw_replacement!r}."
                    )
                parsed_replacement = raw_replacement

        if parsed_replacement is not None and not parsed_deprecated:
            raise SchemaValidationError(
                f"{source}: parameter '{pid}' cannot set replacementParameter '{parsed_replacement}' "
                "unless deprecated is true."
            )

        params[pid] = ParameterDefinition(
            id=pid,
            type=ptype,
            scope=scope,
            default=default_val,
            category=category,
            label=label,
            description=str(spec.get("description", "")),
            group=str(spec.get("group", "face")),
            component=spec.get("component"),
            affects_components=tuple(affects_raw),
            min_value=min_val,
            max_value=max_val,
            step=step_val,
            unit=spec.get("unit"),
            order=parsed_order,
            advanced=bool(spec.get("advanced", False)),
            left_label=spec.get("leftLabel"),
            right_label=spec.get("rightLabel"),
            options=tuple(options),
            vector_size=vec_size,
            visible_when=spec.get("visibleWhen") if isinstance(spec.get("visibleWhen"), dict) else None,
            dependencies=tuple(deps_raw),
            randomize=spec.get("randomize") if isinstance(spec.get("randomize"), dict) else None,
            binding_status=raw_binding_status,
            deprecated=parsed_deprecated,
            replacement_parameter=parsed_replacement,
        )

    # Validate parameter dependency references
    for pid, pdef in params.items():
        for dep in pdef.dependencies:
            if dep not in params:
                raise SchemaValidationError(f"{source}: parameter '{pid}' depends on unknown parameter '{dep}'.")
        if pdef.visible_when:
            ref = pdef.visible_when.get("parameter")
            if isinstance(ref, str) and ref not in params:
                raise SchemaValidationError(f"{source}: parameter '{pid}' visibleWhen references unknown '{ref}'.")

    # Validate parameter deprecation & replacement graph across the full model
    validate_parameter_replacements(params, source)

    return sorted(categories, key=lambda c: c.order), params


def _check_replacement_compatibility(
    source_param: ParameterDefinition,
    target_param: ParameterDefinition,
    source: str,
) -> None:
    """Conservatively verify that `target_param` is a compatible replacement for `source_param`.

    No automatic value conversion or migration is performed:
    - Types must match exactly.
    - Vector parameters must declare matching positive dimensions.
    - Enum replacements must support every option value declared by the deprecated enum.
    """
    if source_param.type != target_param.type:
        raise SchemaValidationError(
            f"{source}: parameter '{source_param.id}' (type '{source_param.type}') "
            f"cannot specify incompatible replacementParameter '{target_param.id}' "
            f"(type '{target_param.type}')."
        )

    if source_param.type == "vector":
        src_dim = source_param.vector_size or (
            len(source_param.default) if isinstance(source_param.default, (list, tuple)) else 0
        )
        tgt_dim = target_param.vector_size or (
            len(target_param.default) if isinstance(target_param.default, (list, tuple)) else 0
        )
        if src_dim <= 0 or tgt_dim <= 0 or src_dim != tgt_dim:
            raise SchemaValidationError(
                f"{source}: vector parameter '{source_param.id}' (dimension {src_dim}) "
                f"cannot specify replacementParameter '{target_param.id}' with mismatched "
                f"dimension ({tgt_dim})."
            )

    elif source_param.type == "enum":
        src_values = {opt["value"] for opt in source_param.options if isinstance(opt, dict) and "value" in opt}
        tgt_values = {opt["value"] for opt in target_param.options if isinstance(opt, dict) and "value" in opt}
        if not src_values or not tgt_values:
            raise SchemaValidationError(
                f"{source}: enum parameter '{source_param.id}' replacement compatibility "
                f"with '{target_param.id}' cannot be established without valid options."
            )
        missing_values = sorted(src_values - tgt_values)
        if missing_values:
            raise SchemaValidationError(
                f"{source}: enum parameter '{source_param.id}' cannot specify replacementParameter "
                f"'{target_param.id}' because option value(s) {', '.join(missing_values)} are not supported."
            )


def validate_parameter_replacements(
    params: Dict[str, ParameterDefinition],
    source: str,
) -> None:
    """Validate parameter lifecycle metadata and directed replacement graph across the model.

    Detects:
    - Invalid boolean `deprecated` values or invalid `replacementParameter` identifiers.
    - `replacementParameter` set when `deprecated` is false.
    - Missing replacement targets and self-references.
    - Incompatible replacement types, mismatched vector dimensions, or incompatible enum options.
    - Cycles (via iterative 3-color graph traversal with no unguarded recursion).
    - Invalid replacement chains terminating at a deprecated parameter without an active target.
    """
    adj: Dict[str, Optional[str]] = {}

    for pid in sorted(params.keys()):
        pdef = params[pid]
        if not isinstance(pdef.deprecated, bool):
            raise SchemaValidationError(
                f"{source}: parameter '{pid}' 'deprecated' must be a boolean (got {pdef.deprecated!r})."
            )

        target_id = pdef.replacement_parameter
        if target_id is None:
            adj[pid] = None
            continue

        if (
            not isinstance(target_id, str)
            or not target_id
            or target_id != target_id.strip()
            or not _PARAM_ID_RE.match(target_id)
            or not target_id.isidentifier()
        ):
            raise SchemaValidationError(
                f"{source}: parameter '{pid}' has invalid replacementParameter identifier {target_id!r}."
            )

        if not pdef.deprecated:
            raise SchemaValidationError(
                f"{source}: parameter '{pid}' cannot set replacementParameter '{target_id}' "
                "unless deprecated is true."
            )

        if target_id == pid:
            raise SchemaValidationError(
                f"{source}: parameter '{pid}' cannot reference itself as replacementParameter."
            )

        if target_id not in params:
            raise SchemaValidationError(
                f"{source}: parameter '{pid}' replacementParameter references unknown parameter '{target_id}'."
            )

        _check_replacement_compatibility(pdef, params[target_id], source)
        adj[pid] = target_id

    # Iterative directed-graph traversal (0 = unvisited, 1 = visiting, 2 = verified)
    # to detect cycles and invalid dead-end deprecated chains without recursion.
    state: Dict[str, int] = {}
    for start in sorted(params.keys()):
        if adj.get(start) is None or state.get(start, 0) == 2:
            continue

        path: List[str] = []
        path_index: Dict[str, int] = {}
        curr: Optional[str] = start

        while curr is not None:
            st = state.get(curr, 0)
            if st == 2:
                break
            if st == 1:
                cycle = " -> ".join(path[path_index[curr] :] + [curr])
                raise SchemaValidationError(
                    f"{source}: circular parameter replacement chain detected: {cycle}"
                )

            state[curr] = 1
            path_index[curr] = len(path)
            path.append(curr)

            nxt = adj.get(curr)
            if nxt is None:
                # Reached terminal node of replacement chain: must be an active (non-deprecated) parameter
                if params[curr].deprecated:
                    chain = " -> ".join(path)
                    raise SchemaValidationError(
                        f"{source}: invalid parameter replacement chain ({chain}): "
                        f"terminal target '{curr}' is itself deprecated without an active replacement."
                    )
            curr = nxt

        for node in path:
            state[node] = 2
