"""Read-only inventory verification tests for ANAT-224E.1.

Confirms the documented packaged `human` model configuration inventory,
AST-parsed derived-metric parameter dependencies, profile station ordering,
and CompositionEngine data-fingerprint sensitivity without modifying any
model definitions, caches, or baseline fixtures.
"""

from __future__ import annotations

import copy
import unittest
from pathlib import Path

from python_backend.models.composition import CompositionEngine
from python_backend.models.loader import load_model_definition
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.services.parameter_dependencies import _extract_safe_expression_refs

_REPO_ROOT = Path(__file__).resolve().parent.parent.parent
_HUMAN_DIR = _REPO_ROOT / "data" / "models" / "human"


class AnatomicalConfigurationInventoryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.model = load_model_definition(_HUMAN_DIR)
        cls.registry = PluginRegistry()
        cls.registry.register_family(HumanFamilyPlugin())
        cls.engine = CompositionEngine(cls.registry)

    def test_01_human_configuration_section_inventory_counts(self) -> None:
        anatomy = self.model.anatomy
        self.assertEqual(len(anatomy["derivedHeadMetrics"]), 60)
        self.assertEqual(len(anatomy["derivedBodyMetrics"]), 24)
        self.assertEqual(len(anatomy["eyebrows"]), 17)
        self.assertEqual(len(anatomy["eyelashes"]), 10)
        self.assertEqual(len(anatomy["ears"]), 14)
        self.assertEqual(len(anatomy["headSculpt"]), 26)
        self.assertEqual(len(anatomy["bodySculpt"]), 19)

        profiles = self.model.profiles
        self.assertEqual(len(profiles["head"]["stations"]), 15)
        self.assertEqual(int(profiles["head"]["neckJointStationIndex"]), 12)
        self.assertEqual(len(profiles["body"]["torso"]["stations"]), 9)
        self.assertEqual(len(profiles["body"]["arm"]["stations"]), 9)
        self.assertEqual(len(profiles["body"]["leg"]["stations"]), 11)

        materials = self.model.materials
        self.assertEqual(len(materials["finishes"]), 6)
        self.assertEqual(len(materials["skinTones"]), 6)
        self.assertEqual(len(materials["irisColors"]), 6)
        self.assertEqual(len(materials["hairColors"]), 6)
        self.assertEqual(len(materials["lipColors"]), 8)
        self.assertEqual(len(materials["defaults"]), 6)
        self.assertEqual(sorted(materials["mtl"].keys()), ["Eye_Surface", "Hair_Sculpt", "Skin_Sculpt"])

        self.assertEqual(sorted(self.model.resolutions.keys()), ["high", "low", "medium"])
        for tier, segs in self.model.resolutions.items():
            self.assertEqual(len(segs), 9, f"Unexpected segment count in resolution '{tier}'")
            for seg_key, seg_val in segs.items():
                self.assertGreater(seg_val, 0, f"Resolution '{tier}.{seg_key}' must be positive")

    def test_02_ast_derived_metric_dependency_accounting(self) -> None:
        param_ids = set(self.model.parameters.keys())
        self.assertEqual(len(param_ids), 78)

        head_params = set()
        for expr in self.model.anatomy["derivedHeadMetrics"].values():
            refs = _extract_safe_expression_refs(expr)
            self.assertIsNotNone(refs)
            head_params |= (refs or set()) & param_ids

        body_params = set()
        for expr in self.model.anatomy["derivedBodyMetrics"].values():
            refs = _extract_safe_expression_refs(expr)
            self.assertIsNotNone(refs)
            body_params |= (refs or set()) & param_ids

        self.assertEqual(len(head_params), 50)
        self.assertEqual(len(body_params), 22)
        self.assertEqual(sorted(head_params & body_params), ["gender", "shoulderWidth"])

        direct_only = sorted(param_ids - head_params - body_params)
        self.assertEqual(
            direct_only,
            [
                "browAngle",
                "browArch",
                "browLength",
                "browThickness",
                "earPoint",
                "lashCurl",
                "lashDensity",
                "lashLength",
            ],
        )

    def test_03_profile_stations_are_strictly_monotonic_in_unit_interval(self) -> None:
        station_groups = {
            "head": self.model.profiles["head"]["stations"],
            "body.torso": self.model.profiles["body"]["torso"]["stations"],
            "body.arm": self.model.profiles["body"]["arm"]["stations"],
            "body.leg": self.model.profiles["body"]["leg"]["stations"],
        }
        for name, stations in station_groups.items():
            s_vals = [float(st["s"]) for st in stations]
            self.assertAlmostEqual(s_vals[0], 0.0, msg=f"{name} must start at s=0.0")
            self.assertAlmostEqual(s_vals[-1], 1.0, msg=f"{name} must end at s=1.0")
            for idx in range(len(s_vals) - 1):
                self.assertLess(
                    s_vals[idx],
                    s_vals[idx + 1],
                    msg=f"{name} station s values must be strictly ascending at index {idx}",
                )

        neck_idx = int(self.model.profiles["head"]["neckJointStationIndex"])
        self.assertGreaterEqual(neck_idx, 0)
        self.assertLess(neck_idx, len(self.model.profiles["head"]["stations"]))

    def test_04_composition_data_fingerprint_sensitivity_matches_design_contract(self) -> None:
        base_fp = self.engine._data_fingerprint(self.model)

        # Geometry-affecting edits MUST alter _data_fingerprint
        mod_anatomy = copy.deepcopy(self.model)
        mod_anatomy.anatomy["headSculpt"]["nasionDepth"] = 0.045
        self.assertNotEqual(self.engine._data_fingerprint(mod_anatomy), base_fp)

        mod_profiles = copy.deepcopy(self.model)
        mod_profiles.profiles["head"]["yOffset"] = 0.25
        self.assertNotEqual(self.engine._data_fingerprint(mod_profiles), base_fp)

        mod_res = copy.deepcopy(self.model)
        mod_res.resolutions["low"]["radial"] = 72
        self.assertNotEqual(self.engine._data_fingerprint(mod_res), base_fp)

        # Appearance-only palette swatch changes do NOT alter _data_fingerprint
        mod_mat = copy.deepcopy(self.model)
        mod_mat.materials["skinTones"][0]["label"] = "Alabaster"
        self.assertEqual(self.engine._data_fingerprint(mod_mat), base_fp)


if __name__ == "__main__":
    unittest.main()
