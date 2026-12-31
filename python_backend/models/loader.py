"""Validated, mtime-cached YAML loader for packaged models and user-defined drafts."""

from __future__ import annotations

import os
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Tuple, Union

from ..core.serialization.yaml_loader import YAMLLoadError, load_yaml_file, load_yaml_string
from ..schemas.asset_schema import MeshAssetRecord, parse_asset_manifest
from ..schemas.geometry_binding_schema import (
    GEOMETRY_BINDING_FILENAME,
    MAX_GEOMETRY_BINDINGS_FILE_BYTES,
    GeometryBindingDiagnostic,
    GeometryBindingDocument,
    GeometryBindingValidationError,
    empty_geometry_binding_document,
    parse_geometry_binding_document,
)
from ..schemas.parameter_target_schema import (
    MAX_PARAMETER_TARGETS_FILE_BYTES,
    PARAMETER_TARGET_FILENAME,
    ParameterTargetDiagnostic,
    ParameterTargetDocument,
    ParameterTargetValidationError,
    empty_parameter_target_document,
    parse_parameter_target_document,
)
from ..schemas.semantic_region_schema import (
    SEMANTIC_REGION_FILENAME,
    SemanticRegionDocument,
    empty_semantic_region_document,
    parse_semantic_region_document,
)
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
    compute_geometry_config_revision,
    parse_component_descriptor,
    validate_component_graph,
)
from ..schemas.parameter_schema import (
    SchemaValidationError,
    parse_parameter_definitions,
    validate_parameter_replacements,
)
from .draft_storage import (
    DraftStorage,
    DraftStorageError,
    assert_path_within_root,
    compute_manifest_revision,
    compute_model_revision,
    is_staging_name,
    validate_iso_timestamp,
    validate_metadata_tags,
    validate_model_version,
    validate_safe_identifier,
)

if TYPE_CHECKING:
    from .registry import PluginRegistry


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


def load_model_definition(
    model_dir: Path,
    *,
    origin: str = ORIGIN_PACKAGED,
    expected_draft_id: Optional[str] = None,
    root_boundary: Optional[Path] = None,
    registry: Optional["PluginRegistry"] = None,
    draft_storage: Optional[DraftStorage] = None,
    blob_root_override: Optional[Path] = None,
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

    try:
        manifest_bytes = manifest_path.read_bytes()
    except OSError as exc:
        raise SchemaValidationError(f"{manifest_path}: failed to read manifest.yaml: {exc}") from exc

    manifest_revision = compute_manifest_revision(manifest_bytes)
    try:
        manifest_text = manifest_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise YAMLLoadError(f"{manifest_path}: manifest.yaml must be valid UTF-8.") from exc

    manifest = load_yaml_string(manifest_text, source=str(manifest_path))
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

    raw_description = manifest.get("description", "")
    if raw_description is None:
        description = ""
    elif isinstance(raw_description, str):
        description = raw_description
    else:
        raise SchemaValidationError(f"{manifest_path}: 'description' must be a string.")

    tags: Tuple[str, ...] = ()
    if "tags" in manifest and manifest.get("tags") is not None:
        try:
            tags = validate_metadata_tags(manifest.get("tags"))
        except DraftStorageError as exc:
            raise SchemaValidationError(f"{manifest_path}: {exc}") from exc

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

    # Validate parameter affectsComponents references and lifecycle replacement graph
    for pid, pdef in parameters.items():
        for cid in pdef.affects_components:
            if cid not in components:
                raise SchemaValidationError(
                    f"{params_path}: parameter '{pid}' affectsComponents references unknown component '{cid}'."
                )
    validate_parameter_replacements(parameters, str(params_path))

    anatomy_path = _safe_child_file(
        model_dir, "anatomy.yaml", reject_symlinks=reject_symlinks, label="anatomy.yaml"
    )
    anatomy = load_yaml_file(anatomy_path) if anatomy_path.exists() else {}
    if not isinstance(anatomy, dict):
        raise SchemaValidationError(f"{anatomy_path}: anatomy must be a mapping.")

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

    assets_path = _safe_child_file(
        model_dir, "assets.yaml", reject_symlinks=reject_symlinks, label="assets.yaml"
    )
    assets: Dict[str, MeshAssetRecord] = {}
    if assets_path.exists():
        assets = parse_asset_manifest(load_yaml_file(assets_path), str(assets_path))

    semantic_regions_path = _safe_child_file(
        model_dir,
        SEMANTIC_REGION_FILENAME,
        reject_symlinks=reject_symlinks,
        label=SEMANTIC_REGION_FILENAME,
    )
    semantic_regions: SemanticRegionDocument = empty_semantic_region_document()
    if semantic_regions_path.exists():
        semantic_regions = parse_semantic_region_document(
            load_yaml_file(semantic_regions_path),
            source=str(semantic_regions_path),
        )

    geometry_bindings_path = _safe_child_file(
        model_dir,
        GEOMETRY_BINDING_FILENAME,
        reject_symlinks=reject_symlinks,
        label=GEOMETRY_BINDING_FILENAME,
    )
    geometry_bindings: GeometryBindingDocument = empty_geometry_binding_document()
    if geometry_bindings_path.exists():
        try:
            binding_size = geometry_bindings_path.stat().st_size
        except OSError as exc:
            raise SchemaValidationError(
                f"{geometry_bindings_path}: failed to stat {GEOMETRY_BINDING_FILENAME}: {exc}"
            ) from exc
        if binding_size > MAX_GEOMETRY_BINDINGS_FILE_BYTES:
            raise GeometryBindingValidationError(
                f"{GEOMETRY_BINDING_FILENAME}: document size ({binding_size} bytes) exceeds "
                f"maximum allowed limit ({MAX_GEOMETRY_BINDINGS_FILE_BYTES} bytes).",
                diagnostics=(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="binding_document_size_exceeded",
                        path="",
                        message=(
                            f"Geometry binding document size ({binding_size} bytes) exceeds "
                            f"maximum allowed limit ({MAX_GEOMETRY_BINDINGS_FILE_BYTES} bytes)."
                        ),
                    ),
                ),
            )
        try:
            binding_bytes = geometry_bindings_path.read_bytes()
        except OSError as exc:
            raise SchemaValidationError(
                f"{geometry_bindings_path}: failed to read {GEOMETRY_BINDING_FILENAME}: {exc}"
            ) from exc
        if len(binding_bytes) > MAX_GEOMETRY_BINDINGS_FILE_BYTES:
            raise GeometryBindingValidationError(
                f"{GEOMETRY_BINDING_FILENAME}: document size ({len(binding_bytes)} bytes) exceeds "
                f"maximum allowed limit ({MAX_GEOMETRY_BINDINGS_FILE_BYTES} bytes).",
                diagnostics=(
                    GeometryBindingDiagnostic(
                        severity="error",
                        code="binding_document_size_exceeded",
                        path="",
                        message=(
                            f"Geometry binding document size ({len(binding_bytes)} bytes) exceeds "
                            f"maximum allowed limit ({MAX_GEOMETRY_BINDINGS_FILE_BYTES} bytes)."
                        ),
                    ),
                ),
            )
        try:
            binding_text = binding_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise YAMLLoadError(
                f"{geometry_bindings_path}: {GEOMETRY_BINDING_FILENAME} must be valid UTF-8."
            ) from exc
        geometry_bindings = parse_geometry_binding_document(
            load_yaml_string(binding_text, source=str(geometry_bindings_path)),
            source=str(geometry_bindings_path),
        )

    # Load optional persistent parameter-to-binding targets (`parameter_targets.yaml`, ANAT-306A)
    parameter_targets_path = _safe_child_file(
        model_dir,
        PARAMETER_TARGET_FILENAME,
        reject_symlinks=reject_symlinks,
        label=PARAMETER_TARGET_FILENAME,
    )
    parameter_targets: ParameterTargetDocument = empty_parameter_target_document()
    if parameter_targets_path.exists():
        try:
            target_size = parameter_targets_path.stat().st_size
        except OSError as exc:
            raise YAMLLoadError(
                f"{parameter_targets_path}: failed to stat {PARAMETER_TARGET_FILENAME}: {exc}"
            ) from exc
        if target_size > MAX_PARAMETER_TARGETS_FILE_BYTES:
            raise ParameterTargetValidationError(
                f"{PARAMETER_TARGET_FILENAME}: document size ({target_size} bytes) exceeds "
                f"maximum allowed limit ({MAX_PARAMETER_TARGETS_FILE_BYTES} bytes).",
                [
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="target_document_size_exceeded",
                        path="",
                        message=(
                            f"Document size ({target_size} bytes) exceeds "
                            f"maximum allowed limit ({MAX_PARAMETER_TARGETS_FILE_BYTES} bytes)."
                        ),
                    )
                ],
            )
        try:
            target_bytes = parameter_targets_path.read_bytes()
        except OSError as exc:
            raise YAMLLoadError(
                f"{parameter_targets_path}: failed to read {PARAMETER_TARGET_FILENAME}: {exc}"
            ) from exc
        if len(target_bytes) > MAX_PARAMETER_TARGETS_FILE_BYTES:
            raise ParameterTargetValidationError(
                f"{PARAMETER_TARGET_FILENAME}: document size ({len(target_bytes)} bytes) exceeds "
                f"maximum allowed limit ({MAX_PARAMETER_TARGETS_FILE_BYTES} bytes).",
                [
                    ParameterTargetDiagnostic(
                        severity="error",
                        code="target_document_size_exceeded",
                        path="",
                        message=(
                            f"Document size ({len(target_bytes)} bytes) exceeds "
                            f"maximum allowed limit ({MAX_PARAMETER_TARGETS_FILE_BYTES} bytes)."
                        ),
                    )
                ],
            )
        try:
            target_text = target_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise YAMLLoadError(
                f"{parameter_targets_path}: {PARAMETER_TARGET_FILENAME} must be valid UTF-8."
            ) from exc
        parameter_targets = parse_parameter_target_document(
            load_yaml_string(target_text, source=str(parameter_targets_path)),
            source=str(parameter_targets_path),
        )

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

    try:
        model_revision = compute_model_revision(model_dir, reject_symlinks=reject_symlinks)
    except DraftStorageError as exc:
        raise SchemaValidationError(f"{model_dir}: {exc}") from exc

    model_def = ModelDefinition(
        schema_version=manifest["schema_version"].strip(),
        model_id=model_id,
        model_version=model_version,
        family=str(manifest.get("family", model_id)),
        variation=manifest.get("variation") if isinstance(manifest.get("variation"), str) else None,
        label=label,
        description=description,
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
        tags=tags,
        revision=manifest_revision,
        manifest_revision=manifest_revision,
        model_revision=model_revision,
        assets=assets,
        semantic_regions=semantic_regions,
        geometry_bindings=geometry_bindings,
        parameter_targets=parameter_targets,
    )
    object.__setattr__(
        model_def,
        "geometry_config_revision",
        compute_geometry_config_revision(model_def),
    )

    # Validate plugin-declared (or fallback) derived metric expressions, profiles,
    # cross-document geometry bindings, and parameter-to-binding targets.
    from ..services.expression_validator import validate_model_expressions
    from ..services.geometry_binding_service import validate_model_geometry_bindings
    from ..services.parameter_target_service import validate_model_parameter_targets
    from ..services.profile_validator import validate_model_profiles

    validate_model_expressions(model_def, registry=registry, source=str(anatomy_path))
    validate_model_profiles(model_def, registry=registry, source=str(profiles_path))
    validate_model_geometry_bindings(
        model_def,
        draft_storage=draft_storage,
        blob_root_override=blob_root_override,
        raise_on_error=True,
    )
    validate_model_parameter_targets(
        model_def,
        registry=registry,
        draft_storage=draft_storage,
        blob_root_override=blob_root_override,
        validate_bindings=False,
        raise_on_error=True,
    )
    return model_def


class ModelLoader:
    """Thread-safe directory scanner and mtime-aware cache for packaged and user-draft models."""

    def __init__(
        self,
        models_root: Union[str, Path],
        *,
        draft_storage: Optional[DraftStorage] = None,
        registry: Optional["PluginRegistry"] = None,
    ) -> None:
        self._root = Path(models_root).resolve()
        self._draft_storage = draft_storage
        self._registry = registry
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
        active_dir = entry.model_dir

        for attempt in range(3 if (is_draft and self._draft_storage is not None) else 1):
            cache_key = (entry.origin, str(active_dir.resolve(strict=False)))
            sig = _dir_signature(active_dir, reject_symlinks=is_draft)
            if not force_reload:
                with self._lock:
                    cached = self._cache.get(cache_key)
                    if cached is not None and cached[0] == sig:
                        return cached[1]

            try:
                loaded = load_model_definition(
                    active_dir,
                    origin=entry.origin,
                    expected_draft_id=expected_draft_id,
                    root_boundary=root_boundary,
                    registry=self._registry,
                    draft_storage=self._draft_storage,
                )
            except (FileNotFoundError, OSError, SchemaValidationError, DraftStorageError):
                if is_draft and self._draft_storage is not None and attempt < 2:
                    try:
                        draft_root = self._draft_storage.resolve_draft_dir(entry.identifier)
                        latest_dir = self._draft_storage.resolve_draft_content_dir(draft_root)
                        if latest_dir != active_dir:
                            active_dir = latest_dir
                            continue
                    except (OSError, DraftStorageError):
                        pass
                raise

            with self._lock:
                self._cache[cache_key] = (sig, loaded)
            return loaded

        raise SchemaValidationError(f"Unable to load model entry '{entry.identifier}'.")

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
            draft_root = self._draft_storage.resolve_draft_dir(clean_id)
            if draft_root.is_dir():
                for attempt in range(3):
                    content_dir: Optional[Path] = None
                    try:
                        content_dir = self._draft_storage.resolve_draft_content_dir(draft_root)
                        return self.load_entry(
                            DiscoveredModelEntry(
                                identifier=clean_id,
                                model_dir=content_dir,
                                origin=ORIGIN_USER_DEFINED,
                            ),
                            force_reload=force_reload,
                        )
                    except (FileNotFoundError, OSError, SchemaValidationError, DraftStorageError):
                        if attempt < 2:
                            try:
                                latest_dir = self._draft_storage.resolve_draft_content_dir(draft_root)
                            except (OSError, DraftStorageError):
                                latest_dir = content_dir
                            if content_dir is None or latest_dir != content_dir:
                                continue
                        raise

            draft_entries, _ = self._draft_storage.list_draft_entries()
            for draft_id, candidate_dir in draft_entries:
                loaded: Optional[ModelDefinition] = None
                current_dir = candidate_dir
                last_exc: Optional[Exception] = None
                for attempt in range(3):
                    try:
                        loaded = self.load_entry(
                            DiscoveredModelEntry(
                                identifier=draft_id,
                                model_dir=current_dir,
                                origin=ORIGIN_USER_DEFINED,
                            ),
                            force_reload=force_reload,
                        )
                        last_exc = None
                        break
                    except Exception as exc:
                        last_exc = exc
                        if attempt < 2:
                            try:
                                d_root = self._draft_storage.resolve_draft_dir(draft_id)
                                latest_dir = self._draft_storage.resolve_draft_content_dir(d_root)
                                if latest_dir != current_dir:
                                    current_dir = latest_dir
                                    continue
                            except Exception:
                                pass
                        break
                if loaded is not None and loaded.model_id == clean_id:
                    return loaded
                if last_exc is not None:
                    # If this failing draft's manifest explicitly declares `model_id == clean_id`,
                    # surface its real validation error instead of masking it as ModelNotFoundError.
                    try:
                        mpath = _safe_child_file(
                            current_dir,
                            "manifest.yaml",
                            reject_symlinks=True,
                            label="manifest.yaml",
                        )
                        if mpath.is_file():
                            raw_m = load_yaml_file(mpath)
                            if isinstance(raw_m, dict) and raw_m.get("model_id") == clean_id:
                                raise last_exc
                    except Exception as peek_exc:
                        if peek_exc is last_exc:
                            raise

        raise ModelNotFoundError(clean_id, self.list_model_ids())

    def invalidate_model(
        self,
        *,
        draft_id: Optional[str] = None,
        model_id: Optional[str] = None,
        source_dir: Optional[Union[str, Path]] = None,
    ) -> int:
        """Surgically evict cached entries belonging only to the specified model/draft."""
        target_draft_root: Optional[Path] = None
        if draft_id and self._draft_storage is not None:
            try:
                target_draft_root = self._draft_storage.resolve_draft_dir(draft_id).resolve(strict=False)
            except DraftStorageError:
                target_draft_root = None

        target_source = Path(source_dir).resolve(strict=False) if source_dir is not None else None
        evicted = 0

        with self._lock:
            keys_to_remove: List[Tuple[str, str]] = []
            for key, (_, loaded) in self._cache.items():
                matched = False
                if draft_id is not None and loaded.draft_id == draft_id:
                    matched = True
                elif model_id is not None and loaded.model_id == model_id:
                    matched = True
                else:
                    cached_path = Path(key[1]).resolve(strict=False)
                    if target_source is not None and cached_path == target_source:
                        matched = True
                    elif target_draft_root is not None:
                        try:
                            cached_path.relative_to(target_draft_root)
                            matched = True
                        except ValueError:
                            pass
                if matched:
                    keys_to_remove.append(key)

            for key in keys_to_remove:
                del self._cache[key]
                evicted += 1

        return evicted

    def clear_cache(self) -> None:
        with self._lock:
            self._cache.clear()
