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
  developer/
    DeveloperWorkspaceState.ts          # Isolated DeveloperWorkspaceState & factory
    DeveloperToolbar.tsx                # Title + disabled planned tool slots
    ModelInspector.tsx                  # Strictly read-only model metadata & component inspector
    DeveloperWorkspace.tsx              # Authoring shell, selector, inspector & planned modules panel
```

No external state-management library was added, and no Python backend files or API endpoints were modified.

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
| **Sculpt Workspace State** | `src/App.tsx` (`sculptSelection: SculptModelSelectionState`) | `selectedModelId` (default `'human'`, published-only validation), `error`, and per-model `byModelId[modelId]` holding `face`, `body`, `extraValues`, `history`/`future` (25-step undo/redo), `sculptMode`, `activeCategory`, `resolution`, `appearance`, `customPresets`, `meshStats` |
| **Developer Workspace State** | `src/App.tsx` (passed strictly to `DeveloperWorkspace`) | `developerState: DeveloperWorkspaceState` (`{ activeTool: 'none', selectedModelId: null, selectionError: null, selectedDocumentId: null, isDirty: false }`), plus isolated `developerDetailsById` cache, `developerDetailLoading`, and `developerDetailError` |

`DeveloperWorkspace` receives **no** Sculpt props, callbacks, undo history, presets, or backend generation clients. Its side panel hosts the shared `ModelSelector` (`workspace="developer"`) and the read-only `ModelInspector` (loaded via `fetchModelDetail()` into `developerDetailsById`), displaying model identity, status, origin (when provided), components, parameter categories, and capabilities while keeping `developerState.selectedModelId` strictly decoupled from Sculpt's `selectedModelId`, customizations, and `Viewport3D` geometry.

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
   - **`sculpt`:** `characterGroup.visible = true`, `floorGroup.visible = true`, `devHelpersGroup.visible = false`, Sculpt fog restored.
   - **`developer`:** `characterGroup.visible = false`, `floorGroup.visible = false`, `devHelpersGroup.visible = true`, `GridHelper` / `AxesHelper` shown per `showGrid` / `showAxes`, fog set to `0.025`.
4. Calls `requestRender()` without invoking `rebuildGeometry()`, `updateAppearance()`, or `fetch()`.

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
