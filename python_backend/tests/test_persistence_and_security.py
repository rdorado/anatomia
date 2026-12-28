"""Persistence, preset migration, corrupt-data handling, atomic writes, and security tests."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from python_backend.models.loader import ModelLoader
from python_backend.schemas.model_schema import MigrationSpec
from python_backend.services.preset_service import PresetService, migrate_preset_values

ROOT = Path(__file__).resolve().parent.parent.parent
MODELS_DIR = ROOT / "data" / "models"


class PersistenceAndMigrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = ModelLoader(MODELS_DIR)
        cls.model = cls.loader.load("human")

    def test_crud_sparse_storage_atomic_write_and_isolation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            svc = PresetService(tmp)
            created = svc.create_preset(
                self.model,
                name="Sculpt One",
                raw_values={"gender": -0.5, "age": 0.14, "noseBridge": 0.6},
                subtitle="Test",
            )
            pid = created["id"]
            pfile = Path(svc.storage_path())
            self.assertTrue(pfile.exists())
            # No leftover atomic write temp file
            self.assertFalse(pfile.with_suffix(".tmp").exists())

            stored = json.loads(pfile.read_text(encoding="utf-8"))
            self.assertEqual(stored["schemaVersion"], "1.0")
            entry = stored["presets"][0]
            # Default age=0.14 omitted in sparse storage
            self.assertNotIn("age", entry["values"])
            self.assertEqual(entry["values"]["gender"], -0.5)
            self.assertEqual(entry["values"]["noseBridge"], 0.6)

            # Reload in a fresh service instance
            svc2 = PresetService(tmp)
            listed = svc2.list_presets(self.model, include_built_in=False)
            self.assertEqual(len(listed), 1)
            self.assertEqual(listed[0]["id"], pid)

            # Wrong model_id does not delete it
            self.assertFalse(svc2.delete_preset("other_model", pid))
            self.assertTrue(svc2.delete_preset("human", pid))
            self.assertEqual(svc2.list_presets(self.model, include_built_in=False), [])

    def test_corrupt_and_invalid_json_handled_safely(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pfile = Path(tmp) / "presets.json"
            svc = PresetService(tmp)

            for bad_payload in (
                "{not valid json",
                '"just a string"',
                '{"presets": "not a list"}',
                json.dumps([
                    "not-a-dict",
                    {"id": "../traversal", "name": "Bad"},
                    {"id": "ok-id", "name": "   "},
                    {"id": "other-model", "modelId": "alien", "name": "Alien"},
                    {"id": "valid-1", "modelId": "human", "name": "Valid", "values": {"gender": 0.3}},
                ]),
            ):
                pfile.write_text(bad_payload, encoding="utf-8")
                listed = svc.list_presets(self.model, include_built_in=False)
                if "valid-1" in bad_payload:
                    self.assertEqual([p["id"] for p in listed], ["valid-1"])
                else:
                    self.assertEqual(listed, [])

    def test_invalid_preset_name_and_id_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            svc = PresetService(tmp)
            with self.assertRaises(ValueError):
                svc.create_preset(self.model, name="   ")
            for bad_id in ("../secret", "a/b", "bad id!", ""):
                with self.assertRaises(ValueError):
                    svc.delete_preset("human", bad_id)

    def test_version_migration_spec(self) -> None:
        from dataclasses import replace

        mig_model = replace(
            self.model,
            model_version="2.0.0",
            migrations=[
                MigrationSpec(
                    from_version="1.0.0",
                    to_version="2.0.0",
                    renames={"oldParam": "noseWidth"},
                    removed=("deprecatedParam",),
                    defaults={"chinWidth": 0.2},
                )
            ],
        )
        migrated, applied = migrate_preset_values(
            mig_model,
            {"oldParam": 0.4, "deprecatedParam": 0.9},
            from_version="1.0.0",
        )
        self.assertEqual(applied, ["1.0.0->2.0.0"])
        self.assertEqual(migrated["noseWidth"], 0.4)
        self.assertNotIn("oldParam", migrated)
        self.assertNotIn("deprecatedParam", migrated)
        self.assertEqual(migrated["chinWidth"], 0.2)

    def test_create_preset_rejects_unknown_params_and_invalid_values(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            svc = PresetService(tmp)
            pfile = Path(svc.storage_path())

            with self.assertRaisesRegex(ValueError, "unknownFoo"):
                svc.create_preset(self.model, name="Bad1", raw_values={"unknownFoo": 0.2})
            with self.assertRaisesRegex(ValueError, "unknownFace"):
                svc.create_preset(self.model, name="Bad2", face={"unknownFace": 0.2})
            with self.assertRaisesRegex(ValueError, "unknownBody"):
                svc.create_preset(self.model, name="Bad3", body={"unknownBody": 0.2})

            for bad_val in (5.0, float("nan"), float("inf"), True, "high"):
                with self.assertRaisesRegex(ValueError, "gender", msg=str(bad_val)):
                    svc.create_preset(self.model, name="BadVal", raw_values={"gender": bad_val})

            # Rejected calls must never create or corrupt presets.json
            self.assertFalse(pfile.exists())


if __name__ == "__main__":
    unittest.main()
