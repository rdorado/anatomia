"""Dedicated user-writable storage and filesystem safety boundaries for model drafts.

User-created model drafts live strictly inside the user data directory:

    <ANATOMIA_DATA_DIR>/
        presets.json
        models/
            drafts/
                <draft_id>/
                    manifest.yaml
                    parameters.yaml
                    anatomy.yaml        (optional per model family)
                    profiles.yaml       (optional per model family)
                    materials.yaml      (optional per model family)
                    components/
                        *.yaml
                    presets/            (optional)
                        *.yaml

Packaged application models under ``data/models/`` are treated as strictly
read-only. All path resolution, symlink inspection, staging directory filtering,
and atomic write helpers in this module enforce strict confinement inside
``<ANATOMIA_DATA_DIR>/models/drafts/``.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

from ..schemas.model_schema import ORIGIN_USER_DEFINED

SAFE_IDENTIFIER_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
MODEL_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?(?:\+[a-zA-Z0-9._-]+)?$")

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


class DraftStorageError(ValueError):
    """Base error raised for unsafe or inaccessible draft storage operations."""


class UnsafeIdentifierError(DraftStorageError):
    """Raised when a draft or model identifier is not safe for filesystem paths."""


class PathEscapeError(DraftStorageError):
    """Raised when a path or symlink escapes the permitted directory boundary."""


@dataclass(frozen=True)
class DraftMetadata:
    """Validated identity and lifecycle metadata for a user-defined model draft."""

    draft_id: str
    model_id: str
    model_version: str
    schema_version: str
    status: str
    name: str
    description: str
    family: str
    plugin: str
    created_at: str
    updated_at: str
    origin: str = ORIGIN_USER_DEFINED

    def to_json(self) -> Dict[str, Any]:
        return {
            "draftId": self.draft_id,
            "modelId": self.model_id,
            "modelVersion": self.model_version,
            "schemaVersion": self.schema_version,
            "status": self.status,
            "name": self.name,
            "description": self.description,
            "family": self.family,
            "plugin": self.plugin,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
            "origin": self.origin,
        }


def utc_now_iso() -> str:
    """Return a canonical UTC ISO-8601 timestamp string."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def validate_safe_identifier(value: Any, field_name: str = "draft_id") -> str:
    """Validate that an identifier is strictly safe for cross-platform filesystem paths."""
    if not isinstance(value, str):
        raise UnsafeIdentifierError(f"Invalid {field_name}: expected a non-empty string.")
    if value != value.strip() or not value:
        raise UnsafeIdentifierError(f"Invalid {field_name} {value!r}: must not be empty or have leading/trailing whitespace.")
    if "\x00" in value or "/" in value or "\\" in value or ".." in value:
        raise UnsafeIdentifierError(f"Invalid {field_name} {value!r}: path separators and traversal tokens are forbidden.")
    if not SAFE_IDENTIFIER_RE.match(value):
        raise UnsafeIdentifierError(
            f"Invalid {field_name} {value!r}: must start with an alphanumeric character and use only [A-Za-z0-9_-] (max 64 chars)."
        )
    if value.upper() in _WINDOWS_RESERVED_NAMES:
        raise UnsafeIdentifierError(f"Invalid {field_name} {value!r}: reserved filesystem name is not allowed.")
    return value


def validate_model_version(value: Any, field_name: str = "model_version") -> str:
    """Validate a semantic version string such as '0.1.0' or '1.0.0-draft.1'."""
    if not isinstance(value, str) or not value.strip():
        raise DraftStorageError(f"Invalid {field_name}: expected a non-empty version string.")
    cleaned = value.strip()
    if not MODEL_VERSION_RE.match(cleaned):
        raise DraftStorageError(
            f"Invalid {field_name} {value!r}: expected semantic version format '<major>.<minor>.<patch>'."
        )
    return cleaned


def validate_iso_timestamp(value: Any, field_name: str) -> str:
    """Validate an ISO-8601 timestamp string (e.g. '2026-12-28T14:00:00Z')."""
    if not isinstance(value, str) or not value.strip():
        raise DraftStorageError(f"Invalid {field_name}: expected a non-empty ISO-8601 timestamp string.")
    raw = value.strip()
    normalized = raw[:-1] + "+00:00" if raw.endswith(("Z", "z")) else raw
    try:
        parsed = datetime.fromisoformat(normalized)
    except ValueError as exc:
        raise DraftStorageError(f"Invalid {field_name} {value!r}: must be a valid ISO-8601 timestamp.") from exc
    if parsed.tzinfo is None:
        raise DraftStorageError(f"Invalid {field_name} {value!r}: timestamp must include timezone offset or 'Z'.")
    return raw


def is_staging_name(name: str) -> bool:
    """Return True for hidden or temporary staging entries that must be invisible to discovery."""
    return name.startswith(".") or name.endswith(".tmp") or name.endswith(".staging")


def _paths_overlap(path_a: Path, path_b: Path) -> bool:
    """Return True if path_a and path_b are identical or one is an ancestor of the other."""
    res_a = path_a.resolve(strict=False)
    res_b = path_b.resolve(strict=False)
    try:
        res_a.relative_to(res_b)
        return True
    except ValueError:
        pass
    try:
        res_b.relative_to(res_a)
        return True
    except ValueError:
        return False


def assert_path_within_root(
    candidate: Path,
    root: Path,
    *,
    allow_equal: bool = False,
    reject_symlinks: bool = True,
    label: str = "path",
) -> Path:
    """Ensure `candidate` resolves strictly inside `root` without symlink escape.

    When `reject_symlinks` is True, every path component from `root` down to
    `candidate` is inspected via `lstat`/`is_symlink()` and any symbolic link
    is rejected immediately.
    """
    resolved_root = root.resolve(strict=False)

    # Reject symlinks along the relative subpath from root to candidate.
    if reject_symlinks:
        # Check whether candidate is lexically under root or resolved_root.
        raw_abs = candidate if candidate.is_absolute() else (resolved_root / candidate)
        # Walk parents down from root if possible; also check candidate itself.
        if os.path.lexists(raw_abs) and os.path.islink(raw_abs):
            raise PathEscapeError(f"Symlinks are not allowed for {label}: '{candidate.name}'.")
        try:
            rel = raw_abs.relative_to(root)
            probe = root
            for part in rel.parts:
                probe = probe / part
                if os.path.lexists(probe) and os.path.islink(probe):
                    raise PathEscapeError(f"Symlinks are not allowed for {label}: '{part}'.")
        except ValueError:
            try:
                rel = raw_abs.relative_to(resolved_root)
                probe = resolved_root
                for part in rel.parts:
                    probe = probe / part
                    if os.path.lexists(probe) and os.path.islink(probe):
                        raise PathEscapeError(f"Symlinks are not allowed for {label}: '{part}'.")
            except ValueError:
                pass

    resolved_candidate = candidate.resolve(strict=False)
    try:
        rel_resolved = resolved_candidate.relative_to(resolved_root)
    except ValueError as exc:
        raise PathEscapeError(
            f"Resolved {label} '{candidate.name}' escapes permitted directory boundary."
        ) from exc

    if not allow_equal and not rel_resolved.parts:
        raise PathEscapeError(f"Resolved {label} must refer to a child inside the permitted directory.")

    return resolved_candidate


class DraftStorage:
    """Manages safe directory initialization, discovery, and confinement for user drafts."""

    def __init__(
        self,
        data_dir: Union[str, Path],
        *,
        packaged_models_dir: Optional[Union[str, Path]] = None,
    ) -> None:
        self._data_dir = Path(data_dir).expanduser().resolve(strict=False)
        self._models_root = self._data_dir / "models"
        self._drafts_dir = self._models_root / "drafts"
        self._packaged_models_dir: Optional[Path] = (
            Path(packaged_models_dir).expanduser().resolve(strict=False)
            if packaged_models_dir is not None
            else None
        )

        if self._packaged_models_dir is not None and _paths_overlap(
            self._drafts_dir, self._packaged_models_dir
        ):
            raise DraftStorageError(
                "Draft storage directory must not overlap with the packaged models directory."
            )

    @property
    def data_dir(self) -> Path:
        return self._data_dir

    @property
    def models_root(self) -> Path:
        return self._models_root

    @property
    def drafts_dir(self) -> Path:
        return self._drafts_dir

    @property
    def packaged_models_dir(self) -> Optional[Path]:
        return self._packaged_models_dir

    def _assert_drafts_root_safe(self) -> None:
        """Ensure neither `models` nor `models/drafts` is a symlink escaping `data_dir`."""
        for ancestor, lbl in ((self._models_root, "models directory"), (self._drafts_dir, "drafts directory")):
            if os.path.lexists(ancestor) and os.path.islink(ancestor):
                raise PathEscapeError(f"Symlink detected at user-data {lbl}; refusing access.")
        assert_path_within_root(
            self._drafts_dir,
            self._data_dir,
            allow_equal=False,
            reject_symlinks=True,
            label="drafts directory",
        )
        if self._packaged_models_dir is not None and _paths_overlap(
            self._drafts_dir, self._packaged_models_dir
        ):
            raise DraftStorageError("Draft storage path overlaps packaged models directory.")

    def ensure_initialized(self) -> Path:
        """Create `<data_dir>/models/drafts/` safely if it does not exist."""
        self._assert_drafts_root_safe()
        try:
            self._drafts_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise DraftStorageError(
                f"Unable to initialize draft storage directory '{self._drafts_dir}': {exc}"
            ) from exc
        self._assert_drafts_root_safe()
        return self._drafts_dir

    def resolve_draft_dir(self, draft_id: str) -> Path:
        """Validate `draft_id` and return its confined directory path inside `drafts_dir`."""
        clean_id = validate_safe_identifier(draft_id, "draft_id")
        self._assert_drafts_root_safe()
        candidate = self._drafts_dir / clean_id
        resolved = assert_path_within_root(
            candidate,
            self._drafts_dir,
            allow_equal=False,
            reject_symlinks=True,
            label=f"draft '{clean_id}'",
        )
        if self._packaged_models_dir is not None and _paths_overlap(
            resolved, self._packaged_models_dir
        ):
            raise PathEscapeError(f"Draft '{clean_id}' cannot target packaged models directory.")
        return resolved

    def resolve_draft_file(self, draft_id: str, relative_path: Union[str, Path]) -> Path:
        """Resolve a relative file path safely inside a specific draft directory."""
        draft_dir = self.resolve_draft_dir(draft_id)
        rel = Path(relative_path)
        if rel.is_absolute():
            raise PathEscapeError(f"Absolute path is not allowed inside draft '{draft_id}'.")
        candidate = draft_dir / rel
        return assert_path_within_root(
            candidate,
            draft_dir,
            allow_equal=False,
            reject_symlinks=True,
            label=f"draft file '{relative_path}'",
        )

    def write_text_atomic(self, target_path: Path, content: str) -> Path:
        """Atomically write UTF-8 text strictly inside `drafts_dir` using temp file + replace."""
        self.ensure_initialized()
        resolved = assert_path_within_root(
            target_path,
            self._drafts_dir,
            allow_equal=False,
            reject_symlinks=True,
            label=f"draft file '{target_path.name}'",
        )
        if self._packaged_models_dir is not None and _paths_overlap(
            resolved, self._packaged_models_dir
        ):
            raise PathEscapeError("Refusing to write inside packaged models directory.")

        parent = resolved.parent
        assert_path_within_root(
            parent,
            self._drafts_dir,
            allow_equal=True,
            reject_symlinks=True,
            label="draft parent directory",
        )
        try:
            parent.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise DraftStorageError(f"Unable to create directory for '{resolved.name}': {exc}") from exc

        tmp_name = f".{resolved.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp"
        tmp_path = parent / tmp_name
        try:
            with tmp_path.open("w", encoding="utf-8") as handle:
                handle.write(content)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_path, resolved)
        except OSError as exc:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass
            raise DraftStorageError(f"Unable to write '{resolved.name}' atomically: {exc}") from exc
        return resolved

    def write_json_atomic(self, target_path: Path, payload: Dict[str, Any]) -> Path:
        """Atomically serialize a JSON mapping strictly inside `drafts_dir`."""
        return self.write_text_atomic(target_path, json.dumps(payload, indent=2, sort_keys=True) + "\n")

    def stage_draft_directory(
        self,
        draft_id: str,
        populate: Callable[[Path], None],
    ) -> Path:
        """Stage a new draft directory out of sight and commit atomically into `drafts/<draft_id>`.

        During execution of `populate(stage_dir)`, the hidden staging directory
        is ignored by discovery. If any exception occurs, the staging directory
        is removed cleanly so partial drafts never become visible.
        """
        final_dir = self.resolve_draft_dir(draft_id)
        self.ensure_initialized()
        if final_dir.exists():
            raise DraftStorageError(f"Draft '{draft_id}' already exists.")

        stage_dir = self._drafts_dir / f".staging-{draft_id}-{uuid.uuid4().hex}.tmp"
        try:
            stage_dir.mkdir(parents=False, exist_ok=False)
            populate(stage_dir)
            # Verify staged tree contains no symlinks escaping drafts_dir
            for item in stage_dir.rglob("*"):
                assert_path_within_root(
                    item,
                    stage_dir,
                    allow_equal=False,
                    reject_symlinks=True,
                    label=f"staged entry '{item.name}'",
                )
            if final_dir.exists():
                raise DraftStorageError(f"Draft '{draft_id}' already exists.")
            os.replace(stage_dir, final_dir)
            return final_dir
        except Exception:
            shutil.rmtree(stage_dir, ignore_errors=True)
            raise

    def list_draft_entries(self) -> Tuple[List[Tuple[str, Path]], List[Dict[str, str]]]:
        """Safely discover candidate draft directories without crashing on invalid entries.

        Returns ``(entries, errors)`` where:
        - ``entries`` is a sorted list of ``(draft_id, draft_dir)`` pairs that
          passed path-confinement, symlink, identifier, readability, and
          ``manifest.yaml`` presence checks.
        - ``errors`` is a list of structured catalog error dicts for unreadable,
          symlinked, unsafe, or incomplete draft directories.
        """
        entries: List[Tuple[str, Path]] = []
        errors: List[Dict[str, str]] = []

        try:
            self._assert_drafts_root_safe()
        except DraftStorageError as exc:
            errors.append(
                {
                    "modelId": "drafts",
                    "code": "storage_error",
                    "error": str(exc),
                    "origin": ORIGIN_USER_DEFINED,
                }
            )
            return entries, errors

        if not os.path.lexists(self._drafts_dir):
            return entries, errors

        if not self._drafts_dir.is_dir():
            errors.append(
                {
                    "modelId": "drafts",
                    "code": "storage_error",
                    "error": "Draft storage path exists but is not a directory.",
                    "origin": ORIGIN_USER_DEFINED,
                }
            )
            return entries, errors

        try:
            children = sorted(self._drafts_dir.iterdir(), key=lambda p: p.name)
        except OSError as exc:
            errors.append(
                {
                    "modelId": "drafts",
                    "code": "storage_error",
                    "error": f"Unable to read draft storage directory: {exc}",
                    "origin": ORIGIN_USER_DEFINED,
                }
            )
            return entries, errors

        for child in children:
            name = child.name
            if is_staging_name(name):
                continue

            if child.is_symlink():
                errors.append(
                    {
                        "modelId": name,
                        "code": "invalid_model",
                        "error": f"Refusing to load draft '{name}': symbolic links are not allowed in draft storage.",
                        "origin": ORIGIN_USER_DEFINED,
                    }
                )
                continue

            try:
                is_dir = child.is_dir()
            except OSError as exc:
                errors.append(
                    {
                        "modelId": name,
                        "code": "invalid_model",
                        "error": f"Unable to inspect draft entry '{name}': {exc}",
                        "origin": ORIGIN_USER_DEFINED,
                    }
                )
                continue

            if not is_dir:
                continue

            try:
                clean_id = validate_safe_identifier(name, "draft_id")
                resolved = assert_path_within_root(
                    child,
                    self._drafts_dir,
                    allow_equal=False,
                    reject_symlinks=True,
                    label=f"draft '{name}'",
                )
            except DraftStorageError as exc:
                errors.append(
                    {
                        "modelId": name,
                        "code": "invalid_model",
                        "error": str(exc),
                        "origin": ORIGIN_USER_DEFINED,
                    }
                )
                continue

            # Probe directory readability and manifest.yaml presence safely
            try:
                list(resolved.iterdir())
                manifest_path = resolved / "manifest.yaml"
                if os.path.lexists(manifest_path) and os.path.islink(manifest_path):
                    errors.append(
                        {
                            "modelId": clean_id,
                            "code": "invalid_model",
                            "error": f"Draft '{clean_id}' manifest.yaml cannot be a symbolic link.",
                            "origin": ORIGIN_USER_DEFINED,
                        }
                    )
                    continue
                if not manifest_path.is_file():
                    errors.append(
                        {
                            "modelId": clean_id,
                            "code": "invalid_model",
                            "error": f"Incomplete draft '{clean_id}': missing manifest.yaml.",
                            "origin": ORIGIN_USER_DEFINED,
                        }
                    )
                    continue
            except OSError as exc:
                errors.append(
                    {
                        "modelId": clean_id,
                        "code": "invalid_model",
                        "error": f"Unable to read draft '{clean_id}': {exc}",
                        "origin": ORIGIN_USER_DEFINED,
                    }
                )
                continue

            entries.append((clean_id, resolved))

        return entries, errors
