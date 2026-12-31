# Frontend Architecture

The frontend is a single-page **React 19 + TypeScript + Three.js** application styled with **Tailwind CSS v4** (`src/index.css`).

## Component Hierarchy & State Flow

```mermaid
flowchart TD
  App["App.tsx<br/>modelDetail, face, body, extraValues,<br/>appearance, resolution, history (25),<br/>sculptMode, activeCategory, customPresets"]
  App --> VP["Viewport3D.tsx<br/>Three.js scene, OrbitControls,<br/>65ms debounce + AbortController"]
  App --> Dock["ControlDock.tsx<br/>modes, categories, presets,<br/>surface controls, visibility toggles"]
  App --> Modal["ExportModal.tsx<br/>OBJ/MTL scope, density, stats"]
  Dock --> SPC["SchemaParameterControl.tsx<br/>float, int, bool, enum, color, vector, string"]
  VP --> Mat["three/materials.ts<br/>procedural CanvasTextures & PBR"]
  App --> Client["api/backendClient.ts"]
  VP --> Client
  Modal --> Client
```

## Key Modules

### `src/App.tsx`, `src/workspaces/modelSelectionState.ts` & `src/workspaces/sculpt/modelParameters.ts`
- Loads the model catalog via `fetchModelCatalog()` (ANAT-201) into `catalogState` without blocking initial `human` sculpting, and reconciles active selections via `reconcileSculptSelectionWithCatalog()` and `reconcileDeveloperSelectionWithCatalog()` whenever the catalog updates so models removed or invalidated while selected surface clear, recoverable errors without losing in-memory customizations.
- Maintains independent model selection state per workspace using pure React state helpers (`src/workspaces/modelSelectionState.ts`):
  - **Sculpt:** `sculptSelection` (`selectedModelId` defaulting to `'human'`, `error`, and `byModelId[modelId]` storing schema-scoped `values`, `schemaInitialized`, `face`, `body`, `extraValues`, `history`/`future` capped at 25 deep-cloned snapshots, `sculptMode`, `activeCategory`, `appearance`, `resolution`, `customPresets`, and `meshStats`). Published, available, and Sculpt-supported validation (`isModelSculptSupported()`) protects Sculpt selection while keeping current state intact on invalid/missing/unavailable IDs.
  - **Developer:** `developerState` (`selectedModelId` defaulting to `null`, `selectionError`, `visibleComponentIds`, `activeComponentId`, `componentError`, and per-model `componentsByModelId` preserved across switches; allows draft/deprecated/non-sculpt models without affecting Sculpt state or Sculpt `Viewport3D` geometry).
- Caches `ModelDetail` objects in `modelDetailsById` and guards async Sculpt schema loads (`createAsyncRequestGuard()`), randomization (`activeModelIdRef`), and `meshStats` updates (`statsModelId`) so stale responses from rapid model switches cannot overwrite the active model's state.
- Applies loaded schemas via `applySchemaToSculptCustomization()` (strictly schema-scoped `initializeModelParameterValues()`, preventing parameter leakage across models while keeping `face`/`body`/`extraValues` object references stable on initial human load so `Viewport3D` does not regenerate unnecessarily).
- Routes dynamic control edits through `handleChangeParam()` → `setSculptParameterValue()` (validating via `validateParameterValue()` and mirroring into `face`/`body` only for human-compatible models), resolves arbitrary mode/category transitions dynamically in `handleSelectMode()`, and scopes drag snapshots, undo/redo, resets, presets, and randomization to the captured `modelId`.
- Registers Sculpt-scoped keyboard shortcuts (`1`–`5` cameras, `H` dock toggle, `Ctrl/Cmd+Z` undo, `Ctrl/Cmd+Shift+Z` redo, `Esc` close export dialog), ignoring keys while typing in inputs, textareas, or focused `<select>` elements.
- Tracks `catalogLoading`, `catalogError`, `sculptDetailLoading`, and `sculptDetailError` and wires the shared `ModelSelector` independently into both `SculptWorkspace` and `DeveloperWorkspace`.

### `src/components/ModelSelector.tsx`
- Reusable accessible `<select>`-based model selector populated strictly from `fetchModelCatalog()` responses (zero hardcoded model IDs or names).
- **Sculpt Mode (`workspace="sculpt"`):** Filters strictly to `published`, available, and Sculpt-supported (`isModelSculptSupported()`) models, bound to `sculptSelection.selectedModelId` / `handleSelectSculptModel`. Keeps the `<select>` enabled when a selected model is removed while valid models remain so users can switch and recover immediately.
- **Developer Mode (`workspace="developer"`):** Lists all supported statuses (`published`, `draft`, `deprecated`) plus disabled unavailable models and controlled catalog errors (`plugin_unavailable`, `invalid_model`, `duplicate_model_id`), bound to `developerState.selectedModelId` / `handleSelectDeveloperModel`.
- Displays model name, version, status (in Developer Mode), and unavailable/error state; handles loading (`aria-busy`), empty catalog, API errors (`role="alert"`), and invalid selections (`aria-invalid`) with visible `focus-visible` rings.

### `src/workspaces/developer/ComponentSelectorPanel.tsx`, `developerComponents.ts` & `developerPreview.ts`
- Pure metadata-driven component discovery (`discoverModelComponents()`), transitive topological dependency resolution (`resolveComponentGenerationPlan()`), and per-model state reducers (`reconcileDeveloperComponentsForModel()`, `toggleDeveloperComponentVisibility()`, `showAllDeveloperComponents()`, `hideAllDeveloperComponents()`, `soloDeveloperComponent()`, `setDeveloperActiveComponent()`) with zero hardcoded human component names.
- `ComponentSelectorPanel` renders **Show All**, **Hide All**, **Frame**, per-component visibility toggles, single-click **Only** soloing, independent `activeComponentId` targeting (`aria-pressed`), dependency metadata, `"Resolved internally"` cues for hidden dependencies, and actionable loading/empty/error states (`role="alert"`).
- `developerPreview.ts` builds strictly schema-scoped default preview requests (`buildDeveloperPreviewRequest()`), validates missing component geometry (`validateVisibleComponentsPresent()`), computes visible-only world bounds (`computeVisibleDeveloperBounds()`), and frames visible components via pure bounds-based `computeDeveloperCameraPose()`.

### `src/workspaces/developer/ModelInspector.tsx`
- Strictly read-only metadata inspector embedded in `DeveloperWorkspace`, bound to `developerState.selectedModelId` and fed by an isolated `developerDetailsById` cache in `src/App.tsx` via `fetchModelDetail()` (`GET /api/models/{id}`).
- Displays model name, model ID, version, description, publication status, family plugin, origin (packaged/user-defined when provided), source provenance (`Based on` for drafts), available components (name, ID, plugin, dependencies, supported capabilities), parameter categories with counts, and model capabilities.
- Handles no-selection, loading (`aria-busy`), missing optional metadata fallbacks, invalid/missing model errors, unavailable plugins, and backend API errors (`role="alert"`) without touching Sculpt state or `Viewport3D`.

### `src/workspaces/developer/DraftParameterEditor.tsx`, `DraftParameterCreateForm.tsx` & `draftParameters.ts`
- Model-independent Developer Mode parameter authoring panel supporting editing existing parameters (`PATCH /api/models/{id}/parameters/{parameterId}`), creating new **unbound** parameters (`POST /api/models/{id}/parameters`), safely deleting unused **unbound** parameters (`DELETE /api/models/{id}/parameters/{parameterId}`), and managing reversible parameter deprecation & optional replacement recommendations (`PATCH /api/models/{id}/parameters/{parameterId}/lifecycle`) strictly for user-defined drafts, with read-only display and protection for packaged, published, and deprecated models.
- Displays lifecycle status (`Active` / `Deprecated` and `Replacement: <label> (<id>)`) in both the parameter list and detail header separately from `bindingStatus` (`Bound` / `Unbound`) so `Deprecated + Bound` and `Deprecated + Unbound` remain distinct and selectable.
- Keeps the **Parameter Lifecycle** form separate from definition editing: provides a **Deprecated** toggle (clearing `replacementParameter` when turned off), a dynamically populated **Replacement Parameter** dropdown filtered by `getReplacementParameterCandidates()` (enforcing same type, vector dimension match, enum option coverage, no self-reference, no cycles, and valid active-terminating chains without hardcoding human parameter IDs; backend validation remains authoritative), **Save Lifecycle** / **Discard Lifecycle**, duplicate-submission prevention, stale-response protection on model/parameter switches, `noOp` avoidance of unnecessary refreshes, dependency report refresh on commit, and HTTP `409 revision_conflict` recovery (preserving unsaved local lifecycle values, showing latest server lifecycle values and `currentModelRevision`, offering **Reload latest** and **Retry with my edits** without confusing `revision_conflict` with validation or other `409` codes).
- `DraftParameterCreateForm` discovers categories and components dynamically from `ModelDetail`, renders only type-relevant inputs for all 7 schema types (`float`, `integer`, `boolean`, `enum`, `color`, `vector`, `string`), mirrors backend validation without clamping, separates `409 duplicate_parameter_id` from `409 revision_conflict` (with **Reload latest** + duplicate check and **Retry create**), prevents duplicate submissions, and displays **Unbound** badges on created parameters.
- `DeveloperWorkspace.tsx` combines metadata + parameter edit/create/lifecycle dirty flags into `DeveloperWorkspaceState.isDirty` and guards `ModelSelector` switches with an accessible inline unsaved-changes confirmation banner (**Keep editing** / **Discard & switch**).
- `doesParameterSchemaChangeAffectPreview()` treats `bindingStatus === 'unbound'` parameters and lifecycle-only (`deprecated` / `replacementParameter`) changes as non-output-affecting so `Viewport3D.tsx` skips unnecessary 3D mesh regeneration and preserves Developer camera, component visibility, and visualization mode.

### `src/api/backendClient.ts` & `src/workspaces/sculpt/modelGeneration.ts`
- Resolves backend base URL once via `getBackendBaseUrl()`:
  - In Electron: calls `window.electronAPI.getBackendUrl()` (`http://127.0.0.1:<port>`).
  - In web mode: uses empty string `''` (relative `/api/...` proxied by `server.ts`).
- Provides typed fetch helpers: `fetchModelCatalog`, `fetchModels`, `fetchModelDetail`, `fetchModelParameters`, `fetchModelComponents`, `fetchModelPresets`, `fetchCustomPresets`, `createCustomPreset`, `removeCustomPreset`, `createModelDraft`, `updateDraftMetadata`, `updateDraftParameter`, `createDraftParameter`, `fetchParameterDependencies`, `deleteDraftParameter`, `updateDraftParameterLifecycle`, `randomizeOnBackend`, `estimateExportOnBackend`, `exportObjOnBackend`, `generateModelMesh`, and legacy-compatible `generateCharacterMesh`.
- Decodes base64-encoded little-endian `Float32Array` (`positions`, `uvs`, `normals`, `colors`) and `Uint32Array` (`indices`) buffers via `buildBufferGeometry()` and `decodeGeneratedModelResponse()` into a model-independent `DecodedModelMesh` (`components`, normalized `parts[]` with `id`, `geometry` or `sphere` primitive, `transform`, `materialRef`, `visibilityKey`, `wireframeOverlay`, `metadata`, optional backwards-compatible `head`/`body`, and `dispose()`), raising `ModelCompatibilityError` on invalid/empty buffers or unsupported primitives.
- `src/workspaces/sculpt/modelGeneration.ts` provides pure, model-aware helpers: `buildModelGenerationRequest()` (strictly schema-scoped `values`, zero human default leakage, defers non-human requests until schema loads), `buildGenerationCacheKey()`, `resolvePartMaterialSlot()`, `validateDecodedModelCompatibility()`, `resolveComponentsWithDependencies()`, `buildExportStatsRequest()`, `buildModelExportRequest()`, and `getDefaultExportFilename()`.
- `saveExportResult()` writes via `window.electronAPI.saveExportFiles` (native dialog) in Electron or triggers Blob `<a download>` in browsers (`.mtl` delayed by `200ms`).

### `src/components/Viewport3D.tsx` & `src/workspaces/sculpt/cameraFraming.ts`
- Initializes WebGL renderer (`ACESFilmicToneMapping`, `SRGBColorSpace`, exposure `1.08`, `PCFSoftShadowMap`), `OrbitControls` with damping, and procedural `RoomEnvironment` IBL via `PMREMGenerator`.
- **Lighting rig:** hemisphere light, shadow-casting key directional light (re-targeted dynamically between head bust, full body, and scaled non-human model bounds), fill, rim, bounce directional lights, and (on hardware GL) a `RectAreaLight` softbox.
- **Software GL detection (`detectSoftwareGL()`):** Checks `WEBGL_debug_renderer_info` for `SwiftShader|llvmpipe|softpipe|Software|Basic Render`. When detected, disables antialiasing, shadow maps, `RectAreaLight`, and damping, uses pixel ratio `1`, snaps camera presets immediately, and throttles frames via `gl.fenceSync` polling.
- **On-demand rendering:** Renders only when `requestRender()` is triggered by camera transitions, orbit interaction, resize, appearance updates, or geometry swaps.
- **Model-aware dynamic component rendering, camera framing, & error recovery:**
  - Mounts and disposes Three.js meshes dynamically from `DecodedModelMesh.parts` (applying per-part `transform`, resolving `primary`/`hair`/`eye` material slots, and syncing component visibility & wireframe overlays without hardcoding human mesh variables).
  - On `modelId` switch, immediately aborts in-flight requests, clears stale meshes from the previous model, resets framing/deduplication keys, clears prior errors, and rebuilds immediately once the new model's schema is ready. If `selectionError` targets the active model (e.g., removed while selected), clears stale geometry and surfaces the alert without issuing doomed backend calls.
  - Guards async generation responses with `AbortController` + `createAsyncRequestGuard()` and forwards `decoded.modelId` on `onStatsChange` so stale responses cannot overwrite the active model; deduplicates no-op re-renders with `buildGenerationCacheKey()`.
  - **Bounds-based camera framing (`src/workspaces/sculpt/cameraFraming.ts`):** Preserves exact `HEAD_CAMERA_PRESETS` / `BODY_CAMERA_PRESETS` and clip limits for human-compatible models. For non-human models, `computeDecodedModelBounds()` calculates world-space bounds across mesh geometry, sphere primitives, and full component `Matrix4` transforms (safely rejecting empty, degenerate, or non-finite values); `computeBoundsCameraPose()` and `computeViewportClipAndLightRange()` frame all 5 camera views, adjust dock offset, and scale clipping/orbit/shadow bounds once on model switch (never jumping during slider edits) while preserving independent `sculpt` / `developer` workspace camera states.
  - Validates compatibility (`validateDecodedModelCompatibility()`) and displays a `role="alert"` compatibility error banner if a model returns unsupported geometry or materials; switching back to any valid model clears the error and recovers rendering without restart.
  - **Developer Mode isolated component preview (`developerPreviewGroup`):** Renders selected Developer model components using neutral clay materials (`devPrimaryMat`/`devHairMat`) with subtle active-target highlighting (`devActivePrimaryMat`/`devActiveHairMat`), hides dependency-only upstream components from both the viewport and visible-only bounds framing (`computeVisibleDeveloperBounds()`), validates visible component presence (`validateVisibleComponentsPresent()`), deduplicates identical dependency-closure requests (e.g., Full character ↔ Body only), and protects against stale async responses via `devAbort` + `devGenerationGuard`.
- **Eye rendering:** Reuses a shared unit `SphereGeometry(1, 28, 28)` rotated `-Math.PI / 2` around Y for `primitive.kind === 'sphere'` parts (`head.leftEye`/`head.rightEye` with `+0.035` / `-0.035` rad yaw).
- Handles `webglcontextlost` / `webglcontextrestored` overlays and displays backend/compatibility errors in a top `role="alert"` banner.

### `src/three/materials.ts` (408 lines)
- Deterministically generates four `256×256` procedural `CanvasTexture` maps using a `mulberry32` PRNG:
  - `clayBump` (micro-grain sculpting bump)
  - `skinBump` (pores + micro-ridges)
  - `skinRoughness` (roughness breakup)
  - `shadowMap` (radial contact shadow beneath plinth)
- `createEyeTexture(irisHex, maxAnisotropy)` generates a `512×512` eye albedo texture with sclera, limbal ring, radial iris crypts, collarette, and subtle upper-lid shadow.
- Material factories (`createHeadMaterial`, `createEyeMaterial`, `createHairMaterial`) support 6 finishes: `clay`, `plaster`, `skin`, `graphite`, `bronze`, and `normals`.

### `src/components/ControlDock.tsx`
- Model-aware, schema-driven collapsible bottom sculpting dock consuming `ModelDetail`, `selectedModelId`, `parameterValues`, `schemaLoading`, and `schemaError` via helpers in `src/workspaces/sculpt/modelParameters.ts`.
- Dynamically renders arbitrary model modes (`getModelModes()`), mode-scoped categories (`getCategoriesForMode()`), and component-/visibility-filtered parameters (`getVisibleParametersForCategory()`) through `SchemaParameterControl` without filtering to human mode IDs (`face`/`body`/`surface`), resolving schema-driven `replacementLabel` lookups for deprecated parameters without hardcoding model-specific parameter IDs.
- Restricts static human fallbacks (`STATIC_PARAM_SCHEMAS`, `HUMAN_FALLBACK_MODES`, `BUILT_IN_PRESETS`, `SKIN_TONES`/`IRIS_COLORS`/`HAIR_COLORS`/`LIP_COLORS`) strictly to the human model before its detail loads; non-human models show accessible loading (`role="status"`, `aria-busy="true"`) or error (`role="alert"`) states instead of leaking human sliders or presets.
- Capability-gates `genderQuickSelect` (requiring a declared `gender` parameter), `presets`, `customPresets`, `randomization`, `fullBody`, `lipTint` (requiring a `head` component), and `head` visibility toggles (`showEyes`, `showBrows`, `showLashes`, `showEars`).

### `src/components/SchemaParameterControl.tsx`
- Renders controls dynamically by `ParameterSchema.type`:
  - `float` / `integer`: range slider (`studio-slider` CSS class) with `leftLabel`/`rightLabel`, tooltip, modified highlight, and double-click reset.
  - `boolean`: toggle switch (`role="switch"`).
  - `enum`: segmented control (`<= 3` options) or `<select>` (`> 3` options) using canonical `{ value, label }` options.
  - `color`: hex readout + native `<input type="color">`.
  - `vector`: numeric grid honoring `def.vectorSize` (2/3/4 axes `X/Y/Z/W`) with per-axis `aria-label` and `min`/`max` clamping.
  - `string`: text input.
- Exports `isParameterVisible(def, allValues)` for `visibleWhen` conditional display (supports scalar equality, array membership, and structured operator rules `{ equals, not, in, min, max }`) and `getParameterDeprecationNotice(def, replacementLabel?)` for informational Sculpt Mode deprecation warnings: renders a subtle `Deprecated` badge (`data-deprecated-indicator="true"`), explanatory tooltip, and concise help text (`data-deprecated-help="true"`) displaying the recommended replacement when `def.deprecated === true` across all 7 parameter types without hiding controls, disabling inputs, redirecting values, mutating presets/defaults, or altering undo/redo or geometry behavior.

### `src/components/ExportModal.tsx`
- Model-aware, capability-gated export dialog bound to `selectedModelId`, `selectionError`, `modelDetail`, and schema-scoped `parameterValues` via `buildExportStatsRequest()` and `buildModelExportRequest()`.
- Displays active model label & version, model-appropriate default filename, mesh density (from `modelDetail.resolutions`), human sub-mesh options (`Head Bust`/`Full Character`, `ears`, `eyes`, `brows`, `lashes`) for human-compatible models OR schema-driven component checkboxes (with dependency resolution and required badges) for non-human models, and capability-gated `.mtl` / `exportObj` controls.
- Blocks stats/export with a `role="alert"` banner if the active model itself is missing/unavailable (`selectionError?.modelId === modelId`), clears transient `exportError` messages when options change or models switch so export failure recovery needs no restart, and guards async exports via `AbortController` + `createAsyncRequestGuard()`. Saves via Electron native dialog or browser download, and offers a `Show` button calling `window.electronAPI.revealFile()` in Electron.

### `src/types/faceParams.ts` (704 lines) & `src/types/electron.d.ts` (35 lines)
- `faceParams.ts` defines TypeScript interfaces (`FaceParams`, `BodyParams`, `MaterialAppearance`, etc.) plus static fallback defaults, slider metadata, palettes, and presets used before `ModelDetail` finishes loading (or if metadata fetch fails).
- `electron.d.ts` types the `window.electronAPI` bridge exposed by `electron/preload.cjs`.

## Electron Integration

- `electron/main.cjs` enforces `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`, blocks in-window popups via `setWindowOpenHandler` (opening `http(s)` links externally), and provides application menus (**File → Open Data Folder**, Edit, View/DevTools).
- `electron/preload.cjs` exposes only 4 IPC calls: `getBackendUrl`, `getAppInfo`, `saveExportFiles`, `revealFile`.
