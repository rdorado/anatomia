"""Model-independent derived metric expression validation & boundary sampling (ANAT-224E.3A).

Aligns load-time expression validation with runtime evaluation inputs (bound
numeric parameters only), queries plugin-declared expression sections and
required output keys without hardcoding human anatomy in generic services, and
runs bounded representative numerical sampling to detect division by zero,
overflow, invalid domains, excessive exponentiation, and non-finite results.
"""

from __future__ import annotations

import math
import re
from typing import Any, Dict, Iterable, List, Mapping, Optional, Set, Tuple

from ..core.expressions import (
    _SAFE_FUNCS,
    MAX_AST_DEPTH,
    MAX_AST_NODES,
    MAX_DEPENDENCY_DEPTH,
    MAX_EXPONENT_ABS,
    MAX_EXPRESSION_LENGTH,
    CompiledMetricGraph,
    ExpressionError,
    extract_expression_references,
)
from ..models.registry import PluginNotFoundError, PluginRegistry
from ..schemas.model_schema import ModelDefinition
from ..schemas.parameter_schema import ParameterDefinition, SchemaValidationError

ALLOWED_EXPRESSION_PARAM_TYPES = frozenset({"float", "integer"})
_CAMEL_BOUNDARY_RE = re.compile(r"([a-z0-9])([A-Z])")


def _humanize_metric_key(metric_key: str) -> str:
    spaced = _CAMEL_BOUNDARY_RE.sub(r"\1 \2", metric_key).replace("_", " ")
    return " ".join(part.capitalize() for part in spaced.split() if part) or metric_key


def build_expression_section_schema(
    model: ModelDefinition,
    section_key: str,
    *,
    label: Optional[str] = None,
    description: Optional[str] = None,
    required_outputs: Iterable[str] = (),
    plugin_allowed_inputs: Optional[Set[str]] = None,
) -> Dict[str, Any]:
    """Build model-independent configuration schema metadata for a declared expression section."""
    anatomy = model.anatomy if isinstance(model.anatomy, dict) else {}
    raw_section = anatomy.get(section_key)
    section_dict = raw_section if isinstance(raw_section, dict) else {}

    allowed_params = get_allowed_expression_parameters(model.parameters)
    if plugin_allowed_inputs is not None:
        allowed_params = {
            pid: pdef for pid, pdef in allowed_params.items() if pid in plugin_allowed_inputs
        }
    allowed_input_ids = set(allowed_params.keys())
    required_set = set(str(k) for k in required_outputs)
    metric_keys = {str(k) for k in section_dict.keys() if isinstance(k, str)}

    sec_id = f"anatomy.{section_key}"
    fields_list: List[Dict[str, Any]] = []

    for metric_key, raw_expr in section_dict.items():
        if not isinstance(metric_key, str):
            continue
        if isinstance(raw_expr, (int, float)) and not isinstance(raw_expr, bool):
            expr_text = repr(float(raw_expr))
        elif isinstance(raw_expr, str):
            expr_text = raw_expr.strip()
        else:
            expr_text = str(raw_expr)

        ref_params: List[str] = []
        ref_metrics: List[str] = []
        try:
            refs = extract_expression_references(expr_text, metric_key)
            ref_params = sorted(r for r in refs if r in allowed_input_ids)
            ref_metrics = sorted(r for r in refs if r in metric_keys and r != metric_key)
        except ExpressionError:
            pass

        is_req = metric_key in required_set
        fields_list.append(
            {
                "key": metric_key,
                "path": f"{sec_id}.{metric_key}",
                "label": _humanize_metric_key(metric_key),
                "description": (
                    "Derived metric formula (required output; metric key is read-only)."
                    if is_req
                    else "Derived metric formula (metric key is read-only)."
                ),
                "type": "expression",
                "default": expr_text,
                "value": expr_text,
                "effect": "geometry",
                "editable": True,
                "requiredOutput": is_req,
                "referencedParameters": ref_params,
                "referencedMetrics": ref_metrics,
            }
        )

    return {
        "id": sec_id,
        "targetFile": "anatomy.yaml",
        "sectionKey": section_key,
        "kind": "expressions",
        "label": label or _humanize_metric_key(section_key),
        "description": description
        or f"Declarative AST derived metric formulas in '{section_key}'. Existing formula values only; keys cannot be added, removed, or renamed.",
        "effect": "geometry",
        "editable": True,
        "allowAddRemoveKeys": False,
        "allowedFunctions": sorted(_SAFE_FUNCS.keys()),
        "allowedInputParameters": sorted(allowed_input_ids),
        "constraints": {
            "maxExpressionLength": MAX_EXPRESSION_LENGTH,
            "maxAstNodes": MAX_AST_NODES,
            "maxAstDepth": MAX_AST_DEPTH,
            "maxDependencyDepth": MAX_DEPENDENCY_DEPTH,
            "maxExponentAbs": MAX_EXPONENT_ABS,
        },
        "fields": fields_list,
    }


def is_convention_expression_section(section_name: str) -> bool:
    """Generic fallback detector for expression section names when no plugin is registered."""
    lower = section_name.lower()
    return (
        lower.startswith("derived")
        or lower.endswith("metrics")
        or lower.endswith("expressions")
    )


def get_allowed_expression_parameters(
    parameters: Mapping[str, ParameterDefinition],
) -> Dict[str, ParameterDefinition]:
    """Return the exact runtime-accessible parameter subset for derived expressions.

    Only bound numeric (`float` or `integer`) parameters declared in the model
    schema are exposed to expression evaluation. Unbound parameters and
    non-numeric parameter types (`boolean`, `enum`, `color`, `vector`, `string`)
    are strictly excluded without mutating `bindingStatus`.
    """
    return {
        pid: pdef
        for pid, pdef in parameters.items()
        if pdef.type in ALLOWED_EXPRESSION_PARAM_TYPES and pdef.binding_status != "unbound"
    }


def explain_disallowed_expression_symbol(
    symbol: str,
    parameters: Mapping[str, ParameterDefinition],
    *,
    allowed_input_ids: Optional[Set[str]] = None,
) -> str:
    """Produce a clear, actionable explanation for a disallowed or missing expression symbol."""
    pdef = parameters.get(symbol)
    if pdef is None:
        return f"undefined symbol '{symbol}'"
    if pdef.binding_status == "unbound":
        return (
            f"unbound parameter '{symbol}' "
            "(unbound parameters are not available to derived metric expressions)"
        )
    if pdef.type not in ALLOWED_EXPRESSION_PARAM_TYPES:
        return (
            f"non-numeric parameter '{symbol}' (type '{pdef.type}'; "
            "only bound 'float' and 'integer' parameters are allowed)"
        )
    if allowed_input_ids is not None and symbol not in allowed_input_ids:
        return f"parameter '{symbol}' is not exposed to derived metric expressions by the model plugin"
    return f"undefined symbol '{symbol}'"


def resolve_model_expression_sections(
    model: ModelDefinition,
    *,
    registry: Optional[PluginRegistry] = None,
) -> Tuple[Tuple[str, ...], Dict[str, Tuple[str, ...]], Optional[Set[str]], bool]:
    """Resolve expression sections, required outputs, and allowed inputs via plugin hooks.

    Returns ``(section_names, required_outputs_by_section, plugin_allowed_inputs, plugin_declared)``.
    When `registry` has the model's family plugin registered, sections and required
    outputs come strictly from the plugin hooks (zero hardcoded family names).
    When `registry` is omitted or the plugin is unregistered, falls back safely to
    convention-named sections present in `model.anatomy`.
    """
    if registry is not None:
        try:
            family_plugin = registry.get_family(model.plugin)
        except PluginNotFoundError:
            family_plugin = None
        if family_plugin is not None:
            raw_sections = tuple(
                str(s)
                for s in family_plugin.get_expression_sections(model)
                if isinstance(s, str) and s.strip()
            )
            raw_required = family_plugin.get_required_metric_outputs(model)
            required_map: Dict[str, Tuple[str, ...]] = {}
            if isinstance(raw_required, Mapping):
                for sec_name, keys in raw_required.items():
                    if isinstance(sec_name, str) and keys:
                        required_map[sec_name] = tuple(str(k) for k in keys)
            plugin_allowed = family_plugin.get_allowed_expression_inputs(model)
            allowed_set = set(plugin_allowed) if plugin_allowed is not None else None
            return raw_sections, required_map, allowed_set, True

    anatomy = model.anatomy if isinstance(model.anatomy, dict) else {}
    fallback_sections = tuple(
        sec_name
        for sec_name in sorted(anatomy.keys())
        if isinstance(sec_name, str) and is_convention_expression_section(sec_name)
    )
    return fallback_sections, {}, None, False


def build_representative_input_samples(
    allowed_params: Mapping[str, ParameterDefinition],
    referenced_inputs: Iterable[str],
) -> List[Tuple[str, Dict[str, float]]]:
    """Build a bounded, deterministic set of representative input configurations.

    Covers:
    1. All parameters at defaults (`defaults`)
    2. All parameters at minimum bounds (`all_min`)
    3. All parameters at maximum bounds (`all_max`)
    4. Each referenced parameter individually at its min and max while all other
       parameters remain at defaults (`param_min:<id>`, `param_max:<id>`)

    Total samples scale linearly (`<= 3 + 2 * len(referenced_inputs)`), avoiding
    exponential combinations.
    """
    defaults: Dict[str, float] = {}
    mins: Dict[str, float] = {}
    maxs: Dict[str, float] = {}

    for pid in sorted(allowed_params.keys()):
        pdef = allowed_params[pid]
        dval = float(pdef.default)
        if not math.isfinite(dval):
            dval = 0.0
        lo = float(pdef.min_value) if pdef.min_value is not None and math.isfinite(float(pdef.min_value)) else dval
        hi = float(pdef.max_value) if pdef.max_value is not None and math.isfinite(float(pdef.max_value)) else dval
        defaults[pid] = dval
        mins[pid] = lo
        maxs[pid] = hi

    samples: List[Tuple[str, Dict[str, float]]] = []
    seen_vectors: Set[Tuple[Tuple[str, float], ...]] = set()

    def _add_sample(label: str, vec: Dict[str, float]) -> None:
        key = tuple((k, vec[k]) for k in sorted(vec.keys()))
        if key in seen_vectors:
            return
        seen_vectors.add(key)
        samples.append((label, vec))

    _add_sample("defaults", defaults)
    _add_sample("all_min", mins)
    _add_sample("all_max", maxs)

    for pid in sorted(set(referenced_inputs)):
        if pid not in defaults:
            continue
        if mins[pid] != defaults[pid]:
            vec_min = dict(defaults)
            vec_min[pid] = mins[pid]
            _add_sample(f"param_min:{pid}", vec_min)
        if maxs[pid] != defaults[pid]:
            vec_max = dict(defaults)
            vec_max[pid] = maxs[pid]
            _add_sample(f"param_max:{pid}", vec_max)

    return samples


def validate_expression_section(
    section_name: str,
    raw_section: Any,
    parameters: Mapping[str, ParameterDefinition],
    *,
    required_outputs: Iterable[str] = (),
    plugin_allowed_inputs: Optional[Set[str]] = None,
) -> CompiledMetricGraph:
    """Validate a single expression section's structure, required outputs, AST graph, and boundary safety."""
    if not isinstance(raw_section, dict):
        raise ExpressionError(
            f"Expression section '{section_name}' must be a mapping.",
            section=section_name,
            reason="invalid expression section type",
        )

    req_list = [str(k) for k in required_outputs]
    missing_outputs = [k for k in req_list if k not in raw_section]
    if missing_outputs:
        raise ExpressionError(
            f"Expression section '{section_name}' is missing required output metric(s): "
            f"{', '.join(missing_outputs)}.",
            section=section_name,
            metric=missing_outputs[0],
            reason="missing required metric output",
        )

    allowed_params = get_allowed_expression_parameters(parameters)
    if plugin_allowed_inputs is not None:
        allowed_params = {
            pid: pdef
            for pid, pdef in allowed_params.items()
            if pid in plugin_allowed_inputs
        }
    allowed_input_ids = set(allowed_params.keys())

    # Reject symbol collisions against ANY declared model parameter (even unbound/non-numeric)
    for metric_key in raw_section.keys():
        if isinstance(metric_key, str) and metric_key in parameters and metric_key not in allowed_input_ids:
            raise ExpressionError(
                f"Section '{section_name}': derived metric '{metric_key}' conflicts with declared parameter '{metric_key}'.",
                section=section_name,
                metric=metric_key,
                reason="symbol collision with model parameter",
            )

    graph = CompiledMetricGraph(
        raw_section,
        allowed_inputs=allowed_input_ids,
        section=section_name,
        missing_symbol_explainer=lambda sym: explain_disallowed_expression_symbol(
            sym, parameters, allowed_input_ids=allowed_input_ids
        ),
    )

    # Evaluate across bounded representative input configurations
    samples = build_representative_input_samples(allowed_params, graph.referenced_inputs)
    for config_label, sample_inputs in samples:
        graph.evaluate_with_context(
            sample_inputs,
            section=section_name,
            config_label=config_label,
        )

    return graph


def validate_model_expressions(
    model: ModelDefinition,
    *,
    registry: Optional[PluginRegistry] = None,
    source: str = "",
) -> Dict[str, CompiledMetricGraph]:
    """Validate all plugin-declared (or fallback) derived metric expression sections on `model`."""
    anatomy = model.anatomy
    if not isinstance(anatomy, dict):
        raise SchemaValidationError(f"{source or model.model_id}: anatomy must be a mapping.")

    section_names, required_map, plugin_allowed_inputs, plugin_declared = (
        resolve_model_expression_sections(model, registry=registry)
    )

    compiled: Dict[str, CompiledMetricGraph] = {}
    prefix = f"{source}: " if source else ""

    for section_name in section_names:
        req_keys = required_map.get(section_name, ())
        if section_name not in anatomy:
            if plugin_declared and req_keys:
                raise SchemaValidationError(
                    f"{prefix}missing required expression section '{section_name}' "
                    f"(required outputs: {', '.join(req_keys[:5])}{'...' if len(req_keys) > 5 else ''})."
                )
            continue

        raw_section = anatomy.get(section_name)
        if raw_section is None:
            if req_keys:
                raise SchemaValidationError(
                    f"{prefix}expression section '{section_name}' cannot be null; "
                    f"missing required output metric(s)."
                )
            continue

        if not isinstance(raw_section, dict):
            raise SchemaValidationError(
                f"{prefix}'{section_name}' must be a mapping."
            )

        if not raw_section and not req_keys:
            continue

        try:
            compiled[section_name] = validate_expression_section(
                section_name,
                raw_section,
                model.parameters,
                required_outputs=req_keys,
                plugin_allowed_inputs=plugin_allowed_inputs,
            )
        except ExpressionError as exc:
            raise SchemaValidationError(f"{prefix}invalid {section_name}: {exc}") from exc

    return compiled
