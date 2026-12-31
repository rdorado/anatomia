"""Versioned sparse preset storage with legacy `{face, body}` migration support.

User-saved presets are stored separately from packaged `data/models/` definitions
inside the user data directory (`~/.anatomia/presets.json` by default).
Legacy presets in the old `{id, name, subtitle, face, body}` shape are
automatically migrated on load without losing any user parameter values.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from ..schemas.model_schema import ModelDefinition, ModelPreset

_SLUG_RE = re.compile(r"[^a-zA-Z0-9_-]+")
_PRESET_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,80}$")


def _compare_versions(v1: str, v2: str) -> int:
    def parse(v: str) -> Tuple[int, ...]:
        parts = []
        for token in str(v).split("."):
            try:
                parts.append(int(token))
            except ValueError:
                parts.append(0)
        return tuple(parts)

    a, b = parse(v1), parse(v2)
    return (a > b) - (a < b)


def migrate_preset_values(
    model: ModelDefinition,
    raw_values: Dict[str, Any],
    from_version: str,
) -> Tuple[Dict[str, Any], List[str]]:
    """Apply declared version migrations from `from_version` up to `model.model_version`."""
    values = dict(raw_values)
    applied: List[str] = []
    applicable = [
        m
        for m in model.migrations
        if _compare_versions(m.from_version, from_version) >= 0
        and _compare_versions(m.to_version, model.model_version) <= 0
    ]
    applicable.sort(key=lambda m: m.to_version)

    for mig in applicable:
        for old_key, new_key in mig.renames.items():
            if old_key in values:
                values[new_key] = values.pop(old_key)
        for rem_key in mig.removed:
            values.pop(rem_key, None)
        for def_key, def_val in mig.defaults.items():
            values.setdefault(def_key, def_val)
        applied.append(f"{mig.from_version}->{mig.to_version}")
    return values, applied


def _extract_sparse_values(model: ModelDefinition, raw_values: Dict[str, Any]) -> Dict[str, Any]:
    """Store only non-default validated values to keep saved presets concise and future-proof."""
    defaults = model.default_values()
    sparse: Dict[str, Any] = {}
    for pid, val in raw_values.items():
        if pid not in model.parameters:
            continue
        pdef = model.parameters[pid]
        clean = pdef.sanitize(val)
        default_val = defaults[pid]
        if isinstance(clean, float) and isinstance(default_val, (int, float)):
            if abs(clean - float(default_val)) > 1e-9:
                sparse[pid] = clean
        elif clean != default_val:
            sparse[pid] = clean
    return sparse


class PresetService:
    """Thread-safe preset repository combining YAML built-ins and JSON user presets."""

    def __init__(self, data_dir: str | Path) -> None:
        self._data_dir = Path(data_dir).expanduser()
        self._file_path = self._data_dir / "presets.json"
        self._lock = threading.Lock()
        self._data_dir.mkdir(parents=True, exist_ok=True)

    def storage_path(self) -> str:
        return str(self._file_path)

    def _read_raw_custom(self) -> List[Dict[str, Any]]:
        if not self._file_path.exists():
            return []
        try:
            with self._file_path.open("r", encoding="utf-8") as handle:
                payload = json.load(handle)
        except (OSError, json.JSONDecodeError):
            return []
        if isinstance(payload, list):
            return [item for item in payload if isinstance(item, dict)]
        if isinstance(payload, dict) and isinstance(payload.get("presets"), list):
            return [item for item in payload["presets"] if isinstance(item, dict)]
        return []

    def _write_raw_custom(self, records: List[Dict[str, Any]]) -> None:
        self._data_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self._file_path.with_suffix(".tmp")
        with tmp_path.open("w", encoding="utf-8") as handle:
            json.dump({"schemaVersion": "1.0", "presets": records}, handle, indent=2)
        tmp_path.replace(self._file_path)

    def _normalize_record(self, model: ModelDefinition, record: Dict[str, Any]) -> Optional[ModelPreset]:
        pid = record.get("id")
        name = record.get("name")
        if not isinstance(pid, str) or not _PRESET_ID_RE.match(pid):
            return None
        if not isinstance(name, str) or not name.strip():
            return None

        rec_model_id = str(record.get("modelId") or model.model_id)
        if rec_model_id != model.model_id:
            return None

        rec_version = str(record.get("modelVersion") or "0.9.0")
        raw_values: Dict[str, Any] = {}
        if isinstance(record.get("values"), dict):
            raw_values.update(record["values"])
        # Legacy `{face, body}` shape compatibility
        if isinstance(record.get("face"), dict):
            raw_values.update(record["face"])
        if isinstance(record.get("body"), dict):
            raw_values.update(record["body"])

        migrated, _ = migrate_preset_values(model, raw_values, rec_version)
        sparse = _extract_sparse_values(model, migrated)
        subtitle = str(record.get("subtitle") or "Custom")
        return ModelPreset(
            id=pid,
            model_id=model.model_id,
            model_version=model.model_version,
            name=name.strip(),
            subtitle=subtitle,
            values=sparse,
            custom=True,
        )

    def list_presets(self, model: ModelDefinition, include_built_in: bool = True) -> List[Dict[str, Any]]:
        result: List[Dict[str, Any]] = []
        if include_built_in:
            for preset in model.presets:
                result.append(preset.to_json(model.parameters))

        with self._lock:
            raw_records = self._read_raw_custom()
        for rec in raw_records:
            normalized = self._normalize_record(model, rec)
            if normalized is not None:
                result.append(normalized.to_json(model.parameters))
        return result

    def create_preset(
        self,
        model: ModelDefinition,
        name: str,
        raw_values: Optional[Dict[str, Any]] = None,
        face: Optional[Dict[str, Any]] = None,
        body: Optional[Dict[str, Any]] = None,
        subtitle: str = "Custom",
    ) -> Dict[str, Any]:
        cleaned_name = name.strip()
        if not cleaned_name:
            raise ValueError("Preset name is required.")

        merged: Dict[str, Any] = {}
        if isinstance(face, dict):
            merged.update(face)
        if isinstance(body, dict):
            merged.update(body)
        if isinstance(raw_values, dict):
            merged.update(raw_values)

        unknown = sorted(k for k in merged if k not in model.parameters)
        if unknown:
            raise ValueError(
                f"Unknown parameter(s) for model '{model.model_id}': {', '.join(unknown)}."
            )

        validated: Dict[str, Any] = {}
        for pid, val in merged.items():
            validated[pid] = model.parameters[pid].validate_value(val)

        sparse = _extract_sparse_values(model, validated)
        slug = _SLUG_RE.sub("-", cleaned_name.lower()).strip("-") or "custom"
        preset_id = f"custom-{slug[:40]}-{int(time.time() * 1000)}"

        stored_record = {
            "id": preset_id,
            "modelId": model.model_id,
            "modelVersion": model.model_version,
            "name": cleaned_name,
            "subtitle": subtitle.strip() or "Custom",
            "values": sparse,
            "custom": True,
        }

        with self._lock:
            records = self._read_raw_custom()
            records.append(stored_record)
            self._write_raw_custom(records)

        preset = ModelPreset(
            id=preset_id,
            model_id=model.model_id,
            model_version=model.model_version,
            name=cleaned_name,
            subtitle=stored_record["subtitle"],
            values=sparse,
            custom=True,
        )
        return preset.to_json(model.parameters)

    def delete_preset(self, model_id: str, preset_id: str) -> bool:
        if not _PRESET_ID_RE.match(preset_id):
            raise ValueError("Invalid preset id.")
        with self._lock:
            records = self._read_raw_custom()
            kept = [
                r
                for r in records
                if not (r.get("id") == preset_id and str(r.get("modelId") or model_id) == model_id)
            ]
            if len(kept) == len(records):
                return False
            self._write_raw_custom(kept)
            return True

    def migrate_all_legacy_records(self, model: ModelDefinition) -> int:
        """Rewrite legacy `{face, body}` entries into sparse versioned records in place."""
        with self._lock:
            records = self._read_raw_custom()
            migrated_count = 0
            out: List[Dict[str, Any]] = []
            for rec in records:
                is_legacy = "values" not in rec or ("face" in rec or "body" in rec)
                norm = self._normalize_record(model, rec)
                if norm is not None and is_legacy:
                    out.append(
                        {
                            "id": norm.id,
                            "modelId": norm.model_id,
                            "modelVersion": norm.model_version,
                            "name": norm.name,
                            "subtitle": norm.subtitle,
                            "values": dict(norm.values),
                            "custom": True,
                        }
                    )
                    migrated_count += 1
                else:
                    out.append(rec)
            if migrated_count > 0:
                self._write_raw_custom(out)
            return migrated_count

    def inspect_presets_for_parameter(
        self,
        model: ModelDefinition,
        parameter_id: str,
    ) -> Dict[str, Any]:
        """Strictly read-only inspection of user-saved presets for `parameter_id` on `model`.

        Never mutates `presets.json`. Distinguishes:
        - current-version vs older-version vs newer-version presets
        - legacy `{face, body}` presets vs modern sparse `values` presets
        - other-model presets (ignored cleanly and counted)
        - corrupt, malformed, symlinked, or unreadable preset sources (flagged as incomplete)
        """
        matches: List[Dict[str, Any]] = []
        issues: List[Dict[str, Any]] = []
        other_model_count = 0
        scanned_count = 0

        with self._lock:
            if not os.path.lexists(self._file_path):
                return {
                    "matches": [],
                    "complete": True,
                    "issues": [],
                    "otherModelPresetCount": 0,
                    "scannedPresetCount": 0,
                }
            if self._file_path.is_symlink():
                return {
                    "matches": [],
                    "complete": False,
                    "issues": [
                        {
                            "code": "corrupt_user_presets",
                            "source": "user_presets",
                            "message": "User preset storage cannot be a symbolic link.",
                        }
                    ],
                    "otherModelPresetCount": 0,
                    "scannedPresetCount": 0,
                }
            try:
                raw_text = self._file_path.read_text(encoding="utf-8")
            except PermissionError:
                return {
                    "matches": [],
                    "complete": False,
                    "issues": [
                        {
                            "code": "unreadable_user_presets",
                            "source": "user_presets",
                            "message": "Permission denied while reading user presets storage.",
                        }
                    ],
                    "otherModelPresetCount": 0,
                    "scannedPresetCount": 0,
                }
            except (OSError, UnicodeDecodeError):
                return {
                    "matches": [],
                    "complete": False,
                    "issues": [
                        {
                            "code": "unreadable_user_presets",
                            "source": "user_presets",
                            "message": "Unable to read user presets storage.",
                        }
                    ],
                    "otherModelPresetCount": 0,
                    "scannedPresetCount": 0,
                }

        try:
            payload = json.loads(raw_text)
        except json.JSONDecodeError:
            return {
                "matches": [],
                "complete": False,
                "issues": [
                    {
                        "code": "corrupt_user_presets",
                        "source": "user_presets",
                        "message": "User presets storage contains malformed JSON.",
                    }
                ],
                "otherModelPresetCount": 0,
                "scannedPresetCount": 0,
            }

        raw_list: Optional[List[Any]] = None
        if isinstance(payload, list):
            raw_list = payload
        elif isinstance(payload, dict) and isinstance(payload.get("presets"), list):
            raw_list = payload["presets"]
        else:
            return {
                "matches": [],
                "complete": False,
                "issues": [
                    {
                        "code": "corrupt_user_presets",
                        "source": "user_presets",
                        "message": "User presets storage has an unexpected root structure.",
                    }
                ],
                "otherModelPresetCount": 0,
                "scannedPresetCount": 0,
            }

        target_model_ids = {model.model_id}
        if model.draft_id:
            target_model_ids.add(model.draft_id)

        for idx, rec in enumerate(raw_list):
            if not isinstance(rec, dict):
                issues.append(
                    {
                        "code": "corrupt_user_presets",
                        "source": "user_presets",
                        "message": f"User preset entry #{idx} is not a JSON object.",
                    }
                )
                continue

            raw_model_id = rec.get("modelId")
            if raw_model_id is not None and not isinstance(raw_model_id, str):
                issues.append(
                    {
                        "code": "corrupt_user_presets",
                        "source": "user_presets",
                        "message": f"User preset entry #{idx} has an invalid modelId.",
                    }
                )
                continue

            rec_model_id = (
                raw_model_id.strip()
                if isinstance(raw_model_id, str) and raw_model_id.strip()
                else "human"
            )
            if rec_model_id not in target_model_ids:
                other_model_count += 1
                continue

            scanned_count += 1
            raw_values = rec.get("values")
            face_raw = rec.get("face")
            body_raw = rec.get("body")

            entry_corrupt = False
            if raw_values is not None and not isinstance(raw_values, dict):
                entry_corrupt = True
            if face_raw is not None and not isinstance(face_raw, dict):
                entry_corrupt = True
            if body_raw is not None and not isinstance(body_raw, dict):
                entry_corrupt = True
            if entry_corrupt:
                issues.append(
                    {
                        "code": "corrupt_user_presets",
                        "source": "user_presets",
                        "message": f"User preset entry #{idx} has malformed parameter data.",
                    }
                )
                continue

            legacy_format = ("values" not in rec) or ("face" in rec) or ("body" in rec)
            raw_version = rec.get("modelVersion")
            if isinstance(raw_version, str) and raw_version.strip():
                rec_version = raw_version.strip()
            else:
                rec_version = "0.9.0" if legacy_format else "1.0.0"

            ver_cmp = _compare_versions(rec_version, model.model_version)
            version_relation = (
                "current" if ver_cmp == 0 else ("older" if ver_cmp < 0 else "newer")
            )

            explicit_values: Dict[str, Any] = {}
            if isinstance(face_raw, dict):
                explicit_values.update(face_raw)
            if isinstance(body_raw, dict):
                explicit_values.update(body_raw)
            if isinstance(raw_values, dict):
                explicit_values.update(raw_values)

            matched_via_migration = False
            value: Any = None
            if parameter_id in explicit_values:
                value = explicit_values[parameter_id]
            else:
                migrated, _ = migrate_preset_values(model, explicit_values, rec_version)
                if parameter_id in migrated:
                    value = migrated[parameter_id]
                    matched_via_migration = True
                else:
                    continue

            matches.append(
                {
                    "presetId": str(rec.get("id", "")),
                    "name": str(rec.get("name", "Custom Preset")),
                    "source": "user",
                    "modelVersion": rec_version,
                    "versionRelation": version_relation,
                    "legacyFormat": legacy_format,
                    "value": value,
                    "matchedViaMigration": matched_via_migration,
                }
            )

        matches.sort(key=lambda item: (item["presetId"], item["name"]))
        return {
            "matches": matches,
            "complete": len(issues) == 0,
            "issues": issues,
            "otherModelPresetCount": other_model_count,
            "scannedPresetCount": scanned_count,
        }

    def list_presets_referencing_parameter(
        self,
        model: ModelDefinition,
        parameter_id: str,
    ) -> List[Dict[str, Any]]:
        """Read-only inspection of user-saved presets referencing `parameter_id` for `model`."""
        return self.inspect_presets_for_parameter(model, parameter_id)["matches"]

