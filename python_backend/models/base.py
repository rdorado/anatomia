"""Trusted plugin interfaces for model families and composable components."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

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
