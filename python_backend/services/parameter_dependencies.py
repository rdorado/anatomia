"""Read-only parameter dependency analysis and deletion-safety reporting service.

Inspects a model definition (and optionally user-saved presets) to locate all
known declarative references to a parameter ID and assess whether deleting the
parameter would be blocked, require caution, or appear potentially safe.

This module is strictly read-only: it never mutates YAML files, draft storage,
preset storage, or schema definitions, and it parses derived-metric expressions
exclusively through Python's AST (never `eval`/`exec`).
"""

from __future__ import annotations

import math
import os
from collections import deque
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from ..core.expressions import (
    ExpressionError,
    extract_expression_references,
)
from ..core.serialization.yaml_loader import YAMLLoadError, load_yaml_file
from ..models.draft_storage import DraftStorageError, assert_path_within_root, is_staging_name
from ..models.registry import PluginRegistry
from ..schemas.model_schema import (
    ORIGIN_USER_DEFINED,
    ComponentDescriptor,
    ModelDefinition,
)
from ..schemas.parameter_schema import DEFAULT_BINDING_STATUS, ParameterDefinition
from ..schemas.parameter_target_schema import PARAMETER_TARGET_FILENAME
from .draft_service import ParameterNotFoundError
from .expression_validator import (
    is_convention_expression_section,
    resolve_model_expression_sections,
)
from .model_service import ModelService
from .preset_service import PresetService, _compare_versions, migrate_preset_values

_VISIBILITY_OPERATOR_KEYS = frozenset({"parameter", "equals", "not", "in", "min", "max"})


def _extract_safe_expression_refs(expr: str) -> Optional[Set[str]]:
    """Parse an expression string via the core iterative AST allow-list and return referenced symbols.

    Returns ``None`` if the string is not a valid safe arithmetic expression.
    Never calls ``eval`` or ``exec``.
    """
    try:
        return extract_expression_references(expr)
    except ExpressionError:
        return None


def _is_expression_section_key(section_name: str) -> bool:
    return is_convention_expression_section(section_name)


def _analyze_referencing_definitions(
    model: ModelDefinition,
    parameter_id: str,
) -> Tuple[List[Dict[str, Any]], int, int, int]:
    """Find other parameter definitions, replacement targets, and manifest migrations referencing `parameter_id`."""
    entries: List[Dict[str, Any]] = []
    param_dep_count = 0
    migration_count = 0
    replacement_ref_count = 0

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
        if other.replacement_parameter == parameter_id:
            replacement_ref_count += 1
            entries.append(
                {
                    "kind": "replacement_target",
                    "parameterId": other.id,
                    "label": other.label,
                    "category": other.category,
                    "group": other.group,
                    "field": "replacementParameter",
                    "deprecated": other.deprecated,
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

    return entries, param_dep_count, migration_count, replacement_ref_count


def _analyze_referencing_expressions(
    model: ModelDefinition,
    parameter_id: str,
    *,
    registry: Optional[PluginRegistry] = None,
) -> Tuple[List[Dict[str, Any]], int, int, List[Dict[str, Any]]]:
    """Find direct and transitive derived-metric expressions referencing `parameter_id`.

    Uses the exact same plugin-declared expression sections and AST allow-list as
    `ModelLoader` / `expression_validator`. If a declared expression section cannot
    be analyzed (corrupt structure or unparseable expression), reports an incomplete
    analysis source rather than treating the parameter as safely unreferenced.
    """
    results: List[Dict[str, Any]] = []
    direct_count = 0
    transitive_count = 0
    incomplete_sources: List[Dict[str, Any]] = []

    if not isinstance(model.anatomy, dict):
        if model.anatomy is not None:
            incomplete_sources.append(
                {
                    "source": "derived_expressions",
                    "code": "invalid_anatomy_structure",
                    "message": "Model anatomy data is not a mapping and could not be analyzed for expression references.",
                }
            )
        return results, direct_count, transitive_count, incomplete_sources

    declared_sections, required_map, _, plugin_declared = resolve_model_expression_sections(
        model, registry=registry
    )
    declared_set = set(declared_sections)
    known_param_ids = set(model.parameters.keys())

    # Inspect every plugin-declared expression section first (plus any fallback sections)
    sections_to_inspect: List[str] = list(dict.fromkeys(declared_sections))
    if not plugin_declared:
        for sec in sorted(model.anatomy.keys()):
            if sec not in declared_set:
                sections_to_inspect.append(sec)

    for section_name in sections_to_inspect:
        is_declared = section_name in declared_set
        if section_name not in model.anatomy:
            if is_declared and required_map.get(section_name):
                incomplete_sources.append(
                    {
                        "source": f"derived_expressions:{section_name}",
                        "code": "missing_expression_section",
                        "message": f"Declared expression section '{section_name}' is missing from anatomy.yaml.",
                    }
                )
            continue

        section_val = model.anatomy[section_name]
        if not isinstance(section_val, dict):
            if is_declared:
                incomplete_sources.append(
                    {
                        "source": f"derived_expressions:{section_name}",
                        "code": "invalid_expression_section",
                        "message": f"Declared expression section '{section_name}' is not a mapping and could not be analyzed.",
                    }
                )
            continue

        metric_exprs: Dict[str, str] = {}
        metric_refs: Dict[str, Set[str]] = {}
        section_keys = {str(k) for k in section_val.keys()}

        for metric_name, raw_expr in section_val.items():
            if not isinstance(metric_name, str):
                if is_declared:
                    incomplete_sources.append(
                        {
                            "source": f"derived_expressions:{section_name}",
                            "code": "invalid_metric_key",
                            "message": f"Expression section '{section_name}' contains a non-string metric key.",
                        }
                    )
                continue

            if isinstance(raw_expr, (int, float)) and not isinstance(raw_expr, bool):
                if not math.isfinite(float(raw_expr)):
                    if is_declared:
                        incomplete_sources.append(
                            {
                                "source": f"derived_expressions:{section_name}.{metric_name}",
                                "code": "unparseable_expression",
                                "message": f"Metric '{metric_name}' in '{section_name}' has a non-finite numeric literal.",
                            }
                        )
                    continue
                metric_exprs[metric_name] = repr(float(raw_expr))
                metric_refs[metric_name] = set()
                continue

            if not isinstance(raw_expr, str):
                if is_declared:
                    incomplete_sources.append(
                        {
                            "source": f"derived_expressions:{section_name}.{metric_name}",
                            "code": "unparseable_expression",
                            "message": f"Metric '{metric_name}' in '{section_name}' has unsupported expression type '{type(raw_expr).__name__}'.",
                        }
                    )
                continue

            try:
                refs = extract_expression_references(raw_expr, metric_name)
            except ExpressionError as exc:
                if is_declared:
                    incomplete_sources.append(
                        {
                            "source": f"derived_expressions:{section_name}.{metric_name}",
                            "code": "unparseable_expression",
                            "message": f"Could not analyze expression '{section_name}.{metric_name}': {exc.reason}",
                        }
                    )
                continue

            if not is_declared:
                # For non-declared sections when no plugin is registered, only treat strings
                # as expressions when they actually reference known parameters or sibling metrics.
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

    return results, direct_count, transitive_count, incomplete_sources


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


_BINDING_REF_KEYS = frozenset(
    {"parameter", "parameterId", "parameter_id", "driver", "sourceParameter", "source_parameter"}
)
_BINDING_LIST_KEYS = frozenset({"parameters", "parameterIds", "parameter_ids", "drivers"})
_BINDING_SECTION_KEYS = frozenset({"bindings", "deformers", "regions"})
_BINDING_YAML_FILES = ("bindings.yaml", "deformers.yaml")
_BINDING_YAML_DIRS = ("bindings", "deformers")


def _scan_binding_structure(
    node: Any,
    parameter_id: str,
    *,
    source_label: str,
    location: str,
    matches: List[Dict[str, Any]],
) -> None:
    """Recursively inspect future binding/deformer structures for references to `parameter_id`."""
    if isinstance(node, dict):
        for key in sorted(node.keys(), key=str):
            val = node[key]
            key_str = str(key)
            if key_str in _BINDING_REF_KEYS and isinstance(val, str) and val == parameter_id:
                matches.append(
                    {
                        "source": source_label,
                        "location": location,
                        "field": key_str,
                        "parameterId": parameter_id,
                    }
                )
            elif key_str in _BINDING_LIST_KEYS and isinstance(val, list):
                if any(isinstance(item, str) and item == parameter_id for item in val):
                    matches.append(
                        {
                            "source": source_label,
                            "location": location,
                            "field": key_str,
                            "parameterId": parameter_id,
                        }
                    )
            else:
                child_loc = f"{location}.{key_str}" if location else key_str
                _scan_binding_structure(
                    val,
                    parameter_id,
                    source_label=source_label,
                    location=child_loc,
                    matches=matches,
                )
    elif isinstance(node, list):
        for idx, item in enumerate(node):
            _scan_binding_structure(
                item,
                parameter_id,
                source_label=source_label,
                location=f"{location}[{idx}]",
                matches=matches,
            )


def _analyze_binding_references(
    model: ModelDefinition,
    parameter_id: str,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Inspect enabled parameter targets (`parameter_targets.yaml`) and future binding/deformer definitions."""
    matches: List[Dict[str, Any]] = []
    incomplete: List[Dict[str, Any]] = []

    # 1. Enabled persistent parameter-to-binding targets (ANAT-306A)
    # Disabled targets remain in parameter_targets.yaml but do not participate in
    # active dependency reporting or block parameter deletion.
    for rec in model.parameter_targets.ordered_targets():
        if rec.enabled and rec.parameter_id == parameter_id:
            matches.append(
                {
                    "source": PARAMETER_TARGET_FILENAME,
                    "location": f"targets[{rec.target_id}]",
                    "field": "parameterId",
                    "kind": "parameter_target",
                    "targetId": rec.target_id,
                    "bindingId": rec.binding_id,
                    "mappingType": rec.mapping_type,
                    "enabled": True,
                }
            )

    if isinstance(model.anatomy, dict):
        for section_name in sorted(model.anatomy.keys()):
            if str(section_name).lower() in _BINDING_SECTION_KEYS:
                _scan_binding_structure(
                    model.anatomy[section_name],
                    parameter_id,
                    source_label="anatomy",
                    location=str(section_name),
                    matches=matches,
                )

    if model.source_dir:
        source_root = Path(model.source_dir)
        if os.path.lexists(source_root) and not source_root.is_symlink() and source_root.is_dir():
            for fname in _BINDING_YAML_FILES:
                candidate = source_root / fname
                if not os.path.lexists(candidate):
                    continue
                try:
                    safe_path = assert_path_within_root(
                        candidate,
                        source_root,
                        allow_equal=False,
                        reject_symlinks=True,
                        label=fname,
                    )
                    if safe_path.is_file():
                        parsed = load_yaml_file(safe_path)
                        _scan_binding_structure(
                            parsed,
                            parameter_id,
                            source_label=fname,
                            location=fname,
                            matches=matches,
                        )
                except (DraftStorageError, YAMLLoadError, PermissionError, OSError):
                    incomplete.append(
                        {
                            "code": "unreadable_binding_definitions",
                            "source": fname,
                            "message": f"Unable to inspect binding definitions in '{fname}'.",
                        }
                    )

            for dname in _BINDING_YAML_DIRS:
                cand_dir = source_root / dname
                if not os.path.lexists(cand_dir):
                    continue
                try:
                    safe_dir = assert_path_within_root(
                        cand_dir,
                        source_root,
                        allow_equal=False,
                        reject_symlinks=True,
                        label=dname,
                    )
                    if not safe_dir.is_dir():
                        continue
                    for child in sorted(safe_dir.iterdir(), key=lambda p: p.name):
                        if is_staging_name(child.name) or child.suffix != ".yaml":
                            continue
                        safe_child = assert_path_within_root(
                            child,
                            safe_dir,
                            allow_equal=False,
                            reject_symlinks=True,
                            label=f"{dname}/{child.name}",
                        )
                        if safe_child.is_file():
                            parsed = load_yaml_file(safe_child)
                            _scan_binding_structure(
                                parsed,
                                parameter_id,
                                source_label=f"{dname}/{child.name}",
                                location=f"{dname}/{child.name}",
                                matches=matches,
                            )
                except (DraftStorageError, YAMLLoadError, PermissionError, OSError):
                    incomplete.append(
                        {
                            "code": "unreadable_binding_definitions",
                            "source": dname,
                            "message": f"Unable to inspect binding definitions in '{dname}/'.",
                        }
                    )

    matches.sort(key=lambda item: (item["source"], item["location"], item["field"]))
    return matches, incomplete


def _analyze_preset_references(
    model: ModelDefinition,
    parameter_id: str,
    preset_service: Optional[PresetService],
    *,
    require_complete: bool = False,
) -> Tuple[List[Dict[str, Any]], int, int, int, List[Dict[str, Any]], bool]:
    """Find built-in YAML presets and user-saved presets referencing `parameter_id`."""
    incomplete: List[Dict[str, Any]] = []
    builtin_matches: List[Dict[str, Any]] = []

    for preset in model.presets:
        ver_cmp = _compare_versions(preset.model_version, model.model_version)
        version_relation = (
            "current" if ver_cmp == 0 else ("older" if ver_cmp < 0 else "newer")
        )
        matched_via_migration = False
        if parameter_id in preset.values:
            value = preset.values[parameter_id]
        else:
            migrated, _ = migrate_preset_values(model, preset.values, preset.model_version)
            if parameter_id in migrated:
                value = migrated[parameter_id]
                matched_via_migration = True
            else:
                continue

        builtin_matches.append(
            {
                "presetId": preset.id,
                "name": preset.name,
                "source": "built-in",
                "modelVersion": preset.model_version,
                "versionRelation": version_relation,
                "legacyFormat": False,
                "value": value,
                "matchedViaMigration": matched_via_migration,
            }
        )
    builtin_matches.sort(key=lambda item: (item["presetId"], item["name"]))

    # Verify built-in presets directory itself is readable and not a symlink when present
    if model.source_dir:
        presets_dir = Path(model.source_dir) / "presets"
        if os.path.lexists(presets_dir):
            if presets_dir.is_symlink():
                incomplete.append(
                    {
                        "code": "corrupt_builtin_presets",
                        "source": "builtin_presets",
                        "message": "Built-in presets directory cannot be a symbolic link.",
                    }
                )
            elif presets_dir.is_dir():
                try:
                    for pfile in sorted(presets_dir.iterdir(), key=lambda p: p.name):
                        if is_staging_name(pfile.name) or pfile.suffix != ".yaml":
                            continue
                        if pfile.is_symlink():
                            incomplete.append(
                                {
                                    "code": "corrupt_builtin_presets",
                                    "source": "builtin_presets",
                                    "message": "Built-in preset file cannot be a symbolic link.",
                                }
                            )
                            break
                except (PermissionError, OSError):
                    incomplete.append(
                        {
                            "code": "unreadable_builtin_presets",
                            "source": "builtin_presets",
                            "message": "Unable to inspect built-in presets directory.",
                        }
                    )

    user_matches: List[Dict[str, Any]] = []
    other_model_ignored = 0
    user_presets_analyzed = False

    if preset_service is not None:
        user_presets_analyzed = True
        inspection = preset_service.inspect_presets_for_parameter(model, parameter_id)
        user_matches = inspection["matches"]
        other_model_ignored = int(inspection.get("otherModelPresetCount", 0))
        if not inspection["complete"]:
            incomplete.extend(inspection.get("issues", []))
    elif require_complete:
        incomplete.append(
            {
                "code": "user_presets_unavailable",
                "source": "user_presets",
                "message": "User preset storage was not available for dependency analysis.",
            }
        )

    combined = builtin_matches + user_matches
    return (
        combined,
        len(builtin_matches),
        len(user_matches),
        other_model_ignored,
        incomplete,
        user_presets_analyzed,
    )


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
    replacement_ref_count: int,
    expression_count: int,
    visibility_count: int,
    builtin_preset_count: int,
    user_preset_count: int,
    binding_ref_count: int,
    has_toggle_ref: bool,
    has_explicit_unbound_affects: bool,
    incomplete_sources: List[Dict[str, Any]],
    analysis_complete: bool,
    total_references: int,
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

    if pdef.binding_status != "unbound":
        blocking_reasons.append(
            {
                "code": "bound_parameter",
                "category": "binding",
                "message": (
                    f"Parameter '{pdef.id}' has binding status '{pdef.binding_status}' and may be consumed directly "
                    f"by procedural plugin '{model.plugin}'."
                ),
                "count": 1,
            }
        )

    if incomplete_sources:
        first_issue = incomplete_sources[0].get("message") or "Dependency analysis could not inspect all required sources."
        blocking_reasons.append(
            {
                "code": "incomplete_dependency_analysis",
                "category": "analysis",
                "message": (
                    f"Dependency analysis is incomplete ({len(incomplete_sources)} source issue(s)): {first_issue}"
                ),
                "count": len(incomplete_sources),
            }
        )

    if binding_ref_count > 0:
        blocking_reasons.append(
            {
                "code": "referenced_by_binding",
                "category": "binding",
                "message": (
                    f"Referenced by {binding_ref_count} binding or deformer definition(s)."
                ),
                "count": binding_ref_count,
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

    if replacement_ref_count > 0:
        blocking_reasons.append(
            {
                "code": "referenced_by_replacement",
                "category": "lifecycle",
                "message": (
                    f"Referenced as 'replacementParameter' by {replacement_ref_count} "
                    "deprecated parameter definition(s)."
                ),
                "count": replacement_ref_count,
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

    deletable = (
        safety_status == "potentially_safe"
        and analysis_complete
        and pdef.binding_status == "unbound"
        and total_references == 0
        and len(blocking_reasons) == 0
        and len(warnings) == 0
    )

    return {
        "potentiallySafeToDelete": potentially_safe,
        "deletable": deletable,
        "safetyStatus": safety_status,
        "blockingReasons": blocking_reasons,
        "warnings": warnings,
    }


def analyze_parameter_dependencies(
    model: ModelDefinition,
    parameter_id: str,
    *,
    preset_service: Optional[PresetService] = None,
    registry: Optional[PluginRegistry] = None,
    require_complete: bool = False,
) -> Dict[str, Any]:
    """Analyze all known references to `parameter_id` within `model` (read-only)."""
    if parameter_id not in model.parameters:
        raise ParameterNotFoundError(model.model_id, parameter_id)

    pdef = model.parameters[parameter_id]

    ref_definitions, param_dep_count, migration_count, replacement_ref_count = (
        _analyze_referencing_definitions(model, parameter_id)
    )
    ref_expressions, direct_expr_count, transitive_expr_count, expr_incomplete = (
        _analyze_referencing_expressions(model, parameter_id, registry=registry)
    )
    visibility_deps = _analyze_visibility_dependencies(model, parameter_id)
    (
        preset_refs,
        builtin_preset_count,
        user_preset_count,
        other_model_presets_ignored,
        preset_incomplete,
        user_presets_analyzed,
    ) = _analyze_preset_references(
        model, parameter_id, preset_service, require_complete=require_complete
    )
    component_deps, has_toggle_ref, has_explicit_unbound_affects = _analyze_component_dependencies(
        model, pdef
    )
    binding_refs, binding_incomplete = _analyze_binding_references(model, parameter_id)

    incomplete_sources = expr_incomplete + preset_incomplete + binding_incomplete
    analyzed_sources: List[str] = [
        "parameter_definitions",
        "migrations",
        "derived_expressions",
        "visibility_rules",
        "builtin_presets",
        "components",
        "bindings",
    ]
    if user_presets_analyzed:
        analyzed_sources.append("user_presets")

    analysis_complete = len(incomplete_sources) == 0 and (
        user_presets_analyzed or not require_complete
    )

    total_references = (
        len(ref_definitions)
        + len(ref_expressions)
        + len(visibility_deps)
        + len(preset_refs)
        + len(component_deps)
        + len(binding_refs)
    )

    deletion_safety = _assess_deletion_safety(
        model=model,
        pdef=pdef,
        param_dep_count=param_dep_count,
        migration_count=migration_count,
        replacement_ref_count=replacement_ref_count,
        expression_count=len(ref_expressions),
        visibility_count=len(visibility_deps),
        builtin_preset_count=builtin_preset_count,
        user_preset_count=user_preset_count,
        binding_ref_count=len(binding_refs),
        has_toggle_ref=has_toggle_ref,
        has_explicit_unbound_affects=has_explicit_unbound_affects,
        incomplete_sources=incomplete_sources,
        analysis_complete=analysis_complete,
        total_references=total_references,
    )

    is_draft = model.origin == ORIGIN_USER_DEFINED and model.status == "draft"
    effective_manifest_revision = model.manifest_revision or model.revision

    return {
        "readOnlyAnalysis": True,
        "analysisComplete": analysis_complete,
        "analyzedSources": analyzed_sources,
        "incompleteSources": incomplete_sources,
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
            "deprecated": pdef.deprecated,
            "replacementParameter": pdef.replacement_parameter,
        },
        "bindingStatus": pdef.binding_status,
        "referencingDefinitions": ref_definitions,
        "referencingExpressions": ref_expressions,
        "visibilityDependencies": visibility_deps,
        "presetReferences": preset_refs,
        "componentDependencies": component_deps,
        "bindingReferences": binding_refs,
        "counts": {
            "referencingDefinitions": len(ref_definitions),
            "parameterDependencies": param_dep_count,
            "migrationReferences": migration_count,
            "replacementReferences": replacement_ref_count,
            "referencingExpressions": len(ref_expressions),
            "directExpressions": direct_expr_count,
            "transitiveExpressions": transitive_expr_count,
            "visibilityDependencies": len(visibility_deps),
            "presetReferences": len(preset_refs),
            "builtInPresets": builtin_preset_count,
            "userPresets": user_preset_count,
            "otherModelPresetsIgnored": other_model_presets_ignored,
            "componentDependencies": len(component_deps),
            "bindingReferences": len(binding_refs),
            "incompleteSources": len(incomplete_sources),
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

    def analyze(
        self,
        model_id: str,
        parameter_id: str,
        *,
        require_complete: bool = True,
    ) -> Dict[str, Any]:
        """Load `model_id` (read-only) and analyze all known references to `parameter_id`."""
        model = self._models.get_model(model_id)
        return analyze_parameter_dependencies(
            model,
            parameter_id,
            preset_service=self._presets,
            registry=self._models._registry,
            require_complete=require_complete,
        )
