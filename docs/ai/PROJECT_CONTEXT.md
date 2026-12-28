# Anatomia — Project Context (AI Onboarding)

> Concise snapshot of the **current implemented state** (`2026-12-28`). Verify details against linked docs and source files.

## What It Is
Interactive 3D parametric human head, bust, and full-body character mesh generator with **React 19 + Three.js** UI, **Electron** desktop shell, **Express + Vite** web bridge (port `3000`), and a **zero-dependency pure-Python stdlib** backend. Exports Wavefront `.obj` (+ optional `.mtl`).

## Runtime Topology
- **Electron mode (`npm run electron:dev`):** `electron/dev.mjs` → Vite (free port) + Electron (`electron/main.cjs`) → spawns `python_backend/server.py` on `127.0.0.1:0` → renderer fetches directly via `window.electronAPI.getBackendUrl()`.
- **Web mode (`npm run dev`):** `server.ts` (Express + Vite middleware on `:3000`) → spawns Python on `127.0.0.1:0` → proxies `/api/*`.
- **Standalone Python (`npm run python:backend`):** `python_backend/server.py --port 8765`.
- **Handshake:** Python prints `ANATOMIA_SERVER_READY port=<port>` on stdout.

## Active Architecture (Read These First)
- **Data (`data/models/human/`):** `manifest.yaml`, `parameters.yaml` (12 categories, 78 float params), `anatomy.yaml` (60 head + 24 body derived metrics, sculpt constants), `profiles.yaml`, `materials.yaml`, `components/{head,body}.yaml`, `presets/*.yaml` (6 sparse presets).
- **Backend (`python_backend/`):**
  - `server.py` — `ThreadingHTTPServer`, `build_default_router()`, CLI flags (`--host`, `--port`, `--data-dir`, `--models-dir`).
  - `api/router.py` — `APIRouter` serving `/api/models/*` and legacy `/api/*` aliases (`default_model_id = "human"`).
  - `services/{model_service,preset_service,generation_service}.py` — catalog discovery/validation/filtering (`status`, `publishedOnly`, duplicate/plugin/corrupt error isolation), sparse versioned `presets.json` (+ legacy migration), generation/stats/OBJ export.
  - `models/{loader,registry,attachments,base,composition}.py` — mtime-cached `ModelLoader`, trusted `PluginRegistry`, neutral `AttachmentPoint` (`neck_base`), LRU `CompositionEngine` (32 entries).
  - `core/{math_utils,mesh,expressions}.py` + `core/serialization/yaml_loader.py` — geometry/math primitives, AST-safe expression DAG, strict safe YAML 1.2 subset parser.
  - `schemas/{parameter_schema,model_schema}.py` — typed validation & component graph checks.
  - `plugins/human/{plugin,metrics,head,body}.py` — `HumanFamilyPlugin`, `HumanHeadPlugin` (`bust`, ears, brows, lashes, eye transforms), `HumanBodyPlugin` (torso, arms/hands+digits, legs/feet+toes).
- **Frontend (`src/`):**
  - `App.tsx` — global `activeWorkspace` (`'sculpt' | 'developer'`), `catalogState` (`fetchModelCatalog()`), `modelDetailsById` cache, `sculptSelection` (per-model customization & 25-step undo/redo, default `'human'`, Sculpt-scoped shortcuts), and isolated `developerState` (independent `selectedModelId: null`).
  - `workspaces/` — `WorkspaceTypes.ts`, `WorkspaceManager.tsx` (`WorkspaceSelector` + `WorkspaceManager` keeping `SculptWorkspace` mounted/hidden across switches), `modelSelectionState.ts` (pure selection/history/validation helpers), `sculpt/SculptWorkspace.tsx`, `developer/{DeveloperWorkspaceState.ts,DeveloperToolbar.tsx,DeveloperWorkspace.tsx}` (planned-tools shell; no mesh editing yet).
  - `api/backendClient.ts` — typed API client, model catalog fetcher (`fetchModelCatalog`), + base64 `Float32Array`/`Uint32Array` → `THREE.BufferGeometry` decoder (canonical `ParameterOption { value, label }`, `vectorSize`).
  - `components/{Viewport3D,ControlDock,SchemaParameterControl,ExportModal}.tsx` — shared Three.js scene (`ViewportConfiguration` toggles Sculpt vs Developer grid/axes + per-workspace cameras without rebuilding geometry; on-demand rendering, software-GL fallback, 65ms debounce + `AbortController`), schema-driven dock, OBJ export modal.
  - `three/materials.ts` — procedural `CanvasTexture` PBR maps & eye albedo generator.
  - `types/{faceParams,electron.d}.ts` — fallback defaults/UI metadata & `window.electronAPI` types.

## Legacy (Do NOT Edit for Runtime Changes)
`python_backend/{face_generator.py,body_generator.py,params.py}` are not imported by `server.py` (used only by `tests/capture_baseline.py`). `mesh_utils.py` is a re-export shim. (`obj_exporter.py` was removed in Milestone 1.1.)

## Critical Constraints & Gotchas
1. **Pure Python stdlib only** (no `PyYAML`, `numpy`, `pytest`). Verified on Python `3.11.2`, Node `v22.24.0`, npm `10.9.9`.
2. **Never overwrite** `python_backend/tests/fixtures/baseline.json` (11 cases, 112/112 meshes SHA-256 verified).
3. **Safe YAML rules:** no tabs, tags, anchors, aliases, duplicate keys, or `.inf`/`.nan`; quote flow-mapping strings with commas.
4. **Known gaps (post-Milestone 1.3):**
   - `ControlDock.tsx` does not gate top-level flags like `randomization`, `customPresets`, `materials`, `resolution`, `genderQuickSelect`, `symmetry`.
   - `App.tsx` maintains independent per-workspace `selectedModelId` and per-model Sculpt state (ANAT-202), but visible model selector UI is not implemented yet (ANAT-203/204); `Viewport3D.tsx` renders fixed head/body mesh names.
   - Latent `visibleWhen` schema format discrepancy between `parameter_schema.py` and `SchemaParameterControl.tsx`.
   - Developer Mode tools (mesh import, selection, regions, bindings, parameters, deformers, model library) are **not implemented yet** (shell only).
   - No Git repo (`.git` missing); Electron GUI cannot launch in headless Linux.

## Verification Commands
```bash
npm run test:backend                                        # 44 unittest tests
npm run test:frontend                                       # 17 node:test tests via tsx
npm run test:e2e                                            # 1 backend lifecycle E2E test
npm run lint                                                # tsc --noEmit
npm run build                                               # vite build
node --check electron/main.cjs electron/preload.cjs electron/dev.mjs
```

## Detailed Docs
[Index](../README.md) · [Overview](../architecture/OVERVIEW.md) · [Backend](../architecture/BACKEND.md) · [Frontend](../architecture/FRONTEND.md) · [Developer Mode](../architecture/DEVELOPER_MODE.md) · [Data Model](../architecture/DATA_MODEL.md) · [Pipeline](../architecture/GENERATION_PIPELINE.md) · [API](../architecture/API.md) · [Status](../project/CURRENT_STATUS.md) · [Tech Debt](../project/TECHNICAL_DEBT.md) · [Testing](../development/TESTING.md) · [ADRs](../decisions/README.md)
