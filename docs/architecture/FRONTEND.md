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

### `src/App.tsx` & `src/workspaces/modelSelectionState.ts`
- Loads the model catalog via `fetchModelCatalog()` (ANAT-201) into `catalogState` without blocking initial `human` sculpting.
- Maintains independent model selection state per workspace using pure React state helpers (`src/workspaces/modelSelectionState.ts`):
  - **Sculpt:** `sculptSelection` (`selectedModelId` defaulting to `'human'`, `error`, and `byModelId[modelId]` storing `face`, `body`, `extraValues`, `history`/`future` capped at 25 snapshots, `sculptMode`, `activeCategory`, `appearance`, `resolution`, `customPresets`, and `meshStats`). Published-only validation protects Sculpt selection while keeping current state intact on invalid/missing/unavailable IDs.
  - **Developer:** `developerState` (`selectedModelId` defaulting to `null`, `selectionError`, allowing draft/deprecated models without affecting Sculpt or `Viewport3D`).
- Caches `ModelDetail` objects in `modelDetailsById` and preserves `extraValues` object references via `mergeMissingExtraDefaults()` so loading metadata or switching workspaces never triggers unnecessary geometry regeneration.
- Coalesces continuous slider drags into a single undo snapshot (`450ms` timer, cleared on model switch) scoped to the target `modelId`; async randomize/preset handlers also write back to their captured `modelId`.
- Registers Sculpt-scoped keyboard shortcuts (`1`–`5` cameras, `H` dock toggle, `Ctrl/Cmd+Z` undo, `Ctrl/Cmd+Shift+Z` redo, `Esc` close export dialog), ignoring keys while typing in inputs/textareas.
- Renders a 3-zone floating top header (`Anatomia` wordmark + `WorkspaceSelector` | 5 camera buttons in Sculpt | `Export OBJ` button in Sculpt). No visible model selector UI is rendered yet (deferred to ANAT-203/204).

### `src/api/backendClient.ts` (557 lines)
- Resolves backend base URL once via `getBackendBaseUrl()`:
  - In Electron: calls `window.electronAPI.getBackendUrl()` (`http://127.0.0.1:<port>`).
  - In web mode: uses empty string `''` (relative `/api/...` proxied by `server.ts`).
- Provides typed fetch helpers: `fetchModels`, `fetchModelDetail`, `fetchModelParameters`, `fetchModelComponents`, `fetchModelPresets`, `fetchCustomPresets`, `createCustomPreset`, `removeCustomPreset`, `randomizeOnBackend`, `estimateExportOnBackend`, `exportObjOnBackend`, `generateCharacterMesh`.
- Decodes base64-encoded little-endian `Float32Array` (`positions`, `uvs`, `normals`, `colors`) and `Uint32Array` (`indices`) buffers into `THREE.BufferGeometry` instances (`buildBufferGeometry()`).
- `saveExportResult()` writes via `window.electronAPI.saveExportFiles` (native dialog) in Electron or triggers Blob `<a download>` in browsers (`.mtl` delayed by `200ms`).

### `src/components/Viewport3D.tsx` (887 lines)
- Initializes WebGL renderer (`ACESFilmicToneMapping`, `SRGBColorSpace`, exposure `1.08`, `PCFSoftShadowMap`), `OrbitControls` with damping, and procedural `RoomEnvironment` IBL via `PMREMGenerator`.
- **Lighting rig:** hemisphere light, shadow-casting key directional light (re-targeted dynamically between head bust and full body bounds), fill, rim, bounce directional lights, and (on hardware GL) a `RectAreaLight` softbox.
- **Software GL detection (`detectSoftwareGL()`):** Checks `WEBGL_debug_renderer_info` for `SwiftShader|llvmpipe|softpipe|Software|Basic Render`. When detected, disables antialiasing, shadow maps, `RectAreaLight`, and damping, uses pixel ratio `1`, snaps camera presets immediately, and throttles frames via `gl.fenceSync` polling.
- **On-demand rendering:** Renders only when `requestRender()` is triggered by camera transitions, orbit interaction, resize, appearance updates, or geometry swaps.
- **Reactive geometry fetching:**
  - Initial mount fetches immediately (`immediate = true`).
  - Subsequent changes to `modelId`, `face`, `body`, `extraValues`, `resolution`, `showBody`, `lipColor`, `lipIntensity`, or `skinTone` debounce for `65ms` and cancel in-flight requests via `AbortController`.
  - Disposes superseded `THREE.BufferGeometry` buffers and aborted responses immediately to avoid GPU memory leaks.
- **Eye rendering:** Uses a shared unit `SphereGeometry(1, 28, 28)` rotated `-Math.PI / 2` around Y, positioned and scaled from `head.leftEye` / `head.rightEye` transforms. Note subtle fixed yaw rotations (`+0.035` / `-0.035` rad).
- Handles `webglcontextlost` / `webglcontextrestored` overlays and displays backend fetch errors in a top banner.

### `src/three/materials.ts` (408 lines)
- Deterministically generates four `256×256` procedural `CanvasTexture` maps using a `mulberry32` PRNG:
  - `clayBump` (micro-grain sculpting bump)
  - `skinBump` (pores + micro-ridges)
  - `skinRoughness` (roughness breakup)
  - `shadowMap` (radial contact shadow beneath plinth)
- `createEyeTexture(irisHex, maxAnisotropy)` generates a `512×512` eye albedo texture with sclera, limbal ring, radial iris crypts, collarette, and subtle upper-lid shadow.
- Material factories (`createHeadMaterial`, `createEyeMaterial`, `createHairMaterial`) support 6 finishes: `clay`, `plaster`, `skin`, `graphite`, `bronze`, and `normals`.

### `src/components/ControlDock.tsx` (907 lines)
- Schema-driven collapsible bottom sculpting dock that consumes `ModelDetail` with static fallback arrays from `src/types/faceParams.ts`.
- Drives modes, category tabs, parameter controls (via `SchemaParameterControl`), material finishes, skin/iris/hair/lip palettes, resolution buttons, and built-in/custom presets from `ModelDetail`.
- Gates visibility toggles (`showBody`, `showEyes`, `showBrows`, `showLashes`, `showEars`) and lip tint controls from component capabilities.
- Note: Several top-level manifest capabilities (`genderQuickSelect`, `randomization`, `presets`, `customPresets`, `symmetry`, `materials`, `resolution`, `componentVisibility`) are **not yet checked** in `ControlDock.tsx` (see [TECHNICAL_DEBT.md](../project/TECHNICAL_DEBT.md)).

### `src/components/SchemaParameterControl.tsx` (289 lines)
- Renders controls dynamically by `ParameterSchema.type`:
  - `float` / `integer`: range slider (`studio-slider` CSS class) with `leftLabel`/`rightLabel`, tooltip, modified highlight, and double-click reset.
  - `boolean`: toggle switch.
  - `enum`: segmented control (`<= 3` options) or `<select>` (`> 3` options). *(Known mismatch with backend `options` shape — see [TECHNICAL_DEBT.md](../project/TECHNICAL_DEBT.md).)*
  - `color`: hex readout + native `<input type="color">`.
  - `vector`: numeric grid (`X/Y/Z/W`).
  - `string`: text input.
- Exports `isParameterVisible(def, allValues)` for `visibleWhen` conditional display (supports scalar equality and array membership).

### `src/components/ExportModal.tsx` (445 lines)
- Capability-gated export dialog for filename, scope (`Head Bust` vs `Full Character`), mesh density (from `modelDetail.resolutions`), sub-mesh checkboxes (`ears`, `eyes`, `brows`, `lashes`), and companion `.mtl` toggle.
- Fetches live vertex/triangle/MB estimates via `POST /api/models/{id}/stats` (aborted on change/close).
- Runs `POST /api/models/{id}/export/obj`, saves via Electron native dialog or browser download, and offers a `Show` button calling `window.electronAPI.revealFile()` in Electron.

### `src/types/faceParams.ts` (704 lines) & `src/types/electron.d.ts` (35 lines)
- `faceParams.ts` defines TypeScript interfaces (`FaceParams`, `BodyParams`, `MaterialAppearance`, etc.) plus static fallback defaults, slider metadata, palettes, and presets used before `ModelDetail` finishes loading (or if metadata fetch fails).
- `electron.d.ts` types the `window.electronAPI` bridge exposed by `electron/preload.cjs`.

## Electron Integration

- `electron/main.cjs` enforces `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`, blocks in-window popups via `setWindowOpenHandler` (opening `http(s)` links externally), and provides application menus (**File → Open Data Folder**, Edit, View/DevTools).
- `electron/preload.cjs` exposes only 4 IPC calls: `getBackendUrl`, `getAppInfo`, `saveExportFiles`, `revealFile`.
