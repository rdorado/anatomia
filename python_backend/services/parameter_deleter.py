"""Safe deletion eligibility verification and YAML removal for unbound draft parameters (ANAT-224D.2).

Enforces conservative deletion eligibility against a freshly computed
ANAT-224D.1 dependency analysis report and removes only the target parameter
entry from ``parameters.yaml`` while preserving categories, all remaining
parameters, parameter insertion order, and unrelated top-level YAML fields.
"""

from __future__ import annotations

import copy
from typing import Any, Dict, Mapping, Optional, Tuple

from ..core.serialization.yaml_loader import YAMLLoadError, dump_yaml, load_yaml_string
from ..schemas.model_schema import ORIGIN_USER_DEFINED, ModelDefinition
from ..schemas.parameter_schema import SchemaValidationError, parse_parameter_definitions


def evaluate_parameter_deletion_eligibility(
    model: ModelDefinition,
    parameter_id: str,
    dependency_report: Mapping[str, Any],
) -> Optional[Tuple[str, str]]:
    """Return ``None`` if `parameter_id` may be safely deleted, else ``(code, message)``.

    Deletion is permitted ONLY when every strict ANAT-224D.2 invariant holds:
    1. Model is an editable user-defined draft.
    2. Parameter exists in the model.
    3. ``bindingStatus == "unbound"`` (bound procedural parameters are never deletable).
    4. All required dependency sources were completely analyzed (``analysisComplete is True``).
    5. Dependency analysis reports ``safetyStatus == "potentially_safe"``
       (``caution`` and ``blocked`` are strictly non-deletable).
    6. Zero known references, zero blocking reasons, and zero warnings exist.
    """
    if (
        model.origin != ORIGIN_USER_DEFINED
        or model.status != "draft"
        or not model.draft_id
    ):
        return (
            "read_only_model",
            f"Model '{model.model_id}' ({model.origin}, {model.status}) is read-only and cannot be modified.",
        )

    pdef = model.parameters.get(parameter_id)
    if pdef is None:
        return (
            "parameter_not_found",
            f"Parameter '{parameter_id}' not found in model '{model.model_id}'.",
        )

    safety = dependency_report.get("deletionSafety")
    if not isinstance(safety, Mapping):
        return (
            "incomplete_dependency_analysis",
            "Dependency analysis report is missing safety classification; deletion blocked.",
        )

    counts = dependency_report.get("counts")
    if not isinstance(counts, Mapping):
        return (
            "incomplete_dependency_analysis",
            "Dependency analysis report is missing reference counts; deletion blocked.",
        )

    analysis_complete = dependency_report.get("analysisComplete") is True
    incomplete_sources = dependency_report.get("incompleteSources") or []
    blocking_reasons = safety.get("blockingReasons") or []
    warnings = safety.get("warnings") or []
    safety_status = safety.get("safetyStatus")
    total_refs = int(counts.get("totalReferences", 0))

    if not analysis_complete or len(incomplete_sources) > 0:
        first_issue = (
            incomplete_sources[0].get("message")
            if incomplete_sources and isinstance(incomplete_sources[0], Mapping)
            else None
        )
        msg = (
            f"Cannot delete parameter '{parameter_id}': dependency analysis is incomplete."
            + (f" {first_issue}" if first_issue else "")
        )
        return ("incomplete_dependency_analysis", msg)

    if pdef.binding_status != "unbound" or dependency_report.get("bindingStatus") != "unbound":
        return (
            "bound_parameter_protected",
            (
                f"Cannot delete parameter '{parameter_id}': parameter has bindingStatus "
                f"'{pdef.binding_status}' and is protected from deletion."
            ),
        )

    if safety_status == "caution":
        first_warn = (
            warnings[0].get("message")
            if warnings and isinstance(warnings[0], Mapping)
            else None
        )
        msg = (
            f"Cannot delete parameter '{parameter_id}': deletion safety is 'caution'."
            + (f" {first_warn}" if first_warn else "")
        )
        return ("deletion_blocked_caution", msg)

    if safety_status != "potentially_safe" or safety.get("potentiallySafeToDelete") is not True:
        first_block = (
            blocking_reasons[0].get("message")
            if blocking_reasons and isinstance(blocking_reasons[0], Mapping)
            else None
        )
        code = "parameter_has_dependencies" if total_refs > 0 else "deletion_blocked"
        msg = (
            f"Cannot delete parameter '{parameter_id}': deletion is blocked."
            + (f" {first_block}" if first_block else "")
        )
        return (code, msg)

    if len(blocking_reasons) > 0:
        first_block = (
            blocking_reasons[0].get("message")
            if isinstance(blocking_reasons[0], Mapping)
            else "Blocking dependency detected."
        )
        return (
            "parameter_has_dependencies" if total_refs > 0 else "deletion_blocked",
            f"Cannot delete parameter '{parameter_id}': {first_block}",
        )

    if len(warnings) > 0:
        first_warn = (
            warnings[0].get("message")
            if isinstance(warnings[0], Mapping)
            else "Compatibility warning detected."
        )
        return (
            "deletion_blocked_caution",
            f"Cannot delete parameter '{parameter_id}': {first_warn}",
        )

    if total_refs > 0:
        return (
            "parameter_has_dependencies",
            f"Cannot delete parameter '{parameter_id}': {total_refs} reference(s) still exist.",
        )

    if safety.get("deletable") is not True:
        return (
            "deletion_blocked",
            f"Cannot delete parameter '{parameter_id}': parameter did not satisfy deletion safety checks.",
        )

    return None


def remove_parameter_from_yaml(
    parameters_yaml_text: str,
    parameter_id: str,
) -> str:
    """Remove only `parameter_id` from parameters.yaml while preserving all other YAML data.

    Preserves unrelated top-level YAML keys, all category definitions, all other
    parameter definitions, and exact remaining parameter insertion order.
    Validates the resulting complete document via ``parse_parameter_definitions()``
    and round-trip YAML parsing before returning.
    """
    raw_doc = load_yaml_string(parameters_yaml_text, source="parameters.yaml")
    if not isinstance(raw_doc, dict):
        raise SchemaValidationError("Draft parameters.yaml must be a YAML mapping.")

    params_map = raw_doc.get("parameters")
    if not isinstance(params_map, dict):
        raise SchemaValidationError("Draft parameters.yaml must contain a 'parameters' mapping.")

    if parameter_id not in params_map:
        raise KeyError(parameter_id)

    updated_doc = copy.deepcopy(raw_doc)
    del updated_doc["parameters"][parameter_id]

    # Validate the resulting parameter schema completely before serialization
    parse_parameter_definitions(updated_doc, "parameters.yaml")

    serialized = dump_yaml(updated_doc)
    reparsed = load_yaml_string(serialized, source="parameters.yaml")
    if not isinstance(reparsed, dict) or not isinstance(reparsed.get("parameters"), dict):
        raise YAMLLoadError("Serialized parameters.yaml failed round-trip verification.")
    if parameter_id in reparsed["parameters"]:
        raise YAMLLoadError(f"Parameter '{parameter_id}' remained after YAML removal.")
    parse_parameter_definitions(reparsed, "parameters.yaml")
    return serialized
