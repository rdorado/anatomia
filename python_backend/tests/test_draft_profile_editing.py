"""Automated backend tests for ANAT-224E.4B:
Profile Station Editing, Isolated Preview, and Transactional Save.
"""

from __future__ import annotations

import copy
import hashlib
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from unittest.mock import patch

from python_backend.core.serialization.yaml_loader import load_yaml_file
from python_backend.models.draft_storage import DraftStorage
from python_backend.plugins.human.metrics import (
    clear_graph_cache,
    graph_cache_size_for_model,
)
from python_backend.server import build_default_router

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_PACKAGED_MODELS_DIR = _REPO_ROOT / "data" / "models"


def _dir_sha256_snapshot(directory: Path) -> Dict[str, str]:
    snap: Dict[str, str] = {}
    if not directory.exists():
        return snap
    for p in sorted(directory.rglob("*")):
        if p.is_file():
            snap[str(p.relative_to(directory))] = hashlib.sha256(p.read_bytes()).hexdigest()
    return snap


def _hash_preview_mesh(preview: Dict[str, Any]) -> str:
    h = hashlib.sha256()
    for cid in sorted(preview.get("components", {}).keys()):
        comp = preview["components"][cid]
        for mname in sorted(comp.get("meshes", {}).keys()):
            m = comp["meshes"][mname]
            h.update(cid.encode("utf-8"))
            h.update(mname.encode("utf-8"))
            h.update(str(m.get("positions", "")).encode("utf-8"))
            h.update(str(m.get("indices", "")).encode("utf-8"))
    return h.hexdigest()


class DraftProfileEditingBackendTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self._tmp.name)
        self.router = build_default_router(self.data_dir, _PACKAGED_MODELS_DIR)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _create_human_draft(self, name: str = "Profile Edit Draft") -> Dict[str, Any]:
        st, created = self.router.handle_post("/api/models/human/drafts", {"name": name})
        self.assertEqual(st, 201, created)
        return created

    def _get_detail(self, model_id: str) -> Dict[str, Any]:
        st, detail = self.router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st, 200, detail)
        return detail

    # 1, 2, 3, 4, 5, 7, 23: Valid head, torso, arm, leg, and indexed station edits + order/YAML preservation
    def test_01_valid_head_torso_arm_leg_and_indexed_station_edits_preserve_structure(self) -> None:
        draft = self._create_human_draft("All Four Profiles Draft")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]
        detail0 = self._get_detail(model_id)
        rev0 = detail0["modelRevision"]
        geom_rev0 = detail0["geometryConfigRevision"]

        # Read baseline profiles.yaml for untouched structure comparison
        storage = DraftStorage(self.data_dir)
        orig_dir = storage.resolve_draft_content_dir(storage.resolve_draft_dir(draft_id))
        orig_profiles = load_yaml_file(orig_dir / "profiles.yaml")
        orig_anatomy_bytes = (orig_dir / "anatomy.yaml").read_bytes()

        # Baseline generated geometry hash
        st_g0, gen0 = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True, "values": {}},
        )
        self.assertEqual(st_g0, 200)
        hash_gen0 = _hash_preview_mesh(gen0)

        # Apply valid edits across all 4 profile groups (head, body.torso, body.arm, body.leg)
        changes = {
            "profiles": {
                "head": {
                    "yOffset": 0.24,
                    "stations": {
                        "4": {"rx": 0.78, "faceFlat": 0.22},
                    },
                },
                "body": {
                    "torso": {
                        "chestRatio": 0.26,
                        "stations": {
                            "3": {"rxScale": 1.08},
                        },
                    },
                    "arm": {
                        "wristXRatio": 0.30,
                        "stations": {
                            "2": {"rx": 0.46, "flat": 0.08},
                        },
                    },
                    "leg": {
                        "hipSocketXRatio": 0.52,
                        "stations": {
                            "1": {"rx": 0.70, "rzF": 0.73},
                        },
                    },
                },
            }
        }

        st_save, saved = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": rev0, "changes": changes},
        )
        self.assertEqual(st_save, 200, saved)
        self.assertIs(saved["noOp"], False)
        self.assertNotEqual(saved["modelRevision"], rev0)
        self.assertNotEqual(saved["geometryConfigRevision"], geom_rev0)
        self.assertTrue(saved["validation"]["valid"])

        # Verify committed YAML preserves station counts, ordering, immutable fields, digit structures, & anatomy.yaml
        new_dir = storage.resolve_draft_content_dir(storage.resolve_draft_dir(draft_id))
        new_profiles = load_yaml_file(new_dir / "profiles.yaml")
        self.assertEqual((new_dir / "anatomy.yaml").read_bytes(), orig_anatomy_bytes)

        self.assertEqual(len(new_profiles["head"]["stations"]), 15)
        self.assertEqual(len(new_profiles["body"]["torso"]["stations"]), 9)
        self.assertEqual(len(new_profiles["body"]["arm"]["stations"]), 9)
        self.assertEqual(len(new_profiles["body"]["leg"]["stations"]), 11)

        # Station s ordering & immutable landmarks/tags/digits untouched
        self.assertEqual(
            [s["s"] for s in new_profiles["head"]["stations"]],
            [s["s"] for s in orig_profiles["head"]["stations"]],
        )
        self.assertEqual(new_profiles["head"]["neckJointStationIndex"], 12)
        self.assertEqual(new_profiles["head"]["stations"][4]["y"], "browY")
        self.assertEqual(new_profiles["body"]["arm"]["fingers"], orig_profiles["body"]["arm"]["fingers"])
        self.assertEqual(new_profiles["body"]["leg"]["toes"], orig_profiles["body"]["leg"]["toes"])
        self.assertEqual(new_profiles["body"]["arm"]["stations"][2]["mult"], "bicep")
        self.assertEqual(new_profiles["body"]["leg"]["stations"][1]["mult"], "thigh")

        # Edited values persisted accurately
        self.assertAlmostEqual(float(new_profiles["head"]["yOffset"]), 0.24)
        self.assertAlmostEqual(float(new_profiles["head"]["stations"][4]["rx"]), 0.78)
        self.assertAlmostEqual(float(new_profiles["head"]["stations"][4]["faceFlat"]), 0.22)
        self.assertAlmostEqual(float(new_profiles["body"]["torso"]["chestRatio"]), 0.26)
        self.assertAlmostEqual(float(new_profiles["body"]["torso"]["stations"][3]["rxScale"]), 1.08)
        self.assertAlmostEqual(float(new_profiles["body"]["arm"]["wristXRatio"]), 0.30)
        self.assertAlmostEqual(float(new_profiles["body"]["arm"]["stations"][2]["rx"]), 0.46)
        self.assertAlmostEqual(float(new_profiles["body"]["leg"]["hipSocketXRatio"]), 0.52)
        self.assertAlmostEqual(float(new_profiles["body"]["leg"]["stations"][1]["rx"]), 0.70)

        # Generated geometry reflects the committed profile changes (cache invalidated)
        st_g1, gen1 = self.router.handle_post(
            f"/api/models/{model_id}/generate",
            {"resolution": "low", "includeBody": True, "values": {}},
        )
        self.assertEqual(st_g1, 200)
        self.assertNotEqual(_hash_preview_mesh(gen1), hash_gen0)

    # 6, 8, 9, 10, 11, 12: Reject invalid indices, immutable s/landmarks/tags/digits, invalid radii/bounds/torso ratios
    def test_02_reject_invalid_indices_immutable_fields_bounds_ratios_and_digits(self) -> None:
        draft = self._create_human_draft("Profile Rejections Draft")
        model_id = draft["modelId"]
        detail0 = self._get_detail(model_id)
        rev0 = detail0["modelRevision"]
        geom_rev0 = detail0["geometryConfigRevision"]

        bad_cases: List[Tuple[str, Dict[str, Any], int, str]] = [
            # Invalid station indices (negative, out-of-range, non-integer, leading zero, list replacement)
            ("negative_idx", {"profiles": {"head": {"stations": {"-1": {"rx": 0.5}}}}}, 400, "invalid_station_index"),
            ("oob_idx", {"profiles": {"head": {"stations": {"15": {"rx": 0.5}}}}}, 400, "invalid_station_index"),
            ("alpha_idx", {"profiles": {"head": {"stations": {"four": {"rx": 0.5}}}}}, 400, "invalid_station_index"),
            ("leading_zero_idx", {"profiles": {"head": {"stations": {"04": {"rx": 0.5}}}}}, 400, "invalid_station_index"),
            ("list_replace", {"profiles": {"head": {"stations": [{"s": 0.0, "rx": 0.5}]}}}, 400, "invalid_configuration_patch"),
            # Immutable s, neckJointStationIndex, symbolic landmark, scaleAbs, mult tag, topology digitSegsRatio, digits
            ("immutable_s", {"profiles": {"head": {"stations": {"4": {"s": 0.27}}}}}, 400, "read_only_field"),
            ("immutable_neck_idx", {"profiles": {"head": {"neckJointStationIndex": 11}}}, 400, "read_only_field"),
            ("immutable_y_symbol", {"profiles": {"head": {"stations": {"4": {"y": "eyeY"}}}}}, 400, "read_only_field"),
            ("immutable_zfront_sym", {"profiles": {"head": {"stations": {"8": {"zFront": "other"}}}}}, 400, "read_only_field"),
            ("immutable_scale_abs", {"profiles": {"head": {"stations": {"0": {"scaleAbs": False}}}}}, 400, "read_only_field"),
            ("immutable_arm_mult", {"profiles": {"body": {"arm": {"stations": {"0": {"mult": "hand"}}}}}}, 400, "read_only_field"),
            ("immutable_leg_mult", {"profiles": {"body": {"leg": {"stations": {"0": {"mult": "calf"}}}}}}, 400, "read_only_field"),
            ("immutable_digit_segs", {"profiles": {"body": {"arm": {"digitSegsRatio": 0.6}}}}, 400, "read_only_field"),
            ("immutable_fingers", {"profiles": {"body": {"arm": {"fingers": [[0, 1, 2, 3, 4]]}}}}, 400, "read_only_field"),
            ("immutable_toes", {"profiles": {"body": {"leg": {"toes": [[0, 1, 2]]}}}}, 400, "read_only_field"),
            # Invalid radii, flatness, bounds, divisors, bool, NaN, unknown fields
            ("zero_rx", {"profiles": {"head": {"stations": {"4": {"rx": 0.0}}}}}, 400, "invalid_configuration_patch"),
            ("neg_rx", {"profiles": {"head": {"stations": {"4": {"rx": -0.5}}}}}, 400, "invalid_configuration_patch"),
            ("bad_flat", {"profiles": {"head": {"stations": {"4": {"faceFlat": 0.75}}}}}, 400, "invalid_configuration_patch"),
            ("bad_divisor", {"profiles": {"head": {"jawBaseRefWidth": 0.0}}}, 400, "invalid_configuration_patch"),
            ("bool_val", {"profiles": {"head": {"yOffset": True}}}, 400, "invalid_configuration_patch"),
            ("nan_val", {"profiles": {"head": {"yOffset": float("nan")}}}, 400, "invalid_configuration_patch"),
            ("unknown_field", {"profiles": {"head": {"stations": {"4": {"bogusKey": 1.0}}}}}, 400, "invalid_configuration_patch"),
            ("unknown_section", {"profiles": {"tail": {"scale": 1.0}}}, 400, "invalid_configuration_patch"),
            # Tier B semantic failures: reversed torso ratios & rxMin >= rxMax
            ("reversed_torso_ratio", {"profiles": {"body": {"torso": {"chestRatio": 0.50, "ribsRatio": 0.44}}}}, 400, "configuration_validation_failed"),
            ("equal_torso_ratio", {"profiles": {"body": {"torso": {"chestRatio": 0.44}}}}, 400, "configuration_validation_failed"),
            ("inverted_rx_bounds", {"profiles": {"head": {"stations": {"7": {"rxMin": 0.80, "rxMax": 0.70}}}}}, 400, "configuration_validation_failed"),
        ]

        for label, bad_changes, expected_st, expected_code in bad_cases:
            with self.subTest(case=label):
                st_p, body_p = self.router.handle_post(
                    f"/api/models/{model_id}/configuration/preview",
                    {"expectedModelRevision": rev0, "changes": bad_changes, "requestSeq": 1},
                )
                self.assertEqual(st_p, expected_st, f"preview {label}: {body_p}")
                self.assertEqual(body_p.get("code"), expected_code, f"preview {label}: {body_p}")

                st_s, body_s = self.router.handle_patch(
                    f"/api/models/{model_id}/configuration",
                    {"expectedModelRevision": rev0, "changes": bad_changes},
                )
                self.assertEqual(st_s, expected_st, f"save {label}: {body_s}")
                self.assertEqual(body_s.get("code"), expected_code, f"save {label}: {body_s}")

        # Draft revisions untouched after all rejections
        after = self._get_detail(model_id)
        self.assertEqual(after["modelRevision"], rev0)
        self.assertEqual(after["geometryConfigRevision"], geom_rev0)

    # 13, 14, 15: Broken neck seam blocked with 422; mild seam drift warns but allows preview & save
    def test_03_attachment_seam_blocking_422_and_warning_allowance(self) -> None:
        draft = self._create_human_draft("Seam Validation Draft")
        model_id = draft["modelId"]
        detail0 = self._get_detail(model_id)
        rev0 = detail0["modelRevision"]

        # A. Blocking seam failure: extreme neckScale = 0.42 -> rxRatio = 0.42 (< 0.50 blocking threshold)
        blocking_changes = {
            "profiles": {
                "body": {
                    "torso": {
                        "stations": {
                            "0": {"neckScale": 0.42},
                        }
                    }
                }
            }
        }
        st_bp, body_bp = self.router.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {"expectedModelRevision": rev0, "changes": blocking_changes, "requestSeq": 1},
        )
        self.assertEqual(st_bp, 422, body_bp)
        self.assertEqual(body_bp.get("code"), "geometry_validation_failed")
        self.assertIsNone(body_bp.get("preview"))
        self.assertIn(
            "neck_seam_radius_mismatch",
            [e["code"] for e in body_bp["validation"]["errors"]],
        )

        st_bs, body_bs = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": rev0, "changes": blocking_changes},
        )
        self.assertEqual(st_bs, 422, body_bs)
        self.assertEqual(body_bs.get("code"), "geometry_validation_failed")
        self.assertEqual(self._get_detail(model_id)["modelRevision"], rev0)

        # B. Blocking detached head/body seam: fullBodyTrimS = 0.55 trims bust far above torso top
        detach_changes = {"profiles": {"head": {"fullBodyTrimS": 0.55}}}
        st_dp, body_dp = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": rev0, "changes": detach_changes},
        )
        self.assertEqual(st_dp, 422, body_dp)
        self.assertIn(
            "detached_head_body_seam",
            [e["code"] for e in body_dp["validation"]["errors"]],
        )

        # C. Mild seam warning: neckScale = 0.72 -> rxRatio = 0.72 (warning < 0.80, still >= 0.50 blocking limit)
        warn_changes = {
            "profiles": {
                "body": {
                    "torso": {
                        "stations": {
                            "0": {"neckScale": 0.72},
                        }
                    }
                }
            }
        }
        st_wp, body_wp = self.router.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {"expectedModelRevision": rev0, "changes": warn_changes, "requestSeq": 2},
        )
        self.assertEqual(st_wp, 200, body_wp)
        self.assertTrue(body_wp["valid"])
        self.assertIn(
            "neck_seam_radius_drift",
            [w["code"] for w in body_wp["validation"]["warnings"]],
        )

        # Warning allows save while surfacing the warning cleanly
        st_ws, body_ws = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {"expectedModelRevision": rev0, "changes": warn_changes},
        )
        self.assertEqual(st_ws, 200, body_ws)
        self.assertIn(
            "neck_seam_radius_drift",
            [w["code"] for w in body_ws["validation"]["warnings"]],
        )

    # 16: Preview zero disk writes, zero shared LRU & _GRAPH_CACHE pollution
    def test_04_profile_preview_zero_disk_and_cache_pollution(self) -> None:
        draft = self._create_human_draft("Preview Isolation Draft")
        model_id = draft["modelId"]
        detail0 = self._get_detail(model_id)
        rev0 = detail0["modelRevision"]

        clear_graph_cache()
        self.router.generation._engine.clear_cache()
        disk_before = _dir_sha256_snapshot(self.data_dir)
        packaged_before = _dir_sha256_snapshot(_PACKAGED_MODELS_DIR / "human")

        st_p, prev = self.router.handle_post(
            f"/api/models/{model_id}/configuration/preview",
            {
                "expectedModelRevision": rev0,
                "changes": {"profiles": {"head": {"stations": {"4": {"rx": 0.85}}}}},
                "requestSeq": 7,
            },
        )
        self.assertEqual(st_p, 200, prev)
        self.assertTrue(prev["readOnlyPreview"])
        self.assertEqual(prev["requestSeq"], 7)
        self.assertNotEqual(prev["baseGeometryConfigRevision"], prev["candidateGeometryConfigRevision"])

        self.assertEqual(_dir_sha256_snapshot(self.data_dir), disk_before)
        self.assertEqual(_dir_sha256_snapshot(_PACKAGED_MODELS_DIR / "human"), packaged_before)
        self.assertEqual(len(self.router.generation._engine._cache), 0)
        self.assertEqual(graph_cache_size_for_model(model_id), 0)

    # 17, 18, 19, 20, 21, 22, 24: Rollback, 409 conflict, concurrent race, no-op, cold restart, packaged protection
    def test_05_rollback_conflict_concurrency_noop_restart_and_packaged_protection(self) -> None:
        draft = self._create_human_draft("Transaction & Concurrency Draft")
        model_id = draft["modelId"]
        draft_id = draft["draftId"]
        detail0 = self._get_detail(model_id)
        rev0 = detail0["modelRevision"]
        geom_rev0 = detail0["geometryConfigRevision"]

        # Packaged model protection (403)
        st_pkg, body_pkg = self.router.handle_patch(
            "/api/models/human/configuration",
            {
                "expectedModelRevision": rev0,
                "changes": {"profiles": {"head": {"yOffset": 0.25}}},
            },
        )
        self.assertEqual(st_pkg, 403, body_pkg)

        # No-op edit (identical value) avoids new snapshot & keeps revisions intact
        st_noop, body_noop = self.router.handle_patch(
            f"/api/models/{model_id}/configuration",
            {
                "expectedModelRevision": rev0,
                "changes": {"profiles": {"head": {"yOffset": 0.20}}},
            },
        )
        self.assertEqual(st_noop, 200, body_noop)
        self.assertIs(body_noop["noOp"], True)
        self.assertEqual(body_noop["modelRevision"], rev0)
        self.assertEqual(body_noop["geometryConfigRevision"], geom_rev0)

        # Rollback on simulated write failure leaves disk & revisions untouched
        disk_before_fail = _dir_sha256_snapshot(self.data_dir / "models" / "drafts" / draft_id)
        with patch.object(
            self.router.drafts._draft_storage,
            "commit_draft_snapshot",
            side_effect=OSError("Simulated disk full"),
        ):
            st_fail, _ = self.router.handle_patch(
                f"/api/models/{model_id}/configuration",
                {
                    "expectedModelRevision": rev0,
                    "changes": {"profiles": {"head": {"yOffset": 0.25}}},
                },
            )
            self.assertEqual(st_fail, 500)
        self.assertEqual(
            _dir_sha256_snapshot(self.data_dir / "models" / "drafts" / draft_id),
            disk_before_fail,
        )
        self.assertEqual(self._get_detail(model_id)["modelRevision"], rev0)

        # Concurrent competing profile edits: exactly one succeeds (200), one gets 409 revision_conflict
        results: List[Tuple[int, Dict[str, Any]]] = []
        barrier = threading.Barrier(2)

        def _worker(rx_val: float) -> None:
            barrier.wait()
            res = self.router.handle_patch(
                f"/api/models/{model_id}/configuration",
                {
                    "expectedModelRevision": rev0,
                    "changes": {"profiles": {"head": {"stations": {"4": {"rx": rx_val}}}}},
                },
            )
            results.append(res)

        t1 = threading.Thread(target=_worker, args=(0.81,))
        t2 = threading.Thread(target=_worker, args=(0.84,))
        t1.start()
        t2.start()
        t1.join(timeout=30)
        t2.join(timeout=30)

        statuses = sorted(r[0] for r in results)
        self.assertEqual(statuses, [200, 409], results)
        winner = next(r[1] for r in results if r[0] == 200)
        loser = next(r[1] for r in results if r[0] == 409)
        self.assertEqual(loser.get("code"), "revision_conflict")
        self.assertEqual(loser.get("currentModelRevision"), winner["modelRevision"])
        self.assertIsNotNone(loser.get("currentConfigurationSchema"))

        # Cold restart persistence (fresh router reading same ANATOMIA_DATA_DIR)
        fresh_router = build_default_router(self.data_dir, _PACKAGED_MODELS_DIR)
        st_fresh, fresh_detail = fresh_router.handle_get(f"/api/models/{model_id}")
        self.assertEqual(st_fresh, 200)
        self.assertEqual(fresh_detail["modelRevision"], winner["modelRevision"])
        self.assertEqual(fresh_detail["geometryConfigRevision"], winner["geometryConfigRevision"])
        head_sec = next(
            s for s in fresh_detail["configurationSchema"]["sections"] if s["id"] == "profiles.head"
        )
        rx_field = next(f for f in head_sec["fields"] if f["path"] == "profiles.head.stations.4.rx")
        self.assertIn(round(float(rx_field["value"]), 2), (0.81, 0.84))


if __name__ == "__main__":
    unittest.main()
