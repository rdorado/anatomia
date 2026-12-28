# Technical Debt & Known Issues

Issues are grouped into **verified defects**, **architectural coupling & weaknesses**, **performance concerns**, and **testing/tooling gaps**.

## 1. Verified Defects & Contract Mismatches

### TD-01 — `enum` parameter `options` shape mismatch *(Verified Defect)*
- **Backend:** `python_backend/schemas/parameter_schema.py` defines `options: Tuple[Dict[str, str], ...]` and serializes `{ value, label }` objects (`to_json()` line 136).
- **Frontend:** `src/api/backendClient.ts` line 40 types `options?: string[]`, and `src/components/SchemaParameterControl.tsx` lines 96–148 render each option directly as React `key` and text content.
- **Impact:** Latent today because all 78 `human` parameters are `float`, but adding any `enum` parameter to YAML will break rendering.

### TD-02 — `scope: global` over-invalidates `head` component cache *(Verified Defect)*
- **Where:** `data/models/human/parameters.yaml` marks `height`, `muscleTone`, and `bodyWeight` as `scope: global` (`component: body`, `affectsComponents: [body]`).
- **Behavior:** `CompositionEngine._component_param_subset()` (`python_backend/models/composition.py` lines 61–67) includes every parameter with `pdef.scope == "global"` in **every** component's cache key.
- **Verified fact:** Grepping `python_backend/plugins/human/head.py` and `derivedHeadMetrics` confirms the head generator does **not** read `height`, `muscleTone`, or `bodyWeight`.
- **Impact:** Editing those three body-only sliders unnecessarily invalidates and rebuilds the entire `head` mesh.

### TD-03 — Incomplete capability gating in `ControlDock.tsx` *(Verified Gap)*
- `data/models/human/manifest.yaml` declares `symmetry`, `materials`, `resolution`, `exportObj`, `exportMtl`, `randomization`, `presets`, `customPresets`, `componentVisibility`, `genderQuickSelect`, and `lipTint`.
- `ControlDock.tsx` only gates `supportsFullBody`, `supportsLipTint`, and `head.capabilities.{eyes,brows,lashes,ears}`. Note also that `supportsFullBody` checks `modelDetail.capabilities?.fullBody !== false`, while `manifest.yaml` does not actually define a `fullBody` key.
- **Impact:** A custom model disabling `randomization`, `customPresets`, or `materials` in YAML will still display those controls.

### TD-04 — Silent dropping of unknown keys in `PresetService.create_preset()` *(Verified Behavior)*
- Built-in YAML preset loading (`models/loader.py` lines 140–142) raises `SchemaValidationError` on unknown parameter keys.
- `PresetService.create_preset()` (`services/preset_service.py` line 71) calls `_extract_sparse_values()`, which silently skips keys not in `model.parameters`.
- **Impact:** API clients passing misspelled parameter names receive `201 Created` without those values persisted.

### TD-05 — Unused npm dependencies & outdated package metadata *(Verified)*
- `package.json` includes `@google/genai` (`^2.4.0`) and `dotenv` (`^17.2.3`) even though neither is imported anywhere in `src/`, `server.ts`, `electron/`, or `python_backend/`.
- `package.json` `"name"` is still `"react-example"` and `"version"` is `"0.0.0"`.
- `package.json` `"start": "node server.ts"` relies on Node 22 TypeScript type-stripping (which works only on compatible Node 22.6+ builds; not compiled to JS).

### TD-06 — `electron/main.cjs` does not explicitly pass `--models-dir` *(Low Risk)*
- `electron/main.cjs` line 39 invokes `server.py` without `--models-dir`.
- Today it works because `server.py` defaults to `Path(__file__).resolve().parent.parent / "data" / "models"`, matching `extraResources` layout in `package.json`. Changing either destination path will break packaged builds silently until startup.

## 2. Architectural Coupling & Maintainability

### TD-07 — Legacy modules still coexist with active code
- `python_backend/face_generator.py` (1,145 lines), `body_generator.py` (791 lines), `obj_exporter.py` (260 lines), `params.py` (484 lines), and `mesh_utils.py` (31 lines) remain alongside the refactored `plugins/human/` and `services/`.
- Only `tests/capture_baseline.py` imports them. Maintaining both invites accidental edits to dead code.

### TD-08 — Frontend still tied to `human` head/body structure
- `App.tsx` hardcodes `fetchModelDetail('human')` and maintains separate `face`, `body`, and `extraValues` state objects.
- `Viewport3D.tsx` creates fixed Three.js meshes (`bust`, `leftEar`, ..., `rightLeg`) and reads legacy `data.head` / `data.body` keys instead of iterating generic `data.components`.
- `src/types/faceParams.ts` (704 lines) duplicates defaults, slider definitions, palettes, and presets already present in `data/models/human/*.yaml`.

### TD-09 — `GenerationService.export_obj()` has human-specific part naming & static `.mtl`
- Part labels (`Head_Bust`, `Ear_Left`, `Torso`, etc.) and eyeball sphere synthesis are hardcoded in `services/generation_service.py` lines 332–377 (with a generic fallback for other components).
- `.mtl` export writes static values from `data/models/human/materials.yaml` rather than reflecting active UI skin/lip/hair/iris colors or vertex colors.

### TD-10 — Fixed eye yaw rotation in `Viewport3D.tsx`
- Lines 595 and 599 apply hardcoded `0.035` / `-0.035` rad Y-rotations to left/right eyes rather than reading transform metadata from the backend.

### TD-11 — `human` component plugin file sizes & `metrics.py` mapping
- `python_backend/plugins/human/head.py` is 1,153 lines and `plugins/human/body.py` is 668 lines; `plugins/human/metrics.py` manually maps 60 `snake_case` YAML metric keys to legacy `camelCase` dict keys.

### TD-12 — Cache fingerprint boundary for `materials.yaml` *(Design Note)*
- `ModelLoader._dir_signature()` watches all `*.yaml` files so edits to `materials.yaml` reload cleanly, and `CompositionEngine._data_fingerprint()` hashes `anatomy`, `profiles`, and `resolutions` (not `materials`, which is correct for geometry caching—noted here so future developers don't store geometry-affecting constants inside `materials.yaml`).

## 3. Performance Concerns

- **Pure-Python per-vertex loops:** At `high` resolution, `defaults_high_full` (`54,589` verts / `105,076` tris) takes ~`1.37s` per uncached full build.
- **No incremental streaming or WebWorker offload for base64 decoding:** Base64 decoding (`decodeBase64ToBytes`) uses a character-by-character `atob()` JS loop on the main thread for every rebuild.
- **Small fixed LRU cache (`max_cache_entries = 32`):** Rapidly toggling resolutions/finishes/presets can evict cached entries quickly, though memory footprint stays bounded.
- **Re-reading `presets.json` on every request:** Acceptable for small local preset files; may warrant caching if preset libraries grow large.

## 4. Testing & Tooling Gaps

- No frontend unit/component tests or Playwright E2E tests.
- No automated OBJ/MTL structural validation test.
- `baseline.json["benchmarks"]` contains two `tracemalloc`-skewed outliers (`defaults_low_full`, `defaults_medium_head`).
- `test_benchmarks_against_baseline` logs timings without enforcing regression thresholds.
- No CI workflow or Git repository history present in this workspace.
- Error handling in `App.tsx` silently swallows failed randomization/preset create/delete requests (`catch(() => {})`).
