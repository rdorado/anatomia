"""Generation, randomization, export stats, and Wavefront OBJ export service."""

from __future__ import annotations

import math
import re
from typing import Any, Dict, List, Optional, Tuple

from ..core.mesh import MeshData, build_uv_sphere
from ..models.base import GenerationOptions
from ..models.composition import AssemblyResult, CompositionEngine
from ..models.registry import PluginRegistry
from ..schemas.model_schema import ModelDefinition

_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_SAFE_NAME_RE = re.compile(r"[^a-zA-Z0-9_-]+")


def sanitize_hex_color(raw: Any, fallback: str) -> str:
    if isinstance(raw, str) and _HEX_COLOR_RE.match(raw.strip()):
        return raw.strip().lower()
    return fallback


def sanitize_resolution(model: ModelDefinition, raw: Any) -> str:
    if isinstance(raw, str) and raw in model.resolutions:
        return raw
    if "medium" in model.resolutions:
        return "medium"
    return next(iter(model.resolutions.keys()))


def sanitize_filename(raw_name: str, default: str = "anatomia-character") -> str:
    base = re.sub(r"\.obj$", "", (raw_name or "").strip(), flags=re.IGNORECASE)
    cleaned = _SAFE_NAME_RE.sub("-", base).strip("-").lower()
    return f"{cleaned or default}.obj"


def _gender_label(g: float) -> str:
    if g < -0.55:
        return "Feminine"
    if g < -0.2:
        return "Soft Feminine"
    if g <= 0.2:
        return "Androgynous"
    if g <= 0.55:
        return "Soft Masculine"
    return "Masculine"


def _append_geometry_to_obj(
    lines: List[str],
    name: str,
    mesh: MeshData,
    vertex_offset: int,
    uv_offset: int,
    normal_offset: int,
    material_name: Optional[str] = None,
) -> Tuple[int, int, int, int]:
    lines.append(f"o {name}")
    lines.append(f"g {name}")
    if material_name:
        lines.append(f"usemtl {material_name}")

    pos = mesh.positions
    uv = mesh.uvs
    norm = mesh.normals
    idx = mesh.indices

    v_count = len(pos) // 3
    for i in range(0, len(pos), 3):
        lines.append(f"v {pos[i]:.5f} {pos[i + 1]:.5f} {pos[i + 2]:.5f}")

    uv_count = len(uv) // 2 if uv else 0
    if uv_count:
        for i in range(0, len(uv), 2):
            lines.append(f"vt {uv[i]:.5f} {uv[i + 1]:.5f}")

    n_count = len(norm) // 3 if norm else 0
    if n_count:
        for i in range(0, len(norm), 3):
            lines.append(f"vn {norm[i]:.5f} {norm[i + 1]:.5f} {norm[i + 2]:.5f}")

    has_uv = uv_count > 0
    has_n = n_count > 0
    tri_count = 0
    if has_uv and has_n:
        for i in range(0, len(idx), 3):
            a, b, c = idx[i], idx[i + 1], idx[i + 2]
            lines.append(
                f"f {a + vertex_offset}/{a + uv_offset}/{a + normal_offset} "
                f"{b + vertex_offset}/{b + uv_offset}/{b + normal_offset} "
                f"{c + vertex_offset}/{c + uv_offset}/{c + normal_offset}"
            )
            tri_count += 1
    elif has_uv:
        for i in range(0, len(idx), 3):
            a, b, c = idx[i], idx[i + 1], idx[i + 2]
            lines.append(
                f"f {a + vertex_offset}/{a + uv_offset} "
                f"{b + vertex_offset}/{b + uv_offset} "
                f"{c + vertex_offset}/{c + uv_offset}"
            )
            tri_count += 1
    elif has_n:
        for i in range(0, len(idx), 3):
            a, b, c = idx[i], idx[i + 1], idx[i + 2]
            lines.append(
                f"f {a + vertex_offset}//{a + normal_offset} "
                f"{b + vertex_offset}//{b + normal_offset} "
                f"{c + vertex_offset}//{c + normal_offset}"
            )
            tri_count += 1
    else:
        for i in range(0, len(idx), 3):
            a, b, c = idx[i], idx[i + 1], idx[i + 2]
            lines.append(f"f {a + vertex_offset} {b + vertex_offset} {c + vertex_offset}")
            tri_count += 1

    lines.append("")
    return v_count, uv_count, n_count, tri_count


def _format_mtl(model: ModelDefinition, used_materials: List[str]) -> str:
    mtl_defs = model.materials.get("mtl", {})
    lines = ["# Anatomia Material Library"]
    for mat_name in used_materials:
        spec = mtl_defs.get(mat_name)
        if not isinstance(spec, dict):
            continue
        lines.append(f"newmtl {mat_name}")
        for key in ("Ka", "Kd", "Ks"):
            vals = spec.get(key)
            if isinstance(vals, list) and len(vals) == 3:
                lines.append(f"{key} {float(vals[0]):.2f} {float(vals[1]):.2f} {float(vals[2]):.2f}")
        if "Ns" in spec:
            lines.append(f"Ns {float(spec['Ns']):.1f}")
        if "d" in spec:
            lines.append(f"d {float(spec['d']):.1f}")
        if "illum" in spec:
            lines.append(f"illum {int(spec['illum'])}")
        lines.append("")
    return "\n".join(lines)


class GenerationService:
    """Orchestrates CompositionEngine, family plugin randomization, stats, and OBJ export."""

    def __init__(self, registry: PluginRegistry, engine: CompositionEngine) -> None:
        self._registry = registry
        self._engine = engine

    def _merge_request_values(self, model: ModelDefinition, body: Dict[str, Any]) -> Dict[str, Any]:
        raw: Dict[str, Any] = {}
        if isinstance(body.get("face"), dict):
            raw.update(body["face"])
        if isinstance(body.get("body"), dict):
            raw.update(body["body"])
        if isinstance(body.get("values"), dict):
            raw.update(body["values"])
        return model.sanitize_values(raw)

    def _resolve_components(self, model: ModelDefinition, body: Dict[str, Any]) -> Tuple[Tuple[str, ...], bool]:
        req = body.get("components")
        if isinstance(req, list) and req:
            requested_ids = [str(cid) for cid in req]
            unknown = [cid for cid in requested_ids if cid not in model.components]
            if unknown:
                raise ValueError(
                    f"Unknown component ID(s) for model '{model.model_id}': {', '.join(unknown)}"
                )
            enabled = tuple(dict.fromkeys(requested_ids))
            return enabled, "body" in enabled
        include_body = bool(body.get("includeBody", False))
        if include_body and "body" in model.components:
            return tuple(model.components.keys()), True
        default_comps = tuple(cid for cid, spec in model.components.items() if spec.default_enabled)
        return default_comps or (next(iter(model.components.keys())),), include_body

    def _build_options(self, model: ModelDefinition, body: Dict[str, Any]) -> GenerationOptions:
        mat_defaults = model.materials.get("defaults", {})
        resolution = sanitize_resolution(model, body.get("resolution"))
        enabled_components, include_body = self._resolve_components(model, body)
        raw_lip_int = body.get("lipIntensity", mat_defaults.get("lipIntensity", 0.72))
        lip_intensity = (
            float(raw_lip_int)
            if isinstance(raw_lip_int, (int, float)) and not isinstance(raw_lip_int, bool)
            else float(mat_defaults.get("lipIntensity", 0.72))
        )
        return GenerationOptions(
            resolution=resolution,
            enabled_components=enabled_components,
            include_body=include_body,
            skin_tone_hex=sanitize_hex_color(body.get("skinTone"), str(mat_defaults.get("skinTone", "#dfae8e"))),
            lip_color_hex=sanitize_hex_color(body.get("lipColor"), str(mat_defaults.get("lipColor", "#b66c65"))),
            lip_intensity=lip_intensity,
        )

    def generate(self, model: ModelDefinition, body: Dict[str, Any], use_cache: bool = True) -> Dict[str, Any]:
        values = self._merge_request_values(model, body)
        options = self._build_options(model, body)
        assembly: AssemblyResult = self._engine.generate(model, values, options, use_cache=use_cache)

        components_payload: Dict[str, Any] = {}
        for cid, comp_out in assembly.components.items():
            components_payload[cid] = {
                "meshes": {name: mesh.to_payload() for name, mesh in comp_out.meshes.items()},
                "attachments": {name: att.to_json() for name, att in comp_out.attachments.items()},
                "metadata": comp_out.metadata,
                "vertexCount": comp_out.vertex_count,
                "triangleCount": comp_out.triangle_count,
            }

        response: Dict[str, Any] = {
            "modelId": assembly.model_id,
            "modelVersion": assembly.model_version,
            "resolution": assembly.resolution,
            "includeBody": options.include_body,
            "components": components_payload,
            "attachments": {name: att.to_json() for name, att in assembly.attachments.items()},
            "cacheHits": assembly.cache_hits,
            "cacheMisses": assembly.cache_misses,
            "vertexCount": assembly.vertex_count,
            "triangleCount": assembly.triangle_count,
            "groundY": assembly.ground_y,
            "generationMs": assembly.generation_ms,
        }

        # Backwards-compatible top-level `head` / `body` structure for existing viewport/API callers
        if "head" in assembly.components:
            head_out = assembly.components["head"]
            head_payload: Dict[str, Any] = {
                name: mesh.to_payload() for name, mesh in head_out.meshes.items()
            }
            head_payload.update(head_out.metadata)
            response["head"] = head_payload

        if "body" in assembly.components:
            body_out = assembly.components["body"]
            body_payload: Dict[str, Any] = {
                name: mesh.to_payload() for name, mesh in body_out.meshes.items()
            }
            body_payload.update(body_out.metadata)
            response["body"] = body_payload

        return response

    def randomize(self, model: ModelDefinition, body: Dict[str, Any]) -> Dict[str, Any]:
        family = self._registry.get_family(model.family)
        current: Dict[str, Any] = {}
        if isinstance(body.get("currentValues"), dict):
            current.update(body["currentValues"])
        raw_gender = body.get("currentGender")
        if isinstance(raw_gender, (int, float)) and not isinstance(raw_gender, bool):
            current["gender"] = float(raw_gender)
        values = family.randomize_parameters(model, current if current else None)
        face = {
            pid: float(values[pid])
            for pid, pdef in model.parameters.items()
            if pdef.group == "face" and pdef.type in ("float", "integer")
        }
        body_params = {
            pid: float(values[pid])
            for pid, pdef in model.parameters.items()
            if pdef.group == "body" and pdef.type in ("float", "integer")
        }
        return {"modelId": model.model_id, "values": values, "face": face, "body": body_params}

    def estimate_stats(self, model: ModelDefinition, body: Dict[str, Any]) -> Dict[str, Any]:
        family = self._registry.get_family(model.family)
        resolution = sanitize_resolution(model, body.get("resolution"))
        include_flags: Dict[str, Any] = {
            "includeBody": bool(body.get("includeBody", False)),
            "includeEars": bool(body.get("includeEars", True)),
            "includeEyes": bool(body.get("includeEyes", True)),
            "includeBrows": bool(body.get("includeBrows", True)),
            "includeLashes": bool(body.get("includeLashes", True)),
        }
        if isinstance(body.get("components"), list):
            include_flags["components"] = [str(cid) for cid in body["components"]]
        try:
            return family.estimate_export_stats(model, resolution, include_flags)
        except NotImplementedError:
            values = self._merge_request_values(model, body)
            options = self._build_options(model, body)
            assembly = self._engine.generate(model, values, options, use_cache=True)
            approx_mb = round((assembly.vertex_count * 72 + assembly.triangle_count * 36) / (1024.0 * 1024.0), 2)
            return {
                "vertices": assembly.vertex_count,
                "triangles": assembly.triangle_count,
                "approxMB": max(0.01, approx_mb) if assembly.vertex_count > 0 else 0.0,
            }

    def export_obj(self, model: ModelDefinition, body: Dict[str, Any]) -> Dict[str, Any]:
        if model.capabilities.get("exportObj") is False:
            raise ValueError(f"Model '{model.model_id}' does not support OBJ export")

        values = self._merge_request_values(model, body)
        options = self._build_options(model, body)
        include_body = options.include_body
        include_ears = bool(body.get("includeEars", True))
        include_eyes = bool(body.get("includeEyes", True))
        include_brows = bool(body.get("includeBrows", True))
        include_lashes = bool(body.get("includeLashes", True))
        supports_mtl = model.capabilities.get("exportMtl") is not False
        include_mtl = bool(body.get("includeMtl", False)) and supports_mtl
        default_base = f"{model.model_id}-character" if model.family == "human" else model.model_id
        filename = body.get("filename") if isinstance(body.get("filename"), str) else f"{default_base}.obj"
        obj_name = sanitize_filename(filename, default=default_base)
        base_name = obj_name[:-4]

        assembly = self._engine.generate(model, values, options, use_cache=True)
        segs = model.resolutions[options.resolution]
        is_human_layout = "head" in assembly.components or model.family == "human"

        if is_human_layout:
            lines: List[str] = [
                f"# Anatomia 3D {'Character' if include_body else 'Face'} Mesh Generator",
                f"# Model: {model.model_id} v{model.model_version}",
            ]
            if "gender" in values and isinstance(values["gender"], (int, float)):
                g = float(values["gender"])
                lines.append(f"# Gender profile: {_gender_label(g)} ({g:.2f})")
            scope_line = f"# Scope: {'full-character' if include_body else 'head-bust'}"
        else:
            lines = [
                "# Anatomia 3D Model Mesh Generator",
                f"# Model: {model.model_id} v{model.model_version}",
            ]
            scope_line = f"# Scope: components ({', '.join(assembly.components.keys())})"

        lines.extend(
            [
                scope_line,
                f"# Resolution: {options.resolution}",
                f"# Units: {model.coordinate_system.units} ({model.coordinate_system.up_axis}-up, facing {model.coordinate_system.forward_axis})",
                "",
            ]
        )

        if include_mtl:
            lines.append(f"mtllib {base_name}.mtl")
            lines.append("")

        v_off = 1
        uv_off = 1
        n_off = 1
        total_verts = 0
        total_tris = 0
        used_materials: List[str] = []

        def append_part(name: str, mesh: MeshData, mat: Optional[str] = None) -> None:
            nonlocal v_off, uv_off, n_off, total_verts, total_tris
            if mat and mat not in used_materials:
                used_materials.append(mat)
            vc, uvc, nc, tc = _append_geometry_to_obj(
                lines, name, mesh, v_off, uv_off, n_off, mat if include_mtl else None
            )
            v_off += vc
            uv_off += uvc
            n_off += nc
            total_verts += vc
            total_tris += tc

        if "head" in assembly.components:
            head_out = assembly.components["head"]
            if "bust" in head_out.meshes:
                append_part("Head_Neck" if include_body else "Head_Bust", head_out.meshes["bust"], "Skin_Sculpt")
            if include_ears:
                if "leftEar" in head_out.meshes:
                    append_part("Ear_Left", head_out.meshes["leftEar"], "Skin_Sculpt")
                if "rightEar" in head_out.meshes:
                    append_part("Ear_Right", head_out.meshes["rightEar"], "Skin_Sculpt")
            if include_eyes and "leftEye" in head_out.metadata and "rightEye" in head_out.metadata:
                eye_segs = segs.get("eyeSegs", 24)
                le = head_out.metadata["leftEye"]
                re_data = head_out.metadata["rightEye"]
                append_part(
                    "Eye_Left",
                    build_uv_sphere(float(le["radius"]), eye_segs, eye_segs, tuple(le["position"]), -math.pi * 0.5),
                    "Eye_Surface",
                )
                append_part(
                    "Eye_Right",
                    build_uv_sphere(float(re_data["radius"]), eye_segs, eye_segs, tuple(re_data["position"]), -math.pi * 0.5),
                    "Eye_Surface",
                )
            if include_brows:
                if "leftBrow" in head_out.meshes:
                    append_part("Eyebrow_Left", head_out.meshes["leftBrow"], "Hair_Sculpt")
                if "rightBrow" in head_out.meshes:
                    append_part("Eyebrow_Right", head_out.meshes["rightBrow"], "Hair_Sculpt")
            if include_lashes:
                if "leftLash" in head_out.meshes:
                    append_part("Eyelash_Left", head_out.meshes["leftLash"], "Hair_Sculpt")
                if "rightLash" in head_out.meshes:
                    append_part("Eyelash_Right", head_out.meshes["rightLash"], "Hair_Sculpt")

        if "body" in assembly.components:
            body_out = assembly.components["body"]
            part_map = [
                ("torso", "Torso"),
                ("leftArm", "Arm_Left"),
                ("rightArm", "Arm_Right"),
                ("leftLeg", "Leg_Left"),
                ("rightLeg", "Leg_Right"),
            ]
            for key, obj_label in part_map:
                if key in body_out.meshes:
                    append_part(obj_label, body_out.meshes[key], "Skin_Sculpt")

        # Generic export path for custom model families and arbitrary component meshes
        mtl_defs = model.materials.get("mtl", {})
        default_mtl_name = next(iter(mtl_defs.keys()), None) if isinstance(mtl_defs, dict) else None
        for cid, comp_out in assembly.components.items():
            if cid in ("head", "body"):
                continue
            mat_map = comp_out.metadata.get("materials")
            comp_default_mat = comp_out.metadata.get("material")
            for mname, mesh in comp_out.meshes.items():
                resolved_mat: Optional[str] = None
                if isinstance(mat_map, dict) and isinstance(mat_map.get(mname), str):
                    resolved_mat = mat_map[mname]
                elif isinstance(comp_default_mat, str):
                    resolved_mat = comp_default_mat
                elif isinstance(default_mtl_name, str):
                    resolved_mat = default_mtl_name
                if resolved_mat and (not isinstance(mtl_defs, dict) or resolved_mat not in mtl_defs):
                    resolved_mat = default_mtl_name if isinstance(default_mtl_name, str) else None
                append_part(f"{cid}_{mname}", mesh, resolved_mat)

        obj_content = "\n".join(lines)
        mtl_content = _format_mtl(model, used_materials) if include_mtl else None

        return {
            "filename": obj_name,
            "mtlFilename": f"{base_name}.mtl" if include_mtl else None,
            "objContent": obj_content,
            "mtlContent": mtl_content,
            "vertexCount": total_verts,
            "triangleCount": total_tris,
            "byteSize": len(obj_content.encode("utf-8")),
        }
