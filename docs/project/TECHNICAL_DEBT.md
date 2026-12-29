# Technical Debt & Known Issues

Issues are grouped into **verified defects**, **architectural coupling & weaknesses**, **performance concerns**, and **testing/tooling gaps**.

## 1. Verified Defects & Contract Mismatches

### TD-01 — `enum` parameter `options` shape mismatch *(Resolved — Milestone 1.2)*
- Fixed in `src/api/backendClient.ts` (`ParameterOption { value, label }`, `vectorSize`), `src/components/SchemaParameterControl.tsx`, and `python_backend/schemas/parameter_schema.py` (duplicate/empty option validation). Verified by backend unit tests and `tests/frontend/schema_and_client.test.ts`.

### TD-02 — `scope: global` over-invalidates `head` component cache *(Resolved — Milestone 1.2)*
- Changed `height`, `muscleTone`, and `bodyWeight` from `scope: global` to `scope: component` in `data/models/human/parameters.yaml`. Verified in `test_parameter_scope_invalidation_mutation_safety_and_concurrency`.

### TD-03 — Incomplete capability gating in `ControlDock.tsx` *(Verified Gap)*
- `data/models/human/manifest.yaml` declares `symmetry`, `materials`, `resolution`, `exportObj`, `exportMtl`, `randomization`, `presets`, `customPresets`, `componentVisibility`, `genderQuickSelect`, and `lipTint`.
- `ControlDock.tsx` only gates `supportsFullBody`, `supportsLipTint`, and `head.capabilities.{eyes,brows,lashes,ears}`. Note also that `supportsFullBody` checks `modelDetail.capabilities?.fullBody !== false`, while `manifest.yaml` does not actually define a `fullBody` key.
- **Impact:** A custom model disabling `randomization`, `customPresets`, or `materials` in YAML will still display those controls.

### TD-04 — Silent dropping of unknown keys in `PresetService.create_preset()` *(Resolved — Milestone 1.2)*
- `PresetService.create_preset()` now rejects unknown parameters and invalid values via `ParameterDefinition.validate_value()` (HTTP `400`), while keeping `_normalize_record()` forgiving for existing/legacy records.

### TD-05 — Package metadata & Node runtime note *(Partially Resolved — Milestone 1.1/1.2)*
- Unused `@google/genai` and `dotenv` were removed from `package.json`, and `bun.lock` was verified synced with `bun install --frozen-lockfile` (`dotenv` remains only transitively under `electron-builder`).
- `package.json` `"name"` is still `"react-example"` and `"version"` is `"0.0.0"`.
- `package.json` `"start": "node server.ts"` relies on Node 22 TypeScript type-stripping (which works only on compatible Node 22.6+ builds; not compiled to JS).

### TD-06 — `electron/main.cjs` does not explicitly pass `--models-dir` *(Low Risk)*
- `electron/main.cjs` line 39 invokes `server.py` without `--models-dir`.
- Today it works because `server.py` defaults to `Path(__file__).resolve().parent.parent / "data" / "models"`, matching `extraResources` layout in `package.json`. Changing either destination path will break packaged builds silently until startup.

### TD-13 — `visibleWhen` schema format discrepancy *(Low Risk, Latent)*
- `python_backend/schemas/parameter_schema.py` line 349 validates `visible_when.get("parameter")`, whereas `SchemaParameterControl.tsx` (`isParameterVisible`) evaluates `{ [depKey]: expectedValue }`. Latent today because `human` defines no `visibleWhen` rules.

## 2. Architectural Coupling & Maintainability

### TD-07 — Legacy modules still coexist with active code
- `python_backend/face_generator.py` (1,145 lines), `body_generator.py` (791 lines), `params.py` (484 lines), and `mesh_utils.py` (31 lines) remain alongside `plugins/human/` and `services/`. (`obj_exporter.py` was removed in Milestone 1.1.)
- Only `tests/capture_baseline.py` and legacy-equivalence tests import them. Maintaining both invites accidental edits to test-only code.

### TD-08 — Frontend still tied to `human` head/body structure
- `App.tsx` hardcodes `fetchModelDetail('human')` and maintains separate `face`, `body`, and `extraValues` state objects.
- `Viewport3D.tsx` creates fixed Three.js meshes (`bust`, `leftEar`, ..., `rightLeg`) and reads legacy `data.head` / `data.body` keys instead of iterating generic `data.components`.
- `src/types/faceParams.ts` (704 lines) duplicates defaults, slider definitions, palettes, and presets already present in `data/models/human/*.yaml` (verified in sync as of Milestone 1.2).

### TD-09 — `GenerationService.export_obj()` has human-specific part naming & static `.mtl`
- Part labels (`Head_Bust`, `Ear_Left`, `Torso`, etc.) and eyeball sphere synthesis are hardcoded in `services/generation_service.py` lines 332–377 (with a generic fallback for other components).
- `.mtl` export writes static values from `data/models/human/materials.yaml` rather than reflecting active UI skin/lip/hair/iris colors or vertex colors.

### TD-10 — Fixed eye yaw rotation in `Viewport3D.tsx`
- Lines 595 and 599 apply hardcoded `0.035` / `-0.035` rad Y-rotations to left/right eyes rather than reading transform metadata from the backend.

### TD-11 — `human` component plugin file sizes & `metrics.py` mapping
- `python_backend/plugins/human/head.py` is 1,153 lines and `plugins/human/body.py` is 668 lines; `plugins/human/metrics.py` manually maps 60 `snake_case` YAML metric keys to legacy `camelCase` dict keys.

### TD-12 — Cache fingerprint boundary for `materials.yaml` *(Updated — ANAT-224A)*
- `ModelLoader._dir_signature()` watches all `*.yaml` files (mtime + size) and exposes `ModelLoader.invalidate_model()`, while `CompositionEngine._data_fingerprint()` hashes `anatomy`, `profiles`, `resolutions`, and `model.model_revision` (when present) and exposes `CompositionEngine.invalidate_model()` alongside `plugins/human/metrics.invalidate_model_graphs()`. Edits to `materials.yaml` via `update_draft_files()` advance `modelRevision` and surgically invalidate only the modified model's caches; future contributors should still keep geometry-affecting constants in `anatomy.yaml`/`profiles.yaml`.

### TD-14 — Cross-platform locking & snapshot cleanup nuances *(Design Note — ANAT-224A)*
- **Windows vs POSIX locking:** `DraftStorage.draft_lock()` uses `fcntl.flock` on POSIX and falls back to `msvcrt.locking` on Windows (byte-range lock on a single byte of the lock file, which has not been runtime-verified on native Windows in this Linux environment).
- **Directory `fsync` & deferred cleanup on Windows:** `os.fsync()` on directory file descriptors is supported on POSIX/Linux only (`_fsync_directory_best_effort()` is a best-effort no-op where unsupported). On Windows, if a concurrent reader holds an open file handle inside a superseded `revisions/<old_snap>/` directory during post-commit cleanup, `shutil.rmtree(..., ignore_errors=True)` defers deletion until a subsequent commit or `DraftStorage.recover_draft()` call.

## 3. Performance Concerns

- **Pure-Python per-vertex loops:** At `high` resolution, `defaults_high_full` (`54,589` verts / `105,076` tris) takes ~`2.2–2.3s` per uncached full build in this container.
- **No incremental streaming or WebWorker offload for base64 decoding:** Base64 decoding (`decodeBase64ToBytes`) uses a character-by-character `atob()` JS loop on the main thread for every rebuild.
- **Small fixed LRU cache (`max_cache_entries = 32`):** Rapidly toggling resolutions/finishes/presets can evict cached entries quickly, though memory footprint stays bounded. Cache hits now clone buffers/metadata (`0.97ms` on `low_full`) for mutation safety.
- **Re-reading `presets.json` on every request:** Acceptable for small local preset files; may warrant caching if preset libraries grow large.

## 4. Testing & Tooling Gaps

- No DOM interaction tests (`jsdom`/Playwright) or WebGL visual screenshot tests yet (frontend suite covers SSR + client transport).
- No Electron GUI / native dialog tests in headless Linux.
- `baseline.json["benchmarks"]` contains two `tracemalloc`-skewed outliers (`defaults_low_full`, `defaults_medium_head`).
- `test_benchmarks_against_baseline` and `test_performance_baseline.py` log timings without enforcing regression thresholds.
- No CI workflow or Git repository history present in this workspace.
- Error handling in `App.tsx` silently swallows failed randomization/preset create/delete requests (`catch(() => {})`).
