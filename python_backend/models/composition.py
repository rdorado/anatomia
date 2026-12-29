"""Assembly composition pipeline with dependency ordering and component caching.

Determines which parameters affect each component (including shared global/family
parameters), propagates attachment points from providers to dependents, and
caches component outputs deterministically so modifying a body-only parameter
never rebuilds the head mesh and vice-versa.
"""

from __future__ import annotations

import copy
import hashlib
import json
import threading
import time
from array import array
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Set, Tuple

from ..core.mesh import MeshData
from ..schemas.model_schema import ModelDefinition, validate_component_graph
from .attachments import AttachmentError, AttachmentPoint, validate_attachment_compatibility
from .base import ComponentOutput, GenerationOptions
from .registry import PluginRegistry


def _clone_mesh(mesh: MeshData) -> MeshData:
    return MeshData(
        positions=array(mesh.positions.typecode, mesh.positions),
        uvs=array(mesh.uvs.typecode, mesh.uvs),
        indices=array(mesh.indices.typecode, mesh.indices),
        normals=array(mesh.normals.typecode, mesh.normals) if mesh.normals is not None else None,
        colors=array(mesh.colors.typecode, mesh.colors) if mesh.colors is not None else None,
        bbox_min=mesh.bbox_min,
        bbox_max=mesh.bbox_max,
    )


def _clone_attachment(att: AttachmentPoint) -> AttachmentPoint:
    return AttachmentPoint(
        name=att.name,
        kind=att.kind,
        position=att.position,
        rotation=att.rotation,
        scale=att.scale,
        dimensions=dict(att.dimensions),
        space=att.space,
        units=att.units,
        up_axis=att.up_axis,
        forward_axis=att.forward_axis,
        handedness=att.handedness,
    )


def _clone_component_output(out: ComponentOutput) -> ComponentOutput:
    return ComponentOutput(
        component_id=out.component_id,
        meshes={k: _clone_mesh(m) for k, m in out.meshes.items()},
        attachments={k: _clone_attachment(a) for k, a in out.attachments.items()},
        metadata=copy.deepcopy(out.metadata),
        vertex_count=out.vertex_count,
        triangle_count=out.triangle_count,
    )


@dataclass
class AssemblyResult:
    model_id: str
    model_version: str
    resolution: str
    components: Dict[str, ComponentOutput]
    attachments: Dict[str, AttachmentPoint]
    cache_hits: List[str] = field(default_factory=list)
    cache_misses: List[str] = field(default_factory=list)
    generation_ms: float = 0.0
    vertex_count: int = 0
    triangle_count: int = 0
    ground_y: float = 0.0


class CompositionEngine:
    """Executes component DAGs with attachment validation and LRU component caching."""

    def __init__(self, registry: PluginRegistry, max_cache_entries: int = 32) -> None:
        self._registry = registry
        self._max_cache_entries = max_cache_entries
        self._cache: "OrderedDict[str, Tuple[str, ComponentOutput]]" = OrderedDict()
        self._lock = threading.Lock()

    def invalidate_model(self, model_id: str) -> int:
        """Evict cached component outputs for a single model while preserving other models."""
        with self._lock:
            keys = [k for k, (mid, _) in self._cache.items() if mid == model_id]
            for k in keys:
                del self._cache[k]
            return len(keys)

    def cache_size_for_model(self, model_id: str) -> int:
        """Return the number of cached component entries currently held for `model_id`."""
        with self._lock:
            return sum(1 for _, (mid, _) in self._cache.items() if mid == model_id)

    def clear_cache(self) -> None:
        with self._lock:
            self._cache.clear()

    def _component_param_subset(
        self,
        model: ModelDefinition,
        component_id: str,
        canonical_params: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Collect all bound parameters that affect `component_id` (own + shared global/family)."""
        subset: Dict[str, Any] = {}
        for pid, pdef in model.parameters.items():
            if pdef.binding_status == "unbound":
                continue
            if (
                pdef.component == component_id
                or component_id in pdef.affects_components
                or pdef.scope == "global"
            ):
                subset[pid] = canonical_params[pid]
        return subset

    def _data_fingerprint(self, model: ModelDefinition) -> str:
        payload: Dict[str, Any] = {
            "id": model.model_id,
            "ver": model.model_version,
            "anatomy": model.anatomy,
            "profiles": model.profiles,
            "res": model.resolutions,
        }
        if model.model_revision is not None:
            payload["rev"] = model.model_revision
        raw = json.dumps(
            payload,
            sort_keys=True,
            separators=(",", ":"),
        )
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]

    def _cache_key(
        self,
        model: ModelDefinition,
        data_fp: str,
        component_id: str,
        relevant_params: Dict[str, Any],
        options: GenerationOptions,
        upstream_attachments: Dict[str, AttachmentPoint],
    ) -> str:
        # Only include trim/appearance options for components that declare those capabilities
        comp_caps = model.components[component_id].capabilities
        opt_payload: Dict[str, Any] = {"resolution": options.resolution}
        if comp_caps.get("trimForAssembly"):
            opt_payload["trimForAssembly"] = options.include_body
        if comp_caps.get("lipTint"):
            opt_payload["lipColor"] = options.lip_color_hex
            opt_payload["lipIntensity"] = round(options.lip_intensity, 6)
            opt_payload["skinTone"] = options.skin_tone_hex

        att_payload = {
            name: att.to_json() for name, att in sorted(upstream_attachments.items())
        }
        blob = json.dumps(
            {
                "m": data_fp,
                "c": component_id,
                "p": relevant_params,
                "o": opt_payload,
                "a": att_payload,
            },
            sort_keys=True,
            separators=(",", ":"),
        )
        return hashlib.sha256(blob.encode("utf-8")).hexdigest()

    def _resolve_requested_components(
        self,
        model: ModelDefinition,
        requested: Tuple[str, ...],
        topo_order: List[str],
    ) -> List[str]:
        needed: Set[str] = set()

        def add_with_deps(cid: str) -> None:
            if cid not in model.components:
                raise KeyError(f"Unknown component '{cid}' for model '{model.model_id}'.")
            if cid in needed:
                return
            needed.add(cid)
            for dep in model.components[cid].dependencies:
                add_with_deps(dep)

        for cid in requested:
            add_with_deps(cid)
        return [cid for cid in topo_order if cid in needed]

    def generate(
        self,
        model: ModelDefinition,
        raw_params: Dict[str, Any],
        options: GenerationOptions,
        use_cache: bool = True,
    ) -> AssemblyResult:
        t0 = time.perf_counter()
        self._registry.get_family(model.plugin)
        canonical_params = model.sanitize_values(raw_params)
        topo_order = validate_component_graph(model.components, model.model_id)
        active_order = self._resolve_requested_components(model, options.enabled_components, topo_order)
        data_fp = self._data_fingerprint(model)

        effective_params = {
            pid: (
                model.parameters[pid].default
                if pid in model.parameters and model.parameters[pid].binding_status == "unbound"
                else val
            )
            for pid, val in canonical_params.items()
        }

        outputs: Dict[str, ComponentOutput] = {}
        attachments: Dict[str, AttachmentPoint] = {}
        cache_hits: List[str] = []
        cache_misses: List[str] = []

        for cid in active_order:
            comp_spec = model.components[cid]
            # Collect & validate required upstream attachments
            required_atts: Dict[str, AttachmentPoint] = {}
            for att_decl in comp_spec.attachments:
                if att_decl.direction == "requires":
                    if att_decl.name not in attachments:
                        raise AttachmentError(
                            f"Component '{cid}' requires attachment '{att_decl.name}', not provided by upstream components."
                        )
                    att = attachments[att_decl.name]
                    validate_attachment_compatibility(att, att_decl.name, att_decl.kind, att_decl.space)
                    required_atts[att_decl.name] = att

            relevant_params = self._component_param_subset(model, cid, canonical_params)
            ckey = self._cache_key(model, data_fp, cid, relevant_params, options, required_atts)

            cached_out: Optional[ComponentOutput] = None
            if use_cache:
                with self._lock:
                    if ckey in self._cache:
                        self._cache.move_to_end(ckey)
                        cached_out = _clone_component_output(self._cache[ckey][1])

            if cached_out is not None:
                comp_out = cached_out
                cache_hits.append(cid)
            else:
                plugin = self._registry.get_component(comp_spec.plugin)
                comp_out = plugin.generate(model, effective_params, options, required_atts)
                for mname, mesh in comp_out.meshes.items():
                    mesh.validate(f"{cid}.{mname}")
                if use_cache:
                    cached_copy = _clone_component_output(comp_out)
                    with self._lock:
                        self._cache[ckey] = (model.model_id, cached_copy)
                        self._cache.move_to_end(ckey)
                        while len(self._cache) > self._max_cache_entries:
                            self._cache.popitem(last=False)
                cache_misses.append(cid)

            outputs[cid] = comp_out
            for aname, att in comp_out.attachments.items():
                attachments[aname] = att

        total_verts = sum(o.vertex_count for o in outputs.values())
        total_tris = sum(o.triangle_count for o in outputs.values())

        ground_y = 0.0
        if "body" in outputs and "soleY" in outputs["body"].metadata:
            ground_y = float(outputs["body"].metadata["soleY"])
        elif "head" in outputs and "bust" in outputs["head"].meshes:
            ground_y = float(outputs["head"].meshes["bust"].bbox_min[1])
        else:
            min_ys = [
                float(mesh.bbox_min[1])
                for comp_out in outputs.values()
                for mesh in comp_out.meshes.values()
            ]
            if min_ys:
                ground_y = min(min_ys)

        return AssemblyResult(
            model_id=model.model_id,
            model_version=model.model_version,
            resolution=options.resolution,
            components=outputs,
            attachments=attachments,
            cache_hits=cache_hits,
            cache_misses=cache_misses,
            generation_ms=round((time.perf_counter() - t0) * 1000.0, 2),
            vertex_count=total_verts,
            triangle_count=total_tris,
            ground_y=ground_y,
        )
