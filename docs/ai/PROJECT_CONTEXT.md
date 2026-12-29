# Anatomia — Project Context (AI Onboarding)

> Concise snapshot of the **current implemented state** (`2026-12-29`). Verify details against linked docs and source files.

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
  - `services/{model_service,draft_service,draft_transaction,parameter_editor,parameter_creator,parameter_dependencies,preset_service,generation_service}.py` — unified packaged + user-draft catalog discovery/validation/filtering (`status`, `publishedOnly`, `origin`, duplicate/plugin/corrupt/permission error isolation), atomic draft cloning (`POST /api/models/{id}/drafts`), optimistic-concurrency metadata editing (`PATCH /api/models/{id}/metadata` with `expectedRevision` & HTTP `409`), transactional multi-file draft updates (`DraftService.update_draft_files()` via `draft_transaction.py` with `modelRevision` verification & surgical per-model cache invalidation), transactional existing-parameter editing (`PATCH /api/models/{id}/parameters/{parameterId}` via `parameter_editor.py` + `DraftService.update_draft_parameter()`), transactional unbound parameter creation (`POST /api/models/{id}/parameters` via `parameter_creator.py` + `DraftService.create_draft_parameter()`), read-only parameter dependency analysis & deletion-safety reporting (`GET /api/models/{id}/parameters/{parameterId}/dependencies` via `parameter_dependencies.py`), sparse versioned `presets.json` (+ legacy migration & read-only parameter lookup), generation/stats/OBJ export.
  - `models/{draft_storage,loader,registry,attachments,base,composition}.py` — confined `DraftStorage` (`ANATOMIA_DATA_DIR/models/drafts/`, immutable versioned `revisions/<snap>/` + atomic `CURRENT` pointer, `compute_model_revision()`, `recover_draft()`, per-draft advisory locking in `models/.locks/`), mtime-cached multi-source `ModelLoader` (packaged first, lock-free snapshot retry, `invalidate_model()`, symlink/traversal guards, draft provenance), trusted `PluginRegistry`, neutral `AttachmentPoint` (`neck_base`), LRU `CompositionEngine` (32 entries, `invalidate_model()`, unbound cache-key exclusion & default locking).
  - `core/{math_utils,mesh,expressions}.py` + `core/serialization/yaml_loader.py` — geometry/math primitives, AST-safe expression DAG, strict safe YAML 1.2 subset parser + `dump_yaml()` serializer.
  - `schemas/{parameter_schema,model_schema}.py` — strict typed parameter & bounds validation (`bindingStatus` `"bound"`/`"unbound"`, `manifest_revision`, `model_revision`, optional `tags`, numeric-safe multi-type preset expansion) & component graph checks.
  - `plugins/human/{plugin,metrics,head,body}.py` — `HumanFamilyPlugin`, `HumanHeadPlugin` (`bust`, ears, brows, lashes, eye transforms), `HumanBodyPlugin` (torso, arms/hands+digits, legs/feet+toes), and bounded metric graph cache with `invalidate_model_graphs()`.
- **Frontend (`src/`):**
  - `App.tsx` — global `activeWorkspace` (`'sculpt' | 'developer'`), `catalogState` (`fetchModelCatalog()` + `refreshModelCatalog()` with `reconcileSculptSelectionWithCatalog` / `reconcileDeveloperSelectionWithCatalog`), `modelDetailsById` + isolated `developerDetailsById` caches, race-safe Sculpt schema/randomize/stats guards (`createAsyncRequestGuard`), `sculptSelection` (per-model schema-scoped `values` & 25-step undo/redo, default `'human'`, dynamic mode resolution, Sculpt-scoped shortcuts), and isolated `developerState` (independent `selectedModelId`, component selection, topology visualization, `handleCreateDraft()`, `handleSaveDraftMetadata()`, `handleSaveDraftParameter()`, `handleCreateDraftParameter()`, `handleReloadDraftMetadata()`).
  - `workspaces/` — `WorkspaceTypes.ts`, `WorkspaceManager.tsx` (`WorkspaceSelector` + `WorkspaceManager` keeping `SculptWorkspace` mounted/hidden across switches), `modelSelectionState.ts` (pure selection/schema/history/availability/reconciliation helpers), `sculpt/{SculptWorkspace.tsx,modelParameters.ts,modelGeneration.ts,cameraFraming.ts}` (schema-driven mode/category/visibility/7-type validation, model-aware generation/compatibility/export request builders, and transform-aware bounds camera framing), `developer/{DeveloperWorkspaceState.ts,DeveloperToolbar.tsx,ComponentSelectorPanel.tsx,developerComponents.ts,developerPreview.ts,developerTopology.ts,ModelInspector.tsx,CreateDraftModal.tsx,createDraftWorkflow.ts,DraftMetadataEditor.tsx,draftMetadata.ts,DraftParameterEditor.tsx,DraftParameterCreateForm.tsx,draftParameters.ts,DeveloperWorkspace.tsx}` (shared `ModelSelector` with unsaved-changes model-switch confirmation, **Create Draft** dialog/workflow, `DraftMetadataEditor`, `DraftParameterEditor` + `DraftParameterCreateForm` for editing existing and creating unbound parameters with `409` conflict recovery, component selection & topology preview, read-only `ModelInspector` with provenance & tags).
  - `api/backendClient.ts` — typed API client, model catalog fetcher (`fetchModelCatalog`), draft creation (`createModelDraft`), draft metadata update (`updateDraftMetadata` with `revision`/`manifestRevision`/`modelRevision` & `409` `DraftMetadataApiError`), draft parameter update & creation (`updateDraftParameter`, `createDraftParameter` with `expectedModelRevision` & `409` `DraftParameterApiError`), generic `generateModelMesh()` + `decodeGeneratedModelResponse()` (producing `DecodedModelMesh` with normalized `parts[]`, `dispose()`, and legacy `head`/`body` compatibility) & model-aware export helpers.
  - `components/{Viewport3D,ModelSelector,ControlDock,SchemaParameterControl,ExportModal}.tsx` — shared Three.js scene (generic component-part rendering, bounds-based non-human camera framing with human preset preservation, compatibility & selection-error recovery banners, model-switch invalidation, stale-response guard, `ViewportConfiguration` toggles Sculpt vs Developer grid/axes, topology wireframe/vertex rendering, smart Developer parameter-edit preview refresh & per-workspace cameras without rebuilding geometry; on-demand rendering, software-GL fallback), shared `ModelSelector`, model-aware `ControlDock`, 7-type `SchemaParameterControl`, and model-aware `ExportModal`.
  - `three/materials.ts` — procedural `CanvasTexture` PBR maps & eye albedo generator.
  - `types/{faceParams,electron.d}.ts` — widened `SculptMode`/`ControlCategory`, human pre-load fallback defaults/UI metadata & `window.electronAPI` types.

## Legacy (Do NOT Edit for Runtime Changes)
`python_backend/{face_generator.py,body_generator.py,params.py}` are not imported by `server.py` (used only by `tests/capture_baseline.py`). `mesh_utils.py` is a re-export shim. (`obj_exporter.py` was removed in Milestone 1.1.)

## Critical Constraints & Gotchas
1. **Pure Python stdlib only** (no `PyYAML`, `numpy`, `pytest`). Verified on Python `3.11.2`, Node `v22.24.0`, npm `10.9.9`.
2. **Never overwrite** `python_backend/tests/fixtures/baseline.json` (11 cases, 112/112 meshes SHA-256 verified).
3. **Safe YAML rules:** no tabs, tags, anchors, aliases, duplicate keys, or `.inf`/`.nan`; quote flow-mapping strings with commas.
4. **Known gaps (post-ANAT-224D.1):**
   - `ControlDock.tsx` does not yet render dedicated UI controls for manifest flags `symmetry`, `materials`, `resolution`, or `componentVisibility`.
   - Phase 2.2 draft authoring workflows beyond ANAT-224D.1 (parameter deletion/renaming/deprecation in ANAT-224D.2+, anatomy/profile/material/component editing UI, validation/reopening UI in ANAT-225, and publishing) are not implemented yet.
   - Developer Mode mesh authoring tools (mesh import, selection, regions, bindings, deformers) are **not implemented yet**.
   - No Git repo (`.git` missing); Electron GUI, native Windows locking, and live browser/WebGL DOM interactions cannot be verified in headless Linux.

## Verification Commands
```bash
npm run test:backend                                        # 136 unittest tests
npm run test:frontend                                       # 116 node:test tests via tsx
npm run test:e2e                                            # 4 backend/API E2E tests (incl. multi-model & full 7-type parameter creation)
npm run lint                                                # tsc --noEmit
npm run build                                               # vite build
node --check electron/main.cjs electron/preload.cjs electron/dev.mjs
```

## Detailed Docs
[Index](../README.md) · [Overview](../architecture/OVERVIEW.md) · [Backend](../architecture/BACKEND.md) · [Frontend](../architecture/FRONTEND.md) · [Developer Mode](../architecture/DEVELOPER_MODE.md) · [Draft Models](../architecture/DRAFT_MODELS.md) · [Data Model](../architecture/DATA_MODEL.md) · [Pipeline](../architecture/GENERATION_PIPELINE.md) · [API](../architecture/API.md) · [Status](../project/CURRENT_STATUS.md) · [ANAT-224C Validation](../project/ANAT_224C_VALIDATION.md) · [Tech Debt](../project/TECHNICAL_DEBT.md) · [Testing](../development/TESTING.md) · [ADRs](../decisions/README.md)
