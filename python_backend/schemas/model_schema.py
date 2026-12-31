"""Typed model manifest, component descriptor, migration, and preset schemas."""

from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import json
from typing import Any, Dict, List, Optional, Tuple

from .asset_schema import MeshAssetRecord
from .geometry_binding_schema import GeometryBindingDocument, empty_geometry_binding_document
from .parameter_schema import CategoryDefinition, ParameterDefinition, SchemaValidationError
from .parameter_target_schema import ParameterTargetDocument, empty_parameter_target_document
from .semantic_region_schema import SemanticRegionDocument, empty_semantic_region_document

VALID_MODEL_STATUSES: Tuple[str, ...] = ("published", "draft", "deprecated")
DEFAULT_MODEL_STATUS = "published"
ORIGIN_PACKAGED = "packaged"
ORIGIN_USER_DEFINED = "user-defined"
VALID_MODEL_ORIGINS: Tuple[str, ...] = (ORIGIN_PACKAGED, ORIGIN_USER_DEFINED)


@dataclass(frozen=True)
class CoordinateSystemSpec:
    units: str = "studio_meters"
    up_axis: str = "Y"
    forward_axis: str = "+Z"
    right_axis: str = "+X"
    handedness: str = "right"

    def to_json(self) -> Dict[str, str]:
        return {
            "units": self.units,
            "upAxis": self.up_axis,
            "forwardAxis": self.forward_axis,
            "rightAxis": self.right_axis,
            "handedness": self.handedness,
        }


@dataclass(frozen=True)
class AttachmentDecl:
    name: str
    kind: str
    direction: str  # "provides" | "requires"
    space: str = "world"
    description: str = ""

    def to_json(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "kind": self.kind,
            "direction": self.direction,
            "space": self.space,
            "description": self.description,
        }


@dataclass(frozen=True)
class ComponentDescriptor:
    id: str
    label: str
    plugin: str
    description: str = ""
    optional: bool = False
    default_enabled: bool = True
    dependencies: Tuple[str, ...] = ()
    meshes: Tuple[str, ...] = ()
    capabilities: Dict[str, Any] = field(default_factory=dict)
    attachments: Tuple[AttachmentDecl, ...] = ()
    parameter_groups: Tuple[str, ...] = ()
    toggle_key: Optional[str] = None

    def to_json(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "label": self.label,
            "plugin": self.plugin,
            "description": self.description,
            "optional": self.optional,
            "defaultEnabled": self.default_enabled,
            "dependencies": list(self.dependencies),
            "meshes": list(self.meshes),
            "capabilities": dict(self.capabilities),
            "attachments": [a.to_json() for a in self.attachments],
            "parameterGroups": list(self.parameter_groups),
            "toggleKey": self.toggle_key,
        }


@dataclass(frozen=True)
class MigrationSpec:
    from_version: str
    to_version: str
    renames: Dict[str, str] = field(default_factory=dict)
    removed: Tuple[str, ...] = ()
    defaults: Dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ModelPreset:
    id: str
    model_id: str
    model_version: str
    name: str
    subtitle: str
    values: Dict[str, Any]
    custom: bool = False

    def expand(self, parameters: Dict[str, ParameterDefinition]) -> Dict[str, Any]:
        """Return canonical full parameter map merged with validated sparse preset values."""
        out = {pid: pdef.default for pid, pdef in parameters.items()}
        for pid, val in self.values.items():
            if pid in parameters:
                out[pid] = parameters[pid].sanitize(val)
        return out

    def to_legacy_face_body(self, parameters: Dict[str, ParameterDefinition]) -> Tuple[Dict[str, float], Dict[str, float]]:
        expanded = self.expand(parameters)
        face: Dict[str, float] = {}
        body: Dict[str, float] = {}
        for pid, pdef in parameters.items():
            if pdef.type not in ("float", "integer"):
                continue
            if pdef.group == "face":
                face[pid] = float(expanded[pid])
            elif pdef.group == "body":
                body[pid] = float(expanded[pid])
        return face, body

    def to_json(self, parameters: Dict[str, ParameterDefinition]) -> Dict[str, Any]:
        face, body = self.to_legacy_face_body(parameters)
        return {
            "id": self.id,
            "modelId": self.model_id,
            "modelVersion": self.model_version,
            "name": self.name,
            "subtitle": self.subtitle,
            "values": dict(self.values),
            "face": face,
            "body": body,
            "custom": self.custom,
        }


@dataclass(frozen=True)
class ModelDefinition:
    schema_version: str
    model_id: str
    model_version: str
    family: str
    label: str
    description: str
    plugin: str
    coordinate_system: CoordinateSystemSpec
    capabilities: Dict[str, Any]
    resolutions: Dict[str, Dict[str, int]]
    modes: List[Dict[str, Any]]
    categories: List[CategoryDefinition]
    parameters: Dict[str, ParameterDefinition]
    components: Dict[str, ComponentDescriptor]
    anatomy: Dict[str, Any]
    profiles: Dict[str, Any]
    materials: Dict[str, Any]
    presets: List[ModelPreset]
    migrations: List[MigrationSpec]
    variation: Optional[str] = None
    source_dir: str = ""
    status: str = DEFAULT_MODEL_STATUS
    origin: str = ORIGIN_PACKAGED
    draft_id: Optional[str] = None
    created_at: Optional[str] = None
    updated_at: Optional[str] = None
    source_model_id: Optional[str] = None
    source_model_version: Optional[str] = None
    source_origin: Optional[str] = None
    source_draft_id: Optional[str] = None
    tags: Tuple[str, ...] = ()
    revision: Optional[str] = None
    manifest_revision: Optional[str] = None
    model_revision: Optional[str] = None
    geometry_config_revision: Optional[str] = None
    assets: Dict[str, MeshAssetRecord] = field(default_factory=dict)
    semantic_regions: SemanticRegionDocument = field(default_factory=empty_semantic_region_document)
    geometry_bindings: GeometryBindingDocument = field(default_factory=empty_geometry_binding_document)
    parameter_targets: ParameterTargetDocument = field(default_factory=empty_parameter_target_document)

    def default_values(self) -> Dict[str, Any]:
        return {pid: pdef.default for pid, pdef in self.parameters.items()}

    def default_face_body(self) -> Tuple[Dict[str, float], Dict[str, float]]:
        face: Dict[str, float] = {}
        body: Dict[str, float] = {}
        for pid, pdef in self.parameters.items():
            if pdef.group == "face":
                face[pid] = float(pdef.default)
            elif pdef.group == "body":
                body[pid] = float(pdef.default)
        return face, body

    def sanitize_values(self, raw_values: Dict[str, Any]) -> Dict[str, Any]:
        out = self.default_values()
        for pid, val in raw_values.items():
            if pid in self.parameters:
                out[pid] = self.parameters[pid].sanitize(val)
        return out

    def to_summary_json(self) -> Dict[str, Any]:
        summary: Dict[str, Any] = {
            "schemaVersion": self.schema_version,
            "modelId": self.model_id,
            "modelVersion": self.model_version,
            "family": self.family,
            "variation": self.variation,
            "name": self.label,
            "label": self.label,
            "description": self.description,
            "tags": list(self.tags),
            "status": self.status,
            "origin": self.origin,
            "plugin": self.plugin,
            "coordinateSystem": self.coordinate_system.to_json(),
            "capabilities": dict(self.capabilities),
            "resolutions": list(self.resolutions.keys()),
            "modes": [dict(m) for m in self.modes],
            "componentIds": list(self.components.keys()),
            "components": [c.to_json() for c in self.components.values()],
        }
        if self.draft_id is not None:
            summary["draftId"] = self.draft_id
        if self.created_at is not None:
            summary["createdAt"] = self.created_at
        if self.updated_at is not None:
            summary["updatedAt"] = self.updated_at
        effective_manifest_revision = self.manifest_revision or self.revision
        if effective_manifest_revision is not None:
            summary["revision"] = effective_manifest_revision
            summary["manifestRevision"] = effective_manifest_revision
        if self.model_revision is not None:
            summary["modelRevision"] = self.model_revision
        effective_geom_rev = self.geometry_config_revision or compute_geometry_config_revision(self)
        summary["geometryConfigRevision"] = effective_geom_rev
        if self.source_model_id is not None:
            summary["sourceModelId"] = self.source_model_id
            derived_from: Dict[str, Any] = {"modelId": self.source_model_id}
            if self.source_model_version is not None:
                derived_from["modelVersion"] = self.source_model_version
            if self.source_origin is not None:
                derived_from["origin"] = self.source_origin
            if self.source_draft_id is not None:
                derived_from["draftId"] = self.source_draft_id
            summary["derivedFrom"] = derived_from
        if self.source_model_version is not None:
            summary["sourceModelVersion"] = self.source_model_version
        if self.source_origin is not None:
            summary["sourceOrigin"] = self.source_origin
        if self.source_draft_id is not None:
            summary["sourceDraftId"] = self.source_draft_id
        return summary

    def to_detail_json(self) -> Dict[str, Any]:
        data = self.to_summary_json()
        data["categories"] = [c.to_json() for c in self.categories]
        data["parameters"] = [
            p.to_json() for p in sorted(self.parameters.values(), key=lambda x: (x.group, x.category, x.order, x.id))
        ]
        data["components"] = [c.to_json() for c in self.components.values()]
        data["materials"] = self.materials
        data["presets"] = [p.to_json(self.parameters) for p in self.presets]
        return data


def parse_component_descriptor(raw: Any, source: str) -> ComponentDescriptor:
    if not isinstance(raw, dict):
        raise SchemaValidationError(f"{source}: component descriptor must be a mapping.")
    cid = raw.get("id")
    label = raw.get("label")
    plugin = raw.get("plugin")
    if not isinstance(cid, str) or not cid:
        raise SchemaValidationError(f"{source}: component missing valid 'id'.")
    if not isinstance(label, str) or not label:
        raise SchemaValidationError(f"{source}: component '{cid}' missing valid 'label'.")
    if not isinstance(plugin, str) or not plugin:
        raise SchemaValidationError(f"{source}: component '{cid}' missing valid 'plugin'.")

    deps = raw.get("dependencies", [])
    if not isinstance(deps, list) or not all(isinstance(d, str) for d in deps):
        raise SchemaValidationError(f"{source}: component '{cid}' dependencies must be a list of strings.")

    meshes = raw.get("meshes", [])
    if not isinstance(meshes, list) or not all(isinstance(m, str) for m in meshes):
        raise SchemaValidationError(f"{source}: component '{cid}' meshes must be a list of strings.")

    pgroups = raw.get("parameterGroups", [])
    if not isinstance(pgroups, list) or not all(isinstance(g, str) for g in pgroups):
        raise SchemaValidationError(f"{source}: component '{cid}' parameterGroups must be a list of strings.")

    attachments: List[AttachmentDecl] = []
    att_raw = raw.get("attachments", [])
    if not isinstance(att_raw, list):
        raise SchemaValidationError(f"{source}: component '{cid}' attachments must be a list.")
    for item in att_raw:
        if not isinstance(item, dict):
            raise SchemaValidationError(f"{source}: component '{cid}' attachment entry must be a mapping.")
        name = item.get("name")
        kind = item.get("kind")
        direction = item.get("direction")
        if not isinstance(name, str) or not name:
            raise SchemaValidationError(f"{source}: component '{cid}' attachment missing 'name'.")
        if not isinstance(kind, str) or not kind:
            raise SchemaValidationError(f"{source}: component '{cid}' attachment '{name}' missing 'kind'.")
        if direction not in ("provides", "requires"):
            raise SchemaValidationError(
                f"{source}: component '{cid}' attachment '{name}' direction must be 'provides' or 'requires'."
            )
        attachments.append(
            AttachmentDecl(
                name=name,
                kind=kind,
                direction=direction,
                space=str(item.get("space", "world")),
                description=str(item.get("description", "")),
            )
        )

    return ComponentDescriptor(
        id=cid,
        label=label,
        plugin=plugin,
        description=str(raw.get("description", "")),
        optional=bool(raw.get("optional", False)),
        default_enabled=bool(raw.get("defaultEnabled", True)),
        dependencies=tuple(deps),
        meshes=tuple(meshes),
        capabilities=dict(raw.get("capabilities", {})) if isinstance(raw.get("capabilities"), dict) else {},
        attachments=tuple(attachments),
        parameter_groups=tuple(pgroups),
        toggle_key=raw.get("toggleKey") if isinstance(raw.get("toggleKey"), str) else None,
    )


def validate_component_graph(components: Dict[str, ComponentDescriptor], source: str) -> List[str]:
    """Validate component dependencies and attachment compatibility; return topological order."""
    if not components:
        raise SchemaValidationError(f"{source}: model must declare at least one component.")

    for cid, comp in components.items():
        for dep in comp.dependencies:
            if dep not in components:
                raise SchemaValidationError(f"{source}: component '{cid}' depends on unknown component '{dep}'.")

    # Validate attachment compatibility (every 'requires' must have a matching 'provides' of same kind & space)
    provided: Dict[str, Tuple[str, AttachmentDecl]] = {}
    for cid, comp in components.items():
        for att in comp.attachments:
            if att.direction == "provides":
                if att.name in provided:
                    raise SchemaValidationError(
                        f"{source}: duplicate attachment provider '{att.name}' ({provided[att.name][0]} and {cid})."
                    )
                provided[att.name] = (cid, att)

    for cid, comp in components.items():
        for att in comp.attachments:
            if att.direction == "requires":
                if att.name not in provided:
                    raise SchemaValidationError(
                        f"{source}: component '{cid}' requires attachment '{att.name}', which no component provides."
                    )
                prov_cid, prov_att = provided[att.name]
                if prov_att.kind != att.kind:
                    raise SchemaValidationError(
                        f"{source}: attachment '{att.name}' kind mismatch: {prov_cid} provides '{prov_att.kind}', "
                        f"{cid} requires '{att.kind}'."
                    )
                if prov_att.space != att.space:
                    raise SchemaValidationError(
                        f"{source}: attachment '{att.name}' space mismatch: {prov_cid} uses '{prov_att.space}', "
                        f"{cid} requires '{att.space}'."
                    )

    # Topological sort with cycle detection
    order: List[str] = []
    state: Dict[str, int] = {}

    def visit(cid: str, trail: List[str]) -> None:
        st = state.get(cid, 0)
        if st == 2:
            return
        if st == 1:
            cycle = " -> ".join(trail[trail.index(cid) :] + [cid])
            raise SchemaValidationError(f"{source}: circular component dependency: {cycle}")
        state[cid] = 1
        for dep in components[cid].dependencies:
            visit(dep, trail + [cid])
        state[cid] = 2
        order.append(cid)

    for cid in components:
        if state.get(cid, 0) == 0:
            visit(cid, [])

    return order


def compute_geometry_config_revision(model: ModelDefinition) -> str:
    """Compute deterministic SHA-256 revision over geometry-relevant model configuration.

    Includes model identity/version, coordinate system metadata (when it affects
    attachments), anatomy, profiles, resolution segment tables, and geometry-relevant
    component descriptors (plugin, capabilities, dependencies, attachments).

    Intentionally excludes display metadata (`label`, `description`, `tags`, `updated_at`),
    parameter lifecycle metadata (`deprecated`, `replacementParameter`), and appearance-only
    material palettes/MTL blocks so metadata-only and lifecycle-only edits preserve
    `geometryConfigRevision` and avoid unnecessary geometry regeneration.
    """
    comp_geometry_meta = {
        cid: {
            "plugin": comp.plugin,
            "capabilities": comp.capabilities,
            "dependencies": list(comp.dependencies),
            "attachments": [a.to_json() for a in comp.attachments],
        }
        for cid, comp in sorted(model.components.items())
    }
    payload: Dict[str, Any] = {
        "id": model.model_id,
        "ver": model.model_version,
        "coordinateSystem": model.coordinate_system.to_json(),
        "anatomy": model.anatomy,
        "profiles": model.profiles,
        "res": model.resolutions,
        "components": comp_geometry_meta,
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return f"sha256:{hashlib.sha256(raw.encode('utf-8')).hexdigest()}"
