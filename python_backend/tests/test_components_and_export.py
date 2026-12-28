"""Component integration, legacy-equivalence, alignment, and OBJ/MTL export tests."""

from __future__ import annotations

import hashlib
import math
import tempfile
import unittest
from pathlib import Path
from typing import Dict, List

from python_backend.body_generator import build_character_body
from python_backend.face_generator import build_head_bust
from python_backend.models.attachments import make_neck_base_attachment
from python_backend.models.base import GenerationOptions
from python_backend.models.composition import CompositionEngine
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.params import BUILT_IN_PRESETS, DEFAULT_BODY_PARAMS, DEFAULT_FACE_PARAMS
from python_backend.plugins.human.body import HumanBodyPlugin
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.services.generation_service import GenerationService, sanitize_filename

ROOT = Path(__file__).resolve().parent.parent.parent
MODELS_DIR = ROOT / "data" / "models"


def _sha256(arr: object) -> str:
    return hashlib.sha256(arr.tobytes()).hexdigest()  # type: ignore[attr-defined]


def _parse_and_validate_obj(obj_text: str) -> Dict[str, object]:
    v_count = 0
    vt_count = 0
    vn_count = 0
    f_count = 0
    objects: List[str] = []
    materials: List[str] = []
    mtllib: List[str] = []

    for line in obj_text.splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        cmd = parts[0]
        if cmd == "v":
            if len(parts) != 4:
                raise AssertionError(f"Malformed vertex line: {line}")
            for tok in parts[1:]:
                if not math.isfinite(float(tok)):
                    raise AssertionError(f"Non-finite vertex coord: {line}")
            v_count += 1
        elif cmd == "vt":
            if len(parts) != 3:
                raise AssertionError(f"Malformed UV line: {line}")
            for tok in parts[1:]:
                if not math.isfinite(float(tok)):
                    raise AssertionError(f"Non-finite UV coord: {line}")
            vt_count += 1
        elif cmd == "vn":
            if len(parts) != 4:
                raise AssertionError(f"Malformed normal line: {line}")
            for tok in parts[1:]:
                if not math.isfinite(float(tok)):
                    raise AssertionError(f"Non-finite normal coord: {line}")
            vn_count += 1
        elif cmd == "o":
            objects.append(parts[1])
        elif cmd == "usemtl":
            materials.append(parts[1])
        elif cmd == "mtllib":
            mtllib.append(parts[1])
        elif cmd == "f":
            if len(parts) != 4:
                raise AssertionError(f"Expected triangulated face, got: {line}")
            for vert_tok in parts[1:]:
                idx_parts = vert_tok.split("/")
                vi = int(idx_parts[0])
                if not (1 <= vi <= v_count):
                    raise AssertionError(f"Vertex index out of bounds ({vi} vs {v_count}): {line}")
                if len(idx_parts) >= 2 and idx_parts[1]:
                    ti = int(idx_parts[1])
                    if not (1 <= ti <= vt_count):
                        raise AssertionError(f"UV index out of bounds ({ti} vs {vt_count}): {line}")
                if len(idx_parts) >= 3 and idx_parts[2]:
                    ni = int(idx_parts[2])
                    if not (1 <= ni <= vn_count):
                        raise AssertionError(f"Normal index out of bounds ({ni} vs {vn_count}): {line}")
            f_count += 1

    return {
        "vertices": v_count,
        "uvs": vt_count,
        "normals": vn_count,
        "triangles": f_count,
        "objects": objects,
        "materials": materials,
        "mtllib": mtllib,
    }


class ComponentIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.loader = ModelLoader(MODELS_DIR)
        cls.model = cls.loader.load("human")
        cls.registry = PluginRegistry()
        cls.registry.register_family(HumanFamilyPlugin())
        cls.engine = CompositionEngine(cls.registry)
        cls.gen_svc = GenerationService(cls.registry, cls.engine)

    def test_legacy_equivalence_extra_presets_and_lip_tint(self) -> None:
        preset_map = {p["id"]: p for p in BUILT_IN_PRESETS}
        for preset_id, res, skin, lip, lip_int in [
            ("balanced", "low", "#e9c8b4", "#912328", 0.85),
            ("athletic", "low", "#c8926d", "#b66c65", 0.5),
            ("editorial", "low", "#734730", "#5a2434", 0.9),
        ]:
            p = preset_map[preset_id]
            face = dict(p["face"])
            body = dict(p["body"])
            legacy_head = build_head_bust(
                params=face,
                resolution=res,
                trim_for_full_body=True,
                lip_color_hex=lip,
                lip_intensity=lip_int,
                skin_tone_hex=skin,
            )
            legacy_body = build_character_body(face, body, legacy_head.neck_joint, res)

            opts = GenerationOptions(
                resolution=res,
                enabled_components=("head", "body"),
                include_body=True,
                skin_tone_hex=skin,
                lip_color_hex=lip,
                lip_intensity=lip_int,
            )
            out = self.engine.generate(self.model, {**face, **body}, opts, use_cache=False)
            self.assertEqual(
                _sha256(out.components["head"].meshes["bust"].positions),
                _sha256(legacy_head.bust.positions),
                preset_id,
            )
            self.assertEqual(
                _sha256(out.components["head"].meshes["bust"].colors),
                _sha256(legacy_head.bust.colors),
                f"{preset_id}.colors",
            )
            self.assertEqual(
                _sha256(out.components["body"].meshes["torso"].positions),
                _sha256(legacy_body.torso.positions),
                f"{preset_id}.torso",
            )

    def test_body_plugin_standalone_with_synthetic_attachment_and_alignment(self) -> None:
        # Pipeline rejects body-only without upstream head attachment? CompositionEngine auto-resolves head dependency.
        opts_body_req = GenerationOptions(resolution="low", enabled_components=("body",), include_body=True)
        assembly = self.engine.generate(self.model, self.model.default_values(), opts_body_req, use_cache=False)
        self.assertIn("head", assembly.components)
        self.assertIn("body", assembly.components)
        self.assertIn("neck_base", assembly.attachments)

        neck_att = assembly.attachments["neck_base"]
        body_top = assembly.components["body"].metadata["topY"]
        # Torso top connects tightly near neck_base attachment Y coordinate
        self.assertLess(abs(body_top - neck_att.position[1]), 0.25)

        # Direct HumanBodyPlugin invocation works with a neutral synthetic AttachmentPoint
        synthetic_neck = make_neck_base_attachment(
            y=neck_att.position[1],
            rx=neck_att.dimensions["rx"],
            rz_front=neck_att.dimensions["rzFront"],
            rz_back=neck_att.dimensions["rzBack"],
            z_center=neck_att.position[2],
        )
        body_plugin = HumanBodyPlugin()
        direct = body_plugin.generate(
            self.model,
            {**DEFAULT_FACE_PARAMS, **DEFAULT_BODY_PARAMS},
            GenerationOptions(resolution="low", enabled_components=("body",), include_body=True),
            {"neck_base": synthetic_neck},
        )
        self.assertEqual(
            _sha256(direct.meshes["torso"].positions),
            _sha256(assembly.components["body"].meshes["torso"].positions),
        )

        # Direct invocation without neck_base raises KeyError (CompositionEngine raises AttachmentError)
        with self.assertRaises(KeyError):
            body_plugin.generate(
                self.model,
                {**DEFAULT_FACE_PARAMS, **DEFAULT_BODY_PARAMS},
                GenerationOptions(resolution="low", enabled_components=("body",), include_body=True),
                {},
            )

    def test_lru_cache_eviction(self) -> None:
        small_engine = CompositionEngine(self.registry, max_cache_entries=2)
        base = self.model.default_values()
        opts = GenerationOptions(resolution="low", enabled_components=("head",), include_body=False)

        for val in (0.0, 0.2, 0.4):
            p = dict(base)
            p["noseWidth"] = val
            small_engine.generate(self.model, p, opts, use_cache=True)

        # First entry (0.0) should have been evicted after inserting 0.2 and 0.4
        r = small_engine.generate(self.model, base, opts, use_cache=True)
        self.assertEqual(r.cache_misses, ["head"])

    def test_obj_and_mtl_export_structural_validity(self) -> None:
        self.assertEqual(sanitize_filename("Hero Character!!.OBJ"), "hero-character.obj")
        self.assertEqual(sanitize_filename("   "), "anatomia-character.obj")

        full = self.gen_svc.export_obj(
            self.model,
            {
                "resolution": "low",
                "includeBody": True,
                "includeEars": True,
                "includeEyes": True,
                "includeBrows": True,
                "includeLashes": True,
                "includeMtl": True,
                "filename": "Hero Test!.obj",
            },
        )
        self.assertEqual(full["filename"], "hero-test.obj")
        self.assertEqual(full["mtlFilename"], "hero-test.mtl")
        parsed = _parse_and_validate_obj(full["objContent"])
        self.assertEqual(parsed["vertices"], full["vertexCount"])
        self.assertEqual(parsed["triangles"], full["triangleCount"])
        self.assertEqual(parsed["mtllib"], ["hero-test.mtl"])
        for expected_obj in ("Head_Neck", "Ear_Left", "Ear_Right", "Eye_Left", "Eye_Right", "Eyebrow_Left", "Eyebrow_Right", "Eyelash_Left", "Eyelash_Right", "Torso", "Arm_Left", "Arm_Right", "Leg_Left", "Leg_Right"):
            self.assertIn(expected_obj, parsed["objects"])
        for mat in set(parsed["materials"]):  # type: ignore[arg-type]
            self.assertIn(f"newmtl {mat}", full["mtlContent"])

        minimal = self.gen_svc.export_obj(
            self.model,
            {
                "resolution": "low",
                "includeBody": False,
                "includeEars": False,
                "includeEyes": False,
                "includeBrows": False,
                "includeLashes": False,
                "includeMtl": False,
            },
        )
        self.assertIsNone(minimal["mtlFilename"])
        self.assertIsNone(minimal["mtlContent"])
        min_parsed = _parse_and_validate_obj(minimal["objContent"])
        self.assertEqual(min_parsed["objects"], ["Head_Bust"])


if __name__ == "__main__":
    unittest.main()
