"""Validated, mtime-cached YAML loader for packaged models and user-defined drafts."""

from __future__ import annotations

import os
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Union

from ..core.expressions import CompiledMetricGraph, ExpressionError
from ..core.serialization.yaml_loader import load_yaml_file
from ..schemas.model_schema import (
    DEFAULT_MODEL_STATUS,
    ORIGIN_PACKAGED,
    ORIGIN_USER_DEFINED,
    VALID_MODEL_ORIGINS,
    VALID_MODEL_STATUSES,
    CoordinateSystemSpec,
    MigrationSpec,
    ModelDefinition,
    ModelPreset,
    parse_component_descriptor,
    validate_component_graph,
)
from ..schemas.parameter_schema import SchemaValidationError, parse_parameter_definitions
from .draft_storage import (
    DraftStorage,
    DraftStorageError,
    assert_path_within_root,
    is_staging_name,
    validate_iso_timestamp,
    validate_model_version,
    validate_safe_identifier,
)


class ModelNotFoundError(KeyError):
    """Raised when a requested model id does not correspond to a model directory."""

    def __init__(self, model_id: str, available: Optional[List[str]] = None) -> None:
        self.model_id = model_id
        self.available = list(available or [])
        suffix = f" Available: {self.available}." if self.available else ""
        super().__init__(f"Unknown model '{model_id}'.{suffix}")

    def __str__(self) -> str:
        return str(self.args[0])


@dataclass(frozen=True)
class DiscoveredModelEntry:
    """Single candidate model directory discovered from packaged or draft storage."""

    identifier: str
    model_dir: Path
    origin: str  # "packaged" | "user-defined"


def _safe_child_file(
    model_dir: Path,
    rel_path: Union[str, Path],
    *,
    reject_symlinks: bool,
    label: str,
) -> Path:
    rel = Path(rel_path)
    if rel.is_absolute():
        raise SchemaValidationError(f"{model_dir}: absolute path '{rel_path}' is forbidden for {label}.")
    candidate = model_dir / rel
    try:
        return assert_path_within_root(
            candidate,
            model_dir,
            allow_equal=False,
            reject_symlinks=reject_symlinks,
            label=label,
        )
    except DraftStorageError as exc:
        raise SchemaValidationError(f"{model_dir}: unsafe path for {label}: {exc}") from exc


def _dir_signature(model_dir: Path, *, reject_symlinks: bool = False) -> Tuple[Tuple[str, int, int], ...]:
    items: List[Tuple[str, int, int]] = []
    resolved_dir = model_dir.resolve(strict=False)
    for root, dirs, files in os.walk(resolved_dir, followlinks=False):
        root_path = Path(root)
        # Prune hidden directories and symlinks so walks stay confined and deterministic.
        kept_dirs: List[str] = []
        for d in sorted(dirs):
            dpath = root_path / d
            if d.startswith(".") or dpath.is_symlink():
                continue
            kept_dirs.append(d)
        dirs[:] = kept_dirs

        for fname in sorted(files):
            if not fname.endswith(".yaml") or fname.startswith("."):
                continue
            fpath = root_path / fname
            if reject_symlinks and fpath.is_symlink():
                continue
            try:
                st = fpath.lstat() if reject_symlinks else fpath.stat()
                items.append((str(fpath.relative_to(resolved_dir)), st.st_mtime_ns, st.st_size))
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


def load_model_definition(
    model_dir: Path,
    *,
    origin: str = ORIGIN_PACKAGED,
    expected_draft_id: Optional[str] = None,
    root_boundary: Optional[Path] = None,
) -> ModelDefinition:
    if origin not in VALID_MODEL_ORIGINS:
        raise SchemaValidationError(f"Invalid model origin {origin!r}.")

    is_draft_origin = origin == ORIGIN_USER_DEFINED
    reject_symlinks = is_draft_origin

    if root_boundary is not None:
        try:
            model_dir = assert_path_within_root(
                model_dir,
                root_boundary,
                allow_equal=False,
                reject_symlinks=reject_symlinks,
                label=f"model directory '{model_dir.name}'",
            )
        except DraftStorageError as exc:
            raise SchemaValidationError(str(exc)) from exc
    else:
        if reject_symlinks and os.path.lexists(model_dir) and os.path.islink(model_dir):
            raise SchemaValidationError(f"Refusing to load symlinked model directory '{model_dir.name}'.")
        model_dir = model_dir.resolve(strict=False)

    manifest_path = _safe_child_file(
        model_dir, "manifest.yaml", reject_symlinks=reject_symlinks, label="manifest.yaml"
    )
    if not manifest_path.is_file():
        raise SchemaValidationError(f"Model directory '{model_dir}' is missing manifest.yaml.")

    manifest = load_yaml_file(manifest_path)
    if not isinstance(manifest, dict):
        raise SchemaValidationError(f"{manifest_path}: manifest must be a mapping.")

    for req in ("schema_version", "model_id", "model_version", "plugin"):
        if not isinstance(manifest.get(req), str) or not manifest[req].strip():
            raise SchemaValidationError(f"{manifest_path}: missing required string field '{req}'.")

    try:
        model_id = validate_safe_identifier(manifest["model_id"].strip(), "model_id")
        model_version = validate_model_version(manifest["model_version"], "model_version")
    except DraftStorageError as exc:
        raise SchemaValidationError(f"{manifest_path}: {exc}") from exc

    # Validate origin, status, and draft-specific lifecycle metadata
    raw_origin = manifest.get("origin")
    if raw_origin is not None:
        if not isinstance(raw_origin, str) or raw_origin.strip() not in VALID_MODEL_ORIGINS:
            raise SchemaValidationError(
                f"{manifest_path}: invalid origin {raw_origin!r}. Allowed: {list(VALID_MODEL_ORIGINS)}."
            )
        if is_draft_origin and raw_origin.strip() != ORIGIN_USER_DEFINED:
            raise SchemaValidationError(
                f"{manifest_path}: user draft cannot declare origin {raw_origin!r}; expected '{ORIGIN_USER_DEFINED}'."
            )

    raw_status = manifest.get("status")
    if is_draft_origin:
        if not isinstance(raw_status, str) or raw_status.strip() != "draft":
            raise SchemaValidationError(
                f"{manifest_path}: user draft must explicitly declare status 'draft' (got {raw_status!r})."
            )
        status = "draft"
    else:
        if raw_status is None:
            status = DEFAULT_MODEL_STATUS
        elif isinstance(raw_status, str) and raw_status.strip() in VALID_MODEL_STATUSES:
            status = raw_status.strip()
        else:
            raise SchemaValidationError(
                f"{manifest_path}: invalid status {raw_status!r}. Allowed: {list(VALID_MODEL_STATUSES)}."
            )

    draft_id: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    if is_draft_origin:
        raw_draft_id = manifest.get("draft_id")
        try:
            draft_id = validate_safe_identifier(raw_draft_id, "draft_id")
        except DraftStorageError as exc:
            raise SchemaValidationError(f"{manifest_path}: {exc}") from exc
        if expected_draft_id is not None and draft_id != expected_draft_id:
            raise SchemaValidationError(
                f"{manifest_path}: draft_id '{draft_id}' does not match directory '{expected_draft_id}'."
            )
        try:
            created_at = validate_iso_timestamp(manifest.get("created_at"), "created_at")
            updated_at = validate_iso_timestamp(manifest.get("updated_at"), "updated_at")
        except DraftStorageError as exc:
            raise SchemaValidationError(f"{manifest_path}: {exc}") from exc
    else:
        if manifest.get("draft_id") is not None:
            try:
                draft_id = validate_safe_identifier(manifest.get("draft_id"), "draft_id")
            except DraftStorageError as exc:
                raise SchemaValidationError(f"{manifest_path}: {exc}") from exc
        if manifest.get("created_at") is not None:
            try:
                created_at = validate_iso_timestamp(manifest.get("created_at"), "created_at")
            except DraftStorageError as exc:
                raise SchemaValidationError(f"{manifest_path}: {exc}") from exc
        if manifest.get("updated_at") is not None:
            try:
                updated_at = validate_iso_timestamp(manifest.get("updated_at"), "updated_at")
            except DraftStorageError as exc:
                raise SchemaValidationError(f"{manifest_path}: {exc}") from exc

    source_model_id: Optional[str] = None
    source_model_version: Optional[str] = None
    source_origin: Optional[str] = None
    source_draft_id: Optional[str] = None

    raw_derived_from = manifest.get("derived_from")
    if raw_derived_from is not None:
        if not isinstance(raw_derived_from, dict):
            raise SchemaValidationError(f"{manifest_path}: 'derived_from' must be a mapping.")
        if raw_derived_from.get("model_id") is not None:
            try:
                source_model_id = validate_safe_identifier(
                    raw_derived_from.get("model_id"), "derived_from.model_id"
                )
            except DraftStorageError as exc:
                raise SchemaValidationError(f"{manifest_path}: {exc}") from exc
        if raw_derived_from.get("model_version") is not None:
            try:
                source_model_version = validate_model_version(
                    raw_derived_from.get("model_version"), "derived_from.model_version"
                )
            except DraftStorageError as exc:
                raise SchemaValidationError(f"{manifest_path}: {exc}") from exc
        if raw_derived_from.get("origin") is not None:
            raw_src_origin = raw_derived_from.get("origin")
            if not isinstance(raw_src_origin, str) or raw_src_origin.strip() not in VALID_MODEL_ORIGINS:
                raise SchemaValidationError(
                    f"{manifest_path}: invalid derived_from.origin {raw_src_origin!r}. Allowed: {list(VALID_MODEL_ORIGINS)}."
                )
            source_origin = raw_src_origin.strip()
        if raw_derived_from.get("draft_id") is not None:
            try:
                source_draft_id = validate_safe_identifier(
                    raw_derived_from.get("draft_id"), "derived_from.draft_id"
                )
            except DraftStorageError as exc:
                raise SchemaValidationError(f"{manifest_path}: {exc}") from exc

    if source_model_id is None and manifest.get("source_model_id") is not None:
        try:
            source_model_id = validate_safe_identifier(manifest.get("source_model_id"), "source_model_id")
        except DraftStorageError as exc:
            raise SchemaValidationError(f"{manifest_path}: {exc}") from exc
    if source_model_version is None and manifest.get("source_model_version") is not None:
        try:
            source_model_version = validate_model_version(
                manifest.get("source_model_version"), "source_model_version"
            )
        except DraftStorageError as exc:
            raise SchemaValidationError(f"{manifest_path}: {exc}") from exc
    if source_origin is None and manifest.get("source_origin") is not None:
        raw_src_origin = manifest.get("source_origin")
        if not isinstance(raw_src_origin, str) or raw_src_origin.strip() not in VALID_MODEL_ORIGINS:
            raise SchemaValidationError(
                f"{manifest_path}: invalid source_origin {raw_src_origin!r}. Allowed: {list(VALID_MODEL_ORIGINS)}."
            )
        source_origin = raw_src_origin.strip()
    if source_draft_id is None and manifest.get("source_draft_id") is not None:
        try:
            source_draft_id = validate_safe_identifier(manifest.get("source_draft_id"), "source_draft_id")
        except DraftStorageError as exc:
            raise SchemaValidationError(f"{manifest_path}: {exc}") from exc

    raw_label = manifest.get("label") if isinstance(manifest.get("label"), str) else manifest.get("name")
    if is_draft_origin and (not isinstance(raw_label, str) or not raw_label.strip()):
        raise SchemaValidationError(f"{manifest_path}: user draft requires a non-empty 'label' (display name).")
    label = raw_label.strip() if isinstance(raw_label, str) and raw_label.strip() else model_id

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

    params_path = _safe_child_file(
        model_dir, "parameters.yaml", reject_symlinks=reject_symlinks, label="parameters.yaml"
    )
    if not params_path.is_file():
        raise SchemaValidationError(f"{model_dir}: missing parameters.yaml.")
    categories, parameters = parse_parameter_definitions(load_yaml_file(params_path), str(params_path))

    components_list = manifest.get("components", [])
    if not isinstance(components_list, list) or not components_list:
        raise SchemaValidationError(f"{manifest_path}: 'components' must be a non-empty list.")
    components = {}
    for rel in components_list:
        if not isinstance(rel, str) or not rel.strip():
            raise SchemaValidationError(f"{manifest_path}: component entry must be a non-empty relative path.")
        comp_path = _safe_child_file(
            model_dir, rel.strip(), reject_symlinks=reject_symlinks, label=f"component '{rel}'"
        )
        if not comp_path.is_file():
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

    anatomy_path = _safe_child_file(
        model_dir, "anatomy.yaml", reject_symlinks=reject_symlinks, label="anatomy.yaml"
    )
    anatomy = load_yaml_file(anatomy_path) if anatomy_path.exists() else {}
    if not isinstance(anatomy, dict):
        raise SchemaValidationError(f"{anatomy_path}: anatomy must be a mapping.")
    _validate_derived_metrics(anatomy, set(parameters.keys()), str(anatomy_path))

    profiles_path = _safe_child_file(
        model_dir, "profiles.yaml", reject_symlinks=reject_symlinks, label="profiles.yaml"
    )
    profiles = load_yaml_file(profiles_path) if profiles_path.exists() else {}
    if not isinstance(profiles, dict):
        raise SchemaValidationError(f"{profiles_path}: profiles must be a mapping.")

    materials_path = _safe_child_file(
        model_dir, "materials.yaml", reject_symlinks=reject_symlinks, label="materials.yaml"
    )
    materials = load_yaml_file(materials_path) if materials_path.exists() else {}
    if not isinstance(materials, dict):
        raise SchemaValidationError(f"{materials_path}: materials must be a mapping.")

    # Load packaged/draft sparse presets safely
    presets: List[ModelPreset] = []
    presets_dir = model_dir / "presets"
    if os.path.lexists(presets_dir):
        if reject_symlinks and presets_dir.is_symlink():
            raise SchemaValidationError(f"{model_dir}: presets directory cannot be a symbolic link.")
        if presets_dir.is_dir():
            preset_order = ["balanced", "feminine", "masculine", "athletic", "editorial", "sylvan"]
            all_files = sorted(
                (p for p in presets_dir.glob("*.yaml") if not is_staging_name(p.name)),
                key=lambda p: (preset_order.index(p.stem) if p.stem in preset_order else 999, p.stem),
            )
            for pfile in all_files:
                safe_pfile = _safe_child_file(
                    model_dir,
                    Path("presets") / pfile.name,
                    reject_symlinks=reject_symlinks,
                    label=f"preset '{pfile.name}'",
                )
                raw_p = load_yaml_file(safe_pfile)
                if not isinstance(raw_p, dict):
                    raise SchemaValidationError(f"{safe_pfile}: preset must be a mapping.")
                pid = raw_p.get("id")
                name = raw_p.get("name")
                vals = raw_p.get("values", {})
                if not isinstance(pid, str) or not isinstance(name, str) or not isinstance(vals, dict):
                    raise SchemaValidationError(
                        f"{safe_pfile}: preset requires string 'id', string 'name', and mapping 'values'."
                    )
                for k in vals:
                    if k not in parameters:
                        raise SchemaValidationError(f"{safe_pfile}: preset '{pid}' references unknown parameter '{k}'.")
                presets.append(
                    ModelPreset(
                        id=pid,
                        model_id=str(raw_p.get("model_id", model_id)),
                        model_version=str(raw_p.get("model_version", model_version)),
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

    return ModelDefinition(
        schema_version=manifest["schema_version"].strip(),
        model_id=model_id,
        model_version=model_version,
        family=str(manifest.get("family", model_id)),
        variation=manifest.get("variation") if isinstance(manifest.get("variation"), str) else None,
        label=label,
        description=str(manifest.get("description", "")),
        plugin=manifest["plugin"].strip(),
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
        origin=origin,
        draft_id=draft_id,
        created_at=created_at,
        updated_at=updated_at,
        source_model_id=source_model_id,
        source_model_version=source_model_version,
        source_origin=source_origin,
        source_draft_id=source_draft_id,
    )


class ModelLoader:
    """Thread-safe directory scanner and mtime-aware cache for packaged and user-draft models."""

    def __init__(
        self,
        models_root: Union[str, Path],
        *,
        draft_storage: Optional[DraftStorage] = None,
    ) -> None:
        self._root = Path(models_root).resolve()
        self._draft_storage = draft_storage
        self._lock = threading.Lock()
        self._cache: Dict[Tuple[str, str], Tuple[Tuple[Tuple[str, int, int], ...], ModelDefinition]] = {}

    @property
    def root(self) -> Path:
        return self._root

    @property
    def draft_storage(self) -> Optional[DraftStorage]:
        return self._draft_storage

    def discover_entries(self) -> Tuple[List[DiscoveredModelEntry], List[Dict[str, str]]]:
        """Discover packaged models first, followed by user-defined drafts.

        Storage-level errors (e.g. symlink escapes, unsafe names, permission
        errors, incomplete draft folders) are returned cleanly without raising.
        """
        entries: List[DiscoveredModelEntry] = []
        errors: List[Dict[str, str]] = []

        if self._root.is_dir():
            try:
                children = sorted(self._root.iterdir(), key=lambda p: p.name)
            except OSError as exc:
                errors.append(
                    {
                        "modelId": "packaged",
                        "code": "storage_error",
                        "error": f"Unable to read packaged models directory: {exc}",
                        "origin": ORIGIN_PACKAGED,
                    }
                )
                children = []
            for entry in children:
                if entry.name.startswith("."):
                    continue
                if entry.is_dir() and (entry / "manifest.yaml").exists():
                    entries.append(
                        DiscoveredModelEntry(
                            identifier=entry.name,
                            model_dir=entry,
                            origin=ORIGIN_PACKAGED,
                        )
                    )

        if self._draft_storage is not None:
            draft_entries, draft_errors = self._draft_storage.list_draft_entries()
            for draft_id, draft_dir in draft_entries:
                entries.append(
                    DiscoveredModelEntry(
                        identifier=draft_id,
                        model_dir=draft_dir,
                        origin=ORIGIN_USER_DEFINED,
                    )
                )
            errors.extend(draft_errors)

        return entries, errors

    def list_model_ids(self) -> List[str]:
        entries, _ = self.discover_entries()
        return [entry.identifier for entry in entries]

    def load_entry(
        self,
        entry: DiscoveredModelEntry,
        *,
        force_reload: bool = False,
    ) -> ModelDefinition:
        """Load and cache a specific discovered packaged or user-defined model entry."""
        is_draft = entry.origin == ORIGIN_USER_DEFINED
        root_boundary = (
            self._draft_storage.drafts_dir
            if (is_draft and self._draft_storage is not None)
            else self._root
        )
        expected_draft_id = entry.identifier if is_draft else None
        cache_key = (entry.origin, str(entry.model_dir.resolve(strict=False)))

        sig = _dir_signature(entry.model_dir, reject_symlinks=is_draft)
        if not force_reload:
            with self._lock:
                cached = self._cache.get(cache_key)
                if cached is not None and cached[0] == sig:
                    return cached[1]

        loaded = load_model_definition(
            entry.model_dir,
            origin=entry.origin,
            expected_draft_id=expected_draft_id,
            root_boundary=root_boundary,
        )
        with self._lock:
            self._cache[cache_key] = (sig, loaded)
        return loaded

    def load(self, model_id: str, force_reload: bool = False) -> ModelDefinition:
        """Load a model by identifier. Packaged models always take precedence over user drafts."""
        try:
            clean_id = validate_safe_identifier(model_id, "model_id")
        except DraftStorageError as exc:
            raise SchemaValidationError(f"Invalid model_id: {model_id!r}. {exc}") from exc

        # 1. Packaged models always resolve first so user drafts can never shadow them.
        packaged_dir = self._root / clean_id
        if packaged_dir.is_dir():
            return self.load_entry(
                DiscoveredModelEntry(
                    identifier=clean_id,
                    model_dir=packaged_dir,
                    origin=ORIGIN_PACKAGED,
                ),
                force_reload=force_reload,
            )

        # 2. Check user-defined drafts by directory (draft_id) first, then by declared model_id.
        if self._draft_storage is not None:
            draft_dir = self._draft_storage.resolve_draft_dir(clean_id)
            if draft_dir.is_dir():
                return self.load_entry(
                    DiscoveredModelEntry(
                        identifier=clean_id,
                        model_dir=draft_dir,
                        origin=ORIGIN_USER_DEFINED,
                    ),
                    force_reload=force_reload,
                )

            draft_entries, _ = self._draft_storage.list_draft_entries()
            for draft_id, candidate_dir in draft_entries:
                try:
                    loaded = self.load_entry(
                        DiscoveredModelEntry(
                            identifier=draft_id,
                            model_dir=candidate_dir,
                            origin=ORIGIN_USER_DEFINED,
                        ),
                        force_reload=force_reload,
                    )
                except Exception:
                    continue
                if loaded.model_id == clean_id:
                    return loaded

        raise ModelNotFoundError(clean_id, self.list_model_ids())

    def clear_cache(self) -> None:
        with self._lock:
            self._cache.clear()
