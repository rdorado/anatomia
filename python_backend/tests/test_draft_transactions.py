"""Comprehensive tests for ANAT-224A: Model-Wide Revision Tracking and Transactional Updates.

Covers all 27 required scenarios:
- Revision tracking (1-9): determinism, content change, file addition, file removal,
  file rename, manifest change, component change, temp/hidden/lock/cache/external-preset
  exclusion, symlink rejection.
- Transactions (10-20): atomic multi-file update, invalid staged model rollback,
  partial write failure rollback, commit failure rollback, crash/interrupted staging
  recovery, concurrent transaction updates (lost-update prevention), stale revision
  conflict (409), reader consistency during concurrent commits, packaged model
  protection, cross-draft isolation, permission error handling.
- Compatibility (21-27): ANAT-223 metadata editing (pre- and post-versioning),
  ANAT-222 draft creation (from packaged and versioned drafts), draft discovery,
  Sculpt exclusion, model generation reflecting committed YAML changes, surgical
  per-model cache invalidation (preserving unrelated caches and never invalidating
  on failed transactions), and built-in/user preset compatibility.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import tempfile
import threading
import time
import unittest
from http import HTTPStatus
from pathlib import Path
from typing import Any, Dict, List, Tuple
from unittest import mock

from python_backend.core.serialization.yaml_loader import YAMLLoadError, dump_yaml, load_yaml_file
from python_backend.models.draft_storage import (
    CURRENT_POINTER_FILENAME,
    REVISIONS_DIRNAME,
    DraftStorage,
    PathEscapeError,
    UnsafeIdentifierError,
    compute_manifest_revision,
    compute_model_revision,
    validate_draft_relative_path,
)
from python_backend.models.registry import PluginNotFoundError
from python_backend.plugins.human.metrics import graph_cache_size_for_model
from python_backend.schemas.parameter_schema import SchemaValidationError
from python_backend.server import build_default_router
from python_backend.services.draft_service import (
    DraftFilesystemError,
    ImmutableMetadataError,
    InvalidDraftMetadataError,
    ReadOnlyModelError,
    RevisionConflictError,
)

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
PACKAGED_MODELS_DIR = REPO_ROOT / "data" / "models"
PACKAGED_HUMAN_DIR = PACKAGED_MODELS_DIR / "human"


def _dir_content_hashes(root: Path) -> Dict[str, str]:
    hashes: Dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        if p.is_file() and not p.is_symlink():
            rel = p.relative_to(root).as_posix()
            hashes[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return hashes


class TestModelWideRevisionTracking(unittest.TestCase):
    """Tests 1-9: Deterministic model-wide SHA-256 revision calculation and exclusions."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="anatomia_anat224a_rev_")
        self.tmp_root = Path(self.tmp.name)
        self.data_dir = self.tmp_root / "user_data"
        self.router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _create_draft(self, name: str = "Revision Target") -> Tuple[dict, Path]:
        st, created = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(st, HTTPStatus.CREATED, created)
        draft_dir = self.data_dir / "models" / "drafts" / created["draftId"]
        return created, draft_dir

    def test_1_deterministic_model_revision_and_distinct_from_manifest_revision(self) -> None:
        created, draft_dir = self._create_draft("Deterministic Study")
        model_id = created["modelId"]

        rev_a = compute_model_revision(draft_dir)
        rev_b = compute_model_revision(draft_dir)
        self.assertEqual(rev_a, rev_b)
        self.assertTrue(rev_a.startswith("sha256:"))
        self.assertEqual(len(rev_a), 7 + 64)

        manifest_rev = compute_manifest_revision((draft_dir / "manifest.yaml").read_bytes())
        self.assertNotEqual(rev_a, manifest_rev)

        # Creation response, detail endpoint, and catalog all expose consistent manifest + model revisions
        self.assertEqual(created["revision"], manifest_rev)
        self.assertEqual(created["manifestRevision"], manifest_rev)
        self.assertEqual(created["modelRevision"], rev_a)

        st_det, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_det, HTTPStatus.OK)
        self.assertEqual(detail["revision"], manifest_rev)
        self.assertEqual(detail["manifestRevision"], manifest_rev)
        self.assertEqual(detail["modelRevision"], rev_a)

        # Fresh router / loader computes identical revision (independent of mtime/cache)
        os.utime(draft_dir / "parameters.yaml", (1700000000, 1700000000))
        fresh_router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)
        st_fresh, fresh_detail = fresh_router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_fresh, HTTPStatus.OK)
        self.assertEqual(fresh_detail["modelRevision"], rev_a)
        self.assertEqual(fresh_detail["manifestRevision"], manifest_rev)

    def test_2_through_7_content_add_remove_rename_manifest_and_component_changes(self) -> None:
        _, draft_dir = self._create_draft("Mutation Detection")
        base_model_rev = compute_model_revision(draft_dir)
        base_manifest_rev = compute_manifest_revision((draft_dir / "manifest.yaml").read_bytes())

        # 2. File content change (parameters.yaml) changes modelRevision while manifestRevision stays same
        params_path = draft_dir / "parameters.yaml"
        orig_params_bytes = params_path.read_bytes()
        orig_params = params_path.read_text(encoding="utf-8")
        params_path.write_text(orig_params + "\n# edited parameter note\n", encoding="utf-8")
        rev_after_params = compute_model_revision(draft_dir)
        self.assertNotEqual(rev_after_params, base_model_rev)
        self.assertEqual(
            compute_manifest_revision((draft_dir / "manifest.yaml").read_bytes()),
            base_manifest_rev,
        )
        params_path.write_bytes(orig_params_bytes)
        self.assertEqual(compute_model_revision(draft_dir), base_model_rev)

        # 3. File addition (new built-in preset YAML) changes modelRevision
        added_preset = draft_dir / "presets" / "extra_study.yaml"
        added_preset.write_text("id: extra_study\nname: Extra\nvalues: {}\n", encoding="utf-8")
        rev_after_add = compute_model_revision(draft_dir)
        self.assertNotEqual(rev_after_add, base_model_rev)

        # 4. File removal (remove added preset and optional materials.yaml) changes modelRevision
        added_preset.unlink()
        self.assertEqual(compute_model_revision(draft_dir), base_model_rev)
        materials_path = draft_dir / "materials.yaml"
        orig_materials = materials_path.read_bytes()
        materials_path.unlink()
        rev_after_remove = compute_model_revision(draft_dir)
        self.assertNotEqual(rev_after_remove, base_model_rev)
        materials_path.write_bytes(orig_materials)
        self.assertEqual(compute_model_revision(draft_dir), base_model_rev)

        # 7. Component YAML change changes modelRevision while manifestRevision stays unchanged
        head_comp = draft_dir / "components" / "head.yaml"
        orig_head_bytes = head_comp.read_bytes()
        orig_head = head_comp.read_text(encoding="utf-8")
        head_comp.write_text(orig_head + "\n# component tweak\n", encoding="utf-8")
        rev_after_comp = compute_model_revision(draft_dir)
        self.assertNotEqual(rev_after_comp, base_model_rev)
        self.assertEqual(
            compute_manifest_revision((draft_dir / "manifest.yaml").read_bytes()),
            base_manifest_rev,
        )
        head_comp.write_bytes(orig_head_bytes)
        self.assertEqual(compute_model_revision(draft_dir), base_model_rev)

        # 5. File rename (component renamed with identical bytes + updated manifest reference)
        body_old = draft_dir / "components" / "body.yaml"
        body_new = draft_dir / "components" / "body_renamed.yaml"
        body_bytes = body_old.read_bytes()
        manifest_path = draft_dir / "manifest.yaml"
        orig_manifest_bytes = manifest_path.read_bytes()
        orig_manifest_text = manifest_path.read_text(encoding="utf-8")
        body_old.unlink()
        body_new.write_bytes(body_bytes)
        manifest_path.write_text(
            orig_manifest_text.replace("components/body.yaml", "components/body_renamed.yaml"),
            encoding="utf-8",
        )
        rev_after_rename = compute_model_revision(draft_dir)
        self.assertNotEqual(rev_after_rename, base_model_rev)

        # Restore original layout
        body_new.unlink()
        body_old.write_bytes(body_bytes)
        manifest_path.write_bytes(orig_manifest_bytes)
        self.assertEqual(compute_model_revision(draft_dir), base_model_rev)

        # 6. Manifest change invalidates BOTH manifestRevision and modelRevision
        manifest_path.write_text(orig_manifest_text + "\n# manifest comment\n", encoding="utf-8")
        self.assertNotEqual(
            compute_manifest_revision(manifest_path.read_bytes()), base_manifest_rev
        )
        self.assertNotEqual(compute_model_revision(draft_dir), base_model_rev)

    def test_8_excludes_temp_hidden_staging_cache_lock_and_external_preset_files(self) -> None:
        _, draft_dir = self._create_draft("Exclusion Verification")
        rev_before = compute_model_revision(draft_dir)

        # Create noisy untracked files inside draft_dir and user data_dir
        (draft_dir / ".DS_Store").write_text("junk", encoding="utf-8")
        (draft_dir / ".hidden.yaml").write_text("hidden: true\n", encoding="utf-8")
        (draft_dir / "manifest.yaml.tmp").write_text("temp", encoding="utf-8")
        (draft_dir / "draft.staging").write_text("staging", encoding="utf-8")
        (draft_dir / "draft.lock").write_text("lock", encoding="utf-8")
        (draft_dir / "generated.obj").write_text("v 0 0 0\n", encoding="utf-8")
        (draft_dir / "notes.txt").write_text("user notes", encoding="utf-8")
        (draft_dir / "presets" / ".tmp_preset.yaml").write_text("id: x\n", encoding="utf-8")
        (draft_dir / "presets" / "scratch.yaml.tmp").write_text("id: y\n", encoding="utf-8")
        (draft_dir / "__pycache__").mkdir()
        (draft_dir / "__pycache__" / "cache.pyc").write_bytes(b"\x00\x01")
        (draft_dir / ".staging-orphan.tmp").mkdir()
        (draft_dir / ".staging-orphan.tmp" / "manifest.yaml").write_text("x: 1\n", encoding="utf-8")
        # External user presets.json outside the model definition
        (self.data_dir / "presets.json").write_text(
            json.dumps({"presets": [{"id": "user_1", "name": "User Preset"}]}),
            encoding="utf-8",
        )

        rev_after = compute_model_revision(draft_dir)
        self.assertEqual(rev_before, rev_after)

    def test_9_rejects_symlinks_during_revision_calculation(self) -> None:
        _, draft_dir = self._create_draft("Symlink Guard")
        outside = self.tmp_root / "outside_profiles.yaml"
        outside.write_text("schema_version: '1.0'\n", encoding="utf-8")

        profiles_path = draft_dir / "profiles.yaml"
        profiles_path.unlink()
        try:
            os.symlink(outside, profiles_path)
        except (OSError, NotImplementedError):
            self.skipTest("Symlinks not supported in this test environment.")

        with self.assertRaises(PathEscapeError):
            compute_model_revision(draft_dir, reject_symlinks=True)


class TestDraftTransactionsAndCompatibility(unittest.TestCase):
    """Tests 10-27: Atomic multi-file transactions, rollback, concurrency, caches, compatibility."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="anatomia_anat224a_tx_")
        self.tmp_root = Path(self.tmp.name)
        self.data_dir = self.tmp_root / "user_data"
        self.router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)
        assert self.router.drafts is not None
        self.drafts = self.router.drafts
        self.storage = self.drafts._draft_storage
        self.loader = self.router.models._loader
        self.engine = self.router.generation._engine

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _create_draft(self, name: str = "Tx Draft") -> dict:
        st, created = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(st, HTTPStatus.CREATED, created)
        return created

    def test_10_successful_multi_file_atomic_transaction_and_versioned_snapshot(self) -> None:
        created = self._create_draft("Multi File Study")
        draft_id = created["draftId"]
        model_id = created["modelId"]
        rev0 = created["modelRevision"]
        manifest_rev0 = created["manifestRevision"]

        draft_root = self.storage.resolve_draft_dir(draft_id)
        params_data = load_yaml_file(draft_root / "parameters.yaml")
        anatomy_data = load_yaml_file(draft_root / "anatomy.yaml")
        head_comp_data = load_yaml_file(draft_root / "components" / "head.yaml")
        manifest_data = load_yaml_file(draft_root / "manifest.yaml")

        # Modify multiple model-definition files atomically in one transaction
        params_data["parameters"]["gender"]["default"] = 0.65
        anatomy_data["derivedHeadMetrics"]["head_sx"] = "0.105 + 0.004 * gender"
        head_comp_data["description"] = "Updated head component description via ANAT-224A."
        manifest_data["description"] = "Updated across 4 files atomically."

        result = self.drafts.update_draft_files(
            draft_id,
            rev0,
            {
                "parameters.yaml": params_data,
                "anatomy.yaml": anatomy_data,
                "components/head.yaml": head_comp_data,
                "manifest.yaml": manifest_data,
            },
        )

        self.assertEqual(result["draftId"], draft_id)
        self.assertEqual(result["modelId"], model_id)
        self.assertNotEqual(result["modelRevision"], rev0)
        self.assertNotEqual(result["manifestRevision"], manifest_rev0)
        self.assertEqual(result["revision"], result["manifestRevision"])
        self.assertTrue(result["snapshotId"].startswith("rev_"))
        self.assertEqual(
            result["changedFiles"],
            ["anatomy.yaml", "components/head.yaml", "manifest.yaml", "parameters.yaml"],
        )

        # Draft now uses versioned immutable snapshot + CURRENT pointer with zero staging leftovers
        self.assertTrue((draft_root / CURRENT_POINTER_FILENAME).is_file())
        revisions_dir = draft_root / REVISIONS_DIRNAME
        self.assertEqual([p.name for p in revisions_dir.iterdir()], [result["snapshotId"]])

        # Reloading through router reflects all 4 committed files atomically
        st_det, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_det, HTTPStatus.OK)
        self.assertEqual(detail["modelRevision"], result["modelRevision"])
        self.assertEqual(detail["manifestRevision"], result["manifestRevision"])
        self.assertEqual(detail["description"], "Updated across 4 files atomically.")
        gender_param = next(p for p in detail["parameters"] if p["id"] == "gender")
        self.assertAlmostEqual(gender_param["default"], 0.65, places=6)
        head_desc = next(c for c in detail["components"] if c["id"] == "head")
        self.assertEqual(
            head_desc["description"], "Updated head component description via ANAT-224A."
        )

    def test_11_rollback_on_invalid_staged_model_and_disallowed_paths(self) -> None:
        created = self._create_draft("Invalid Staging Guard")
        draft_id = created["draftId"]
        model_id = created["modelId"]
        rev0 = created["modelRevision"]
        draft_root = self.storage.resolve_draft_dir(draft_id)
        hashes_before = _dir_content_hashes(draft_root)

        # 1. Corrupt YAML syntax
        with self.assertRaises(YAMLLoadError):
            self.drafts.update_draft_files(
                draft_id,
                rev0,
                {"anatomy.yaml": "::: not valid yaml\n\tbad: ["},
            )

        # 2. Invalid derived metric expression referencing unknown parameter
        bad_anatomy = load_yaml_file(draft_root / "anatomy.yaml")
        bad_anatomy["derivedHeadMetrics"]["head_sx"] = "nonexistent_param * 2.0"
        with self.assertRaises(SchemaValidationError):
            self.drafts.update_draft_files(draft_id, rev0, {"anatomy.yaml": bad_anatomy})

        # 3. Broken component reference in manifest.yaml
        bad_manifest = load_yaml_file(draft_root / "manifest.yaml")
        bad_manifest["components"] = ["components/missing_part.yaml"]
        with self.assertRaises(SchemaValidationError):
            self.drafts.update_draft_files(draft_id, rev0, {"manifest.yaml": bad_manifest})

        # 4. Unavailable plugin in manifest.yaml
        bad_plugin_manifest = load_yaml_file(draft_root / "manifest.yaml")
        bad_plugin_manifest["plugin"] = "nonexistent_family_plugin"
        with self.assertRaises(PluginNotFoundError):
            self.drafts.update_draft_files(draft_id, rev0, {"manifest.yaml": bad_plugin_manifest})

        # 5. Immutable manifest identity tampering (trying to hijack human or change status)
        hijack_manifest = load_yaml_file(draft_root / "manifest.yaml")
        hijack_manifest["model_id"] = "human"
        with self.assertRaises(ImmutableMetadataError):
            self.drafts.update_draft_files(draft_id, rev0, {"manifest.yaml": hijack_manifest})

        publish_manifest = load_yaml_file(draft_root / "manifest.yaml")
        publish_manifest["status"] = "published"
        with self.assertRaises(ImmutableMetadataError):
            self.drafts.update_draft_files(draft_id, rev0, {"manifest.yaml": publish_manifest})

        # 6. Deleting required file (manifest.yaml / parameters.yaml) rejected
        with self.assertRaises(InvalidDraftMetadataError):
            self.drafts.update_draft_files(draft_id, rev0, {"parameters.yaml": None})

        # 7. Disallowed / traversal / arbitrary paths rejected strictly
        for bad_path in (
            "../outside.yaml",
            "/etc/passwd",
            "components/../../escape.yaml",
            "CURRENT",
            "revisions/rev_fake/manifest.yaml",
            ".hidden.yaml",
            "script.py",
            "notes.txt",
            "random_folder/data.yaml",
            "components/temp.yaml.tmp",
            "components/CON.yaml",
        ):
            with self.assertRaises(
                (PathEscapeError, UnsafeIdentifierError),
                msg=f"Path {bad_path!r} should have been rejected",
            ):
                validate_draft_relative_path(bad_path)
            with self.assertRaises((PathEscapeError, UnsafeIdentifierError)):
                self.drafts.update_draft_files(draft_id, rev0, {bad_path: "a: 1\n"})

        # Original draft is untouched and zero staging directories remain
        self.assertEqual(hashes_before, _dir_content_hashes(draft_root))
        loaded = self.loader.load(model_id, force_reload=True)
        self.assertEqual(loaded.model_revision, rev0)
        revisions_dir = draft_root / REVISIONS_DIRNAME
        if revisions_dir.exists():
            self.assertEqual(list(revisions_dir.iterdir()), [])

    def test_12_and_13_rollback_on_partial_write_failure_and_commit_failure(self) -> None:
        created = self._create_draft("Failure Rollback")
        draft_id = created["draftId"]
        rev0 = created["modelRevision"]
        draft_root = self.storage.resolve_draft_dir(draft_id)
        hashes_before = _dir_content_hashes(draft_root)

        # 12. Simulated partial write failure after 2 staged files have been written
        from python_backend.services import draft_transaction

        real_write = draft_transaction.write_staged_text_file
        call_count = {"n": 0}

        def _fail_on_third(*args, **kwargs):
            call_count["n"] += 1
            if call_count["n"] == 3:
                raise DraftFilesystemError(
                    f"Simulated disk full at {self.data_dir}/models/drafts/{draft_id}"
                )
            return real_write(*args, **kwargs)

        params_data = load_yaml_file(draft_root / "parameters.yaml")
        params_data["parameters"]["gender"]["default"] = 0.25
        with mock.patch.object(draft_transaction, "write_staged_text_file", side_effect=_fail_on_third):
            with self.assertRaises(DraftFilesystemError):
                self.drafts.update_draft_files(draft_id, rev0, {"parameters.yaml": params_data})

        self.assertEqual(hashes_before, _dir_content_hashes(draft_root))
        revisions_dir = draft_root / REVISIONS_DIRNAME
        if revisions_dir.exists():
            self.assertEqual(list(revisions_dir.iterdir()), [])

        # 13. Simulated commit failure when atomically flipping CURRENT pointer
        with mock.patch.object(
            self.storage,
            "write_text_atomic",
            side_effect=OSError(5, "Simulated I/O error flipping CURRENT"),
        ):
            with self.assertRaises(DraftFilesystemError):
                self.drafts.update_draft_files(draft_id, rev0, {"parameters.yaml": params_data})

        # Unreferenced snapshot dir cleaned up and original draft remains completely valid
        self.assertEqual(hashes_before, _dir_content_hashes(draft_root))
        self.assertFalse((draft_root / CURRENT_POINTER_FILENAME).exists())
        if revisions_dir.exists():
            self.assertEqual(list(revisions_dir.iterdir()), [])
        self.assertEqual(self.loader.load(draft_id, force_reload=True).model_revision, rev0)

    def test_14_crash_recovery_cleans_orphaned_staging_and_unreferenced_revisions(self) -> None:
        created = self._create_draft("Crash Recovery Study")
        draft_id = created["draftId"]
        rev0 = created["modelRevision"]
        draft_root = self.storage.resolve_draft_dir(draft_id)

        # First commit a valid versioned snapshot
        params_data = load_yaml_file(draft_root / "parameters.yaml")
        params_data["parameters"]["gender"]["default"] = 0.7
        tx1 = self.drafts.update_draft_files(draft_id, rev0, {"parameters.yaml": params_data})
        active_snap = tx1["snapshotId"]

        # Simulate crash leftovers: orphaned root staging dir, orphaned revisions staging dir,
        # unreferenced old snapshot dir, and a leftover legacy file in draft_root
        orphan_root_stage = self.storage.drafts_dir / f".staging-{draft_id}-crash1.tmp"
        orphan_root_stage.mkdir()
        (orphan_root_stage / "manifest.yaml").write_text("corrupt", encoding="utf-8")

        revisions_dir = draft_root / REVISIONS_DIRNAME
        orphan_rev_stage = revisions_dir / ".staging-rev_interrupted.tmp"
        orphan_rev_stage.mkdir()
        (orphan_rev_stage / "manifest.yaml").write_text("partial", encoding="utf-8")

        orphan_old_snap = revisions_dir / "rev_stale_unreferenced"
        orphan_old_snap.mkdir()
        (orphan_old_snap / "manifest.yaml").write_text("stale", encoding="utf-8")

        (draft_root / "manifest.yaml").write_text("leftover legacy", encoding="utf-8")

        # Even BEFORE recovery, catalog discovery ignores orphans and loads active snapshot cleanly
        st_cat, cat = self.router.handle_get("/api/models")
        self.assertEqual(st_cat, HTTPStatus.OK)
        self.assertEqual(cat["errors"], [])
        match = next(m for m in cat["models"] if m.get("draftId") == draft_id)
        self.assertEqual(match["modelRevision"], tx1["modelRevision"])

        # Explicit recovery cleans all orphans while leaving active snapshot untouched
        recovery = self.storage.recover_draft(draft_id)
        self.assertIn(orphan_root_stage.name, recovery["removedStaging"])
        self.assertIn(orphan_rev_stage.name, recovery["removedStaging"])
        self.assertIn("rev_stale_unreferenced", recovery["removedRevisions"])
        self.assertIn("manifest.yaml", recovery["removedLegacyFiles"])

        self.assertFalse(orphan_root_stage.exists())
        self.assertFalse(orphan_rev_stage.exists())
        self.assertFalse(orphan_old_snap.exists())
        self.assertEqual([p.name for p in revisions_dir.iterdir()], [active_snap])

        reloaded = self.loader.load(draft_id, force_reload=True)
        self.assertEqual(reloaded.model_revision, tx1["modelRevision"])

    def test_15_and_16_concurrent_transactions_prevent_lost_updates_and_reject_stale_revisions(
        self,
    ) -> None:
        created = self._create_draft("Concurrent Tx Study")
        draft_id = created["draftId"]
        model_id = created["modelId"]
        rev0 = created["modelRevision"]
        draft_root = self.storage.resolve_draft_dir(draft_id)
        base_params = load_yaml_file(draft_root / "parameters.yaml")

        workers = 4
        barrier = threading.Barrier(workers)
        outcomes: List[Tuple[int, str, Any]] = []
        out_lock = threading.Lock()

        def _worker(idx: int) -> None:
            local_params = json.loads(json.dumps(base_params))
            local_params["parameters"]["gender"]["default"] = round(0.1 * (idx + 1), 2)
            barrier.wait()
            try:
                res = self.drafts.update_draft_files(
                    draft_id, rev0, {"parameters.yaml": local_params}
                )
                with out_lock:
                    outcomes.append((idx, "ok", res))
            except RevisionConflictError as exc:
                with out_lock:
                    outcomes.append((idx, "conflict", exc))

        threads = [threading.Thread(target=_worker, args=(i,)) for i in range(workers)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=15)

        winners = [o for o in outcomes if o[1] == "ok"]
        conflicts = [o for o in outcomes if o[1] == "conflict"]
        self.assertEqual(len(winners), 1, f"Expected 1 winner, got {outcomes}")
        self.assertEqual(len(conflicts), workers - 1)

        winner_idx, _, winner_res = winners[0]
        winner_model_rev = winner_res["modelRevision"]
        for _, _, exc in conflicts:
            self.assertEqual(exc.current_revision, winner_model_rev)
            self.assertEqual(exc.current_model_revision, winner_model_rev)
            self.assertEqual(exc.current_manifest_revision, winner_res["manifestRevision"])

        # Persisted draft matches the single winning worker with zero lost updates
        final_model = self.loader.load(model_id, force_reload=True)
        self.assertEqual(final_model.model_revision, winner_model_rev)
        self.assertAlmostEqual(
            final_model.parameters["gender"].default,
            round(0.1 * (winner_idx + 1), 2),
            places=6,
        )

        # 16. Stale metadata PATCH after transaction returns HTTP 409 with both revisions
        st_409, body_409 = self.router.handle_patch(
            f"/api/models/{model_id}/metadata",
            {
                "name": "Stale Metadata Write",
                "expectedRevision": created["manifestRevision"],
            },
        )
        self.assertEqual(st_409, HTTPStatus.CONFLICT, body_409)
        self.assertEqual(body_409["code"], "revision_conflict")
        self.assertEqual(body_409["currentRevision"], winner_res["manifestRevision"])
        self.assertEqual(body_409["currentManifestRevision"], winner_res["manifestRevision"])
        self.assertEqual(body_409["currentModelRevision"], winner_model_rev)

    def test_17_reader_consistency_during_concurrent_commits(self) -> None:
        created = self._create_draft("Reader Consistency Study")
        draft_id = created["draftId"]
        model_id = created["modelId"]
        current_rev = created["modelRevision"]
        draft_root = self.storage.resolve_draft_dir(draft_id)
        base_params = load_yaml_file(draft_root / "parameters.yaml")
        base_manifest = load_yaml_file(draft_root / "manifest.yaml")

        stop_event = threading.Event()
        reader_errors: List[str] = []
        reads_completed = {"count": 0}

        def _reader() -> None:
            while not stop_event.is_set():
                try:
                    loaded = self.loader.load(model_id, force_reload=True)
                    # Cross-file invariant: description tag "tx_step=N" MUST match gender default N*0.1
                    desc = loaded.description
                    if desc.startswith("tx_step="):
                        step = int(desc.split("=", 1)[1])
                        expected_gender = round(0.1 * step, 2)
                        actual_gender = round(float(loaded.parameters["gender"].default), 2)
                        if actual_gender != expected_gender:
                            reader_errors.append(
                                f"Torn read detected: desc={desc}, gender={actual_gender}"
                            )
                    reads_completed["count"] += 1
                except Exception as exc:
                    reader_errors.append(f"Reader saw failure during commit: {type(exc).__name__}: {exc}")

        reader_thread = threading.Thread(target=_reader, daemon=True)
        reader_thread.start()
        try:
            for step in range(1, 7):
                p_copy = json.loads(json.dumps(base_params))
                p_copy["parameters"]["gender"]["default"] = round(0.1 * step, 2)
                m_copy = json.loads(json.dumps(base_manifest))
                m_copy["description"] = f"tx_step={step}"
                tx = self.drafts.update_draft_files(
                    draft_id,
                    current_rev,
                    {"parameters.yaml": p_copy, "manifest.yaml": m_copy},
                )
                current_rev = tx["modelRevision"]
        finally:
            stop_event.set()
            reader_thread.join(timeout=10)

        self.assertGreater(reads_completed["count"], 0)
        self.assertEqual(reader_errors, [])

    def test_18_19_20_packaged_protection_cross_draft_isolation_and_permission_errors(self) -> None:
        packaged_before = _dir_content_hashes(PACKAGED_HUMAN_DIR)

        # 18. Packaged human model cannot be modified transactionally
        human_rev = self.loader.load("human").model_revision
        with self.assertRaises(ReadOnlyModelError):
            self.drafts.update_draft_files("human", human_rev, {"materials.yaml": {"finishes": []}})
        self.assertEqual(packaged_before, _dir_content_hashes(PACKAGED_HUMAN_DIR))

        # 19. Cross-draft isolation: modifying Draft A never alters Draft B
        draft_a = self._create_draft("Draft Alpha")
        draft_b = self._create_draft("Draft Beta")
        draft_b_root = self.storage.resolve_draft_dir(draft_b["draftId"])
        draft_b_hashes_before = _dir_content_hashes(draft_b_root)

        a_root = self.storage.resolve_draft_dir(draft_a["draftId"])
        a_params = load_yaml_file(a_root / "parameters.yaml")
        a_params["parameters"]["gender"]["default"] = 0.8
        self.drafts.update_draft_files(
            draft_a["draftId"], draft_a["modelRevision"], {"parameters.yaml": a_params}
        )

        # Draft B is byte-for-byte unchanged and keeps original revision
        self.assertEqual(draft_b_hashes_before, _dir_content_hashes(draft_b_root))
        self.assertEqual(
            self.loader.load(draft_b["modelId"], force_reload=True).model_revision,
            draft_b["modelRevision"],
        )

        # Attempting cross-draft path traversal from Draft A to Draft B is blocked
        with self.assertRaises(PathEscapeError):
            self.drafts.update_draft_files(
                draft_a["draftId"],
                self.loader.load(draft_a["modelId"]).model_revision,
                {f"../{draft_b['draftId']}/manifest.yaml": "hacked: true\n"},
            )
        self.assertEqual(draft_b_hashes_before, _dir_content_hashes(draft_b_root))

        # 20. PermissionError during transaction leaves draft intact and propagates cleanly
        with mock.patch.object(
            self.storage,
            "write_text_atomic",
            side_effect=PermissionError(13, "Permission denied", str(draft_b_root / "CURRENT")),
        ):
            with self.assertRaises(PermissionError):
                self.drafts.update_draft_files(
                    draft_b["draftId"],
                    draft_b["modelRevision"],
                    {"parameters.yaml": a_params},
                )
        self.assertEqual(draft_b_hashes_before, _dir_content_hashes(draft_b_root))

    def test_21_through_27_full_compatibility_generation_and_surgical_cache_invalidation(
        self,
    ) -> None:
        # Warm caches for packaged 'human' AND two drafts
        draft_a = self._create_draft("Cache Target Alpha")
        draft_b = self._create_draft("Cache Bystander Beta")
        model_a = draft_a["modelId"]
        model_b = draft_b["modelId"]

        # 25. Generate meshes for human, draft_a, and draft_b to populate all 3 cache layers
        st_h1, gen_h1 = self.router.handle_post(
            "/api/models/human/generate", {"resolution": "low", "components": ["head"]}
        )
        self.assertEqual(st_h1, HTTPStatus.OK)
        self.assertEqual(gen_h1["cacheMisses"], ["head"])

        st_a1, gen_a1 = self.router.handle_post(
            f"/api/models/{model_a}/generate", {"resolution": "low", "components": ["head"]}
        )
        self.assertEqual(st_a1, HTTPStatus.OK)
        self.assertEqual(gen_a1["cacheMisses"], ["head"])

        st_b1, gen_b1 = self.router.handle_post(
            f"/api/models/{model_b}/generate", {"resolution": "low", "components": ["head"]}
        )
        self.assertEqual(st_b1, HTTPStatus.OK)
        self.assertEqual(gen_b1["cacheMisses"], ["head"])

        # Confirm all 3 models are cached in CompositionEngine & human metrics graph cache
        self.assertGreater(self.engine.cache_size_for_model("human"), 0)
        self.assertGreater(self.engine.cache_size_for_model(model_a), 0)
        self.assertGreater(self.engine.cache_size_for_model(model_b), 0)
        self.assertGreater(graph_cache_size_for_model("human"), 0)
        self.assertGreater(graph_cache_size_for_model(model_a), 0)
        self.assertGreater(graph_cache_size_for_model(model_b), 0)

        # 26a. Failed transaction MUST NOT invalidate ANY caches!
        with self.assertRaises(YAMLLoadError):
            self.drafts.update_draft_files(
                draft_a["draftId"], draft_a["modelRevision"], {"anatomy.yaml": "bad: ["}
            )
        self.assertGreater(self.engine.cache_size_for_model(model_a), 0)
        self.assertGreater(graph_cache_size_for_model(model_a), 0)
        st_a_still_cached, gen_a_still_cached = self.router.handle_post(
            f"/api/models/{model_a}/generate", {"resolution": "low", "components": ["head"]}
        )
        self.assertEqual(st_a_still_cached, HTTPStatus.OK)
        self.assertEqual(gen_a_still_cached["cacheHits"], ["head"])

        # 25 + 26b. Commit real anatomy.yaml + preset change to Draft A
        a_root = self.storage.resolve_draft_dir(draft_a["draftId"])
        a_anatomy = load_yaml_file(a_root / "anatomy.yaml")
        # Noticeably widen head_sx in anatomy.yaml so generated mesh bbox/positions change
        a_anatomy["derivedHeadMetrics"]["head_sx"] = "0.145"
        custom_builtin_preset = {
            "id": "wide_study",
            "model_id": model_a,
            "model_version": draft_a["modelVersion"],
            "name": "Wide Study",
            "subtitle": "Transactional built-in preset",
            "values": {"gender": 0.5},
        }
        tx_a = self.drafts.update_draft_files(
            draft_a["draftId"],
            draft_a["modelRevision"],
            {
                "anatomy.yaml": a_anatomy,
                "presets/wide_study.yaml": custom_builtin_preset,
            },
        )

        # Affected Draft A caches were evicted; unrelated 'human' and Draft B caches stayed intact!
        self.assertEqual(self.engine.cache_size_for_model(model_a), 0)
        self.assertEqual(graph_cache_size_for_model(model_a), 0)
        self.assertGreater(self.engine.cache_size_for_model("human"), 0)
        self.assertGreater(self.engine.cache_size_for_model(model_b), 0)
        self.assertGreater(graph_cache_size_for_model("human"), 0)
        self.assertGreater(graph_cache_size_for_model(model_b), 0)

        # Confirm 'human' and Draft B still hit component cache without recomputing
        st_h2, gen_h2 = self.router.handle_post(
            "/api/models/human/generate", {"resolution": "low", "components": ["head"]}
        )
        self.assertEqual(st_h2, HTTPStatus.OK)
        self.assertEqual(gen_h2["cacheHits"], ["head"])

        st_b2, gen_b2 = self.router.handle_post(
            f"/api/models/{model_b}/generate", {"resolution": "low", "components": ["head"]}
        )
        self.assertEqual(st_b2, HTTPStatus.OK)
        self.assertEqual(gen_b2["cacheHits"], ["head"])

        # Draft A regenerates with cache miss and visibly changed bust geometry!
        st_a2, gen_a2 = self.router.handle_post(
            f"/api/models/{model_a}/generate", {"resolution": "low", "components": ["head"]}
        )
        self.assertEqual(st_a2, HTTPStatus.OK)
        self.assertEqual(gen_a2["cacheMisses"], ["head"])
        self.assertNotEqual(
            gen_a1["components"]["head"]["meshes"]["bust"]["positions"],
            gen_a2["components"]["head"]["meshes"]["bust"]["positions"],
        )

        # 21. ANAT-223 metadata editing works seamlessly AFTER Draft A became versioned!
        st_meta, meta_updated = self.router.handle_patch(
            f"/api/models/{model_a}/metadata",
            {
                "name": "Alpha Post-Transaction Name",
                "description": "Metadata edit on versioned snapshot draft.",
                "tags": ["versioned", "atomic"],
                "expectedRevision": tx_a["manifestRevision"],
            },
        )
        self.assertEqual(st_meta, HTTPStatus.OK, meta_updated)
        self.assertEqual(meta_updated["label"], "Alpha Post-Transaction Name")
        self.assertEqual(meta_updated["tags"], ["versioned", "atomic"])
        self.assertNotEqual(meta_updated["manifestRevision"], tx_a["manifestRevision"])
        self.assertNotEqual(meta_updated["modelRevision"], tx_a["modelRevision"])

        # 22. ANAT-222 draft creation works when cloning FROM a versioned snapshot draft!
        st_clone, cloned = self.router.handle_post(
            f"/api/models/{model_a}/drafts", {"name": "Cloned From Versioned"}
        )
        self.assertEqual(st_clone, HTTPStatus.CREATED, cloned)
        self.assertEqual(cloned["sourceModelId"], model_a)
        self.assertEqual(cloned["sourceDraftId"], draft_a["draftId"])
        self.assertTrue(cloned["modelRevision"].startswith("sha256:"))

        # 23 & 24. Discovery includes all drafts cleanly; Sculpt ?publishedOnly=true excludes all drafts
        st_cat, cat = self.router.handle_get("/api/models")
        self.assertEqual(st_cat, HTTPStatus.OK)
        self.assertEqual(cat["errors"], [])
        discovered_ids = {m["modelId"] for m in cat["models"]}
        self.assertTrue({"human", model_a, model_b, cloned["modelId"]}.issubset(discovered_ids))

        st_pub, pub = self.router.handle_get("/api/models", query={"publishedOnly": ["true"]})
        self.assertEqual(st_pub, HTTPStatus.OK)
        self.assertEqual([m["modelId"] for m in pub["models"]], ["human"])

        # 27. Built-in presets reflect transaction & user presets remain independent of modelRevision
        st_presets, presets_resp = self.router.handle_get(f"/api/models/{model_a}/presets")
        self.assertEqual(st_presets, HTTPStatus.OK)
        self.assertTrue(any(p["id"] == "wide_study" for p in presets_resp["presets"]))

        rev_before_user_preset = self.loader.load(model_a, force_reload=True).model_revision
        st_up, _ = self.router.handle_post(
            f"/api/models/{model_a}/presets",
            {"name": "My External User Preset", "values": {"gender": 0.4}},
        )
        self.assertEqual(st_up, HTTPStatus.CREATED)
        rev_after_user_preset = self.loader.load(model_a, force_reload=True).model_revision
        self.assertEqual(rev_before_user_preset, rev_after_user_preset)

    def test_28_concurrent_current_pointer_stress_and_transient_sharing_recovery(self) -> None:
        """High-contention CURRENT read/replace stress test + external handle overlap recovery."""
        draft_root = self.storage.resolve_draft_dir("stress_pointer_draft")
        draft_root.mkdir(parents=True, exist_ok=True)
        revisions_dir = draft_root / REVISIONS_DIRNAME
        revisions_dir.mkdir(parents=True, exist_ok=True)
        pointer_path = draft_root / CURRENT_POINTER_FILENAME

        # Create 2 immutable snapshot folders so resolve_draft_content_dir() validates targets
        for idx in range(2):
            (revisions_dir / f"rev_{idx}").mkdir(exist_ok=True)
        self.storage.write_text_atomic(pointer_path, json.dumps({"snapshotId": "rev_0"}) + "\n")

        stop_event = threading.Event()
        reader_errors: List[str] = []
        writer_errors: List[str] = []
        reads = {"count": 0}

        def _reader() -> None:
            while not stop_event.is_set():
                try:
                    snap_id = self.storage.read_current_snapshot_id(draft_root)
                    if snap_id not in ("rev_0", "rev_1"):
                        reader_errors.append(f"Unexpected snapshotId: {snap_id!r}")
                    resolved = self.storage.resolve_draft_content_dir(draft_root)
                    if not resolved.is_dir():
                        reader_errors.append(f"Missing resolved dir: {resolved}")
                    reads["count"] += 1
                except Exception as exc:
                    reader_errors.append(f"{type(exc).__name__}: {exc}")

        readers = [threading.Thread(target=_reader, daemon=True) for _ in range(3)]
        for t in readers:
            t.start()
        try:
            for step in range(200):
                snap = f"rev_{step % 2}"
                try:
                    self.storage.write_text_atomic(
                        pointer_path, json.dumps({"snapshotId": snap}) + "\n"
                    )
                except Exception as exc:
                    writer_errors.append(f"step={step} {type(exc).__name__}: {exc}")
        finally:
            stop_event.set()
            for t in readers:
                t.join(timeout=5)

        self.assertGreater(reads["count"], 0)
        self.assertEqual(writer_errors, [])
        self.assertEqual(reader_errors, [])
        # Zero leftover temp files
        leftover_tmp = [p.name for p in draft_root.iterdir() if p.name.endswith(".tmp")]
        self.assertEqual(leftover_tmp, [])

        # Simulate brief external handle holding CURRENT open (e.g. cross-process reader / AV scan)
        # outside DraftStorage's in-process lock, releasing after 15ms -> bounded retry must succeed!
        if os.name == "nt":
            handle_opened = threading.Event()

            def _external_reader_hold() -> None:
                with pointer_path.open("rb") as fh:
                    handle_opened.set()
                    time.sleep(0.015)
                    _ = fh.read()

            ext = threading.Thread(target=_external_reader_hold, daemon=True)
            ext.start()
            self.assertTrue(handle_opened.wait(timeout=2.0))
            self.storage.write_text_atomic(
                pointer_path, json.dumps({"snapshotId": "rev_1"}) + "\n"
            )
            ext.join(timeout=5)
            self.assertEqual(self.storage.read_current_snapshot_id(draft_root), "rev_1")

    def test_29_bounded_windows_retry_and_immediate_failure_for_non_transient_permissions(self) -> None:
        """Verify transient WinError 5/32 retries are bounded and non-transient PermissionError fails fast."""
        from python_backend.models import draft_storage as ds_mod

        draft_root = self.storage.resolve_draft_dir("retry_bounds_draft")
        draft_root.mkdir(parents=True, exist_ok=True)
        pointer_path = draft_root / CURRENT_POINTER_FILENAME
        self.storage.write_text_atomic(pointer_path, json.dumps({"snapshotId": "rev_init"}) + "\n")

        # 1. Mocked PermissionError WITHOUT winerror (non-transient) -> fails on attempt 1 (zero retries)
        call_count = {"n": 0}

        def _non_transient_replace(src: Any, dst: Any) -> None:
            call_count["n"] += 1
            raise PermissionError("genuine permission denied")

        with mock.patch("python_backend.models.draft_storage.os.replace", side_effect=_non_transient_replace):
            with self.assertRaises(PermissionError):
                self.storage.write_text_atomic(
                    pointer_path, json.dumps({"snapshotId": "rev_fail"}) + "\n"
                )
        self.assertEqual(call_count["n"], 1)
        self.assertEqual(
            [p.name for p in draft_root.iterdir() if p.name.endswith(".tmp")], []
        )

        # 2. Simulated transient WinError 5 twice then success -> succeeds cleanly on attempt 3
        real_replace = os.replace
        transient_calls = {"n": 0}

        def _flaky_win_replace(src: Any, dst: Any) -> None:
            transient_calls["n"] += 1
            if transient_calls["n"] <= 2:
                err = PermissionError(13, "Access is denied", str(src))
                err.winerror = 5  # type: ignore[attr-defined]
                raise err
            real_replace(src, dst)

        with (
            mock.patch.object(ds_mod.os, "name", "nt"),
            mock.patch("python_backend.models.draft_storage.os.replace", side_effect=_flaky_win_replace),
            mock.patch("python_backend.models.draft_storage.time.sleep", return_value=None),
        ):
            self.storage.write_text_atomic(
                pointer_path, json.dumps({"snapshotId": "rev_recovered"}) + "\n"
            )
        self.assertEqual(transient_calls["n"], 3)
        self.assertEqual(self.storage.read_current_snapshot_id(draft_root), "rev_recovered")

        # 3. Persistent WinError 5 exhausts strictly bounded attempts and cleans up temp file
        persistent_calls = {"n": 0}

        def _persistent_win_replace(src: Any, dst: Any) -> None:
            persistent_calls["n"] += 1
            err = PermissionError(13, "Access is denied", str(src))
            err.winerror = 5  # type: ignore[attr-defined]
            raise err

        with (
            mock.patch.object(ds_mod.os, "name", "nt"),
            mock.patch("python_backend.models.draft_storage.os.replace", side_effect=_persistent_win_replace),
            mock.patch("python_backend.models.draft_storage.time.sleep", return_value=None),
        ):
            with self.assertRaises(PermissionError):
                self.storage.write_text_atomic(
                    pointer_path, json.dumps({"snapshotId": "rev_exhausted"}) + "\n"
                )
        self.assertEqual(persistent_calls["n"], ds_mod._WIN_ATOMIC_MAX_ATTEMPTS)
        self.assertEqual(
            [p.name for p in draft_root.iterdir() if p.name.endswith(".tmp")], []
        )
        # Previous active pointer remains completely intact
        self.assertEqual(self.storage.read_current_snapshot_id(draft_root), "rev_recovered")

        # 4. Read-only target file (no S_IWRITE) -> fails immediately on attempt 1 without retrying
        ro_calls = {"n": 0}

        def _ro_win_replace(src: Any, dst: Any) -> None:
            ro_calls["n"] += 1
            err = PermissionError(13, "Access is denied", str(src))
            err.winerror = 5  # type: ignore[attr-defined]
            raise err

        orig_mode = os.stat(pointer_path).st_mode
        try:
            os.chmod(pointer_path, stat.S_IREAD)
            with (
                mock.patch.object(ds_mod.os, "name", "nt"),
                mock.patch("python_backend.models.draft_storage.os.replace", side_effect=_ro_win_replace),
                mock.patch("python_backend.models.draft_storage.time.sleep", return_value=None),
            ):
                with self.assertRaises(PermissionError):
                    self.storage.write_text_atomic(
                        pointer_path, json.dumps({"snapshotId": "rev_ro"}) + "\n"
                    )
            self.assertEqual(ro_calls["n"], 1)
        finally:
            os.chmod(pointer_path, orig_mode)


if __name__ == "__main__":
    unittest.main()
