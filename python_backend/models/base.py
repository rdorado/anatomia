"""Trusted plugin interfaces for model families and composable components."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Set, Tuple

from ..core.mesh import MeshData
from ..schemas.model_schema import ModelDefinition
from .attachments import AttachmentPoint


@dataclass(frozen=True)
class GenerationOptions:
    resolution: str = "medium"
    enabled_components: Tuple[str, ...] = ("head",)
    lip_color_hex: str = "#b66c65"
    lip_intensity: float = 0.72
    skin_tone_hex: str = "#dfae8e"
    include_body: bool = False  # convenience alias synchronized with enabled_components


@dataclass
class ComponentOutput:
    component_id: str
    meshes: Dict[str, MeshData] = field(default_factory=dict)
    attachments: Dict[str, AttachmentPoint] = field(default_factory=dict)
    metadata: Dict[str, Any] = field(default_factory=dict)
    vertex_count: int = 0
    triangle_count: int = 0

    def __post_init__(self) -> None:
        if self.meshes:
            if self.vertex_count == 0:
                self.vertex_count = sum(m.vertex_count for m in self.meshes.values())
            if self.triangle_count == 0:
                self.triangle_count = sum(m.triangle_count for m in self.meshes.values())


class ComponentPlugin(ABC):
    """Trusted Python plugin generating a single model component."""

    plugin_id: str

    @abstractmethod
    def generate(
        self,
        model: ModelDefinition,
        parameters: Dict[str, Any],
        options: GenerationOptions,
        attachments: Dict[str, AttachmentPoint],
    ) -> ComponentOutput:
        raise NotImplementedError


class ModelFamilyPlugin(ABC):
    """Trusted Python plugin owning a model family's component generators and helpers."""

    family_id: str

    @abstractmethod
    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        raise NotImplementedError

    def validate_model(self, model: ModelDefinition) -> None:
        """Optional family-specific validation hook executed at model load time."""
        return None

    def randomize_parameters(
        self,
        model: ModelDefinition,
        current_values: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Default schema-based randomizer; families can override for correlated traits."""
        import random

        out = model.default_values()
        for pid, pdef in model.parameters.items():
            if pdef.type == "float" and pdef.min_value is not None and pdef.max_value is not None:
                val = pdef.min_value + random.random() * (pdef.max_value - pdef.min_value)
                out[pid] = round(val, 2)
        return out

    def estimate_export_stats(
        self,
        model: ModelDefinition,
        resolution: str,
        include_flags: Dict[str, bool],
    ) -> Dict[str, Any]:
        raise NotImplementedError

    # ------------------------------------------------------------------
    # Optional configuration & geometry validation hooks (ANAT-224E.2A)
    # ------------------------------------------------------------------

    def get_configuration_schema(self, model: ModelDefinition) -> Dict[str, Any]:
        """Optional hook declaring editable and read-only configuration sections.

        Plugins that do not declare expression sections, editable profile schemas,
        or override this hook default safely to non-editable read-only
        configuration with unknown fields preserved verbatim.
        """
        expr_sections = tuple(
            str(s) for s in self.get_expression_sections(model) if isinstance(s, str) and s.strip()
        )
        profile_schema = self.get_profile_schema(model)
        profile_sections: List[Dict[str, Any]] = []
        if profile_schema and profile_schema.get("editable", False):
            from ..services.profile_validator import build_profile_configuration_sections

            profile_sections = build_profile_configuration_sections(model, profile_schema)

        if not expr_sections and not profile_sections:
            return {
                "schemaVersion": "1.0",
                "family": self.family_id,
                "modelId": model.model_id,
                "editable": False,
                "unknownFieldsPolicy": "read_only_preserve",
                "sections": [],
            }

        sections: List[Dict[str, Any]] = []
        if expr_sections:
            from ..services.expression_validator import build_expression_section_schema

            required_map = self.get_required_metric_outputs(model)
            allowed_inputs = self.get_allowed_expression_inputs(model)
            sections.extend(
                build_expression_section_schema(
                    model,
                    sec_key,
                    required_outputs=required_map.get(sec_key, ()),
                    plugin_allowed_inputs=allowed_inputs,
                )
                for sec_key in expr_sections
            )
        sections.extend(profile_sections)
        return {
            "schemaVersion": "1.0",
            "family": self.family_id,
            "modelId": model.model_id,
            "editable": any(s.get("editable", False) for s in sections),
            "unknownFieldsPolicy": "read_only_preserve",
            "sections": sections,
        }

    def validate_configuration(self, model: ModelDefinition) -> List[Dict[str, Any]]:
        """Optional Tier B family-specific semantic validation over model configuration.

        Returns a list of structured issue dicts:
            {"severity": "error"|"warning"|"info", "code": str, "path": str, "message": str}
        """
        return []

    def validate_assembly_geometry(
        self,
        model: ModelDefinition,
        assembly: Any,
    ) -> List[Dict[str, Any]]:
        """Optional Tier C family-specific post-generation geometry/alignment checks.

        Returns a list of structured issue dicts:
            {"severity": "error"|"warning"|"info", "code": str, "message": str, ...}
        """
        return []

    def get_expression_sections(self, model: ModelDefinition) -> Tuple[str, ...]:
        """Optional hook declaring anatomy/config section names holding AST expressions."""
        return ()

    def get_required_metric_outputs(self, model: ModelDefinition) -> Dict[str, Tuple[str, ...]]:
        """Optional hook declaring required derived metric output keys per expression section.

        Plugins that do not override this hook declare no mandatory output keys.
        """
        return {}

    def get_allowed_expression_inputs(self, model: ModelDefinition) -> Optional[Set[str]]:
        """Optional hook declaring allowed input parameter IDs for derived expressions.

        Returning ``None`` (the default) uses the standard runtime input set: all
        bound numeric (``float`` or ``integer``) parameters declared in ``model``.
        """
        return None

    # ------------------------------------------------------------------
    # Optional profile schema & invariant validation hooks (ANAT-224E.4A)
    # ------------------------------------------------------------------

    def get_profile_schema(self, model: ModelDefinition) -> Optional[Dict[str, Any]]:
        """Optional hook declaring read-only procedural profile schema & invariants.

        Plugins without procedural profile definitions return ``None`` (the default)
        and remain completely unaffected by profile validation.
        """
        return None

    def validate_profiles(self, model: ModelDefinition) -> List[Dict[str, Any]]:
        """Optional family-specific validation hook for `profiles.yaml`.

        By default, validates `model.profiles` against `get_profile_schema(model)`
        using the generic model-independent `validate_profile_schema_contract()`.
        Returns an empty list when the plugin declares no profile schema.
        """
        schema = self.get_profile_schema(model)
        if not schema:
            return []

        from ..services.profile_validator import validate_profile_schema_contract

        return validate_profile_schema_contract(
            model,
            schema,
            allowed_expression_sections=self.get_expression_sections(model),
        )

    # ------------------------------------------------------------------
    # Optional parameter-to-binding target compatibility hook (ANAT-306A)
    # ------------------------------------------------------------------

    def get_parameter_target_compatibility(self, model: ModelDefinition) -> Dict[str, Any]:
        """Optional hook declaring parameter-to-binding target compatibility rules.

        Defaults to the model-independent Phase 3.1 contract:
        - ``mappingTypes``: ``{"deformation_input": {"allowedParameterTypes": ("float", "integer"), "requireFiniteBounds": True}}``
        - ``allowDeprecatedActiveTargets``: ``False`` (deprecated parameters are rejected on
          enabled targets and permitted with a warning on disabled targets)

        Plugins may override this hook in future phases (for example, to permit vector or
        enum target mapping types) without modifying generic validation services.
        """
        return {
            "mappingTypes": {
                "deformation_input": {
                    "allowedParameterTypes": ("float", "integer"),
                    "requireFiniteBounds": True,
                },
            },
            "allowDeprecatedActiveTargets": False,
        }
