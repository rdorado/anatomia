"""Read-only parameter-to-binding target validation, dependency index, and inspection service (ANAT-306A).

Validates `parameter_targets.yaml` records against the live model's:
- Parameter registry (`model.parameters`) including type, bounds, scope, and lifecycle
- Authoritative `geometry_bindings.yaml` (`model.geometry_bindings`) and its
  validated semantic region + verified immutable asset/topology dependencies
- Optional plugin-extensible compatibility contract
  (`ModelFamilyPlugin.get_parameter_target_compatibility(model)`)

Provides strictly read-only dependency reporting and deletion-guard helpers:
- Parameter -> enabled targets (`inspect_parameter_target_dependencies`)
- Binding -> enabled targets (`inspect_binding_target_dependencies`)
- Full dependency index (`build_parameter_target_dependency_index`)
- Read-only `GET /api/models/{model_id}/parameter-targets` handler (`ParameterTargetService`)

Architectural Invariants:
- Never mutates disk, snapshots, CURRENT pointers, revisions, or shared caches
  (`CompositionEngine` and metric-graph caches are never touched).
- Disabled targets (`enabled: false`) remain validated and visible in `targets[]`,
  but do NOT participate in active dependency reporting (`byParameter`/`byBinding`)
  and do NOT block parameter or binding deletion.
- Active targets (`enabled: true`) referencing a deprecated parameter are rejected
  with `deprecated_parameter_target` (including replacement guidance when available);
  disabled targets referencing a deprecated parameter emit a non-blocking warning
  (`deprecated_parameter_disabled_target`) so existing disabled records stay valid.
- Iterative processing only; pure Python 3.10+ standard library only; zero `eval`/`exec`.
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from ..models.draft_storage import (
    DraftStorage,
    validate_safe_identifier,
)
from ..models.registry import PluginNotFoundError, PluginRegistry
from ..schemas.geometry_binding_schema import (
    GeometryBindingValidationError,
    is_valid_binding_id,
)
from ..schemas.model_schema import ORIGIN_USER_DEFINED, ModelDefinition
from ..schemas.parameter_schema import ParameterDefinition
from ..schemas.parameter_target_schema import (
    DEFAULT_MAPPING_TYPE,
    DEFAULT_TARGET_PAGE_LIMIT,
    MAX_PARAMETER_TARGETS,
    MAX_TARGET_PAGE_LIMIT,
    PARAM_ID_RE,
    PARAMETER_TARGET_FILENAME,
    VALID_PARAMETER_TARGET_MAPPING_TYPES,
    ParameterTargetDiagnostic,
    ParameterTargetDocument,
    ParameterTargetRecord,
    ParameterTargetValidationError,
)
from .geometry_binding_service import validate_model_geometry_bindings
from .mesh_topology import TOPOLOGY_SCHEMA_VERSION
from .model_service import ModelService

DEFAULT_COMPATIBILITY_RULES: Dict[str, Any] = {
    "mappingTypes": {
        DEFAULT_MAPPING_TYPE: {
            "allowedParameterTypes": ("float", "integer"),
            "requireFiniteBounds": True,
        },
    },
    "allowDeprecatedActiveTargets": False,
}


def _resolve_compatibility_rules(
    model: ModelDefinition,
    registry: Optional[PluginRegistry] = None,
) -> Dict[str, Any]:
    """Resolve plugin-extensible compatibility rules with safe model-independent defaults."""
    if registry is not None:
        try:
            plugin = registry.get_family(model.plugin)
        except PluginNotFoundError:
            plugin = None
        if plugin is not None and hasattr(plugin, "get_parameter_target_compatibility"):
            raw = plugin.get_parameter_target_compatibility(model)
            if isinstance(raw, dict) and isinstance(raw.get("mappingTypes"), dict):
                return raw
    return DEFAULT_COMPATIBILITY_RULES


def _validate_numeric_bounds(
    pdef: ParameterDefinition,
    *,
    path: str,
) -> Optional[ParameterTargetDiagnostic]:
    """Verify scalar numeric parameter has finite min/max bounds with min < max and in-range default."""
    if (
        pdef.min_value is None
        or pdef.max_value is None
        or isinstance(pdef.min_value, bool)
        or isinstance(pdef.max_value, bool)
    ):
        return ParameterTargetDiagnostic(
            severity="error",
            code="invalid_parameter_bounds",
            path=path,
            message=(
                f"Parameter '{pdef.id}' must declare finite numeric min and max bounds "
                "for deformation_input targeting."
            ),
        )
    try:
        min_v = float(pdef.min_value)
        max_v = float(pdef.max_value)
    except (TypeError, ValueError):
        return ParameterTargetDiagnostic(
            severity="error",
            code="invalid_parameter_bounds",
            path=path,
            message=f"Parameter '{pdef.id}' has non-numeric min/max bounds.",
        )

    if not (math.isfinite(min_v) and math.isfinite(max_v)):
        return ParameterTargetDiagnostic(
            severity="error",
            code="invalid_parameter_bounds",
            path=path,
            message=f"Parameter '{pdef.id}' bounds must be finite numbers.",
        )
    if min_v >= max_v:
        return ParameterTargetDiagnostic(
            severity="error",
            code="invalid_parameter_bounds",
            path=path,
            message=(
                f"Parameter '{pdef.id}' must have strictly ordered finite bounds "
                f"(min={min_v} < max={max_v}) to drive a deformation input."
            ),
        )
    if isinstance(pdef.default, bool) or not isinstance(pdef.default, (int, float)):
        return ParameterTargetDiagnostic(
            severity="error",
            code="invalid_parameter_bounds",
            path=path,
            message=f"Parameter '{pdef.id}' default value must be numeric.",
        )
    default_v = float(pdef.default)
    if not math.isfinite(default_v) or default_v < min_v or default_v > max_v:
        return ParameterTargetDiagnostic(
            severity="error",
            code="invalid_parameter_bounds",
            path=path,
            message=(
                f"Parameter '{pdef.id}' default ({default_v}) must be finite and within "
                f"[{min_v}, {max_v}]."
            ),
        )
    return None


def _validate_parameter_scope(
    model: ModelDefinition,
    pdef: ParameterDefinition,
    *,
    path: str,
) -> Optional[ParameterTargetDiagnostic]:
    """Verify parameter scope and component references are compatible with `model`."""
    if pdef.scope not in ("global", "family", "component"):
        return ParameterTargetDiagnostic(
            severity="error",
            code="incompatible_parameter_scope",
            path=path,
            message=f"Parameter '{pdef.id}' has unsupported scope {pdef.scope!r}.",
        )
    if pdef.scope == "component":
        if pdef.component and pdef.component not in model.components:
            return ParameterTargetDiagnostic(
                severity="error",
                code="incompatible_parameter_scope",
                path=path,
                message=(
                    f"Parameter '{pdef.id}' declares unknown component '{pdef.component}' "
                    f"in model '{model.model_id}'."
                ),
            )
    for cid in pdef.affects_components:
        if cid not in model.components:
            return ParameterTargetDiagnostic(
                severity="error",
                code="incompatible_parameter_scope",
                path=path,
                message=(
                    f"Parameter '{pdef.id}' references unknown component '{cid}' in affectsComponents."
                ),
            )
    return None


def validate_model_parameter_targets(
    model: ModelDefinition,
    *,
    registry: Optional[PluginRegistry] = None,
    draft_storage: Optional[DraftStorage] = None,
    blob_root_override: Optional[Path] = None,
    validate_bindings: bool = True,
    max_targets: int = MAX_PARAMETER_TARGETS,
    raise_on_error: bool = True,
) -> List[ParameterTargetDiagnostic]:
    """Validate all parameter target references, compatibility, lifecycle, and binding integrity.

    Checks for every target in `model.parameter_targets.targets`:
    1. Enforces iterative target count budget (`<= max_targets`).
    2. When `validate_bindings=True`, fails closed on invalid `geometry_bindings.yaml`
       or tampered/missing asset blobs (reusing ANAT-305A `validate_model_geometry_bindings`).
    3. `parameterId` exists in `model.parameters`.
    4. `bindingId` exists in `model.geometry_bindings` and its region/asset/topology
       identity remains valid in the same model.
    5. `mappingType` is supported by the resolved compatibility contract.
    6. Parameter `type` is compatible with `mappingType` (rejecting boolean/string/enum/
       color/vector for `deformation_input`).
    7. Parameter numeric bounds are finite and valid (`min < max`, finite in-range default).
    8. Parameter `scope` and component references are compatible with `model`.
    9. Parameter lifecycle state:
       - Inconsistent lifecycle metadata -> error `invalid_parameter_lifecycle`.
       - Deprecated parameter on an enabled target -> error `deprecated_parameter_target`
         (citing `replacementParameter` when present).
       - Deprecated parameter on a disabled target -> non-blocking warning
         `deprecated_parameter_disabled_target`.
    """
    doc: ParameterTargetDocument = model.parameter_targets
    if not doc.targets:
        return []

    diagnostics: List[ParameterTargetDiagnostic] = []
    if len(doc.targets) > max_targets:
        diag = ParameterTargetDiagnostic(
            severity="error",
            code="target_count_exceeded",
            path="targets",
            message=(
                f"Parameter target count ({len(doc.targets)}) exceeds maximum allowed "
                f"limit ({max_targets})."
            ),
        )
        if raise_on_error:
            raise ParameterTargetValidationError(
                f"{PARAMETER_TARGET_FILENAME}: {diag.message}", [diag]
            )
        return [diag]

    # Fail closed if underlying geometry bindings or their verified blobs are invalid
    if validate_bindings and model.geometry_bindings.bindings:
        try:
            binding_diags = validate_model_geometry_bindings(
                model,
                draft_storage=draft_storage,
                blob_root_override=blob_root_override,
                raise_on_error=True,
            )
            for bd in binding_diags:
                if bd.severity == "error":
                    diagnostics.append(
                        ParameterTargetDiagnostic(
                            severity="error",
                            code="invalid_binding_dependency",
                            path="targets",
                            message=f"Geometry binding dependency invalid: {bd.message}",
                        )
                    )
        except GeometryBindingValidationError as exc:
            diag = ParameterTargetDiagnostic(
                severity="error",
                code="invalid_binding_dependency",
                path="targets",
                message=f"Geometry binding validation failed: {exc}",
            )
            if raise_on_error:
                raise ParameterTargetValidationError(
                    f"{PARAMETER_TARGET_FILENAME}: {diag.message}", [diag]
                ) from exc
            diagnostics.append(diag)

    compat = _resolve_compatibility_rules(model, registry=registry)
    mapping_rules: Dict[str, Any] = compat.get("mappingTypes", {})
    allow_deprecated_active = bool(compat.get("allowDeprecatedActiveTargets", False))

    known_params = model.parameters
    known_bindings = model.geometry_bindings.by_id()
    known_regions = model.semantic_regions.by_id()
    known_assets = model.assets

    for idx, rec in enumerate(doc.targets):
        tpath = f"targets[{idx}]"

        # 1. Parameter existence & compatibility
        pdef = known_params.get(rec.parameter_id)
        if pdef is None:
            diagnostics.append(
                ParameterTargetDiagnostic(
                    severity="error",
                    code="missing_parameter_reference",
                    path=f"{tpath}.parameterId",
                    message=(
                        f"Target '{rec.target_id}' references unknown parameter "
                        f"'{rec.parameter_id}' in model '{model.model_id}'."
                    ),
                )
            )
        else:
            # Mapping type & parameter type compatibility
            rule = mapping_rules.get(rec.mapping_type)
            if not isinstance(rule, dict):
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="unsupported_mapping_type",
                        path=f"{tpath}.mappingType",
                        message=(
                            f"Target '{rec.target_id}' uses unsupported mappingType "
                            f"'{rec.mapping_type}' for plugin '{model.plugin}'."
                        ),
                    )
                )
            else:
                allowed_types = tuple(rule.get("allowedParameterTypes", ()))
                if pdef.type not in allowed_types:
                    diagnostics.append(
                        ParameterTargetDiagnostic(
                            severity="error",
                            code="incompatible_parameter_type",
                            path=f"{tpath}.parameterId",
                            message=(
                                f"Target '{rec.target_id}' cannot map parameter '{pdef.id}' "
                                f"of type '{pdef.type}' to mappingType '{rec.mapping_type}' "
                                f"(allowed parameter types: {list(allowed_types)})."
                            ),
                        )
                    )
                elif rule.get("requireFiniteBounds", True):
                    bounds_diag = _validate_numeric_bounds(pdef, path=f"{tpath}.parameterId")
                    if bounds_diag is not None:
                        diagnostics.append(bounds_diag)

            # Scope compatibility
            scope_diag = _validate_parameter_scope(model, pdef, path=f"{tpath}.parameterId")
            if scope_diag is not None:
                diagnostics.append(scope_diag)

            # Lifecycle consistency & deprecated parameter policy
            if type(pdef.deprecated) is not bool or (
                not pdef.deprecated and pdef.replacement_parameter is not None
            ):
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="invalid_parameter_lifecycle",
                        path=f"{tpath}.parameterId",
                        message=(
                            f"Parameter '{pdef.id}' has an invalid lifecycle state "
                            f"(deprecated={pdef.deprecated!r}, "
                            f"replacementParameter={pdef.replacement_parameter!r})."
                        ),
                    )
                )
            elif pdef.deprecated:
                repl_hint = (
                    f" Recommended replacement: '{pdef.replacement_parameter}'."
                    if pdef.replacement_parameter
                    else ""
                )
                if rec.enabled and not allow_deprecated_active:
                    diagnostics.append(
                        ParameterTargetDiagnostic(
                            severity="error",
                            code="deprecated_parameter_target",
                            path=f"{tpath}.parameterId",
                            message=(
                                f"Enabled target '{rec.target_id}' cannot reference deprecated "
                                f"parameter '{pdef.id}'.{repl_hint} Disable this target or "
                                "migrate it to an active parameter."
                            ),
                        )
                    )
                else:
                    diagnostics.append(
                        ParameterTargetDiagnostic(
                            severity="warning",
                            code="deprecated_parameter_disabled_target",
                            path=f"{tpath}.parameterId",
                            message=(
                                f"Disabled target '{rec.target_id}' references deprecated "
                                f"parameter '{pdef.id}'.{repl_hint}"
                            ),
                        )
                    )

        # 2. Binding existence & cross-reference integrity in the same model
        binding = known_bindings.get(rec.binding_id)
        if binding is None:
            diagnostics.append(
                ParameterTargetDiagnostic(
                    severity="error",
                    code="missing_binding_reference",
                    path=f"{tpath}.bindingId",
                    message=(
                        f"Target '{rec.target_id}' references unknown geometry binding "
                        f"'{rec.binding_id}' in model '{model.model_id}'."
                    ),
                )
            )
        else:
            if binding.region_id not in known_regions:
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="invalid_binding_dependency",
                        path=f"{tpath}.bindingId",
                        message=(
                            f"Target '{rec.target_id}' references binding '{binding.binding_id}' "
                            f"whose semantic region '{binding.region_id}' is missing."
                        ),
                    )
                )
            asset_rec = known_assets.get(binding.asset_id)
            if (
                asset_rec is None
                or asset_rec.content_sha256 != binding.content_sha256
                or binding.topology_schema_version != TOPOLOGY_SCHEMA_VERSION
            ):
                diagnostics.append(
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="invalid_binding_dependency",
                        path=f"{tpath}.bindingId",
                        message=(
                            f"Target '{rec.target_id}' references binding '{binding.binding_id}' "
                            "with invalid asset or topology identity."
                        ),
                    )
                )

    errors = [d for d in diagnostics if d.severity == "error"]
    if errors and raise_on_error:
        raise ParameterTargetValidationError(
            f"{PARAMETER_TARGET_FILENAME}: {errors[0].message}",
            diagnostics,
        )
    return diagnostics


def build_parameter_target_dependency_index(model: ModelDefinition) -> Dict[str, Any]:
    """Build a strictly read-only dependency index for `model.parameter_targets`.

    Only ENABLED targets (`enabled=True`) populate active `byParameter`, `byBinding`,
    `protectedParameterIds`, and `protectedBindingIds` guards. Disabled targets are
    reported in `summary.disabledTargets` and `byTarget[targetId]` with
    `participatesInDependencies: False`.
    """
    ordered = model.parameter_targets.ordered_targets()

    by_parameter: Dict[str, Dict[str, Any]] = {}
    by_binding: Dict[str, Dict[str, Any]] = {}
    by_target: Dict[str, Dict[str, Any]] = {}
    counts_by_mapping: Dict[str, int] = {}
    enabled_count = 0
    disabled_count = 0

    for rec in ordered:
        by_target[rec.target_id] = {
            "targetId": rec.target_id,
            "parameterId": rec.parameter_id,
            "bindingId": rec.binding_id,
            "mappingType": rec.mapping_type,
            "enabled": rec.enabled,
            "participatesInDependencies": rec.enabled,
        }
        if not rec.enabled:
            disabled_count += 1
            continue

        enabled_count += 1
        counts_by_mapping[rec.mapping_type] = counts_by_mapping.get(rec.mapping_type, 0) + 1

        # Parameter -> active targets
        p_entry = by_parameter.get(rec.parameter_id)
        if p_entry is None:
            p_entry = {
                "parameterId": rec.parameter_id,
                "targetIds": [],
                "bindingIds": [],
                "mappingTypes": [],
                "targetCount": 0,
                "deletable": False,
                "blockingReason": "parameter_referenced_by_targets",
            }
            by_parameter[rec.parameter_id] = p_entry
        p_entry["targetIds"].append(rec.target_id)
        if rec.binding_id not in p_entry["bindingIds"]:
            p_entry["bindingIds"].append(rec.binding_id)
        if rec.mapping_type not in p_entry["mappingTypes"]:
            p_entry["mappingTypes"].append(rec.mapping_type)
        p_entry["targetCount"] += 1

        # Binding -> active targets
        b_entry = by_binding.get(rec.binding_id)
        if b_entry is None:
            b_entry = {
                "bindingId": rec.binding_id,
                "targetIds": [],
                "parameterIds": [],
                "mappingTypes": [],
                "targetCount": 0,
                "deletable": False,
                "blockingReason": "binding_referenced_by_targets",
            }
            by_binding[rec.binding_id] = b_entry
        b_entry["targetIds"].append(rec.target_id)
        if rec.parameter_id not in b_entry["parameterIds"]:
            b_entry["parameterIds"].append(rec.parameter_id)
        if rec.mapping_type not in b_entry["mappingTypes"]:
            b_entry["mappingTypes"].append(rec.mapping_type)
        b_entry["targetCount"] += 1

    # Normalize deterministic ordering
    for entry in by_parameter.values():
        entry["targetIds"].sort()
        entry["bindingIds"].sort()
        entry["mappingTypes"].sort()
    for entry in by_binding.values():
        entry["targetIds"].sort()
        entry["parameterIds"].sort()
        entry["mappingTypes"].sort()

    sorted_by_parameter = {pid: by_parameter[pid] for pid in sorted(by_parameter.keys())}
    sorted_by_binding = {bid: by_binding[bid] for bid in sorted(by_binding.keys())}
    sorted_by_target = {tid: by_target[tid] for tid in sorted(by_target.keys())}

    return {
        "summary": {
            "totalTargets": len(ordered),
            "enabledTargets": enabled_count,
            "disabledTargets": disabled_count,
            "targetedParameterCount": len(sorted_by_parameter),
            "targetedBindingCount": len(sorted_by_binding),
            "countsByMappingType": {
                k: counts_by_mapping[k] for k in sorted(counts_by_mapping.keys())
            },
            "protectedParameterIds": sorted(sorted_by_parameter.keys()),
            "protectedBindingIds": sorted(sorted_by_binding.keys()),
        },
        "byParameter": sorted_by_parameter,
        "byBinding": sorted_by_binding,
        "byTarget": sorted_by_target,
    }


def inspect_parameter_target_dependencies(
    model: ModelDefinition,
    parameter_id: str,
) -> Dict[str, Any]:
    """Read-only deletion-guard helper for a single parameter."""
    index = build_parameter_target_dependency_index(model)
    entry = index["byParameter"].get(parameter_id)
    if entry is None:
        return {
            "parameterId": parameter_id,
            "referenced": False,
            "targetIds": [],
            "bindingIds": [],
            "targetCount": 0,
            "deletable": True,
            "blockingReason": None,
        }
    return {
        "parameterId": parameter_id,
        "referenced": True,
        "targetIds": list(entry["targetIds"]),
        "bindingIds": list(entry["bindingIds"]),
        "targetCount": entry["targetCount"],
        "deletable": False,
        "blockingReason": "parameter_referenced_by_targets",
    }


def inspect_binding_target_dependencies(
    model: ModelDefinition,
    binding_id: str,
) -> Dict[str, Any]:
    """Read-only deletion-guard helper for a single geometry binding."""
    index = build_parameter_target_dependency_index(model)
    entry = index["byBinding"].get(binding_id)
    if entry is None:
        return {
            "bindingId": binding_id,
            "referenced": False,
            "targetIds": [],
            "parameterIds": [],
            "targetCount": 0,
            "deletable": True,
            "blockingReason": None,
        }
    return {
        "bindingId": binding_id,
        "referenced": True,
        "targetIds": list(entry["targetIds"]),
        "parameterIds": list(entry["parameterIds"]),
        "targetCount": entry["targetCount"],
        "deletable": False,
        "blockingReason": "binding_referenced_by_targets",
    }


class ParameterTargetService:
    """Strictly read-only inspection service for `GET /api/models/{model_id}/parameter-targets`."""

    def __init__(
        self,
        model_service: ModelService,
        draft_storage: Optional[DraftStorage] = None,
    ) -> None:
        self._models = model_service
        self._draft_storage = draft_storage

    def get_parameter_targets(
        self,
        model_id: str,
        *,
        summary_only: bool = False,
        offset: int = 0,
        limit: int = DEFAULT_TARGET_PAGE_LIMIT,
        parameter_id: Optional[str] = None,
        binding_id: Optional[str] = None,
        mapping_type: Optional[str] = None,
        enabled: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Return validated parameter targets and read-only dependency summary for `model_id`.

        Strictly read-only: never creates `parameter_targets.yaml`, never mutates
        disk/snapshots/revisions, and never touches procedural generation caches.
        """
        from .draft_service import InvalidDraftMetadataError

        clean_model_id = validate_safe_identifier(model_id, "model_id")

        if offset < 0:
            raise InvalidDraftMetadataError(
                "'offset' must be a non-negative integer.",
                code="invalid_request",
            )
        if limit < 1 or limit > MAX_TARGET_PAGE_LIMIT:
            raise InvalidDraftMetadataError(
                f"'limit' must be between 1 and {MAX_TARGET_PAGE_LIMIT}.",
                code="invalid_request",
            )
        if parameter_id is not None and not PARAM_ID_RE.match(parameter_id):
            raise InvalidDraftMetadataError(
                f"Invalid 'parameterId' filter {parameter_id!r}.",
                code="invalid_request",
            )
        if binding_id is not None and not is_valid_binding_id(binding_id):
            raise InvalidDraftMetadataError(
                f"Invalid 'bindingId' filter {binding_id!r}.",
                code="invalid_request",
            )
        if mapping_type is not None and mapping_type not in VALID_PARAMETER_TARGET_MAPPING_TYPES:
            raise InvalidDraftMetadataError(
                f"Invalid 'mappingType' filter {mapping_type!r}; expected one of "
                f"{list(VALID_PARAMETER_TARGET_MAPPING_TYPES)}.",
                code="invalid_request",
            )
        if enabled is not None and type(enabled) is not bool:
            raise InvalidDraftMetadataError(
                "Invalid 'enabled' filter; expected boolean.",
                code="invalid_request",
            )

        model = self._models.get_model(clean_model_id)
        diagnostics = validate_model_parameter_targets(
            model,
            registry=self._models._registry,
            draft_storage=self._draft_storage,
            validate_bindings=True,
            raise_on_error=True,
        )

        doc = model.parameter_targets
        ordered = doc.ordered_targets()

        filtered: List[ParameterTargetRecord] = []
        for rec in ordered:
            if parameter_id is not None and rec.parameter_id != parameter_id:
                continue
            if binding_id is not None and rec.binding_id != binding_id:
                continue
            if mapping_type is not None and rec.mapping_type != mapping_type:
                continue
            if enabled is not None and rec.enabled is not enabled:
                continue
            filtered.append(rec)

        total_filtered = len(filtered)
        page = filtered[offset : offset + limit]
        has_more = (offset + len(page)) < total_filtered

        serialized_targets: List[Dict[str, Any]] = []
        for rec in page:
            if summary_only:
                serialized_targets.append(
                    {
                        "targetId": rec.target_id,
                        "parameterId": rec.parameter_id,
                        "bindingId": rec.binding_id,
                        "mappingType": rec.mapping_type,
                        "enabled": rec.enabled,
                        "hasMetadata": bool(rec.metadata),
                    }
                )
            else:
                serialized_targets.append(rec.to_json())

        dependencies = build_parameter_target_dependency_index(model)
        payload: Dict[str, Any] = {
            "modelId": model.model_id,
            "modelVersion": model.model_version,
            "modelRevision": model.model_revision,
            "geometryConfigRevision": model.geometry_config_revision,
            "schemaVersion": doc.schema_version,
            "hasDocument": doc.has_document,
            "targets": serialized_targets,
            "count": len(serialized_targets),
            "totalCount": len(ordered),
            "filteredCount": total_filtered,
            "pagination": {
                "offset": offset,
                "limit": limit,
                "total": total_filtered,
                "returned": len(serialized_targets),
                "hasMore": has_more,
                "nextOffset": (offset + len(page)) if has_more else None,
            },
            "dependencies": dependencies,
            "validation": {
                "valid": True,
                "diagnostics": [d.to_json() for d in diagnostics],
            },
        }
        if model.origin == ORIGIN_USER_DEFINED and model.draft_id:
            payload["draftId"] = model.draft_id
        return payload
