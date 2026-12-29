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

import contextlib
import hashlib
import json
import os
import re
import shutil
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple, Union

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows fallback
    fcntl = None  # type: ignore[assignment]

try:
    import msvcrt
except ImportError:  # pragma: no cover - POSIX platforms
    msvcrt = None  # type: ignore[assignment]

from ..core.serialization.yaml_loader import YAMLLoadError, load_yaml_string
from ..schemas.model_schema import ORIGIN_USER_DEFINED

SAFE_IDENTIFIER_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
MODEL_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(?:-[a-zA-Z0-9._-]+)?(?:\+[a-zA-Z0-9._-]+)?$")
SAFE_PATH_SEGMENT_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")

CURRENT_POINTER_FILENAME = "CURRENT"
REVISIONS_DIRNAME = "revisions"

TOP_LEVEL_TRACKED_YAML: Tuple[str, ...] = (
    "manifest.yaml",
    "parameters.yaml",
    "anatomy.yaml",
    "profiles.yaml",
    "materials.yaml",
)
REQUIRED_MODEL_YAML: frozenset[str] = frozenset({"manifest.yaml", "parameters.yaml"})
OPTIONAL_TOP_LEVEL_YAML: Tuple[str, ...] = ("anatomy.yaml", "profiles.yaml", "materials.yaml")
MANIFEST_EXTRA_FILE_FIELDS: Tuple[str, ...] = (
    "files",
    "definitions",
    "includes",
    "data_files",
    "definition_files",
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


MAX_DRAFT_NAME_LENGTH = 80
MAX_DRAFT_DESCRIPTION_LENGTH = 500
MAX_DRAFT_TAGS = 12
MAX_TAG_LENGTH = 32
MAX_REVISION_TOKEN_LENGTH = 128
METADATA_TAG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$")
REVISION_TOKEN_RE = re.compile(r"^sha256:[0-9a-f]{64}$")


def compute_manifest_revision(raw_bytes: bytes) -> str:
    """Compute a deterministic optimistic-concurrency revision token from manifest bytes."""
    return f"sha256:{hashlib.sha256(raw_bytes).hexdigest()}"


def _is_ignored_filename(name: str) -> bool:
    """Return True for hidden, staging, temporary, backup, cache, or lock filenames."""
    return (
        name.startswith(".")
        or name.endswith(".tmp")
        or name.endswith(".staging")
        or name.endswith(".lock")
        or name.endswith("~")
        or name.endswith(".pyc")
        or name == "__pycache__"
    )


def validate_draft_relative_path(
    raw_path: Any,
    *,
    extra_allowed_paths: Optional[frozenset[str]] = None,
    allow_arbitrary_yaml_subdir: bool = False,
) -> str:
    """Validate and normalize a relative POSIX path for editable draft model-definition files.

    Enforces a strict allow-list of model-definition YAML files so transactions cannot
    write arbitrary files, traverse directories, touch lock/staging/snapshot metadata,
    or create hidden/non-YAML artifacts.
    """
    if not isinstance(raw_path, str):
        raise UnsafeIdentifierError("Model file path must be a non-empty string.")
    if raw_path != raw_path.strip() or not raw_path:
        raise UnsafeIdentifierError(f"Invalid model file path {raw_path!r}: must not be empty or padded.")
    if "\x00" in raw_path or "\\" in raw_path:
        raise PathEscapeError(f"Invalid model file path {raw_path!r}: backslashes and NUL bytes are forbidden.")
    for ch in raw_path:
        code = ord(ch)
        if code < 0x20 or code == 0x7F:
            raise UnsafeIdentifierError(f"Invalid model file path {raw_path!r}: control characters are forbidden.")
    if raw_path.startswith("/") or (len(raw_path) >= 2 and raw_path[1] == ":"):
        raise PathEscapeError(f"Absolute model file path {raw_path!r} is forbidden.")

    parts = raw_path.split("/")
    if not parts or len(parts) > 4:
        raise UnsafeIdentifierError(f"Invalid model file path {raw_path!r}: invalid directory depth.")

    for seg in parts:
        if not seg or seg in (".", ".."):
            raise PathEscapeError(f"Path traversal or empty segment in {raw_path!r} is forbidden.")
        if _is_ignored_filename(seg):
            raise UnsafeIdentifierError(
                f"Hidden, temporary, lock, or staging segment '{seg}' is not allowed in model files."
            )
        if not SAFE_PATH_SEGMENT_RE.match(seg):
            raise UnsafeIdentifierError(f"Unsafe path segment '{seg}' in model file path '{raw_path}'.")
        stem = seg.split(".", 1)[0].upper()
        if stem in _WINDOWS_RESERVED_NAMES:
            raise UnsafeIdentifierError(f"Reserved filesystem name '{seg}' is not allowed in '{raw_path}'.")

    normalized = "/".join(parts)
    if normalized == CURRENT_POINTER_FILENAME or parts[0] == REVISIONS_DIRNAME:
        raise PathEscapeError(f"Internal snapshot path '{normalized}' cannot be modified directly.")
    if not normalized.endswith(".yaml"):
        raise UnsafeIdentifierError(
            f"Unsupported model file '{normalized}': only '.yaml' model-definition files are allowed."
        )

    if len(parts) == 1:
        if normalized in TOP_LEVEL_TRACKED_YAML:
            return normalized
        if extra_allowed_paths and normalized in extra_allowed_paths:
            return normalized
        raise UnsafeIdentifierError(
            f"Top-level file '{normalized}' is not an allowed model-definition file."
        )

    if parts[0] == "components":
        return normalized
    if parts[0] == "presets" and len(parts) == 2:
        return normalized
    if extra_allowed_paths and normalized in extra_allowed_paths:
        return normalized
    if allow_arbitrary_yaml_subdir:
        return normalized

    raise UnsafeIdentifierError(
        f"Path '{normalized}' is outside the allowed model-definition file locations."
    )


def extract_manifest_declared_files(manifest: Dict[str, Any]) -> Tuple[str, ...]:
    """Extract normalized relative YAML paths declared by a parsed manifest mapping."""
    declared: List[str] = []
    seen: set[str] = set()

    def _add(entry: Any) -> None:
        if not isinstance(entry, str) or not entry.strip():
            return
        cleaned = validate_draft_relative_path(
            entry.strip(), allow_arbitrary_yaml_subdir=True
        )
        if cleaned not in seen:
            seen.add(cleaned)
            declared.append(cleaned)

    raw_components = manifest.get("components")
    if isinstance(raw_components, list):
        for item in raw_components:
            _add(item)

    for field_name in MANIFEST_EXTRA_FILE_FIELDS:
        raw_extra = manifest.get(field_name)
        if isinstance(raw_extra, str):
            _add(raw_extra)
        elif isinstance(raw_extra, list):
            for item in raw_extra:
                _add(item)
        elif isinstance(raw_extra, dict):
            for val in raw_extra.values():
                if isinstance(val, str):
                    _add(val)
                elif isinstance(val, list):
                    for item in val:
                        _add(item)

    return tuple(sorted(declared))


def collect_tracked_model_files(
    model_dir: Path,
    *,
    reject_symlinks: bool = True,
) -> Dict[str, bytes]:
    """Collect exact raw bytes of all tracked model-definition files in `model_dir`.

    Tracked files:
    - manifest.yaml (required)
    - parameters.yaml (if present)
    - anatomy.yaml, profiles.yaml, materials.yaml (if present)
    - Component YAML files & any additional definition YAML files declared by manifest.yaml
    - Built-in model preset YAML files under presets/*.yaml

    Excludes temporary, hidden, staging, lock, cache, snapshot metadata, and unrelated files.
    Rejects symlinks and path escapes when `reject_symlinks=True`.
    """
    if reject_symlinks and os.path.lexists(model_dir) and os.path.islink(model_dir):
        raise PathEscapeError(f"Symlinks are not allowed for model directory: '{model_dir.name}'.")
    resolved_dir = model_dir.resolve(strict=False)
    if not resolved_dir.is_dir():
        raise DraftStorageError(f"Model directory '{model_dir.name}' does not exist.")

    def _read_confined_bytes(rel_posix: str, *, required: bool = False) -> Optional[bytes]:
        candidate = resolved_dir / Path(rel_posix)
        if not os.path.lexists(candidate):
            if required:
                raise DraftStorageError(f"Required model file '{rel_posix}' is missing.")
            return None
        safe_path = assert_path_within_root(
            candidate,
            resolved_dir,
            allow_equal=False,
            reject_symlinks=reject_symlinks,
            label=f"model file '{rel_posix}'",
        )
        if not safe_path.is_file():
            if required:
                raise DraftStorageError(f"Required model file '{rel_posix}' is not a regular file.")
            return None
        try:
            return safe_path.read_bytes()
        except PermissionError:
            raise
        except OSError as exc:
            raise DraftStorageError(
                f"Unable to read model file '{rel_posix}': {exc.strerror or 'I/O error'}."
            ) from exc

    tracked: Dict[str, bytes] = {}

    manifest_bytes = _read_confined_bytes("manifest.yaml", required=True)
    assert manifest_bytes is not None
    tracked["manifest.yaml"] = manifest_bytes

    try:
        manifest_text = manifest_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise DraftStorageError("manifest.yaml must be valid UTF-8.") from exc

    try:
        raw_manifest = load_yaml_string(manifest_text, source="manifest.yaml")
    except YAMLLoadError as exc:
        raise DraftStorageError(f"Invalid manifest.yaml: {exc}") from exc
    if not isinstance(raw_manifest, dict):
        raise DraftStorageError("manifest.yaml must contain a YAML mapping.")

    # Standard top-level model-definition files
    for top_name in ("parameters.yaml", *OPTIONAL_TOP_LEVEL_YAML):
        raw_bytes = _read_confined_bytes(top_name, required=False)
        if raw_bytes is not None:
            tracked[top_name] = raw_bytes

    # Component YAML files and any other definition files declared by manifest.yaml
    for declared_rel in extract_manifest_declared_files(raw_manifest):
        if declared_rel in tracked:
            continue
        raw_bytes = _read_confined_bytes(declared_rel, required=False)
        if raw_bytes is not None:
            tracked[declared_rel] = raw_bytes

    # Built-in model preset YAML files under presets/*.yaml (excluding hidden/staging/tmp)
    presets_dir = resolved_dir / "presets"
    if os.path.lexists(presets_dir):
        resolved_presets = assert_path_within_root(
            presets_dir,
            resolved_dir,
            allow_equal=False,
            reject_symlinks=reject_symlinks,
            label="presets directory",
        )
        if resolved_presets.is_dir():
            try:
                preset_children = sorted(resolved_presets.iterdir(), key=lambda p: p.name)
            except PermissionError:
                raise
            except OSError as exc:
                raise DraftStorageError(
                    f"Unable to read presets directory: {exc.strerror or 'I/O error'}."
                ) from exc
            for pchild in preset_children:
                if _is_ignored_filename(pchild.name) or not pchild.name.endswith(".yaml"):
                    continue
                rel_preset = f"presets/{pchild.name}"
                if rel_preset in tracked:
                    continue
                raw_bytes = _read_confined_bytes(rel_preset, required=False)
                if raw_bytes is not None:
                    tracked[rel_preset] = raw_bytes

    return tracked


def compute_model_revision(
    model_dir: Path,
    *,
    reject_symlinks: bool = True,
) -> str:
    """Compute a deterministic SHA-256 revision token across all tracked model-definition files.

    Uses sorted normalized POSIX relative paths and length-prefixed raw file contents
    so content edits, additions, deletions, renames, manifest changes, and component
    changes always produce a distinct digest while temp/hidden/lock/cache files do not.
    """
    tracked = collect_tracked_model_files(model_dir, reject_symlinks=reject_symlinks)
    digest = hashlib.sha256()
    digest.update(b"anatomia-model-revision-v1\0")
    for rel_posix in sorted(tracked.keys()):
        raw = tracked[rel_posix]
        digest.update(b"F\0")
        digest.update(rel_posix.encode("utf-8"))
        digest.update(b"\0")
        digest.update(str(len(raw)).encode("ascii"))
        digest.update(b"\0")
        digest.update(raw)
        digest.update(b"\0")
    return f"sha256:{digest.hexdigest()}"


def validate_revision_token(value: Any, field_name: str = "expectedRevision") -> str:
    """Validate a caller-supplied optimistic-concurrency revision token."""
    if not isinstance(value, str):
        raise DraftStorageError(
            f"Missing or invalid '{field_name}' token. Reload the draft before saving."
        )
    cleaned = value.strip()
    if not cleaned or len(cleaned) > MAX_REVISION_TOKEN_LENGTH:
        raise DraftStorageError(
            f"Missing or invalid '{field_name}' token. Reload the draft before saving."
        )
    if not REVISION_TOKEN_RE.match(cleaned):
        raise DraftStorageError(
            f"Invalid '{field_name}' token format. Reload the draft before saving."
        )
    return cleaned


def validate_metadata_name(raw_name: Any) -> str:
    """Validate and normalize a model/draft display name."""
    if not isinstance(raw_name, str):
        raise DraftStorageError("Display name is required and must be a string.")
    cleaned = raw_name.strip()
    if not cleaned:
        raise DraftStorageError("Display name cannot be empty.")
    if len(cleaned) > MAX_DRAFT_NAME_LENGTH:
        raise DraftStorageError(
            f"Display name must be at most {MAX_DRAFT_NAME_LENGTH} characters."
        )
    for ch in cleaned:
        code = ord(ch)
        if code < 0x20 or code == 0x7F:
            raise DraftStorageError(
                "Display name cannot contain control characters or line breaks."
            )
    return cleaned


def validate_metadata_description(raw_description: Any) -> str:
    """Validate and normalize an optional model/draft description."""
    if not isinstance(raw_description, str):
        raise DraftStorageError("Description must be a string.")
    normalized = raw_description.replace("\r\n", "\n").replace("\r", "\n").strip()
    if len(normalized) > MAX_DRAFT_DESCRIPTION_LENGTH:
        raise DraftStorageError(
            f"Description must be at most {MAX_DRAFT_DESCRIPTION_LENGTH} characters."
        )
    for ch in normalized:
        code = ord(ch)
        if (code < 0x20 and ch != "\n") or code == 0x7F:
            raise DraftStorageError(
                "Description cannot contain unsupported control characters."
            )
    return normalized


def validate_metadata_tags(raw_tags: Any) -> Tuple[str, ...]:
    """Validate optional model/draft tags for type, length, characters, count, and uniqueness."""
    if not isinstance(raw_tags, (list, tuple)):
        raise DraftStorageError("Tags must be a list of strings.")
    if len(raw_tags) > MAX_DRAFT_TAGS:
        raise DraftStorageError(f"At most {MAX_DRAFT_TAGS} tags are allowed.")

    seen_lower: set[str] = set()
    cleaned_tags: List[str] = []
    for item in raw_tags:
        if not isinstance(item, str):
            raise DraftStorageError("Each tag must be a string.")
        cleaned = item.strip()
        if not cleaned:
            raise DraftStorageError("Tags cannot be empty.")
        if len(cleaned) > MAX_TAG_LENGTH:
            raise DraftStorageError(
                f"Tag '{cleaned[:20]}...' must be at most {MAX_TAG_LENGTH} characters."
            )
        for ch in cleaned:
            code = ord(ch)
            if code < 0x20 or code == 0x7F:
                raise DraftStorageError("Tags cannot contain control characters or line breaks.")
        if not METADATA_TAG_RE.match(cleaned):
            raise DraftStorageError(
                f"Tag '{cleaned}' contains unsupported characters. Use letters, numbers, spaces, '.', '_', or '-' starting with a letter or number."
            )
        lowered = cleaned.lower()
        if lowered in seen_lower:
            raise DraftStorageError(f"Duplicate tag '{cleaned}' is not allowed.")
        seen_lower.add(lowered)
        cleaned_tags.append(cleaned)

    return tuple(cleaned_tags)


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

    def read_current_snapshot_id(self, draft_root: Path) -> Optional[str]:
        """Return active snapshot ID from `<draft_root>/CURRENT`, or None for legacy flat drafts."""
        pointer_path = draft_root / CURRENT_POINTER_FILENAME
        if not os.path.lexists(pointer_path):
            return None
        safe_pointer = assert_path_within_root(
            pointer_path,
            draft_root,
            allow_equal=False,
            reject_symlinks=True,
            label="draft CURRENT pointer",
        )
        if not safe_pointer.is_file():
            raise DraftStorageError("Draft CURRENT pointer must be a regular file.")
        try:
            raw_text = safe_pointer.read_text(encoding="utf-8").strip()
        except PermissionError:
            raise
        except (OSError, UnicodeDecodeError) as exc:
            raise DraftStorageError("Unable to read draft CURRENT pointer.") from exc
        if not raw_text:
            raise DraftStorageError("Draft CURRENT pointer is empty.")
        if raw_text.startswith("{"):
            try:
                parsed = json.loads(raw_text)
            except json.JSONDecodeError as exc:
                raise DraftStorageError("Draft CURRENT pointer contains invalid JSON.") from exc
            if not isinstance(parsed, dict) or not isinstance(parsed.get("snapshotId"), str):
                raise DraftStorageError("Draft CURRENT pointer is missing a valid snapshotId.")
            snap_id = parsed["snapshotId"].strip()
        else:
            snap_id = raw_text
        return validate_safe_identifier(snap_id, "snapshot_id")

    def resolve_draft_content_dir(self, draft_root: Path) -> Path:
        """Resolve the active immutable snapshot directory if versioned, else `draft_root`."""
        resolved_root = assert_path_within_root(
            draft_root,
            self._drafts_dir,
            allow_equal=False,
            reject_symlinks=True,
            label=f"draft '{draft_root.name}'",
        )
        snap_id = self.read_current_snapshot_id(resolved_root)
        if snap_id is None:
            return resolved_root
        revisions_dir = assert_path_within_root(
            resolved_root / REVISIONS_DIRNAME,
            resolved_root,
            allow_equal=False,
            reject_symlinks=True,
            label="draft revisions directory",
        )
        snap_dir = assert_path_within_root(
            revisions_dir / snap_id,
            revisions_dir,
            allow_equal=False,
            reject_symlinks=True,
            label=f"draft snapshot '{snap_id}'",
        )
        if not snap_dir.is_dir():
            raise DraftStorageError(f"Active draft snapshot '{snap_id}' is missing.")
        return snap_dir

    def is_versioned_draft(self, draft_id: str) -> bool:
        """Return True if the draft uses versioned immutable snapshots with a CURRENT pointer."""
        draft_root = self.resolve_draft_dir(draft_id)
        return os.path.lexists(draft_root / CURRENT_POINTER_FILENAME)

    def _fsync_directory_best_effort(self, directory: Path) -> None:
        """Best-effort directory fsync on POSIX to improve crash durability after renames."""
        if not hasattr(os, "O_DIRECTORY"):
            return
        fd: Optional[int] = None
        try:
            fd = os.open(str(directory), os.O_RDONLY)
            os.fsync(fd)
        except OSError:
            pass
        finally:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass

    @contextlib.contextmanager
    def draft_lock(self, draft_id: str) -> Iterator[None]:
        """Acquire an exclusive per-draft advisory lock outside `drafts_dir` for atomic check-and-write."""
        clean_id = validate_safe_identifier(draft_id, "draft_id")
        self.ensure_initialized()
        locks_dir = self._models_root / ".locks"
        if os.path.lexists(locks_dir) and os.path.islink(locks_dir):
            raise PathEscapeError("Symlink detected at draft lock directory; refusing access.")
        assert_path_within_root(
            locks_dir,
            self._models_root,
            allow_equal=False,
            reject_symlinks=True,
            label="draft locks directory",
        )
        locks_dir.mkdir(parents=True, exist_ok=True)
        lock_path = assert_path_within_root(
            locks_dir / f"{clean_id}.lock",
            locks_dir,
            allow_equal=False,
            reject_symlinks=True,
            label=f"draft lock '{clean_id}'",
        )
        fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
        locked_win = False
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_EX)
            elif msvcrt is not None:  # pragma: no cover - Windows locking fallback
                os.lseek(fd, 0, os.SEEK_SET)
                if os.fstat(fd).st_size == 0:
                    os.write(fd, b"0")
                    os.lseek(fd, 0, os.SEEK_SET)
                msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
                locked_win = True
            yield
        finally:
            try:
                if fcntl is not None:
                    fcntl.flock(fd, fcntl.LOCK_UN)
                elif locked_win and msvcrt is not None:  # pragma: no cover - Windows locking fallback
                    os.lseek(fd, 0, os.SEEK_SET)
                    msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
            finally:
                os.close(fd)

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
        except PermissionError:
            raise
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
        except PermissionError:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except OSError:
                pass
            raise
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
            self._fsync_directory_best_effort(self._drafts_dir)
            return final_dir
        except Exception:
            shutil.rmtree(stage_dir, ignore_errors=True)
            raise

    def commit_draft_snapshot(
        self,
        draft_id: str,
        populate: Callable[[Path], None],
    ) -> Tuple[Path, str]:
        """Atomically commit a complete updated draft as a new immutable versioned snapshot.

        Cross-platform commit protocol (safe on both Linux and Windows):
        1. Stage all files into `<draft_root>/revisions/.staging-<snap_id>.tmp`.
        2. Run `populate(stage_dir)` (which populates and fully validates the staged model).
        3. Verify zero symlinks or boundary escapes in the staged tree.
        4. Promote `.staging-<snap_id>.tmp` -> `<draft_root>/revisions/<snap_id>`.
        5. Atomically update `<draft_root>/CURRENT` via temp+fsync+`os.replace()`.
        6. Best-effort cleanup of superseded snapshots and legacy flat files ONLY AFTER
           `CURRENT` points durably to `<snap_id>`.

        If any failure occurs before step 5 completes, the staging and unreferenced
        snapshot directories are removed and the previous active draft stays untouched.
        """
        draft_root = self.resolve_draft_dir(draft_id)
        if not draft_root.is_dir():
            raise DraftStorageError(f"Draft '{draft_id}' does not exist.")

        revisions_dir = assert_path_within_root(
            draft_root / REVISIONS_DIRNAME,
            draft_root,
            allow_equal=False,
            reject_symlinks=True,
            label="draft revisions directory",
        )
        try:
            revisions_dir.mkdir(parents=False, exist_ok=True)
        except PermissionError:
            raise
        except OSError as exc:
            raise DraftStorageError(
                f"Unable to initialize revisions directory for draft '{draft_id}': {exc.strerror or 'I/O error'}."
            ) from exc

        snap_id = f"rev_{uuid.uuid4().hex[:16]}"
        stage_dir = revisions_dir / f".staging-{snap_id}.tmp"
        snap_dir = revisions_dir / snap_id
        pointer_path = draft_root / CURRENT_POINTER_FILENAME
        committed = False

        try:
            stage_dir.mkdir(parents=False, exist_ok=False)
            populate(stage_dir)

            # Verify staged tree contains zero symlinks or escaping paths
            for item in stage_dir.rglob("*"):
                assert_path_within_root(
                    item,
                    stage_dir,
                    allow_equal=False,
                    reject_symlinks=True,
                    label=f"staged entry '{item.name}'",
                )

            # Promote hidden staging dir to immutable snapshot dir (still invisible until CURRENT flips)
            os.replace(stage_dir, snap_dir)
            self._fsync_directory_best_effort(revisions_dir)

            # Atomically flip CURRENT pointer (atomic on both POSIX and Windows)
            pointer_payload = json.dumps({"snapshotId": snap_id}, sort_keys=True) + "\n"
            self.write_text_atomic(pointer_path, pointer_payload)
            self._fsync_directory_best_effort(draft_root)
            committed = True
        except Exception:
            if not committed:
                shutil.rmtree(stage_dir, ignore_errors=True)
                shutil.rmtree(snap_dir, ignore_errors=True)
            raise

        # Post-commit best-effort cleanup of superseded snapshots and legacy flat files
        self._cleanup_superseded_artifacts(draft_root, revisions_dir, active_snap_id=snap_id)
        return snap_dir, snap_id

    def _cleanup_superseded_artifacts(
        self,
        draft_root: Path,
        revisions_dir: Path,
        *,
        active_snap_id: str,
    ) -> Dict[str, List[str]]:
        """Best-effort cleanup of unreferenced snapshots, staging dirs, and legacy flat files."""
        removed_revisions: List[str] = []
        removed_staging: List[str] = []
        removed_legacy: List[str] = []

        try:
            for child in list(revisions_dir.iterdir()):
                if child.name == active_snap_id:
                    continue
                if child.is_symlink():
                    continue
                try:
                    if child.is_dir():
                        shutil.rmtree(child, ignore_errors=False)
                    else:
                        child.unlink()
                    if is_staging_name(child.name):
                        removed_staging.append(child.name)
                    else:
                        removed_revisions.append(child.name)
                except OSError:
                    # Safe to defer on Windows if another reader still holds an open handle
                    continue
        except OSError:
            pass

        # Clean up legacy flat model files after a draft has migrated to CURRENT + revisions/
        try:
            for child in list(draft_root.iterdir()):
                if child.name in (CURRENT_POINTER_FILENAME, REVISIONS_DIRNAME):
                    continue
                if child.is_symlink():
                    continue
                if child.name.startswith(".") and child.name.endswith(".tmp"):
                    continue
                try:
                    if child.is_dir():
                        shutil.rmtree(child, ignore_errors=False)
                    else:
                        child.unlink()
                    removed_legacy.append(child.name)
                except OSError:
                    continue
        except OSError:
            pass

        return {
            "removedRevisions": sorted(removed_revisions),
            "removedStaging": sorted(removed_staging),
            "removedLegacyFiles": sorted(removed_legacy),
        }

    def recover_draft(self, draft_id: str) -> Dict[str, List[str]]:
        """Recover from an interrupted transaction by cleaning orphaned staging and unreferenced snapshots.

        Acquires the per-draft exclusive lock so recovery never races with an active commit.
        """
        clean_id = validate_safe_identifier(draft_id, "draft_id")
        with self.draft_lock(clean_id):
            removed_root_staging: List[str] = []
            # Clean orphaned top-level staging directories for this draft
            if self._drafts_dir.is_dir():
                prefix = f".staging-{clean_id}-"
                try:
                    for child in list(self._drafts_dir.iterdir()):
                        if child.name.startswith(prefix) and is_staging_name(child.name) and not child.is_symlink():
                            try:
                                if child.is_dir():
                                    shutil.rmtree(child, ignore_errors=False)
                                else:
                                    child.unlink()
                                removed_root_staging.append(child.name)
                            except OSError:
                                continue
                except OSError:
                    pass

            draft_root = self.resolve_draft_dir(clean_id)
            if not draft_root.is_dir():
                return {
                    "removedRevisions": [],
                    "removedStaging": sorted(removed_root_staging),
                    "removedLegacyFiles": [],
                }

            revisions_dir = draft_root / REVISIONS_DIRNAME
            active_snap_id = self.read_current_snapshot_id(draft_root)
            if active_snap_id is not None and revisions_dir.is_dir() and not revisions_dir.is_symlink():
                summary = self._cleanup_superseded_artifacts(
                    draft_root, revisions_dir, active_snap_id=active_snap_id
                )
                summary["removedStaging"] = sorted(
                    set(summary["removedStaging"]) | set(removed_root_staging)
                )
                return summary

            # Flat draft with interrupted first-time versioning attempt: clean unreferenced revisions/
            removed_revisions: List[str] = []
            removed_staging = list(removed_root_staging)
            if os.path.lexists(revisions_dir) and not revisions_dir.is_symlink() and revisions_dir.is_dir():
                try:
                    for child in list(revisions_dir.iterdir()):
                        if child.is_symlink():
                            continue
                        try:
                            if child.is_dir():
                                shutil.rmtree(child, ignore_errors=False)
                            else:
                                child.unlink()
                            if is_staging_name(child.name):
                                removed_staging.append(child.name)
                            else:
                                removed_revisions.append(child.name)
                        except OSError:
                            continue
                except OSError:
                    pass

            return {
                "removedRevisions": sorted(removed_revisions),
                "removedStaging": sorted(removed_staging),
                "removedLegacyFiles": [],
            }

    def list_draft_entries(self) -> Tuple[List[Tuple[str, Path]], List[Dict[str, str]]]:
        """Safely discover candidate draft directories without crashing on invalid entries.

        Supports both legacy flat drafts (`<draft_id>/manifest.yaml`) and versioned
        snapshot drafts (`<draft_id>/CURRENT` -> `<draft_id>/revisions/<snap_id>/manifest.yaml`).

        Returns ``(entries, errors)`` where:
        - ``entries`` is a sorted list of ``(draft_id, active_content_dir)`` pairs that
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

            # Probe directory readability, resolve active snapshot if versioned, and check manifest.yaml
            try:
                list(resolved.iterdir())
                content_dir = self.resolve_draft_content_dir(resolved)
                manifest_path = content_dir / "manifest.yaml"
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
            except DraftStorageError as exc:
                errors.append(
                    {
                        "modelId": clean_id,
                        "code": "invalid_model",
                        "error": str(exc),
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

            entries.append((clean_id, content_dir))

        return entries, errors
