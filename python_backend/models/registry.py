"""Trusted plugin registry for model families and components.

Resolves plugin identifiers declared in validated YAML manifests without
scattering `if model == 'human'` checks across core or service code.
"""

from __future__ import annotations

from typing import Dict, List

from .base import ComponentPlugin, ModelFamilyPlugin


class PluginNotFoundError(KeyError):
    """Raised when a manifest references an unregistered/untrusted plugin."""


class PluginRegistry:
    def __init__(self) -> None:
        self._families: Dict[str, ModelFamilyPlugin] = {}
        self._components: Dict[str, ComponentPlugin] = {}

    def register_family(self, plugin: ModelFamilyPlugin) -> None:
        if not plugin.family_id:
            raise ValueError("ModelFamilyPlugin must define a non-empty family_id.")
        self._families[plugin.family_id] = plugin
        for comp_plugin in plugin.get_component_plugins().values():
            self.register_component(comp_plugin)

    def register_component(self, plugin: ComponentPlugin) -> None:
        if not plugin.plugin_id:
            raise ValueError("ComponentPlugin must define a non-empty plugin_id.")
        self._components[plugin.plugin_id] = plugin

    def get_family(self, plugin_id: str) -> ModelFamilyPlugin:
        if plugin_id not in self._families:
            raise PluginNotFoundError(
                f"Trusted family plugin '{plugin_id}' is not registered. Available: {sorted(self._families)}."
            )
        return self._families[plugin_id]

    def get_component(self, plugin_id: str) -> ComponentPlugin:
        if plugin_id not in self._components:
            raise PluginNotFoundError(
                f"Trusted component plugin '{plugin_id}' is not registered. Available: {sorted(self._components)}."
            )
        return self._components[plugin_id]

    def list_families(self) -> List[str]:
        return sorted(self._families.keys())

    def list_components(self) -> List[str]:
        return sorted(self._components.keys())
