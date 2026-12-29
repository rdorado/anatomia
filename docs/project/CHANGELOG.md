# Changelog

> **Git history notice:** This workspace does not contain a `.git` repository (`git log` returns `fatal: not a git repository`). No historical commits or release dates can be reconstructed from Git. Entries below reflect only changes directly evidenced by the current codebase and documentation.

## [ANAT-222B — Create Draft from Existing Model (Provenance, Continuity & Hardening)] — 2026-12-29

### Added & Updated
- Canonical structured informational provenance (`derived_from: { model_id, model_version, origin, draft_id? }` in `manifest.yaml`, exposed as `derivedFrom` alongside backwards-compatible `source*` fields) in `python_backend/models/loader.py`, `python_backend/schemas/model_schema.py`, `python_backend/services/draft_service.py`, `src/api/backendClient.ts`, and read-only `ModelInspector.tsx` (including source `draftId` when cloned from another draft) with zero runtime dependency on the source model.
- Preserved source semantic `model_version` on cloned drafts in `python_backend/services/draft_service.py` (`_preserve_source_version()`).
- Path and traceback sanitization (`_sanitize_api_error()`) in `python_backend/api/router.py` and `exc.strerror`-based I/O error formatting in `python_backend/services/draft_service.py` so API error responses never leak internal filesystem paths or stack traces.
- Developer Mode viewport & selection continuity on draft creation: `selectCreatedDraftInDeveloper()` (`src/workspaces/developer/createDraftWorkflow.ts`) carries over compatible `visibleComponentIds`, `activeComponentId`, `visualizationMode`, and `showVertices` (safely reconciling if component structure differs), while `shouldPreserveDeveloperCamera()` (`src/workspaces/developer/developerPreview.ts`) and `previewPreserveCameraModelId` (`src/components/Viewport3D.tsx`, `src/App.tsx`) preserve the current Developer camera pose when bounds match.
- Expanded automated tests in `python_backend/tests/test_draft_creation.py` (10 tests: preserved version, `derived_from`, source-draft deletion independence, minimal non-human `orb_v1` adaptive copy, `PermissionError` → HTTP `403`, path/traceback leak assertions) and `tests/frontend/draft_creation.test.ts` (6 tests: `derivedFrom` + source `draftId`, `selectCreatedDraftInDeveloper` preservation & reconciliation, `shouldPreserveDeveloperCamera`, `Viewport3D` stale-response guard; 88 frontend, 70 backend, 2 E2E total).

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), and Sculpt Mode rendering/state. No draft editing, geometry editing, or publishing implemented.

---

## [Developer Mode Topology Visualization Controls] — 2026-12-28

### Added
- Pure topology visualization module `src/workspaces/developer/developerTopology.ts` implementing the 4 Developer Mode display modes (`solid`, `wireframe`, `wireframe-vertices` [default], `solid-wireframe`), `resolveVisualizationVisibility()`, `resolveVertexPointSize()`, `summarizeTopologyParts()`, and `buildTopologyEdgeGeometry()` (deduplicated topology edges including internal triangulation edges across indexed, non-indexed, sphere primitive, and empty `BufferGeometry` inputs while reusing the source `position` `BufferAttribute` directly and safely detaching it prior to index-buffer disposal).
- Preserved `visualizationMode` (default `'wireframe-vertices'`) and `showVertices` (default `true`) state and pure reducers (`setDeveloperVisualizationMode`, `setDeveloperShowVertices`, `toggleDeveloperShowVertices`) in `src/workspaces/developer/DeveloperWorkspaceState.ts` independent from active component, component visibility, and Sculpt Mode state.
- Compact visualization mode selector (`Display`) and `Hide/Show Vertices` toggle in `src/workspaces/developer/DeveloperToolbar.tsx` (while keeping all planned editing tools disabled) wired through `DeveloperWorkspace.tsx` and `src/App.tsx`.
- Isolated Developer Mode topology rendering (`THREE.LineSegments` + `THREE.Points` with `polygonOffset` solid materials, shared sphere-primitive edge topology, component transform parity, adaptive high-resolution point sizing, and full disposal on cleanup) in `src/components/Viewport3D.tsx` without rebuilding topology on camera movement or affecting Sculpt Mode.
- Automated tests in `tests/frontend/developer_topology.test.ts` (11 tests; 87 frontend, 69 backend, 2 E2E total) plus updated `tests/frontend/workspaces.test.ts`.

### Unchanged
- Sculpt Mode rendering, camera presets, and state; `data/models/human/` and `baseline.json` (11/11 regression cases SHA-256 identical); no geometry selection or mesh editing implemented yet.

---

## [ANAT-222A — Developer Mode Component Selection and Preview] — 2026-12-28

### Added
- Model-independent Developer Mode component discovery, transitive dependency planning, and state management in `src/workspaces/developer/developerComponents.ts` (`discoverModelComponents`, `getDefaultVisibleComponentIds`, `getDefaultActiveComponentId`, `resolveComponentGenerationPlan`, `reconcileDeveloperComponentsForModel`, `setDeveloperVisibleComponents`, `toggleDeveloperComponentVisibility`, `showAllDeveloperComponents`, `hideAllDeveloperComponents`, `soloDeveloperComponent`, `setDeveloperActiveComponent`) with zero hardcoded human component names.
- Extended `DeveloperWorkspaceState` (`src/workspaces/developer/DeveloperWorkspaceState.ts`) and `selectDeveloperModel()` (`src/workspaces/modelSelectionState.ts`) with isolated per-model `visibleComponentIds`, `activeComponentId`, `componentError`, and `componentsByModelId` preserved across model and workspace switches.
- Metadata-driven `ComponentSelectorPanel` (`src/workspaces/developer/ComponentSelectorPanel.tsx`) integrated into `DeveloperWorkspace.tsx` (while keeping `ModelInspector.tsx` strictly read-only) with **Show All**, **Hide All**, **Frame**, per-component visibility toggles, single-click **Only** soloing, independent `activeComponentId` targeting, dependency metadata, hidden-dependency `"Resolved internally"` cues, and actionable loading/empty/error alerts.
- Upgraded `src/workspaces/developer/developerPreview.ts` and `src/components/Viewport3D.tsx` for visible-only bounds computation (`computeVisibleDeveloperBounds()`), pure bounds-based framing (`computeDeveloperCameraPose()`), missing component geometry validation (`validateVisibleComponentsPresent()`), hidden upstream dependency exclusion (e.g., generating `head` internally for `neck_base` when previewing `body` only while keeping `head` hidden and excluded from bounds), subtle active-component highlight materials (`devActivePrimaryMat`/`devActiveHairMat`), instant cache-hit toggling for identical dependency closures (Full character ↔ Body only), and stale async protection (`devAbort` + `devGenerationGuard`).
- Strict unknown-component validation in `python_backend/services/generation_service.py` (`GenerationService._resolve_components()`) raising `ValueError` (HTTP `400`) when unknown component IDs are requested instead of silently falling back to defaults.
- Automated tests: `tests/frontend/developer_components.test.ts` (10 tests; 75 total frontend tests) and `python_backend/tests/test_developer_component_preview.py` (3 tests; 69 total backend tests, 2 E2E).
- Documentation updated: `DEVELOPER_MODE.md`, `FRONTEND.md`, `GENERATION_PIPELINE.md`, `CURRENT_STATUS.md`, and `CHANGELOG.md`.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), Sculpt Mode rendering/state, and `ModelInspector.tsx` read-only contract. No geometry editing, mesh selection, semantic regions, bindings, deformers, draft metadata editing (ANAT-223), or publishing introduced.

---

## [ANAT-222 — Create Draft from Existing Model] — 2026-12-28

### Added
- Pure-Python safe YAML serializer `dump_yaml()` in `python_backend/core/serialization/yaml_loader.py` supporting deterministic round-tripping through `load_yaml_string()`.
- Optional draft provenance metadata (`source_model_id`, `source_model_version`, `source_origin`, `source_draft_id`) parsed/validated in `python_backend/models/loader.py`, serialized in `python_backend/schemas/model_schema.py` (`sourceModelId`, `sourceModelVersion`, `sourceOrigin`, `sourceDraftId`), typed in `src/api/backendClient.ts`, and displayed read-only (`Based on`) in `ModelInspector.tsx`.
- Focused draft creation service `python_backend/services/draft_service.py` (`DraftService`) and API endpoint `POST /api/models/{model_id}/drafts` (`python_backend/api/router.py`, wired in `python_backend/server.py`) supporting cloning from packaged models or existing user-defined drafts with unique `draft_id`/`model_id` generation, selective whitelisted file copying (excluding temporary/unrelated/symlinked files), preset reference updates, pre-commit schema/plugin validation, atomic staging with rollback, and controlled HTTP errors (`400`, `403`, `404`, `409`, `500`).
- Developer Mode draft creation UI & workflow: `createModelDraft()` in `src/api/backendClient.ts`, `src/workspaces/developer/createDraftWorkflow.ts` (eligibility, validation, duplicate-submission guard, catalog-refresh + selection coordinator), `src/workspaces/developer/CreateDraftModal.tsx`, **Create Draft** button in `DeveloperWorkspace.tsx`, and `refreshModelCatalog()` / `handleCreateDraft()` in `src/App.tsx` keeping Sculpt Mode selection untouched.
- Automated tests: `python_backend/tests/test_draft_creation.py` (9 backend/HTTP tests; 66 total backend tests) and `tests/frontend/draft_creation.test.ts` (5 frontend workflow/UI tests; 64 total frontend tests, 2 E2E).
- Documentation updated: `DRAFT_MODELS.md`, `API.md`, `DEVELOPER_MODE.md`, `CURRENT_STATUS.md`, `CHANGELOG.md`, and `PROJECT_CONTEXT.md`.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, and `baseline.json` (11/11 regression cases SHA-256 identical). No draft metadata/parameter editors, mesh import, semantic regions, bindings, deformers, or publishing introduced.

---

## [ANAT-221 — Draft Model Storage and Lifecycle] — 2026-12-28

### Added
- Dedicated user-writable draft storage module `python_backend/models/draft_storage.py` managing `ANATOMIA_DATA_DIR/models/drafts/<draft_id>/` with strict identifier validation (`validate_safe_identifier`), semantic version & timezone-aware ISO-8601 timestamp validation, path confinement (`assert_path_within_root`), symlink rejection, packaged-directory overlap prevention, hidden staging exclusion (`.staging-*.tmp`), and atomic write primitives (`write_text_atomic`, `write_json_atomic`, `stage_draft_directory`).
- Origin (`"packaged"` | `"user-defined"`) and optional draft metadata (`draft_id`, `created_at`, `updated_at`) on `ModelDefinition` (`python_backend/schemas/model_schema.py`) and JSON summary/detail payloads (`origin`, `draftId`, `createdAt`, `updatedAt`), mirrored in TypeScript `ModelSummary` / `ModelCatalogError` (`src/api/backendClient.ts`).
- Multi-source packaged-first discovery in `ModelLoader` (`python_backend/models/loader.py`), `ModelService.list_catalog()` (`python_backend/services/model_service.py`), and `build_default_router()` (`python_backend/server.py`), enforcing strict draft validation (`status: draft`, matching `draft_id`, non-spoofed `origin`, component path/symlink confinement) while isolating invalid, incomplete, unreadable, duplicate, or missing-plugin drafts in `errors[]` without crashing or shadowing packaged models.
- Clean `DraftStorageError` and `PermissionError` HTTP error mapping (`422` / `400` / `403`) in `python_backend/api/router.py`.
- Automated tests: `python_backend/tests/test_draft_storage_and_lifecycle.py` (8 comprehensive backend/HTTP tests; 57 total backend tests) and `tests/frontend/draft_model_catalog_compatibility.test.ts` (2 frontend Sculpt/Developer/ModelInspector compatibility tests; 59 total frontend tests, 2 E2E).
- Architecture documentation `docs/architecture/DRAFT_MODELS.md` plus updates across `DATA_MODEL.md`, `API.md`, `DEVELOPER_MODE.md`, `CURRENT_STATUS.md`, `ROADMAP.md`, and `PROJECT_CONTEXT.md`.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), and `ModelInspector.tsx` (displays user-defined draft origin & metadata without modification). No draft creation, editing UI/endpoints, mesh import, or publishing introduced.

---

## [Phase 2.1 Acceptance — Isolated Multi-Model Live API Integration] — 2026-12-28

### Added
- Isolated multi-model end-to-end API integration suite `tests/e2e/model_selection_integration.test.ts` (`2/2` E2E tests total) spawning a real `python_backend/server.py` against temporary synthetic models (`synth_bust`, `synth_figure`, `synth_draft`, `synth_unavailable`) strictly under `os.tmpdir()` and driving real `src/api/backendClient.ts`, `src/workspaces/modelSelectionState.ts`, `src/workspaces/sculpt/{modelGeneration,cameraFraming}.ts`, and SSR UI checks across all 9 workflows: catalog discovery, model selection, schema loading, parameter customization, geometry generation, model switching, state restoration, OBJ/MTL export, and unavailable-model recovery.

### Fixed
- Guarded body/limb segment lookups inside `HumanFamilyPlugin.estimate_export_stats()` (`python_backend/plugins/human/plugin.py`) behind `include_body` and `body` component presence so head-only human-family models without body resolution keys estimate export stats cleanly.
- Validated `model.plugin` registration in `CompositionEngine.generate()` (`python_backend/models/composition.py`) and caught `PluginNotFoundError` in `APIRouter.handle_post()` (`python_backend/api/router.py`) so requests targeting models with unregistered family plugins return HTTP `400` with a clear error message instead of bypassing validation or returning `500`.

### Unchanged
- `data/models/` contains only `human` (zero synthetic models installed in production data); procedural human geometry algorithms and `baseline.json` remain unchanged (`11/11` SHA-256 identical). Note: live browser DOM and WebGL canvas interaction remain unverified in headless Linux.

---

## [ANAT-207 — Model Switching and Compatibility Handling] — 2026-12-28

### Added
- Pure bounds-based camera framing and viewport range module `src/workspaces/sculpt/cameraFraming.ts` (`computeDecodedModelBounds()`, `computeBoundsCameraPose()`, `computeViewportClipAndLightRange()`) computing world-space bounds across mesh geometry, sphere primitives, and component `Matrix4` transforms while safely handling empty, degenerate, or non-finite geometry.
- Model availability & catalog reconciliation helpers in `src/workspaces/modelSelectionState.ts` (`isModelSculptSupported()`, `getSelectableSculptModelIds()`, `reconcileSculptSelectionWithCatalog()`, `reconcileDeveloperSelectionWithCatalog()`) enforcing published + available + Sculpt-supported filtering and safely recovering when an active model is removed or invalidated while selected.
- Bounds-based non-human camera framing and dynamic clip/orbit/floor/shadow scaling in `src/components/Viewport3D.tsx` (auto-framing strictly once on model switch without slider camera jumps, restoring exact `HEAD_CAMERA_PRESETS` / `BODY_CAMERA_PRESETS` and clip limits when returning to `human`, preserving independent `sculpt`/`developer` camera states, and clearing stale meshes when `selectionError` targets the active model).
- Catalog reconciliation and stale-response guards (`handleRandomize`, `handleStatsChange` `statsModelId`, `activeModelSelectionError`) in `src/App.tsx`, Sculpt capability filtering in `src/components/ModelSelector.tsx`, and active `selectionError` blocking + transient `exportError` clearing on option changes in `src/components/ExportModal.tsx` and `src/workspaces/sculpt/SculptWorkspace.tsx`.
- Graceful client-disconnect handling (`BrokenPipeError`, `ConnectionResetError`, `ConnectionAbortedError`) in `python_backend/server.py` and stable initial `human` cache keys in `src/workspaces/sculpt/modelGeneration.ts`.
- Automated tests in `tests/frontend/model_switching_compatibility.test.ts` (7 new tests; 57 total frontend tests) and `test_client_disconnect_handled_gracefully` in `python_backend/tests/test_api_and_e2e.py` (49 total backend tests, 1 E2E).

### Unchanged
- Procedural human geometry algorithms, `data/models/human/`, and `python_backend/tests/fixtures/baseline.json` (11/11 regression cases SHA-256 identical); no fake models added to `data/models/` and no model authoring, mesh import, or new export formats introduced.

---

## [ANAT-206 — Model-Aware Generation and Export] — 2026-12-28

### Added
- Generic model-independent geometry representation and decoder (`DecodedModelMesh`, `DecodedComponentGeometry`, `DecodedComponentMeshPart`, `ModelCompatibilityError`, `decodeGeneratedModelResponse()`, `generateModelMesh()`) in `src/api/backendClient.ts`, preserving legacy `generateCharacterMesh()` and human `head`/`body` compatibility.
- Pure model-aware generation, compatibility validation, cache keying, and export request builders in `src/workspaces/sculpt/modelGeneration.ts` (`buildModelGenerationRequest()`, `buildGenerationCacheKey()`, `resolvePartMaterialSlot()`, `validateDecodedModelCompatibility()`, `resolveComponentsWithDependencies()`, `buildExportStatsRequest()`, `buildModelExportRequest()`, `getDefaultExportFilename()`).
- Refactored `src/components/Viewport3D.tsx` to render dynamic decoded component parts (mesh buffers, sphere primitives, per-part transforms, material slots, visibility keys, wireframe overlays), validate geometry/material compatibility with `role="alert"` error reporting, immediately invalidate stale meshes on model switches, deduplicate requests via model-scoped cache keys, and guard against out-of-order async responses with `AbortController` + `createAsyncRequestGuard()`.
- Updated `src/components/ExportModal.tsx` and `src/workspaces/sculpt/SculptWorkspace.tsx` to bind OBJ stats and export to `selectedModelId`, schema-scoped `parameterValues`, dynamic component checkboxes with dependency resolution, `exportObj`/`exportMtl` capability enforcement, model-aware default filenames, and abort/guard protection across model switches.
- Backend generic enhancements in `python_backend/models/base.py` (`ComponentOutput.__post_init__` mesh count auto-sum), `python_backend/models/composition.py` (generic `ground_y` bounding-box fallback), and `python_backend/services/generation_service.py` (cached `estimate_stats()` fallback, `exportObj`/`exportMtl` capability checks, and non-human OBJ headers/material lookup) while keeping human output identical.
- Automated tests in `tests/frontend/model_aware_generation_export.test.ts` (11 new tests; 50 total frontend tests) and `python_backend/tests/test_model_aware_generation_export.py` (4 new tests; 48 total backend tests, 1 E2E).

### Unchanged
- Procedural human geometry algorithms, `data/models/human/`, and `python_backend/tests/fixtures/baseline.json` (11/11 regression cases SHA-256 identical); no fake models added to `data/models/` and no new export formats introduced.

---

## [ANAT-205 — Sculpt Mode Model-Aware Parameters] — 2026-12-28

### Added
- Pure model-aware parameter module `src/workspaces/sculpt/modelParameters.ts` providing schema-driven mode/category resolution (`getModelModes`, `getCategoriesForMode`, `resolveModeAndCategoryForModel`), component- and visibility-aware parameter filtering (`getVisibleParametersForCategory`), strict 7-type validation (`validateParameterValue`, `initializeModelParameterValues`), and monotonic `createAsyncRequestGuard()` against out-of-order async schema responses.
- Schema-scoped per-model `values`, `schemaInitialized`, `applySchemaToSculptCustomization()`, and `setSculptParameterValue()` in `src/workspaces/modelSelectionState.ts`, with deep-cloned parameter values (including vector arrays) in per-model undo/redo snapshots.
- Widened `SculptMode` and `ControlCategory` in `src/types/faceParams.ts` and added optional `showBody` to `ModelModeSchema` in `src/api/backendClient.ts` so arbitrary model modes/categories work without hardcoding human identifiers.
- Extended `SchemaParameterControl.tsx` (`vectorSize` 2/3/4 grids with per-axis `aria-label` and bounds clamping; `isParameterVisible` structured operator rules `{ equals, not, in, min, max }`).
- Refactored `src/components/ControlDock.tsx`, `src/workspaces/sculpt/SculptWorkspace.tsx`, and `src/App.tsx` to load and render selected model schemas dynamically, gate human-specific controls/fallbacks (`Gender`, lip tint, human presets, surface swatches) by model metadata/capabilities, handle loading/error states without human fallback leakage, and preserve human Sculpt behavior and reference stability.
- Frontend tests in `tests/frontend/model_aware_parameters.test.ts` using synthetic multi-model schemas (11 new tests; 39 total frontend tests, 44 backend, 1 E2E).

### Unchanged
- No Python backend changes, no procedural geometry or export pipeline changes, no `baseline.json` edits, and no fake models added to `data/models/`.

---

## [ANAT-204 — Developer Mode Model Inspector] — 2026-12-28

### Added
- Strictly read-only `ModelInspector` component (`src/workspaces/developer/ModelInspector.tsx`) displaying model name, ID, version, description, publication status, family plugin, origin (packaged/user-defined when provided), available components (name, ID, plugin, dependencies, supported capabilities), parameter categories with counts, and model capabilities.
- Integrated `ModelInspector` into `DeveloperWorkspace` (`src/workspaces/developer/DeveloperWorkspace.tsx`) directly beneath `ModelSelector`, backed by an isolated `developerDetailsById` cache (`fetchModelDetail()`) and loading/error state in `src/App.tsx`.
- Added optional `origin` field to `ModelSummary` in `src/api/backendClient.ts` for forward compatibility when backend model manifests expose origin metadata.
- Frontend tests in `tests/frontend/model_inspector.test.ts` (4 new tests; 28 total frontend tests, 44 backend, 1 E2E).

### Unchanged
- No model editing, model creation, draft management, mesh import, backend endpoint changes, geometry/export changes, or `baseline.json` edits.

---

## [ANAT-203 — Shared Model Selector Component] — 2026-12-28

### Added
- Reusable accessible `ModelSelector` component (`src/components/ModelSelector.tsx`) populated strictly from `fetchModelCatalog()` responses (zero hardcoded model IDs or names), with pure helpers `getModelSelectorEntries()` and `formatModelOptionLabel()`.
- Workspace integrations: compact published-only `ModelSelector` inside `SculptWorkspace` bound to `sculptSelection.selectedModelId` / `handleSelectSculptModel`, and all-status `ModelSelector` (including disabled unavailable/plugin-error/corrupt entries) inside `DeveloperWorkspace` bound to `developerState.selectedModelId` / `handleSelectDeveloperModel`.
- `catalogLoading` and `catalogError` tracking in `src/App.tsx`, plus `target.tagName === 'SELECT'` guard so keyboard navigation inside `<select>` never triggers global Sculpt shortcuts.
- Frontend tests in `tests/frontend/model_selector.test.ts` (7 new tests; 24 total frontend tests, 44 backend, 1 E2E).

### Unchanged
- No model editing, draft management, mesh import, backend endpoint changes, geometry/export changes, or `baseline.json` edits.

---

## [ANAT-202 — Workspace-Specific Model Selection State] — 2026-12-28

### Added
- Pure React state module `src/workspaces/modelSelectionState.ts` managing `ModelCatalogState`, `SculptModelSelectionState` (default `'human'`, published-only validation, per-model `byModelId` customizations and 25-step undo/redo stacks), and `selectDeveloperModel()` (allowing draft/deprecated models, nullable selection).
- Added `selectedModelId: string | null` and `selectionError: ModelSelectionError | null` to `DeveloperWorkspaceState` (`src/workspaces/developer/DeveloperWorkspaceState.ts`).
- Refactored `src/App.tsx` to load the catalog via `fetchModelCatalog()`, cache `modelDetailsById`, preserve per-model Sculpt parameters/UI/history/presets/meshStats, scope async handlers and drag snapshots to the captured `modelId`, support `Ctrl/Cmd+Shift+Z` redo, and avoid redundant geometry rebuilds via `mergeMissingExtraDefaults()` reference stability.
- Frontend tests in `tests/frontend/model_selection_state.test.ts` (6 new tests; 17 total frontend tests, 44 backend, 1 E2E).

### Unchanged
- No visible model selector UI, no backend endpoints, no geometry/export/`baseline.json` changes, and no new state-management dependency.

---

## [ANAT-201 — Model Catalog Contract and Discovery] — 2026-12-28

### Added
- Canonical model status lifecycle (`published`, `draft`, `deprecated`; defaulting omitted manifest `status` to `published` so `data/models/human/manifest.yaml` remains unchanged) in `python_backend/schemas/model_schema.py` and `python_backend/models/loader.py`.
- Extended `ModelDefinition.to_summary_json()` with `name`, `status`, and `components` alongside existing fields (`label`, `componentIds`, `capabilities`, etc.).
- Catalog discovery, validation, and filtering in `python_backend/services/model_service.py`: `list_catalog(status, published_only)` returning `{ models, errors }` with `available: true` on valid entries, `duplicate_model_id` detection, `PluginRegistry` availability checks (`plugin_unavailable`), and corrupt model isolation (`invalid_model`); added `list_published_models()`.
- Query parameter forwarding in `python_backend/server.py` (`parse_qs`) and `python_backend/api/router.py` (`GET /api/models?status=&publishedOnly=`, returning `400` on invalid `status`).
- Frontend catalog types and `fetchModelCatalog(filter?)` in `src/api/backendClient.ts` (`fetchModels(filter?)` now delegates to it).
- Automated backend tests in `python_backend/tests/test_model_catalog.py` (3 tests; 44 total backend tests) and expanded catalog assertions in `tests/frontend/schema_and_client.test.ts`.

### Unchanged
- `data/models/human/manifest.yaml`, procedural geometry algorithms, `baseline.json`, and `App.tsx` selection state (model selection UI is deferred to ANAT-202–207).

---

## [Milestone 1.3 — Developer Mode Infrastructure] — 2026-12-28

### Added
- Workspace architecture under `src/workspaces/`: `WorkspaceTypes.ts`, `WorkspaceManager.tsx` (`WorkspaceSelector` + `WorkspaceManager`), `sculpt/SculptWorkspace.tsx`, and `developer/{DeveloperWorkspaceState.ts,DeveloperToolbar.tsx,DeveloperWorkspace.tsx}`.
- Top-level `Sculpt | Developer` workspace navigation in `src/App.tsx` (defaulting to `sculpt`, hiding Sculpt camera/export chrome in Developer Mode, scoping Sculpt keyboard shortcuts to `activeWorkspace === 'sculpt'`).
- Shared `ViewportConfiguration` support in `src/components/Viewport3D.tsx` (`workspace`, `showGrid`, `showAxes`) with per-workspace saved camera state, `GridHelper`/`AxesHelper` for Developer Mode, and zero geometry disposal or regeneration on switch.
- Frontend tests in `tests/frontend/workspaces.test.ts` (7 new tests; 11 total frontend tests, 41 backend, 1 E2E).
- Architecture documentation: [`DEVELOPER_MODE.md`](../architecture/DEVELOPER_MODE.md).

### Unchanged
- Zero Python backend or API endpoint changes; no Phase 2 mesh import, selection, binding, or deformation functionality introduced.

---

## [Milestone 1.2 — Architecture and Data Integrity Validation] — 2026-12-28

### Fixed
- Unknown model IDs now raise `ModelNotFoundError` (`models/loader.py`) and return HTTP `404` with consistent JSON errors (`api/router.py`), while genuine internal `KeyError` exceptions return HTTP `500`.
- Safe expression evaluation (`core/expressions.py`) catches `ZeroDivisionError`, `OverflowError`, and `ValueError` and rejects non-finite inputs/outputs with `ExpressionError`.
- Canonicalized `enum` option contract as `{ value, label }` and `vectorSize` across `src/api/backendClient.ts`, `src/components/SchemaParameterControl.tsx`, and `schemas/parameter_schema.py` (rejecting empty/duplicate enum values and invalid labels).
- Corrected `height`, `muscleTone`, and `bodyWeight` from `scope: global` to `scope: component` in `data/models/human/parameters.yaml` so edits no longer invalidate the `head` cache.

### Changed / Hardened
- Bounded `CompiledMetricGraph` cache in `plugins/human/metrics.py` (`OrderedDict` LRU, `_MAX_GRAPH_CACHE = 64`) with `clear_graph_cache()`.
- Cloned cached `ComponentOutput` meshes, `AttachmentPoint.dimensions`, and `metadata` in `models/composition.py` for mutation safety.
- Added `st_size` to `ModelLoader._dir_signature()` so same-mtime edits reload reliably.
- Added `ParameterDefinition.validate_value()`; `PresetService.create_preset()` now rejects unknown parameters and invalid values (HTTP `400`) while keeping legacy/existing reads forgiving.
- Verified `bun.lock` matches `package.json` via `bun install --frozen-lockfile`.

### Added
- 6 new backend tests (41 total backend, 4 frontend, 1 E2E — all passing) and [`ARCHITECTURE_VALIDATION.md`](ARCHITECTURE_VALIDATION.md).

---

## [Milestone 1.1 — Stabilize the Foundation] — 2026-12-28

### Added
- Automated testing suite (40 tests total, zero new dependencies):
  - Backend `unittest` modules (`python_backend/tests/`): `test_core_unit.py`, `test_components_and_export.py`, `test_persistence_and_security.py`, `test_api_and_e2e.py`, and `test_performance_baseline.py` (alongside existing `test_regression.py`).
  - Frontend tests (`tests/frontend/schema_and_client.test.ts`) using `node:test` + `tsx` + `react-dom/server`.
  - Standalone backend HTTP E2E smoke test (`tests/e2e/web_smoke.test.ts`).
- `package.json` scripts: `test`, `test:backend`, `test:frontend`, and `test:e2e`.
- Documentation: [`LEGACY_CODE_AUDIT.md`](LEGACY_CODE_AUDIT.md) and [`REGRESSION_BASELINE.md`](REGRESSION_BASELINE.md); updated `TESTING.md`, `CURRENT_STATUS.md`, and `CHANGELOG.md`.

### Removed
- `python_backend/obj_exporter.py` (`VERIFIED UNUSED`; replaced by `services/generation_service.py`).
- Unused npm dependencies `@google/genai` and `dotenv` from `package.json` (`bun.lock` syncs on next install).

### Changed / Retained
- Retained `python_backend/{face_generator,body_generator,params,mesh_utils}.py` (`TEST-ONLY` / `COMPATIBILITY`), `fixtures/baseline.json` (unmodified), and legacy `/api/*` compatibility routes.

---

## [Current State] — 2026-12-28 (Human Model `1.0.0`, Schema `1.0`)

### Added / Refactored (Evidenced in Repository)
- **YAML-driven model definitions (`data/models/human/`):**
  - Added `manifest.yaml`, `parameters.yaml` (12 categories, 78 float parameters), `anatomy.yaml` (60 `derivedHeadMetrics`, 24 `derivedBodyMetrics`, feature sculpting constants), `profiles.yaml`, `materials.yaml`, `components/{head,body}.yaml`, and 6 sparse built-in presets (`balanced`, `feminine`, `masculine`, `athletic`, `editorial`, `sylvan`).
- **Core backend infrastructure (`python_backend/core/`, `schemas/`, `models/`):**
  - Added zero-dependency strict safe YAML loader (`core/serialization/yaml_loader.py`).
  - Added AST-validated safe expression graph evaluator (`core/expressions.py`).
  - Extracted reusable math and mesh primitives (`core/math_utils.py`, `core/mesh.py`).
  - Added typed parameter/model/component schemas (`schemas/parameter_schema.py`, `schemas/model_schema.py`).
  - Added neutral `AttachmentPoint` contract (`models/attachments.py`), `PluginRegistry` (`models/registry.py`), mtime-cached `ModelLoader` (`models/loader.py` supporting `str | Path` and `force_reload`), and dependency-aware LRU `CompositionEngine` (`models/composition.py`).
- **Human family plugin (`python_backend/plugins/human/`):**
  - Implemented `HumanFamilyPlugin`, `HumanHeadPlugin`, `HumanBodyPlugin`, and cached `metrics.py`.
  - Decoupled body generator from head generator via `neck_base` `AttachmentPoint`.
- **Services & API router (`python_backend/services/`, `python_backend/api/`):**
  - Added `ModelService`, `PresetService` (sparse `schemaVersion: "1.0"` storage + automatic legacy `{face, body}` migration), `GenerationService`, and `APIRouter`.
  - Added `/api/models/*` endpoints while preserving legacy `/api/*` compatibility routes.
  - Updated `python_backend/server.py` to support `--models-dir` / `ANATOMIA_MODELS_DIR`.
- **Schema-driven frontend (`src/`):**
  - Updated `src/api/backendClient.ts` with typed model metadata fetchers and `/api/models/{id}/*` routing.
  - Added `src/components/SchemaParameterControl.tsx`.
  - Updated `ControlDock.tsx`, `ExportModal.tsx`, `Viewport3D.tsx`, and `App.tsx` to load `ModelDetail` and pass `extraValues`.
- **Electron packaging (`package.json`):**
  - Added `data/**/*` and `python_backend/**/*.py` (`!tests/**`) to `build.extraResources`.
- **Regression test suite (`python_backend/tests/`):**
  - Added `capture_baseline.py`, `fixtures/baseline.json` (11 cases), and `test_regression.py` (11 tests covering SHA-256 equivalence, caching, security, extensibility, preset migration, and HTTP API smoke tests).
- **Documentation (`docs/`, `AGENTS.md`, `README.md`):**
  - Created maintainable documentation suite reflecting the current implemented state.

### Legacy Still Retained
- Pre-refactor modules `python_backend/{face_generator.py,body_generator.py,obj_exporter.py,params.py}` remain on disk (unreferenced by `server.py`); `mesh_utils.py` is now a compatibility re-export shim.

---

## How to Maintain This Changelog

When modifying Anatomia:
1. Initialize Git if moving to long-term team development so commit history backs releases.
2. Add user-visible or architectural changes under an `## [Unreleased]` section grouped by `Added`, `Changed`, `Fixed`, `Deprecated`, `Removed`, or `Security`.
3. Reference affected files, API paths, or ADR numbers.
4. When bumping `data/models/human/manifest.yaml` `model_version`, record matching parameter `migrations` entries and update `docs/architecture/DATA_MODEL.md`.
5. Never invent past dates or claim tests passed without running them.
