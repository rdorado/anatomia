# Current Implementation Status

This document distinguishes between **code existence** and **verified runtime/test coverage**. Last verified against the repository on `2026-12-28`.

## Implemented & Verified

| Area | Details | Verification |
| :--- | :--- | :--- |
| Pure-Python safe YAML loader | `core/serialization/yaml_loader.py` rejects tags, anchors, aliases, tabs, duplicate keys, `.inf`/`.nan` | Automated unit test (`SecurityAndValidationTests`, `YAMLLoaderTests`) |
| Safe derived-metric evaluator | `core/expressions.py` AST allow-list with topological sort, cycle detection, overflow/div-by-zero/domain/`isfinite` guards returning `ExpressionError` | Automated unit tests (`SecurityAndValidationTests`, `ExpressionGraphTests`) |
| Human YAML model data | `data/models/human/` (manifest, 12 categories, 78 float params with verified scopes, 84 derived metrics, profiles, materials, 2 components, 6 sparse presets) | Loaded & verified in `BaselineRegressionTests` (`test_human_model_schema_integrity`) + `DataDrivenAndExtensibilityTests` |
| Plugin registry & composition DAG | `PluginRegistry`, `CompositionEngine`, `AttachmentPoint` (`neck_base`), topological ordering, mutation-safe LRU cache (32), bounded metric graph LRU cache (64) | Automated tests incl. synthetic `OrbFamilyPlugin`, mutation safety, concurrency, and fixed scope invalidation |
| Human procedural generators | `plugins/human/head.py` & `body.py` producing 112/112 meshes identical (SHA-256) to pre-refactor `baseline.json` | Automated regression test (`11/11` cases) |
| Preset validation & legacy migration | `PresetService.create_preset()` rejects unknown parameters & invalid values (`400`); forgiving reads migrate legacy `{face, body}` JSON into sparse `schemaVersion: "1.0"` | Automated tests (`test_persistence_and_security.py`, `test_api_and_e2e.py`, `test_regression.py`) |
| HTTP API & legacy aliases | `/api/models/*`, `/api/health`, canonical catalog discovery (`GET /api/models` with `name`, `status`, `available`, `components`, `errors`, `?status=`, `?publishedOnly=`, duplicate/plugin/corrupt isolation), `ModelNotFoundError` → `404`, genuine internal `KeyError` → `500`, security boundaries (`400`/`403`/`404`/`413`), plus backwards-compatible `/api/*` routes | Automated tests (`test_model_catalog.py`, `HttpApiSmokeTests`, `ApiSecurityAndE2ETests`) |
| Wavefront OBJ / MTL export | `GenerationService.export_obj()` & `estimate_stats()` supporting human and arbitrary non-human component models, capability checks (`exportObj`/`exportMtl`), custom MTL resolution, stats fallback, structural OBJ/MTL validity | Automated tests (`test_components_and_export.py`, `test_model_aware_generation_export.py`) |
| Frontend schema, generation, & export client | `SchemaParameterControl` SSR (7 types, canonical `{ value, label }` enums, `vectorSize` 2/3/4, `isParameterVisible` rules), `modelParameters.ts`, `modelGeneration.ts` (schema-scoped generation/export requests, cache keys, compatibility checks), dynamic `ControlDock` & `ExportModal` SSR (human, non-human, `exportObj: false`), `backendClient.ts` catalog & generic `decodeGeneratedModelResponse()` / `generateModelMesh()` | Automated tests (`schema_and_client.test.ts` — 4/4, `model_aware_parameters.test.ts` — 11/11, `model_aware_generation_export.test.ts` — 11/11) |
| Workspace architecture & Developer Mode shell | `WorkspaceId` (`sculpt \| developer`), `WorkspaceSelector`, `WorkspaceManager` (keeps `SculptWorkspace` mounted/hidden), independent model selection & per-model schema-scoped state/undo/redo (`src/workspaces/modelSelectionState.ts`), shared `ModelSelector` (`src/components/ModelSelector.tsx`), read-only `ModelInspector` (`src/workspaces/developer/ModelInspector.tsx`), `DeveloperToolbar` (disabled planned tools), `DeveloperWorkspace`, shared `Viewport3D` (generic component rendering, compatibility validation, stale-response protection, `ViewportConfiguration`), Sculpt-scoped shortcuts | Automated tests (`workspaces.test.ts` — 7/7, `model_selection_state.test.ts` — 6/6, `model_selector.test.ts` — 7/7, `model_inspector.test.ts` — 4/4) |
| Backend E2E lifecycle | Standalone `server.py` startup, model load, generation, preset save/reload, atomic write, OBJ export, delete | Automated E2E test (`tests/e2e/web_smoke.test.ts` — 1/1) |
| Web preview bridge | `server.ts` Express + Vite middleware + `/api` proxy on port `3000` | Live `GET /api/health` and `GET /api/models` (incl. filters) verified |
| TypeScript, Vite & lockfile | `src/` compiles cleanly with `base: './'`; `bun.lock` verified frozen against `package.json` | `npm run lint`, `npm run build`, `bun install --frozen-lockfile` |

## Implemented (Code Exists, Not Automatically Tested)

- **Interactive React/WebGL UI:** `App.tsx`, `ControlDock.tsx`, `ExportModal.tsx`, `Viewport3D.tsx`, and `src/three/materials.ts` compile cleanly (with SSR assertions for `ControlDock`, `SchemaParameterControl`, `ModelSelector`, `ModelInspector`, and workspaces). No headless browser/WebGL DOM interaction tests exist yet.
- **Electron desktop shell & packaging:** `electron/main.cjs`, `electron/preload.cjs`, `electron/dev.mjs`, and `package.json` `build.extraResources` pass `node --check`. **Cannot be interactively launched or packaged-tested in this headless Linux container (`NOT VERIFIED`).**

## Partially Implemented

- **Capability-gated UI:** `ExportModal.tsx` and `ControlDock.tsx` honor `exportObj`, `exportMtl`, `componentIds.includes('body')` / `fullBody`, `genderQuickSelect`, `presets`, `customPresets`, `randomization`, and `head.capabilities.{ears,eyes,brows,lashes,lipTint}`. Flags `symmetry`, `materials`, `resolution`, and `componentVisibility` remain declared in `manifest.yaml` without dedicated toggles yet.
- **Generic multi-component / multi-model frontend:** Backend and frontend now support model-aware catalog discovery, workspace-specific model selection, Developer Mode read-only inspection, Sculpt Mode dynamic parameters, generic component geometry decoding/rendering in `Viewport3D`, and model-aware OBJ export in `ExportModal` (ANAT-201–206). Dedicated model-switching compatibility & recovery flows and cross-model integration documentation remain planned for ANAT-207–208.
- **Schema parameter types in UI:** `SchemaParameterControl.tsx` and `ControlDock.tsx` dynamically render and validate all 7 types (`float`, `integer`, `boolean`, `enum`, `color`, `vector`, `string`) with scalar, array, and operator `visibleWhen` rules; the bundled `human` model currently uses only `float` parameters.
- **Version migration pipeline:** `manifest.yaml` defines a placeholder `0.9.0 -> 1.0.0` migration with empty `renames`/`removed`/`defaults`. `PresetService.migrate_preset_values()` is unit-tested with synthetic `MigrationSpec` data (`test_persistence_and_security.py`), while live models only exercise legacy `{face, body}` flattening.

## Legacy / Migration Status (Updated Milestone 1.3)

- **Removed (`VERIFIED UNUSED`):** `python_backend/obj_exporter.py` deleted; unused `@google/genai` and `dotenv` removed from `package.json` (`bun.lock` verified synced via `bun install --frozen-lockfile`). See [LEGACY_CODE_AUDIT.md](LEGACY_CODE_AUDIT.md), [ARCHITECTURE_VALIDATION.md](ARCHITECTURE_VALIDATION.md), and [DEVELOPER_MODE.md](../architecture/DEVELOPER_MODE.md).
- **Retained (`TEST-ONLY` / `COMPATIBILITY`):** `python_backend/face_generator.py`, `body_generator.py`, `params.py`, and `mesh_utils.py` remain because `capture_baseline.py` and legacy-equivalence tests import them.
- `src/types/faceParams.ts` retains static defaults, slider metadata, palettes, and presets as active pre-load fallback strictly for the `human` model (verified in sync with `data/models/human/parameters.yaml`).

## Not Implemented / Missing

- Developer Mode authoring tools (mesh import, vertex/edge/face selection, hierarchical semantic regions, custom bindings, dynamic parameter creation, deformation operators, model library management).
- Model switching compatibility & fallback recovery UX (ANAT-207) and Phase 2.1 end-to-end integration test suite (ANAT-208).
- Vertex-color export or active material color baking in `.obj` / `.mtl` exports (only static `materials.yaml` `mtl` values are written).
- Symmetry toggle UI, pose/rigging/skeleton export, glTF/FBX export, or texture map export.
- Interactive DOM / WebGL browser E2E tests (Playwright / `jsdom`) and Electron GUI tests.
- CI configuration (`.github/` or similar).
- Git repository metadata (`.git` is absent in this workspace snapshot).

## Known Limitations & Environment Constraints

- Electron desktop GUI and OS native save dialogs (`dialog.showSaveDialog`, `shell.showItemInFolder`) cannot be verified in headless Linux.
- Target machines running packaged Electron builds must have Python `3.10+` installed externally; Python is not embedded in the installer.
- High-resolution full-body generation runs on pure Python (~`2.3–2.6s` in this container for `54,589` verts / `105,076` tris), which can feel sluggish while scrubbing sliders on `High` density.
