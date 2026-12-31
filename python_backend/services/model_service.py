"""Service exposing validated model, parameter, component, and capability metadata."""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from ..core.expressions import ExpressionError
from ..core.serialization.yaml_loader import YAMLLoadError
from ..models.draft_storage import DraftStorageError
from ..models.loader import ModelLoader, ModelNotFoundError
from ..models.registry import PluginNotFoundError, PluginRegistry
from ..schemas.model_schema import ModelDefinition, VALID_MODEL_STATUSES
from ..schemas.parameter_schema import SchemaValidationError
from .expression_validator import validate_model_expressions
from .profile_validator import validate_model_profiles


class ModelService:
    """Facade over ModelLoader and PluginRegistry for API metadata endpoints."""

    def __init__(self, loader: ModelLoader, registry: PluginRegistry) -> None:
        self._loader = loader
        self._registry = registry

    def _check_plugin_availability(self, model: ModelDefinition) -> None:
        """Ensure the model's family and component plugins are registered and plugin expression rules pass."""
        self._registry.get_family(model.plugin)
        for comp in model.components.values():
            self._registry.get_component(comp.plugin)
        if getattr(self._loader, "_registry", None) is None:
            validate_model_expressions(model, registry=self._registry)
            validate_model_profiles(model, registry=self._registry)

    def _normalize_status_filter(self, status: Optional[str]) -> Optional[str]:
        if status is None:
            return None
        cleaned = status.strip()
        if not cleaned:
            return None
        if cleaned not in VALID_MODEL_STATUSES:
            raise ValueError(
                f"Invalid status filter '{cleaned}'. Allowed: {sorted(VALID_MODEL_STATUSES)}."
            )
        return cleaned

    def list_catalog(
        self,
        status: Optional[str] = None,
        published_only: bool = False,
    ) -> Dict[str, Any]:
        """Discover, validate, and optionally filter packaged models and user drafts."""
        status_filter = "published" if published_only else self._normalize_status_filter(status)

        models: List[Dict[str, Any]] = []
        entries, discovery_errors = self._loader.discover_entries()
        errors: List[Dict[str, str]] = list(discovery_errors)
        seen_ids: Dict[str, str] = {}

        for entry in entries:
            try:
                model = self._loader.load_entry(entry)
                if model.model_id in seen_ids:
                    errors.append(
                        {
                            "modelId": entry.identifier,
                            "code": "duplicate_model_id",
                            "error": (
                                f"Duplicate model_id '{model.model_id}' also declared by "
                                f"'{seen_ids[model.model_id]}'."
                            ),
                            "origin": entry.origin,
                        }
                    )
                    continue
                self._check_plugin_availability(model)
            except PluginNotFoundError as exc:
                msg = str(exc.args[0]) if exc.args else str(exc)
                errors.append(
                    {
                        "modelId": entry.identifier,
                        "code": "plugin_unavailable",
                        "recoveryCode": "plugin_unavailable",
                        "error": msg,
                        "guidance": [
                            "Verify that the family and component plugins declared by this model are installed and registered.",
                            "Reload the catalog once the required plugin is available.",
                        ],
                        "origin": entry.origin,
                    }
                )
                continue
            except (
                SchemaValidationError,
                YAMLLoadError,
                ExpressionError,
                ModelNotFoundError,
                DraftStorageError,
                OSError,
            ) as exc:
                from .draft_validator import _classify_load_exception

                rec_code, _, _, guidance = _classify_load_exception(exc)
                errors.append(
                    {
                        "modelId": entry.identifier,
                        "code": "invalid_model",
                        "recoveryCode": rec_code,
                        "error": str(exc),
                        "guidance": guidance,
                        "origin": entry.origin,
                    }
                )
                continue

            seen_ids[model.model_id] = entry.identifier
            if status_filter is not None and model.status != status_filter:
                continue

            summary = model.to_summary_json()
            summary["available"] = True
            models.append(summary)

        return {"models": models, "errors": errors}

    def list_models(
        self,
        status: Optional[str] = None,
        published_only: bool = False,
    ) -> List[Dict[str, Any]]:
        return self.list_catalog(status=status, published_only=published_only)["models"]

    def list_published_models(self) -> List[Dict[str, Any]]:
        return self.list_models(published_only=True)

    def get_model(self, model_id: str) -> ModelDefinition:
        return self._loader.load(model_id)

    def get_model_detail(self, model_id: str) -> Dict[str, Any]:
        model = self._loader.load(model_id)
        detail = model.to_detail_json()
        try:
            family_plugin = self._registry.get_family(model.plugin)
            detail["configurationSchema"] = family_plugin.get_configuration_schema(model)
        except PluginNotFoundError:
            detail["configurationSchema"] = {
                "schemaVersion": "1.0",
                "family": model.plugin,
                "modelId": model.model_id,
                "editable": False,
                "unknownFieldsPolicy": "read_only_preserve",
                "sections": [],
            }
        return detail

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

    def get_semantic_regions(self, model_id: str) -> Dict[str, Any]:
        """Return read-only validated semantic regions for a model or draft.

        Strictly read-only: never creates `semantic_regions.yaml`, mutates
        snapshots, or alters revisions. Models without `semantic_regions.yaml`
        return schemaVersion '1.0' with an empty list.
        """
        model = self._loader.load(model_id)
        return model.semantic_regions.to_api_json(
            model_id=model.model_id,
            model_revision=model.model_revision,
            model_version=model.model_version,
        )
