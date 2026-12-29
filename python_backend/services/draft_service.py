"""Service for creating independent editable model drafts from existing models.

Clones only required YAML definition files from a validated packaged model or
user-defined draft into ``<ANATOMIA_DATA_DIR>/models/drafts/<draft_id>/`` using
atomic directory staging, pre-commit schema validation, and rollback on failure.
Source models are never modified.
"""

from __future__ import annotations

import os
import re
import threading
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from ..core.serialization.yaml_loader import YAMLLoadError, dump_yaml, load_yaml_file
from ..models.draft_storage import (
    DraftStorage,
    DraftStorageError,
    PathEscapeError,
    UnsafeIdentifierError,
    assert_path_within_root,
    is_staging_name,
    utc_now_iso,
    validate_model_version,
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

_MAX_DRAFT_NAME_LENGTH = 80
_MAX_BASE_SLUG_LENGTH = 44
_SLUG_CLEAN_RE = re.compile(r"[^a-zA-Z0-9]+")
_OPTIONAL_TOP_LEVEL_YAML = ("anatomy.yaml", "profiles.yaml", "materials.yaml")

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


def validate_draft_name(raw_name: Any) -> str:
    """Validate and normalize a human-readable draft display name."""
    if not isinstance(raw_name, str):
        raise InvalidDraftNameError("Draft name is required and must be a string.")
    cleaned = raw_name.strip()
    if not cleaned:
        raise InvalidDraftNameError("Draft name cannot be empty.")
    if len(cleaned) > _MAX_DRAFT_NAME_LENGTH:
        raise InvalidDraftNameError(
            f"Draft name must be at most {_MAX_DRAFT_NAME_LENGTH} characters."
        )
    for ch in cleaned:
        code = ord(ch)
        if code < 0x20 or code == 0x7F:
            raise InvalidDraftNameError("Draft name cannot contain control characters or line breaks.")
    return cleaned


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
        with resolved.open("w", encoding="utf-8") as handle:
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
    ) -> None:
        self._loader = loader
        self._registry = registry
        self._draft_storage = draft_storage
        self._lock = threading.Lock()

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

                # Validate the staged draft strictly before atomic rename makes it visible
                staged_model = load_model_definition(
                    stage_dir,
                    origin=ORIGIN_USER_DEFINED,
                    expected_draft_id=draft_id,
                    root_boundary=self._draft_storage.drafts_dir,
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

            # Refresh loader cache so catalog & detail queries immediately reflect the new draft
            self._loader.clear_cache()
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
                "status": created.status,
                "origin": created.origin,
                "createdAt": created.created_at,
                "updatedAt": created.updated_at,
                "derivedFrom": derived_from_json,
                "sourceModelId": created.source_model_id,
                "sourceModelVersion": created.source_model_version,
                "sourceOrigin": created.source_origin,
            }
            if created.source_draft_id is not None:
                response["sourceDraftId"] = created.source_draft_id
            return response
