# Contributing & Extension Guide

This guide describes how to extend Anatomia using its **actual implemented** extension points.

## Rules Before Editing

- Keep `python_backend/` **100% Python stdlib** (no `pip` packages).
- Edit active modules (`python_backend/plugins/human/`, `python_backend/services/`, `data/models/human/`), **not** legacy modules (`face_generator.py`, `body_generator.py`, `obj_exporter.py`, `params.py`).
- Never bypass `yaml_loader.py` or `core/expressions.py`.
- Never alter `python_backend/tests/fixtures/baseline.json` unless you are intentionally making a breaking geometry change and documenting it.
- Keep `vite.config.ts` `base: './'` and Electron sandbox settings intact.

## Common Extension Tasks

### 1. Tune Anatomical Constants or Formulas (No Python Needed)
Edit `data/models/human/anatomy.yaml` or `data/models/human/profiles.yaml`.
- Derived metrics in `derivedHeadMetrics` / `derivedBodyMetrics` must use allow-listed AST math functions (`lerp`, `clamp`, `smoothstep`, `gauss`, `gauss2`, `min`, `max`, `abs`, `sin`, `cos`, `sqrt`).
- Never name a derived metric identically to a parameter ID (`CompiledMetricGraph` rejects collisions).
- `ModelLoader` invalidates its cache automatically when YAML file `st_mtime_ns` changes; `CompositionEngine` fingerprints `anatomy`, `profiles`, and `resolutions` into component cache keys.

### 2. Add a New Parameter to `human`
1. Add an entry under `parameters:` in `data/models/human/parameters.yaml` with valid `type`, `scope`, `group`, `component`, `affectsComponents`, `category`, `order`, `label`, and `default`.
   - Set `affectsComponents` accurately (e.g., `[head, body]`) so `CompositionEngine` invalidates caches properly.
   - Note: Only add `enum` after fixing the backend/frontend `options` shape mismatch documented in [TECHNICAL_DEBT.md](../project/TECHNICAL_DEBT.md).
2. Reference the parameter in `anatomy.yaml` derived metrics or directly in `plugins/human/head.py` / `plugins/human/body.py`.
3. No React UI changes are needed for `float`, `integer`, `boolean`, `color`, `vector`, or `string` types—`ControlDock` and `SchemaParameterControl` render them automatically via `ModelDetail` and track values in `App.tsx`'s `extraValues`.
4. Note: `HumanFamilyPlugin.randomize_parameters()` automatically applies a schema-driven fallback for new `float` parameters.

### 3. Add a Built-in Preset
Add a sparse YAML file under `data/models/human/presets/<id>.yaml`:
```yaml
id: my_preset
model_id: human
model_version: "1.0.0"
name: My Preset
subtitle: Short description
values:
  gender: -0.35
  height: 0.2
```
All keys in `values` are validated against `parameters.yaml` at load time; unknown keys fail fast with `SchemaValidationError`.

### 4. Add a New Composable Component
1. Create a subclass of `ComponentPlugin` (`python_backend/models/base.py`) implementing `generate(model, parameters, options, attachments) -> ComponentOutput`.
2. Register it from the family plugin's `get_component_plugins()`.
3. Add a component YAML descriptor under `data/models/<model>/components/<cid>.yaml` declaring `dependencies` and `attachments` (`provides` / `requires`).
4. List the relative path in `manifest.yaml` under `components:`.
5. Run tests; `validate_component_graph()` will verify dependencies, acyclicity, and attachment compatibility.
6. *Frontend note:* `Viewport3D.tsx` currently renders fixed `head` and `body` Three.js meshes (`bust`, `leftEar`, `rightEar`, `leftBrow`, `rightBrow`, `leftLash`, `rightLash`, `torso`, `leftArm`, `rightArm`, `leftLeg`, `rightLeg`). Rendering arbitrary new component meshes in the viewport requires updating `Viewport3D.tsx` and `backendClient.ts`.

### 5. Add a New Model Family Plugin
1. Implement a `ModelFamilyPlugin` subclass (`python_backend/models/base.py`) defining `family_id`, `get_component_plugins()`, and `estimate_export_stats()` (optionally overriding `validate_model()` and `randomize_parameters()`).
2. Register it in `build_default_router()` in `python_backend/server.py` via `registry.register_family(...)`.
3. Create `data/models/<model_id>/` containing `manifest.yaml`, `parameters.yaml`, `components/*.yaml`, and optional `anatomy.yaml`, `profiles.yaml`, `materials.yaml`, `presets/*.yaml`.
4. See `test_custom_family_plugin_registration_without_core_changes` in `python_backend/tests/test_regression.py` for a minimal working example (`OrbFamilyPlugin`).
5. *Frontend note:* `App.tsx` currently hardcodes `fetchModelDetail('human')` — there is no model-selector UI yet.

## Verification Checklist

```bash
python3 -m unittest discover -s python_backend/tests -v
python3 -m compileall -q python_backend
npm run lint
npm run build
node --check electron/main.cjs && node --check electron/preload.cjs && node --check electron/dev.mjs
```

Update the relevant docs in `docs/` (and `docs/project/CHANGELOG.md`) in the same change whenever APIs, schemas, capabilities, or files change.
