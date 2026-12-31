"""Authoritative, strictly read-only complete draft validation service (ANAT-225A / ANAT-225D).

Orchestrates all existing Anatomia validation layers into a single deterministic,
structured diagnostic contract without duplicating validation logic or mutating
disk state, snapshots, CURRENT pointers, revisions, presets, or shared caches:

1. Storage / load integrity (read-only confinement & snapshot health)
2. Schema integrity (component DAG, attachment contracts, parameter replacement graph)
3. Plugin availability (family and component plugins)
4. Plugin configuration semantic validation (`ModelFamilyPlugin.validate_configuration`)
5. Hardened derived-metric expression validation (`validate_model_expressions`)
6. Procedural profile schema & station invariants (`collect_model_profile_issues`)
7. Parameter dependency & visibility source integrity (read-only AST & preset inspection)
8. Isolated non-caching Tier C geometry & attachment validation (`validate_assembly_geometry`)
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from ..core.expressions import ExpressionError
from ..core.mesh import MeshValidationError
from ..core.serialization.yaml_loader import YAMLLoadError
from ..models.attachments import AttachmentError
from ..models.base import GenerationOptions
from ..models.composition import CompositionEngine
from ..models.draft_storage import (
    ASSET_STAGING_REL,
    CURRENT_POINTER_FILENAME,
    REVISIONS_DIRNAME,
    AssetIntegrityError,
    DraftStorage,
    DraftStorageError,
    PathEscapeError,
    UnsafeIdentifierError,
    assert_path_within_root,
    is_staging_name,
    validate_safe_identifier,
)
from ..models.loader import ModelNotFoundError, load_model_definition
from ..models.registry import PluginNotFoundError, PluginRegistry
from ..plugins.human.metrics import isolated_metric_graph_evaluation
from ..schemas.model_schema import (
    ORIGIN_PACKAGED,
    ORIGIN_USER_DEFINED,
    ModelDefinition,
    compute_geometry_config_revision,
    validate_component_graph,
)
from ..schemas.parameter_schema import (
    SchemaValidationError,
    validate_parameter_replacements,
)
from ..schemas.geometry_binding_schema import (
    GEOMETRY_BINDING_FILENAME,
    GeometryBindingValidationError,
)
from ..schemas.parameter_target_schema import (
    PARAMETER_TARGET_FILENAME,
    ParameterTargetValidationError,
)
from ..schemas.semantic_region_schema import (
    SEMANTIC_REGION_FILENAME,
    SemanticRegionValidationError,
    validate_semantic_region_hierarchy,
)
from .expression_validator import (
    resolve_model_expression_sections,
    validate_model_expressions,
)
from .generation_service import sanitize_hex_color
from .geometry_validator import validate_assembly_geometry
from .model_service import ModelService
from .preset_service import PresetService
from .profile_validator import collect_model_profile_issues

STATUS_VALID = "valid"
STATUS_VALID_WITH_WARNINGS = "valid_with_warnings"
STATUS_INVALID = "invalid"
STATUS_VALIDATION_FAILED = "validation_failed"

_ABS_POSIX_PATH_RE = re.compile(r"(?<![a-zA-Z0-9_])(?:/[a-zA-Z0-9._-]+){2,}")
_ABS_WIN_PATH_RE = re.compile(r"[a-zA-Z]:\\(?:[^\s'\":]+\\)*[^\s'\":]+")

_PUBLISHING_NOTE = (
    "Publishing readiness is not evaluated in Phase 2.2; "
    "draft validation checks authoring integrity and save safety only."
)

_ATTACHMENT_CODES = frozenset(
    {
        "missing_required_attachment",
        "invalid_attachment_position",
        "invalid_attachment_rotation",
        "invalid_attachment_scale",
        "extreme_attachment_offset",
        "attachment_coordinate_mismatch",
        "invalid_attachment_dimension",
        "attachment_validation_failed",
        "broken_neck_alignment",
        "detached_head_body_seam",
        "neck_seam_radius_mismatch",
        "neck_alignment_drift",
        "neck_seam_radius_drift",
        "neck_seam_alignment_info",
    }
)


def _sanitize_message(message: str, fallback: str = "Validation check failed.") -> str:
    if not message:
        return fallback
    first_line = str(message).splitlines()[0].strip()
    if not first_line or first_line.startswith("Traceback "):
        return fallback

    def _basename_posix(match: re.Match[str]) -> str:
        raw = match.group(0)
        if raw.startswith("/api/"):
            return raw
        parts = [p for p in raw.split("/") if p]
        return parts[-1] if parts else "file"

    def _basename_win(match: re.Match[str]) -> str:
        raw = match.group(0)
        parts = [p for p in raw.split("\\") if p]
        return parts[-1] if parts else "file"

    cleaned = _ABS_WIN_PATH_RE.sub(_basename_win, first_line)
    cleaned = _ABS_POSIX_PATH_RE.sub(_basename_posix, cleaned)
    return cleaned or fallback


def _select_validation_resolution(model: ModelDefinition) -> str:
    if "low" in model.resolutions:
        return "low"
    return min(
        sorted(model.resolutions.keys()),
        key=lambda k: sum(int(v) for v in model.resolutions[k].values()),
    )


def make_diagnostic(
    severity: str,
    code: str,
    message: str,
    *,
    category: str,
    path: Optional[str] = None,
    component_id: Optional[str] = None,
    mesh_name: Optional[str] = None,
    details: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    norm_sev = severity.lower() if isinstance(severity, str) else "error"
    if norm_sev not in ("error", "warning", "info"):
        norm_sev = "info"
    item: Dict[str, Any] = {
        "severity": norm_sev,
        "code": str(code),
        "category": str(category),
        "message": _sanitize_message(str(message)),
    }
    if path:
        item["path"] = str(path)
    if component_id:
        item["componentId"] = str(component_id)
    if mesh_name:
        item["meshName"] = str(mesh_name)
    if details:
        item["details"] = dict(details)
    return item


def _infer_category_from_issue(issue: Dict[str, Any], default_category: str) -> str:
    code = str(issue.get("code", ""))
    path = str(issue.get("path", ""))
    if code in _ATTACHMENT_CODES:
        return "attachment"
    if path.startswith("profiles."):
        return "profile"
    if path.startswith("anatomy.derived") or "expression" in code:
        return "expression"
    if path.startswith("parameters."):
        return "parameter"
    if path.startswith("components."):
        return "schema"
    return default_category


def _normalize_external_issue(
    raw: Dict[str, Any],
    *,
    default_category: str,
) -> Dict[str, Any]:
    severity = str(raw.get("severity", "error")).lower()
    code = str(raw.get("code", "validation_error"))
    message = str(raw.get("message", "Validation check reported an issue."))
    path = raw.get("path")
    component_id = raw.get("componentId")
    mesh_name = raw.get("meshName")
    if not path and component_id:
        path = f"components.{component_id}.{mesh_name}" if mesh_name else f"components.{component_id}"
    category = _infer_category_from_issue(raw, default_category)
    return make_diagnostic(
        severity,
        code,
        message,
        category=category,
        path=str(path) if path else None,
        component_id=str(component_id) if component_id else None,
        mesh_name=str(mesh_name) if mesh_name else None,
        details=raw.get("details") if isinstance(raw.get("details"), dict) else None,
    )


def _dedup_add(
    diagnostics: List[Dict[str, Any]],
    seen_keys: set[Tuple[str, str, str, str]],
    item: Dict[str, Any],
) -> None:
    key = (
        str(item.get("severity", "")),
        str(item.get("code", "")),
        str(item.get("path", "")),
        str(item.get("message", "")),
    )
    if key in seen_keys:
        return
    seen_keys.add(key)
    diagnostics.append(item)


def build_validation_report(
    *,
    model_id: str,
    draft_id: Optional[str],
    origin: Optional[str],
    model_status: Optional[str],
    model_revision: Optional[str],
    geometry_config_revision: Optional[str],
    diagnostics: Sequence[Dict[str, Any]],
    stages: Dict[str, str],
    validator_exception_occurred: bool = False,
    geometry_summary: Optional[Dict[str, Any]] = None,
    recovery: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Assemble the canonical ANAT-225A structured validation response."""
    all_diags = list(diagnostics)
    errors = [d for d in all_diags if d.get("severity") == "error"]
    warnings = [d for d in all_diags if d.get("severity") == "warning"]
    info = [d for d in all_diags if d.get("severity") == "info"]

    if validator_exception_occurred:
        status = STATUS_VALIDATION_FAILED
    elif errors:
        status = STATUS_INVALID
    elif warnings:
        status = STATUS_VALID_WITH_WARNINGS
    else:
        status = STATUS_VALID

    valid = status in (STATUS_VALID, STATUS_VALID_WITH_WARNINGS)
    save_status = (
        "ready"
        if status == STATUS_VALID
        else "ready_with_warnings"
        if status == STATUS_VALID_WITH_WARNINGS
        else "blocked"
    )

    summary: Dict[str, Any] = dict(geometry_summary or {})
    summary["errorCount"] = len(errors)
    summary["warningCount"] = len(warnings)
    summary["infoCount"] = len(info)

    result: Dict[str, Any] = {
        "modelId": model_id,
        "draftId": draft_id,
        "origin": origin,
        "modelStatus": model_status,
        "modelRevision": model_revision,
        "geometryConfigRevision": geometry_config_revision,
        "status": status,
        "valid": valid,
        "readiness": {
            "readyToSave": valid,
            "saveStatus": save_status,
            "publishingEvaluated": False,
            "publishingNote": _PUBLISHING_NOTE,
        },
        "diagnostics": all_diags,
        "errors": errors,
        "warnings": warnings,
        "info": info,
        "stages": dict(stages),
        "summary": summary,
    }
    if recovery is not None:
        result["recovery"] = recovery
    return result


def _validate_visibility_and_dependencies(
    model: ModelDefinition,
    *,
    registry: PluginRegistry,
    preset_service: Optional[PresetService],
    diagnostics: List[Dict[str, Any]],
    seen_keys: set[Tuple[str, str, str, str]],
) -> str:
    """Read-only integrity check of parameter visibility rules, expression sections, and presets."""
    stage_status = "passed"

    # 1. Check visibility rules reference known parameters
    for pid in sorted(model.parameters.keys()):
        pdef = model.parameters[pid]
        vw = pdef.visible_when
        if not isinstance(vw, dict):
            continue
        if isinstance(vw.get("parameter"), str):
            target = vw["parameter"]
            if target not in model.parameters:
                stage_status = "warning"
                _dedup_add(
                    diagnostics,
                    seen_keys,
                    make_diagnostic(
                        "warning",
                        "unknown_visibility_reference",
                        f"Parameter '{pid}' visibleWhen references unknown parameter '{target}'.",
                        category="dependency",
                        path=f"parameters.{pid}.visibleWhen",
                    ),
                )
        else:
            for ref_key in sorted(vw.keys()):
                if ref_key not in model.parameters:
                    stage_status = "warning"
                    _dedup_add(
                        diagnostics,
                        seen_keys,
                        make_diagnostic(
                            "warning",
                            "unknown_visibility_reference",
                            f"Parameter '{pid}' visibleWhen references unknown parameter '{ref_key}'.",
                            category="dependency",
                            path=f"parameters.{pid}.visibleWhen",
                        ),
                    )

        for dep_id in pdef.dependencies:
            if dep_id not in model.parameters:
                stage_status = "warning"
                _dedup_add(
                    diagnostics,
                    seen_keys,
                    make_diagnostic(
                        "warning",
                        "unknown_parameter_dependency",
                        f"Parameter '{pid}' dependencies references unknown parameter '{dep_id}'.",
                        category="dependency",
                        path=f"parameters.{pid}.dependencies",
                    ),
                )

    # 2. Check plugin-declared expression sections exist and are mappings
    declared_sections, _, _, _ = resolve_model_expression_sections(model, registry=registry)
    anatomy = model.anatomy if isinstance(model.anatomy, dict) else {}
    for sec_name in declared_sections:
        if sec_name in anatomy and not isinstance(anatomy[sec_name], dict):
            stage_status = "failed"
            _dedup_add(
                diagnostics,
                seen_keys,
                make_diagnostic(
                    "error",
                    "invalid_expression_section",
                    f"Expression section 'anatomy.{sec_name}' must be a mapping.",
                    category="dependency",
                    path=f"anatomy.{sec_name}",
                ),
            )

    # 3. Check user preset storage readability (read-only; warning only if corrupt)
    if preset_service is not None:
        try:
            inspection = preset_service.inspect_presets_for_parameter(
                model,
                next(iter(model.parameters.keys()), ""),
            )
            if not inspection.get("complete", True):
                stage_status = "warning" if stage_status == "passed" else stage_status
                _dedup_add(
                    diagnostics,
                    seen_keys,
                    make_diagnostic(
                        "warning",
                        "unreadable_user_presets",
                        str(
                            inspection.get("error")
                            or "User presets file could not be read during dependency check."
                        ),
                        category="dependency",
                        path="presets.json",
                    ),
                )
        except Exception as exc:
            stage_status = "warning" if stage_status == "passed" else stage_status
            _dedup_add(
                diagnostics,
                seen_keys,
                make_diagnostic(
                    "warning",
                    "unreadable_user_presets",
                    f"Unable to inspect user presets: {exc}",
                    category="dependency",
                    path="presets.json",
                ),
            )

    return stage_status


def validate_model_definition_complete(
    model: ModelDefinition,
    *,
    registry: PluginRegistry,
    preset_service: Optional[PresetService] = None,
    draft_storage: Optional[DraftStorage] = None,
    include_geometry: bool = True,
    extra_diagnostics: Optional[Sequence[Dict[str, Any]]] = None,
    storage_stage: str = "passed",
    recovery: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Run complete, strictly read-only multi-stage validation on an in-memory ModelDefinition.

    Never mutates disk, snapshots, CURRENT, revisions, presets, or shared generation/metric caches.
    """
    diagnostics: List[Dict[str, Any]] = []
    seen_keys: set[Tuple[str, str, str, str]] = set()
    validator_exception_occurred = False

    if extra_diagnostics:
        for item in extra_diagnostics:
            _dedup_add(diagnostics, seen_keys, dict(item))

    stages: Dict[str, str] = {
        "storage": storage_stage,
        "schema": "skipped",
        "plugin": "skipped",
        "configuration": "skipped",
        "expressions": "skipped",
        "profiles": "skipped",
        "dependencies": "skipped",
        "geometry": "skipped",
    }
    geometry_summary: Dict[str, Any] = {}

    # Stage 1: Schema invariants (component DAG, attachment contracts, parameter replacements)
    schema_ok = True
    try:
        validate_component_graph(model.components, "manifest.yaml")
    except SchemaValidationError as exc:
        schema_ok = False
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "component_graph_invalid",
                str(exc),
                category="schema",
                path="components",
            ),
        )
    except Exception as exc:
        schema_ok = False
        validator_exception_occurred = True
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "validator_exception",
                f"Component graph validator raised an unexpected error: {exc}",
                category="validator",
                path="components",
            ),
        )

    for pid in sorted(model.parameters.keys()):
        pdef = model.parameters[pid]
        for cid in pdef.affects_components:
            if cid not in model.components:
                schema_ok = False
                _dedup_add(
                    diagnostics,
                    seen_keys,
                    make_diagnostic(
                        "error",
                        "unknown_component_reference",
                        f"Parameter '{pid}' affectsComponents references unknown component '{cid}'.",
                        category="parameter",
                        path=f"parameters.{pid}.affectsComponents",
                    ),
                )

    try:
        validate_parameter_replacements(model.parameters, "parameters.yaml")
    except SchemaValidationError as exc:
        schema_ok = False
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "invalid_parameter_replacement",
                str(exc),
                category="parameter",
                path="parameters",
            ),
        )
    except Exception as exc:
        schema_ok = False
        validator_exception_occurred = True
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "validator_exception",
                f"Parameter replacement validator raised an unexpected error: {exc}",
                category="validator",
                path="parameters",
            ),
        )

    try:
        region_diags = validate_semantic_region_hierarchy(model.semantic_regions.regions)
        for rdiag in region_diags:
            if rdiag.severity == "error":
                schema_ok = False
            _dedup_add(
                diagnostics,
                seen_keys,
                make_diagnostic(
                    rdiag.severity,
                    rdiag.code,
                    rdiag.message,
                    category="semantic_regions",
                    path=f"{SEMANTIC_REGION_FILENAME}:{rdiag.path}"
                    if rdiag.path
                    else SEMANTIC_REGION_FILENAME,
                ),
            )
    except Exception as exc:
        schema_ok = False
        validator_exception_occurred = True
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "validator_exception",
                f"Semantic region validator raised an unexpected error: {exc}",
                category="validator",
                path=SEMANTIC_REGION_FILENAME,
            ),
        )

    try:
        from .geometry_binding_service import validate_model_geometry_bindings

        binding_diags = validate_model_geometry_bindings(
            model,
            draft_storage=draft_storage,
            raise_on_error=False,
        )
        for bdiag in binding_diags:
            if bdiag.severity == "error":
                schema_ok = False
            _dedup_add(
                diagnostics,
                seen_keys,
                make_diagnostic(
                    bdiag.severity,
                    bdiag.code,
                    bdiag.message,
                    category="geometry_bindings",
                    path=f"{GEOMETRY_BINDING_FILENAME}:{bdiag.path}"
                    if bdiag.path
                    else GEOMETRY_BINDING_FILENAME,
                ),
            )
    except Exception as exc:
        schema_ok = False
        validator_exception_occurred = True
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "validator_exception",
                f"Geometry binding validator raised an unexpected error: {exc}",
                category="validator",
                path=GEOMETRY_BINDING_FILENAME,
            ),
        )

    try:
        from .parameter_target_service import validate_model_parameter_targets

        target_diags = validate_model_parameter_targets(
            model,
            registry=registry,
            draft_storage=draft_storage,
            validate_bindings=False,
            raise_on_error=False,
        )
        for tdiag in target_diags:
            if tdiag.severity == "error":
                schema_ok = False
            _dedup_add(
                diagnostics,
                seen_keys,
                make_diagnostic(
                    tdiag.severity,
                    tdiag.code,
                    tdiag.message,
                    category="parameter_targets",
                    path=f"{PARAMETER_TARGET_FILENAME}:{tdiag.path}"
                    if tdiag.path
                    else PARAMETER_TARGET_FILENAME,
                ),
            )
    except Exception as exc:
        schema_ok = False
        validator_exception_occurred = True
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "validator_exception",
                f"Parameter target validator raised an unexpected error: {exc}",
                category="validator",
                path=PARAMETER_TARGET_FILENAME,
            ),
        )

    stages["schema"] = "passed" if schema_ok else "failed"

    # Stage 2: Plugin availability (family + all component plugins)
    family_plugin = None
    plugin_ok = True
    try:
        family_plugin = registry.get_family(model.plugin)
    except PluginNotFoundError as exc:
        plugin_ok = False
        msg = str(exc.args[0]) if exc.args else str(exc)
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "plugin_unavailable",
                msg,
                category="plugin",
                path="manifest.plugin",
            ),
        )
    except Exception as exc:
        plugin_ok = False
        validator_exception_occurred = True
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "validator_exception",
                f"Plugin lookup failed unexpectedly: {exc}",
                category="validator",
                path="manifest.plugin",
            ),
        )

    for cid in sorted(model.components.keys()):
        comp = model.components[cid]
        try:
            registry.get_component(comp.plugin)
        except PluginNotFoundError as exc:
            plugin_ok = False
            msg = str(exc.args[0]) if exc.args else str(exc)
            _dedup_add(
                diagnostics,
                seen_keys,
                make_diagnostic(
                    "error",
                    "plugin_unavailable",
                    msg,
                    category="plugin",
                    path=f"components.{cid}.plugin",
                    component_id=cid,
                ),
            )
        except Exception as exc:
            plugin_ok = False
            validator_exception_occurred = True
            _dedup_add(
                diagnostics,
                seen_keys,
                make_diagnostic(
                    "error",
                    "validator_exception",
                    f"Component plugin lookup for '{cid}' failed unexpectedly: {exc}",
                    category="validator",
                    path=f"components.{cid}.plugin",
                    component_id=cid,
                ),
            )

    stages["plugin"] = "passed" if plugin_ok else "failed"

    # Stage 3: Plugin configuration semantic validation (Tier B)
    config_has_errors = False
    if family_plugin is not None:
        try:
            cfg_issues = family_plugin.validate_configuration(model)
            cfg_warnings = False
            for raw_issue in cfg_issues:
                if not isinstance(raw_issue, dict):
                    continue
                norm = _normalize_external_issue(raw_issue, default_category="configuration")
                _dedup_add(diagnostics, seen_keys, norm)
                if norm["severity"] == "error":
                    config_has_errors = True
                elif norm["severity"] == "warning":
                    cfg_warnings = True
            stages["configuration"] = (
                "failed" if config_has_errors else "warning" if cfg_warnings else "passed"
            )
        except Exception as exc:
            config_has_errors = True
            validator_exception_occurred = True
            stages["configuration"] = "failed"
            _dedup_add(
                diagnostics,
                seen_keys,
                make_diagnostic(
                    "error",
                    "validator_exception",
                    f"Plugin configuration validator raised an unexpected error: {exc}",
                    category="validator",
                    path="configuration",
                ),
            )

    # Stage 4: Hardened derived metric expression validation
    expr_ok = True
    try:
        validate_model_expressions(model, registry=registry)
        stages["expressions"] = "passed"
    except SchemaValidationError as exc:
        expr_ok = False
        stages["expressions"] = "failed"
        expr_cause = exc.__cause__ if isinstance(exc.__cause__, ExpressionError) else None
        err_msg = str(expr_cause) if expr_cause is not None else str(exc)
        expr_path = "anatomy"
        if expr_cause is not None and expr_cause.section and expr_cause.metric:
            expr_path = f"anatomy.{expr_cause.section}.{expr_cause.metric}"
        elif expr_cause is not None and expr_cause.section:
            expr_path = f"anatomy.{expr_cause.section}"
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "expression_validation_failed",
                err_msg,
                category="expression",
                path=expr_path,
            ),
        )
    except Exception as exc:
        expr_ok = False
        validator_exception_occurred = True
        stages["expressions"] = "failed"
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "validator_exception",
                f"Expression validator raised an unexpected error: {exc}",
                category="validator",
                path="anatomy",
            ),
        )

    # Stage 5: Procedural profile schema & station invariant validation
    profiles_ok = True
    try:
        profile_issues = collect_model_profile_issues(model, registry=registry)
        prof_warnings = False
        for raw_issue in profile_issues:
            if not isinstance(raw_issue, dict):
                continue
            norm = _normalize_external_issue(raw_issue, default_category="profile")
            _dedup_add(diagnostics, seen_keys, norm)
            if norm["severity"] == "error":
                profiles_ok = False
            elif norm["severity"] == "warning":
                prof_warnings = True
        stages["profiles"] = (
            "failed" if not profiles_ok else "warning" if prof_warnings else "passed"
        )
    except Exception as exc:
        profiles_ok = False
        validator_exception_occurred = True
        stages["profiles"] = "failed"
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "validator_exception",
                f"Profile validator raised an unexpected error: {exc}",
                category="validator",
                path="profiles",
            ),
        )

    # Stage 6: Parameter dependency & visibility source integrity (read-only)
    try:
        stages["dependencies"] = _validate_visibility_and_dependencies(
            model,
            registry=registry,
            preset_service=preset_service,
            diagnostics=diagnostics,
            seen_keys=seen_keys,
        )
    except Exception as exc:
        validator_exception_occurred = True
        stages["dependencies"] = "failed"
        _dedup_add(
            diagnostics,
            seen_keys,
            make_diagnostic(
                "error",
                "validator_exception",
                f"Dependency validator raised an unexpected error: {exc}",
                category="validator",
                path="parameters",
            ),
        )

    # Stage 7: Isolated Tier C geometry & attachment validation
    can_run_geometry = (
        include_geometry
        and schema_ok
        and plugin_ok
        and expr_ok
        and profiles_ok
        and not config_has_errors
        and not validator_exception_occurred
    )
    if can_run_geometry:
        try:
            all_components = tuple(model.components.keys())
            val_res = _select_validation_resolution(model)
            mat_defaults = (
                model.materials.get("defaults", {})
                if isinstance(model.materials, dict)
                else {}
            )
            raw_lip_int = mat_defaults.get("lipIntensity", 0.72)
            lip_intensity = (
                float(raw_lip_int)
                if isinstance(raw_lip_int, (int, float)) and not isinstance(raw_lip_int, bool)
                else 0.72
            )
            options = GenerationOptions(
                resolution=val_res,
                enabled_components=all_components,
                include_body="body" in all_components,
                skin_tone_hex=sanitize_hex_color(mat_defaults.get("skinTone"), "#dfae8e"),
                lip_color_hex=sanitize_hex_color(mat_defaults.get("lipColor"), "#b66c65"),
                lip_intensity=lip_intensity,
            )

            isolated_engine = CompositionEngine(registry, max_cache_entries=0)
            with isolated_metric_graph_evaluation():
                assembly = isolated_engine.generate(
                    model,
                    model.default_values(),
                    options,
                    use_cache=False,
                )

            geom_report = validate_assembly_geometry(model, assembly, registry=registry)
            geometry_summary = dict(geom_report.summary)
            geom_has_errors = False
            geom_has_warnings = False
            for raw_issue in (*geom_report.errors, *geom_report.warnings, *geom_report.info):
                norm = _normalize_external_issue(raw_issue, default_category="geometry")
                _dedup_add(diagnostics, seen_keys, norm)
                if norm["severity"] == "error":
                    geom_has_errors = True
                elif norm["severity"] == "warning":
                    geom_has_warnings = True
            stages["geometry"] = (
                "failed" if geom_has_errors else "warning" if geom_has_warnings else "passed"
            )
        except (MeshValidationError, AttachmentError) as exc:
            stages["geometry"] = "failed"
            is_att = isinstance(exc, AttachmentError)
            _dedup_add(
                diagnostics,
                seen_keys,
                make_diagnostic(
                    "error",
                    "attachment_validation_failed" if is_att else "mesh_validation_failed",
                    str(exc),
                    category="attachment" if is_att else "geometry",
                    path="components",
                ),
            )
        except Exception as exc:
            validator_exception_occurred = True
            stages["geometry"] = "failed"
            _dedup_add(
                diagnostics,
                seen_keys,
                make_diagnostic(
                    "error",
                    "validator_exception",
                    f"Geometry validator raised an unexpected error: {exc}",
                    category="validator",
                    path="geometry",
                ),
            )

    geom_rev = model.geometry_config_revision or compute_geometry_config_revision(model)
    return build_validation_report(
        model_id=model.model_id,
        draft_id=model.draft_id,
        origin=model.origin,
        model_status=model.status,
        model_revision=model.model_revision,
        geometry_config_revision=geom_rev,
        diagnostics=diagnostics,
        stages=stages,
        validator_exception_occurred=validator_exception_occurred,
        geometry_summary=geometry_summary,
        recovery=recovery,
    )


def _classify_load_exception(
    exc: BaseException,
) -> Tuple[str, str, str, List[str]]:
    """Classify a model load failure into (code, category, path, recovery_guidance)."""
    msg = str(exc)
    lower = msg.lower()

    if isinstance(exc, PluginNotFoundError):
        return (
            "plugin_unavailable",
            "plugin",
            "manifest.plugin",
            [
                "Verify that the plugin declared in manifest.yaml and components/*.yaml is installed and registered.",
                "Reload the catalog once the required plugin is available.",
            ],
        )
    if isinstance(exc, PathEscapeError):
        return (
            "symlink_escape_detected",
            "storage",
            "draft",
            [
                "Remove symbolic links or escaping relative paths from the draft directory.",
                "Never link draft files outside ANATOMIA_DATA_DIR/models/drafts/.",
            ],
        )
    if isinstance(exc, UnsafeIdentifierError):
        return (
            "unsafe_draft_path",
            "storage",
            "draft",
            [
                "Ensure the draft directory and declared file paths use safe identifiers without traversal tokens.",
            ],
        )
    if isinstance(exc, PermissionError):
        return (
            "permission_denied",
            "storage",
            "draft",
            [
                "Check filesystem read permissions on the draft directory and its YAML files.",
                "Retry reloading after restoring file access permissions.",
            ],
        )
    if isinstance(exc, YAMLLoadError):
        path = "manifest.yaml"
        for fname in (
            "manifest.yaml",
            "parameters.yaml",
            "anatomy.yaml",
            "profiles.yaml",
            "materials.yaml",
            "assets.yaml",
            "semantic_regions.yaml",
            "geometry_bindings.yaml",
            "parameter_targets.yaml",
        ):
            if fname in lower:
                path = fname
                break
        return (
            "malformed_yaml",
            "schema",
            path,
            [
                f"Inspect {path} for YAML syntax errors, tabs, duplicate keys, tags, anchors, or invalid UTF-8.",
                "Fix the YAML syntax externally or restore from a known-good backup, then click Reload Latest.",
            ],
        )
    if isinstance(exc, AssetIntegrityError):
        return (
            "asset_integrity_error",
            "storage",
            "assets.yaml",
            [
                "A committed mesh asset blob is missing or failed SHA-256 verification.",
                "Anatomia does not auto-repair corrupted blobs; restore the immutable blob from backup externally, then click Reload Latest.",
            ],
        )
    if isinstance(exc, DraftStorageError):
        if "current" in lower:
            code = "missing_current_pointer" if "missing" in lower else "corrupt_current_pointer"
            return (
                code,
                "storage",
                CURRENT_POINTER_FILENAME,
                [
                    "Anatomia will not automatically rewrite CURRENT or select an older snapshot.",
                    "Inspect the draft directory and revisions/ snapshots externally, restore a valid CURRENT pointer if appropriate, and reload.",
                ],
            )
        if "snapshot" in lower and "missing" in lower:
            return (
                "missing_snapshot",
                "storage",
                REVISIONS_DIRNAME,
                [
                    "The snapshot referenced by CURRENT does not exist under revisions/.",
                    "Restore the missing snapshot directory from backup externally, then reload the draft.",
                ],
            )
        return (
            "storage_io_error",
            "storage",
            "draft",
            [
                "Verify draft directory integrity and filesystem availability, then reload.",
            ],
        )
    if isinstance(exc, ParameterTargetValidationError):
        return (
            "invalid_parameter_targets",
            "parameter_targets",
            PARAMETER_TARGET_FILENAME,
            [
                "Fix the invalid parameter target schema fields, parameter references, compatibility rules, or binding references in parameter_targets.yaml, then click Reload Latest.",
            ],
        )
    if isinstance(exc, GeometryBindingValidationError):
        return (
            "invalid_geometry_bindings",
            "geometry_bindings",
            GEOMETRY_BINDING_FILENAME,
            [
                "Fix the invalid geometry binding schema fields, semantic region references, or asset/topology references in geometry_bindings.yaml, then click Reload Latest.",
            ],
        )
    if isinstance(exc, SemanticRegionValidationError):
        return (
            "invalid_semantic_regions",
            "semantic_regions",
            SEMANTIC_REGION_FILENAME,
            [
                "Fix the invalid semantic region schema fields or hierarchy in semantic_regions.yaml, then click Reload Latest.",
            ],
        )
    if isinstance(exc, (SchemaValidationError, ExpressionError)):
        if "profiles.yaml" in lower or "profile" in lower or "station" in lower:
            return (
                "invalid_profile_schema",
                "profile",
                "profiles.yaml",
                [
                    "Fix the invalid profile schema or station invariants in profiles.yaml, then click Reload Latest.",
                ],
            )
        if "anatomy.yaml" in lower or "expression" in lower or "metric" in lower or isinstance(exc, ExpressionError):
            return (
                "invalid_expression_schema",
                "expression",
                "anatomy.yaml",
                [
                    "Fix the invalid derived metric expression in anatomy.yaml, then click Reload Latest.",
                ],
            )
        if "missing " in lower and ".yaml" in lower:
            return (
                "incomplete_snapshot",
                "storage",
                "manifest.yaml",
                [
                    "Restore the missing required YAML file(s) in the active snapshot directory, then reload.",
                ],
            )
        return (
            "invalid_model_schema",
            "schema",
            "manifest.yaml",
            [
                "Correct the schema validation error in the draft YAML files, then click Reload Latest.",
            ],
        )
    return (
        "validator_exception",
        "validator",
        "draft",
        [
            "An unexpected error occurred while inspecting this draft. Check application logs and reload.",
        ],
    )


class DraftValidationService:
    """Strictly read-only service validating any model or user draft on demand."""

    def __init__(
        self,
        model_service: ModelService,
        registry: PluginRegistry,
        *,
        draft_storage: Optional[DraftStorage] = None,
        preset_service: Optional[PresetService] = None,
    ) -> None:
        self._models = model_service
        self._registry = registry
        self._draft_storage = draft_storage or model_service._loader.draft_storage
        self._preset_service = preset_service

    def _inspect_draft_storage_read_only(
        self,
        draft_root: Path,
    ) -> Tuple[Optional[Path], List[Dict[str, Any]], Optional[Dict[str, Any]]]:
        """Non-destructively inspect a draft directory's storage health.

        NEVER mutates CURRENT, snapshots, or staging artifacts.
        Returns ``(content_dir_or_none, diagnostics, recovery_info_or_none)``.
        """
        diags: List[Dict[str, Any]] = []
        if self._draft_storage is None:
            return None, diags, None

        draft_id = draft_root.name
        orphaned_staging: List[str] = []
        available_snapshots: List[str] = []

        # Inspect top-level orphaned staging directories for this draft
        try:
            prefix = f".staging-{draft_id}-"
            if self._draft_storage.drafts_dir.is_dir():
                for child in sorted(self._draft_storage.drafts_dir.iterdir(), key=lambda p: p.name):
                    if child.name.startswith(prefix) and is_staging_name(child.name):
                        orphaned_staging.append(child.name)
        except OSError:
            pass

        # Inspect revisions/ staging artifacts and snapshot IDs (read-only)
        revisions_dir = draft_root / REVISIONS_DIRNAME
        has_revisions_dir = (
            os.path.lexists(revisions_dir)
            and not os.path.islink(revisions_dir)
            and revisions_dir.is_dir()
        )
        if has_revisions_dir:
            try:
                for child in sorted(revisions_dir.iterdir(), key=lambda p: p.name):
                    if is_staging_name(child.name):
                        orphaned_staging.append(f"{REVISIONS_DIRNAME}/{child.name}")
                    elif not child.is_symlink() and child.is_dir():
                        available_snapshots.append(child.name)
            except OSError:
                pass

        # Inspect assets/.staging/ orphaned upload artifacts (read-only)
        asset_staging_dir = draft_root / ASSET_STAGING_REL
        if (
            os.path.lexists(asset_staging_dir)
            and not os.path.islink(asset_staging_dir)
            and asset_staging_dir.is_dir()
        ):
            try:
                for child in sorted(asset_staging_dir.iterdir(), key=lambda p: p.name):
                    if is_staging_name(child.name):
                        orphaned_staging.append(f"assets/.staging/{child.name}")
            except OSError:
                pass

        if orphaned_staging:
            diags.append(
                make_diagnostic(
                    "warning",
                    "interrupted_staging_artifacts",
                    (
                        f"Found {len(orphaned_staging)} orphaned staging artifact(s) from an interrupted transaction. "
                        "Committed data is unaffected; Anatomia did not delete them automatically."
                    ),
                    category="storage",
                    path=REVISIONS_DIRNAME,
                    details={"orphanedStaging": orphaned_staging},
                )
            )

        pointer_path = draft_root / CURRENT_POINTER_FILENAME
        root_manifest_path = draft_root / "manifest.yaml"

        # Explicit detection of missing CURRENT when revisions/ exists without root manifest
        if has_revisions_dir and not os.path.lexists(pointer_path) and not os.path.lexists(root_manifest_path):
            msg = (
                f"Draft '{draft_id}' is missing its CURRENT pointer while versioned revisions exist. "
                "Anatomia will not automatically select an older snapshot."
            )
            diags.append(
                make_diagnostic(
                    "error",
                    "missing_current_pointer",
                    msg,
                    category="storage",
                    path=CURRENT_POINTER_FILENAME,
                    details={"availableSnapshots": available_snapshots},
                )
            )
            recovery = {
                "corrupted": True,
                "code": "missing_current_pointer",
                "autoRepaired": False,
                "availableSnapshots": available_snapshots,
                "orphanedStaging": orphaned_staging,
                "guidance": [
                    "Anatomia preserved all files under revisions/ and did not rewrite CURRENT.",
                    "Inspect revisions/ externally to verify which snapshot is authoritative, restore CURRENT if appropriate, then click Reload Latest.",
                ],
            }
            return None, diags, recovery

        try:
            content_dir = self._draft_storage.resolve_draft_content_dir(draft_root)
        except Exception as exc:
            code, category, path, guidance = _classify_load_exception(exc)
            diags.append(
                make_diagnostic(
                    "error",
                    code,
                    str(exc),
                    category=category,
                    path=path,
                )
            )
            recovery = {
                "corrupted": True,
                "code": code,
                "autoRepaired": False,
                "availableSnapshots": available_snapshots,
                "orphanedStaging": orphaned_staging,
                "guidance": guidance,
            }
            return None, diags, recovery

        recovery_info: Optional[Dict[str, Any]] = None
        # Inspect assets/.staging/ orphaned upload artifacts (read-only)
        asset_staging_dir = draft_root / ASSET_STAGING_REL
        if (
            os.path.lexists(asset_staging_dir)
            and not os.path.islink(asset_staging_dir)
            and asset_staging_dir.is_dir()
        ):
            try:
                for child in sorted(asset_staging_dir.iterdir(), key=lambda p: p.name):
                    if is_staging_name(child.name):
                        orphaned_staging.append(f"assets/.staging/{child.name}")
            except OSError:
                pass

        if orphaned_staging:
            recovery_info = {
                "corrupted": False,
                "code": "interrupted_staging_artifacts",
                "autoRepaired": False,
                "availableSnapshots": available_snapshots,
                "orphanedStaging": orphaned_staging,
                "guidance": [
                    "Committed draft state is intact.",
                    "Orphaned temporary staging files can be cleaned up safely on the next successful save or explicit recovery check.",
                ],
            }

        return content_dir, diags, recovery_info

    def _resolve_target_read_only(
        self,
        model_id: str,
    ) -> Tuple[str, Path, Optional[str], Optional[Path], List[Dict[str, Any]], Optional[Dict[str, Any]]]:
        """Resolve a model or draft strictly read-only without mutating ModelLoader caches.

        Returns ``(origin, content_dir, expected_draft_id, root_boundary, storage_diags, recovery)``.
        Raises ``ModelNotFoundError`` if no packaged or draft entry matches ``model_id``.
        """
        clean_id = validate_safe_identifier(model_id, "model_id")
        loader = self._models._loader

        # 1. Packaged models always resolve first
        packaged_dir = loader.root / clean_id
        if packaged_dir.is_dir():
            return ORIGIN_PACKAGED, packaged_dir, None, loader.root, [], None

        # 2. Check draft storage directly by draft_id (including corrupted/symlinked drafts!)
        if self._draft_storage is not None:
            drafts_dir = self._draft_storage.drafts_dir
            direct_candidate = drafts_dir / clean_id
            if os.path.lexists(direct_candidate):
                if os.path.islink(direct_candidate):
                    raise PathEscapeError(
                        f"Refusing to access draft '{clean_id}': symbolic links are not allowed in draft storage."
                    )
                if direct_candidate.is_dir():
                    safe_root = assert_path_within_root(
                        direct_candidate,
                        drafts_dir,
                        allow_equal=False,
                        reject_symlinks=True,
                        label=f"draft '{clean_id}'",
                    )
                    content_dir, storage_diags, recovery = self._inspect_draft_storage_read_only(
                        safe_root
                    )
                    if content_dir is None:
                        return (
                            ORIGIN_USER_DEFINED,
                            safe_root,
                            clean_id,
                            drafts_dir,
                            storage_diags,
                            recovery,
                        )
                    return (
                        ORIGIN_USER_DEFINED,
                        content_dir,
                        clean_id,
                        drafts_dir,
                        storage_diags,
                        recovery,
                    )

            # 3. Search discoverable user drafts by declared model_id (read-only)
            draft_entries, _ = self._draft_storage.list_draft_entries()
            for draft_id, candidate_dir in draft_entries:
                try:
                    # Peek manifest.yaml without polluting loader cache
                    manifest_path = assert_path_within_root(
                        candidate_dir / "manifest.yaml",
                        candidate_dir,
                        allow_equal=False,
                        reject_symlinks=True,
                        label="manifest.yaml",
                    )
                    if not manifest_path.is_file():
                        continue
                    from ..core.serialization.yaml_loader import load_yaml_file

                    raw_manifest = load_yaml_file(manifest_path)
                    if isinstance(raw_manifest, dict) and raw_manifest.get("model_id") == clean_id:
                        draft_root = self._draft_storage.resolve_draft_dir(draft_id)
                        content_dir, storage_diags, recovery = self._inspect_draft_storage_read_only(
                            draft_root
                        )
                        return (
                            ORIGIN_USER_DEFINED,
                            content_dir or candidate_dir,
                            draft_id,
                            drafts_dir,
                            storage_diags,
                            recovery,
                        )
                except Exception:
                    continue

        raise ModelNotFoundError(clean_id, loader.list_model_ids())

    def validate_model(
        self,
        model_id: str,
        *,
        include_geometry: bool = True,
    ) -> Dict[str, Any]:
        """Run complete read-only validation for any packaged model or user-defined draft."""
        clean_id = validate_safe_identifier(model_id, "model_id")

        try:
            (
                origin,
                content_dir,
                expected_draft_id,
                root_boundary,
                storage_diags,
                recovery,
            ) = self._resolve_target_read_only(clean_id)
        except ModelNotFoundError:
            raise
        except PermissionError:
            raise
        except (PathEscapeError, UnsafeIdentifierError, DraftStorageError) as exc:
            code, category, path, guidance = _classify_load_exception(exc)
            diag = make_diagnostic("error", code, str(exc), category=category, path=path)
            return build_validation_report(
                model_id=clean_id,
                draft_id=clean_id,
                origin=ORIGIN_USER_DEFINED,
                model_status="draft",
                model_revision=None,
                geometry_config_revision=None,
                diagnostics=[diag],
                stages={
                    "storage": "failed",
                    "schema": "skipped",
                    "plugin": "skipped",
                    "configuration": "skipped",
                    "expressions": "skipped",
                    "profiles": "skipped",
                    "dependencies": "skipped",
                    "geometry": "skipped",
                },
                recovery={
                    "corrupted": True,
                    "code": code,
                    "autoRepaired": False,
                    "availableSnapshots": [],
                    "orphanedStaging": [],
                    "guidance": guidance,
                },
            )

        # If storage inspection already found blocking corruption (e.g. missing CURRENT/snapshot)
        if any(d.get("severity") == "error" for d in storage_diags):
            return build_validation_report(
                model_id=clean_id,
                draft_id=expected_draft_id,
                origin=origin,
                model_status="draft" if origin == ORIGIN_USER_DEFINED else None,
                model_revision=None,
                geometry_config_revision=None,
                diagnostics=storage_diags,
                stages={
                    "storage": "failed",
                    "schema": "skipped",
                    "plugin": "skipped",
                    "configuration": "skipped",
                    "expressions": "skipped",
                    "profiles": "skipped",
                    "dependencies": "skipped",
                    "geometry": "skipped",
                },
                recovery=recovery,
            )

        # Load model strictly read-only without writing to ModelLoader._cache
        # Pass registry=None during initial load so we can still collect structured
        # expression/profile/plugin diagnostics cleanly in validate_model_definition_complete
        # rather than failing opaque-first on plugin lookup if possible.
        try:
            loaded_model = load_model_definition(
                content_dir,
                origin=origin,
                expected_draft_id=expected_draft_id,
                root_boundary=root_boundary,
                registry=self._registry,
                draft_storage=self._draft_storage,
            )
        except PermissionError:
            raise
        except (
            SchemaValidationError,
            YAMLLoadError,
            ExpressionError,
            DraftStorageError,
            PluginNotFoundError,
            OSError,
        ) as exc:
            code, category, path, guidance = _classify_load_exception(exc)
            diags = list(storage_diags)
            if isinstance(exc, SemanticRegionValidationError) and exc.diagnostics:
                for rdiag in exc.diagnostics:
                    diags.append(
                        make_diagnostic(
                            rdiag.severity,
                            rdiag.code,
                            rdiag.message,
                            category="semantic_regions",
                            path=f"{SEMANTIC_REGION_FILENAME}:{rdiag.path}"
                            if rdiag.path
                            else SEMANTIC_REGION_FILENAME,
                        )
                    )
            elif isinstance(exc, ParameterTargetValidationError) and exc.diagnostics:
                for tdiag in exc.diagnostics:
                    diags.append(
                        make_diagnostic(
                            tdiag.severity,
                            tdiag.code,
                            tdiag.message,
                            category="parameter_targets",
                            path=f"{PARAMETER_TARGET_FILENAME}:{tdiag.path}"
                            if tdiag.path
                            else PARAMETER_TARGET_FILENAME,
                        )
                    )
            elif isinstance(exc, GeometryBindingValidationError) and exc.diagnostics:
                for bdiag in exc.diagnostics:
                    diags.append(
                        make_diagnostic(
                            bdiag.severity,
                            bdiag.code,
                            bdiag.message,
                            category="geometry_bindings",
                            path=f"{GEOMETRY_BINDING_FILENAME}:{bdiag.path}"
                            if bdiag.path
                            else GEOMETRY_BINDING_FILENAME,
                        )
                    )
            else:
                diags.append(make_diagnostic("error", code, str(exc), category=category, path=path))
            merged_recovery = dict(recovery or {})
            merged_recovery.update(
                {
                    "corrupted": True,
                    "code": code,
                    "autoRepaired": False,
                    "guidance": guidance,
                }
            )
            merged_recovery.setdefault("availableSnapshots", [])
            merged_recovery.setdefault("orphanedStaging", [])
            return build_validation_report(
                model_id=clean_id,
                draft_id=expected_draft_id,
                origin=origin,
                model_status="draft" if origin == ORIGIN_USER_DEFINED else None,
                model_revision=None,
                geometry_config_revision=None,
                diagnostics=diags,
                stages={
                    "storage": "failed" if category == "storage" else "passed",
                    "schema": "failed"
                    if category in ("schema", "semantic_regions", "geometry_bindings", "parameter_targets")
                    else "skipped",
                    "plugin": "failed" if category == "plugin" else "skipped",
                    "configuration": "skipped",
                    "expressions": "failed" if category == "expression" else "skipped",
                    "profiles": "failed" if category == "profile" else "skipped",
                    "dependencies": "skipped",
                    "geometry": "skipped",
                },
                recovery=merged_recovery,
            )
        except Exception as exc:
            diags = list(storage_diags)
            diags.append(
                make_diagnostic(
                    "error",
                    "validator_exception",
                    f"Unexpected error while loading model for validation: {exc}",
                    category="validator",
                    path="draft",
                )
            )
            return build_validation_report(
                model_id=clean_id,
                draft_id=expected_draft_id,
                origin=origin,
                model_status="draft" if origin == ORIGIN_USER_DEFINED else None,
                model_revision=None,
                geometry_config_revision=None,
                diagnostics=diags,
                stages={
                    "storage": "passed",
                    "schema": "failed",
                    "plugin": "skipped",
                    "configuration": "skipped",
                    "expressions": "skipped",
                    "profiles": "skipped",
                    "dependencies": "skipped",
                    "geometry": "skipped",
                },
                validator_exception_occurred=True,
                recovery=recovery,
            )

        return validate_model_definition_complete(
            loaded_model,
            registry=self._registry,
            preset_service=self._preset_service,
            draft_storage=self._draft_storage,
            include_geometry=include_geometry,
            extra_diagnostics=storage_diags,
            storage_stage="passed",
            recovery=recovery,
        )
