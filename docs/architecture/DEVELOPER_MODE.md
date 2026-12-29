# Developer Mode Architecture (Milestone 1.3)

This document describes the **implemented** Developer Mode workspace infrastructure introduced in Phase 1, Milestone 1.3. Mesh import, selection, hierarchical semantic regions, custom bindings, dynamic parameter authoring, and deformation operators are **not implemented yet**.

---

## 1. Workspace Architecture

Anatomia uses a lightweight React-state workspace architecture with two workspaces:

- **`sculpt` (default):** Existing procedural sculpting studio (`ControlDock`, `ExportModal`, camera presets, OBJ export).
- **`developer`:** Isolated authoring shell (`DeveloperToolbar`, transparent viewport area over the shared 3D canvas, planned-modules side panel).

```text
src/workspaces/
  WorkspaceTypes.ts                     # WorkspaceId, ViewportConfiguration, defaults
  WorkspaceManager.tsx                  # WorkspaceSelector (tabs) & WorkspaceManager
  modelSelectionState.ts                # Independent Sculpt/Developer selection & per-model customization/history
  sculpt/
    SculptWorkspace.tsx                 # Houses ControlDock & ExportModal
    modelParameters.ts                  # Schema-driven mode/category/7-type validation & async guard
    modelGeneration.ts                  # Model-aware generation/export requests & compatibility checks
    cameraFraming.ts                    # Transform-aware bounds calculation & non-human camera framing
  developer/
    DeveloperWorkspaceState.ts          # Isolated DeveloperWorkspaceState, component selection & visualization state
    developerComponents.ts              # Model-independent component discovery, dependency resolution & state reducers
    developerPreview.ts                 # Read-only preview requests, visible-only bounds & camera framing
    developerTopology.ts                # Topology visualization modes, zero-copy BufferGeometry edge builder & vertex sizing
    ComponentSelectorPanel.tsx          # Metadata-driven component visibility, solo, active target & framing UI
    DeveloperToolbar.tsx                # Title, compact topology visualization controls + disabled planned tool slots
    ModelInspector.tsx                  # Strictly read-only model metadata, provenance & component inspector
    CreateDraftModal.tsx                # Accessible draft name-entry modal with duplicate-submission guard
    createDraftWorkflow.ts              # Draft eligibility, name validation, submission guard & catalog-refresh workflow
    DeveloperWorkspace.tsx              # Authoring shell, selector, Create Draft, ComponentSelectorPanel, inspector & planned modules
```

No external state-management library was added. Model discovery in Developer Mode includes both packaged models (`data/models/`) and user-defined drafts (`ANATOMIA_DATA_DIR/models/drafts/`, see [DRAFT_MODELS.md](DRAFT_MODELS.md)) via `/api/models`, and Developer Mode can create independent drafts from valid selected models via `POST /api/models/{id}/drafts` without modifying Sculpt Mode or the source model.

---

## 2. Navigation Lifecycle

The top header in `src/App.tsx` hosts a persistent `WorkspaceSelector` (`Sculpt | Developer`, `role="tablist"`):

1. Application starts with `activeWorkspace = DEFAULT_WORKSPACE` (`'sculpt'`).
2. Switching **Sculpt → Developer**:
   - `WorkspaceManager` keeps `SculptWorkspace` mounted with `className="hidden"` and `aria-hidden="true"` so local UI state and refs remain intact.
   - `DeveloperWorkspace` mounts over the shared canvas with `DeveloperToolbar` and the planned-modules sidebar.
   - Camera view links and `Export OBJ` are hidden from the top header while in Developer Mode.
   - Sculpt keyboard shortcuts (`Ctrl/Cmd+Z`, `H`, `1`–`5`, `Escape` for Export Modal) are disabled via `if (activeWorkspace !== 'sculpt') return;`.
3. Switching **Developer → Sculpt**:
   - `DeveloperWorkspace` unmounts while `developerState` remains preserved in `App.tsx`.
   - `SculptWorkspace` becomes visible immediately with zero remounting, zero backend calls, and zero geometry regeneration.

---

## 3. State Ownership & Isolation

| Layer | Owner | State |
| :--- | :--- | :--- |
| **Global Application State** | `src/App.tsx` | `activeWorkspace: WorkspaceId`, `catalogState: ModelCatalogState` (from `fetchModelCatalog()`), `modelDetailsById` cache |
| **Sculpt Workspace State** | `src/App.tsx` (`sculptSelection: SculptModelSelectionState`) | `selectedModelId` (default `'human'`, published/available/supported validation + catalog removal reconciliation), `error`, and per-model `byModelId[modelId]` holding schema-scoped `values`, `face`, `body`, `extraValues`, `history`/`future` (25-step undo/redo), `sculptMode`, `activeCategory`, `resolution`, `appearance`, `customPresets`, `meshStats` |
| **Developer Workspace State** | `src/App.tsx` (passed strictly to `DeveloperWorkspace`) | `developerState: DeveloperWorkspaceState` (`{ activeTool: 'none', selectedModelId: null, selectionError: null, selectedDocumentId: null, isDirty: false, visibleComponentIds: [], activeComponentId: null, componentError: null, componentsByModelId: {}, visualizationMode: 'wireframe-vertices', showVertices: true }`, reconciled independently against catalog and `developerModelDetail` updates), plus isolated `developerDetailsById` cache, `developerDetailLoading`, and `developerDetailError` |

`DeveloperWorkspace` receives **no** Sculpt props, callbacks, undo history, presets, or backend generation clients. Its side panel hosts the shared `ModelSelector` (`workspace="developer"`), a **Create Draft** action + `CreateDraftModal` (enabled strictly for valid available packaged or user-defined source models; refreshes the catalog and selects the new draft in Developer Mode on success), `ComponentSelectorPanel` (strictly driven by `detail.components` metadata with zero hardcoded human component names; supports **Show All**, **Hide All**, **Frame**, individual visibility checkboxes, single-click **Only** soloing, independent `activeComponentId` target selection without hiding sibling components, and dependency cues), and the strictly read-only `ModelInspector` (loaded via `fetchModelDetail()` into `developerDetailsById`), displaying model identity, status (`published`, `draft`, `deprecated`), origin (`Packaged` vs `User-defined`), optional source provenance (`Based on`), components, parameter categories, and capabilities while keeping `developerState` strictly decoupled from Sculpt's `selectedModelId`, customizations, and Sculpt `characterGroup` geometry. Developer Mode discovers, creates, inspects, and previews user-defined drafts from `ANATOMIA_DATA_DIR/models/drafts/` alongside packaged models, whereas Sculpt Mode strictly enforces published, available, and supported models.

---

## 4. Shared 3D Viewport Strategy

A single `<Viewport3D>` instance stays mounted across both workspaces to avoid duplicate WebGL contexts and avoid disposing or regenerating Sculpt geometry.

```ts
export interface ViewportConfiguration {
  workspace: WorkspaceId;
  showGrid?: boolean;
  showAxes?: boolean;
}
```

When `viewportConfig` changes (`Sculpt` ↔ `Developer`), `Viewport3D.applyViewportConfig()`:

1. Saves the departing workspace's camera position and `OrbitControls` target.
2. Restores the arriving workspace's camera position and target (Developer defaults to `[5.2, 3.6, 5.8]` looking at `[0, 0, 0]`).
3. Toggles visibility only:
   - **`sculpt`:** `characterGroup.visible = true`, `floorGroup.visible = true`, `devHelpersGroup.visible = false`, `developerPreviewGroup.visible = false`, Sculpt clip/orbit limits and fog restored (matching either human bust/body density or the active non-human model's scaled density).
   - **`developer`:** `characterGroup.visible = false`, `floorGroup.visible = false`, `devHelpersGroup.visible = true`, `developerPreviewGroup.visible = true`, `GridHelper` / `AxesHelper` shown per `showGrid` / `showAxes`, Developer clip/orbit limits and fog restored.
4. Calls `requestRender()` without invoking Sculpt `rebuildGeometry()`, `updateAppearance()`, or `fetch()`. Separately, when a model is selected in Developer Mode (`developerState.selectedModelId`), `Viewport3D.syncDeveloperPreview()` generates a strictly isolated read-only 3D preview into `developerPreviewGroup` using `buildDeveloperPreviewRequest()` (schema defaults + transitive component dependencies resolved via `resolveComponentGenerationPlan()`), neutral studio solid materials with polygon offset (`devPrimaryMat`/`devHairMat`/`devEyeMat` + active highlight variants), deduplicated mesh topology `LineSegments` built via `buildTopologyEdgeGeometry()` (reusing the source `BufferGeometry`'s `position` attribute with zero vertex copying and detaching it safely before index-buffer disposal), and vertex `Points` reusing the source `BufferGeometry` directly. `DeveloperToolbar` provides a compact visualization mode selector (`Solid`, `Wireframe`, `Wireframe + Vertices` [default], `Solid + Wireframe`) and a `Hide/Show Vertices` toggle preserved across workspace switches; toggling modes or vertex visibility updates `.visible` flags and screen-space point sizing in place without rebuilding topology or moving the camera. Any upstream dependency generated solely for attachment alignment (for example, `head` when previewing `body` only) is kept hidden in `developerPreviewGroup` and excluded from `computeVisibleDeveloperBounds()`, so the reference grid, axes, clipping limits, and `computeDeveloperCameraPose()` frame strictly the currently visible components. Toggling visibility between sets with the same dependency closure (e.g., Full character ↔ Body only) reuses the cached decoded geometry with zero backend refetch. Changing `activeComponentId` updates only the highlight materials without hiding other visible components or jumping the camera. When creating a new draft from the currently previewed model (`ANAT-222B`), `selectCreatedDraftInDeveloper()` preserves compatible component visibility, `activeComponentId`, and visualization mode, while `Viewport3D` checks `shouldPreserveDeveloperCamera()` to preserve the current Developer camera pose when visible bounds match (reframing safely if component structure or bounds differ). If a non-human Sculpt model finishes loading while Developer Mode is active, only the stored `cameraStates.sculpt` pose is updated so the Developer camera is never disrupted.

Because `DeveloperWorkspace`'s main viewport region uses `pointer-events-none`, users can orbit the shared grid/axes canvas directly while the toolbar and side panel intercept pointer events cleanly.

---

## 5. Planned Extension Points

Future milestones can extend:

- `DeveloperWorkspaceState` and `DeveloperToolId` for active editing tools and loaded authoring documents.
- `DeveloperToolbar` by wiring individual planned buttons once their implementations exist.
- `ViewportConfiguration` with selection/overlay flags when vertex/edge/face picking is added.
- A dedicated Developer Mode backend service and API router once mesh import and model authoring require server-side persistence.

---

## 6. Excluded from Milestone 1.3

The following Phase 2+ features are intentionally **not** implemented:

- Mesh import (external geometry loading)
- Vertex, edge, or face selection and selection overlays
- Hierarchical semantic region authoring
- Custom geometry bindings
- Dynamic parameter creation UI
- Deformation operators
- Model library management UI
- Any new Python backend endpoints or schema changes
