"""Service for creating independent editable model drafts from existing models.

Clones only required YAML definition files from a validated packaged model or
user-defined draft into ``<ANATOMIA_DATA_DIR>/models/drafts/<draft_id>/`` using
atomic directory staging, pre-commit schema validation, and rollback on failure.
Source models are never modified.
"""

from __future__ import annotations

import hmac
import os
import re
import threading
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Set, Tuple, Union

from ..core.serialization.yaml_loader import YAMLLoadError, dump_yaml, load_yaml_file, load_yaml_string
from ..models.composition import CompositionEngine
from ..models.draft_storage import (
    MAX_DRAFT_DESCRIPTION_LENGTH,
    MAX_DRAFT_NAME_LENGTH,
    MAX_DRAFT_TAGS,
    MAX_TAG_LENGTH,
    REVISIONS_DIRNAME,
    DraftStorage,
    DraftStorageError,
    PathEscapeError,
    UnsafeIdentifierError,
    assert_path_within_root,
    collect_tracked_model_files,
    compute_manifest_revision,
    is_staging_name,
    utc_now_iso,
    validate_metadata_description,
    validate_metadata_name,
    validate_metadata_tags,
    validate_model_version,
    validate_revision_token,
    validate_safe_identifier,
)
from ..models.loader import ModelLoader, load_model_definition
from ..models.registry import PluginRegistry
from ..schemas.model_schema import (
    ORIGIN_PACKAGED,
    ORIGIN_USER_DEFINED,
    ModelDefinition,
)
from ..schemas.parameter_schema import SchemaValidationError
from .draft_transaction import (
    bump_iso_timestamp_microsecond,
    execute_draft_file_transaction,
    invalidate_model_caches,
    write_staged_text_file,
)
from .parameter_creator import (
    append_parameter_to_yaml,
    check_allowed_parameter_create_keys,
    validate_new_parameter_definition,
)
from .parameter_deleter import (
    evaluate_parameter_deletion_eligibility,
    remove_parameter_from_yaml,
)
from .parameter_editor import (
    apply_parameter_changes_to_yaml,
    check_allowed_parameter_change_keys,
    validate_parameter_changes,
    validate_parameter_identifier,
)
from .parameter_lifecycle import (
    apply_parameter_lifecycle_to_yaml,
    check_allowed_lifecycle_change_keys,
    resolve_and_validate_lifecycle_changes,
)
from .preset_service import PresetService
from .semantic_region_service import (
    RegionHasChildrenError,
    RegionNotFoundError,
    SemanticRegionOperationError,
    apply_create_region,
    apply_delete_region,
    apply_reparent_region,
    apply_reorder_siblings,
    apply_update_region_metadata,
    extract_expected_model_revision,
    serialize_semantic_region_file,
)
from ..schemas.geometry_binding_schema import (
    GEOMETRY_BINDING_FILENAME,
    GeometryBindingRecord,
    is_valid_binding_id,
)
from ..schemas.semantic_region_schema import (
    SEMANTIC_REGION_FILENAME,
    SemanticRegionDocument,
    SemanticRegionRecord,
    is_valid_region_id,
)
from .geometry_binding_mutations import (
    GeometryBindingOperationError,
    apply_bulk_binding_operations,
    apply_create_binding,
    apply_delete_binding,
    apply_update_binding_membership,
    extract_binding_expected_model_revision,
    serialize_geometry_binding_file,
)
from .geometry_binding_service import build_geometry_binding_dependency_index

_MAX_DRAFT_NAME_LENGTH = MAX_DRAFT_NAME_LENGTH
_MAX_BASE_SLUG_LENGTH = 44
_SLUG_CLEAN_RE = re.compile(r"[^a-zA-Z0-9]+")
_OPTIONAL_TOP_LEVEL_YAML = (
    "anatomy.yaml",
    "profiles.yaml",
    "materials.yaml",
    "assets.yaml",
    "semantic_regions.yaml",
    "geometry_bindings.yaml",
    "parameter_targets.yaml",
)
_EDITABLE_METADATA_KEYS = frozenset({"name", "label", "description", "tags"})
_METADATA_CONCURRENCY_KEYS = frozenset({"expectedRevision"})
_ALLOWED_METADATA_UPDATE_KEYS = _EDITABLE_METADATA_KEYS | _METADATA_CONCURRENCY_KEYS
_IMMUTABLE_MANIFEST_KEYS = (
    "draft_id",
    "model_id",
    "model_version",
    "schema_version",
    "plugin",
    "status",
    "origin",
    "created_at",
    "derived_from",
    "source_model_id",
    "source_model_version",
    "source_origin",
    "source_draft_id",
    "family",
    "variation",
    "coordinateSystem",
    "capabilities",
    "resolutions",
    "modes",
    "components",
    "migrations",
)

_WINDOWS_RESERVED_NAMES = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)


class DraftCreationError(ValueError):
    """Base error raised when creating a new draft fails."""


class InvalidDraftNameError(DraftCreationError):
    """Raised when a user-supplied draft display name is invalid."""


class DuplicateDraftIdentifierError(DraftCreationError):
    """Raised when a requested draft or model identifier already exists."""


class DraftFilesystemError(DraftCreationError):
    """Raised when staging or persisting a draft fails due to filesystem I/O errors."""


class ReadOnlyModelError(DraftCreationError):
    """Raised when attempting to modify a packaged, published, or non-draft model."""


class ImmutableMetadataError(DraftCreationError):
    """Raised when an update payload attempts to modify immutable or disallowed fields."""


class InvalidDraftMetadataError(DraftCreationError):
    """Raised when editable draft metadata or parameter fields fail validation."""

    def __init__(
        self,
        message: str,
        field_errors: Optional[Dict[str, str]] = None,
        *,
        code: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.field_errors: Dict[str, str] = dict(field_errors or {})
        self.code: Optional[str] = code


class ParameterNotFoundError(DraftCreationError):
    """Raised when a target parameter ID does not exist in the selected model."""

    def __init__(self, model_id: str, parameter_id: str) -> None:
        super().__init__(f"Parameter '{parameter_id}' not found in model '{model_id}'.")
        self.model_id = model_id
        self.parameter_id = parameter_id


class DuplicateParameterIdError(DraftCreationError):
    """Raised when attempting to create a parameter whose ID already exists in the draft."""

    def __init__(self, model_id: str, parameter_id: str) -> None:
        super().__init__(f"Parameter '{parameter_id}' already exists in model '{model_id}'.")
        self.model_id = model_id
        self.parameter_id = parameter_id


class ParameterDeletionBlockedError(DraftCreationError):
    """Raised when deleting a draft parameter is blocked by safety, binding, or dependency rules."""

    def __init__(
        self,
        message: str,
        *,
        model_id: str,
        parameter_id: str,
        code: str,
        dependency_report: Dict[str, Any],
    ) -> None:
        super().__init__(message)
        self.model_id = model_id
        self.parameter_id = parameter_id
        self.code = code
        self.dependency_report = dependency_report
        safety = dependency_report.get("deletionSafety") or {}
        self.safety_status = str(safety.get("safetyStatus", "blocked"))
        self.blocking_reasons = list(safety.get("blockingReasons") or [])
        self.warnings = list(safety.get("warnings") or [])
        self.counts = dict(dependency_report.get("counts") or {})
        self.incomplete_sources = list(dependency_report.get("incompleteSources") or [])


class RevisionConflictError(DraftCreationError):
    """Raised when a draft update carries a stale expectedRevision token."""

    def __init__(
        self,
        message: str,
        *,
        current_revision: str,
        current_metadata: Dict[str, Any],
        current_manifest_revision: Optional[str] = None,
        current_model_revision: Optional[str] = None,
        current_parameter: Optional[Dict[str, Any]] = None,
        current_configuration_schema: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.current_revision = current_revision
        self.current_metadata = current_metadata
        self.current_manifest_revision = current_manifest_revision or current_metadata.get(
            "manifestRevision"
        )
        self.current_model_revision = current_model_revision or current_metadata.get(
            "modelRevision"
        )
        self.current_parameter = current_parameter
        self.current_configuration_schema = current_configuration_schema


def validate_draft_name(raw_name: Any) -> str:
    """Validate and normalize a human-readable draft display name."""
    try:
        return validate_metadata_name(raw_name)
    except DraftStorageError as exc:
        raise InvalidDraftNameError(str(exc)) from exc


def _slugify_name(name: str, fallback_source_id: str) -> str:
    slug = _SLUG_CLEAN_RE.sub("_", name.lower()).strip("_")
    if not slug:
        fallback = _SLUG_CLEAN_RE.sub("_", fallback_source_id.lower()).strip("_")
        slug = f"{fallback}_draft" if fallback else "model_draft"
    if not slug[0].isalnum():
        slug = f"model_{slug}"
    if slug.upper() in _WINDOWS_RESERVED_NAMES:
        slug = f"model_{slug}"
    slug = slug[:_MAX_BASE_SLUG_LENGTH].rstrip("_")
    if not slug or slug.upper() in _WINDOWS_RESERVED_NAMES:
        slug = "model_draft"
    return slug


def _preserve_source_version(source_version: str) -> str:
    """Preserve the source model's semantic version on the newly cloned draft."""
    try:
        return validate_model_version(source_version, "model_version")
    except DraftStorageError:
        return "0.1.0"


def _read_confined_source_text(
    source_dir: Path,
    rel_path: Path,
    *,
    label: str,
) -> str:
    if rel_path.is_absolute():
        raise PathEscapeError(f"Absolute path '{rel_path}' is not allowed for {label}.")
    candidate = source_dir / rel_path
    resolved = assert_path_within_root(
        candidate,
        source_dir,
        allow_equal=False,
        reject_symlinks=True,
        label=label,
    )
    if not resolved.is_file():
        raise SchemaValidationError(f"Required source file '{rel_path}' is missing or not a regular file.")
    try:
        return resolved.read_text(encoding="utf-8")
    except PermissionError:
        raise
    except OSError as exc:
        raise DraftFilesystemError(
            f"Unable to read source {label}: {exc.strerror or 'I/O error'}."
        ) from exc


def _write_staged_text(stage_dir: Path, rel_path: Path, content: str, *, label: str) -> Path:
    if rel_path.is_absolute():
        raise PathEscapeError(f"Absolute path '{rel_path}' is not allowed inside staged draft.")
    target = stage_dir / rel_path
    resolved = assert_path_within_root(
        target,
        stage_dir,
        allow_equal=False,
        reject_symlinks=True,
        label=label,
    )
    parent = resolved.parent
    assert_path_within_root(
        parent,
        stage_dir,
        allow_equal=True,
        reject_symlinks=True,
        label=f"{label} parent directory",
    )
    try:
        parent.mkdir(parents=True, exist_ok=True)
        with resolved.open("w", encoding="utf-8", newline="") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
    except PermissionError:
        raise
    except OSError as exc:
        raise DraftFilesystemError(
            f"Unable to write staged {label}: {exc.strerror or 'I/O error'}."
        ) from exc
    return resolved


class DraftService:
    """Focused service for cloning an existing model into an independent user draft."""

    def __init__(
        self,
        loader: ModelLoader,
        registry: PluginRegistry,
        draft_storage: DraftStorage,
        *,
        composition_engine: Optional[CompositionEngine] = None,
        preset_service: Optional[PresetService] = None,
    ) -> None:
        self._loader = loader
        self._registry = registry
        self._draft_storage = draft_storage
        self._composition_engine = composition_engine
        self._preset_service = preset_service
        self._lock = threading.Lock()

    def _invalidate_model_caches(
        self,
        draft_id: Optional[str],
        model_id: str,
        *,
        include_geometry_caches: bool = True,
    ) -> Dict[str, int]:
        return invalidate_model_caches(
            loader=self._loader,
            draft_id=draft_id,
            model_id=model_id,
            composition_engine=self._composition_engine,
            include_geometry_caches=include_geometry_caches,
        )

    def _check_plugins_available(self, model: ModelDefinition) -> None:
        self._registry.get_family(model.plugin)
        for comp in model.components.values():
            self._registry.get_component(comp.plugin)

    def _collect_existing_identifiers(self) -> Set[str]:
        """Collect all packaged and draft directory names, draft_ids, and model_ids."""
        taken: Set[str] = set()

        # 1. Packaged model directory names
        if self._loader.root.is_dir():
            try:
                for child in self._loader.root.iterdir():
                    if child.name.startswith("."):
                        continue
                    taken.add(child.name.lower())
            except OSError:
                pass

        # 2. All existing entries under drafts_dir (including invalid/unreadable dirs)
        drafts_dir = self._draft_storage.drafts_dir
        if os.path.lexists(drafts_dir) and not drafts_dir.is_symlink() and drafts_dir.is_dir():
            try:
                for child in drafts_dir.iterdir():
                    if is_staging_name(child.name):
                        continue
                    taken.add(child.name.lower())
            except OSError:
                pass

        # 3. Declared model_id and draft_id from all discoverable entries
        entries, _ = self._loader.discover_entries()
        for entry in entries:
            taken.add(entry.identifier.lower())
            try:
                loaded = self._loader.load_entry(entry)
                taken.add(loaded.model_id.lower())
                if loaded.draft_id:
                    taken.add(loaded.draft_id.lower())
            except Exception:
                continue

        return taken

    def _allocate_unique_identifiers(
        self,
        clean_name: str,
        source_model_id: str,
        existing_lower: Set[str],
        *,
        requested_model_id: Optional[str] = None,
        requested_draft_id: Optional[str] = None,
    ) -> Tuple[str, str]:
        if requested_model_id is not None:
            model_id = validate_safe_identifier(requested_model_id, "model_id")
            if model_id.lower() in existing_lower:
                raise DuplicateDraftIdentifierError(
                    f"Model identifier '{model_id}' already exists and cannot be overwritten."
                )
            if requested_draft_id is not None:
                draft_id = validate_safe_identifier(requested_draft_id, "draft_id")
                if draft_id.lower() in existing_lower:
                    raise DuplicateDraftIdentifierError(
                        f"Draft identifier '{draft_id}' already exists and cannot be overwritten."
                    )
                return draft_id, model_id

            # Auto-derive unique draft_id for explicit model_id
            draft_base = f"draft_{model_id}"[:56].rstrip("_")
            if not draft_base or draft_base.lower() in existing_lower:
                for n in range(2, 10000):
                    cand = f"{draft_base[:50]}_{n}"
                    if cand.lower() not in existing_lower:
                        return validate_safe_identifier(cand, "draft_id"), model_id
                return validate_safe_identifier(f"draft_{uuid.uuid4().hex[:12]}", "draft_id"), model_id
            return validate_safe_identifier(draft_base, "draft_id"), model_id

        if requested_draft_id is not None:
            draft_id = validate_safe_identifier(requested_draft_id, "draft_id")
            if draft_id.lower() in existing_lower:
                raise DuplicateDraftIdentifierError(
                    f"Draft identifier '{draft_id}' already exists and cannot be overwritten."
                )
            base_slug = _slugify_name(clean_name, source_model_id)
            model_id = base_slug
            if model_id.lower() in existing_lower or model_id.lower() == draft_id.lower():
                found: Optional[str] = None
                for n in range(2, 10000):
                    cand = f"{base_slug}_{n}"
                    if cand.lower() not in existing_lower and cand.lower() != draft_id.lower():
                        found = cand
                        break
                model_id = found or f"{base_slug[:40]}_{uuid.uuid4().hex[:8]}"
            return draft_id, validate_safe_identifier(model_id, "model_id")

        base_slug = _slugify_name(clean_name, source_model_id)
        for idx in range(0, 10000):
            suffix = "" if idx == 0 else f"_{idx + 1}"
            cand_model_id = f"{base_slug}{suffix}"
            draft_prefix = "draft_" if not base_slug.startswith("draft_") else "d_"
            cand_draft_id = f"{draft_prefix}{base_slug}{suffix}"
            if (
                cand_model_id.lower() not in existing_lower
                and cand_draft_id.lower() not in existing_lower
                and cand_model_id.lower() != cand_draft_id.lower()
            ):
                return (
                    validate_safe_identifier(cand_draft_id, "draft_id"),
                    validate_safe_identifier(cand_model_id, "model_id"),
                )

        token = uuid.uuid4().hex[:8]
        return (
            validate_safe_identifier(f"draft_{base_slug[:40]}_{token}", "draft_id"),
            validate_safe_identifier(f"{base_slug[:44]}_{token}", "model_id"),
        )

    def create_draft_from_model(
        self,
        source_model_id: str,
        *,
        name: Any,
        requested_model_id: Optional[str] = None,
        requested_draft_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Create an independent validated draft cloned from an existing model."""
        clean_source_id = validate_safe_identifier(source_model_id, "model_id")
        clean_name = validate_draft_name(name)

        with self._lock:
            # 1. Load & validate the source model fresh from disk
            source_model = self._loader.load(clean_source_id, force_reload=True)
            self._check_plugins_available(source_model)

            # 2. Verify source directory confinement
            source_dir = Path(source_model.source_dir)
            source_root = (
                self._draft_storage.drafts_dir
                if source_model.origin == ORIGIN_USER_DEFINED
                else self._loader.root
            )
            source_dir = assert_path_within_root(
                source_dir,
                source_root,
                allow_equal=False,
                reject_symlinks=True,
                label=f"source model '{source_model.model_id}'",
            )

            # 3. Read source manifest strictly inside source_dir
            manifest_path = assert_path_within_root(
                source_dir / "manifest.yaml",
                source_dir,
                allow_equal=False,
                reject_symlinks=True,
                label="source manifest.yaml",
            )
            raw_manifest = load_yaml_file(manifest_path)
            if not isinstance(raw_manifest, dict):
                raise SchemaValidationError(f"Source model '{source_model.model_id}' has an invalid manifest.")

            raw_components = raw_manifest.get("components", [])
            if not isinstance(raw_components, list) or not raw_components:
                raise SchemaValidationError(
                    f"Source model '{source_model.model_id}' declares no components."
                )

            component_rel_paths: List[Path] = []
            for entry in raw_components:
                if not isinstance(entry, str) or not entry.strip():
                    raise SchemaValidationError("Source manifest contains an invalid component path.")
                rel = Path(entry.strip())
                if rel.is_absolute() or rel.suffix != ".yaml":
                    raise SchemaValidationError(
                        f"Component path '{entry}' must be a relative .yaml file."
                    )
                component_rel_paths.append(rel)

            # 4. Ensure draft storage is ready & allocate unique identifiers
            try:
                self._draft_storage.ensure_initialized()
            except PermissionError:
                raise
            except (PathEscapeError, UnsafeIdentifierError):
                raise
            except DraftStorageError as exc:
                raise DraftFilesystemError(str(exc)) from exc

            existing_ids = self._collect_existing_identifiers()
            draft_id, new_model_id = self._allocate_unique_identifiers(
                clean_name,
                source_model.model_id,
                existing_ids,
                requested_model_id=requested_model_id,
                requested_draft_id=requested_draft_id,
            )

            now_iso = utc_now_iso()
            draft_version = _preserve_source_version(source_model.model_version)

            # 5. Prepare updated manifest preserving capabilities, modes, resolutions, plugins, etc.
            new_manifest: Dict[str, Any] = dict(raw_manifest)
            new_manifest.pop("name", None)
            for legacy_key in (
                "source_model_id",
                "source_model_version",
                "source_origin",
                "source_draft_id",
            ):
                new_manifest.pop(legacy_key, None)
            new_manifest["schema_version"] = source_model.schema_version
            new_manifest["draft_id"] = draft_id
            new_manifest["model_id"] = new_model_id
            new_manifest["model_version"] = draft_version
            new_manifest["family"] = source_model.family
            new_manifest["label"] = clean_name
            new_manifest["description"] = source_model.description
            new_manifest["status"] = "draft"
            new_manifest["origin"] = ORIGIN_USER_DEFINED
            new_manifest["plugin"] = source_model.plugin
            new_manifest["created_at"] = now_iso
            new_manifest["updated_at"] = now_iso

            derived_from: Dict[str, Any] = {
                "model_id": source_model.model_id,
                "model_version": source_model.model_version,
                "origin": source_model.origin,
            }
            if source_model.draft_id is not None:
                derived_from["draft_id"] = source_model.draft_id
            new_manifest["derived_from"] = derived_from
            new_manifest["components"] = [rel.as_posix() for rel in component_rel_paths]

            # Pre-read required and optional definition files from source before staging
            parameters_text = _read_confined_source_text(
                source_dir, Path("parameters.yaml"), label="parameters.yaml"
            )
            optional_files: List[Tuple[Path, str]] = []
            for opt_name in _OPTIONAL_TOP_LEVEL_YAML:
                opt_candidate = source_dir / opt_name
                if os.path.lexists(opt_candidate):
                    opt_text = _read_confined_source_text(
                        source_dir, Path(opt_name), label=opt_name
                    )
                    optional_files.append((Path(opt_name), opt_text))

            # If cloning a draft with registered mesh assets, verify and copy all
            # committed immutable blobs so the cloned draft is self-contained.
            cloned_asset_blobs: List[Tuple[Path, bytes]] = []
            if source_model.assets and source_model.origin == ORIGIN_USER_DEFINED and source_model.draft_id:
                for aid in sorted(source_model.assets.keys()):
                    rec = source_model.assets[aid]
                    blob_bytes = self._draft_storage.read_verified_draft_blob(
                        source_model.draft_id,
                        rec.content_sha256,
                        expected_byte_length=rec.byte_length,
                    )
                    cloned_asset_blobs.append((Path(rec.storage_path), blob_bytes))

            component_files: List[Tuple[Path, str]] = []
            for comp_rel in component_rel_paths:
                comp_text = _read_confined_source_text(
                    source_dir, comp_rel, label=f"component '{comp_rel.as_posix()}'"
                )
                component_files.append((comp_rel, comp_text))

            # Prepare copied built-in presets with updated model_id & model_version
            preset_files: List[Tuple[Path, str]] = []
            src_presets_dir = source_dir / "presets"
            if os.path.lexists(src_presets_dir):
                resolved_presets_dir = assert_path_within_root(
                    src_presets_dir,
                    source_dir,
                    allow_equal=False,
                    reject_symlinks=True,
                    label="presets directory",
                )
                if resolved_presets_dir.is_dir():
                    for pfile in sorted(resolved_presets_dir.iterdir(), key=lambda p: p.name):
                        if is_staging_name(pfile.name) or pfile.suffix != ".yaml":
                            continue
                        safe_pfile = assert_path_within_root(
                            pfile,
                            resolved_presets_dir,
                            allow_equal=False,
                            reject_symlinks=True,
                            label=f"preset '{pfile.name}'",
                        )
                        if not safe_pfile.is_file():
                            continue
                        raw_preset = load_yaml_file(safe_pfile)
                        if not isinstance(raw_preset, dict):
                            raise SchemaValidationError(
                                f"Source preset '{pfile.name}' must be a YAML mapping."
                            )
                        updated_preset = dict(raw_preset)
                        updated_preset["model_id"] = new_model_id
                        updated_preset["model_version"] = draft_version
                        preset_files.append((Path("presets") / pfile.name, dump_yaml(updated_preset)))

            manifest_yaml_text = dump_yaml(new_manifest)
            validated_holder: List[ModelDefinition] = []

            # 6. Stage files atomically and validate completely BEFORE exposing the draft
            def _populate(stage_dir: Path) -> None:
                _write_staged_text(stage_dir, Path("manifest.yaml"), manifest_yaml_text, label="manifest.yaml")
                _write_staged_text(stage_dir, Path("parameters.yaml"), parameters_text, label="parameters.yaml")
                for rel_opt, opt_content in optional_files:
                    _write_staged_text(stage_dir, rel_opt, opt_content, label=rel_opt.as_posix())
                for rel_comp, comp_content in component_files:
                    _write_staged_text(
                        stage_dir, rel_comp, comp_content, label=f"component '{rel_comp.as_posix()}'"
                    )
                for rel_preset, preset_content in preset_files:
                    _write_staged_text(
                        stage_dir, rel_preset, preset_content, label=f"preset '{rel_preset.as_posix()}'"
                    )
                for rel_blob, blob_bytes in cloned_asset_blobs:
                    blob_target = assert_path_within_root(
                        stage_dir / rel_blob,
                        stage_dir,
                        allow_equal=False,
                        reject_symlinks=True,
                        label=f"cloned asset blob '{rel_blob.name}'",
                    )
                    blob_target.parent.mkdir(parents=True, exist_ok=True)
                    with blob_target.open("wb") as handle:
                        handle.write(blob_bytes)
                        handle.flush()
                        os.fsync(handle.fileno())

                # Validate the staged draft strictly before atomic rename makes it visible
                staged_model = load_model_definition(
                    stage_dir,
                    origin=ORIGIN_USER_DEFINED,
                    expected_draft_id=draft_id,
                    root_boundary=self._draft_storage.drafts_dir,
                    registry=self._registry,
                    draft_storage=self._draft_storage,
                    blob_root_override=stage_dir,
                )
                self._check_plugins_available(staged_model)
                if staged_model.model_id != new_model_id or staged_model.draft_id != draft_id:
                    raise SchemaValidationError(
                        "Staged draft failed identity verification before commit."
                    )
                if staged_model.status != "draft" or staged_model.origin != ORIGIN_USER_DEFINED:
                    raise SchemaValidationError(
                        "Staged draft failed lifecycle verification before commit."
                    )
                validated_holder.append(staged_model)

            try:
                self._draft_storage.stage_draft_directory(draft_id, _populate)
            except (
                PermissionError,
                DraftCreationError,
                PathEscapeError,
                UnsafeIdentifierError,
                SchemaValidationError,
                YAMLLoadError,
            ):
                raise
            except OSError as exc:
                raise DraftFilesystemError(
                    f"Failed to persist draft '{draft_id}': {exc.strerror or 'storage error'}."
                ) from exc
            except DraftStorageError as exc:
                raise DraftFilesystemError(f"Failed to persist draft '{draft_id}': {exc}") from exc

            # Refresh loader cache only for the newly created draft without evicting unrelated models
            self._invalidate_model_caches(draft_id, new_model_id)
            created = validated_holder[0]

            derived_from_json: Dict[str, Any] = {
                "modelId": created.source_model_id,
                "modelVersion": created.source_model_version,
                "origin": created.source_origin,
            }
            if created.source_draft_id is not None:
                derived_from_json["draftId"] = created.source_draft_id

            response: Dict[str, Any] = {
                "draftId": created.draft_id,
                "modelId": created.model_id,
                "modelVersion": created.model_version,
                "schemaVersion": created.schema_version,
                "name": created.label,
                "label": created.label,
                "description": created.description,
                "tags": list(created.tags),
                "status": created.status,
                "origin": created.origin,
                "createdAt": created.created_at,
                "updatedAt": created.updated_at,
                "revision": created.revision,
                "manifestRevision": created.manifest_revision or created.revision,
                "modelRevision": created.model_revision,
                "derivedFrom": derived_from_json,
                "sourceModelId": created.source_model_id,
                "sourceModelVersion": created.source_model_version,
                "sourceOrigin": created.source_origin,
            }
            if created.source_draft_id is not None:
                response["sourceDraftId"] = created.source_draft_id
            return response

    def update_draft_files(
        self,
        draft_id: str,
        expected_revision: Any,
        changes: Optional[Mapping[str, Union[str, Dict[str, Any], None]]] = None,
        *,
        changes_builder: Optional[
            Callable[
                [ModelDefinition, Mapping[str, str]],
                Mapping[str, Union[str, Dict[str, Any], None]],
            ]
        ] = None,
        allow_noop: bool = False,
        invalidate_geometry_caches: bool = True,
        validate_geometry: bool = False,
    ) -> Dict[str, Any]:
        """Atomically apply transactional multi-file YAML updates to a user-defined draft.

        Enforces model-wide optimistic concurrency (`expected_revision` must match
        the draft's live `modelRevision`), strict relative path allow-listing,
        full pre-commit validation, cross-platform atomic snapshot switching, clean
        rollback on failure, and surgical per-model cache invalidation.
        """
        return execute_draft_file_transaction(
            draft_id=draft_id,
            expected_revision=expected_revision,
            changes=changes,
            changes_builder=changes_builder,
            loader=self._loader,
            registry=self._registry,
            draft_storage=self._draft_storage,
            service_lock=self._lock,
            composition_engine=self._composition_engine,
            read_only_error_cls=ReadOnlyModelError,
            immutable_error_cls=ImmutableMetadataError,
            validation_error_cls=InvalidDraftMetadataError,
            conflict_error_cls=RevisionConflictError,
            filesystem_error_cls=DraftFilesystemError,
            now_iso_fn=utc_now_iso,
            allow_noop=allow_noop,
            invalidate_geometry_caches=invalidate_geometry_caches,
            preset_service=self._preset_service,
            validate_geometry=validate_geometry,
        )

    def update_draft_parameter_lifecycle(
        self,
        model_id: str,
        parameter_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Transactionally deprecate, reactivate, or update replacement metadata on a draft parameter.

        Uses ``DraftService.update_draft_files()`` exclusively so revision verification,
        complete replacement-graph validation, no-op detection, YAML patching, atomic
        snapshot commitment, and rollback all execute inside the single unified lock.
        Lifecycle-only changes do not evict geometry caches or regenerate meshes.
        """
        clean_model_id = validate_safe_identifier(model_id, "model_id")
        clean_param_id = validate_parameter_identifier(parameter_id)

        if not isinstance(payload, dict):
            raise InvalidDraftMetadataError(
                "Parameter lifecycle payload must be a JSON object.",
                code="invalid_request",
            )

        allowed_top_keys = frozenset({"expectedModelRevision", "changes"})
        unknown_top_keys = sorted(k for k in payload.keys() if k not in allowed_top_keys)
        if unknown_top_keys:
            raise ImmutableMetadataError(
                f"Unsupported parameter lifecycle field(s): {', '.join(unknown_top_keys)}."
            )

        if "expectedModelRevision" not in payload:
            msg = "Missing required 'expectedModelRevision' token. Reload the draft before updating lifecycle metadata."
            raise InvalidDraftMetadataError(
                msg,
                field_errors={"expectedModelRevision": msg},
                code="invalid_revision",
            )
        try:
            expected_model_revision = validate_revision_token(
                payload.get("expectedModelRevision"), "expectedModelRevision"
            )
        except DraftStorageError as exc:
            raise InvalidDraftMetadataError(
                str(exc),
                field_errors={"expectedModelRevision": str(exc)},
                code="invalid_revision",
            ) from exc

        raw_changes = payload.get("changes")
        if not isinstance(raw_changes, dict) or not raw_changes:
            raise InvalidDraftMetadataError(
                "Parameter lifecycle update requires a non-empty 'changes' object.",
                field_errors={"changes": "At least one lifecycle field ('deprecated' or 'replacementParameter') must be provided."},
                code="invalid_request",
            )

        disallowed_msg = check_allowed_lifecycle_change_keys(raw_changes)
        if disallowed_msg:
            raise ImmutableMetadataError(disallowed_msg)

        def _build_lifecycle_changes(
            live_model: ModelDefinition,
            current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            existing_param = live_model.parameters.get(clean_param_id)
            if existing_param is None:
                raise ParameterNotFoundError(live_model.model_id, clean_param_id)

            (
                next_deprecated,
                next_replacement,
                is_noop,
                field_errors,
                error_code,
            ) = resolve_and_validate_lifecycle_changes(
                live_model, existing_param, raw_changes
            )
            if field_errors:
                first_msg = next(iter(field_errors.values()))
                raise InvalidDraftMetadataError(
                    first_msg,
                    field_errors=field_errors,
                    code=error_code or "invalid_lifecycle_field",
                )

            if is_noop:
                # Signal clean no-op to execute_draft_file_transaction: zero snapshots,
                # zero revision bump, zero cache invalidation.
                return {}

            original_params_text = current_files.get("parameters.yaml")
            if original_params_text is None:
                raise SchemaValidationError("Draft is missing required 'parameters.yaml'.")

            try:
                updated_params_yaml = apply_parameter_lifecycle_to_yaml(
                    original_params_text,
                    clean_param_id,
                    deprecated=next_deprecated,
                    replacement_parameter=next_replacement,
                )
            except KeyError as exc:
                raise ParameterNotFoundError(live_model.model_id, clean_param_id) from exc

            return {"parameters.yaml": updated_params_yaml}

        try:
            tx_result = self.update_draft_files(
                clean_model_id,
                expected_model_revision,
                changes_builder=_build_lifecycle_changes,
                allow_noop=True,
                invalidate_geometry_caches=False,
            )
        except RevisionConflictError as conflict:
            latest_param_json: Optional[Dict[str, Any]] = conflict.current_parameter
            if latest_param_json is None:
                try:
                    fresh = self._loader.load(clean_model_id, force_reload=True)
                    fresh_param = fresh.parameters.get(clean_param_id)
                    if fresh_param is not None:
                        latest_param_json = fresh_param.to_json()
                except Exception:
                    latest_param_json = None
            raise RevisionConflictError(
                "Draft was modified since you loaded it. Reload the latest parameter definition before updating lifecycle metadata.",
                current_revision=conflict.current_revision,
                current_metadata=conflict.current_metadata,
                current_manifest_revision=conflict.current_manifest_revision,
                current_model_revision=conflict.current_model_revision,
                current_parameter=latest_param_json,
            ) from conflict

        is_noop = bool(tx_result.get("noOp", False))
        # On a no-op, load via cache without forcing unnecessary re-read; on commit, loader was invalidated.
        reloaded = self._loader.load(tx_result["modelId"], force_reload=not is_noop)
        updated_param = reloaded.parameters.get(clean_param_id)
        if updated_param is None:
            raise ParameterNotFoundError(reloaded.model_id, clean_param_id)

        detail_json = self._build_model_detail_json(reloaded)
        return {
            "draftId": reloaded.draft_id,
            "modelId": reloaded.model_id,
            "modelVersion": reloaded.model_version,
            "parameterId": updated_param.id,
            "deprecated": updated_param.deprecated,
            "replacementParameter": updated_param.replacement_parameter,
            "noOp": is_noop,
            "revision": tx_result["manifestRevision"],
            "manifestRevision": tx_result["manifestRevision"],
            "modelRevision": tx_result["modelRevision"],
            "updatedAt": tx_result["updatedAt"],
            "parameter": updated_param.to_json(),
            "model": detail_json,
        }

    def _build_model_detail_json(self, model: ModelDefinition) -> Dict[str, Any]:
        """Serialize ModelDefinition detail with plugin-declared configurationSchema attached."""
        detail_json = model.to_detail_json()
        detail_json["available"] = True
        try:
            family_plugin = self._registry.get_family(model.plugin)
            detail_json["configurationSchema"] = family_plugin.get_configuration_schema(model)
        except Exception:
            detail_json["configurationSchema"] = {
                "schemaVersion": "1.0",
                "family": model.plugin,
                "modelId": model.model_id,
                "editable": False,
                "unknownFieldsPolicy": "read_only_preserve",
                "sections": [],
            }
        return detail_json

    def update_draft_configuration(
        self,
        model_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Transactionally update bounded numeric anatomical coefficients on an editable user draft.

        Executes entirely inside `DraftService.update_draft_files()`'s unified lock:
        verifies editable user-defined draft and `expectedModelRevision`, re-applies
        strictly allow-listed plugin schema changes to a live candidate clone, runs
        Tier A schema + Tier B semantic + isolated non-cached low-resolution Tier C
        geometry validation, stages `anatomy.yaml` preserving all unrelated fields,
        commits via immutable snapshots + `CURRENT`, and surgically invalidates only
        the affected model's caches.
        """
        clean_model_id = validate_safe_identifier(model_id, "model_id")

        if not isinstance(payload, dict):
            raise InvalidDraftMetadataError(
                "Configuration update payload must be a JSON object.",
                code="invalid_request",
            )

        allowed_top_keys = frozenset({"expectedModelRevision", "changes"})
        unknown_top_keys = sorted(k for k in payload.keys() if k not in allowed_top_keys)
        if unknown_top_keys:
            raise ImmutableMetadataError(
                f"Unsupported configuration update field(s): {', '.join(unknown_top_keys)}."
            )

        if "expectedModelRevision" not in payload:
            msg = "Missing required 'expectedModelRevision' token. Reload the draft before saving configuration changes."
            raise InvalidDraftMetadataError(
                msg,
                field_errors={"expectedModelRevision": msg},
                code="invalid_revision",
            )
        try:
            expected_model_revision = validate_revision_token(
                payload.get("expectedModelRevision"), "expectedModelRevision"
            )
        except DraftStorageError as exc:
            raise InvalidDraftMetadataError(
                str(exc),
                field_errors={"expectedModelRevision": str(exc)},
                code="invalid_revision",
            ) from exc

        raw_changes = payload.get("changes")
        if not isinstance(raw_changes, dict) or not raw_changes:
            raise InvalidDraftMetadataError(
                "Configuration update requires a non-empty 'changes' object.",
                field_errors={"changes": "At least one editable configuration field must be provided."},
                code="invalid_configuration_patch",
            )

        # Import locally to avoid circular dependency with config_preview.py / draft_validator.py
        from .config_preview import (
            PreviewGeometryValidationError,
            apply_configuration_updates_to_yaml,
            apply_profile_updates_to_yaml,
            normalize_and_apply_configuration_patch,
        )
        from .draft_validator import validate_model_definition_complete

        validation_holder: List[Dict[str, Any]] = []

        def _build_configuration_changes(
            live_model: ModelDefinition,
            current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            family_plugin = self._registry.get_family(live_model.plugin)
            schema = family_plugin.get_configuration_schema(live_model)

            (
                candidate_model,
                updates_by_file,
                changed_count,
                semantic_issues,
            ) = normalize_and_apply_configuration_patch(
                live_model,
                schema,
                raw_changes,
                self._registry,
                require_non_empty=True,
            )

            anatomy_updates = updates_by_file.get("anatomy.yaml") or {}
            profile_updates = updates_by_file.get("profiles.yaml") or {}
            if changed_count == 0 or (not anatomy_updates and not profile_updates):
                # No-op: zero snapshots, unchanged revisions, zero cache evictions.
                return {}

            # Complete-draft validation on the final candidate state inside the lock (ANAT-225B):
            # validates schema, plugin, configuration, expressions, profiles, dependencies,
            # and isolated non-caching low-res Tier C geometry & attachments.
            extra_sem_diags = [
                {
                    "severity": str(i.get("severity", "warning")).lower(),
                    "code": str(i.get("code", "configuration_notice")),
                    "category": "configuration",
                    "message": str(i.get("message", "")),
                    **({"path": str(i["path"])} if i.get("path") else {}),
                }
                for i in semantic_issues
                if isinstance(i, dict) and str(i.get("severity", "")).lower() != "error"
            ]
            validation_json = validate_model_definition_complete(
                candidate_model,
                registry=self._registry,
                preset_service=self._preset_service,
                include_geometry=True,
                extra_diagnostics=extra_sem_diags,
            )
            if not validation_json.get("valid", False):
                first_err = (
                    validation_json["errors"][0].get("message")
                    if validation_json.get("errors")
                    else "Candidate configuration failed complete draft validation."
                )
                raise PreviewGeometryValidationError(
                    str(first_err),
                    validation=validation_json,
                    model_id=live_model.model_id,
                    draft_id=live_model.draft_id,
                    expected_model_revision=expected_model_revision,
                    model_revision=live_model.model_revision,
                    base_geometry_config_revision=live_model.geometry_config_revision or "",
                    candidate_geometry_config_revision=candidate_model.geometry_config_revision or "",
                )
            validation_holder.append(validation_json)

            staged_files: Dict[str, str] = {}
            if anatomy_updates:
                original_anatomy_text = current_files.get("anatomy.yaml")
                if original_anatomy_text is None:
                    raise SchemaValidationError("Draft is missing required 'anatomy.yaml'.")
                staged_files["anatomy.yaml"] = apply_configuration_updates_to_yaml(
                    original_anatomy_text,
                    anatomy_updates,
                )

            if profile_updates:
                original_profiles_text = current_files.get("profiles.yaml")
                if original_profiles_text is None:
                    raise SchemaValidationError("Draft is missing required 'profiles.yaml'.")
                staged_files["profiles.yaml"] = apply_profile_updates_to_yaml(
                    original_profiles_text,
                    profile_updates,
                )

            return staged_files

        try:
            tx_result = self.update_draft_files(
                clean_model_id,
                expected_model_revision,
                changes_builder=_build_configuration_changes,
                allow_noop=True,
                invalidate_geometry_caches=True,
            )
        except RevisionConflictError as conflict:
            latest_schema: Optional[Dict[str, Any]] = conflict.current_configuration_schema
            if latest_schema is None:
                try:
                    fresh_model = self._loader.load(clean_model_id, force_reload=True)
                    latest_schema = self._registry.get_family(
                        fresh_model.plugin
                    ).get_configuration_schema(fresh_model)
                except Exception:
                    latest_schema = None
            raise RevisionConflictError(
                "Draft was modified since you loaded it. Reload the latest configuration before saving.",
                current_revision=conflict.current_revision,
                current_metadata=conflict.current_metadata,
                current_manifest_revision=conflict.current_manifest_revision,
                current_model_revision=conflict.current_model_revision,
                current_configuration_schema=latest_schema,
            ) from conflict

        is_noop = bool(tx_result.get("noOp", False))
        reloaded = self._loader.load(tx_result["modelId"], force_reload=not is_noop)
        detail_json = self._build_model_detail_json(reloaded)
        return {
            "draftId": reloaded.draft_id,
            "modelId": reloaded.model_id,
            "modelVersion": reloaded.model_version,
            "revision": tx_result["manifestRevision"],
            "manifestRevision": tx_result["manifestRevision"],
            "modelRevision": tx_result["modelRevision"],
            "geometryConfigRevision": reloaded.geometry_config_revision,
            "updatedAt": tx_result["updatedAt"],
            "noOp": is_noop,
            "validation": validation_holder[0] if validation_holder else None,
            "model": detail_json,
        }

    def delete_draft_parameter(
        self,
        model_id: str,
        parameter_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Safely and transactionally delete an unused, unbound parameter from a user draft.

        Prevents TOCTOU races by executing revision verification, fresh dependency
        revalidation (via ANAT-224D.1), eligibility enforcement, YAML removal, full
        staged model validation, and atomic snapshot commit inside the single unified
        ``DraftService.update_draft_files()`` transaction lock.
        """
        clean_model_id = validate_safe_identifier(model_id, "model_id")
        clean_param_id = validate_parameter_identifier(parameter_id)

        if not isinstance(payload, dict):
            raise InvalidDraftMetadataError("Parameter deletion payload must be a JSON object.")

        allowed_top_keys = frozenset({"expectedModelRevision"})
        unknown_top_keys = sorted(k for k in payload.keys() if k not in allowed_top_keys)
        if unknown_top_keys:
            raise ImmutableMetadataError(
                f"Unsupported parameter deletion field(s): {', '.join(unknown_top_keys)}."
            )

        if "expectedModelRevision" not in payload:
            msg = "Missing required 'expectedModelRevision' token. Reload the draft before deleting a parameter."
            raise InvalidDraftMetadataError(msg, field_errors={"expectedModelRevision": msg})
        try:
            expected_model_revision = validate_revision_token(
                payload.get("expectedModelRevision"), "expectedModelRevision"
            )
        except DraftStorageError as exc:
            raise InvalidDraftMetadataError(
                str(exc), field_errors={"expectedModelRevision": str(exc)}
            ) from exc

        # Import locally to avoid circular import between parameter_dependencies and draft_service.
        from .parameter_dependencies import analyze_parameter_dependencies

        def _build_deletion_changes(
            live_model: ModelDefinition,
            current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            # Executed atomically INSIDE the unified draft transaction lock AFTER
            # verifying expectedModelRevision against the live on-disk snapshot.
            if clean_param_id not in live_model.parameters:
                raise ParameterNotFoundError(live_model.model_id, clean_param_id)

            report = analyze_parameter_dependencies(
                live_model,
                clean_param_id,
                preset_service=self._preset_service,
                registry=self._registry,
                require_complete=True,
            )

            blocked = evaluate_parameter_deletion_eligibility(
                live_model, clean_param_id, report
            )
            if blocked is not None:
                code, message = blocked
                raise ParameterDeletionBlockedError(
                    message,
                    model_id=live_model.model_id,
                    parameter_id=clean_param_id,
                    code=code,
                    dependency_report=report,
                )

            original_params_text = current_files.get("parameters.yaml")
            if original_params_text is None:
                raise SchemaValidationError("Draft is missing required 'parameters.yaml'.")

            try:
                updated_params_yaml = remove_parameter_from_yaml(
                    original_params_text, clean_param_id
                )
            except KeyError as exc:
                raise ParameterNotFoundError(live_model.model_id, clean_param_id) from exc

            return {"parameters.yaml": updated_params_yaml}

        try:
            tx_result = self.update_draft_files(
                clean_model_id,
                expected_model_revision,
                changes_builder=_build_deletion_changes,
            )
        except RevisionConflictError as conflict:
            latest_param_json: Optional[Dict[str, Any]] = conflict.current_parameter
            if latest_param_json is None:
                try:
                    fresh = self._loader.load(clean_model_id, force_reload=True)
                    fresh_param = fresh.parameters.get(clean_param_id)
                    if fresh_param is not None:
                        latest_param_json = fresh_param.to_json()
                except Exception:
                    latest_param_json = None
            raise RevisionConflictError(
                "Draft was modified since you loaded it. Reload the latest draft and re-check dependencies before deleting.",
                current_revision=conflict.current_revision,
                current_metadata=conflict.current_metadata,
                current_manifest_revision=conflict.current_manifest_revision,
                current_model_revision=conflict.current_model_revision,
                current_parameter=latest_param_json,
            ) from conflict

        reloaded = self._loader.load(tx_result["modelId"], force_reload=True)
        if clean_param_id in reloaded.parameters:
            raise DraftFilesystemError(
                f"Parameter '{clean_param_id}' was not removed after transactional commit."
            )

        detail_json = self._build_model_detail_json(reloaded)
        return {
            "draftId": reloaded.draft_id,
            "modelId": reloaded.model_id,
            "modelVersion": reloaded.model_version,
            "parameterId": clean_param_id,
            "deleted": True,
            "revision": tx_result["manifestRevision"],
            "manifestRevision": tx_result["manifestRevision"],
            "modelRevision": tx_result["modelRevision"],
            "updatedAt": tx_result["updatedAt"],
            "model": detail_json,
        }

    def create_draft_parameter(
        self,
        model_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Validate and transactionally append a new unbound parameter definition to a user draft.

        Uses ``DraftService.update_draft_files()`` exclusively for persistence,
        model-wide optimistic concurrency (`expectedModelRevision`), staging,
        full model validation, rollback, and surgical cache invalidation.
        """
        clean_model_id = validate_safe_identifier(model_id, "model_id")

        if not isinstance(payload, dict):
            raise InvalidDraftMetadataError("Parameter creation payload must be a JSON object.")

        # 1. Load model fresh from disk to enforce read-only protection first.
        current_model = self._loader.load(clean_model_id, force_reload=True)
        if (
            current_model.origin != ORIGIN_USER_DEFINED
            or current_model.status != "draft"
            or not current_model.draft_id
        ):
            raise ReadOnlyModelError(
                f"Model '{current_model.model_id}' is read-only "
                f"({current_model.origin}, {current_model.status}) and cannot be edited. "
                "Create a draft first."
            )

        allowed_top_keys = frozenset({"expectedModelRevision", "parameter"})
        unknown_top_keys = sorted(k for k in payload.keys() if k not in allowed_top_keys)
        if unknown_top_keys:
            raise ImmutableMetadataError(
                f"Unsupported parameter creation field(s): {', '.join(unknown_top_keys)}."
            )

        if "expectedModelRevision" not in payload:
            msg = "Missing required 'expectedModelRevision' token. Reload the draft before creating a parameter."
            raise InvalidDraftMetadataError(msg, field_errors={"expectedModelRevision": msg})
        try:
            expected_model_revision = validate_revision_token(
                payload.get("expectedModelRevision"), "expectedModelRevision"
            )
        except DraftStorageError as exc:
            raise InvalidDraftMetadataError(
                str(exc), field_errors={"expectedModelRevision": str(exc)}
            ) from exc

        raw_param = payload.get("parameter")
        if not isinstance(raw_param, dict) or not raw_param:
            msg = "Parameter creation requires a non-empty 'parameter' object."
            raise InvalidDraftMetadataError(msg, field_errors={"parameter": msg})

        # 2. Enforce strict allow-list of creation fields before validating values.
        disallowed_msg = check_allowed_parameter_create_keys(raw_param)
        if disallowed_msg:
            raise ImmutableMetadataError(disallowed_msg)

        # 3. Check model-wide optimistic concurrency early so stale callers receive 409 Conflict.
        actual_model_rev = current_model.model_revision or ""
        if not actual_model_rev or not hmac.compare_digest(expected_model_revision, actual_model_rev):
            latest_summary = current_model.to_summary_json()
            latest_summary["available"] = True
            raise RevisionConflictError(
                "Draft was modified since you loaded it. Reload the latest draft before creating a parameter.",
                current_revision=actual_model_rev,
                current_metadata=latest_summary,
                current_manifest_revision=current_model.manifest_revision,
                current_model_revision=actual_model_rev,
            )

        # 4. Reject duplicate parameter IDs explicitly with HTTP 409 Conflict (never rename/overwrite).
        raw_id = raw_param.get("id")
        if isinstance(raw_id, str) and raw_id in current_model.parameters:
            raise DuplicateParameterIdError(current_model.model_id, raw_id)

        # 5. Strictly validate the new parameter definition against model metadata & schema rules.
        param_id, param_spec, field_errors = validate_new_parameter_definition(
            current_model, raw_param
        )
        if field_errors or not param_id:
            first_msg = next(iter(field_errors.values()), "Invalid parameter definition.")
            raise InvalidDraftMetadataError(first_msg, field_errors=field_errors)

        if param_id in current_model.parameters:
            raise DuplicateParameterIdError(current_model.model_id, param_id)

        # 6. Read raw parameters.yaml from active snapshot and append the new parameter
        #    while preserving all existing parameters, order, and unrelated YAML fields.
        draft_root = self._draft_storage.resolve_draft_dir(current_model.draft_id)
        content_dir = self._draft_storage.resolve_draft_content_dir(draft_root)
        params_path = assert_path_within_root(
            content_dir / "parameters.yaml",
            content_dir,
            allow_equal=False,
            reject_symlinks=True,
            label="draft parameters.yaml",
        )
        try:
            original_params_text = params_path.read_text(encoding="utf-8")
        except PermissionError:
            raise
        except OSError as exc:
            raise DraftFilesystemError(
                f"Unable to read draft parameters.yaml: {exc.strerror or 'I/O error'}."
            ) from exc

        try:
            updated_params_yaml = append_parameter_to_yaml(
                original_params_text, param_id, param_spec
            )
        except FileExistsError as exc:
            raise DuplicateParameterIdError(current_model.model_id, param_id) from exc

        # 7. Persist strictly through DraftService.update_draft_files() for unified locking,
        #    authoritative revision verification, staging, full model validation, atomic commit,
        #    rollback on failure, and surgical per-model cache invalidation.
        tx_result = self.update_draft_files(
            current_model.draft_id,
            expected_model_revision,
            {"parameters.yaml": updated_params_yaml},
        )

        # 8. Reload committed model cleanly to return canonical created parameter & detail schema.
        reloaded = self._loader.load(current_model.model_id, force_reload=True)
        created_param = reloaded.parameters.get(param_id)
        if created_param is None:
            raise ParameterNotFoundError(reloaded.model_id, param_id)

        detail_json = self._build_model_detail_json(reloaded)
        return {
            "draftId": reloaded.draft_id,
            "modelId": reloaded.model_id,
            "modelVersion": reloaded.model_version,
            "revision": tx_result["manifestRevision"],
            "manifestRevision": tx_result["manifestRevision"],
            "modelRevision": tx_result["modelRevision"],
            "updatedAt": tx_result["updatedAt"],
            "parameter": created_param.to_json(),
            "bindingStatus": created_param.binding_status,
            "model": detail_json,
        }

    def update_draft_parameter(
        self,
        model_id: str,
        parameter_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Validate and transactionally update an existing parameter definition on a user draft.

        Uses ``DraftService.update_draft_files()`` exclusively for persistence,
        model-wide optimistic concurrency (`expectedModelRevision`), staging,
        full model validation, rollback, and surgical cache invalidation.
        """
        clean_model_id = validate_safe_identifier(model_id, "model_id")
        clean_param_id = validate_parameter_identifier(parameter_id)

        if not isinstance(payload, dict):
            raise InvalidDraftMetadataError("Parameter update payload must be a JSON object.")

        allowed_top_keys = frozenset({"expectedModelRevision", "changes"})
        unknown_top_keys = sorted(k for k in payload.keys() if k not in allowed_top_keys)
        if unknown_top_keys:
            raise ImmutableMetadataError(
                f"Unsupported parameter update field(s): {', '.join(unknown_top_keys)}."
            )

        if "expectedModelRevision" not in payload:
            msg = "Missing required 'expectedModelRevision' token. Reload the draft before saving."
            raise InvalidDraftMetadataError(msg, field_errors={"expectedModelRevision": msg})
        try:
            expected_model_revision = validate_revision_token(
                payload.get("expectedModelRevision"), "expectedModelRevision"
            )
        except DraftStorageError as exc:
            raise InvalidDraftMetadataError(
                str(exc), field_errors={"expectedModelRevision": str(exc)}
            ) from exc

        raw_changes = payload.get("changes")
        if not isinstance(raw_changes, dict) or not raw_changes:
            raise InvalidDraftMetadataError(
                "Parameter update requires a non-empty 'changes' object."
            )

        # 1. Load model fresh from disk to enforce read-only protection, parameter existence,
        #    and immutable-field checks before staging.
        current_model = self._loader.load(clean_model_id, force_reload=True)
        if (
            current_model.origin != ORIGIN_USER_DEFINED
            or current_model.status != "draft"
            or not current_model.draft_id
        ):
            raise ReadOnlyModelError(
                f"Model '{current_model.model_id}' is read-only "
                f"({current_model.origin}, {current_model.status}) and cannot be edited. "
                "Create a draft first."
            )

        existing_param = current_model.parameters.get(clean_param_id)
        if existing_param is None:
            raise ParameterNotFoundError(current_model.model_id, clean_param_id)

        # 2. Enforce strict immutable/editable allow-list (type-specific; parameter type is immutable)
        disallowed_msg = check_allowed_parameter_change_keys(existing_param, raw_changes)
        if disallowed_msg:
            raise ImmutableMetadataError(disallowed_msg)

        # 3. Check model-wide optimistic concurrency early so stale editors receive 409 Conflict
        #    with the latest server parameter definition rather than misleading bound errors.
        actual_model_rev = current_model.model_revision or ""
        if not actual_model_rev or not hmac.compare_digest(expected_model_revision, actual_model_rev):
            latest_summary = current_model.to_summary_json()
            latest_summary["available"] = True
            raise RevisionConflictError(
                "Draft was modified since you loaded it. Reload the latest parameter definition before saving.",
                current_revision=actual_model_rev,
                current_metadata=latest_summary,
                current_manifest_revision=current_model.manifest_revision,
                current_model_revision=actual_model_rev,
                current_parameter=existing_param.to_json(),
            )

        # 4. Strictly validate editable fields (without silently clamping invalid bounds/values)
        normalized_changes, field_errors = validate_parameter_changes(
            current_model, existing_param, raw_changes
        )
        if field_errors:
            first_msg = next(iter(field_errors.values()))
            raise InvalidDraftMetadataError(first_msg, field_errors=field_errors)

        # 5. Read raw parameters.yaml from active snapshot and patch only the target parameter's
        #    editable fields while preserving all unrelated parameters and YAML fields verbatim.
        draft_root = self._draft_storage.resolve_draft_dir(current_model.draft_id)
        content_dir = self._draft_storage.resolve_draft_content_dir(draft_root)
        params_path = assert_path_within_root(
            content_dir / "parameters.yaml",
            content_dir,
            allow_equal=False,
            reject_symlinks=True,
            label="draft parameters.yaml",
        )
        try:
            original_params_text = params_path.read_text(encoding="utf-8")
        except PermissionError:
            raise
        except OSError as exc:
            raise DraftFilesystemError(
                f"Unable to read draft parameters.yaml: {exc.strerror or 'I/O error'}."
            ) from exc

        try:
            updated_params_yaml = apply_parameter_changes_to_yaml(
                original_params_text, clean_param_id, normalized_changes
            )
        except KeyError as exc:
            raise ParameterNotFoundError(current_model.model_id, clean_param_id) from exc

        # 6. Persist strictly through DraftService.update_draft_files() for unified locking,
        #    authoritative revision check, staging, full model validation, atomic commit,
        #    rollback on failure, and surgical per-model cache invalidation.
        try:
            tx_result = self.update_draft_files(
                current_model.draft_id,
                expected_model_revision,
                {"parameters.yaml": updated_params_yaml},
            )
        except RevisionConflictError as conflict:
            # Enrich concurrent-race conflict with the latest server parameter definition
            latest_param_json: Optional[Dict[str, Any]] = conflict.current_parameter
            if latest_param_json is None:
                try:
                    fresh = self._loader.load(current_model.model_id, force_reload=True)
                    fresh_param = fresh.parameters.get(clean_param_id)
                    if fresh_param is not None:
                        latest_param_json = fresh_param.to_json()
                except Exception:
                    latest_param_json = None
            raise RevisionConflictError(
                "Draft was modified since you loaded it. Reload the latest parameter definition before saving.",
                current_revision=conflict.current_revision,
                current_metadata=conflict.current_metadata,
                current_manifest_revision=conflict.current_manifest_revision,
                current_model_revision=conflict.current_model_revision,
                current_parameter=latest_param_json,
            ) from conflict

        # 7. Reload committed model cleanly to return canonical parameter & detail schema
        reloaded = self._loader.load(current_model.model_id, force_reload=True)
        updated_param = reloaded.parameters.get(clean_param_id)
        if updated_param is None:
            raise ParameterNotFoundError(reloaded.model_id, clean_param_id)

        detail_json = self._build_model_detail_json(reloaded)
        return {
            "draftId": reloaded.draft_id,
            "modelId": reloaded.model_id,
            "modelVersion": reloaded.model_version,
            "revision": tx_result["manifestRevision"],
            "manifestRevision": tx_result["manifestRevision"],
            "modelRevision": tx_result["modelRevision"],
            "updatedAt": tx_result["updatedAt"],
            "parameter": updated_param.to_json(),
            "model": detail_json,
        }

    def update_draft_metadata(
        self,
        model_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Atomically update editable metadata (name, description, tags) of a user-defined draft.

        Enforces optimistic concurrency control via a required `expectedRevision` token verified
        atomically under both an in-process lock and a per-draft OS advisory lock before writing.
        Stale updates are rejected with RevisionConflictError (HTTP 409) without modifying disk.
        """
        clean_model_id = validate_safe_identifier(model_id, "model_id")
        if not isinstance(payload, dict):
            raise InvalidDraftMetadataError("Metadata update payload must be a JSON object.")

        with self._lock:
            # 1. Load target model fresh from disk
            current_model = self._loader.load(clean_model_id, force_reload=True)

            # 2. Enforce read-only protection on packaged, published, and non-draft models
            if (
                current_model.origin != ORIGIN_USER_DEFINED
                or current_model.status != "draft"
                or not current_model.draft_id
            ):
                raise ReadOnlyModelError(
                    f"Model '{current_model.model_id}' is read-only "
                    f"({current_model.origin}, {current_model.status}) and cannot be edited. "
                    "Create a draft first."
                )

            # 3. Strict allow-list rejecting immutable or unrecognized fields
            disallowed_keys = sorted(
                k for k in payload.keys() if k not in _ALLOWED_METADATA_UPDATE_KEYS
            )
            if disallowed_keys:
                fields_csv = ", ".join(disallowed_keys)
                raise ImmutableMetadataError(
                    f"Immutable or unsupported metadata field(s) cannot be modified: {fields_csv}."
                )

            # 4. Require a valid optimistic-concurrency expectedRevision token
            if "expectedRevision" not in payload:
                msg = "Missing required 'expectedRevision' token. Reload the draft before saving."
                raise InvalidDraftMetadataError(msg, field_errors={"expectedRevision": msg})
            try:
                expected_revision = validate_revision_token(
                    payload.get("expectedRevision"), "expectedRevision"
                )
            except DraftStorageError as exc:
                raise InvalidDraftMetadataError(
                    str(exc), field_errors={"expectedRevision": str(exc)}
                ) from exc

            editable_present = any(k in payload for k in _EDITABLE_METADATA_KEYS)
            if not editable_present:
                raise InvalidDraftMetadataError(
                    "At least one editable metadata field (name, description, or tags) must be provided."
                )

            if "name" in payload and "label" in payload:
                if payload["name"] != payload["label"]:
                    raise InvalidDraftMetadataError(
                        "Conflicting 'name' and 'label' values were provided.",
                        field_errors={"name": "Conflicting display name values provided."},
                    )

            # 5. Validate editable fields consistently with frontend rules
            field_errors: Dict[str, str] = {}

            raw_name = (
                payload["name"]
                if "name" in payload
                else payload["label"]
                if "label" in payload
                else current_model.label
            )
            next_name = current_model.label
            try:
                next_name = validate_metadata_name(raw_name)
            except DraftStorageError as exc:
                field_errors["name"] = str(exc)

            next_description = current_model.description
            if "description" in payload:
                try:
                    next_description = validate_metadata_description(payload["description"])
                except DraftStorageError as exc:
                    field_errors["description"] = str(exc)

            next_tags = current_model.tags
            if "tags" in payload:
                try:
                    next_tags = validate_metadata_tags(payload["tags"])
                except DraftStorageError as exc:
                    field_errors["tags"] = str(exc)

            if field_errors:
                first_msg = next(iter(field_errors.values()))
                raise InvalidDraftMetadataError(first_msg, field_errors=field_errors)

            # 6. Confine draft root strictly within drafts_dir (reject symlinks)
            draft_root = self._draft_storage.resolve_draft_dir(current_model.draft_id)

            # 7. Atomically verify revision + persist updated manifest under exclusive per-draft lock
            with self._draft_storage.draft_lock(current_model.draft_id):
                content_dir = self._draft_storage.resolve_draft_content_dir(draft_root)
                manifest_path = assert_path_within_root(
                    content_dir / "manifest.yaml",
                    content_dir,
                    allow_equal=False,
                    reject_symlinks=True,
                    label="draft manifest.yaml",
                )

                try:
                    original_manifest_bytes = manifest_path.read_bytes()
                except PermissionError:
                    raise
                except OSError as exc:
                    raise DraftFilesystemError(
                        f"Unable to read draft manifest.yaml: {exc.strerror or 'I/O error'}."
                    ) from exc

                actual_revision = compute_manifest_revision(original_manifest_bytes)
                if not hmac.compare_digest(expected_revision, actual_revision):
                    latest_model = load_model_definition(
                        content_dir,
                        origin=ORIGIN_USER_DEFINED,
                        expected_draft_id=current_model.draft_id,
                        root_boundary=self._draft_storage.drafts_dir,
                        registry=self._registry,
                    )
                    latest_summary = latest_model.to_summary_json()
                    latest_summary["available"] = True
                    raise RevisionConflictError(
                        "Draft metadata was modified since you loaded it. Reload the latest version or choose to overwrite with your changes.",
                        current_revision=actual_revision,
                        current_metadata=latest_summary,
                        current_manifest_revision=actual_revision,
                        current_model_revision=latest_model.model_revision,
                    )

                try:
                    original_manifest_text = original_manifest_bytes.decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise YAMLLoadError(f"Invalid UTF-8 in draft manifest.yaml: {exc}") from exc

                raw_manifest = load_yaml_string(original_manifest_text, source="manifest.yaml")
                if not isinstance(raw_manifest, dict):
                    raise SchemaValidationError(
                        f"Draft '{current_model.model_id}' has an invalid manifest."
                    )

                # Apply ONLY editable fields + updated_at while preserving every immutable key verbatim
                updated_manifest: Dict[str, Any] = dict(raw_manifest)
                updated_manifest.pop("name", None)
                updated_manifest["label"] = next_name
                updated_manifest["description"] = next_description
                if next_tags:
                    updated_manifest["tags"] = list(next_tags)
                else:
                    updated_manifest.pop("tags", None)
                updated_manifest["updated_at"] = utc_now_iso()

                for immutable_key in _IMMUTABLE_MANIFEST_KEYS:
                    if raw_manifest.get(immutable_key) != updated_manifest.get(immutable_key):
                        raise ImmutableMetadataError(
                            f"Immutable manifest field '{immutable_key}' cannot be altered."
                        )

                new_manifest_text = dump_yaml(updated_manifest)
                # Ensure a successful save always produces a distinct revision token even on
                # same-second identical-content saves.
                if new_manifest_text.encode("utf-8") == original_manifest_bytes:
                    prev_ts_raw = str(raw_manifest.get("updated_at") or updated_manifest["updated_at"])
                    updated_manifest["updated_at"] = bump_iso_timestamp_microsecond(prev_ts_raw)
                    new_manifest_text = dump_yaml(updated_manifest)

                reparsed = load_yaml_string(new_manifest_text, source="manifest.yaml")
                if not isinstance(reparsed, dict):
                    raise SchemaValidationError("Serialized manifest failed YAML verification.")

                if self._draft_storage.is_versioned_draft(current_model.draft_id):
                    # Versioned snapshot draft: commit a new immutable snapshot so active
                    # snapshots are never mutated in place while concurrent readers load them.
                    tracked_bytes = collect_tracked_model_files(content_dir, reject_symlinks=True)
                    staged_files = {
                        rel: raw_b.decode("utf-8") for rel, raw_b in tracked_bytes.items()
                    }
                    staged_files["manifest.yaml"] = new_manifest_text
                    reloaded_holder: List[ModelDefinition] = []
                    revisions_root = draft_root / REVISIONS_DIRNAME

                    def _populate_metadata_snapshot(stage_dir: Path) -> None:
                        for rel_posix in sorted(staged_files.keys()):
                            write_staged_text_file(
                                stage_dir,
                                Path(rel_posix),
                                staged_files[rel_posix],
                                label=rel_posix,
                                error_factory=DraftFilesystemError,
                            )
                        staged_model = load_model_definition(
                            stage_dir,
                            origin=ORIGIN_USER_DEFINED,
                            expected_draft_id=current_model.draft_id,
                            root_boundary=revisions_root,
                            registry=self._registry,
                        )
                        self._check_plugins_available(staged_model)
                        if (
                            staged_model.model_id != current_model.model_id
                            or staged_model.draft_id != current_model.draft_id
                            or staged_model.model_version != current_model.model_version
                            or staged_model.schema_version != current_model.schema_version
                            or staged_model.status != "draft"
                            or staged_model.origin != ORIGIN_USER_DEFINED
                            or staged_model.created_at != current_model.created_at
                        ):
                            raise SchemaValidationError(
                                "Updated draft failed immutable metadata verification."
                            )
                        reloaded_holder.append(staged_model)

                    try:
                        self._draft_storage.commit_draft_snapshot(
                            current_model.draft_id, _populate_metadata_snapshot
                        )
                    except (
                        PermissionError,
                        PathEscapeError,
                        UnsafeIdentifierError,
                        SchemaValidationError,
                        YAMLLoadError,
                        DraftCreationError,
                    ):
                        raise
                    except OSError as exc:
                        raise DraftFilesystemError(
                            f"Failed to save metadata for draft '{current_model.draft_id}': {exc.strerror or 'storage error'}."
                        ) from exc
                    except DraftStorageError as exc:
                        raise DraftFilesystemError(
                            f"Failed to save metadata for draft '{current_model.draft_id}': {exc}"
                        ) from exc
                    reloaded = reloaded_holder[0]
                else:
                    try:
                        self._draft_storage.write_text_atomic(manifest_path, new_manifest_text)
                    except PermissionError:
                        raise
                    except (PathEscapeError, UnsafeIdentifierError):
                        raise
                    except OSError as exc:
                        raise DraftFilesystemError(
                            f"Failed to save metadata for draft '{current_model.draft_id}': {exc.strerror or 'storage error'}."
                        ) from exc
                    except DraftStorageError as exc:
                        raise DraftFilesystemError(
                            f"Failed to save metadata for draft '{current_model.draft_id}': {exc}"
                        ) from exc

                    try:
                        reloaded = load_model_definition(
                            content_dir,
                            origin=ORIGIN_USER_DEFINED,
                            expected_draft_id=current_model.draft_id,
                            root_boundary=self._draft_storage.drafts_dir,
                            registry=self._registry,
                            draft_storage=self._draft_storage,
                        )
                        self._check_plugins_available(reloaded)
                        if (
                            reloaded.model_id != current_model.model_id
                            or reloaded.draft_id != current_model.draft_id
                            or reloaded.model_version != current_model.model_version
                            or reloaded.schema_version != current_model.schema_version
                            or reloaded.status != "draft"
                            or reloaded.origin != ORIGIN_USER_DEFINED
                            or reloaded.created_at != current_model.created_at
                        ):
                            raise SchemaValidationError(
                                "Updated draft failed immutable metadata verification."
                            )
                    except Exception:
                        # Roll back manifest.yaml atomically while still holding the lock
                        try:
                            self._draft_storage.write_text_atomic(manifest_path, original_manifest_text)
                        except Exception:
                            pass
                        raise

            self._invalidate_model_caches(
                current_model.draft_id,
                current_model.model_id,
                include_geometry_caches=False,
            )
            summary = reloaded.to_summary_json()
            summary["available"] = True
            return summary

    # ------------------------------------------------------------------
    # Transactional Semantic Region Management (ANAT-304B)
    # ------------------------------------------------------------------

    def _ensure_editable_draft_for_regions(self, model_id: str) -> str:
        """Verify target model exists and is an editable user-defined draft before mutation."""
        clean_model_id = validate_safe_identifier(model_id, "model_id")
        loaded = self._loader.load(clean_model_id, force_reload=True)
        if (
            loaded.origin != ORIGIN_USER_DEFINED
            or loaded.status != "draft"
            or not loaded.draft_id
        ):
            raise ReadOnlyModelError(
                f"Model '{loaded.model_id}' is read-only ({loaded.origin}, {loaded.status}) "
                "and semantic regions cannot be modified. Create a draft first."
            )
        return clean_model_id

    def _parse_region_expected_revision(self, payload: Any) -> str:
        raw_rev = extract_expected_model_revision(payload)
        try:
            return validate_revision_token(raw_rev, "expectedModelRevision")
        except DraftStorageError as exc:
            raise SemanticRegionOperationError(
                str(exc),
                code="invalid_request",
                field_errors={"expectedModelRevision": str(exc)},
            ) from exc

    def _build_semantic_region_response(
        self,
        tx_result: Dict[str, Any],
        reloaded: ModelDefinition,
        *,
        region: Optional[SemanticRegionRecord] = None,
        extra: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        doc_json = reloaded.semantic_regions.to_api_json(
            model_id=reloaded.model_id,
            model_revision=tx_result["modelRevision"],
            model_version=reloaded.model_version,
        )
        resp: Dict[str, Any] = {
            "draftId": reloaded.draft_id,
            "modelId": reloaded.model_id,
            "modelVersion": reloaded.model_version,
            "revision": tx_result["manifestRevision"],
            "manifestRevision": tx_result["manifestRevision"],
            "modelRevision": tx_result["modelRevision"],
            "geometryConfigRevision": reloaded.geometry_config_revision,
            "updatedAt": tx_result["updatedAt"],
            "noOp": bool(tx_result.get("noOp", False)),
            "schemaVersion": doc_json["schemaVersion"],
            "regions": doc_json["regions"],
            "count": doc_json["count"],
        }
        if region is not None:
            resp["region"] = region.to_json()
        if extra:
            resp.update(extra)
        return resp

    def create_draft_semantic_region(
        self,
        model_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Transactionally create a new semantic region in an editable user-defined draft."""
        clean_model_id = self._ensure_editable_draft_for_regions(model_id)
        expected_rev = self._parse_region_expected_revision(payload)
        created_holder: List[SemanticRegionRecord] = []

        def _build_changes(
            live_model: ModelDefinition,
            _current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            next_doc, created = apply_create_region(live_model.semantic_regions, payload)
            created_holder.append(created)
            return {SEMANTIC_REGION_FILENAME: serialize_semantic_region_file(next_doc)}

        tx_result = self.update_draft_files(
            clean_model_id,
            expected_rev,
            changes_builder=_build_changes,
            allow_noop=False,
            invalidate_geometry_caches=False,
            validate_geometry=False,
        )
        reloaded = self._loader.load(tx_result["modelId"], force_reload=True)
        return self._build_semantic_region_response(
            tx_result,
            reloaded,
            region=created_holder[0] if created_holder else None,
        )

    def update_draft_semantic_region(
        self,
        model_id: str,
        region_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Transactionally update editable metadata (`name`, `description`) of a semantic region."""
        if not is_valid_region_id(region_id):
            raise SemanticRegionOperationError(
                f"Invalid regionId {region_id!r}.",
                code="invalid_region_id",
            )
        clean_model_id = self._ensure_editable_draft_for_regions(model_id)
        expected_rev = self._parse_region_expected_revision(payload)
        updated_holder: List[SemanticRegionRecord] = []

        def _build_changes(
            live_model: ModelDefinition,
            _current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            next_doc, updated, changed = apply_update_region_metadata(
                live_model.semantic_regions,
                live_model.model_id,
                region_id,
                payload,
            )
            updated_holder.append(updated)
            if not changed:
                return {}
            return {SEMANTIC_REGION_FILENAME: serialize_semantic_region_file(next_doc)}

        tx_result = self.update_draft_files(
            clean_model_id,
            expected_rev,
            changes_builder=_build_changes,
            allow_noop=True,
            invalidate_geometry_caches=False,
            validate_geometry=False,
        )
        is_noop = bool(tx_result.get("noOp", False))
        reloaded = self._loader.load(tx_result["modelId"], force_reload=not is_noop)
        return self._build_semantic_region_response(
            tx_result,
            reloaded,
            region=updated_holder[0] if updated_holder else None,
        )

    def reparent_draft_semantic_region(
        self,
        model_id: str,
        region_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Transactionally move a semantic region (and its intact subtree) to a new parent or root."""
        if not is_valid_region_id(region_id):
            raise SemanticRegionOperationError(
                f"Invalid regionId {region_id!r}.",
                code="invalid_region_id",
            )
        clean_model_id = self._ensure_editable_draft_for_regions(model_id)
        expected_rev = self._parse_region_expected_revision(payload)
        moved_holder: List[SemanticRegionRecord] = []

        def _build_changes(
            live_model: ModelDefinition,
            _current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            next_doc, moved, changed = apply_reparent_region(
                live_model.semantic_regions,
                live_model.model_id,
                region_id,
                payload,
            )
            moved_holder.append(moved)
            if not changed:
                return {}
            return {SEMANTIC_REGION_FILENAME: serialize_semantic_region_file(next_doc)}

        tx_result = self.update_draft_files(
            clean_model_id,
            expected_rev,
            changes_builder=_build_changes,
            allow_noop=True,
            invalidate_geometry_caches=False,
            validate_geometry=False,
        )
        is_noop = bool(tx_result.get("noOp", False))
        reloaded = self._loader.load(tx_result["modelId"], force_reload=not is_noop)
        return self._build_semantic_region_response(
            tx_result,
            reloaded,
            region=moved_holder[0] if moved_holder else None,
        )

    def reorder_draft_semantic_regions(
        self,
        model_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Transactionally reorder one complete sibling group deterministically."""
        clean_model_id = self._ensure_editable_draft_for_regions(model_id)
        expected_rev = self._parse_region_expected_revision(payload)
        parent_holder: List[Optional[str]] = []

        def _build_changes(
            live_model: ModelDefinition,
            _current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            next_doc, parent_id, changed = apply_reorder_siblings(
                live_model.semantic_regions,
                payload,
            )
            parent_holder.append(parent_id)
            if not changed:
                return {}
            return {SEMANTIC_REGION_FILENAME: serialize_semantic_region_file(next_doc)}

        tx_result = self.update_draft_files(
            clean_model_id,
            expected_rev,
            changes_builder=_build_changes,
            allow_noop=True,
            invalidate_geometry_caches=False,
            validate_geometry=False,
        )
        is_noop = bool(tx_result.get("noOp", False))
        reloaded = self._loader.load(tx_result["modelId"], force_reload=not is_noop)
        return self._build_semantic_region_response(
            tx_result,
            reloaded,
            extra={"parentRegionId": parent_holder[0] if parent_holder else None},
        )

    def delete_draft_semantic_region(
        self,
        model_id: str,
        region_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Conservatively and transactionally delete a leaf semantic region (no cascade)."""
        if not is_valid_region_id(region_id):
            raise SemanticRegionOperationError(
                f"Invalid regionId {region_id!r}.",
                code="invalid_region_id",
            )
        clean_model_id = self._ensure_editable_draft_for_regions(model_id)
        expected_rev = self._parse_region_expected_revision(payload)

        def _build_changes(
            live_model: ModelDefinition,
            _current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            from .geometry_binding_service import inspect_region_binding_dependencies

            binding_deps = inspect_region_binding_dependencies(live_model, region_id)
            if binding_deps["bindingCount"] > 0:
                raise SemanticRegionOperationError(
                    (
                        f"Region '{region_id}' is referenced by {binding_deps['bindingCount']} "
                        f"geometry binding(s) and cannot be deleted until those bindings are resolved."
                    ),
                    code="region_referenced_by_bindings",
                    status_code=409,
                    region_id=region_id,
                    extra={"bindingIds": list(binding_deps["bindingIds"])},
                )
            next_doc, _deleted = apply_delete_region(
                live_model.semantic_regions,
                live_model.model_id,
                region_id,
                payload,
            )
            return {SEMANTIC_REGION_FILENAME: serialize_semantic_region_file(next_doc)}

        tx_result = self.update_draft_files(
            clean_model_id,
            expected_rev,
            changes_builder=_build_changes,
            allow_noop=False,
            invalidate_geometry_caches=False,
            validate_geometry=False,
        )
        reloaded = self._loader.load(tx_result["modelId"], force_reload=True)
        return self._build_semantic_region_response(
            tx_result,
            reloaded,
            extra={"deleted": True, "deletedRegionId": region_id},
        )

    # ------------------------------------------------------------------
    # Transactional Geometry Binding Management (ANAT-305B)
    # ------------------------------------------------------------------

    def _ensure_editable_draft_for_bindings(self, model_id: str) -> str:
        """Verify target model exists and is an editable user-defined draft before binding mutation."""
        clean_model_id = validate_safe_identifier(model_id, "model_id")
        loaded = self._loader.load(clean_model_id, force_reload=True)
        if (
            loaded.origin != ORIGIN_USER_DEFINED
            or loaded.status != "draft"
            or not loaded.draft_id
        ):
            raise ReadOnlyModelError(
                f"Model '{loaded.model_id}' is read-only ({loaded.origin}, {loaded.status}) "
                "and geometry bindings cannot be modified. Create a draft first."
            )
        return clean_model_id

    def _parse_binding_expected_revision(self, payload: Any) -> str:
        raw_rev = extract_binding_expected_model_revision(payload)
        try:
            return validate_revision_token(raw_rev, "expectedModelRevision")
        except DraftStorageError as exc:
            raise GeometryBindingOperationError(
                str(exc),
                code="invalid_request",
                field_errors={"expectedModelRevision": str(exc)},
            ) from exc

    def _build_geometry_binding_response(
        self,
        tx_result: Dict[str, Any],
        reloaded: ModelDefinition,
        *,
        binding: Optional[GeometryBindingRecord] = None,
        extra: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        ordered = reloaded.geometry_bindings.ordered_bindings()
        dependencies = build_geometry_binding_dependency_index(reloaded)
        resp: Dict[str, Any] = {
            "draftId": reloaded.draft_id,
            "modelId": reloaded.model_id,
            "modelVersion": reloaded.model_version,
            "revision": tx_result["manifestRevision"],
            "manifestRevision": tx_result["manifestRevision"],
            "modelRevision": tx_result["modelRevision"],
            "geometryConfigRevision": reloaded.geometry_config_revision,
            "updatedAt": tx_result["updatedAt"],
            "noOp": bool(tx_result.get("noOp", False)),
            "schemaVersion": reloaded.geometry_bindings.schema_version,
            "hasDocument": reloaded.geometry_bindings.has_document,
            "bindings": [b.to_json() for b in ordered],
            "count": len(ordered),
            "totalCount": len(ordered),
            "dependencies": dependencies,
            "validation": {
                "valid": True,
                "diagnostics": [],
            },
        }
        if binding is not None:
            resp["binding"] = binding.to_json()
        if extra:
            resp.update(extra)
        return resp

    def create_draft_geometry_binding(
        self,
        model_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Transactionally create a new geometry binding in an editable user-defined draft."""
        clean_model_id = self._ensure_editable_draft_for_bindings(model_id)
        expected_rev = self._parse_binding_expected_revision(payload)
        created_holder: List[GeometryBindingRecord] = []

        def _build_changes(
            live_model: ModelDefinition,
            _current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            next_doc, created = apply_create_binding(
                live_model,
                payload,
                draft_storage=self._draft_storage,
            )
            created_holder.append(created)
            return {GEOMETRY_BINDING_FILENAME: serialize_geometry_binding_file(next_doc)}

        tx_result = self.update_draft_files(
            clean_model_id,
            expected_rev,
            changes_builder=_build_changes,
            allow_noop=False,
            invalidate_geometry_caches=False,
            validate_geometry=False,
        )
        reloaded = self._loader.load(tx_result["modelId"], force_reload=True)
        return self._build_geometry_binding_response(
            tx_result,
            reloaded,
            binding=created_holder[0] if created_holder else None,
        )

    def update_draft_geometry_binding(
        self,
        model_id: str,
        binding_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Transactionally update membership (`replace`/`add`/`remove`) of an existing binding."""
        if not is_valid_binding_id(binding_id):
            raise GeometryBindingOperationError(
                f"Invalid bindingId {binding_id!r}.",
                code="invalid_binding_id",
            )
        clean_model_id = self._ensure_editable_draft_for_bindings(model_id)
        expected_rev = self._parse_binding_expected_revision(payload)
        updated_holder: List[GeometryBindingRecord] = []

        def _build_changes(
            live_model: ModelDefinition,
            _current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            next_doc, updated, changed = apply_update_binding_membership(
                live_model,
                binding_id,
                payload,
                draft_storage=self._draft_storage,
            )
            updated_holder.append(updated)
            if not changed:
                return {}
            return {GEOMETRY_BINDING_FILENAME: serialize_geometry_binding_file(next_doc)}

        tx_result = self.update_draft_files(
            clean_model_id,
            expected_rev,
            changes_builder=_build_changes,
            allow_noop=True,
            invalidate_geometry_caches=False,
            validate_geometry=False,
        )
        is_noop = bool(tx_result.get("noOp", False))
        reloaded = self._loader.load(tx_result["modelId"], force_reload=not is_noop)
        return self._build_geometry_binding_response(
            tx_result,
            reloaded,
            binding=updated_holder[0] if updated_holder else None,
        )

    def delete_draft_geometry_binding(
        self,
        model_id: str,
        binding_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Transactionally delete an existing geometry binding by `bindingId` (zero cascade)."""
        if not is_valid_binding_id(binding_id):
            raise GeometryBindingOperationError(
                f"Invalid bindingId {binding_id!r}.",
                code="invalid_binding_id",
            )
        clean_model_id = self._ensure_editable_draft_for_bindings(model_id)
        expected_rev = self._parse_binding_expected_revision(payload)

        def _build_changes(
            live_model: ModelDefinition,
            _current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            next_doc, _deleted = apply_delete_binding(
                live_model,
                binding_id,
                payload,
                draft_storage=self._draft_storage,
            )
            return {GEOMETRY_BINDING_FILENAME: serialize_geometry_binding_file(next_doc)}

        tx_result = self.update_draft_files(
            clean_model_id,
            expected_rev,
            changes_builder=_build_changes,
            allow_noop=False,
            invalidate_geometry_caches=False,
            validate_geometry=False,
        )
        reloaded = self._loader.load(tx_result["modelId"], force_reload=True)
        return self._build_geometry_binding_response(
            tx_result,
            reloaded,
            extra={"deleted": True, "deletedBindingId": binding_id},
        )

    def bulk_update_draft_geometry_bindings(
        self,
        model_id: str,
        payload: Any,
    ) -> Dict[str, Any]:
        """Atomically apply a bounded batch of geometry binding operations in one snapshot."""
        clean_model_id = self._ensure_editable_draft_for_bindings(model_id)
        expected_rev = self._parse_binding_expected_revision(payload)
        ops_holder: List[List[Dict[str, Any]]] = []

        def _build_changes(
            live_model: ModelDefinition,
            _current_files: Mapping[str, str],
        ) -> Dict[str, str]:
            next_doc, changed, op_results = apply_bulk_binding_operations(
                live_model,
                payload,
                draft_storage=self._draft_storage,
            )
            ops_holder.append(op_results)
            if not changed:
                return {}
            return {GEOMETRY_BINDING_FILENAME: serialize_geometry_binding_file(next_doc)}

        tx_result = self.update_draft_files(
            clean_model_id,
            expected_rev,
            changes_builder=_build_changes,
            allow_noop=True,
            invalidate_geometry_caches=False,
            validate_geometry=False,
        )
        is_noop = bool(tx_result.get("noOp", False))
        reloaded = self._loader.load(tx_result["modelId"], force_reload=not is_noop)
        return self._build_geometry_binding_response(
            tx_result,
            reloaded,
            extra={"operations": ops_holder[0] if ops_holder else []},
        )
