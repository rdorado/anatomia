"""Validated, mtime-cached YAML loader for model definitions, variations, and presets."""

from __future__ import annotations

import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Union

from ..core.expressions import CompiledMetricGraph, ExpressionError
from ..core.serialization.yaml_loader import load_yaml_file
from ..schemas.model_schema import (
    DEFAULT_MODEL_STATUS,
    VALID_MODEL_STATUSES,
    CoordinateSystemSpec,
    MigrationSpec,
    ModelDefinition,
    ModelPreset,
    parse_component_descriptor,
    validate_component_graph,
)
from ..schemas.parameter_schema import SchemaValidationError, parse_parameter_definitions


class ModelNotFoundError(KeyError):
    """Raised when a requested model id does not correspond to a model directory."""

    def __init__(self, model_id: str, available: Optional[List[str]] = None) -> None:
        self.model_id = model_id
        self.available = list(available or [])
        suffix = f" Available: {self.available}." if self.available else ""
        super().__init__(f"Unknown model '{model_id}'.{suffix}")

    def __str__(self) -> str:
        return str(self.args[0])


def _dir_signature(model_dir: Path) -> Tuple[Tuple[str, int, int], ...]:
    items: List[Tuple[str, int, int]] = []
    for p in sorted(model_dir.rglob("*.yaml")):
        try:
            st = p.stat()
            items.append((str(p.relative_to(model_dir)), st.st_mtime_ns, st.st_size))
        except OSError:
            continue
    return tuple(items)


def _validate_derived_metrics(
    anatomy: Dict[str, Any],
    parameter_ids: set[str],
    source: str,
) -> None:
    head_exprs = anatomy.get("derivedHeadMetrics", {})
    if not isinstance(head_exprs, dict):
        raise SchemaValidationError(f"{source}: 'derivedHeadMetrics' must be a mapping.")
    if head_exprs:
        try:
            CompiledMetricGraph(head_exprs, allowed_inputs=parameter_ids)
        except ExpressionError as exc:
            raise SchemaValidationError(f"{source}: invalid derivedHeadMetrics: {exc}") from exc

    body_exprs = anatomy.get("derivedBodyMetrics", {})
    if not isinstance(body_exprs, dict):
        raise SchemaValidationError(f"{source}: 'derivedBodyMetrics' must be a mapping.")
    if body_exprs:
        try:
            CompiledMetricGraph(body_exprs, allowed_inputs=parameter_ids)
        except ExpressionError as exc:
            raise SchemaValidationError(f"{source}: invalid derivedBodyMetrics: {exc}") from exc


def load_model_definition(model_dir: Path) -> ModelDefinition:
    manifest_path = model_dir / "manifest.yaml"
    if not manifest_path.exists():
        raise SchemaValidationError(f"Model directory '{model_dir}' is missing manifest.yaml.")

    manifest = load_yaml_file(manifest_path)
    if not isinstance(manifest, dict):
        raise SchemaValidationError(f"{manifest_path}: manifest must be a mapping.")

    for req in ("schema_version", "model_id", "model_version", "plugin"):
        if not isinstance(manifest.get(req), str) or not manifest[req].strip():
            raise SchemaValidationError(f"{manifest_path}: missing required string field '{req}'.")

    cs_raw = manifest.get("coordinateSystem", {})
    if not isinstance(cs_raw, dict):
        raise SchemaValidationError(f"{manifest_path}: 'coordinateSystem' must be a mapping.")
    coord_sys = CoordinateSystemSpec(
        units=str(cs_raw.get("units", "studio_meters")),
        up_axis=str(cs_raw.get("upAxis", "Y")),
        forward_axis=str(cs_raw.get("forwardAxis", "+Z")),
        right_axis=str(cs_raw.get("rightAxis", "+X")),
        handedness=str(cs_raw.get("handedness", "right")),
    )

    params_path = model_dir / "parameters.yaml"
    if not params_path.exists():
        raise SchemaValidationError(f"{model_dir}: missing parameters.yaml.")
    categories, parameters = parse_parameter_definitions(load_yaml_file(params_path), str(params_path))

    components_list = manifest.get("components", [])
    if not isinstance(components_list, list) or not components_list:
        raise SchemaValidationError(f"{manifest_path}: 'components' must be a non-empty list.")
    components = {}
    for rel in components_list:
        comp_path = model_dir / str(rel)
        if not comp_path.exists():
            raise SchemaValidationError(f"{manifest_path}: component file '{rel}' does not exist.")
        desc = parse_component_descriptor(load_yaml_file(comp_path), str(comp_path))
        if desc.id in components:
            raise SchemaValidationError(f"{manifest_path}: duplicate component id '{desc.id}'.")
        components[desc.id] = desc

    # Validate component dependency graph and attachment compatibility at load time
    validate_component_graph(components, str(manifest_path))

    # Validate parameter affectsComponents references
    for pid, pdef in parameters.items():
        for cid in pdef.affects_components:
            if cid not in components:
                raise SchemaValidationError(
                    f"{params_path}: parameter '{pid}' affectsComponents references unknown component '{cid}'."
                )

    anatomy_path = model_dir / "anatomy.yaml"
    anatomy = load_yaml_file(anatomy_path) if anatomy_path.exists() else {}
    if not isinstance(anatomy, dict):
        raise SchemaValidationError(f"{anatomy_path}: anatomy must be a mapping.")
    _validate_derived_metrics(anatomy, set(parameters.keys()), str(anatomy_path))

    profiles_path = model_dir / "profiles.yaml"
    profiles = load_yaml_file(profiles_path) if profiles_path.exists() else {}
    if not isinstance(profiles, dict):
        raise SchemaValidationError(f"{profiles_path}: profiles must be a mapping.")

    materials_path = model_dir / "materials.yaml"
    materials = load_yaml_file(materials_path) if materials_path.exists() else {}
    if not isinstance(materials, dict):
        raise SchemaValidationError(f"{materials_path}: materials must be a mapping.")

    # Load packaged sparse presets
    presets: List[ModelPreset] = []
    presets_dir = model_dir / "presets"
    if presets_dir.is_dir():
        preset_order = ["balanced", "feminine", "masculine", "athletic", "editorial", "sylvan"]
        all_files = sorted(presets_dir.glob("*.yaml"), key=lambda p: (preset_order.index(p.stem) if p.stem in preset_order else 999, p.stem))
        for pfile in all_files:
            raw_p = load_yaml_file(pfile)
            if not isinstance(raw_p, dict):
                raise SchemaValidationError(f"{pfile}: preset must be a mapping.")
            pid = raw_p.get("id")
            name = raw_p.get("name")
            vals = raw_p.get("values", {})
            if not isinstance(pid, str) or not isinstance(name, str) or not isinstance(vals, dict):
                raise SchemaValidationError(f"{pfile}: preset requires string 'id', string 'name', and mapping 'values'.")
            for k in vals:
                if k not in parameters:
                    raise SchemaValidationError(f"{pfile}: preset '{pid}' references unknown parameter '{k}'.")
            presets.append(
                ModelPreset(
                    id=pid,
                    model_id=str(raw_p.get("model_id", manifest["model_id"])),
                    model_version=str(raw_p.get("model_version", manifest["model_version"])),
                    name=name,
                    subtitle=str(raw_p.get("subtitle", "")),
                    values={k: parameters[k].sanitize(v) for k, v in vals.items()},
                    custom=False,
                )
            )

    migrations: List[MigrationSpec] = []
    mig_raw = manifest.get("migrations", [])
    if isinstance(mig_raw, list):
        for m in mig_raw:
            if isinstance(m, dict) and isinstance(m.get("fromVersion"), str) and isinstance(m.get("toVersion"), str):
                migrations.append(
                    MigrationSpec(
                        from_version=m["fromVersion"],
                        to_version=m["toVersion"],
                        renames=dict(m.get("renames", {})) if isinstance(m.get("renames"), dict) else {},
                        removed=tuple(m.get("removed", [])) if isinstance(m.get("removed"), list) else (),
                        defaults=dict(m.get("defaults", {})) if isinstance(m.get("defaults"), dict) else {},
                    )
                )

    resolutions = manifest.get("resolutions", {})
    if not isinstance(resolutions, dict) or not resolutions:
        raise SchemaValidationError(f"{manifest_path}: 'resolutions' must be a non-empty mapping.")

    modes = manifest.get("modes", [])
    if not isinstance(modes, list):
        raise SchemaValidationError(f"{manifest_path}: 'modes' must be a list.")

    raw_status = manifest.get("status")
    if raw_status is None:
        status = DEFAULT_MODEL_STATUS
    elif isinstance(raw_status, str) and raw_status.strip() in VALID_MODEL_STATUSES:
        status = raw_status.strip()
    else:
        raise SchemaValidationError(
            f"{manifest_path}: invalid status {raw_status!r}. Allowed: {list(VALID_MODEL_STATUSES)}."
        )

    return ModelDefinition(
        schema_version=manifest["schema_version"],
        model_id=manifest["model_id"],
        model_version=manifest["model_version"],
        family=str(manifest.get("family", manifest["model_id"])),
        variation=manifest.get("variation") if isinstance(manifest.get("variation"), str) else None,
        label=str(manifest.get("label", manifest["model_id"])),
        description=str(manifest.get("description", "")),
        plugin=manifest["plugin"],
        coordinate_system=coord_sys,
        capabilities=dict(manifest.get("capabilities", {})) if isinstance(manifest.get("capabilities"), dict) else {},
        resolutions={k: {sk: int(sv) for sk, sv in v.items()} for k, v in resolutions.items()},
        modes=[dict(m) for m in modes if isinstance(m, dict)],
        categories=categories,
        parameters=parameters,
        components=components,
        anatomy=anatomy,
        profiles=profiles,
        materials=materials,
        presets=presets,
        migrations=migrations,
        source_dir=str(model_dir),
        status=status,
    )


class ModelLoader:
    """Thread-safe directory scanner and mtime-aware cache for YAML model definitions."""

    def __init__(self, models_root: Union[str, Path]) -> None:
        self._root = Path(models_root).resolve()
        self._lock = threading.Lock()
        self._cache: Dict[str, Tuple[Tuple[Tuple[str, int, int], ...], ModelDefinition]] = {}

    @property
    def root(self) -> Path:
        return self._root

    def list_model_ids(self) -> List[str]:
        if not self._root.is_dir():
            return []
        ids: List[str] = []
        for entry in sorted(self._root.iterdir()):
            if entry.is_dir() and (entry / "manifest.yaml").exists():
                ids.append(entry.name)
        return ids

    def load(self, model_id: str, force_reload: bool = False) -> ModelDefinition:
        if "/" in model_id or "\\" in model_id or ".." in model_id:
            raise SchemaValidationError(f"Invalid model_id: {model_id!r}.")
        model_dir = self._root / model_id
        if not model_dir.is_dir():
            raise ModelNotFoundError(model_id, self.list_model_ids())

        sig = _dir_signature(model_dir)
        if not force_reload:
            with self._lock:
                cached = self._cache.get(model_id)
                if cached is not None and cached[0] == sig:
                    return cached[1]

        loaded = load_model_definition(model_dir)
        with self._lock:
            self._cache[model_id] = (sig, loaded)
        return loaded

    def clear_cache(self) -> None:
        with self._lock:
            self._cache.clear()
