"""Transactional multi-file update engine for user-defined model drafts.

Implements ANAT-224A model-wide optimistic concurrency, strict relative path
allow-listing, out-of-sight staging, full pre-commit validation, cross-platform
atomic versioned snapshot commits (via `CURRENT` pointer replacement), clean
rollback on any failure, and surgical per-model cache invalidation.
"""

from __future__ import annotations

import hmac
import os
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple, Union

from ..core.serialization.yaml_loader import YAMLLoadError, dump_yaml, load_yaml_string
from ..models.composition import CompositionEngine
from ..models.draft_storage import (
    REQUIRED_MODEL_YAML,
    REVISIONS_DIRNAME,
    AssetIntegrityError,
    DraftStorage,
    DraftStorageError,
    PathEscapeError,
    UnsafeIdentifierError,
    assert_path_within_root,
    collect_tracked_model_files,
    compute_model_revision,
    extract_manifest_declared_files,
    utc_now_iso,
    validate_draft_relative_path,
    validate_revision_token,
    validate_safe_identifier,
)
from ..models.loader import ModelLoader, load_model_definition
from ..models.registry import PluginRegistry
from ..plugins.human.metrics import invalidate_model_graphs
from ..schemas.model_schema import ORIGIN_USER_DEFINED, ModelDefinition
from ..schemas.parameter_schema import SchemaValidationError

MAX_TRANSACTION_FILES = 64
MAX_TRANSACTION_FILE_BYTES = 2 * 1024 * 1024  # 2 MiB per YAML file

_IMMUTABLE_TRANSACTION_MANIFEST_FIELDS: Tuple[str, ...] = (
    "draft_id",
    "model_id",
    "origin",
    "status",
    "created_at",
    "derived_from",
)


def bump_iso_timestamp_microsecond(prev_ts_raw: str) -> str:
    """Return an ISO-8601 UTC timestamp strictly after `prev_ts_raw` by 1 microsecond."""
    prev_norm = (
        prev_ts_raw[:-1] + "+00:00"
        if prev_ts_raw.endswith(("Z", "z"))
        else prev_ts_raw
    )
    try:
        parsed_ts = datetime.fromisoformat(prev_norm).astimezone(timezone.utc)
        return (parsed_ts + timedelta(microseconds=1)).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    except ValueError:
        return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def write_staged_text_file(
    stage_dir: Path,
    rel_path: Path,
    content: str,
    *,
    label: str,
    error_factory: Callable[[str], Exception],
) -> Path:
    """Write UTF-8 text into `stage_dir/rel_path` with confinement, symlink rejection, and fsync."""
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
        raise error_factory(
            f"Unable to write staged {label}: {exc.strerror or 'I/O error'}."
        ) from exc
    return resolved


def invalidate_model_caches(
    *,
    loader: ModelLoader,
    draft_id: Optional[str],
    model_id: str,
    composition_engine: Optional[CompositionEngine] = None,
    include_geometry_caches: bool = True,
) -> Dict[str, int]:
    """Surgically evict caches for a single model/draft without disturbing unrelated models."""
    loader_evicted = loader.invalidate_model(draft_id=draft_id, model_id=model_id)
    if include_geometry_caches:
        comp_evicted = (
            composition_engine.invalidate_model(model_id)
            if composition_engine is not None
            else 0
        )
        graph_evicted = invalidate_model_graphs(model_id)
    else:
        comp_evicted = 0
        graph_evicted = 0
    return {
        "loader": loader_evicted,
        "composition": comp_evicted,
        "metricGraphs": graph_evicted,
    }


def _prepare_raw_changes(
    changes: Mapping[str, Union[str, Dict[str, Any], None]],
    *,
    validation_error_cls: type[Exception],
) -> List[Tuple[str, Optional[str]]]:
    if not isinstance(changes, Mapping) or not changes:
        raise validation_error_cls(
            "Transactional draft update requires a non-empty mapping of file changes."
        )
    if len(changes) > MAX_TRANSACTION_FILES:
        raise validation_error_cls(
            f"At most {MAX_TRANSACTION_FILES} files may be modified in a single transaction."
        )

    prepared_raw: List[Tuple[str, Optional[str]]] = []
    for raw_rel, raw_val in changes.items():
        if not isinstance(raw_rel, str):
            raise UnsafeIdentifierError("Model file path must be a non-empty string.")
        if raw_val is None:
            prepared_raw.append((raw_rel, None))
        elif isinstance(raw_val, str):
            raw_bytes = raw_val.encode("utf-8")
            if len(raw_bytes) > MAX_TRANSACTION_FILE_BYTES:
                raise validation_error_cls(
                    f"File '{raw_rel}' exceeds maximum allowed size ({MAX_TRANSACTION_FILE_BYTES} bytes)."
                )
            prepared_raw.append((raw_rel, raw_val))
        elif isinstance(raw_val, dict):
            serialized = dump_yaml(raw_val)
            if len(serialized.encode("utf-8")) > MAX_TRANSACTION_FILE_BYTES:
                raise validation_error_cls(
                    f"Serialized file '{raw_rel}' exceeds maximum allowed size."
                )
            prepared_raw.append((raw_rel, serialized))
        else:
            raise validation_error_cls(
                f"Change value for '{raw_rel}' must be a YAML string, mapping, or None (delete)."
            )
    return prepared_raw


def execute_draft_file_transaction(
    *,
    draft_id: str,
    expected_revision: Any,
    changes: Optional[Mapping[str, Union[str, Dict[str, Any], None]]] = None,
    changes_builder: Optional[
        Callable[
            [ModelDefinition, Mapping[str, str]],
            Mapping[str, Union[str, Dict[str, Any], None]],
        ]
    ] = None,
    loader: ModelLoader,
    registry: PluginRegistry,
    draft_storage: DraftStorage,
    service_lock: threading.Lock,
    composition_engine: Optional[CompositionEngine],
    read_only_error_cls: type[Exception],
    immutable_error_cls: type[Exception],
    validation_error_cls: type[Exception],
    conflict_error_cls: type[Exception],
    filesystem_error_cls: type[Exception],
    now_iso_fn: Callable[[], str] = utc_now_iso,
    allow_noop: bool = False,
    invalidate_geometry_caches: bool = True,
    preset_service: Optional[Any] = None,
    validate_geometry: bool = False,
) -> Dict[str, Any]:
    """Atomically apply multi-file YAML updates to a user-defined draft.

    Workflow:
    1. Validate identifier, expectedRevision token, and changes payload shape.
    2. Acquire unified locks in canonical order: `service_lock` -> `draft_storage.draft_lock`.
    3. Verify target is a user-defined editable draft (never packaged/published/deprecated).
    4. Compute live model-wide revision from active snapshot inside lock and verify match
       (raising `conflict_error_cls` -> HTTP 409 on stale revision).
    5. Optionally run `changes_builder(live_model, staged_files)` inside the lock to prevent
       TOCTOU races (e.g. dependency revalidation before parameter deletion).
    6. Validate all target relative paths against strict allow-list and verify immutable
       manifest identity/lifecycle invariants.
    7. Stage complete updated draft into `<draft_root>/revisions/.staging-<snap>.tmp`.
    8. Validate complete staged model via `load_model_definition` + `PluginRegistry`.
    9. Promote staged snapshot and atomically flip `<draft_root>/CURRENT`.
    10. Surgically invalidate ONLY the affected model's caches on commit success.
    """
    clean_target_id = validate_safe_identifier(draft_id, "draft_id")
    try:
        expected_rev = validate_revision_token(expected_revision, "expectedRevision")
    except DraftStorageError as exc:
        raise validation_error_cls(str(exc)) from exc

    if changes is None and changes_builder is None:
        raise validation_error_cls(
            "Transactional draft update requires a non-empty mapping of file changes."
        )
    if changes is not None and changes_builder is not None:
        raise validation_error_cls(
            "Transactional draft update accepts either 'changes' or 'changes_builder', not both."
        )

    # Pre-validate static payload types and sizes before acquiring locks or touching disk
    prepared_raw: List[Tuple[str, Optional[str]]] = (
        _prepare_raw_changes(changes, validation_error_cls=validation_error_cls)
        if changes is not None
        else []
    )

    with service_lock:
        current_model = loader.load(clean_target_id, force_reload=True)
        if (
            current_model.origin != ORIGIN_USER_DEFINED
            or current_model.status != "draft"
            or not current_model.draft_id
        ):
            raise read_only_error_cls(
                f"Model '{current_model.model_id}' is read-only "
                f"({current_model.origin}, {current_model.status}) and cannot be edited. "
                "Create a draft first."
            )

        target_draft_id = current_model.draft_id
        target_model_id = current_model.model_id
        draft_root = draft_storage.resolve_draft_dir(target_draft_id)

        with draft_storage.draft_lock(target_draft_id):
            content_dir = draft_storage.resolve_draft_content_dir(draft_root)

            # 1. Verify live model-wide revision atomically under exclusive lock
            try:
                actual_model_revision = compute_model_revision(content_dir, reject_symlinks=True)
            except PermissionError:
                raise
            except (PathEscapeError, UnsafeIdentifierError):
                raise
            except DraftStorageError as exc:
                raise filesystem_error_cls(str(exc)) from exc

            if not hmac.compare_digest(expected_rev, actual_model_revision):
                latest_model = load_model_definition(
                    content_dir,
                    origin=ORIGIN_USER_DEFINED,
                    expected_draft_id=target_draft_id,
                    root_boundary=draft_storage.drafts_dir,
                    registry=registry,
                    draft_storage=draft_storage,
                )
                latest_summary = latest_model.to_summary_json()
                latest_summary["available"] = True
                raise conflict_error_cls(
                    "Draft was modified since you loaded it. Reload the latest version before applying changes.",
                    current_revision=actual_model_revision,
                    current_metadata=latest_summary,
                    current_manifest_revision=latest_model.manifest_revision,
                    current_model_revision=actual_model_revision,
                )

            # 2. Read all currently tracked files safely from active snapshot
            try:
                tracked_bytes = collect_tracked_model_files(content_dir, reject_symlinks=True)
            except PermissionError:
                raise
            except (PathEscapeError, UnsafeIdentifierError):
                raise
            except DraftStorageError as exc:
                raise filesystem_error_cls(str(exc)) from exc

            staged_files: Dict[str, str] = {}
            for rel_posix, raw_bytes in tracked_bytes.items():
                try:
                    staged_files[rel_posix] = raw_bytes.decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise YAMLLoadError(f"Tracked model file '{rel_posix}' is not valid UTF-8.") from exc

            if changes_builder is not None:
                live_model = load_model_definition(
                    content_dir,
                    origin=ORIGIN_USER_DEFINED,
                    expected_draft_id=target_draft_id,
                    root_boundary=draft_storage.drafts_dir,
                    registry=registry,
                    draft_storage=draft_storage,
                )
                built_changes = changes_builder(live_model, dict(staged_files))
                if allow_noop and isinstance(built_changes, Mapping) and len(built_changes) == 0:
                    summary = live_model.to_summary_json()
                    summary["available"] = True
                    return {
                        "draftId": live_model.draft_id,
                        "modelId": live_model.model_id,
                        "modelVersion": live_model.model_version,
                        "revision": live_model.manifest_revision,
                        "manifestRevision": live_model.manifest_revision,
                        "modelRevision": live_model.model_revision,
                        "snapshotId": None,
                        "updatedAt": live_model.updated_at,
                        "changedFiles": [],
                        "invalidatedCaches": {"loader": 0, "composition": 0, "metricGraphs": 0},
                        "noOp": True,
                        "metadata": summary,
                    }
                prepared_raw = _prepare_raw_changes(
                    built_changes, validation_error_cls=validation_error_cls
                )

            original_manifest = load_yaml_string(staged_files["manifest.yaml"], source="manifest.yaml")
            if not isinstance(original_manifest, dict):
                raise SchemaValidationError(f"Draft '{target_model_id}' has an invalid manifest.")

            # Inspect incoming manifest (if changed) so newly declared component/definition paths
            # can be validated cleanly alongside existing manifest declarations.
            extra_allowed_set = set(extract_manifest_declared_files(original_manifest))
            incoming_manifest: Dict[str, Any] = dict(original_manifest)

            for raw_rel, new_text in prepared_raw:
                if raw_rel == "manifest.yaml":
                    if new_text is None:
                        raise validation_error_cls("Required file 'manifest.yaml' cannot be deleted.")
                    parsed_new = load_yaml_string(new_text, source="manifest.yaml")
                    if not isinstance(parsed_new, dict):
                        raise SchemaValidationError("Updated manifest.yaml must be a YAML mapping.")
                    for immutable_key in _IMMUTABLE_TRANSACTION_MANIFEST_FIELDS:
                        if parsed_new.get(immutable_key) != original_manifest.get(immutable_key):
                            raise immutable_error_cls(
                                f"Immutable manifest field '{immutable_key}' cannot be modified."
                            )
                    incoming_manifest = dict(parsed_new)
                    extra_allowed_set.update(extract_manifest_declared_files(incoming_manifest))

            extra_allowed = frozenset(extra_allowed_set)

            # 3. Validate all target paths against strict allow-list and apply changes in memory
            normalized_changes: Dict[str, Optional[str]] = {}
            for raw_rel, new_text in prepared_raw:
                norm_rel = validate_draft_relative_path(raw_rel, extra_allowed_paths=extra_allowed)
                if norm_rel in normalized_changes:
                    raise validation_error_cls(f"Duplicate file path '{norm_rel}' in transaction.")
                if new_text is None and norm_rel in REQUIRED_MODEL_YAML:
                    raise validation_error_cls(f"Required model file '{norm_rel}' cannot be deleted.")
                normalized_changes[norm_rel] = new_text

            for norm_rel, new_text in normalized_changes.items():
                if new_text is None:
                    staged_files.pop(norm_rel, None)
                else:
                    staged_files[norm_rel] = new_text

            # 4. Always refresh manifest.yaml updated_at (and guarantee both manifestRevision
            # and modelRevision advance even for same-second commits)
            updated_manifest = dict(incoming_manifest)
            updated_manifest["updated_at"] = now_iso_fn()
            staged_files["manifest.yaml"] = dump_yaml(updated_manifest)

            if staged_files["manifest.yaml"].encode("utf-8") == tracked_bytes["manifest.yaml"]:
                prev_ts = str(original_manifest.get("updated_at") or updated_manifest["updated_at"])
                updated_manifest["updated_at"] = bump_iso_timestamp_microsecond(prev_ts)
                staged_files["manifest.yaml"] = dump_yaml(updated_manifest)

            # 5. Stage complete draft snapshot, validate completely before commit, then flip CURRENT
            validated_holder: List[ModelDefinition] = []
            validation_report_holder: List[Dict[str, Any]] = []
            revisions_root = draft_root / REVISIONS_DIRNAME

            from .draft_validator import validate_model_definition_complete

            def _populate_and_validate(stage_dir: Path) -> None:
                for rel_posix in sorted(staged_files.keys()):
                    write_staged_text_file(
                        stage_dir,
                        Path(rel_posix),
                        staged_files[rel_posix],
                        label=rel_posix,
                        error_factory=filesystem_error_cls,
                    )

                staged_model = load_model_definition(
                    stage_dir,
                    origin=ORIGIN_USER_DEFINED,
                    expected_draft_id=target_draft_id,
                    root_boundary=revisions_root,
                    registry=registry,
                    draft_storage=draft_storage,
                )
                registry.get_family(staged_model.plugin)
                for comp in staged_model.components.values():
                    registry.get_component(comp.plugin)

                if (
                    staged_model.draft_id != target_draft_id
                    or staged_model.model_id != target_model_id
                    or staged_model.status != "draft"
                    or staged_model.origin != ORIGIN_USER_DEFINED
                    or staged_model.created_at != current_model.created_at
                ):
                    raise SchemaValidationError(
                        "Staged draft failed immutable identity and lifecycle verification."
                    )
                if not staged_model.model_revision:
                    raise SchemaValidationError("Staged draft failed model revision calculation.")

                # Complete-draft validation on the final staged candidate (ANAT-225B):
                # runs schema, plugin, config, expression, profile, and dependency checks
                # (plus isolated geometry validation when requested) without weakening
                # per-patch validation or regenerating geometry for metadata/lifecycle edits.
                complete_report = validate_model_definition_complete(
                    staged_model,
                    registry=registry,
                    preset_service=preset_service,
                    draft_storage=draft_storage,
                    include_geometry=validate_geometry,
                )
                if not complete_report.get("valid", False):
                    first_err = (
                        complete_report["errors"][0].get("message")
                        if complete_report.get("errors")
                        else "Staged draft failed complete validation."
                    )
                    raise SchemaValidationError(str(first_err))

                validated_holder.append(staged_model)
                validation_report_holder.append(complete_report)

            try:
                _, snap_id = draft_storage.commit_draft_snapshot(
                    target_draft_id, _populate_and_validate
                )
            except (
                PermissionError,
                PathEscapeError,
                UnsafeIdentifierError,
                AssetIntegrityError,
                SchemaValidationError,
                YAMLLoadError,
                read_only_error_cls,
                immutable_error_cls,
                validation_error_cls,
                conflict_error_cls,
                filesystem_error_cls,
            ):
                raise
            except OSError as exc:
                raise filesystem_error_cls(
                    f"Failed to commit transaction for draft '{target_draft_id}': {exc.strerror or 'storage error'}."
                ) from exc
            except DraftStorageError as exc:
                raise filesystem_error_cls(
                    f"Failed to commit transaction for draft '{target_draft_id}': {exc}"
                ) from exc

        # 6. Post-commit surgical cache invalidation (ONLY runs after durable commit!)
        invalidated = invalidate_model_caches(
            loader=loader,
            draft_id=target_draft_id,
            model_id=target_model_id,
            composition_engine=composition_engine,
            include_geometry_caches=invalidate_geometry_caches,
        )

        committed = validated_holder[0]
        summary = committed.to_summary_json()
        summary["available"] = True
        return {
            "draftId": committed.draft_id,
            "modelId": committed.model_id,
            "modelVersion": committed.model_version,
            "revision": committed.manifest_revision,
            "manifestRevision": committed.manifest_revision,
            "modelRevision": committed.model_revision,
            "snapshotId": snap_id,
            "updatedAt": committed.updated_at,
            "changedFiles": sorted(normalized_changes.keys()),
            "invalidatedCaches": invalidated,
            "noOp": False,
            "validation": validation_report_holder[0] if validation_report_holder else None,
            "metadata": summary,
        }
