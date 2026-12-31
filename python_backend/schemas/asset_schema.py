"""Content-addressed mesh asset manifest schema and strict validation (ANAT-301A).

Defines the immutable metadata contract stored per snapshot in `assets.yaml`
referencing write-once binary blobs in `<draft_root>/assets/blobs/sha256/<aa>/<sha256>.blob`.

Asset manifests are kept strictly separate from procedural configuration
(`anatomy.yaml`, `profiles.yaml`) and future semantic bindings.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Dict, Mapping, Optional, Tuple

from .parameter_schema import SchemaValidationError

ASSET_MANIFEST_SCHEMA_VERSION = "1.0"
ASSET_METADATA_SCHEMA_VERSION = "1.0"
SUPPORTED_ASSET_FORMATS: Tuple[str, ...] = ("obj",)
VALID_ASSET_VALIDATION_STATUSES: Tuple[str, ...] = ("valid",)
VALID_ASSET_BINDING_STATUSES: Tuple[str, ...] = ("unbound",)

SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
ASSET_ID_RE = re.compile(r"^asset_sha256_[0-9a-f]{24}$")
CANONICAL_BLOB_PATH_RE = re.compile(r"^assets/blobs/sha256/[0-9a-f]{2}/[0-9a-f]{64}\.blob$")
MAX_DISPLAY_FILENAME_LENGTH = 128


def derive_asset_id(content_sha256: str) -> str:
    """Derive deterministic immutable asset identifier from full 64-hex SHA-256."""
    if not isinstance(content_sha256, str) or not SHA256_HEX_RE.match(content_sha256):
        raise ValueError("content_sha256 must be a 64-character lowercase hex digest.")
    return f"asset_sha256_{content_sha256[:24]}"


def canonical_blob_relative_path(content_sha256: str) -> str:
    """Return canonical draft-relative storage path for an immutable content-addressed blob."""
    if not isinstance(content_sha256, str) or not SHA256_HEX_RE.match(content_sha256):
        raise ValueError("content_sha256 must be a 64-character lowercase hex digest.")
    return f"assets/blobs/sha256/{content_sha256[:2]}/{content_sha256}.blob"


def validate_asset_id(raw_id: Any) -> str:
    """Validate strict content-derived asset identifier format."""
    if not isinstance(raw_id, str) or not ASSET_ID_RE.match(raw_id):
        raise SchemaValidationError(
            "Invalid assetId: expected canonical format 'asset_sha256_<24-lowercase-hex>'."
        )
    return raw_id


def sanitize_display_filename(raw_name: Any, *, default_format: str = "obj") -> str:
    """Sanitize untrusted original filename strictly for display metadata.

    Never used for filesystem paths or storage routing. Strips all POSIX/Windows
    directory prefixes, rejects NUL/control characters, strips BiDi override
    characters, and bounds length to 128 characters.
    """
    fallback = f"unnamed.{default_format}"
    if raw_name is None:
        return fallback
    if not isinstance(raw_name, str):
        raise SchemaValidationError("Original filename must be a string when provided.")
    if "\x00" in raw_name:
        raise SchemaValidationError("Original filename cannot contain NUL bytes.")

    # Split on both POSIX and Windows separators and take only the final segment
    normalized = raw_name.replace("\\", "/").strip()
    leaf = normalized.split("/")[-1].strip() if normalized else ""

    # Strip ASCII control characters and Unicode BiDi override/embedding characters
    cleaned_chars = []
    for ch in leaf:
        code = ord(ch)
        if code < 0x20 or code == 0x7F:
            continue
        if 0x202A <= code <= 0x202E or 0x2066 <= code <= 0x2069:
            continue
        cleaned_chars.append(ch)
    cleaned = "".join(cleaned_chars).strip().strip(".")

    if not cleaned or cleaned in (".", ".."):
        return fallback
    if len(cleaned) > MAX_DISPLAY_FILENAME_LENGTH:
        cleaned = cleaned[:MAX_DISPLAY_FILENAME_LENGTH].rstrip()
    return cleaned or fallback


@dataclass(frozen=True)
class MeshAssetRecord:
    """Immutable metadata record for a committed binary mesh asset."""

    asset_id: str
    content_sha256: str
    storage_path: str
    original_filename: str
    format: str
    byte_length: int
    imported_at: str
    validation_status: str = "valid"
    metadata_schema_version: str = ASSET_METADATA_SCHEMA_VERSION
    binding_status: str = "unbound"
    metadata: Dict[str, Any] = field(default_factory=dict)

    def to_json(self) -> Dict[str, Any]:
        return {
            "assetId": self.asset_id,
            "contentSha256": self.content_sha256,
            "storagePath": self.storage_path,
            "originalFilename": self.original_filename,
            "format": self.format,
            "byteLength": self.byte_length,
            "importedAt": self.imported_at,
            "validationStatus": self.validation_status,
            "metadataSchemaVersion": self.metadata_schema_version,
            "bindingStatus": self.binding_status,
            "metadata": dict(self.metadata),
        }

    def to_yaml_dict(self) -> Dict[str, Any]:
        return self.to_json()


def parse_asset_manifest(
    raw: Any,
    source: str = "assets.yaml",
) -> Dict[str, MeshAssetRecord]:
    """Strictly parse and validate an `assets.yaml` mapping into immutable MeshAssetRecords."""
    if not isinstance(raw, dict):
        raise SchemaValidationError(f"{source}: asset manifest must be a YAML mapping.")

    schema_version = raw.get("schema_version")
    if schema_version != ASSET_MANIFEST_SCHEMA_VERSION:
        raise SchemaValidationError(
            f"{source}: unsupported asset manifest schema_version {schema_version!r} "
            f"(expected '{ASSET_MANIFEST_SCHEMA_VERSION}')."
        )

    allowed_top = frozenset({"schema_version", "assets"})
    unknown_top = sorted(k for k in raw.keys() if k not in allowed_top)
    if unknown_top:
        raise SchemaValidationError(
            f"{source}: unsupported top-level asset manifest field(s): {', '.join(unknown_top)}."
        )

    raw_assets = raw.get("assets", {})
    if not isinstance(raw_assets, dict):
        raise SchemaValidationError(f"{source}: 'assets' must be a mapping keyed by assetId.")

    from ..models.draft_storage import DraftStorageError, validate_iso_timestamp

    records: Dict[str, MeshAssetRecord] = {}
    seen_hashes: set[str] = set()

    for key, entry in raw_assets.items():
        if not isinstance(key, str) or not ASSET_ID_RE.match(key):
            raise SchemaValidationError(f"{source}: invalid asset key {key!r}.")
        if not isinstance(entry, dict):
            raise SchemaValidationError(f"{source}: asset entry '{key}' must be a mapping.")

        asset_id = entry.get("assetId")
        if asset_id != key:
            raise SchemaValidationError(
                f"{source}: asset entry key '{key}' does not match assetId {asset_id!r}."
            )

        sha_val = entry.get("contentSha256")
        if not isinstance(sha_val, str) or not SHA256_HEX_RE.match(sha_val):
            raise SchemaValidationError(
                f"{source}: asset '{key}' has invalid contentSha256."
            )
        expected_id = derive_asset_id(sha_val)
        if asset_id != expected_id:
            raise SchemaValidationError(
                f"{source}: asset '{key}' does not match derived content identity '{expected_id}'."
            )
        if sha_val in seen_hashes:
            raise SchemaValidationError(
                f"{source}: duplicate contentSha256 '{sha_val}' in asset manifest."
            )
        seen_hashes.add(sha_val)

        storage_path = entry.get("storagePath")
        expected_path = canonical_blob_relative_path(sha_val)
        if (
            not isinstance(storage_path, str)
            or not CANONICAL_BLOB_PATH_RE.match(storage_path)
            or storage_path != expected_path
        ):
            raise SchemaValidationError(
                f"{source}: asset '{key}' has invalid or non-canonical storagePath {storage_path!r}."
            )

        fmt = entry.get("format")
        if not isinstance(fmt, str) or fmt not in SUPPORTED_ASSET_FORMATS:
            raise SchemaValidationError(
                f"{source}: asset '{key}' declares unsupported format {fmt!r}."
            )

        orig_name = entry.get("originalFilename")
        if not isinstance(orig_name, str) or not orig_name.strip() or "\x00" in orig_name:
            raise SchemaValidationError(
                f"{source}: asset '{key}' has invalid originalFilename."
            )

        byte_len = entry.get("byteLength")
        if not isinstance(byte_len, int) or isinstance(byte_len, bool) or byte_len <= 0:
            raise SchemaValidationError(
                f"{source}: asset '{key}' byteLength must be a positive integer."
            )

        raw_ts = entry.get("importedAt")
        try:
            imported_at = validate_iso_timestamp(raw_ts, f"assets.{key}.importedAt")
        except DraftStorageError as exc:
            raise SchemaValidationError(f"{source}: {exc}") from exc

        val_status = entry.get("validationStatus")
        if val_status not in VALID_ASSET_VALIDATION_STATUSES:
            raise SchemaValidationError(
                f"{source}: asset '{key}' has invalid validationStatus {val_status!r}."
            )

        meta_ver = entry.get("metadataSchemaVersion")
        if meta_ver != ASSET_METADATA_SCHEMA_VERSION:
            raise SchemaValidationError(
                f"{source}: asset '{key}' has unsupported metadataSchemaVersion {meta_ver!r}."
            )

        binding_status = entry.get("bindingStatus", "unbound")
        if binding_status not in VALID_ASSET_BINDING_STATUSES:
            raise SchemaValidationError(
                f"{source}: asset '{key}' has unsupported bindingStatus {binding_status!r}."
            )

        metadata = entry.get("metadata", {})
        if not isinstance(metadata, dict):
            raise SchemaValidationError(
                f"{source}: asset '{key}' metadata must be a mapping."
            )

        records[key] = MeshAssetRecord(
            asset_id=key,
            content_sha256=sha_val,
            storage_path=storage_path,
            original_filename=orig_name,
            format=fmt,
            byte_length=byte_len,
            imported_at=imported_at,
            validation_status=val_status,
            metadata_schema_version=meta_ver,
            binding_status=binding_status,
            metadata=dict(metadata),
        )

    return records


def serialize_asset_manifest(records: Mapping[str, MeshAssetRecord]) -> Dict[str, Any]:
    """Build deterministic YAML-serializable dict for `assets.yaml`."""
    return {
        "schema_version": ASSET_MANIFEST_SCHEMA_VERSION,
        "assets": {
            aid: records[aid].to_yaml_dict()
            for aid in sorted(records.keys())
        },
    }
