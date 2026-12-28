"""Tests for ANAT-201 model catalog contract, validation, filtering, and multi-model discovery."""

from __future__ import annotations

import json
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, Tuple

from python_backend.api.router import APIRouter
from python_backend.models.base import ComponentOutput, ComponentPlugin, GenerationOptions, ModelFamilyPlugin
from python_backend.models.composition import CompositionEngine
from python_backend.models.loader import ModelLoader
from python_backend.models.registry import PluginRegistry
from python_backend.plugins.human.plugin import HumanFamilyPlugin
from python_backend.schemas.parameter_schema import SchemaValidationError
from python_backend.server import AnatomiaHTTPServer
from python_backend.services.generation_service import GenerationService
from python_backend.services.model_service import ModelService
from python_backend.services.preset_service import PresetService

ROOT = Path(__file__).resolve().parent.parent.parent
MODELS_DIR = ROOT / "data" / "models"


class _SyntheticComponent(ComponentPlugin):
    def __init__(self, plugin_id: str) -> None:
        self.plugin_id = plugin_id

    def generate(self, model: Any, parameters: Dict[str, Any], options: GenerationOptions, attachments: Any) -> ComponentOutput:
        return ComponentOutput(component_id="core")


class _SyntheticFamily(ModelFamilyPlugin):
    def __init__(self, family_id: str, component_plugin_id: str) -> None:
        self.family_id = family_id
        self._comp = _SyntheticComponent(component_plugin_id)

    def get_component_plugins(self) -> Dict[str, ComponentPlugin]:
        return {self._comp.plugin_id: self._comp}


def _write_synthetic_model(
    base_dir: Path,
    dir_name: str,
    *,
    model_id: str | None = None,
    version: str = "1.0.0",
    label: str = "Synthetic",
    description: str = "Synthetic test model.",
    plugin: str = "synth",
    component_plugin: str = "synth.core",
    status: str | None = "published",
) -> Path:
    mid = model_id or dir_name
    mdir = base_dir / dir_name
    (mdir / "components").mkdir(parents=True, exist_ok=True)
    status_line = f'status: {status}\n' if status is not None else ""
    (mdir / "manifest.yaml").write_text(
        f'schema_version: "1.0"\n'
        f"model_id: {mid}\n"
        f'model_version: "{version}"\n'
        f"family: {mid}\n"
        f"label: {label}\n"
        f"description: {description}\n"
        f"plugin: {plugin}\n"
        f"{status_line}"
        "components:\n  - components/core.yaml\n"
        "resolutions:\n  low: {segs: 8}\n"
        "modes:\n  - {id: shape, label: Shape}\n"
        "capabilities: {fullBody: false, exportObj: true}\n",
        encoding="utf-8",
    )
    (mdir / "parameters.yaml").write_text(
        'schema_version: "1.0"\n'
        "categories:\n  - {id: main, label: Main, group: shape, order: 0, component: core}\n"
        "parameters:\n"
        "  scale: {type: float, scope: component, group: shape, component: core, category: main, "
        "order: 0, label: Scale, default: 1.0, min: 0.5, max: 2.0, step: 0.1}\n",
        encoding="utf-8",
    )
    (mdir / "components" / "core.yaml").write_text(
        'schema_version: "1.0"\n'
        "id: core\n"
        "label: Core\n"
        f"plugin: {component_plugin}\n"
        "defaultEnabled: true\n"
        "meshes: [shell]\n",
        encoding="utf-8",
    )
    return mdir


class ModelCatalogTests(unittest.TestCase):
    def test_human_model_defaults_to_published_with_canonical_descriptor(self) -> None:
        loader = ModelLoader(MODELS_DIR)
        registry = PluginRegistry()
        registry.register_family(HumanFamilyPlugin())
        svc = ModelService(loader, registry)

        catalog = svc.list_catalog()
        self.assertEqual(catalog["errors"], [])
        self.assertEqual(len(catalog["models"]), 1)

        human = catalog["models"][0]
        self.assertEqual(human["modelId"], "human")
        self.assertEqual(human["modelVersion"], "1.0.0")
        self.assertEqual(human["name"], "Human")
        self.assertEqual(human["label"], "Human")
        self.assertTrue(human["description"])
        self.assertEqual(human["status"], "published")
        self.assertTrue(human["available"])
        self.assertIsInstance(human["capabilities"], dict)
        self.assertEqual(human["componentIds"], ["head", "body"])
        self.assertEqual([c["id"] for c in human["components"]], ["head", "body"])

        # Published filtering still includes human without modifying manifest.yaml
        self.assertEqual([m["modelId"] for m in svc.list_published_models()], ["human"])

    def test_invalid_manifest_status_rejected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            _write_synthetic_model(Path(tmp), "badstatus", status="archived")
            loader = ModelLoader(tmp)
            with self.assertRaises(SchemaValidationError):
                loader.load("badstatus")

    def test_multi_model_catalog_filtering_and_controlled_errors(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            models_dir = tmp_path / "models"
            data_dir = tmp_path / "data"
            models_dir.mkdir()
            data_dir.mkdir()

            # 1. Existing human model (published by default)
            shutil.copytree(MODELS_DIR / "human", models_dir / "human")
            # 2. Published synthetic model
            _write_synthetic_model(
                models_dir, "alpha", version="2.1.0", label="Alpha", plugin="alpha", component_plugin="alpha.core", status="published"
            )
            # 3. Draft synthetic model
            _write_synthetic_model(
                models_dir, "beta", version="0.2.0", label="Beta", plugin="beta", component_plugin="beta.core", status="draft"
            )
            # 4. Deprecated synthetic model
            _write_synthetic_model(
                models_dir, "gamma", version="0.9.0", label="Gamma", plugin="gamma", component_plugin="gamma.core", status="deprecated"
            )
            # 5. Model referencing unregistered plugin
            _write_synthetic_model(
                models_dir, "missing_plugin", plugin="ghost", component_plugin="ghost.core", status="published"
            )
            # 6. Corrupt model (missing parameters.yaml)
            corrupt_dir = _write_synthetic_model(models_dir, "corrupt", plugin="alpha", component_plugin="alpha.core")
            (corrupt_dir / "parameters.yaml").unlink()
            # 7. Duplicate model_id colliding with alpha
            _write_synthetic_model(
                models_dir, "z_dup_alpha", model_id="alpha", plugin="alpha", component_plugin="alpha.core", status="published"
            )

            loader = ModelLoader(models_dir)
            registry = PluginRegistry()
            registry.register_family(HumanFamilyPlugin())
            registry.register_family(_SyntheticFamily("alpha", "alpha.core"))
            registry.register_family(_SyntheticFamily("beta", "beta.core"))
            registry.register_family(_SyntheticFamily("gamma", "gamma.core"))

            model_svc = ModelService(loader, registry)
            preset_svc = PresetService(data_dir)
            gen_svc = GenerationService(registry, CompositionEngine(registry))
            router = APIRouter(model_svc, preset_svc, gen_svc)

            # Full catalog returns all valid registered models and controlled error descriptors
            full = model_svc.list_catalog()
            self.assertEqual([m["modelId"] for m in full["models"]], ["alpha", "beta", "gamma", "human"])
            err_by_id = {e["modelId"]: e["code"] for e in full["errors"]}
            self.assertEqual(
                err_by_id,
                {
                    "corrupt": "invalid_model",
                    "missing_plugin": "plugin_unavailable",
                    "z_dup_alpha": "duplicate_model_id",
                },
            )

            # Published-only filtering
            self.assertEqual([m["modelId"] for m in model_svc.list_published_models()], ["alpha", "human"])
            self.assertEqual([m["modelId"] for m in model_svc.list_models(status="draft")], ["beta"])
            self.assertEqual([m["modelId"] for m in model_svc.list_models(status="deprecated")], ["gamma"])
            with self.assertRaises(ValueError):
                model_svc.list_catalog(status="invalid")

            # Verify live HTTP routing & query forwarding
            server = AnatomiaHTTPServer(("127.0.0.1", 0), router)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
            thread.start()
            try:
                def get_json(url_path: str) -> Tuple[int, Dict[str, Any]]:
                    url = f"http://127.0.0.1:{port}{url_path}"
                    try:
                        with urllib.request.urlopen(url, timeout=10) as resp:
                            return resp.status, json.loads(resp.read().decode("utf-8"))
                    except urllib.error.HTTPError as err:
                        return err.code, json.loads(err.read().decode("utf-8"))

                st, all_resp = get_json("/api/models")
                self.assertEqual(st, 200)
                self.assertEqual([m["modelId"] for m in all_resp["models"]], ["alpha", "beta", "gamma", "human"])
                self.assertEqual(len(all_resp["errors"]), 3)

                st, pub_resp = get_json("/api/models?publishedOnly=true")
                self.assertEqual(st, 200)
                self.assertEqual([m["modelId"] for m in pub_resp["models"]], ["alpha", "human"])

                st, draft_resp = get_json("/api/models?status=draft")
                self.assertEqual(st, 200)
                self.assertEqual([m["modelId"] for m in draft_resp["models"]], ["beta"])

                st, bad_resp = get_json("/api/models?status=bogus")
                self.assertEqual(st, 400)
                self.assertIn("error", bad_resp)

                st, corrupt_resp = get_json("/api/models/corrupt")
                self.assertEqual(st, 422)
                self.assertIn("error", corrupt_resp)

                st, health = get_json("/api/health")
                self.assertEqual(st, 200)
                self.assertEqual(health["models"], ["alpha", "beta", "gamma", "human"])
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
