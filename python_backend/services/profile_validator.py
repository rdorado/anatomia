"""Model-independent procedural profile schema & invariant validation (ANAT-224E.4A).

Validates profile sections, fixed station counts, normalized monotonic station
ordering (`s in [0, 1]`), numeric dimension bounds, strict finite non-boolean
typing, monotonic ratio sequences, fixed digit/array tuple structures, and
exact symbolic metric references against plugin-declared profile contracts.

Zero model-family-specific station counts, section names, or bounds are
hardcoded here: plugins declare their profile contracts through optional
`ModelFamilyPlugin.get_profile_schema()` / `validate_profiles()` hooks, and
plugins without profile contracts remain completely unaffected.
"""

from __future__ import annotations

import math
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

from ..models.registry import PluginNotFoundError, PluginRegistry
from ..schemas.model_schema import ModelDefinition
from ..schemas.parameter_schema import SchemaValidationError
from .expression_validator import resolve_model_expression_sections

# Documented floating-point tolerance for normalized station position checks:
# - First station must satisfy |s - 0.0| <= PROFILE_S_TOLERANCE
# - Last station must satisfy |s - 1.0| <= PROFILE_S_TOLERANCE
# - Consecutive stations must satisfy s[i] > s[i - 1] + PROFILE_S_TOLERANCE
PROFILE_S_TOLERANCE = 1e-9


def is_strict_number(value: Any) -> bool:
    """Return True for int/float while strictly excluding bool."""
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def is_strict_int(value: Any) -> bool:
    """Return True for int while strictly excluding bool."""
    return isinstance(value, int) and not isinstance(value, bool)


def make_profile_issue(
    severity: str,
    code: str,
    path: str,
    message: str,
    *,
    details: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    issue: Dict[str, Any] = {
        "severity": severity,
        "code": code,
        "path": path,
        "message": message,
    }
    if details:
        issue["details"] = details
    return issue


def _resolve_nested_mapping(root: Mapping[str, Any], dot_path: str) -> Tuple[bool, Any]:
    current: Any = root
    for part in dot_path.split("."):
        if not isinstance(current, Mapping) or part not in current:
            return False, None
        current = current[part]
    return True, current


def _validate_numeric_value(
    value: Any,
    path: str,
    spec: Mapping[str, Any],
    issues: List[Dict[str, Any]],
) -> Optional[float]:
    num_type = spec.get("type", "float")
    if num_type == "integer":
        if not is_strict_int(value):
            issues.append(
                make_profile_issue(
                    "error",
                    "invalid_field_type",
                    path,
                    f"Profile field '{path}' must be an integer (got {type(value).__name__}).",
                )
            )
            return None
        fval = float(value)
    else:
        if not is_strict_number(value):
            issues.append(
                make_profile_issue(
                    "error",
                    "invalid_field_type",
                    path,
                    f"Profile field '{path}' must be a finite number (got {type(value).__name__}).",
                )
            )
            return None
        fval = float(value)
        if not math.isfinite(fval):
            issues.append(
                make_profile_issue(
                    "error",
                    "non_finite_value",
                    path,
                    f"Profile field '{path}' must be finite (NaN/Infinity is not allowed).",
                )
            )
            return None

    if spec.get("strictlyPositive", False) and fval <= 0.0:
        code = "invalid_divisor" if spec.get("isDivisor", False) else "non_positive_value"
        issues.append(
            make_profile_issue(
                "error",
                code,
                path,
                f"Profile field '{path}' ({fval}) must be strictly positive (> 0).",
            )
        )
        return fval

    min_val = spec.get("min")
    max_val = spec.get("max")
    if min_val is not None and fval < float(min_val) - PROFILE_S_TOLERANCE:
        issues.append(
            make_profile_issue(
                "error",
                "value_out_of_bounds",
                path,
                f"Profile field '{path}' ({fval}) must be >= {min_val}.",
            )
        )
    if max_val is not None and fval > float(max_val) + PROFILE_S_TOLERANCE:
        issues.append(
            make_profile_issue(
                "error",
                "value_out_of_bounds",
                path,
                f"Profile field '{path}' ({fval}) must be <= {max_val}.",
            )
        )
    return fval


def _validate_symbolic_metric_availability(
    model: ModelDefinition,
    *,
    symbol: str,
    required_metrics: Sequence[str],
    expression_section: str,
    allowed_sections: Sequence[str],
    path: str,
    issues: List[Dict[str, Any]],
) -> None:
    if allowed_sections and expression_section not in allowed_sections:
        issues.append(
            make_profile_issue(
                "error",
                "disallowed_expression_section",
                path,
                f"Symbolic reference '{symbol}' at '{path}' targets expression section "
                f"'{expression_section}', which is not declared by the model plugin.",
            )
        )
        return

    anatomy = model.anatomy if isinstance(model.anatomy, Mapping) else {}
    section_map = anatomy.get(expression_section)
    if not isinstance(section_map, Mapping):
        issues.append(
            make_profile_issue(
                "error",
                "missing_symbolic_metric",
                path,
                f"Symbolic reference '{symbol}' at '{path}' requires expression section "
                f"'anatomy.{expression_section}', which is missing.",
            )
        )
        return

    missing = [m for m in required_metrics if m not in section_map]
    if missing:
        issues.append(
            make_profile_issue(
                "error",
                "missing_symbolic_metric",
                path,
                f"Symbolic reference '{symbol}' at '{path}' requires derived metric(s) "
                f"{missing} in 'anatomy.{expression_section}', which are missing.",
            )
        )


def _validate_tuple_list_field(
    raw_value: Any,
    path: str,
    spec: Mapping[str, Any],
    issues: List[Dict[str, Any]],
) -> None:
    if not isinstance(raw_value, (list, tuple)):
        issues.append(
            make_profile_issue(
                "error",
                "invalid_digit_structure",
                path,
                f"Profile field '{path}' must be a list of tuples.",
            )
        )
        return

    expected_count = spec.get("expectedCount")
    if expected_count is not None and len(raw_value) != int(expected_count):
        issues.append(
            make_profile_issue(
                "error",
                "invalid_digit_structure",
                path,
                f"Profile field '{path}' must contain exactly {expected_count} entries (got {len(raw_value)}).",
            )
        )
        return

    tuple_elements = spec.get("tupleElements", ())
    expected_tuple_len = len(tuple_elements)
    for idx, entry in enumerate(raw_value):
        entry_path = f"{path}[{idx}]"
        if not isinstance(entry, (list, tuple)):
            issues.append(
                make_profile_issue(
                    "error",
                    "invalid_digit_structure",
                    entry_path,
                    f"Entry '{entry_path}' must be a {expected_tuple_len}-element numeric list.",
                )
            )
            continue
        if len(entry) != expected_tuple_len:
            issues.append(
                make_profile_issue(
                    "error",
                    "invalid_digit_structure",
                    entry_path,
                    f"Entry '{entry_path}' must have exactly {expected_tuple_len} elements (got {len(entry)}).",
                )
            )
            continue
        for elem_idx, elem_spec in enumerate(tuple_elements):
            elem_name = elem_spec.get("name", str(elem_idx))
            _validate_numeric_value(entry[elem_idx], f"{entry_path}.{elem_name}", elem_spec, issues)


def _validate_fixed_array_field(
    raw_value: Any,
    path: str,
    spec: Mapping[str, Any],
    issues: List[Dict[str, Any]],
) -> None:
    if not isinstance(raw_value, (list, tuple)):
        issues.append(
            make_profile_issue(
                "error",
                "invalid_digit_structure",
                path,
                f"Profile field '{path}' must be a fixed-length numeric list.",
            )
        )
        return

    expected_len = spec.get("expectedLength")
    if expected_len is not None and len(raw_value) != int(expected_len):
        issues.append(
            make_profile_issue(
                "error",
                "invalid_digit_structure",
                path,
                f"Profile field '{path}' must have length {expected_len} (got {len(raw_value)}).",
            )
        )
        return

    elem_spec = spec.get("elementSpec", {})
    for idx, elem in enumerate(raw_value):
        _validate_numeric_value(elem, f"{path}[{idx}]", elem_spec, issues)


def _validate_station_list(
    model: ModelDefinition,
    raw_stations: Any,
    section_path: str,
    stations_spec: Mapping[str, Any],
    allowed_expr_sections: Sequence[str],
    issues: List[Dict[str, Any]],
) -> None:
    stations_path = f"{section_path}.stations"
    if not isinstance(raw_stations, list):
        issues.append(
            make_profile_issue(
                "error",
                "invalid_stations_type",
                stations_path,
                f"Profile section '{stations_path}' must be a list of station mappings.",
            )
        )
        return

    expected_count = stations_spec.get("expectedCount")
    if expected_count is not None and len(raw_stations) != int(expected_count):
        issues.append(
            make_profile_issue(
                "error",
                "station_count_mismatch",
                stations_path,
                f"Profile '{section_path}' requires exactly {expected_count} stations (got {len(raw_stations)}).",
            )
        )
        return

    tol = float(stations_spec.get("sTolerance", PROFILE_S_TOLERANCE))
    field_specs: Mapping[str, Mapping[str, Any]] = stations_spec.get("fieldSpecs", {})
    symbolic_fields: Mapping[str, Mapping[str, Any]] = stations_spec.get("symbolicFields", {})
    per_index_specs: Sequence[Mapping[str, Any]] = stations_spec.get("perIndexSpecs", ())
    relational_checks: Sequence[Tuple[str, str]] = stations_spec.get("strictlyLessPairs", ())

    prev_s: Optional[float] = None
    last_idx = len(raw_stations) - 1

    for idx, raw_st in enumerate(raw_stations):
        st_path = f"{stations_path}[{idx}]"
        if not isinstance(raw_st, Mapping):
            issues.append(
                make_profile_issue(
                    "error",
                    "invalid_station_entry",
                    st_path,
                    f"Station '{st_path}' must be a mapping.",
                )
            )
            continue

        idx_spec = per_index_specs[idx] if idx < len(per_index_specs) else {}
        required_keys = set(idx_spec.get("requiredKeys", ("s",)))
        allowed_keys = set(idx_spec.get("allowedKeys", required_keys))
        immutable_values: Mapping[str, Any] = idx_spec.get("immutableValues", {})

        for req_key in sorted(required_keys):
            if req_key not in raw_st:
                issues.append(
                    make_profile_issue(
                        "error",
                        "missing_station_field",
                        f"{st_path}.{req_key}",
                        f"Station '{st_path}' is missing required field '{req_key}'.",
                    )
                )

        for key in sorted(raw_st.keys()):
            if key not in allowed_keys:
                issues.append(
                    make_profile_issue(
                        "error",
                        "unknown_station_field",
                        f"{st_path}.{key}",
                        f"Station '{st_path}' contains unsupported structural field '{key}'.",
                    )
                )

        # Validate normalized s position & strict monotonic ordering
        if "s" in raw_st:
            s_raw = raw_st["s"]
            s_path = f"{st_path}.s"
            if not is_strict_number(s_raw):
                issues.append(
                    make_profile_issue(
                        "error",
                        "invalid_field_type",
                        s_path,
                        f"Station position '{s_path}' must be a finite number (got {type(s_raw).__name__}).",
                    )
                )
            else:
                s_val = float(s_raw)
                if not math.isfinite(s_val):
                    issues.append(
                        make_profile_issue(
                            "error",
                            "non_finite_value",
                            s_path,
                            f"Station position '{s_path}' must be finite.",
                        )
                    )
                else:
                    if s_val < -tol or s_val > 1.0 + tol:
                        issues.append(
                            make_profile_issue(
                                "error",
                                "station_s_out_of_range",
                                s_path,
                                f"Station position '{s_path}' ({s_val}) must lie within [0.0, 1.0].",
                            )
                        )
                    if idx == 0 and abs(s_val - 0.0) > tol:
                        issues.append(
                            make_profile_issue(
                                "error",
                                "invalid_first_station_s",
                                s_path,
                                f"First station '{s_path}' must be 0.0 (got {s_val}).",
                            )
                        )
                    if idx == last_idx and abs(s_val - 1.0) > tol:
                        issues.append(
                            make_profile_issue(
                                "error",
                                "invalid_last_station_s",
                                s_path,
                                f"Last station '{s_path}' must be 1.0 (got {s_val}).",
                            )
                        )
                    if prev_s is not None:
                        if abs(s_val - prev_s) <= tol:
                            issues.append(
                                make_profile_issue(
                                    "error",
                                    "duplicate_station_s",
                                    s_path,
                                    f"Duplicate station position at '{s_path}' ({s_val} == previous {prev_s}).",
                                )
                            )
                        elif s_val < prev_s - tol:
                            issues.append(
                                make_profile_issue(
                                    "error",
                                    "non_monotonic_station_s",
                                    s_path,
                                    f"Stations at '{stations_path}' must be strictly increasing by s "
                                    f"(station {idx} has s={s_val} < previous s={prev_s}).",
                                )
                            )
                    prev_s = s_val

        # Validate per-station fields (symbolic, immutable, or numeric)
        numeric_values: Dict[str, float] = {}
        for key, val in raw_st.items():
            if key == "s" or key not in allowed_keys:
                continue
            fpath = f"{st_path}.{key}"

            # Check symbolic fields (e.g. head y landmarks, chinZFront, limb mult tags)
            sym_spec = symbolic_fields.get(key)
            if sym_spec is not None and (isinstance(val, str) or key in immutable_values and isinstance(immutable_values[key], str)):
                if not isinstance(val, str) or not val.strip():
                    issues.append(
                        make_profile_issue(
                            "error",
                            "invalid_symbolic_reference",
                            fpath,
                            f"Symbolic field '{fpath}' must be a valid identifier string.",
                        )
                    )
                    continue
                symbol_map: Mapping[str, Sequence[str]] = sym_spec.get("symbols", {})
                expr_sec = str(sym_spec.get("expressionSection", ""))
                is_tag = bool(sym_spec.get("isTag", False))
                if val not in symbol_map:
                    err_code = "invalid_multiplier_tag" if is_tag else "invalid_symbolic_reference"
                    issues.append(
                        make_profile_issue(
                            "error",
                            err_code,
                            fpath,
                            f"Invalid {'multiplier tag' if is_tag else 'symbolic reference'} '{val}' at '{fpath}'. "
                            f"Allowed: {sorted(symbol_map.keys())}.",
                        )
                    )
                    continue
                if key in immutable_values and val != immutable_values[key]:
                    issues.append(
                        make_profile_issue(
                            "error",
                            "immutable_symbolic_reference_modified",
                            fpath,
                            f"Symbolic field '{fpath}' is immutable and must remain '{immutable_values[key]}' (got '{val}').",
                        )
                    )
                req_metrics = symbol_map[val]
                if req_metrics and expr_sec:
                    _validate_symbolic_metric_availability(
                        model,
                        symbol=val,
                        required_metrics=req_metrics,
                        expression_section=expr_sec,
                        allowed_sections=allowed_expr_sections,
                        path=fpath,
                        issues=issues,
                    )
                continue

            # Check exact immutable non-symbolic values (e.g. scaleAbs: True)
            if key in immutable_values:
                expected_val = immutable_values[key]
                if isinstance(expected_val, bool):
                    if not isinstance(val, bool) or val is not expected_val:
                        issues.append(
                            make_profile_issue(
                                "error",
                                "immutable_profile_field_modified",
                                fpath,
                                f"Structural station field '{fpath}' must be boolean {expected_val}.",
                            )
                        )
                    continue
                if val != expected_val or type(val) is not type(expected_val):
                    issues.append(
                        make_profile_issue(
                            "error",
                            "immutable_profile_field_modified",
                            fpath,
                            f"Structural station field '{fpath}' is immutable and must equal {expected_val!r}.",
                        )
                    )
                    continue

            fspec = field_specs.get(key)
            if fspec is not None:
                parsed = _validate_numeric_value(val, fpath, fspec, issues)
                if parsed is not None:
                    numeric_values[key] = parsed

        # Check per-station relational pairs (e.g., rxMin < rxMax)
        for lo_key, hi_key in relational_checks:
            if lo_key in numeric_values and hi_key in numeric_values:
                if numeric_values[lo_key] >= numeric_values[hi_key]:
                    issues.append(
                        make_profile_issue(
                            "error",
                            "invalid_station_bounds",
                            f"{st_path}.{lo_key}",
                            f"Station '{st_path}' requires {lo_key} ({numeric_values[lo_key]}) < {hi_key} ({numeric_values[hi_key]}).",
                        )
                    )


def validate_profile_schema_contract(
    model: ModelDefinition,
    profile_schema: Mapping[str, Any],
    *,
    registry: Optional[PluginRegistry] = None,
    allowed_expression_sections: Optional[Sequence[str]] = None,
) -> List[Dict[str, Any]]:
    """Validate `model.profiles` against a plugin-declared profile schema contract."""
    issues: List[Dict[str, Any]] = []
    profiles = model.profiles
    if not isinstance(profiles, Mapping):
        issues.append(
            make_profile_issue(
                "error",
                "invalid_profiles_root",
                "profiles",
                "profiles.yaml must be a YAML mapping.",
            )
        )
        return issues

    if allowed_expression_sections is not None:
        allowed_expr_sections: Tuple[str, ...] = tuple(str(s) for s in allowed_expression_sections)
    else:
        allowed_expr_sections, _, _, _ = resolve_model_expression_sections(model, registry=registry)

    allowed_top_keys = profile_schema.get("allowedTopLevelKeys")
    if allowed_top_keys is not None:
        allowed_top_set = set(allowed_top_keys)
        for top_key in sorted(profiles.keys()):
            if top_key not in allowed_top_set:
                issues.append(
                    make_profile_issue(
                        "error",
                        "unknown_profile_section",
                        f"profiles.{top_key}",
                        f"Unsupported top-level section '{top_key}' in profiles.yaml.",
                    )
                )

    # Optional nested container key restrictions (e.g. profiles.body allowed keys == {"torso", "arm", "leg"})
    container_allowed_keys: Mapping[str, Sequence[str]] = profile_schema.get("containerAllowedKeys", {})
    for container_path, allowed_children in container_allowed_keys.items():
        exists, container_val = _resolve_nested_mapping(profiles, container_path)
        if not exists:
            continue
        if not isinstance(container_val, Mapping):
            issues.append(
                make_profile_issue(
                    "error",
                    "invalid_profile_section",
                    f"profiles.{container_path}",
                    f"Profile container 'profiles.{container_path}' must be a mapping.",
                )
            )
            continue
        allowed_child_set = set(allowed_children)
        for child_key in sorted(container_val.keys()):
            if child_key not in allowed_child_set:
                issues.append(
                    make_profile_issue(
                        "error",
                        "unknown_profile_section",
                        f"profiles.{container_path}.{child_key}",
                        f"Unsupported section '{child_key}' inside 'profiles.{container_path}'.",
                    )
                )

    sections: Sequence[Mapping[str, Any]] = profile_schema.get("sections", ())
    for sec in sections:
        sec_key = str(sec["path"])  # e.g. "head", "body.torso", "body.arm", "body.leg"
        sec_full_path = f"profiles.{sec_key}"
        exists, sec_val = _resolve_nested_mapping(profiles, sec_key)
        if not exists:
            if sec.get("required", True):
                issues.append(
                    make_profile_issue(
                        "error",
                        "missing_profile_section",
                        sec_full_path,
                        f"Required profile section '{sec_full_path}' is missing.",
                    )
                )
            continue

        if not isinstance(sec_val, Mapping):
            issues.append(
                make_profile_issue(
                    "error",
                    "invalid_profile_section",
                    sec_full_path,
                    f"Profile section '{sec_full_path}' must be a mapping.",
                )
            )
            continue

        scalars: Mapping[str, Mapping[str, Any]] = sec.get("scalars", {})
        immutable_fields: Mapping[str, Mapping[str, Any]] = sec.get("immutableFields", {})
        tuple_lists: Mapping[str, Mapping[str, Any]] = sec.get("tupleLists", {})
        fixed_arrays: Mapping[str, Mapping[str, Any]] = sec.get("fixedArrays", {})
        stations_spec: Optional[Mapping[str, Any]] = sec.get("stations")

        expected_keys = (
            set(scalars.keys())
            | set(immutable_fields.keys())
            | set(tuple_lists.keys())
            | set(fixed_arrays.keys())
            | ({"stations"} if stations_spec is not None else set())
        )
        for key in sorted(sec_val.keys()):
            if key not in expected_keys:
                issues.append(
                    make_profile_issue(
                        "error",
                        "unknown_profile_field",
                        f"{sec_full_path}.{key}",
                        f"Unsupported structural field '{sec_full_path}.{key}' in profiles.yaml.",
                    )
                )

        # Immutable structural scalar fields (e.g. head.neckJointStationIndex == 12)
        for imm_key, imm_spec in immutable_fields.items():
            fpath = f"{sec_full_path}.{imm_key}"
            if imm_key not in sec_val:
                issues.append(
                    make_profile_issue(
                        "error",
                        "missing_profile_field",
                        fpath,
                        f"Required structural field '{fpath}' is missing.",
                    )
                )
                continue
            raw_v = sec_val[imm_key]
            expected_v = imm_spec.get("value")
            if isinstance(expected_v, int) and not isinstance(expected_v, bool):
                if not is_strict_int(raw_v):
                    issues.append(
                        make_profile_issue(
                            "error",
                            "invalid_field_type",
                            fpath,
                            f"Structural field '{fpath}' must be an integer (got {type(raw_v).__name__}).",
                        )
                    )
                    continue
            if raw_v != expected_v:
                issues.append(
                    make_profile_issue(
                        "error",
                        "immutable_profile_field_modified",
                        fpath,
                        f"Structural field '{fpath}' is immutable and must remain {expected_v!r} (got {raw_v!r}).",
                    )
                )

        # Numeric scalar fields
        parsed_scalars: Dict[str, float] = {}
        for sc_key, sc_spec in scalars.items():
            fpath = f"{sec_full_path}.{sc_key}"
            if sc_key not in sec_val:
                if sc_spec.get("required", True):
                    issues.append(
                        make_profile_issue(
                            "error",
                            "missing_profile_field",
                            fpath,
                            f"Required profile field '{fpath}' is missing.",
                        )
                    )
                continue
            parsed = _validate_numeric_value(sec_val[sc_key], fpath, sc_spec, issues)
            if parsed is not None:
                parsed_scalars[sc_key] = parsed

        # Strictly ascending ratio sequences (e.g. 0 < chestRatio < ribsRatio < waistRatio < hipRatio < pelvisRatio <= 1.0)
        for seq_spec in sec.get("monotonicSequences", ()):
            seq_keys: Sequence[str] = seq_spec.get("keys", ())
            strict_min = seq_spec.get("strictMin")
            max_inclusive = seq_spec.get("maxInclusive")
            prev_key: Optional[str] = None
            prev_val: Optional[float] = None
            for rkey in seq_keys:
                if rkey not in parsed_scalars:
                    prev_key = None
                    prev_val = None
                    continue
                rval = parsed_scalars[rkey]
                rpath = f"{sec_full_path}.{rkey}"
                if strict_min is not None and rval <= float(strict_min):
                    issues.append(
                        make_profile_issue(
                            "error",
                            "invalid_monotonic_ratios",
                            rpath,
                            f"Ratio '{rpath}' ({rval}) must be strictly greater than {strict_min}.",
                        )
                    )
                if max_inclusive is not None and rval > float(max_inclusive) + PROFILE_S_TOLERANCE:
                    issues.append(
                        make_profile_issue(
                            "error",
                            "invalid_monotonic_ratios",
                            rpath,
                            f"Ratio '{rpath}' ({rval}) must be <= {max_inclusive}.",
                        )
                    )
                if prev_val is not None and prev_key is not None and rval <= prev_val + PROFILE_S_TOLERANCE:
                    issues.append(
                        make_profile_issue(
                            "error",
                            "invalid_monotonic_ratios",
                            rpath,
                            f"Profile ratios in '{sec_full_path}' must be strictly increasing: "
                            f"{prev_key} ({prev_val}) must be < {rkey} ({rval}).",
                        )
                    )
                prev_key = rkey
                prev_val = rval

        # Fixed tuple-list structures (e.g. fingers, toes)
        for tl_key, tl_spec in tuple_lists.items():
            fpath = f"{sec_full_path}.{tl_key}"
            if tl_key not in sec_val:
                issues.append(
                    make_profile_issue(
                        "error",
                        "missing_profile_field",
                        fpath,
                        f"Required digit structure '{fpath}' is missing.",
                    )
                )
                continue
            _validate_tuple_list_field(sec_val[tl_key], fpath, tl_spec, issues)

        # Fixed numeric array structures (e.g. thumbRadii, fingerRadiiScale, flatten)
        for fa_key, fa_spec in fixed_arrays.items():
            fpath = f"{sec_full_path}.{fa_key}"
            if fa_key not in sec_val:
                issues.append(
                    make_profile_issue(
                        "error",
                        "missing_profile_field",
                        fpath,
                        f"Required profile array '{fpath}' is missing.",
                    )
                )
                continue
            _validate_fixed_array_field(sec_val[fa_key], fpath, fa_spec, issues)

        # Section-level required derived metric outputs consumed by this profile section
        for req_ref in sec.get("requiredMetricSections", ()):
            expr_sec = str(req_ref.get("expressionSection", ""))
            req_metrics = tuple(str(m) for m in req_ref.get("metrics", ()))
            if expr_sec and req_metrics:
                _validate_symbolic_metric_availability(
                    model,
                    symbol=sec_key,
                    required_metrics=req_metrics,
                    expression_section=expr_sec,
                    allowed_sections=allowed_expr_sections,
                    path=sec_full_path,
                    issues=issues,
                )

        # Station list validation
        if stations_spec is not None:
            if "stations" not in sec_val:
                issues.append(
                    make_profile_issue(
                        "error",
                        "missing_profile_field",
                        f"{sec_full_path}.stations",
                        f"Required stations list '{sec_full_path}.stations' is missing.",
                    )
                )
            else:
                _validate_station_list(
                    model,
                    sec_val["stations"],
                    sec_full_path,
                    stations_spec,
                    allowed_expr_sections,
                    issues,
                )

    return issues


def collect_model_profile_issues(
    model: ModelDefinition,
    *,
    registry: Optional[PluginRegistry] = None,
) -> List[Dict[str, Any]]:
    """Collect structured profile validation issues via optional plugin hooks."""
    if not isinstance(model.profiles, Mapping):
        return [
            make_profile_issue(
                "error",
                "invalid_profiles_root",
                "profiles",
                "profiles.yaml must be a YAML mapping.",
            )
        ]

    if registry is None:
        return []

    try:
        family_plugin = registry.get_family(model.plugin)
    except PluginNotFoundError:
        return []

    return list(family_plugin.validate_profiles(model))


def validate_model_profiles(
    model: ModelDefinition,
    *,
    registry: Optional[PluginRegistry] = None,
    source: str = "profiles.yaml",
) -> List[Dict[str, Any]]:
    """Validate `model.profiles` and raise `SchemaValidationError` on blocking errors."""
    issues = collect_model_profile_issues(model, registry=registry)
    errors = [issue for issue in issues if str(issue.get("severity", "error")).lower() == "error"]
    if errors:
        first = errors[0]
        raise SchemaValidationError(
            f"{source}: {first.get('message', 'Invalid profile configuration.')}"
        )
    return issues


def build_profile_configuration_sections(
    model: ModelDefinition,
    profile_schema: Mapping[str, Any],
) -> List[Dict[str, Any]]:
    """Convert a plugin-declared `get_profile_schema(model)` into `configurationSchema.sections` entries.

    Model-independent: derives section IDs (`profiles.<path>`), station lists,
    bounded numeric fields, and read-only structural metadata strictly from the
    plugin-declared profile contract without hardcoding any family names.
    """
    if not profile_schema or not profile_schema.get("editable", False):
        return []

    profiles = model.profiles if isinstance(model.profiles, Mapping) else {}
    target_file = str(profile_schema.get("targetFile", "profiles.yaml"))
    out_sections: List[Dict[str, Any]] = []

    for sec in profile_schema.get("sections", ()):
        if not isinstance(sec, Mapping):
            continue
        sec_path = str(sec["path"])  # e.g. "head", "body.torso", "airfoil"
        sec_id = f"profiles.{sec_path}"
        sec_editable = bool(sec.get("editable", False))
        exists, raw_sec = _resolve_nested_mapping(profiles, sec_path)
        sec_dict = raw_sec if (exists and isinstance(raw_sec, Mapping)) else {}

        fields_list: List[Dict[str, Any]] = []
        stations_meta: List[Dict[str, Any]] = []

        # 1. Section-level immutable structural fields
        for imm_key, imm_spec in sec.get("immutableFields", {}).items():
            cur_val = sec_dict.get(imm_key, imm_spec.get("value"))
            fields_list.append(
                {
                    "key": imm_key,
                    "path": f"{sec_id}.{imm_key}",
                    "stationIndex": None,
                    "label": str(imm_spec.get("label", imm_key)),
                    "description": str(imm_spec.get("description", "")),
                    "type": str(imm_spec.get("type", "integer")),
                    "default": cur_val,
                    "value": cur_val,
                    "effect": "structural",
                    "editable": False,
                    "readOnlyReason": str(
                        imm_spec.get(
                            "readOnlyReason",
                            f"Structural profile field '{imm_key}' is immutable.",
                        )
                    ),
                }
            )

        # 2. Section-level numeric scalar fields (editable or read-only topology)
        for sc_key, sc_spec in sec.get("scalars", {}).items():
            cur_val = sec_dict.get(sc_key)
            num_val = float(cur_val) if is_strict_number(cur_val) and math.isfinite(float(cur_val)) else None
            is_ed = sec_editable and bool(sc_spec.get("editable", True))
            f_entry: Dict[str, Any] = {
                "key": sc_key,
                "path": f"{sec_id}.{sc_key}",
                "stationIndex": None,
                "label": str(sc_spec.get("label", sc_key)),
                "description": str(sc_spec.get("description", "")),
                "type": str(sc_spec.get("type", "float")),
                "min": sc_spec.get("min"),
                "max": sc_spec.get("max"),
                "step": sc_spec.get("step", 0.01),
                "unit": sc_spec.get("unit"),
                "default": num_val,
                "value": num_val,
                "effect": "geometry",
                "editable": is_ed,
            }
            if sc_spec.get("strictlyPositive", False):
                f_entry["strictlyPositive"] = True
            if not is_ed:
                f_entry["readOnlyReason"] = str(
                    sc_spec.get("readOnlyReason", f"Profile field '{sc_key}' is read-only.")
                )
            fields_list.append(f_entry)

        # 3. Read-only tuple lists & fixed arrays (e.g. fingers, toes, flatten arrays)
        for tl_key, tl_spec in sec.get("tupleLists", {}).items():
            cur_val = sec_dict.get(tl_key)
            count_desc = f"{len(cur_val)} entries" if isinstance(cur_val, (list, tuple)) else "fixed structure"
            fields_list.append(
                {
                    "key": tl_key,
                    "path": f"{sec_id}.{tl_key}",
                    "stationIndex": None,
                    "label": str(tl_spec.get("label", tl_key)),
                    "description": f"Fixed tuple structure ({count_desc}).",
                    "type": "structure",
                    "default": count_desc,
                    "value": count_desc,
                    "effect": "structural",
                    "editable": False,
                    "readOnlyReason": str(
                        tl_spec.get("readOnlyReason", f"Digit/tuple structure '{tl_key}' is read-only.")
                    ),
                }
            )
        for fa_key, fa_spec in sec.get("fixedArrays", {}).items():
            cur_val = sec_dict.get(fa_key)
            count_desc = f"{len(cur_val)} values" if isinstance(cur_val, (list, tuple)) else "fixed array"
            fields_list.append(
                {
                    "key": fa_key,
                    "path": f"{sec_id}.{fa_key}",
                    "stationIndex": None,
                    "label": str(fa_spec.get("label", fa_key)),
                    "description": f"Fixed array ({count_desc}).",
                    "type": "structure",
                    "default": count_desc,
                    "value": count_desc,
                    "effect": "structural",
                    "editable": False,
                    "readOnlyReason": str(
                        fa_spec.get("readOnlyReason", f"Fixed array '{fa_key}' is read-only.")
                    ),
                }
            )

        # 4. Indexed station fields (strictly preserving fixed station count & order)
        stations_spec = sec.get("stations")
        if isinstance(stations_spec, Mapping):
            raw_stations = sec_dict.get("stations")
            station_list = raw_stations if isinstance(raw_stations, list) else []
            per_index_specs = stations_spec.get("perIndexSpecs", ())
            field_specs = stations_spec.get("fieldSpecs", {})
            symbolic_fields = stations_spec.get("symbolicFields", {})

            for idx, idx_spec in enumerate(per_index_specs):
                raw_st = station_list[idx] if idx < len(station_list) and isinstance(station_list[idx], Mapping) else {}
                st_label_hint = str(idx_spec.get("label", f"Station {idx}"))
                s_val = raw_st.get("s")
                s_num = float(s_val) if is_strict_number(s_val) and math.isfinite(float(s_val)) else None
                ro_ids: Dict[str, Any] = {}
                if s_num is not None:
                    ro_ids["s"] = s_num

                immutable_vals = idx_spec.get("immutableValues", {})
                for ik, iv in immutable_vals.items():
                    ro_ids[ik] = raw_st.get(ik, iv)

                # Station label includes index, s, and landmark/tag hint
                extra_tags = [
                    f"{k}={v}"
                    for k, v in ro_ids.items()
                    if k != "s" and not isinstance(v, bool)
                ]
                s_text = f"s={s_num:.3f}" if s_num is not None else "s=?"
                tag_suffix = f" · {', '.join(extra_tags)}" if extra_tags else ""
                stations_meta.append(
                    {
                        "index": idx,
                        "s": s_num,
                        "label": f"#{idx} {st_label_hint} ({s_text}{tag_suffix})",
                        "readOnlyIdentifiers": ro_ids,
                    }
                )

                # Always expose `s` as read-only structural field
                fields_list.append(
                    {
                        "key": "s",
                        "path": f"{sec_id}.stations.{idx}.s",
                        "stationIndex": idx,
                        "label": "Station Position (s)",
                        "description": "Normalized monotonic station coordinate in [0, 1].",
                        "type": "float",
                        "default": s_num,
                        "value": s_num,
                        "effect": "structural",
                        "editable": False,
                        "readOnlyReason": "Station 's' positions are read-only in this release.",
                    }
                )

                allowed_keys = idx_spec.get("allowedKeys", ())
                for fkey in allowed_keys:
                    if fkey == "s":
                        continue
                    cur_v = raw_st.get(fkey)
                    fpath = f"{sec_id}.stations.{idx}.{fkey}"

                    if fkey in immutable_vals or (fkey in symbolic_fields and isinstance(cur_v, str)):
                        sym_info = symbolic_fields.get(fkey, {})
                        is_tag = bool(sym_info.get("isTag", False))
                        reason = (
                            f"Multiplier tag '{fkey}' is immutable."
                            if is_tag
                            else f"Symbolic or structural station field '{fkey}' is immutable."
                        )
                        fields_list.append(
                            {
                                "key": fkey,
                                "path": fpath,
                                "stationIndex": idx,
                                "label": fkey,
                                "description": reason,
                                "type": "symbol" if isinstance(cur_v, str) else type(cur_v).__name__,
                                "default": cur_v,
                                "value": cur_v,
                                "effect": "structural",
                                "editable": False,
                                "readOnlyReason": reason,
                            }
                        )
                        continue

                    fspec = field_specs.get(fkey)
                    if isinstance(fspec, Mapping):
                        num_v = float(cur_v) if is_strict_number(cur_v) and math.isfinite(float(cur_v)) else None
                        is_ed = sec_editable and bool(fspec.get("editable", True))
                        st_field: Dict[str, Any] = {
                            "key": fkey,
                            "path": fpath,
                            "stationIndex": idx,
                            "label": str(fspec.get("label", fkey)),
                            "description": str(fspec.get("description", "")),
                            "type": str(fspec.get("type", "float")),
                            "min": fspec.get("min"),
                            "max": fspec.get("max"),
                            "step": fspec.get("step", 0.01),
                            "unit": fspec.get("unit"),
                            "default": num_v,
                            "value": num_v,
                            "effect": "geometry",
                            "editable": is_ed,
                        }
                        if fspec.get("strictlyPositive", False):
                            st_field["strictlyPositive"] = True
                        if not is_ed:
                            st_field["readOnlyReason"] = str(
                                fspec.get("readOnlyReason", f"Station field '{fkey}' is read-only.")
                            )
                        fields_list.append(st_field)

        sec_out: Dict[str, Any] = {
            "id": sec_id,
            "targetFile": target_file,
            "sectionKey": sec_path,
            "profilePath": sec_path,
            "kind": "profile",
            "label": str(sec.get("label", sec_path)),
            "description": str(sec.get("description", "")),
            "effect": "geometry",
            "editable": sec_editable and any(f.get("editable") for f in fields_list),
            "stationCount": sec.get("stationCount"),
            "stationCountLocked": bool(sec.get("stationCountLocked", True)),
            "allowAddRemoveKeys": False,
            "stations": stations_meta,
            "fields": fields_list,
        }
        if sec.get("monotonicSequences"):
            sec_out["monotonicSequences"] = [
                {
                    "keys": list(seq.get("keys", ())),
                    "strictMin": seq.get("strictMin"),
                    "maxInclusive": seq.get("maxInclusive"),
                }
                for seq in sec["monotonicSequences"]
            ]
        out_sections.append(sec_out)

    return out_sections
