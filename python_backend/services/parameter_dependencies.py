"""Read-only parameter dependency analysis and deletion-safety reporting service.

Inspects a model definition (and optionally user-saved presets) to locate all
known declarative references to a parameter ID and assess whether deleting the
parameter would be blocked, require caution, or appear potentially safe.

This module is strictly read-only: it never mutates YAML files, draft storage,
preset storage, or schema definitions, and it parses derived-metric expressions
exclusively through Python's AST (never `eval`/`exec`).
"""

from __future__ import annotations

import ast
from collections import deque
from typing import Any, Dict, List, Optional, Set, Tuple

from ..core.expressions import _BIN_OPS, _SAFE_FUNCS
from ..schemas.model_schema import (
    ORIGIN_USER_DEFINED,
    ComponentDescriptor,
    ModelDefinition,
)
from ..schemas.parameter_schema import DEFAULT_BINDING_STATUS, ParameterDefinition
from .draft_service import ParameterNotFoundError
from .model_service import ModelService
from .preset_service import PresetService

_ALLOWED_BINOPS = tuple(_BIN_OPS.keys())
_ALLOWED_UNARYOPS = (ast.UAdd, ast.USub)
_VISIBILITY_OPERATOR_KEYS = frozenset({"parameter", "equals", "not", "in", "min", "max"})


def _extract_safe_expression_refs(expr: str) -> Optional[Set[str]]:
    """Parse an expression string via AST allow-list and return referenced identifiers.

    Returns ``None`` if the string is not a valid safe arithmetic expression.
    Never calls ``eval`` or ``exec``.
    """
    text = expr.strip()
    if not text:
        return None
    try:
        tree = ast.parse(text, mode="eval")
    except (SyntaxError, RecursionError, ValueError):
        return None

    refs: Set[str] = set()

    def _walk(node: ast.AST) -> bool:
        if isinstance(node, ast.Expression):
            return _walk(node.body)
        if isinstance(node, ast.Constant):
            return isinstance(node.value, (int, float)) and not isinstance(node.value, bool)
        if isinstance(node, ast.Name):
            if node.id not in _SAFE_FUNCS:
                refs.add(node.id)
            return True
        if isinstance(node, ast.BinOp):
            return isinstance(node.op, _ALLOWED_BINOPS) and _walk(node.left) and _walk(node.right)
        if isinstance(node, ast.UnaryOp):
            return isinstance(node.op, _ALLOWED_UNARYOPS) and _walk(node.operand)
        if isinstance(node, ast.Call):
            if not isinstance(node.func, ast.Name) or node.func.id not in _SAFE_FUNCS:
                return False
            if node.keywords:
                return False
            return all(_walk(arg) for arg in node.args)
        return False

    if not _walk(tree):
        return None
    return refs


def _is_expression_section_key(section_name: str) -> bool:
    lower = section_name.lower()
    return (
        lower.startswith("derived")
        or lower.endswith("metrics")
        or lower.endswith("expressions")
    )


def _analyze_referencing_definitions(
    model: ModelDefinition,
    parameter_id: str,
) -> Tuple[List[Dict[str, Any]], int, int]:
    """Find other parameter definitions and manifest migrations referencing `parameter_id`."""
    entries: List[Dict[str, Any]] = []
    param_dep_count = 0
    migration_count = 0

    for other_id in sorted(model.parameters.keys()):
        if other_id == parameter_id:
            continue
        other = model.parameters[other_id]
        if parameter_id in other.dependencies:
            param_dep_count += 1
            entries.append(
                {
                    "kind": "parameter_dependency",
                    "parameterId": other.id,
                    "label": other.label,
                    "category": other.category,
                    "group": other.group,
                    "field": "dependencies",
                }
            )

    for mig in sorted(model.migrations, key=lambda m: (m.from_version, m.to_version)):
        for old_key, new_key in sorted(mig.renames.items()):
            if old_key == parameter_id or new_key == parameter_id:
                migration_count += 1
                role = "source" if old_key == parameter_id else "target"
                entries.append(
                    {
                        "kind": "migration",
                        "fromVersion": mig.from_version,
                        "toVersion": mig.to_version,
                        "field": "renames",
                        "role": role,
                        "detail": f"{old_key} -> {new_key}",
                    }
                )
        if parameter_id in mig.removed:
            migration_count += 1
            entries.append(
                {
                    "kind": "migration",
                    "fromVersion": mig.from_version,
                    "toVersion": mig.to_version,
                    "field": "removed",
                    "role": "removed",
                    "detail": parameter_id,
                }
            )
        if parameter_id in mig.defaults:
            migration_count += 1
            entries.append(
                {
                    "kind": "migration",
                    "fromVersion": mig.from_version,
                    "toVersion": mig.to_version,
                    "field": "defaults",
                    "role": "default",
                    "detail": mig.defaults[parameter_id],
                }
            )

    return entries, param_dep_count, migration_count


def _analyze_referencing_expressions(
    model: ModelDefinition,
    parameter_id: str,
) -> Tuple[List[Dict[str, Any]], int, int]:
    """Find direct and transitive derived-metric expressions referencing `parameter_id`."""
    results: List[Dict[str, Any]] = []
    direct_count = 0
    transitive_count = 0

    if not isinstance(model.anatomy, dict):
        return results, direct_count, transitive_count

    known_param_ids = set(model.parameters.keys())

    for section_name in sorted(model.anatomy.keys()):
        section_val = model.anatomy[section_name]
        if not isinstance(section_val, dict):
            continue

        is_declared_expr_section = _is_expression_section_key(section_name)
        metric_exprs: Dict[str, str] = {}
        metric_refs: Dict[str, Set[str]] = {}
        section_keys = {str(k) for k in section_val.keys()}

        for metric_name, raw_expr in section_val.items():
            if not isinstance(metric_name, str) or not isinstance(raw_expr, str):
                continue
            refs = _extract_safe_expression_refs(raw_expr)
            if refs is None:
                continue
            if not is_declared_expr_section:
                # For non-derived sections, only treat strings as expressions when
                # they actually reference known parameters or sibling metrics.
                if not (refs & (known_param_ids | section_keys)):
                    continue
            metric_exprs[metric_name] = raw_expr.strip()
            metric_refs[metric_name] = refs

        if not metric_refs:
            continue

        # Direct matches in this section
        direct_metrics: Set[str] = {
            metric_name
            for metric_name, refs in metric_refs.items()
            if parameter_id in refs
        }
        if not direct_metrics:
            continue

        # Reverse adjacency: metric_a -> [metrics that directly reference metric_a]
        dependents: Dict[str, List[str]] = {m: [] for m in metric_refs}
        for metric_name, refs in metric_refs.items():
            for ref in refs:
                if ref in dependents and ref != metric_name:
                    dependents[ref].append(metric_name)
        for deps in dependents.values():
            deps.sort()

        # Shortest-path BFS from directly referencing metrics to transitive dependents
        via_map: Dict[str, List[str]] = {m: [] for m in direct_metrics}
        queue: deque[str] = deque(sorted(direct_metrics))
        while queue:
            current = queue.popleft()
            current_chain = via_map[current]
            for dep_metric in dependents.get(current, ()):
                if dep_metric in via_map:
                    continue
                via_map[dep_metric] = [current] + current_chain
                queue.append(dep_metric)

        for metric_name in sorted(via_map.keys()):
            via = via_map[metric_name]
            is_direct = len(via) == 0
            if is_direct:
                direct_count += 1
            else:
                transitive_count += 1
            results.append(
                {
                    "section": section_name,
                    "metric": metric_name,
                    "expression": metric_exprs[metric_name],
                    "referenceType": "direct" if is_direct else "transitive",
                    "via": via,
                }
            )

    return results, direct_count, transitive_count


def _extract_visibility_condition(
    visible_when: Dict[str, Any],
    parameter_id: str,
    known_param_ids: Set[str],
) -> Optional[Any]:
    """Return the matched condition object if `visible_when` references `parameter_id`."""
    raw_param = visible_when.get("parameter")
    if isinstance(raw_param, str):
        # Canonical schema form: { parameter: "<id>", equals/not/in/min/max: ... }
        if raw_param == parameter_id:
            return dict(visible_when)
        # If the remaining keys are strictly canonical operator keys, do not
        # misinterpret operator names (e.g. "min", "max") as parameter IDs.
        if set(visible_when.keys()).issubset(_VISIBILITY_OPERATOR_KEYS):
            return None

    # Map-style frontend form: { "<paramId>": expectedOrRule, ... }
    if parameter_id in visible_when:
        if parameter_id == "parameter" and isinstance(raw_param, str) and raw_param in known_param_ids:
            return None
        return {parameter_id: visible_when[parameter_id]}

    return None


def _analyze_visibility_dependencies(
    model: ModelDefinition,
    parameter_id: str,
) -> List[Dict[str, Any]]:
    """Find other parameters whose `visibleWhen` rule references `parameter_id`."""
    matches: List[Dict[str, Any]] = []
    known_param_ids = set(model.parameters.keys())

    for other_id in sorted(model.parameters.keys()):
        if other_id == parameter_id:
            continue
        other = model.parameters[other_id]
        if not isinstance(other.visible_when, dict) or not other.visible_when:
            continue
        condition = _extract_visibility_condition(other.visible_when, parameter_id, known_param_ids)
        if condition is not None:
            matches.append(
                {
                    "parameterId": other.id,
                    "label": other.label,
                    "category": other.category,
                    "group": other.group,
                    "condition": condition,
                }
            )

    return matches


def _analyze_preset_references(
    model: ModelDefinition,
    parameter_id: str,
    preset_service: Optional[PresetService],
) -> Tuple[List[Dict[str, Any]], int, int]:
    """Find built-in YAML presets and user-saved presets referencing `parameter_id`."""
    builtin_matches: List[Dict[str, Any]] = []
    for preset in model.presets:
        if parameter_id in preset.values:
            builtin_matches.append(
                {
                    "presetId": preset.id,
                    "name": preset.name,
                    "source": "built-in",
                    "modelVersion": preset.model_version,
                    "value": preset.values[parameter_id],
                    "matchedViaMigration": False,
                }
            )
    builtin_matches.sort(key=lambda item: (item["presetId"], item["name"]))

    user_matches: List[Dict[str, Any]] = []
    if preset_service is not None:
        user_matches = preset_service.list_presets_referencing_parameter(model, parameter_id)

    combined = builtin_matches + user_matches
    return combined, len(builtin_matches), len(user_matches)


def _analyze_component_dependencies(
    model: ModelDefinition,
    pdef: ParameterDefinition,
) -> Tuple[List[Dict[str, Any]], bool, bool]:
    """Identify components tied to `pdef` (toggle, explicit impact, bound group/component, downstream)."""
    is_bound = pdef.binding_status == DEFAULT_BINDING_STATUS
    by_component: Dict[str, Dict[str, Any]] = {}
    has_toggle_ref = False
    has_explicit_unbound_affects = False

    def _record(
        comp: ComponentDescriptor,
        relationship: str,
        *,
        via: Optional[List[str]] = None,
    ) -> None:
        existing = by_component.get(comp.id)
        if existing is None:
            by_component[comp.id] = {
                "componentId": comp.id,
                "label": comp.label,
                "plugin": comp.plugin,
                "relationship": relationship,
                "relationships": [relationship],
                "optional": comp.optional,
                "via": list(via or []),
            }
        else:
            if relationship not in existing["relationships"]:
                existing["relationships"].append(relationship)
            if via and not existing["via"]:
                existing["via"] = list(via)

    # 1. Component toggleKey match (structural reference regardless of binding status)
    for cid in sorted(model.components.keys()):
        comp = model.components[cid]
        if comp.toggle_key == pdef.id:
            has_toggle_ref = True
            _record(comp, "component_toggle")

    # 2. Explicit affectsComponents declarations
    direct_affected: Set[str] = set()
    for cid in sorted(pdef.affects_components):
        comp = model.components.get(cid)
        if comp is not None:
            direct_affected.add(cid)
            if is_bound:
                _record(comp, "affects_component")
            else:
                has_explicit_unbound_affects = True
                _record(comp, "declared_affects_component")

    # 3. For bound parameters, also include primary component, matching parameterGroups,
    #    and downstream dependent components in the component DAG.
    if is_bound:
        if pdef.component and pdef.component in model.components:
            direct_affected.add(pdef.component)
            _record(model.components[pdef.component], "primary_component")

        for cid in sorted(model.components.keys()):
            comp = model.components[cid]
            if pdef.group in comp.parameter_groups:
                direct_affected.add(cid)
                _record(comp, "parameter_group")

        # Reverse component dependency graph: dep -> [components that depend on dep]
        downstream_map: Dict[str, List[str]] = {cid: [] for cid in model.components}
        for cid, comp in model.components.items():
            for dep in comp.dependencies:
                if dep in downstream_map:
                    downstream_map[dep].append(cid)
        for deps in downstream_map.values():
            deps.sort()

        via_comp: Dict[str, List[str]] = {cid: [] for cid in direct_affected}
        queue: deque[str] = deque(sorted(direct_affected))
        while queue:
            current = queue.popleft()
            chain = via_comp[current]
            for child_cid in downstream_map.get(current, ()):
                if child_cid in via_comp:
                    continue
                via_comp[child_cid] = [current] + chain
                _record(model.components[child_cid], "downstream_component", via=via_comp[child_cid])
                queue.append(child_cid)

    entries = [by_component[cid] for cid in sorted(by_component.keys())]
    return entries, has_toggle_ref, has_explicit_unbound_affects


def _assess_deletion_safety(
    *,
    model: ModelDefinition,
    pdef: ParameterDefinition,
    param_dep_count: int,
    migration_count: int,
    expression_count: int,
    visibility_count: int,
    builtin_preset_count: int,
    user_preset_count: int,
    has_toggle_ref: bool,
    has_explicit_unbound_affects: bool,
) -> Dict[str, Any]:
    """Conservatively classify whether the parameter is potentially safe to delete."""
    blocking_reasons: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []

    is_editable_draft = model.origin == ORIGIN_USER_DEFINED and model.status == "draft"
    if not is_editable_draft:
        blocking_reasons.append(
            {
                "code": "read_only_model",
                "category": "model",
                "message": (
                    f"Model '{model.model_id}' ({model.origin}, status '{model.status}') is read-only; "
                    "only user-defined drafts can be modified."
                ),
                "count": 1,
            }
        )

    if pdef.binding_status == DEFAULT_BINDING_STATUS:
        blocking_reasons.append(
            {
                "code": "bound_parameter",
                "category": "binding",
                "message": (
                    f"Parameter '{pdef.id}' has binding status 'bound' and may be consumed directly "
                    f"by procedural plugin '{model.plugin}'."
                ),
                "count": 1,
            }
        )

    if expression_count > 0:
        blocking_reasons.append(
            {
                "code": "referenced_by_expression",
                "category": "expressions",
                "message": (
                    f"Referenced by {expression_count} derived-metric expression(s); "
                    "removing it would fail expression compilation."
                ),
                "count": expression_count,
            }
        )

    if param_dep_count > 0:
        blocking_reasons.append(
            {
                "code": "referenced_by_parameter_dependency",
                "category": "definitions",
                "message": (
                    f"Declared in 'dependencies' of {param_dep_count} other parameter definition(s)."
                ),
                "count": param_dep_count,
            }
        )

    if visibility_count > 0:
        blocking_reasons.append(
            {
                "code": "referenced_by_visibility_rule",
                "category": "visibility",
                "message": (
                    f"Referenced by 'visibleWhen' rules on {visibility_count} other parameter(s)."
                ),
                "count": visibility_count,
            }
        )

    if builtin_preset_count > 0:
        blocking_reasons.append(
            {
                "code": "referenced_by_builtin_preset",
                "category": "presets",
                "message": (
                    f"Referenced by {builtin_preset_count} built-in preset file(s); "
                    "removing it without updating presets would fail model validation."
                ),
                "count": builtin_preset_count,
            }
        )

    if has_toggle_ref:
        blocking_reasons.append(
            {
                "code": "referenced_by_component_toggle",
                "category": "components",
                "message": "Referenced as a component toggleKey in the model component descriptors.",
                "count": 1,
            }
        )

    if user_preset_count > 0:
        warnings.append(
            {
                "code": "referenced_by_user_preset",
                "category": "presets",
                "message": (
                    f"Stored in {user_preset_count} user-saved preset(s); "
                    "those stored values would be ignored if the parameter were removed."
                ),
                "count": user_preset_count,
            }
        )

    if migration_count > 0:
        warnings.append(
            {
                "code": "referenced_by_migration",
                "category": "definitions",
                "message": (
                    f"Referenced by {migration_count} version migration rule(s) in manifest.yaml."
                ),
                "count": migration_count,
            }
        )

    if has_explicit_unbound_affects:
        warnings.append(
            {
                "code": "declared_affects_components",
                "category": "components",
                "message": (
                    "Parameter is marked unbound but declares non-empty affectsComponents metadata."
                ),
                "count": len(pdef.affects_components),
            }
        )

    potentially_safe = len(blocking_reasons) == 0
    if not potentially_safe:
        safety_status = "blocked"
    elif warnings:
        safety_status = "caution"
    else:
        safety_status = "potentially_safe"

    return {
        "potentiallySafeToDelete": potentially_safe,
        "safetyStatus": safety_status,
        "blockingReasons": blocking_reasons,
        "warnings": warnings,
    }


def analyze_parameter_dependencies(
    model: ModelDefinition,
    parameter_id: str,
    *,
    preset_service: Optional[PresetService] = None,
) -> Dict[str, Any]:
    """Analyze all known references to `parameter_id` within `model` (read-only)."""
    if parameter_id not in model.parameters:
        raise ParameterNotFoundError(model.model_id, parameter_id)

    pdef = model.parameters[parameter_id]

    ref_definitions, param_dep_count, migration_count = _analyze_referencing_definitions(
        model, parameter_id
    )
    ref_expressions, direct_expr_count, transitive_expr_count = _analyze_referencing_expressions(
        model, parameter_id
    )
    visibility_deps = _analyze_visibility_dependencies(model, parameter_id)
    preset_refs, builtin_preset_count, user_preset_count = _analyze_preset_references(
        model, parameter_id, preset_service
    )
    component_deps, has_toggle_ref, has_explicit_unbound_affects = _analyze_component_dependencies(
        model, pdef
    )

    deletion_safety = _assess_deletion_safety(
        model=model,
        pdef=pdef,
        param_dep_count=param_dep_count,
        migration_count=migration_count,
        expression_count=len(ref_expressions),
        visibility_count=len(visibility_deps),
        builtin_preset_count=builtin_preset_count,
        user_preset_count=user_preset_count,
        has_toggle_ref=has_toggle_ref,
        has_explicit_unbound_affects=has_explicit_unbound_affects,
    )

    total_references = (
        len(ref_definitions)
        + len(ref_expressions)
        + len(visibility_deps)
        + len(preset_refs)
        + len(component_deps)
    )

    is_draft = model.origin == ORIGIN_USER_DEFINED and model.status == "draft"
    effective_manifest_revision = model.manifest_revision or model.revision

    return {
        "readOnlyAnalysis": True,
        "model": {
            "modelId": model.model_id,
            "modelVersion": model.model_version,
            "origin": model.origin,
            "status": model.status,
            "isDraft": is_draft,
            "plugin": model.plugin,
            "manifestRevision": effective_manifest_revision,
            "modelRevision": model.model_revision,
        },
        "parameter": {
            "id": pdef.id,
            "label": pdef.label,
            "type": pdef.type,
            "scope": pdef.scope,
            "group": pdef.group,
            "category": pdef.category,
            "component": pdef.component,
            "order": pdef.order,
            "affectsComponents": list(pdef.affects_components),
        },
        "bindingStatus": pdef.binding_status,
        "referencingDefinitions": ref_definitions,
        "referencingExpressions": ref_expressions,
        "visibilityDependencies": visibility_deps,
        "presetReferences": preset_refs,
        "componentDependencies": component_deps,
        "counts": {
            "referencingDefinitions": len(ref_definitions),
            "parameterDependencies": param_dep_count,
            "migrationReferences": migration_count,
            "referencingExpressions": len(ref_expressions),
            "directExpressions": direct_expr_count,
            "transitiveExpressions": transitive_expr_count,
            "visibilityDependencies": len(visibility_deps),
            "presetReferences": len(preset_refs),
            "builtInPresets": builtin_preset_count,
            "userPresets": user_preset_count,
            "componentDependencies": len(component_deps),
            "totalReferences": total_references,
            "blockingReasons": len(deletion_safety["blockingReasons"]),
            "warnings": len(deletion_safety["warnings"]),
        },
        "deletionSafety": deletion_safety,
    }


class ParameterDependencyService:
    """Reusable read-only service for parameter dependency analysis and usage reporting."""

    def __init__(
        self,
        model_service: ModelService,
        preset_service: Optional[PresetService] = None,
    ) -> None:
        self._models = model_service
        self._presets = preset_service

    def analyze(self, model_id: str, parameter_id: str) -> Dict[str, Any]:
        """Load `model_id` (read-only) and analyze all known references to `parameter_id`."""
        model = self._models.get_model(model_id)
        return analyze_parameter_dependencies(
            model,
            parameter_id,
            preset_service=self._presets,
        )
