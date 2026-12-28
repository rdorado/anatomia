# Changelog

> **Git history notice:** This workspace does not contain a `.git` repository (`git log` returns `fatal: not a git repository`). No historical commits or release dates can be reconstructed from Git. Entries below reflect only changes directly evidenced by the current codebase and documentation.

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
