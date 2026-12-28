"""Service exposing validated model, parameter, component, and capability metadata."""

from __future__ import annotations

from typing import Any, Dict, List

from ..models.loader import ModelLoader
from ..models.registry import PluginRegistry
from ..schemas.model_schema import ModelDefinition


class ModelService:
    """Facade over ModelLoader and PluginRegistry for API metadata endpoints."""

    def __init__(self, loader: ModelLoader, registry: PluginRegistry) -> None:
        self._loader = loader
        self._registry = registry

    def list_models(self) -> List[Dict[str, Any]]:
        summaries: List[Dict[str, Any]] = []
        for model_id in self._loader.list_model_ids():
            model = self._loader.load(model_id)
            summaries.append(model.to_summary_json())
        return summaries

    def get_model(self, model_id: str) -> ModelDefinition:
        return self._loader.load(model_id)

    def get_model_detail(self, model_id: str) -> Dict[str, Any]:
        return self._loader.load(model_id).to_detail_json()

    def get_parameters(self, model_id: str) -> Dict[str, Any]:
        model = self._loader.load(model_id)
        return {
            "modelId": model.model_id,
            "modelVersion": model.model_version,
            "categories": [c.to_json() for c in model.categories],
            "parameters": [
                p.to_json()
                for p in sorted(model.parameters.values(), key=lambda x: (x.group, x.category, x.order, x.id))
            ],
            "defaults": model.default_values(),
        }

    def get_components(self, model_id: str) -> Dict[str, Any]:
        model = self._loader.load(model_id)
        return {
            "modelId": model.model_id,
            "modelVersion": model.model_version,
            "components": [c.to_json() for c in model.components.values()],
        }

    def get_capabilities(self, model_id: str) -> Dict[str, Any]:
        model = self._loader.load(model_id)
        return {
            "modelId": model.model_id,
            "modelVersion": model.model_version,
            "capabilities": dict(model.capabilities),
            "resolutions": list(model.resolutions.keys()),
            "modes": [dict(m) for m in model.modes],
        }
