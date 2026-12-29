"""Backend & HTTP integration tests for ANAT-223: Draft Model Metadata Editing."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
import threading
import unittest
from http import HTTPStatus
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from python_backend.core.serialization.yaml_loader import dump_yaml, load_yaml_file
from python_backend.schemas.parameter_schema import SchemaValidationError
from python_backend.server import AnatomiaHTTPServer, build_default_router

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
PACKAGED_MODELS_DIR = REPO_ROOT / "data" / "models"
PACKAGED_HUMAN_DIR = PACKAGED_MODELS_DIR / "human"


def _dir_content_hashes(root: Path, *, exclude: set[str] | None = None) -> dict[str, str]:
    skip = exclude or set()
    hashes: dict[str, str] = {}
    for p in sorted(root.rglob("*")):
        if p.is_file():
            rel = p.relative_to(root).as_posix()
            if rel in skip:
                continue
            hashes[rel] = hashlib.sha256(p.read_bytes()).hexdigest()
    return hashes


class TestDraftMetadataEditing(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="anatomia_meta_edit_")
        self.tmp_root = Path(self.tmp.name)
        self.data_dir = self.tmp_root / "user_data"
        self.router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _create_human_draft(self, name: str = "Studio Draft") -> dict:
        status, body = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(status, HTTPStatus.CREATED, body)
        return body

    def test_edit_draft_metadata_persists_across_restart_and_preserves_other_files(self) -> None:
        packaged_before = _dir_content_hashes(PACKAGED_HUMAN_DIR)

        with mock.patch(
            "python_backend.services.draft_service.utc_now_iso",
            return_value="2026-12-29T10:00:00Z",
        ):
            created = self._create_human_draft("Initial Draft")

        draft_id = created["draftId"]
        model_id = created["modelId"]
        initial_revision = created.get("revision")
        self.assertIsInstance(initial_revision, str)
        self.assertTrue(initial_revision.startswith("sha256:"))

        # Verify GET detail and catalog expose the exact same revision token
        st_loaded, loaded_detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_loaded, HTTPStatus.OK)
        self.assertEqual(loaded_detail["revision"], initial_revision)
        _, initial_catalog = self.router.handle_get("/api/models")
        initial_summary = next(m for m in initial_catalog["models"] if m["modelId"] == model_id)
        self.assertEqual(initial_summary["revision"], initial_revision)

        draft_dir = self.data_dir / "models" / "drafts" / draft_id
        non_manifest_before = _dir_content_hashes(draft_dir, exclude={"manifest.yaml"})

        with mock.patch(
            "python_backend.services.draft_service.utc_now_iso",
            return_value="2026-12-29T11:30:00Z",
        ):
            st, updated = self.router.handle_patch(
                f"/api/models/{model_id}/metadata",
                {
                    "name": "Refined Studio Hero",
                    "description": "Updated studio portrait draft.\nSecond line details.",
                    "tags": ["Portrait", "Studio v2", "hero_01"],
                    "expectedRevision": initial_revision,
                },
            )

        self.assertEqual(st, HTTPStatus.OK, updated)
        self.assertEqual(updated["name"], "Refined Studio Hero")
        self.assertEqual(updated["label"], "Refined Studio Hero")
        self.assertEqual(
            updated["description"],
            "Updated studio portrait draft.\nSecond line details.",
        )
        self.assertEqual(updated["tags"], ["Portrait", "Studio v2", "hero_01"])
        updated_revision = updated.get("revision")
        self.assertIsInstance(updated_revision, str)
        self.assertTrue(updated_revision.startswith("sha256:"))
        self.assertNotEqual(updated_revision, initial_revision)

        # Only updatedAt advances; all immutable metadata stays identical
        self.assertEqual(updated["createdAt"], "2026-12-29T10:00:00Z")
        self.assertEqual(updated["updatedAt"], "2026-12-29T11:30:00Z")
        self.assertEqual(updated["draftId"], draft_id)
        self.assertEqual(updated["modelId"], model_id)
        self.assertEqual(updated["modelVersion"], created["modelVersion"])
        self.assertEqual(updated["schemaVersion"], created["schemaVersion"])
        self.assertEqual(updated["status"], "draft")
        self.assertEqual(updated["origin"], "user-defined")
        self.assertEqual(updated["plugin"], "human")
        self.assertEqual(updated["derivedFrom"], created["derivedFrom"])

        # Other draft files & packaged human model remain byte-for-byte untouched
        self.assertEqual(
            non_manifest_before,
            _dir_content_hashes(draft_dir, exclude={"manifest.yaml"}),
        )
        self.assertEqual(packaged_before, _dir_content_hashes(PACKAGED_HUMAN_DIR))

        # Simulate full application restart with a fresh router & loader
        restarted_router = build_default_router(self.data_dir, PACKAGED_MODELS_DIR)
        st_detail, detail = restarted_router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_detail, HTTPStatus.OK)
        self.assertEqual(detail["name"], "Refined Studio Hero")
        self.assertEqual(
            detail["description"],
            "Updated studio portrait draft.\nSecond line details.",
        )
        self.assertEqual(detail["tags"], ["Portrait", "Studio v2", "hero_01"])
        self.assertEqual(detail["updatedAt"], "2026-12-29T11:30:00Z")
        self.assertEqual(detail["createdAt"], "2026-12-29T10:00:00Z")
        self.assertEqual(detail["revision"], updated_revision)

        # Catalog discovery reflects changes; Sculpt catalog still excludes draft
        _, catalog = restarted_router.handle_get("/api/models")
        self.assertEqual(catalog["errors"], [])
        match = next(m for m in catalog["models"] if m["modelId"] == model_id)
        self.assertEqual(match["label"], "Refined Studio Hero")
        self.assertEqual(match["tags"], ["Portrait", "Studio v2", "hero_01"])
        self.assertEqual(match["revision"], updated_revision)

        _, pub_catalog = restarted_router.handle_get(
            "/api/models", query={"publishedOnly": ["true"]}
        )
        self.assertEqual([m["modelId"] for m in pub_catalog["models"]], ["human"])

        # Clearing description and tags persists cleanly
        st_clear, cleared = restarted_router.handle_patch(
            f"/api/models/{model_id}/metadata",
            {
                "name": "Clean Draft",
                "description": "",
                "tags": [],
                "expectedRevision": updated_revision,
            },
        )
        self.assertEqual(st_clear, HTTPStatus.OK, cleared)
        self.assertEqual(cleared["description"], "")
        self.assertEqual(cleared["tags"], [])
        self.assertNotEqual(cleared["revision"], updated_revision)
        raw_manifest = load_yaml_file(draft_dir / "manifest.yaml")
        self.assertNotIn("tags", raw_manifest)

    def test_packaged_published_and_deprecated_models_are_rejected_with_403(self) -> None:
        packaged_before = _dir_content_hashes(PACKAGED_HUMAN_DIR)

        # 1. Packaged published human model cannot be modified
        st_human, body_human = self.router.handle_patch(
            "/api/models/human/metadata",
            {"name": "Tampered Human", "description": "Should fail", "tags": ["bad"]},
        )
        self.assertEqual(st_human, HTTPStatus.FORBIDDEN)
        self.assertIn("read-only", body_human["error"].lower())
        self.assertEqual(packaged_before, _dir_content_hashes(PACKAGED_HUMAN_DIR))

        # 2. Packaged deprecated model cannot be modified
        iso_models = self.tmp_root / "iso_models"
        dep_dir = iso_models / "legacy_human"
        shutil.copytree(PACKAGED_HUMAN_DIR, dep_dir)
        manifest = load_yaml_file(dep_dir / "manifest.yaml")
        manifest["model_id"] = "legacy_human"
        manifest["status"] = "deprecated"
        (dep_dir / "manifest.yaml").write_text(dump_yaml(manifest), encoding="utf-8")
        dep_before = _dir_content_hashes(dep_dir)

        iso_router = build_default_router(self.data_dir, iso_models)
        st_dep, body_dep = iso_router.handle_patch(
            "/api/models/legacy_human/metadata",
            {"name": "Edited Deprecated"},
        )
        self.assertEqual(st_dep, HTTPStatus.FORBIDDEN)
        self.assertIn("read-only", body_dep["error"].lower())
        self.assertEqual(dep_before, _dir_content_hashes(dep_dir))

        # 3. Missing model returns 404
        st_missing, _ = self.router.handle_patch(
            "/api/models/no_such_model/metadata",
            {"name": "Ghost"},
        )
        self.assertEqual(st_missing, HTTPStatus.NOT_FOUND)

    def test_immutable_and_unknown_fields_rejected_without_mutating_manifest(self) -> None:
        created = self._create_human_draft("Immutable Guard Draft")
        model_id = created["modelId"]
        manifest_path = self.data_dir / "models" / "drafts" / created["draftId"] / "manifest.yaml"
        manifest_bytes_before = manifest_path.read_bytes()

        forbidden_payloads = [
            {"name": "Ok", "draft_id": "hacked_draft"},
            {"name": "Ok", "draftId": "hacked_draft"},
            {"name": "Ok", "model_id": "human"},
            {"name": "Ok", "modelId": "human"},
            {"name": "Ok", "model_version": "9.9.9"},
            {"name": "Ok", "modelVersion": "9.9.9"},
            {"name": "Ok", "schema_version": "2.0"},
            {"name": "Ok", "plugin": "other_plugin"},
            {"name": "Ok", "status": "published"},
            {"name": "Ok", "origin": "packaged"},
            {"name": "Ok", "derived_from": {"model_id": "fake"}},
            {"name": "Ok", "derivedFrom": {"modelId": "fake"}},
            {"name": "Ok", "created_at": "2020-01-01T00:00:00Z"},
            {"name": "Ok", "updated_at": "2099-01-01T00:00:00Z"},
            {"name": "Ok", "components": ["components/head.yaml"]},
            {"name": "Ok", "parameters": {}},
            {"name": "Ok", "anatomy": {}},
            {"name": "Ok", "capabilities": {"exportObj": False}},
            {"name": "Ok", "unexpectedField": "nope"},
        ]

        for payload in forbidden_payloads:
            with_rev = {**payload, "expectedRevision": created["revision"]}
            st, body = self.router.handle_patch(f"/api/models/{model_id}/metadata", with_rev)
            self.assertEqual(st, HTTPStatus.BAD_REQUEST, f"Failed for payload {with_rev}: {body}")
            self.assertIn("immutable", body["error"].lower())

        self.assertEqual(manifest_bytes_before, manifest_path.read_bytes())

    def test_metadata_validation_rules_and_field_errors(self) -> None:
        created = self._create_human_draft("Validation Draft")
        model_id = created["modelId"]
        rev = created["revision"]
        manifest_path = self.data_dir / "models" / "drafts" / created["draftId"] / "manifest.yaml"
        manifest_bytes_before = manifest_path.read_bytes()

        cases = [
            ({"expectedRevision": rev}, None),
            ({"name": "", "expectedRevision": rev}, "name"),
            ({"name": "   ", "expectedRevision": rev}, "name"),
            ({"name": "a" * 81, "expectedRevision": rev}, "name"),
            ({"name": "Line\nBreak", "expectedRevision": rev}, "name"),
            ({"name": 123, "expectedRevision": rev}, "name"),
            ({"name": None, "expectedRevision": rev}, "name"),
            ({"name": "A", "label": "B", "expectedRevision": rev}, "name"),
            ({"name": "Valid", "description": "d" * 501, "expectedRevision": rev}, "description"),
            ({"name": "Valid", "description": "bad\x00null", "expectedRevision": rev}, "description"),
            ({"name": "Valid", "description": 42, "expectedRevision": rev}, "description"),
            ({"name": "Valid", "description": None, "expectedRevision": rev}, "description"),
            ({"name": "Valid", "tags": "not-a-list", "expectedRevision": rev}, "tags"),
            ({"name": "Valid", "tags": None, "expectedRevision": rev}, "tags"),
            ({"name": "Valid", "tags": [123], "expectedRevision": rev}, "tags"),
            ({"name": "Valid", "tags": [""], "expectedRevision": rev}, "tags"),
            ({"name": "Valid", "tags": ["t" * 33], "expectedRevision": rev}, "tags"),
            ({"name": "Valid", "tags": ["bad/slash"], "expectedRevision": rev}, "tags"),
            ({"name": "Valid", "tags": ["<script>"], "expectedRevision": rev}, "tags"),
            ({"name": "Valid", "tags": ["-leading"], "expectedRevision": rev}, "tags"),
            ({"name": "Valid", "tags": ["Hero", "hero"], "expectedRevision": rev}, "tags"),
            ({"name": "Valid", "tags": [f"tag{i}" for i in range(13)], "expectedRevision": rev}, "tags"),
        ]

        for payload, expected_field in cases:
            st, body = self.router.handle_patch(f"/api/models/{model_id}/metadata", payload)
            self.assertEqual(st, HTTPStatus.BAD_REQUEST, f"Payload {payload} -> {body}")
            self.assertIn("error", body)
            if expected_field is not None:
                self.assertIn(
                    expected_field,
                    body.get("fieldErrors", {}),
                    f"Expected fieldError '{expected_field}' for {payload}, got {body}",
                )

        self.assertEqual(manifest_bytes_before, manifest_path.read_bytes())

    def test_atomic_rollback_and_sanitized_errors_on_write_or_validation_failure(self) -> None:
        created = self._create_human_draft("Rollback Safe Draft")
        model_id = created["modelId"]
        rev = created["revision"]
        draft_dir = self.data_dir / "models" / "drafts" / created["draftId"]
        manifest_path = draft_dir / "manifest.yaml"
        original_bytes = manifest_path.read_bytes()

        # 1. PermissionError -> 403 without leaking filesystem path
        with mock.patch.object(
            self.router.drafts._draft_storage,  # type: ignore[union-attr]
            "write_text_atomic",
            side_effect=PermissionError(13, "Permission denied", str(manifest_path)),
        ):
            st_perm, body_perm = self.router.handle_patch(
                f"/api/models/{model_id}/metadata",
                {"name": "No Write Access", "expectedRevision": rev},
            )
        self.assertEqual(st_perm, HTTPStatus.FORBIDDEN)
        self.assertNotIn(str(self.data_dir), body_perm["error"])
        self.assertEqual(original_bytes, manifest_path.read_bytes())

        # 2. OSError -> 500 without leaking filesystem path or stack trace
        with mock.patch.object(
            self.router.drafts._draft_storage,  # type: ignore[union-attr]
            "write_text_atomic",
            side_effect=OSError(28, "No space left on device", str(manifest_path)),
        ):
            st_io, body_io = self.router.handle_patch(
                f"/api/models/{model_id}/metadata",
                {"name": "Disk Full", "expectedRevision": rev},
            )
        self.assertEqual(st_io, HTTPStatus.INTERNAL_SERVER_ERROR)
        self.assertNotIn(str(self.data_dir), body_io["error"])
        self.assertNotIn("Traceback", body_io["error"])
        self.assertEqual(original_bytes, manifest_path.read_bytes())

        # 3. Post-write validation failure rolls manifest.yaml back atomically
        with mock.patch(
            "python_backend.services.draft_service.load_model_definition",
            side_effect=SchemaValidationError("Simulated post-write validation failure"),
        ):
            st_val, body_val = self.router.handle_patch(
                f"/api/models/{model_id}/metadata",
                {"name": "Should Roll Back", "expectedRevision": rev},
            )
        self.assertEqual(st_val, HTTPStatus.BAD_REQUEST)
        self.assertIn("validation", body_val["error"].lower())
        self.assertEqual(original_bytes, manifest_path.read_bytes())

        # Draft remains completely loadable after failed save attempts
        st_get, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_get, HTTPStatus.OK)
        self.assertEqual(detail["name"], "Rollback Safe Draft")
        self.assertEqual(detail["revision"], rev)

    def test_live_http_patch_and_cors_options_preflight(self) -> None:
        server = AnatomiaHTTPServer(("127.0.0.1", 0), self.router)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        thread.start()
        try:
            base = f"http://127.0.0.1:{port}"

            # Create draft over HTTP POST
            req_create = Request(
                f"{base}/api/models/human/drafts",
                data=json.dumps({"name": "HTTP Editable Draft"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urlopen(req_create) as resp:
                self.assertEqual(resp.status, HTTPStatus.CREATED)
                created = json.loads(resp.read().decode("utf-8"))

            model_id = created["modelId"]
            initial_rev = created["revision"]
            self.assertTrue(isinstance(initial_rev, str) and initial_rev.startswith("sha256:"))

            # Verify CORS OPTIONS preflight includes PATCH
            req_opt = Request(
                f"{base}/api/models/{model_id}/metadata",
                headers={"Origin": "http://localhost:3000"},
                method="OPTIONS",
            )
            with urlopen(req_opt) as resp:
                self.assertEqual(resp.status, HTTPStatus.NO_CONTENT)
                self.assertIn("PATCH", resp.headers.get("Access-Control-Allow-Methods", ""))

            # Update metadata over live HTTP PATCH with expectedRevision
            req_patch = Request(
                f"{base}/api/models/{model_id}/metadata",
                data=json.dumps(
                    {
                        "name": "HTTP Updated Draft",
                        "description": "Persisted over HTTP PATCH",
                        "tags": ["http", "verified"],
                        "expectedRevision": initial_rev,
                    }
                ).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="PATCH",
            )
            with urlopen(req_patch) as resp:
                self.assertEqual(resp.status, HTTPStatus.OK)
                updated = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(updated["name"], "HTTP Updated Draft")
                self.assertEqual(updated["tags"], ["http", "verified"])
                self.assertNotEqual(updated["revision"], initial_rev)

            # Reusing the stale revision over live HTTP PATCH returns 409 Conflict
            req_stale = Request(
                f"{base}/api/models/{model_id}/metadata",
                data=json.dumps(
                    {
                        "name": "Stale Overwrite Attempt",
                        "expectedRevision": initial_rev,
                    }
                ).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="PATCH",
            )
            with self.assertRaises(HTTPError) as stale_ctx:
                urlopen(req_stale)
            self.assertEqual(stale_ctx.exception.code, HTTPStatus.CONFLICT)
            conflict_body = json.loads(stale_ctx.exception.read().decode("utf-8"))
            stale_ctx.exception.close()
            self.assertEqual(conflict_body["code"], "revision_conflict")
            self.assertEqual(conflict_body["currentRevision"], updated["revision"])
            self.assertEqual(conflict_body["currentMetadata"]["label"], "HTTP Updated Draft")

            # Verify packaged human PATCH returns 403 over live HTTP
            req_forbidden = Request(
                f"{base}/api/models/human/metadata",
                data=json.dumps({"name": "Blocked", "expectedRevision": initial_rev}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="PATCH",
            )
            with self.assertRaises(HTTPError) as ctx:
                urlopen(req_forbidden)
            self.assertEqual(ctx.exception.code, HTTPStatus.FORBIDDEN)
            ctx.exception.close()

            # Verify live GET reflects persisted edit (untouched by stale 409)
            with urlopen(f"{base}/api/models/{model_id}") as resp:
                detail = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(detail["label"], "HTTP Updated Draft")
                self.assertEqual(detail["description"], "Persisted over HTTP PATCH")
                self.assertEqual(detail["tags"], ["http", "verified"])
                self.assertEqual(detail["revision"], updated["revision"])
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_missing_or_invalid_expected_revision_rejected_with_400(self) -> None:
        created = self._create_human_draft("Revision Required Draft")
        model_id = created["modelId"]
        manifest_path = self.data_dir / "models" / "drafts" / created["draftId"] / "manifest.yaml"
        original_bytes = manifest_path.read_bytes()

        bad_payloads = [
            {"name": "No Revision"},
            {"name": "Empty Revision", "expectedRevision": ""},
            {"name": "Whitespace Revision", "expectedRevision": "   "},
            {"name": "Non-string Revision", "expectedRevision": 12345},
            {"name": "Null Revision", "expectedRevision": None},
            {"name": "Malformed Revision", "expectedRevision": "not-a-valid-token"},
            {"name": "Short Hex Revision", "expectedRevision": "sha256:abcd"},
            {"name": "Overlong Revision", "expectedRevision": "sha256:" + ("a" * 130)},
        ]

        for payload in bad_payloads:
            st, body = self.router.handle_patch(f"/api/models/{model_id}/metadata", payload)
            self.assertEqual(st, HTTPStatus.BAD_REQUEST, f"Payload {payload} -> {body}")
            self.assertIn("expectedRevision", body.get("fieldErrors", {}))

        self.assertEqual(original_bytes, manifest_path.read_bytes())

    def test_stale_revision_rejected_with_409_and_supports_recovery(self) -> None:
        created = self._create_human_draft("Conflict Baseline")
        model_id = created["modelId"]
        rev0 = created["revision"]

        # Client A saves cleanly using rev0
        st_a, res_a = self.router.handle_patch(
            f"/api/models/{model_id}/metadata",
            {
                "name": "Client A Update",
                "description": "Saved first by Client A.",
                "tags": ["alpha"],
                "expectedRevision": rev0,
            },
        )
        self.assertEqual(st_a, HTTPStatus.OK, res_a)
        rev1 = res_a["revision"]
        self.assertNotEqual(rev1, rev0)

        # Client B submits with stale rev0 -> rejected with 409 Conflict
        st_b, res_b = self.router.handle_patch(
            f"/api/models/{model_id}/metadata",
            {
                "name": "Client B Stale Update",
                "description": "Should not overwrite Client A.",
                "tags": ["beta"],
                "expectedRevision": rev0,
            },
        )
        self.assertEqual(st_b, HTTPStatus.CONFLICT, res_b)
        self.assertEqual(res_b["code"], "revision_conflict")
        self.assertEqual(res_b["currentRevision"], rev1)
        self.assertEqual(res_b["currentMetadata"]["label"], "Client A Update")
        self.assertEqual(res_b["currentMetadata"]["description"], "Saved first by Client A.")
        self.assertEqual(res_b["currentMetadata"]["tags"], ["alpha"])
        self.assertEqual(res_b["currentMetadata"]["revision"], rev1)
        self.assertNotIn(str(self.data_dir), res_b["error"])

        # Client A's data remains intact on disk
        st_get, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_get, HTTPStatus.OK)
        self.assertEqual(detail["label"], "Client A Update")
        self.assertEqual(detail["revision"], rev1)

        # Recovery: Client B explicitly retries with latest currentRevision -> 200 OK
        st_retry, res_retry = self.router.handle_patch(
            f"/api/models/{model_id}/metadata",
            {
                "name": "Client B Merged Update",
                "description": "Intentional update after resolving conflict.",
                "tags": ["alpha", "beta"],
                "expectedRevision": res_b["currentRevision"],
            },
        )
        self.assertEqual(st_retry, HTTPStatus.OK, res_retry)
        self.assertNotEqual(res_retry["revision"], rev1)
        self.assertEqual(res_retry["label"], "Client B Merged Update")
        self.assertEqual(res_retry["tags"], ["alpha", "beta"])

    def test_concurrent_metadata_updates_prevent_lost_updates(self) -> None:
        created = self._create_human_draft("Concurrent Race Draft")
        model_id = created["modelId"]
        draft_id = created["draftId"]
        initial_rev = created["revision"]

        worker_count = 4
        barrier = threading.Barrier(worker_count)
        results: list[tuple[int, int, dict]] = []
        results_lock = threading.Lock()

        def worker(idx: int) -> None:
            barrier.wait()
            st, body = self.router.handle_patch(
                f"/api/models/{model_id}/metadata",
                {
                    "name": f"Concurrent Writer {idx}",
                    "description": f"Payload from writer {idx}",
                    "tags": [f"writer_{idx}"],
                    "expectedRevision": initial_rev,
                },
            )
            with results_lock:
                results.append((idx, st, body))

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(worker_count)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)

        self.assertEqual(len(results), worker_count)
        winners = [r for r in results if r[1] == HTTPStatus.OK]
        conflicts = [r for r in results if r[1] == HTTPStatus.CONFLICT]

        # Exactly one writer wins; every other concurrent writer gets 409 Conflict
        self.assertEqual(len(winners), 1, f"Expected 1 winner, got results={results}")
        self.assertEqual(len(conflicts), worker_count - 1, f"Expected {worker_count - 1} conflicts, got {results}")

        winner_idx, _, winner_body = winners[0]
        winner_rev = winner_body["revision"]
        self.assertNotEqual(winner_rev, initial_rev)

        for _, _, conflict_body in conflicts:
            self.assertEqual(conflict_body["code"], "revision_conflict")
            self.assertEqual(conflict_body["currentRevision"], winner_rev)
            self.assertEqual(conflict_body["currentMetadata"]["label"], f"Concurrent Writer {winner_idx}")

        # Verify persisted state matches the single winning write cleanly
        st_final, final_detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_final, HTTPStatus.OK)
        self.assertEqual(final_detail["label"], f"Concurrent Writer {winner_idx}")
        self.assertEqual(final_detail["description"], f"Payload from writer {winner_idx}")
        self.assertEqual(final_detail["tags"], [f"writer_{winner_idx}"])
        self.assertEqual(final_detail["revision"], winner_rev)

        # Lockfile lives strictly outside drafts_dir so draft directory stays clean
        draft_dir = self.data_dir / "models" / "drafts" / draft_id
        self.assertFalse(any(p.suffix == ".lock" for p in draft_dir.rglob("*")))
        lock_file = self.data_dir / "models" / ".locks" / f"{draft_id}.lock"
        self.assertTrue(lock_file.is_file())

    def test_same_second_identical_save_still_advances_revision(self) -> None:
        with mock.patch(
            "python_backend.services.draft_service.utc_now_iso",
            return_value="2026-12-29T12:00:00Z",
        ):
            created = self._create_human_draft("Same Second Draft")
            rev0 = created["revision"]
            st1, res1 = self.router.handle_patch(
                f"/api/models/{created['modelId']}/metadata",
                {
                    "name": "Same Second Draft",
                    "description": created["description"],
                    "tags": [],
                    "expectedRevision": rev0,
                },
            )
        self.assertEqual(st1, HTTPStatus.OK, res1)
        self.assertNotEqual(res1["revision"], rev0)
        # Reusing rev0 immediately after is rejected with 409
        st2, res2 = self.router.handle_patch(
            f"/api/models/{created['modelId']}/metadata",
            {
                "name": "Stale Retry",
                "expectedRevision": rev0,
            },
        )
        self.assertEqual(st2, HTTPStatus.CONFLICT, res2)


if __name__ == "__main__":
    unittest.main()
