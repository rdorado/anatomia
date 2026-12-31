# Changelog

> **Git history notice:** This workspace does not contain a `.git` repository (`git log` returns `fatal: not a git repository`). No historical commits or release dates can be reconstructed from Git. Entries below reflect only changes directly evidenced by the current codebase and documentation.

## [ANAT-306A — Dynamic Parameter-to-Binding Schema, Validation, and Dependency Contracts] — 2026-12-31

### Added (Backend Read-Only Schema, Validation, Deletion Guards & Inspection API Only)
- **Persistent Parameter Target Schema (`python_backend/schemas/parameter_target_schema.py`):**
  - Defined optional, model-independent `parameter_targets.yaml` (`schemaVersion: "1.0"`) linking `(modelId, parameterId)` to `(modelId, bindingId)` without modifying `parameters.yaml`, `semantic_regions.yaml`, or `geometry_bindings.yaml`.
  - Enforced immutable canonical `targetId` (`^[a-z][a-z0-9_]{0,63}$`, reserved IDs rejected), `mappingType: "deformation_input"`, strict boolean `enabled`, strictly bounded flat scalar `metadata` (`<= 8` keys, `<= 256`-char strings, `<= 1024` bytes, forbidding geometry/formula/transform/elementIds/path keys), many-to-many targeting, duplicate `targetId` & duplicate active `(parameterId, bindingId, mappingType)` rejection, iterative resource budgets (`<= 1 MiB` pre-parse, `<= 512` targets), and deterministic canonical YAML serialization.
- **Plugin-Extensible Compatibility, Dependency Guards & Read-Only API (`models/base.py`, `parameter_target_service.py`, `parameter_dependencies.py`, `geometry_binding_mutations.py`, `model_schema.py`, `draft_storage.py`, `draft_service.py`, `loader.py`, `draft_validator.py`, `api/router.py`):**
  - Added optional `ModelFamilyPlugin.get_parameter_target_compatibility(model)` hook defaulting to scalar numeric (`float`/`integer`) parameters with strictly ordered finite bounds (`min_value < max_value`) and valid component scope; rejected `boolean`/`string`/`enum`/`color`/`vector` and deprecated enabled targets (with replacement guidance) while permitting disabled deprecated targets with a non-blocking warning.
  - Integrated active-only dependency index (`byParameter`, `byBinding`, `byTarget`, `summary`; disabled targets excluded from active guards) into `ParameterDependencyService` (blocking `DELETE /parameters/{id}` with `409`) and `geometry_binding_mutations.py` (blocking `DELETE /geometry-bindings/{id}` & bulk delete with `409 binding_referenced_by_targets`).
  - Registered optional `parameter_targets.yaml` in `DraftStorage`, `DraftService` cloning, `ModelLoader` (symlink/size guarded), and `DraftValidationService` / catalog isolation (`recoveryCode: "invalid_parameter_targets"`), advancing `modelRevision` when present while preserving historical revisions, `geometryConfigRevision`, and procedural caches, and exposed strictly read-only `GET /api/models/{model_id}/parameter-targets` (pagination, `summaryOnly`, filters, zero mutation routes).
- **Tests & Docs:** Added `python_backend/tests/test_parameter_target_schema.py` (11 suites covering all 24 scenarios: 10 passed, 1 Windows symlink skip + cross-platform mocked symlink check) and `tests/e2e/parameter_target_schema_readonly.test.ts` (live HTTP E2E with cold restart), created [PARAMETER_TARGETS.md](../architecture/PARAMETER_TARGETS.md), and synchronized 10 docs (**355 backend [6 skipped], 234 frontend, 28 E2E passing; `11/11` geometry baselines / `112/112` meshes SHA-256 unchanged**).

### Unchanged
- Zero target mutation APIs, frontend UI/Sculpt Mode changes, deformation operators, procedural geometry changes, `data/models/human/` edits, or `baseline.json` changes.

---

## [ANAT-305D — Phase 2.6 Geometry Bindings Closure] — 2026-12-31

### Verified & Closed
- **Connected 44-Step Phase 2.6 Closure E2E (`tests/e2e/phase_2_6_geometry_bindings.test.ts`):** Verified end-to-end live HTTP lifecycle against an isolated temporary `ANATOMIA_DATA_DIR`: packaged `human` discovery & `403 model_not_editable` guard → draft creation → quad+tri OBJ import (`asset_sha256_<24hex>`, verified `/content` SHA-256) → authoritative source topology (`topologySchemaVersion: "1.0"`, `fan_ordered` provenance `[0, 0, 1]`) → complete imported preview decode & `GeometrySelectionScope` → source polygon `f:0` selection & `buildGeometrySelectionOverlayBundle()` (expanding quad `f:0` to 2 triangles) → `right_hand -> index_finger -> nail` hierarchy → explicit `bind_nail_faces` creation & disk `geometry_bindings.yaml` persistence (zero mesh IDs in `semantic_regions.yaml`) → derived-triangle `t:0`/`f:2` rejection → `add`, `remove`, `replace`, zero-snapshot no-ops, `400 empty_binding_not_allowed` on remove-final → vertex & edge bindings → cross-region overlap allowance & exact-duplicate rejection → `409 region_referenced_by_bindings` guard & live dependency index → atomic single-snapshot bulk commit, zero-snapshot all-no-op bulk, and invalid bulk rollback → stale `409 revision_conflict` → concurrent writer race (`1` commit + `1` `409`, clean `revisions/` with zero `.staging*`) → injected `_atomic_replace_path` `OSError` rollback (`500 internal_error`, zero host path leakage, `CURRENT` intact) → invariant `geometryConfigRevision`, `100%` warm procedural cache hit & byte-identical head mesh, unchanged OBJ asset bytes, unchanged `GeometrySelectionState` & overlays → explicit binding deletes releasing `nail` deletion guard → `closeDeveloperDraft()` / `reopenDeveloperDraft()` → cold backend restart persistence & `GET /validate` valid → zero geometry regeneration, bit-for-bit `data/models/human/` invariance, and Sculpt Mode isolation.
- **Security, Boundary & Regression Audit:** Confirmed `95` Python files with zero external imports, zero runtime `eval()`/`exec()`, zero raw YAML/mesh-byte logs, zero frontend `localStorage`/`IndexedDB`/`innerHTML` sinks in binding modules, intact Electron security flags (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`) and `vite.config.ts` `base: './'`, `0` production defects discovered, and full regression gate passed (**344 backend [339 passed, 5 Windows symlink skips], 234 frontend, 27 E2E, `11/11` geometry baselines / `112/112` meshes SHA-256 identical**).
- **Closure Report & Documentation Sync:** Published [ANAT_305D_PHASE_2_6_VALIDATION.md](ANAT_305D_PHASE_2_6_VALIDATION.md) (acceptance matrix `ANAT-305A`–`305D`, Phase 3.1/3.2/3.3 readiness handoff preserving original roadmap numbering, explicit `NOT VERIFIED` live browser/Electron manual checklist) and synchronized 11 architecture/project docs.

### Unchanged
- Zero production code, `data/models/human/`, `baseline.json`, procedural geometry algorithms, or Phase 3 parameterization/deformation features modified.

---

## [ANAT-305C — Developer Mode Geometry Binding Editor] — 2026-12-31

### Added (Frontend Geometry Binding Editor & 8th Developer Workspace)
- **Eight-Destination Developer Workspace & Toolbar Entry (`DeveloperWorkspaceState.ts`, `draftLifecycle.ts`, `DeveloperToolbar.tsx`, `DeveloperWorkspace.tsx`, `App.tsx`):**
  - Extended `DeveloperSectionId` with `'bindings'` (`Overview`, `Mesh Assets`, `Components`, `Parameters`, `Configuration`, `Regions`, `Bindings`, `Validation`), preserving WAI-ARIA `tablist`/`tab`/`tabpanel`, roving `tabIndex`, `Arrow`/`Home`/`End` keyboard navigation, hidden-panel focus safety (`transferFocusOutOfHiddenPanels()`), mounted-hidden panel preservation, persistent `<Viewport3D>`, diagnostic jump-to-section routing (`geometry_bindings` → `developer-geometry-bindings-panel`), and dirty-state model-switch safeguards.
  - Wired `DeveloperToolbar`'s **Bindings** button (`data-toolbar-bindings="true"`) to navigate directly to the Bindings workspace when a model is selected while keeping the remaining 3 planned tools (`Regions`, `Parameters`, `Deformers`) disabled.
  - Added `handleSyncDraftRevisionForBindings()` in `App.tsx` synchronizing `modelRevision`/`manifestRevision`/`updatedAt` in place without clearing imported previews, `GeometrySelectionState`, camera pose, visualization mode, or Sculpt Mode state.
- **Typed Geometry Binding API Client (`src/api/backendClient.ts`):**
  - Added `fetchGeometryBindings()`, `createGeometryBinding()`, `updateGeometryBinding()`, `deleteGeometryBinding()`, `bulkUpdateGeometryBindings()`, and `GeometryBindingApiError` consuming the exact ANAT-305A/305B routes with zero new backend endpoints.
- **Pure Selection-to-Binding Engine & Accessible Editor (`src/workspaces/developer/geometryBindings.ts`, `GeometryBindingsPanel.tsx`):**
  - Implemented strict `validateSelectionForBindingAssignment()` enforcing Developer Mode, editable draft status, existing region, registered asset, active non-disposed non-partial imported OBJ preview, matching `GeometrySelectionScope` (`topologySchemaVersion === "1.0"`, hash & source counts), non-empty selection for the chosen element kind, and canonical `v:`/`e:`/`f:` bounds.
  - Implemented user-specified immutable `bindingId` Create Binding, explicit Add Selected, Remove Selected (blocking final-element removal with `empty_binding_not_allowed`, never auto-deleting), Replace With Selection (inline confirmation), Delete Binding (inline confirmation, zero cascade), region/asset/kind filters, bounded element-ID chip rendering (`MAX_DISPLAYED_ELEMENT_IDS = 24`), live `byRegion` deletion-guard visibility, HTTP `409 revision_conflict` recovery preserving pending intent & selection, deferred `isActive` GET loading with stale abort guards & success-only cache keys, duplicate-submission guards, dirty-state isolation (viewport picking never marks draft dirty), zero selection persistence, and read-only packaged/published/deprecated/broken model protection.
- **Tests & Docs:** Added `tests/frontend/geometry_bindings_editor.test.ts` (10 suites covering all 17 areas) and `tests/e2e/developer_geometry_bindings_editor.test.ts` (live HTTP E2E with cold restart, conflict recovery, region deletion guard, and procedural cache/mesh invariance), updated existing navigation/toolbar tests for 8 destinations and 3 remaining planned toolbar buttons, and synchronized 10 docs (**344 backend [5 skipped], 234 frontend, 26 E2E passing; `11/11` geometry baselines / `112/112` meshes SHA-256 unchanged**).

### Unchanged
- Zero backend route/schema changes, procedural geometry algorithm changes, Sculpt Mode changes, `data/models/human/` edits, or `baseline.json` changes. Live browser/Electron DOM/WebGL interactions remain **NOT VERIFIED** in headless runs.

---

## [ANAT-305B — Transactional Geometry Binding Management] — 2026-12-31

### Added (Backend Transactional Binding Mutations & Bounded Bulk Operations Only)
- **Pure Geometry Binding Mutation & Bulk Engine (`python_backend/services/geometry_binding_mutations.py`):**
  - Implemented copy-on-write, fully validated binding transformations reusing ANAT-305A schema, asset-integrity, and authoritative topology validation: `apply_create_binding()`, `apply_update_binding_membership()` (`replace` | `add` | `remove`), `apply_delete_binding()`, and bounded atomic `apply_bulk_binding_operations()` (`MAX_BULK_BINDING_OPERATIONS = 64`).
  - Enforced immutable binding identity (`bindingId`, `regionId`, `assetId`, `contentSha256`, `topologySchemaVersion`, `elementKind`), canonical ascending numeric `elementIds` sorting, zero-snapshot no-ops for add-existing/remove-absent/identical-replace/all-no-op bulk, explicit `400 empty_binding_not_allowed` on empty replace or final-element removal (never auto-deleting empty bindings), conflicting-target rejection within a bulk batch (`400 invalid_bulk_operation`), and non-cascade deletion preserving semantic regions and OBJ asset blobs.
- **Transactional DraftService & Router Integration (`draft_service.py`, `router.py`, `geometry_binding_service.py`):**
  - Added `DraftService.{create,update,delete,bulk_update}_draft_geometry_binding(s)` strictly via `DraftService.update_draft_files()` (`allow_noop=True/False`, `invalidate_geometry_caches=False`, `validate_geometry=False`), advancing `modelRevision` per actual change while preserving `geometryConfigRevision`, procedural caches, OBJ asset bytes, canonical topology IDs, and zero-snapshot no-ops, and immediately updating dependency reporting & region deletion guards.
  - Added `POST /api/models/{id}/geometry-bindings` (`201`), `PATCH /api/models/{id}/geometry-bindings/{bindingId}` (`200`), `DELETE /api/models/{id}/geometry-bindings/{bindingId}` (`200`), and `POST /api/models/{id}/geometry-bindings/bulk` (`200`) with full structured sanitized error mapping (`400`, `403 model_not_editable`, `404 model_not_found`/`binding_not_found`, `409 revision_conflict`, `422`, `500 asset_integrity_error`/`internal_error`).
- **Tests & Docs:** Added `python_backend/tests/test_geometry_binding_management.py` (6 suites covering all 28 required scenarios, concurrent race, I/O rollback, cold restart, non-human plugin, and cache/revision invariance) and `tests/e2e/geometry_binding_management.test.ts` (live HTTP E2E with cold restart), updated ANAT-305A packaged `POST` checks to `403 model_not_editable`, and synchronized 10 docs (**344 backend [5 skipped], 224 frontend, 25 E2E passing; `11/11` geometry baselines / `112/112` meshes SHA-256 unchanged**).

### Unchanged
- Zero frontend binding editor UI, Sculpt Mode changes, procedural geometry algorithm changes, `data/models/human/` edits, or `baseline.json` changes.

---

## [ANAT-305A — Geometry Binding Schema, Validation, and Dependency Contracts] — 2026-12-31

### Added (Backend Schema, Integrity Validation, Dependency Index & Read-Only API Only)
- **Persistent Geometry Binding Schema (`python_backend/schemas/geometry_binding_schema.py`):**
  - Defined optional, model-independent `geometry_bindings.yaml` (`schemaVersion: "1.0"`) connecting `(modelId, regionId)` to immutable `(assetId, contentSha256, topologySchemaVersion: "1.0", elementKind, elementIds[])` without embedding mesh element IDs in `semantic_regions.yaml`.
  - Enforced canonical immutable `bindingId` (`^[a-z][a-z0-9_]{0,63}$`, rejecting reserved IDs), strict canonical source element IDs (`v:<0|[1-9][0-9]*>`, `e:...`, `f:...`, rejecting negatives, leading zeros, wrong kind prefixes, derived triangle `t:`, and GPU buffer IDs), strict field allow-lists rejecting raw coordinates/triangles/GPU indices/deformers/expressions/paths, cross-region overlap allowance, exact-duplicate binding record rejection (`duplicate_binding_record`), intra-binding duplicate element rejection, conservative iterative limits (`2 MiB`, `512` bindings, `10,000` elements/binding, `100,000` total refs), and deterministic canonical numeric-sorted YAML serialization.
- **Cross-Reference, Asset Integrity, Dependency Index & Read-Only API (`geometry_binding_service.py`, `draft_storage.py`, `model_schema.py`, `loader.py`, `draft_service.py`, `draft_transaction.py`, `draft_validator.py`, `router.py`):**
  - Validated same-model `regionId` existence, same-model `assets.yaml` registration, `contentSha256` match, confined SHA-256 blob verification (`read_verified_blob_under_root()`, fail-closed without auto-repair), and authoritative `inspect_obj_topology()` bounds via a bounded invocation-local cache (`<= 32` distinct assets) without populating `CompositionEngine` or `_GRAPH_CACHE`.
  - Added `geometry_bindings.yaml` to `TOP_LEVEL_TRACKED_YAML`/`OPTIONAL_TOP_LEVEL_YAML` and `DraftService.create_draft_from_model()` (copying verified asset blobs when cloning bound drafts), advancing `modelRevision` when present while keeping historical revisions, `geometryConfigRevision`, and procedural caches invariant.
  - Added strictly read-only dependency index (`byRegion`, `byAsset`, `byBinding`, `summary`) and deletion-guard helpers, enforced `409 region_referenced_by_bindings` inside `DraftService.delete_draft_semantic_region()`, isolated corrupt drafts in catalog `errors` and `DraftValidationService` (`recoveryCode: "invalid_geometry_bindings"` / `"asset_integrity_error"`), and exposed strictly read-only `GET /api/models/{model_id}/geometry-bindings` (pagination, `summaryOnly`, `regionId`/`assetId`/`elementKind` filters, `400`/`404`/`422`/`500`, zero host path leakage, zero mutation routes).
- **Tests & Docs:** Added `python_backend/tests/test_geometry_binding_schema.py` (17 tests: 16 passed, 1 Windows symlink skip + cross-platform mocked symlink check covering all 24 required scenarios) and `tests/e2e/geometry_binding_schema_readonly.test.ts` (live HTTP E2E with cold restart), created [GEOMETRY_BINDINGS.md](../architecture/GEOMETRY_BINDINGS.md), and synchronized 10 docs (**338 backend [5 skipped], 224 frontend, 24 E2E passing; `11/11` geometry baselines / `112/112` meshes SHA-256 unchanged**).

### Unchanged
- Zero binding mutation endpoints, frontend UI/Sculpt Mode changes, procedural geometry algorithm changes, `data/models/human/` edits, or `baseline.json` changes.

---

## [ANAT-304D — Phase 2.5 Semantic Region Hierarchy Closure] — 2026-12-31

### Verified & Closed
- **Connected 35-Step Phase 2.5 Closure E2E (`tests/e2e/phase_2_5_semantic_regions.test.ts`):** Verified end-to-end live HTTP lifecycle against an isolated temporary `ANATOMIA_DATA_DIR`: catalog discovery → draft creation → packaged `403 model_not_editable` guard → empty GET → 3-level hierarchy (`right_hand -> index_finger -> index_finger_nail`) → rename/description edit preserving immutable `regionId` → sibling `middle_finger` creation & complete-group reorder → intact subtree reparenting → self-parent (`422`), descendant cycle (`422`), 17th-level depth overflow (`422`), duplicate sibling order (`400`), and non-leaf delete (`409 region_has_children`) rejection → leaf delete & selection reconciliation → zero-snapshot no-op → stale revision `409` → live concurrent competing edits (`1` commit + `1` `409`, clean `revisions/` with zero `.staging*`) → `modelRevision` advance with invariant `geometryConfigRevision`, `100%` warm procedural cache hit & identical head mesh SHA-256 → imported OBJ asset, topology summary, and session-local `GeometrySelectionState` (`v:0`) invariance → Close/Reopen & cold backend restart persistence → `GET /validate` valid → bit-for-bit `data/models/human/` invariance → zero geometry bindings or mesh element IDs in committed `semantic_regions.yaml`.
- **Security, Boundary & Regression Audit:** Confirmed `90` Python files with zero external imports, zero runtime `eval()`/`exec()`, zero raw YAML or mesh-byte logs, intact Electron security boundaries (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`) and `vite.config.ts` `base: './'`, `0` production defects discovered, and full regression gate passed (**321 backend [317 passed, 4 Windows symlink skips], 224 frontend, 23 E2E, `11/11` geometry baselines / `112/112` meshes SHA-256 identical**).
- **Closure Report & Documentation Sync:** Published [ANAT_304D_PHASE_2_5_VALIDATION.md](ANAT_304D_PHASE_2_5_VALIDATION.md) (acceptance matrix `ANAT-304A`–`304D`, Phase 2.6 Geometry Bindings handoff contract, explicit `NOT VERIFIED` live browser/Electron manual checklist) and synchronized 9 architecture/project docs.

### Unchanged
- Zero production code, `data/models/human/`, `baseline.json`, procedural geometry algorithms, or Phase 2.6 geometry bindings modified.

---

## [ANAT-304C — Developer Mode Semantic Region Hierarchy Editor] — 2026-12-31

### Added (Frontend Semantic Region Editor & 7th Developer Workspace)
- **Seven-Destination Developer Workspace (`DeveloperWorkspaceState.ts`, `draftLifecycle.ts`, `DeveloperWorkspace.tsx`, `App.tsx`):**
  - Extended `DeveloperSectionId` with `'regions'` (`Overview`, `Mesh Assets`, `Components`, `Parameters`, `Configuration`, `Regions`, `Validation`), preserving WAI-ARIA `tablist`/`tab`/`tabpanel`, roving `tabIndex`, `Arrow`/`Home`/`End` keyboard navigation, hidden-panel focus safety (`transferFocusOutOfHiddenPanels()`), mounted-hidden panel preservation, persistent `<Viewport3D>`, diagnostic jump-to-section routing (`semantic_regions` → `developer-semantic-regions-panel`), and dirty-state model-switch safeguards.
  - Added lightweight `handleSyncDraftRevisionForRegions()` in `App.tsx` synchronizing `modelRevision`/`manifestRevision`/`updatedAt` in place without disturbing `geometryConfigRevision`, procedural/imported previews, `GeometrySelectionState`, camera pose, visualization mode, or Sculpt Mode.
- **Typed Semantic Region API Client (`src/api/backendClient.ts`):**
  - Added `fetchSemanticRegions()`, `createSemanticRegion()`, `updateSemanticRegion()`, `reparentSemanticRegion()`, `reorderSemanticRegions()`, `deleteSemanticRegion()`, and `SemanticRegionApiError` consuming the existing ANAT-304A/304B endpoints with full revision, `noOp`, field-error, and diagnostic preservation.
- **Pure Hierarchy Engine & Accessible Editor (`src/workspaces/developer/semanticRegions.ts`, `SemanticRegionsPanel.tsx`):**
  - Implemented strictly iterative tree construction/flattening (`<= 512` regions, `<= 16` levels, server sibling ordering with `regionId` tie-breaking), WAI-ARIA `role="tree"`/`role="treeitem"` keyboard navigation, expand/collapse controls, empty state, and XSS-safe plain-text rendering.
  - Implemented Create Root / Create Child workflows (strict local validation mirroring backend, never auto-generating `regionId`), immutable `regionId` details editor (`name`, `description`, Save/Discard, status pills), safe reparenting excluding self/descendants/depth overflows (no drag-and-drop), complete sibling Move Up / Move Down reordering, conservative leaf-only deletion with `region_has_children` explanation and explicit confirmation, HTTP `409 revision_conflict` local-edit preservation + Reload Latest, deferred `isActive` GET loading with stale abort guards, duplicate-submission prevention, and read-only packaged/published/broken model restrictions.
- **Tests & Docs:** Added `tests/frontend/semantic_regions_editor.test.ts` (10 suites covering all 24 criteria) and `tests/e2e/developer_semantic_regions_editor.test.ts` (live HTTP client E2E with cold restart), updated 7-tab assertions in `developer_navigation_shell.test.ts` and `workspaces.test.ts`, and synchronized 8 docs (**321 backend [4 skipped], 224 frontend, 22 E2E passing; `11/11` geometry baselines / `112/112` meshes SHA-256 unchanged**).

### Unchanged
- Zero backend Python code, `data/models/human/`, `baseline.json`, procedural geometry algorithms, `Viewport3D.tsx`, `GeometrySelectionState`, or Sculpt Mode files modified.

---

## [ANAT-304B — Transactional Semantic Region Management] — 2026-12-31

### Added (Backend Transactional Region Operations Only)
- **Pure Semantic Region Mutation Engine (`python_backend/services/semantic_region_service.py`):**
  - Implemented copy-on-write, fully validated hierarchy transformations reusing ANAT-304A (`validate_semantic_region_document()`, `dump_semantic_region_yaml()`): `apply_create_region()`, `apply_update_region_metadata()`, `apply_reparent_region()`, `apply_reorder_siblings()`, and `apply_delete_region()`.
  - Enforced immutable `regionId` (`^[a-z][a-z0-9_]{0,63}$`), iterative cycle & subtree-depth validation (`422 hierarchy_cycle` / `hierarchy_depth_exceeded`), max 512 count (`422 invalid_semantic_regions`), explicit destination sibling order policy (no collision when explicit; deterministic `max(order)+1` append when omitted; zero unrelated branch renumbering), strict complete-group sibling reorder (`400 invalid_reorder_payload` on partial/duplicate/foreign payloads), and conservative leaf-only deletion (`409 region_has_children` with `childRegionIds[]`, no cascade).
- **Transactional DraftService & Router Integration (`draft_service.py`, `router.py`):**
  - Added `DraftService.{create,update,reparent,reorder,delete}_draft_semantic_region()` strictly reusing `DraftService.update_draft_files()` with `allow_noop=True`, `invalidate_geometry_caches=False`, and `validate_geometry=False`, preserving `geometryConfigRevision`, `CompositionEngine` / metric-graph caches, imported mesh asset blobs, and asset topology identities while advancing `modelRevision` atomically per actual change and skipping snapshots on no-ops.
  - Added `POST /api/models/{id}/semantic-regions` (`201`), `PATCH /api/models/{id}/semantic-regions/{regionId}` (`200`), `POST /api/models/{id}/semantic-regions/{regionId}/reparent` (`200`), `POST /api/models/{id}/semantic-regions/reorder` (`200`), and `DELETE /api/models/{id}/semantic-regions/{regionId}` (`200`) with structured sanitized error codes (`400`, `403 model_not_editable`, `404 model_not_found`/`region_not_found`, `409 revision_conflict`/`region_has_children`, `422`, `500 internal_error`) and zero host path leakage.
- **Tests & Docs:** Added `python_backend/tests/test_semantic_region_management.py` (10 suites covering all 24 required scenarios, concurrency race, I/O rollback, non-human plugin, and asset/cache invariance) and `tests/e2e/semantic_region_management.test.ts` (live HTTP E2E with cold backend restart), and synchronized 9 docs (**321 backend [4 skipped], 214 frontend, 21 E2E passing; `11/11` geometry baselines / `112/112` meshes SHA-256 unchanged**).

### Unchanged
- Zero modifications to `data/models/human/`, `baseline.json`, procedural geometry algorithms, frontend UI/Sculpt Mode, or existing parameter/asset/selection contracts.

---

## [ANAT-304A — Semantic Region Schema and Hierarchy Validation] — 2026-12-31

### Added (Backend Schema, Validation & Read-Only Inspection Only)
- **Persistent Semantic Region Schema & Iterative Validator (`python_backend/schemas/semantic_region_schema.py`):**
  - Defined optional, model-independent `semantic_regions.yaml` (`schemaVersion: "1.0"`) with strict allow-lists (`schemaVersion`, `regions`; per-region `regionId`, `name`, `parentRegionId`, `description`, `order`), rejecting unknown fields and any embedded mesh/topology/selection/binding keys (`vertices`, `edges`, `faces`, `assetId`, `selection`, `bindings`).
  - Enforced canonical immutable `regionId` syntax (`^[a-z][a-z0-9_]{0,63}$`, rejecting reserved IDs and auto-trimming/renaming), non-empty trimmed display `name` (allowing repeated names under different parents), bounded plain-text `description`, strict nonnegative integer `order` (rejecting booleans), and safety budgets (`MAX_SEMANTIC_REGIONS = 512`, `MAX_SEMANTIC_REGION_DEPTH = 16` levels).
  - Implemented strictly iterative 3-color cycle detection, depth validation, duplicate-ID/self-parent/missing-parent/sibling-order-collision checks (`validate_semantic_region_hierarchy()`), iterative depth-first sibling ordering (`ordered_regions()`), and canonical YAML round-trip serialization (`serialize_semantic_region_document()`, `dump_semantic_region_yaml()` via `core/serialization/yaml_loader.py`).
- **Model Loading, Snapshot Tracking, Validation & Read-Only API (`model_schema.py`, `loader.py`, `draft_storage.py`, `draft_service.py`, `draft_validator.py`, `model_service.py`, `router.py`):**
  - Added optional `semantic_regions` onto `ModelDefinition` (excluded from `compute_geometry_config_revision()` so `geometryConfigRevision` and `CompositionEngine` caches remain completely invariant) and added `"semantic_regions.yaml"` to `TOP_LEVEL_TRACKED_YAML`, `OPTIONAL_TOP_LEVEL_YAML`, and `DraftService._OPTIONAL_TOP_LEVEL_YAML` (preserving exact `modelRevision` when absent and advancing deterministically when present).
  - Loaded optional `semantic_regions.yaml` via `_safe_child_file()` (rejecting symlinks/traversal in user drafts), updated `ModelLoader.load()` fallback scan to surface real validation errors rather than masking broken drafts as `404`, classified `SemanticRegionValidationError` under `recoveryCode: "invalid_semantic_regions"` & `category: "semantic_regions"` in `DraftValidationService` and catalog isolation, and exposed read-only `GET /api/models/{model_id}/semantic-regions` (`200` / `404` / `422` with sanitized diagnostics and zero host path leakage; no mutation routes).
- **Tests & Docs:** Added `python_backend/tests/test_semantic_region_schema.py` (22 tests: 21 passed, 1 Windows unprivileged symlink skip) and `tests/e2e/semantic_region_schema_readonly.test.ts` (live HTTP E2E), created [SEMANTIC_REGIONS.md](../architecture/SEMANTIC_REGIONS.md), and synchronized 9 docs (**311 backend [4 skipped], 214 frontend, 20 E2E passing; `11/11` geometry baselines / `112/112` meshes SHA-256 unchanged**).

### Unchanged
- Zero modifications to `data/models/human/`, `baseline.json`, procedural geometry algorithms, frontend UI/Sculpt Mode, or existing parameter/asset/selection contracts.

---

## [ANAT-303D — Phase 2.4 Geometry Selection Closure] — 2026-12-30

### Verified & Closed
- **Connected 30-Step Phase 2.4 Closure E2E (`tests/e2e/phase_2_4_geometry_selection.test.ts`):** Verified end-to-end live HTTP + pure Three.js selection lifecycle against an isolated temporary `ANATOMIA_DATA_DIR`: catalog discovery → draft creation → OBJ import (quad + shared-vertex triangle + occluded back triangle) → immutable `assetId`/`contentSha256` verification & backend↔client canonical edge/provenance parity → `GeometrySelectionScope` binding → vertex `v:0` pick & solid-vs-wireframe occlusion check → perimeter-only edge `e:0` pick (quad fan diagonal rejected) → both quad triangles mapped to `f:0` → `Shift` add, `Ctrl/Cmd` toggle, `Alt` remove, orbit-drag suppression → overlay buffer accuracy (quad=2 tris, independent ownership, non-truncating budget check, idempotent disposal) → Clear active kind & Clear All with zero network calls and `isDirty: false` → procedural↔imported switch hiding overlays without mutating selection → duplicate re-import stability → modified Asset B switch & stale-summary rejection → cross-draft `404` isolation → `100%` warm procedural cache hit → Close/Reopen across cold backend restart resetting selection while preserving asset identity and zero selection files on disk → bit-for-bit `data/models/human/` & Sculpt isolation invariance.
- **Security, Non-Persistence & Regression Audit:** Confirmed `86` Python files with zero external imports, zero runtime `eval()`/`exec()`, zero backend `/selection` endpoints, zero `localStorage`/`sessionStorage`/`IndexedDB`/`fetch` calls in selection modules, intact Electron security boundaries (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`) and `vite.config.ts` `base: './'`, and full regression gate (**289 backend [3 skipped], 214 frontend, 19 E2E, `11/11` geometry baselines / `112/112` meshes SHA-256 identical**).
- **Documentation & Phase 2.5 Handoff:** Created [ANAT_303D_PHASE_2_4_VALIDATION.md](ANAT_303D_PHASE_2_4_VALIDATION.md) and synchronized 8 architecture/project docs preserving authoritative roadmap numbering (`Phase 2.4` Geometry Selection → `Phase 2.5` Semantic Region Hierarchy → `Phase 2.6` Geometry Bindings).

### Unchanged
- Zero production defects found; zero backend Python code, `data/models/human/`, `baseline.json`, procedural geometry algorithms, or Sculpt Mode files modified.

---

## [ANAT-303C — Selection Tools and Visual Overlays] — 2026-12-30

### Added (Frontend-Only, Session-Local & GPU-Safe)
- **Deterministic Modifier Semantics (`src/workspaces/developer/geometryPicking.ts`, `DeveloperWorkspaceState.ts`):**
  - Added `resolveSelectionModifierMode()` (`Ctrl/Cmd > Alt > Shift > Plain`) and extended `CompletedPickGesture` & `applyGeometryPickResult()` so plain click replaces active-kind selection (empty click clears active kind only), `Shift+click` adds, `Ctrl/Cmd+click` toggles, and `Alt+click` removes (conflict-free with `OrbitControls`), while modified empty-canvas clicks preserve selection and orbit drags/wheel/non-primary/overlay clicks remain ignored.
  - Added `clearDeveloperGeometrySelectionKind()` alongside `clearDeveloperGeometrySelection()` without touching `isDirty`, revisions, or Sculpt Mode.
- **GPU-Safe Bounded Selection Overlays (`src/workspaces/developer/geometrySelectionOverlay.ts`, `src/components/Viewport3D.tsx`):**
  - Built `buildGeometrySelectionOverlayBundle()` & `evaluateGeometrySelectionOverlayBudget()` allocating strictly overlay-owned `BufferGeometry`/`Float32Array` buffers for selected source vertices (`v:*`, incl. duplicate positions), canonical perimeter edges (`e:*`, zero fan diagonals), and source polygon faces (`f:*`, expanding every derived triangle mapped via `triangleToSourceFace`).
  - Enforced explicit non-truncating budgets (`25k` selected verts, `50k` selected edges, `25k` selected faces, `50k` face overlay tris, `150k` total overlay verts); exceeding any budget returns `status: 'budget_exceeded'`, `truncated: false`, and an explicit UI limit notice.
  - Mounted isolated `DeveloperImportedSelectionOverlay` group (`importedSelectionOverlayGroup`) and 6 dedicated disposable active/subtle materials in `Viewport3D.tsx` (`polygonOffset` depth-safe, hidden cleanly when returning to procedural preview or Sculpt Mode without mutating selection, disposed on selection change/asset switch/preview disposal/context loss/unmount).
- **Accessible UI Controls & Legend (`src/workspaces/developer/DraftMeshAssetsPanel.tsx`, `DeveloperWorkspace.tsx`, `App.tsx`):**
  - Added accessible **Clear Vertices/Edges/Faces** and **Clear All** actions (`aria-label`, disabled states), short modifier-key guidance, matching visual color legend (`GEOMETRY_SELECTION_OVERLAY_COLORS`), and budget-exceeded status banner with zero persistent save or draft dirty state.
- **Tests & Docs:** Added `tests/frontend/geometry_selection_overlays.test.ts` (4 tests / 3 suites), updated `tests/frontend/geometry_selection.test.ts`, and synchronized 7 architecture/project docs (**289 backend [3 skipped], 214 frontend, 18 E2E passing; 11/11 geometry baselines / 112/112 meshes SHA-256 unchanged**).

### Unchanged
- Zero backend Python code, HTTP endpoints, `data/models/human/`, `baseline.json`, procedural geometry algorithms, or Sculpt Mode files modified.

---

## [ANAT-303B — Interactive Vertex, Edge, and Face Picking] — 2026-12-30

### Added (Frontend-Only, Read-Only & Session-Local)
- **Pure Picking & Pointer Safety Module (`src/workspaces/developer/geometryPicking.ts`):**
  - Implemented canonical source face picking (`THREE.Raycaster` with `THREE.DoubleSide` matching displayed imported surfaces, mapped strictly via `preview.provenance.triangleToSourceFace` to `f:<idx>`), scale-independent `10px` CSS vertex picking (`v:<idx>`), and perspective-clipped `7px` CSS canonical perimeter edge picking (`e:<idx>` over `canonicalTopology.edgeEndpoints` — never fan triangulation diagonals, safe for zero-length projected segments).
  - Implemented deterministic `(screenDistancePx, hitDistance, sourceIndex)` tie-breaking, `'surface'` candidate-ray occlusion (`<= 64` screen-threshold candidates) when solid surface is displayed vs `'through'` in wireframe-only modes, bounded interactive budgets (`<= 100k` vertices, `<= 300k` edges, `<= 200k` triangles), and explicit Partial Inspection Mode rejection.
  - Implemented `createViewportPickPointerTracker()` enforcing completed primary-button clicks (`<= 4px` CSS drag threshold, suppressing orbit drags, wheel zoom, right/middle clicks, multi-touch, UI overlays, out-of-canvas clicks, mid-click context changes, and blur/cancel/unmount), `resolveGeometryPickingEligibility()`, and `applyGeometryPickResult()` (single selection for active kind; canvas miss clears active kind only).
- **Viewport, Toolbar & Workspace Integration (`Viewport3D.tsx`, `DeveloperToolbar.tsx`, `DeveloperWorkspaceState.ts`, `DeveloperWorkspace.tsx`, `DraftMeshAssetsPanel.tsx`, `App.tsx`):**
  - Connected non-blocking pointer listeners on the shared WebGL canvas strictly for Developer Mode complete imported OBJ previews (never blocking `OrbitControls`, never mutating disposed `BufferGeometry`, cleaned up on unmount/context loss).
  - Enabled `DeveloperToolbar` `Vertices`, `Edges`, and `Faces` mode toggles (`data-selection-tool`) strictly when `resolveGeometryPickingEligibility().enabled === true` while keeping remaining 4 planned tools (`Regions`, `Bindings`, `Parameters`, `Deformers`) disabled.
  - Updated `DraftMeshAssetsPanel` read-only **Geometry Selection** summary to show the latest picked canonical element ID and active picking status without adding selection overlays or editing controls.
- **Tests & Docs:** Added `tests/frontend/geometry_picking.test.ts` (8 tests / 2 suites), updated toolbar assertions in `workspaces.test.ts`, `draft_mesh_assets.test.ts`, and `geometry_selection.test.ts`, and synchronized 7 architecture/project docs (**289 backend [3 skipped], 210 frontend, 18 E2E passing; 11/11 geometry baselines / 112/112 meshes SHA-256 unchanged**).

### Unchanged
- Zero backend Python code, HTTP endpoints, `data/models/human/`, `baseline.json`, procedural geometry algorithms, or Sculpt Mode files modified.

---

## [ANAT-303A — Geometry Selection State and Identity Contracts] — 2026-12-30

### Added (Frontend-Only, Session-Local)
- **Geometry Selection Identity & Pure State Module (`src/workspaces/developer/geometrySelection.ts`):**
  - Defined `GeometryElementKind` (`'vertex' | 'edge' | 'face'`), `GeometryElementReference` (`assetId`, `contentSha256`, `topologySchemaVersion`, `elementKind`, `elementId`), `GeometryTopologyBounds`, `GeometrySelectionScope`, `GeometrySelectionState`, and `GeometrySelectionCounts`.
  - Implemented strict canonical ID formatting/parsing (`v:<idx>`, `e:<idx>`, `f:<idx>`) rejecting GPU buffer indices, derived render triangle indices, negative/leading-zero/malformed IDs, and cross-asset/cross-hash/cross-schema references, bounded strictly against authoritative ANAT-302A source counts (`counts.vertices`, `counts.edges`, `counts.faces` — never `counts.triangles`).
  - Implemented immutable pure selection operations (`createEmptyGeometrySelection`, `setGeometrySelectionScope`, `reconcileGeometrySelectionWithTopologySummary`, `setActiveGeometryElementKind`, `selectGeometryElement`, `addGeometryElement`, `removeGeometryElement`, `toggleGeometryElement`, `clearGeometrySelection`, `clearGeometrySelectionKind`, `getGeometrySelectionCounts`, `isGeometryElementSelected`) with canonical numeric sorting, idempotence, per-kind preservation across kind switches, stale async topology rejection, and duplicate-import identity stability.
- **Developer Workspace Integration (`DeveloperWorkspaceState.ts`, `modelSelectionState.ts`, `draftLifecycle.ts`, `App.tsx`, `DeveloperWorkspace.tsx`, `DraftMeshAssetsPanel.tsx`):**
  - Stored optional `geometrySelection?: GeometrySelectionState` directly inside the existing `DeveloperWorkspaceState` (zero new stores, zero browser/YAML persistence, zero `isDirty` mutation), clearing deterministically on model switch, asset switch, and draft close/reopen.
  - Added a compact read-only **Geometry Selection** summary inside `DraftMeshAssetsPanel` displaying active asset identity, active element kind, vertex/edge/face counts, and `"Geometry selection tools are not enabled yet."` while keeping `DeveloperToolbar` `Vertices`/`Edges`/`Faces` disabled.
- **Tests & Docs:** Added `tests/frontend/geometry_selection.test.ts` (10 tests / 3 suites covering all 25 verification criteria) and synchronized 7 architecture/project docs (**289 backend [3 skipped], 202 frontend, 18 E2E passing; 11/11 geometry baselines / 112/112 meshes SHA-256 unchanged**).

### Unchanged
- Zero backend Python code, HTTP endpoints, `Viewport3D.tsx`, `data/models/human/`, `baseline.json`, procedural geometry algorithms, or Sculpt Mode files modified.

---

## [ANAT-302D — Phase 2.3 Mesh Import and Inspection Closure] — 2026-12-30

### Verified & Closed
- **Connected 24-Step Phase 2.3 Closure E2E (`tests/e2e/phase_2_3_mesh_import_inspection.test.ts`):** Verified end-to-end live HTTP lifecycle against an isolated temporary `ANATOMIA_DATA_DIR`: catalog discovery → draft creation → packaged read-only `403` guard → warm procedural cache → OBJ import (`assets.yaml` + immutable SHA-256 blob + `modelRevision` advance + invariant `geometryConfigRevision` + `100%` warm cache hit) → duplicate `noOp: true` & stale `409` protection → asset listing/selection → verified content & topology summary → full `(assetId, topologySchemaVersion, elementKind, elementId)` `v:*`/`e:*`/`f:*` & `fan_ordered` provenance parity → imported preview decode & procedural↔imported switching + GPU disposal → byte-change identity invalidation & multi-asset retention → cross-draft `404` isolation → Close/Reopen + cold backend restart identity stability → bit-for-bit `data/models/human/` & procedural geometry invariance.
- **Security, Boundary & Regression Audit:** Verified `86` Python files with zero external imports (`PyYAML`/`numpy`/`pytest`), zero `eval()`/`exec()` calls, and zero raw mesh byte logging; verified Electron `contextIsolation: true` / `nodeIntegration: false` / `sandbox: true` and `vite.config.ts` `base: './'`; verified full regression gate (**289 backend [3 skipped], 192 frontend, 18 E2E, `11/11` geometry baselines / `112/112` meshes SHA-256 identical**).
- **Documentation & Phase 2.4 Handoff:** Created [ANAT_302D_PHASE_2_3_VALIDATION.md](ANAT_302D_PHASE_2_3_VALIDATION.md) and synchronized 9 architecture/project docs preserving authoritative roadmap phase numbering (`Phase 2.3` Mesh Import and Inspection → `Phase 2.4` Geometry Selection → `Phase 2.5` Semantic Region Hierarchy → `Phase 2.6` Geometry Bindings).

### Unchanged
- Zero backend Python code, `data/models/human/`, `baseline.json`, procedural geometry algorithms, or Sculpt Mode files modified.

---

## [ANAT-302UX.3 — Developer Mode Interaction, Accessibility, and Regression Validation] — 2026-12-30

### Fixed (Targeted Audit Defects)
- **Hidden-Panel Focus Safety (`src/workspaces/developer/DeveloperWorkspaceState.ts`, `DeveloperWorkspace.tsx`, `DraftConfigurationEditor.tsx`):** Added `transferFocusOutOfHiddenPanels()` and wired effects on `activeSection` and `activeSubSection` so keyboard focus inside a newly hidden workspace tabpanel or Configuration subpanel transfers safely to the active tab without stealing focus from active-panel controls.
- **Deferred Async Cache-Key Lockout (`src/workspaces/developer/DraftMeshAssetsPanel.tsx`, `DraftParameterEditor.tsx`):** Fixed premature cache-key caching so `lastFetchedAssetsKeyRef`, `lastFetchedTopologyKeyRef`, and `lastLoadedDepKeyRef` are recorded strictly after successful fetch resolution (never before `await` and never on error/abort), allowing clean retries on tab re-entry after mid-fetch hides or transient errors; hiding `Mesh Assets` cancels in-flight read-only list/topology fetches without canceling explicit user uploads (`importGuardRef`).
- **Accessibility & Narrow-Viewport Polish (`DeveloperWorkspace.tsx`, `DraftConfigurationEditor.tsx`, `DraftParameterEditor.tsx`):** Added color-independent non-color markers (`*`, `!`, `✓`) paired with `sr-only` announcements on workspace & Configuration subtabs, added `aria-busy={busy}` on `DraftConfigurationEditor`, and added `min-w-0` / `flex-wrap` wrapping on sliders, numeric bound cells, and action rows for `320px` viewports.

### Verified & Documented
- Extended `tests/frontend/developer_contextual_editors.test.ts` with 3 targeted regression tests (9/9 passing), created comprehensive validation & closure report [ANAT_302UX_VALIDATION.md](ANAT_302UX_VALIDATION.md) (explicitly separating automated verification from manual browser/Electron checklists), and synchronized 5 docs (**289 backend [3 skipped], 192 frontend, 17 E2E passing; 11/11 geometry baseline cases / 112/112 meshes SHA-256 unchanged**).

---

## [ANAT-302UX.2 — Contextual Editor Integration and Layout Refinement] — 2026-12-30

### Added & Refined
- **Contextual Configuration Sub-Navigation & Routing (`src/workspaces/developer/DeveloperWorkspaceState.ts`, `DraftConfigurationEditor.tsx`, `DeveloperWorkspace.tsx`):**
  - Added typed `ConfigurationSubSectionId` (`'coefficients' | 'expressions' | 'profiles' | 'readonly'`), keyboard navigation helper `resolveNextConfigurationSubSectionKey()`, and `resolveDeveloperNavigationTargetForAnchor()` so diagnostic jump links in `DraftLifecyclePanel` navigate directly to both the target Developer section AND the exact Configuration subview (`Coefficients`, `Derived Metrics`, or `Profile Stations`).
  - Added WAI-ARIA `role="tablist"` / `role="tab"` / `role="tabpanel"` sub-navigation inside `DraftConfigurationEditor.tsx` showing only the active subview prominently while keeping all subviews mounted (`hidden` + `aria-hidden="true"` when inactive so hidden inputs are not focusable and unsaved values, active metric/station selections, previews, and `409` conflicts survive switching), removing nested inner scrollbars, preserving independent contextual Preview/Save/Discard actions (zero global "Save All"), and exposing explicit Saved/Unsaved/Previewing/Saving/Conflict badges.
- **Parameters Workspace List/Detail & Async Deferral (`src/workspaces/developer/DraftParameterEditor.tsx`):**
  - Organized Parameters into a responsive list/detail layout (`grid-cols-1 xl:grid-cols-[205px_minmax(0,1fr)]`) keeping `Add Parameter` discoverable and separating Definition & Constraints (with inline state pill), collapsible Deletion Safety (`<details>`), and Parameter Lifecycle subsections.
  - Added `isActive` + key-deduplicated `lastLoadedDepKeyRef` so hidden `Parameters` tabs do not trigger unsolicited background dependency fetches when edits happen in other workspaces.
- **Mesh Assets, Overview, Components & Validation Refinement (`DraftMeshAssetsPanel.tsx`, `DeveloperWorkspace.tsx`, `ComponentSelectorPanel.tsx`, `DraftLifecyclePanel.tsx`):**
  - Structured `DraftMeshAssetsPanel` into 4 clear stages (`OBJ Mesh Import` with status badge, `Registered Assets` with `Selected` badge, `Selected Asset Details` & explicit Preview Controls, `Topology Summary` with expandable diagnostics disclosure), added `isActive` key-deduplicated deferral for asset-list & topology fetches while hidden, and preserved `ANAT-302B-FIX.1` (zero programmatic `fileInput.click()`).
  - Visually separated Overview's Editable Draft Metadata card from Read-Only Model Specification, made Components & Validation action bars responsive on narrow (`320px`/`390px`) layouts without clipping, grouped Validation Blocking Errors and Warnings clearly, and widened desktop dock allocations (`lg:w-[560px] xl:w-[680px] 2xl:w-[740px] max-w-[94vw]`) while keeping `<Viewport3D>` persistent.
- **Verification & Docs:** Added `tests/frontend/developer_contextual_editors.test.ts` (6 suites covering all ANAT-302UX.2 requirements) and synchronized 5 docs (**289 backend [3 skipped], 189 frontend, 17 E2E passing**).

### Unchanged
- Backend Python code, APIs, `data/models/human/`, procedural geometry algorithms, `baseline.json` (11/11 cases, 112/112 meshes SHA-256 identical), `Viewport3D.tsx`, transaction boundaries, and Sculpt Mode behavior.

---

## [ANAT-302UX.1 — Developer Mode Navigation and Layout Shell] — 2026-12-30

### Added & Reorganized
- **Typed 6-Destination Workspace Navigation (`src/workspaces/developer/DeveloperWorkspaceState.ts`, `src/workspaces/modelSelectionState.ts`, `src/App.tsx`):** Added `DeveloperSectionId` (`'overview' | 'mesh-assets' | 'components' | 'parameters' | 'configuration' | 'validation'`), `DEVELOPER_SECTIONS`, `DEFAULT_DEVELOPER_SECTION` (`'overview'`), `resolveDeveloperSectionForAnchor()`, `resolveNextDeveloperSectionKey()`, `getDeveloperActiveSection()`, and `setDeveloperActiveSection()` directly on `DeveloperWorkspaceState` (no second state store), defaulting to `Overview` on entry and resetting to `Overview` when switching models.
- **Bounded Responsive Navigation Shell (`src/workspaces/developer/DeveloperWorkspace.tsx`):**
  - Replaced the single continuously stacked Developer sidebar with a bounded responsive dock (`flex-col lg:flex-row`, `max-w-[94vw]`) containing a compact WAI-ARIA `role="tablist"` navigation rail (`lg+`) / wrapping horizontal tab bar (`< lg`) with roving `tabIndex`, keyboard navigation (`ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`/`Home`/`End`), per-section unsaved indicators, validation status indicator, pinned `ModelSelector` + `Create Draft` header, active section heading, single scrollable editor container, and compact status footer while keeping `<Viewport3D>` persistent.
  - Routed existing components cleanly without rewriting editor business logic: **Overview** (`DraftMetadataEditor`, `ModelInspector`), **Mesh Assets** (`DraftMeshAssetsPanel`), **Components** (`ComponentSelectorPanel`), **Parameters** (`DraftParameterEditor`), **Configuration** (`DraftConfigurationEditor`), **Validation** (`DraftLifecyclePanel` with diagnostic jump-to-section routing).
  - Kept all six `role="tabpanel"` containers mounted (with inactive panels `hidden` + `aria-hidden="true"`) so navigating preserves unsaved metadata, parameter/lifecycle edits, coefficient/expression/profile edits, staged OBJ `File` selections, HTTP `409` conflict state, active component/visibility, selected mesh asset, procedural/imported preview, camera pose, and visualization settings.
  - Wired `DeveloperToolbar` **Import Mesh** to switch to `Mesh Assets` and focus the existing file picker without programmatic `input.click()` (`ANAT-302B-FIX.1` preserved), and removed `Planned Tools` placeholder cards from the active workspace while preserving the 7 disabled planned toolbar slots.
- **Tests & Docs:** Added `tests/frontend/developer_navigation_shell.test.ts` (7 suites covering all 16 criteria), updated `tests/frontend/workspaces.test.ts`, and synchronized 5 architecture/project docs (**289 backend [3 skipped], 183 frontend, 17 E2E passing**).

### Unchanged
- Backend Python code, `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 cases, 112/112 meshes SHA-256 identical), `Viewport3D.tsx`, individual editor business logic/APIs, and Sculpt Mode behavior.

---

## [ANAT-302B-FIX.1 — Fix Duplicate File Chooser on Import OBJ] — 2026-12-30

### Fixed
- **Root Cause (`src/workspaces/developer/DraftMeshAssetsPanel.tsx`):** The `useEffect` responding to `importFocusTrigger` depended on `[importFocusTrigger, canImport, uploading, loading]` without deduplicating `importFocusTrigger` and invoked `fileInputRef.current.click()` via `focusMeshAssetImportControl()`. After clicking toolbar **Import Mesh** once (`importFocusTrigger = 1`), clicking **Import OBJ** transitioned `uploading` from `false -> true -> false`, re-running the effect on upload completion and reopening the OS file chooser.
- **Fix (`DraftMeshAssetsPanel.tsx`, `draftMeshAssets.ts`):** Added `shouldHandleImportFocusTrigger()` and `lastHandledImportTriggerRef` so the effect depends strictly on `[importFocusTrigger]` and runs at most once per toolbar click; removed programmatic `fileInput.click()` from `focusMeshAssetImportControl()` so only direct user interaction with the native `<input type="file">` / Choose file control opens the OS chooser; added `e.stopPropagation()` on explicit `type="button"` **Import OBJ** / **Retry Import OBJ** handlers and 3 regression tests in `tests/frontend/draft_mesh_assets.test.ts` (**176 frontend, 17 E2E passing**).

---

## [ANAT-302C.1 — Connect Developer Mode Import Mesh Entry Point] — 2026-12-30

### Fixed & Connected
- Removed `{ id: 'import', label: 'Import Mesh' }` from the stale hardcoded disabled `PLANNED_TOOLS` list in `src/workspaces/developer/DeveloperToolbar.tsx` and removed the stale `mesh-import` card from `PLANNED_MODULES` in `src/workspaces/developer/DeveloperWorkspace.tsx` while keeping all 7 genuinely unimplemented toolbar tools (`Vertices`, `Edges`, `Faces`, `Regions`, `Bindings`, `Parameters`, `Deformers`) disabled with their planned tooltip.
- Added `resolveImportMeshToolbarState()` and `focusMeshAssetImportControl()` in `src/workspaces/developer/draftMeshAssets.ts` and connected `DeveloperToolbar`'s **Import Mesh** button (`data-toolbar-import-mesh="true"`) directly to the single existing `DraftMeshAssetsPanel` OBJ file picker (scrolls `#developer-mesh-assets-panel` into view, focuses `#developer-obj-file-input`, and opens the picker without duplicating upload logic or mutating viewport/workspace state).
- Preserved read-only protection for packaged, published, deprecated, broken, and unselected models with accurate tooltips (never `"planned for a future milestone"`) and added existing-workflow **Create Draft to Import** (opening `CreateDraftModal`) and **Select Model / Draft** (focusing `#developer-model-selector`) actions inside `DraftMeshAssetsPanel.tsx`.
- Added 3 frontend tests in `tests/frontend/draft_mesh_assets.test.ts` and updated `tests/frontend/workspaces.test.ts` — **289 backend (3 skipped), 173 frontend, 17 E2E total**.

---

## [ANAT-302C — Imported Mesh Visualization and Topology Inspection] — 2026-12-30

### Added
- **Deterministic OBJ Preview Decoder & Bounded Client Contracts (`src/api/backendClient.ts`, `src/workspaces/developer/importedMeshPreview.ts`):**
  - Added `fetchDraftMeshAssetContent()` (verified raw bytes via `GET .../assets/{assetId}/content`) and `fetchDraftMeshAssetTopologyPage()` / `fetchBoundedTopologyElements()` (bounded paginated topology requests enforcing `limit <= 5000` and client page/item caps).
  - Implemented `decodeImportedObjForPreview()` & `loadImportedMeshPreview()` preserving original source vertex (`v:*`) and polygon (`f:*`) order, negative OBJ index semantics, lexicographically sorted canonical undirected edges (`e:*`, without fake fan diagonals), and `fan_ordered` `triangleToSourceFace`/`triangleLocalIndex` provenance while cross-verifying `assetId`, `contentSha256`, `topologySchemaVersion === "1.0"`, and exact source counts against authoritative backend summaries.
  - Enforced explicit client full-render vs. hard budgets (`DEFAULT_IMPORTED_MESH_BUDGETS`), entering an explicitly labeled **Partial Inspection Mode** with exact rendered vs. source counts rather than silently truncating large meshes.
  - Added `createImportedMeshPreviewGuard()` (`AbortController` + monotonic sequence scoped to `(modelId, assetId)`) and idempotent `dispose()` detaching shared position attributes from overlay `LineSegments` before disposing owned Three.js `BufferGeometry` resources.
- **Isolated Developer Viewport Layer & Controls (`src/components/Viewport3D.tsx`, `DraftMeshAssetsPanel.tsx`, `DeveloperWorkspace.tsx`, `App.tsx`):**
  - Added dedicated `importedAssetPreviewGroup` (`DeveloperImportedAssetPreview`) and 7 owned disposable materials strictly isolated from procedural `developerPreviewGroup`, `previewOverrideMesh`, and Sculpt `characterGroup`.
  - Added explicit **Preview Imported Mesh** / **Return to Procedural Preview** switching (preserving camera pose, orbit target, visualization mode, `showVertices`, component visibility, `activeComponentId`, dirty configuration edits, and Sculpt Mode), deliberate **Fit Imported Mesh**, source-polygon/boundary/non-manifold overlay toggles, color legend, and Partial Inspection Mode banner.
- **Verification & Documentation:** Added `tests/frontend/imported_mesh_visualization.test.ts` (`7` frontend/SSR tests) and `tests/e2e/imported_mesh_visualization.test.ts` (`1` live HTTP subprocess E2E), and synchronized 9 architecture/project docs — **289 backend (3 skipped), 170 frontend, 17 E2E total**.

### Unchanged
- Backend Python code, `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 cases, 112/112 meshes SHA-256 identical), user `presets.json`, and Sculpt Mode behavior. Interactive vertex/edge/face picking/selection, topology editing, semantic regions, custom bindings, deformers, asset deletion, MTL/textures, and publishing remain unimplemented.

---

## [ANAT-302B — Developer Mode Mesh Import and Asset Selection UI] — 2026-12-30

### Added
- **Typed Mesh Asset Client (`src/api/backendClient.ts`):** Added `MAX_MESH_ASSET_UPLOAD_BYTES` (`10 MiB`), `MeshAssetApiError`, `validateLocalMeshAssetFile()`, `importDraftMeshAsset()` (raw `application/octet-stream` upload with `X-Expected-Model-Revision`, `X-Asset-Format`, ASCII-safe `X-Original-Filename` or UTF-8 query fallback, `AbortSignal`, and pre-upload empty/`> 10 MiB` guards), `listDraftMeshAssets()`, `fetchDraftMeshAssetMetadata()`, and `fetchDraftMeshAssetTopologySummary()` (strictly `summaryOnly=true`), preserving structured errors across HTTP `400`, `403`, `404`, `409`, `413`, `415`, `422`, and `500`.
- **Developer Mode Mesh Assets Panel (`src/workspaces/developer/draftMeshAssets.ts`, `DraftMeshAssetsPanel.tsx`, `DeveloperWorkspace.tsx`, `App.tsx`, `DraftConfigurationEditor.tsx`):**
  - Accessible `.obj` file picker + explicit **Import OBJ** button enabled strictly for editable user-defined drafts (disabled/read-only for packaged, published, deprecated, and broken models; never auto-uploads on selection; prevents duplicate submissions).
  - Honest busy state with **Stop Waiting** (`AbortController`) + server-commit caveat and zero fake percentage progress bars.
  - HTTP `409 revision_conflict` recovery preserving the staged local file, displaying `currentModelRevision`, offering **Reload Latest**, and enabling explicit **Retry Import OBJ** only after reload (never auto-retries).
  - Active-snapshot asset listing and selection independent of `activeComponentId` (preserving selection when still present after refresh, clearing if absent, XSS-safe plain-text rendering, no delete/rename controls) paired with read-only `summaryOnly=true` topology counts, metrics, categorized diagnostics, and the `fan_ordered` concave-polygon caveat.
  - Integrated pending staged imports into Developer Mode's dirty-state model-switch safeguard and hardened `DraftConfigurationEditor.tsx` to preserve unsaved configuration edits when unbound mesh imports advance `modelRevision` without changing `geometryConfigRevision`.
- **Verification & Documentation:** Added `tests/frontend/draft_mesh_assets.test.ts` (`8` frontend/SSR tests) and `tests/e2e/developer_mesh_import_and_inspection.test.ts` (`1` live HTTP subprocess E2E), and synchronized 8 architecture/project docs — **289 backend (3 skipped), 163 frontend, 16 E2E total**.

### Unchanged
- Backend parser, storage, snapshot, cache logic, `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 cases, 112/112 meshes SHA-256 identical), `Viewport3D.tsx`, and Sculpt Mode behavior. Imported-mesh viewport rendering, interactive selection, semantic regions, bindings, deformers, asset deletion, MTL/textures, and publishing remain unimplemented.

---

## [ANAT-302A — Read-Only Mesh Topology Inspection Contract and Stable Element Identifiers] — 2026-12-30

### Added
- **Source Topology Extraction & Stable Identity Contract:** Extended `python_backend/services/obj_mesh_parser.py` (`parse_and_validate_obj(..., collect_topology=True)`) to optionally retain original-order source vertices and polygon vertex tuples without welding or reordering, and created pure-Python stdlib `python_backend/services/mesh_topology.py` (`SourceTopologyModel`, `inspect_obj_topology()`, `MeshTopologyLimits`, `TOPOLOGY_SCHEMA_VERSION = "1.0"`, `TOPOLOGY_IDENTITY_SCOPE = "immutable_asset_content"`):
  - Assigns deterministic asset-scoped zero-based IDs: `v:<source_index>`, canonical sorted undirected `e:<canonical_edge_index>` over `(min(va, vb), max(va, vb))`, and `f:<source_polygon_index>` (never GPU buffer indices; not claimed stable across mesh edits or changed re-imports).
  - Builds deterministic `face->edge` (polygon perimeter order), `edge->face`, `vertex->edge`, and `vertex->face` adjacency tables.
  - Preserves ANAT-301 `fan_ordered` triangulation provenance (`triangleIndex`, `sourceFaceIndex`, `sourceFaceId`, `faceTriangleIndex`, `vertexIndices`, `vertexIds`, `degenerate`) distinctly from source polygon IDs, with explicit concave-polygon triangulation limitation notes.
  - Computes iterative (`collections.deque` BFS, zero recursion) topology diagnostics distinguishing `error` / `warning` / `info`: boundary edges, non-manifold edges, inconsistent adjacent face winding, isolated vertices, degenerate polygons, duplicate vertex positions, connected components (`connectedComponents` & `surfaceConnectedComponents`), and Euler characteristic `V - E + F` with explicit applicability flags.
- **Strictly Read-Only Bounded Inspection API:** Added `MeshAssetService.inspect_asset_topology()` (`python_backend/services/asset_service.py`) reading strictly via `read_verified_draft_blob()` (fail-closed on tampered/missing/symlinked blobs and cross-draft access) and exposed `GET /api/models/{model_id}/assets/{asset_id}/topology` in `python_backend/api/router.py` supporting `summaryOnly`, `includeAdjacency`, `includeTriangles`, `offset`, `limit` (default `1000`, max `5000`), and `elementKind` (`all|vertices|edges|faces|triangles`) with zero disk writes, zero revision changes, zero procedural generation, and zero shared cache mutations.
- **Verification & Documentation:** Added `python_backend/tests/test_mesh_topology_inspection.py` (`17` tests covering all 24 ANAT-302A scenarios) and `tests/e2e/mesh_topology_inspection.test.ts` (`1` live HTTP subprocess E2E), and updated [MESH_ASSET_STORAGE.md](../architecture/MESH_ASSET_STORAGE.md) plus 8 architecture/project docs — **289 backend, 155 frontend, 15 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 cases, 112/112 meshes SHA-256 identical), user `presets.json`, OBJ/MTL export, Developer Mode UI, and Sculpt Mode behavior. Frontend import UI, mesh rendering, interactive selection, semantic regions, bindings, deformers, mesh editing, asset deletion, MTL/textures, GLTF/GLB/FBX/STL, and publishing remain unimplemented.

---

## [ANAT-301 — Binary Mesh Asset Storage and Safe Import Contracts] — 2026-12-30

### Added
- **ANAT-301A (Asset Storage & Manifest Contract):** Created `python_backend/schemas/asset_schema.py` (`MeshAssetRecord`, `parse_asset_manifest()`, `serialize_asset_manifest()`, `derive_asset_id()`, `canonical_blob_relative_path()`, `sanitize_display_filename()`); extended `DraftStorage` (`python_backend/models/draft_storage.py`) with a confined draft-scoped immutable content-addressed blob store (`assets/blobs/sha256/<aa>/<sha256>.blob` + `assets/.staging/`), `AssetIntegrityError`, `store_draft_blob()` (with fail-closed byte-equality collision verification), `read_verified_draft_blob()`, and `cleanup_asset_staging()` (preserving `assets/` across snapshot cleanups and `recover_draft()`); added `assets.yaml` to `TOP_LEVEL_TRACKED_YAML` (`modelRevision`-tracked, excluded from `geometryConfigRevision`) and loaded/validated optional `assets.yaml` into `ModelDefinition.assets` (`model_schema.py`, `loader.py`).
- **ANAT-301B (Safe Wavefront OBJ Parser & Validator):** Created pure-Python stdlib `python_backend/services/obj_mesh_parser.py` (`parse_and_validate_obj()`, `ObjParserLimits`): validates UTF-8/no-NUL encoding, rejects backslash line continuations, forbidden `call`/`csh` directives, unsupported curves/surfaces, `NaN`/`Inf`/extreme coordinates, zero/out-of-range/duplicate face indices, and 100%-degenerate meshes; handles positive & negative relative indices and deterministic `fan_ordered` polygon triangulation under configurable byte/line/vertex/face/triangle/polygon budgets; treats `mtllib`/`usemtl` strictly as untrusted ignored display metadata; preserves source bytes verbatim.
- **ANAT-301C & ANAT-301D (Transactional Commit & HTTP APIs):** Created `python_backend/services/asset_service.py` (`MeshAssetService`, `decode_json_asset_upload()`, `AssetNotFoundError`, `AssetValidationError`, `AssetPayloadTooLargeError`) committing strictly through `DraftService.update_draft_files(..., allow_noop=True, invalidate_geometry_caches=False, validate_geometry=False)` (leaving `geometryConfigRevision`, procedural geometry, and shared caches untouched; zero-snapshot no-op on duplicate re-imports; non-destructive `assets/.staging/` detection in `draft_validator.py`); exposed `POST /api/models/{id}/assets/import` (bounded raw `application/octet-stream`/`text/plain` `<= 10 MiB` enforced before buffering AND JSON base64 `<= 14 MiB`), `GET /api/models/{id}/assets`, `GET /api/models/{id}/assets/{assetId}` (`?includeContent=true`), and `GET /api/models/{id}/assets/{assetId}/content` (`X-Content-Type-Options: nosniff`, safe `<assetId>.obj` disposition) in `router.py` & `server.py`.
- **ANAT-301E & ANAT-301F (Verification & Documentation):** Added `python_backend/tests/test_mesh_asset_storage_and_import.py` (`20` backend unit/security/transaction/corruption tests) and `tests/e2e/mesh_asset_storage_and_import.test.ts` (`1` live HTTP subprocess E2E), created [MESH_ASSET_STORAGE.md](../architecture/MESH_ASSET_STORAGE.md), and synchronized 8 architecture/project docs — **272 backend, 155 frontend, 14 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 cases, 112/112 meshes SHA-256 identical), user `presets.json`, OBJ/MTL export, Developer Mode UI, and Sculpt Mode behavior. Frontend import UI, topology inspection, selection, semantic regions, bindings, deformers, materials/textures, GLTF/GLB/FBX/STL, and publishing remain unimplemented.

---

## [ANAT-226 — Phase 2.2 Integration Testing, Security Verification, and Documentation Closure] — 2026-12-30

### Added & Verified
- **ANAT-226A (Connected Developer Mode Integration):** Added 20-step live HTTP subprocess E2E (`tests/e2e/phase_2_2_developer_lifecycle.test.ts`) verifying catalog discovery, draft creation, component inspection & preview, metadata editing, unbound parameter create/edit, combined coefficient + expression + profile preview/discard/save, cross-editor structural rejection (`400 read_only_field`) & stale revision conflict (`409 revision_conflict`), complete validation (`valid` & `valid_with_warnings`, `publishingEvaluated: false`), Close/Reopen from `CURRENT`, cold backend restart persistence, single-snapshot cleanliness, and packaged `human` bit-for-bit invariance; plus frontend workspace/cross-editor integration tests (`tests/frontend/phase_2_2_developer_integration.test.ts`, `2/2`).
- **ANAT-226B (Security, Regression & Runtime Audit):** Verified zero external Python dependencies and zero `eval()`/`exec()` in `python_backend/`, Electron security boundaries (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, 4-method `preload.cjs`), `vite.config.ts` `base: './'`, all `11/11` geometry baselines (`112/112` meshes SHA-256 identical), full regression gate (**252 backend [3 Windows symlink skips], 155 frontend, 13 E2E, `compileall`, `tsc --noEmit`, `vite build`, Electron `node --check`**), and explicitly disclosed interactive browser/WebGL & Electron desktop runtime as **NOT VERIFIED** in headless runs.
- **ANAT-226C (Documentation & Phase 2.2 Closure):** Created comprehensive closure report and traceable Phase 2.2 acceptance matrix (`ANAT-221` through `ANAT-226`) + Phase 3 handoff in [ANAT_226_PHASE_2_2_VALIDATION.md](ANAT_226_PHASE_2_2_VALIDATION.md) and synchronized architecture/status/roadmap/context docs.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases, 112/112 meshes SHA-256 identical), user `presets.json`, OBJ/MTL export contracts, and Sculpt Mode behavior. No new application capabilities or Phase 3 features were added.

---

## [ANAT-225 — Draft Validation, Saving, Reopening, and Recovery Diagnostics] — 2026-12-29

### Added & Hardened
- **ANAT-225A (Complete Draft Validation Contract):** Added authoritative strictly read-only `python_backend/services/draft_validator.py` (`DraftValidationService`, `validate_model_definition_complete()`, `build_validation_report()`) and `GET /api/models/{model_id}/validate` (`router.py`, `server.py`, optional `?includeGeometry=true|false`): orchestrates existing storage, schema, plugin, configuration, AST expression, profile, dependency, and isolated Tier C geometry/attachment validators; classifies outcomes as `valid`, `valid_with_warnings`, `invalid`, or `validation_failed`; separates `readiness.readyToSave` from future publishing (`publishingEvaluated: false`); supports non-human plugins; and guarantees zero disk, snapshot, revision, preset, `ModelLoader`, `CompositionEngine`, or `_GRAPH_CACHE` mutations.
- **ANAT-225B (Complete-Draft Save Workflow):** Integrated `validate_model_definition_complete()` into `DraftService.update_draft_files()` (`python_backend/services/draft_transaction.py`) and `DraftService.update_draft_configuration()` (`python_backend/services/draft_service.py`) inside existing transaction locks without creating a redundant Save Draft endpoint: validates the complete final candidate state, blocks unsafe commits (`400`/`422`) with clean rollback, passes non-blocking warnings through (`200 valid_with_warnings`), preserves zero-snapshot no-ops and `409` conflict recovery, and avoids geometry regeneration/cache eviction on metadata/lifecycle-only saves.
- **ANAT-225C (Reopen and State Restoration):** Added `src/workspaces/developer/draftLifecycle.ts` (`closeDeveloperDraft()`, `reopenDeveloperDraft()`, `createDraftAsyncOperationGuard()`, `resolveDiagnosticEditorTarget()`), optional `lastClosedModelId` on `DeveloperWorkspaceState`, `AbortSignal` support on `fetchModelDetail()`/`fetchModelCatalog()`/`validateModelDraft()` (`src/api/backendClient.ts`), and wired authoritative close/reopen/reload handlers in `src/App.tsx` that evict stale in-memory `developerDetailsById`, abort/dispose stale previews & async requests, restore committed state from backend `CURRENT`, preserve session-scoped Developer view preferences, and isolate Sculpt Mode.
- **ANAT-225D (Recovery and Corruption Handling):** Hardened `DraftStorage.list_draft_entries()`, `DraftStorage.recover_draft()` (`python_backend/models/draft_storage.py`), `ModelService.list_catalog()` (`python_backend/services/model_service.py`), and `DraftValidationService` to detect and isolate `missing_current_pointer`, `corrupt_current_pointer`, `missing_snapshot`, `incomplete_snapshot`, `malformed_yaml`, `invalid_profile_schema`, `invalid_expression_schema`, `plugin_unavailable`, `interrupted_staging_artifacts`, `symlink_escape_detected`, and `permission_denied` with stable `recoveryCode` and actionable `guidance` while **never** silently rewriting `CURRENT`, deleting committed snapshots, or auto-selecting older snapshots, and supporting immediate reload after external repair.
- **ANAT-225E (Developer Mode Lifecycle UX):** Added `src/workspaces/developer/DraftLifecyclePanel.tsx` integrated into `DeveloperWorkspace.tsx` & `App.tsx` (with editor section anchors in `DeveloperWorkspace.tsx` & `DraftConfigurationEditor.tsx`) providing coherent validation/readiness status (`Draft — Not Published`), categorized error/warning/info diagnostics with section jump links, non-destructive recovery diagnostics card, unsaved vs committed indicator, explicit **Validate**, **Reload Latest**, **Close**, and **Reopen** controls, duplicate-submission prevention, and dirty-state navigation guards.
- **Automated Tests:** `python_backend/tests/test_draft_validation_contract.py` (5), `test_draft_save_workflow.py` (3), `test_draft_reopen_restoration.py` (1), `test_draft_recovery_and_corruption.py` (4); `tests/frontend/draft_reopen_lifecycle.test.ts` (3), `draft_lifecycle_ux.test.ts` (4); and live subprocess E2E `tests/e2e/draft_validation_save_reopen_recovery.test.ts` (1) — **252 backend, 153 frontend, 12 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases, 112/112 meshes SHA-256 identical), user `presets.json`, OBJ/MTL export contracts, and Sculpt Mode behavior. Publishing, mesh import, semantic regions, custom bindings, deformation operators, and `ANAT-226` remain out of scope.

---

## [ANAT-224E.5 — Full Anatomical Configuration Integration Validation] — 2026-12-29

### Fixed
- **Metadata-only geometry cache preservation (`python_backend/services/draft_service.py`):** Added `include_geometry_caches: bool = True` to `DraftService._invalidate_model_caches()` and passed `include_geometry_caches=False` in `DraftService.update_draft_metadata()`. Previously, descriptive metadata edits (`name`, `description`, `tags`) needlessly flushed warm `CompositionEngine` geometry caches and `CompiledMetricGraph` caches even though `geometryConfigRevision` did not change. Both metadata-only and lifecycle-only edits now preserve `100%` component cache hits (`cacheMisses: []`) while continuing to invalidate `ModelLoader`.

### Added & Verified
- Cross-file anatomical configuration integration tests (`python_backend/tests/test_anatomical_config_integration.py` — 4 suites; `tests/e2e/anatomical_configuration_integration.test.ts` — 1 live subprocess E2E suite):
  - Verified combined multi-domain previews and single-transaction cross-file commits spanning `anatomy.yaml` (bounded numeric coefficients + derived metric expressions) and `profiles.yaml` (indexed station & torso shaping scalars), partial-failure atomic rollback (`400` torso ratio, `422` `neck_base` seam defect, simulated `500` write error), `CURRENT` pointer & unrelated YAML preservation, zero-snapshot no-ops, concurrent multi-threaded & live HTTP `409 revision_conflict` races, `ParameterDependencyService` immediate sync, zero disk/`CURRENT`/`CompositionEngine`/`_GRAPH_CACHE`/`presets.json` preview pollution, surgical per-model cache invalidation (sibling draft & packaged `human` retain warm cache hits), metadata/lifecycle cache preservation, built-in & user preset compatibility, parameter CRUD compatibility, Wavefront OBJ/MTL export, cold backend restart persistence, and packaged `human` 11/11 baseline SHA-256 invariance.
- Created consolidated integration validation report [ANAT_224E_VALIDATION.md](ANAT_224E_VALIDATION.md) and updated architecture/status documentation (`ANATOMICAL_CONFIGURATION.md`, `GENERATION_PIPELINE.md`, `DEVELOPER_MODE.md`, `CURRENT_STATUS.md`, `ROADMAP.md`, `CHANGELOG.md`, `PROJECT_CONTEXT.md`) — **239 backend, 146 frontend, 11 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), user `presets.json`, and Sculpt Mode behavior. No new application features were introduced.

---

## [ANAT-224E.4B — Profile Station Editing, Isolated Preview, and Transactional Save] — 2026-12-29

### Added
- Model-independent profile configuration schema generation: added `build_profile_configuration_sections()` (`python_backend/services/profile_validator.py`) integrated into `ModelFamilyPlugin.get_configuration_schema()` (`python_backend/models/base.py`) and `HumanFamilyPlugin` (`python_backend/plugins/human/profile_schema.py`, `python_backend/plugins/human/plugin.py`) exposing bounded numeric shaping scalars and indexed station fields across `profiles.head` (15 stations), `profiles.body.torso` (9), `profiles.body.arm` (9), and `profiles.body.leg` (11) with labels, bounds, units, descriptions, and station metadata while keeping `s`, `neckJointStationIndex`, symbolic `y`/`zFront` landmarks, `mult` tags, `scaleAbs`, `digitSegsRatio`, and digit/toe structures strictly read-only. Plugins without editable profile schemas remain read-only.
- Backend profile preview & transactional save on existing `POST /api/models/{model_id}/configuration/preview` and `PATCH /api/models/{model_id}/configuration` (`python_backend/services/config_preview.py`, `python_backend/services/draft_service.py`):
  - Extended `_flatten_configuration_changes()` and `normalize_and_apply_configuration_patch()` to accept canonical nested indexed profile patches (e.g. `{ "profiles": { "head": { "stations": { "4": { "rx": 0.78 } } } } }` and `{ "profiles": { "body": { "torso": { "chestRatio": 0.26, "stations": { "3": { "rxScale": 1.08 } } } } } }`), rejecting list replacements, invalid station indices (`400 invalid_station_index`), unknown fields, out-of-range/non-finite/boolean values, and read-only structural/topology fields (`400 read_only_field`).
  - Added `apply_profile_updates_to_yaml()` staging updated `profiles.yaml` exclusively via `DraftService.update_draft_files()` after full Tier A/B/C validation (blocking broken `neck_base` seams with `422 geometry_validation_failed` while allowing mild drift warnings), preserving station counts/order, untouched `profiles.yaml` fields, and `anatomy.yaml`, supporting zero-snapshot no-ops, and advancing `modelRevision` & `geometryConfigRevision`.
- Frontend Developer Mode **Profile Stations** editor: extended `src/api/backendClient.ts`, `src/workspaces/developer/draftConfiguration.ts`, and `src/workspaces/developer/DraftConfigurationEditor.tsx` with a separate schema-driven `data-profile-editor="true"` section featuring profile group & station selectors, read-only station index/`s`/landmark/tag indicators, numeric controls with bounds/units/descriptions and client-side monotonic ratio checks, explicit **Preview Changes** (via `previewOverrideMesh` + `createConfigurationPreviewGuard()`), **Save**, **Discard**, warning/error diagnostics, combined dirty-state model-switch protection, `409` latest-server-profile-value conflict recovery, read-only packaged/published views, and Sculpt Mode isolation while preserving existing coefficient and derived metric editors.
- Automated tests: `python_backend/tests/test_draft_profile_editing.py` (5 backend suites covering all 24 requirements), `tests/frontend/draft_profile_editing.test.ts` (3 frontend suites covering all 12 requirements), and `tests/e2e/draft_profile_editing.test.ts` (live Clone → Edit → Preview → Discard → Save → Cold Restart → Packaged Invariance E2E) — **235 backend, 146 frontend, 10 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), user `presets.json`, and Sculpt Mode behavior. Adding/removing/reordering stations, editing station `s`, `neckJointStationIndex`, symbolic landmarks, `mult` tags, digit counts/topology, `digitSegsRatio`, materials, components, mesh import, semantic regions, bindings, deformers, and publishing remain unimplemented.

---

## [ANAT-224E.4A — Profile Schema, Station Invariants, and Attachment Validation] — 2026-12-29

### Added & Hardened
- Optional backward-compatible profile hooks on `ModelFamilyPlugin` (`python_backend/models/base.py`): `get_profile_schema(model)` (default `None`) and `validate_profiles(model)` (default delegates to `validate_profile_schema_contract()` when a schema is declared, else `[]`), preserving full compatibility for plugins without profile definitions.
- Model-independent profile validation service `python_backend/services/profile_validator.py` (`PROFILE_S_TOLERANCE = 1e-9`, `validate_profile_schema_contract()`, `collect_model_profile_issues()`, `validate_model_profiles()`): validates required/allowed profile sections and fields, fixed station counts, strictly increasing normalized station `s ∈ [0.0, 1.0]` (`s[0] == 0.0`, `s[-1] == 1.0`, distinguishing `duplicate_station_s` from `non_monotonic_station_s` without silently sorting), finite non-boolean numeric bounds, positive radii & divisors (`invalid_divisor`), monotonic ratio sequences, fixed digit tuple/array structures, immutable structural fields, and exact symbolic derived-metric availability (no substring matching) without hardcoding human anatomy.
- Human family profile schema contract `python_backend/plugins/human/profile_schema.py` integrated into `HumanFamilyPlugin` (`python_backend/plugins/human/plugin.py`): declares fixed station counts (`15` head, `9` torso, `9` arm, `11` leg), immutable `neckJointStationIndex == 12`, per-station symbolic landmarks (`y`, `zFront`) and limb `mult` enum tags, `faceFlat`/`backFullness`/`flat ∈ [0.0, 0.5]`, positive `jawBaseRefWidth`/`chinBaseRefWidth` divisors, strictly ascending torso ratios (`0 < chestRatio < ribsRatio < waistRatio < hipRatio < pelvisRatio <= 1.0`), fixed 4-finger 5-tuples / 5-toe 3-tuples and radii/flatten arrays, and surfaces read-only `profileSchema` summary metadata inside `configurationSchema`'s read-only `profiles` section.
- Hardened attachment & seam validation:
  - `python_backend/services/geometry_validator.py:_validate_attachment()` now enforces strictly positive attachment `scale` (`invalid_attachment_scale`), extreme position offset rejection (`extreme_attachment_offset`), and `model.coordinate_system` convention matching (`units`, `upAxis`, `forwardAxis`, `handedness` → `attachment_coordinate_mismatch`) alongside finite/positive radii checks.
  - `HumanFamilyPlugin.validate_assembly_geometry()` validates `neck_base` dimensions (`rx`, `rzFront`, `rzBack`) and inspects torso top ring (`iv = 0`) vertical, horizontal X/Z, and cross-section radius continuity against `neck_base` with calibrated blocking (`broken_neck_alignment`, `detached_head_body_seam`, `neck_seam_radius_mismatch`), mild warning (`neck_alignment_drift`, `neck_seam_radius_drift`), and clean informational (`neck_seam_alignment_info`) tiers.
- Load-time, catalog, and preview integration: wired `validate_model_profiles()` into `load_model_definition()` (`python_backend/models/loader.py`) and `ModelService._check_plugin_availability()` (`python_backend/services/model_service.py`) so invalid profiles fail load safely and are isolated in catalog `errors`, and reused `self.validate_profiles(model)` inside `HumanFamilyPlugin.validate_configuration()` so `config_preview.py` shares the exact same contract while keeping `profiles.yaml` strictly read-only (`400 read_only_field`).
- Automated backend tests: `python_backend/tests/test_profile_validation_and_attachments.py` (24 tests covering all 24 ANAT-224E.4A requirements) — **230 backend, 143 frontend, 9 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), user `presets.json`, HTTP mutation contracts (`profiles.yaml` remains read-only), and frontend UI. Profile station editing APIs and UI remain deferred to `ANAT-224E.4B`.

---

## [ANAT-224E.3B — Derived Metric Expression Editing] — 2026-12-29

### Added
- Model-independent expression configuration schema metadata: added `build_expression_section_schema()` (`python_backend/services/expression_validator.py`) and extended `ModelFamilyPlugin.get_configuration_schema()` (`python_backend/models/base.py`) and `HumanFamilyPlugin.get_configuration_schema()` (`python_backend/plugins/human/plugin.py`) to expose existing formulas in plugin-declared expression sections (`anatomy.derivedHeadMetrics` and `anatomy.derivedBodyMetrics` for `human`; any custom plugin-declared section automatically) with `kind: "expressions"`, `type: "expression"`, `allowAddRemoveKeys: false`, `requiredOutput`, `referencedParameters`, `referencedMetrics`, `allowedFunctions`, `allowedInputParameters`, and AST/depth/exponentiation `constraints`. Plugins without declared expression sections remain read-only.
- Backend expression preview & transactional commit support on existing `POST /api/models/{model_id}/configuration/preview` and `PATCH /api/models/{model_id}/configuration` (`python_backend/services/config_preview.py`, `python_backend/services/draft_service.py`, `python_backend/api/router.py`, `python_backend/plugins/human/metrics.py`):
  - Accepts existing formula strings only (rejects adding/removing/renaming keys, unknown/read-only sections, and non-string/empty formulas).
  - Runs full ANAT-224E.3A validation (`validate_model_expressions()`: AST allow-list, complexity/depth/cycle/collision limits, bound numeric inputs only, required metric outputs, and bounded representative boundary sampling returning `400 expression_validation_failed` with per-metric `fieldErrors`) followed by isolated low-resolution Tier C geometry validation (`422 geometry_validation_failed` on blocking defects).
  - Added thread-local `isolated_metric_graph_evaluation()` in `plugins/human/metrics.py` so expression previews and failed saves never pollute `_GRAPH_CACHE` or shared `CompositionEngine` caches.
  - Enriched HTTP `409 revision_conflict` responses on configuration preview/save with `currentConfigurationSchema` so Developer Mode displays the latest server expression formula alongside preserved local edits.
  - Surgical post-commit cache invalidation ensures `ParameterDependencyService` immediately reflects added/removed direct and transitive parameter references without modifying `bindingStatus`.
- Frontend Developer Mode **Derived Metrics** editor: extended `src/api/backendClient.ts`, `src/workspaces/developer/draftConfiguration.ts`, and `src/workspaces/developer/DraftConfigurationEditor.tsx` with a separate plugin-driven expression section & metric selector, read-only metric IDs, referenced parameter & metric chips, formula textarea, inline validation & backend AST/boundary diagnostics, explicit **Preview Changes** (via `previewOverrideMesh` + `createConfigurationPreviewGuard()`), **Save**, **Discard** (instant saved-geometry restore), combined dirty-state navigation guard, duplicate-submission prevention, `409` latest-server-formula conflict recovery, and read-only packaged/published protection while preserving existing numeric coefficient editing and Sculpt Mode isolation.
- Automated tests: `python_backend/tests/test_draft_expression_editing.py` (6 backend suites covering all 22 requirements), `tests/frontend/draft_expression_editing.test.ts` (3 frontend suites covering all 12 requirements), and `tests/e2e/draft_expression_editing.test.ts` (live Preview → Discard → Save → Dependency Sync → Cold Restart → Packaged Invariance E2E) — **206 backend, 143 frontend, 9 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), user `presets.json`, and Sculpt Mode behavior. Adding/deleting/renaming derived metric keys, new expression functions, profile station editing (`ANAT-224E.4`), topology count editing, material/component editing, mesh import, semantic regions, bindings, deformers, and publishing remain unimplemented.

---

## [ANAT-224E.3A — Derived Metric Expression Validation and Dependency Analysis Hardening] — 2026-12-29

### Added & Hardened
- Hardened `python_backend/core/expressions.py` (`CompiledMetricGraph`, `parse_and_validate_expression()`, `extract_expression_references()`): replaced recursive AST validation, evaluation, and cycle detection with strictly iterative bounded traversals (`MAX_EXPRESSION_LENGTH = 2048`, `MAX_AST_NODES = 256`, `MAX_AST_DEPTH = 32`, `MAX_DEPENDENCY_DEPTH = 32`, `MAX_EXPONENT_ABS = 32.0`), added explicit guards for excessive exponentiation, negative `sqrt`, complex fractional powers, division by zero, overflow, and non-finite intermediate/output values, rejected collisions with built-in functions, and added `evaluate_with_context()` returning actionable section/metric/parameter/input-configuration diagnostics.
- Created model-independent validation service `python_backend/services/expression_validator.py` (`get_allowed_expression_parameters()`, `resolve_model_expression_sections()`, `build_representative_input_samples()`, `validate_expression_section()`, `validate_model_expressions()`):
  - Aligns load-time validation and runtime evaluation (`plugins/human/metrics.py`) to the exact same allowed input set: bound numeric (`float`/`integer`, `bindingStatus != "unbound"`) schema parameters only, rejecting unbound, `boolean`, `enum`, `color`, `vector`, `string`, and unknown identifiers without modifying `bindingStatus`.
  - Queries plugin-declared expression sections via `ModelFamilyPlugin.get_expression_sections(model)` and required output metric keys via new optional hook `ModelFamilyPlugin.get_required_metric_outputs(model)` (with `HumanFamilyPlugin` declaring `60` `REQUIRED_HEAD_METRICS` and `24` `REQUIRED_BODY_METRICS`, and plugins without expression sections continuing unchanged).
  - Runs bounded representative numerical boundary sampling (`defaults`, `all_min`, `all_max`, and per-referenced-parameter `param_min:<id>` / `param_max:<id>`) without silent clamping.
- Integrated hardened expression validation into `load_model_definition()`, `ModelLoader` (accepting optional `registry`, wired in `server.py`, `DraftService`, `draft_transaction.py`, and `ModelService`), and `ParameterDependencyService` (`python_backend/services/parameter_dependencies.py`): dependency analysis now resolves the exact same plugin-declared expression sections via `core/expressions.py:extract_expression_references()` and reports unanalyzable/corrupt expression sections in `incompleteSources` (blocking deletion via `incomplete_dependency_analysis`) rather than classifying parameters as safe.
- Automated backend tests: `python_backend/tests/test_expression_validation_hardening.py` (6 suites covering all 24 requirements) and updated `test_draft_parameter_deletion.py:test_10_reject_derived_metric_references` — **200 backend, 140 frontend, 8 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), user `presets.json`, HTTP API routes, and frontend UI. Derived-metric expression editing APIs and Developer UI remain deferred to `ANAT-224E.3B`.

---

## [ANAT-224E.2B — Transactional Numeric Anatomical Coefficient Editing] — 2026-12-29

### Added
- Plugin configuration schema delivery on `ModelDetail`: `ModelService.get_model_detail()` (`python_backend/services/model_service.py`) and `DraftService._build_model_detail_json()` (`python_backend/services/draft_service.py`) now attach `configurationSchema` from `ModelFamilyPlugin.get_configuration_schema(model)` (exposing current `value`/`default` and conservative bounds across editable numeric sections and read-only metadata).
- Shared nested-domain & section patch validation and YAML updating in `python_backend/services/config_preview.py` (`normalize_and_apply_configuration_patch()`, `run_isolated_geometry_validation()`, `apply_configuration_updates_to_yaml()`): supports canonical nested patches (`{ "anatomy": { "headSculpt": { "eyeHalfWRatio": 1.15 } } }`) alongside dotted section patches without hardcoding human names, rejects adding/removing/renaming fields, type changes, topology counts, read-only sections, out-of-range/non-finite/boolean values, and unknown keys, and preserves all unrelated YAML fields and plugin-private keys verbatim.
- Transactional configuration save endpoint `PATCH /api/models/{model_id}/configuration` (`DraftService.update_draft_configuration()` in `python_backend/services/draft_service.py`, `APIRouter.handle_patch()` in `python_backend/api/router.py`): executes exclusively inside `DraftService.update_draft_files()`'s unified transaction lock, re-verifies `expectedModelRevision`, re-runs Tier A/B validation and isolated non-cached low-res Tier C geometry validation, blocks unsafe geometry with HTTP `422 geometry_validation_failed` without mutating disk/revisions/caches, supports clean no-op saves (`noOp: true`), advances `modelRevision` and `geometryConfigRevision` on commit, and surgically invalidates only the affected model's caches (`ModelLoader`, `CompositionEngine`, and `CompiledMetricGraph`).
- Frontend configuration editing client, helpers, and Developer Mode UI:
  - Extended `src/api/backendClient.ts` with `ConfigurationFieldSchema`, `ConfigurationSectionSchema`, `ModelConfigurationSchema`, `UpdateDraftConfigurationRequest`, `UpdateDraftConfigurationResponse`, and `updateDraftConfiguration()`.
  - Created `src/workspaces/developer/draftConfiguration.ts` (model-independent schema extraction, numeric validation, dynamic nested patch builder, conflict state & duplicate-submission/stale-save guards) and `src/workspaces/developer/DraftConfigurationEditor.tsx` (schema-driven controls with bounds/descriptions/units, explicit **Preview Changes**, **Save**, **Discard**, Tier A/B/C diagnostics, `409 revision_conflict` recovery, read-only packaged/published & unsupported-family notices).
  - Integrated `previewOverrideMesh` into `src/components/Viewport3D.tsx` and wired `handlePreviewDraftConfiguration` / `handleSaveDraftConfiguration` / `clearDevCandidatePreviewForModel` in `src/App.tsx` and `src/workspaces/developer/DeveloperWorkspace.tsx` (mounting low-res candidate preview without touching Sculpt Mode or resetting camera/component visibility/visualization mode, instantly restoring `savedDevDecoded` on **Discard**, integrating configuration dirty state into Developer Mode's unsaved-changes switch guard, and refreshing Developer geometry via `geometryConfigRevision` on commit).
- Automated tests: `python_backend/tests/test_draft_configuration_editing.py` (5 backend suites covering all 14 scenarios), `tests/frontend/draft_configuration_editing.test.ts` (3 frontend suites covering all 12 scenarios), and `tests/e2e/draft_configuration_editing.test.ts` (live Preview → Discard → Save → `409`/`400`/`403` → cold backend restart → packaged `human` invariance E2E) — **194 backend, 140 frontend, 8 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), user `presets.json`, and Sculpt Mode behavior. Derived-metric expression editing (`ANAT-224E.3`), profile station editing (`ANAT-224E.4`), topology count editing, material/component editing, mesh import, semantic regions, bindings, deformers, and publishing remain unimplemented.

---

## [ANAT-224E.2A — Geometry Validation, Configuration Contracts, and Preview Infrastructure] — 2026-12-29

### Added
- Optional backward-compatible configuration & validation hooks on `ModelFamilyPlugin` (`python_backend/models/base.py`): `get_configuration_schema()`, `validate_configuration()`, `validate_assembly_geometry()`, and `get_expression_sections()` with safe read-only defaults for legacy/minimal plugins. Implemented full contracts on `HumanFamilyPlugin` (`python_backend/plugins/human/plugin.py`) declaring bounded editable numeric sections (`anatomy.headSculpt`, `anatomy.bodySculpt`, `anatomy.ears`, non-topology `anatomy.eyebrows`/`anatomy.eyelashes` floats) while keeping topology counts (`strandCount`, `segLen`, `upperCount`, `lowerCount`), derived expressions, profiles, materials, resolutions, component definitions, and unknown keys read-only.
- Generic Tier C geometry-output validator `python_backend/services/geometry_validator.py` (`validate_mesh()`, `validate_assembly_geometry()`, `GeometryValidationReport`): scans every vertex coordinate, triangle index, normal, UV, vertex color, bounding box, vertex/triangle budget, and attachment transform/dimension (closing `MeshData.validate()`'s `NaN` blind spot when `positions[0]` is finite), classifies findings as blocking `error`, `warning`, or `info` using baseline-aware polar-cap degeneracy thresholds (`<= 7%` info, `> 7%` warning, `> 25%` error), and integrates family-specific `validate_assembly_geometry()` checks (`human` `neck_base` seam alignment, eye transforms, and body `soleY`/`topY` grounding).
- Deterministic `geometryConfigRevision` (`compute_geometry_config_revision()` in `python_backend/schemas/model_schema.py`, populated in `models/loader.py`, reused by `CompositionEngine._data_fingerprint()` in `models/composition.py`, and exposed on `ModelSummary`/`ModelDetail`): hashes `model_id`, `model_version`, `coordinateSystem`, `anatomy`, `profiles`, `resolutions`, and component geometry/plugin/attachment metadata so geometry-affecting edits advance it while metadata-only and lifecycle-only edits leave it invariant. Integrated into frontend `ModelSummary`, `ModelGenerationRequest`, `buildGenerationCacheKey()`, `buildDeveloperPreviewCacheKey()`, and `doesParameterSchemaChangeAffectPreview()` (`src/api/backendClient.ts`, `src/workspaces/sculpt/modelGeneration.ts`, `src/workspaces/developer/developerPreview.ts`, `src/workspaces/developer/draftParameters.ts`) without altering Sculpt Mode behavior or pre-hydration → post-hydration cache continuity for packaged `human`.
- Non-destructive isolated preview service `python_backend/services/config_preview.py` (`ConfigurationPreviewService`, `PreviewGeometryValidationError`) and HTTP endpoint `POST /api/models/{model_id}/configuration/preview` (`python_backend/api/router.py`, `python_backend/server.py`): accepts `expectedModelRevision` and strictly allow-listed bounded patches on editable user-defined drafts, clones the live `ModelDefinition` in memory, runs Tier A/B validation, generates `low`-resolution geometry via an isolated non-caching `CompositionEngine(registry, max_cache_entries=0)` (`use_cache=False`), runs Tier C validation, blocks unsafe output with HTTP `422` (`code: "geometry_validation_failed"`, `preview: null`), and guarantees zero disk writes or shared cache pollution.
- Frontend preview client & async resource guard: added `previewDraftConfiguration()` and `ConfigurationPreviewApiError` (`src/api/backendClient.ts`), plus `createConfigurationPreviewGuard()` (`src/workspaces/developer/developerPreview.ts`) providing `AbortController` cancellation, `(modelId, draftId, expectedModelRevision, requestSeq)` stale-response rejection, and automatic GPU `mesh.dispose()` on superseded previews.
- Automated tests: `python_backend/tests/test_configuration_preview_and_validation.py` (5 backend test suites) and `tests/frontend/configuration_preview_and_revision.test.ts` (3 frontend test suites) — **189 backend, 137 frontend, 7 E2E total**.
- Corrected stale documentation in `DATA_MODEL.md` and `GENERATION_PIPELINE.md` that still described `height`, `muscleTone`, and `bodyWeight` as `scope: global` rather than body-only `scope: component` parameters.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), user `presets.json`, Sculpt Mode behavior, and draft persistence files. Persistent configuration save/PATCH APIs and Developer Mode coefficient editor UI remain deferred to `ANAT-224E.2B`.

---

## [ANAT-224D.3D — Parameter Lifecycle Integration Validation] — 2026-12-29

### Validated & Added
- Audited backend, frontend, and live E2E coverage across all ANAT-224D milestones (`ANAT-224D.1`, `ANAT-224D.2`, `ANAT-224D.3A`, `ANAT-224D.3B`, `ANAT-224D.3C`) and closed targeted integration gaps without introducing new application features:
  - `tests/e2e/draft_parameter_lifecycle.test.ts`: added full 12-step unbound parameter lifecycle E2E test (`create draft` → `create unbound` → `edit` → `deprecate` → `assign replacement` → `verify replacement target deletion blocked` → `multi-hop/dead-end/type checks` → `change replacement` → `clear replacement` → `reactivate` → `verify functional` → `delete` → `cold restart reload`), bound procedural parameter protection (`noseWidth: 0.45` non-default invariance, preset compatibility, `409 bound_parameter_protected`), live concurrent HTTP lifecycle race (`Promise.allSettled`), zero orphaned `.staging-*` snapshot check, and full geometry fingerprinting (`positions`, `normals`, `uvs`, `colors`, `indices`, eye transforms, component `attachments`, `groundY`).
  - `python_backend/tests/test_draft_parameter_lifecycle.py`: strengthened `_hash_generate_payload()` to include `uvs`, `colors`, and `attachments` (`neck_base`) and added explicit non-default deprecated bound parameter (`noseWidth: 0.45`) equivalence verification against packaged `human`.
  - `tests/frontend/draft_parameter_lifecycle.test.ts`: added cross-workspace isolation test verifying `DeveloperWorkspaceState.isDirty` propagation inside `WorkspaceManager` (with Sculpt mounted/hidden and deprecated controls intact) and stale async guard rejection (`createAsyncRequestGuard` + `createDraftParameterSubmissionGuard`).
- Created consolidated validation report `docs/project/ANAT_224D_VALIDATION.md` and updated `DATA_MODEL.md`, `DRAFT_MODELS.md`, `DEVELOPER_MODE.md`, `CURRENT_STATUS.md`, `ROADMAP.md`, `CHANGELOG.md`, and `PROJECT_CONTEXT.md`.
- Full verification passing: **180 backend tests** (3 Windows unprivileged symlink skips; `11/11` baseline geometry regression cases unchanged), **134 frontend tests**, **7 E2E tests**, `python -m compileall -q python_backend`, `npm run lint`, `npm run build`, and Electron syntax checks (`node --check`).

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), API contracts, and user `presets.json`. No new features introduced (parameter renaming, bound parameter deletion, automatic migrations, anatomy/profile/material editing, semantic regions, geometry bindings, deformation operators, mesh import, and publishing remain unimplemented).

---

## [ANAT-224D.3C — Developer Mode Parameter Lifecycle Controls & Sculpt Mode Deprecation Warnings] — 2026-12-29

### Added
- Frontend lifecycle API client in `src/api/backendClient.ts`: added `UpdateDraftParameterLifecycleChanges`, `UpdateDraftParameterLifecycleRequest`, `UpdateDraftParameterLifecycleResponse`, `ParameterDependencyReport.replacementReferences` / `counts.replacementReferences`, and `updateDraftParameterLifecycle(modelId, parameterId, payload)` targeting `PATCH /api/models/{model_id}/parameters/{parameter_id}/lifecycle` with `DraftParameterApiError` parsing for `400`, `403`, `404`, `409`, and `500` responses.
- Model-independent lifecycle validation, replacement compatibility, and conflict helpers in `src/workspaces/developer/draftParameters.ts`: added `isParameterDeprecated()`, `extractParameterLifecycleValues()`, `applyDeprecatedToggle()`, `hasDraftParameterLifecycleChanges()`, `checkReplacementCompatibility()`, `getReplacementParameterCandidates()`, `getCompatibleReplacementParameters()`, `validateDraftParameterLifecycleForm()`, `buildUpdateDraftParameterLifecyclePayload()`, and `createDraftParameterLifecycleConflict()` (mirroring backend type, vector dimension, enum option coverage, self-reference, iterative cycle, and active-terminating chain rules without hardcoding human parameter IDs), and tightened `isParameterRevisionConflictError()` so non-`revision_conflict` HTTP `409` error codes are never mistaken for revision conflicts.
- Developer Mode parameter lifecycle editor & presentation in `src/workspaces/developer/DraftParameterEditor.tsx`, `src/workspaces/developer/DeveloperWorkspace.tsx`, and `src/App.tsx`: displays lifecycle badges (`Active` / `Deprecated` + `Replacement`) separately from `bindingStatus` (`Bound` / `Unbound`) in both the parameter list and detail header while keeping deprecated parameters selectable; provides a separate **Parameter Lifecycle** section for editable user-defined drafts (read-only display for packaged/published/deprecated models) with a **Deprecated** toggle (auto-clearing `replacementParameter` when unchecked), schema-driven compatible **Replacement Parameter** dropdown, inline validation, **Save Lifecycle** / **Discard Lifecycle**, dirty-state integration into Developer Mode's model-switch safeguard, duplicate-submission prevention, stale-response protection, `noOp` handling skipping unnecessary refreshes, dependency report refresh on commit, and HTTP `409 revision_conflict` recovery (preserving local edits, showing server lifecycle values and `currentModelRevision`, offering **Reload latest** and **Retry with my edits**).
- Sculpt Mode informational deprecation warnings in `src/components/SchemaParameterControl.tsx` (`getParameterDeprecationNotice()`) and `src/components/ControlDock.tsx`: displays a subtle `Deprecated` badge (`data-deprecated-indicator="true"`), explanatory tooltip, and concise help text (`data-deprecated-help="true"`) with schema-resolved recommended replacement label and ID across all 7 control types without hiding parameters, disabling controls, redirecting values, mutating presets/defaults, or affecting undo/redo or 3D geometry.
- Automated tests: `tests/frontend/draft_parameter_lifecycle.test.ts` (9 frontend suites covering all 21 UI/compatibility/conflict/Sculpt/cache-invariance requirements) and `tests/e2e/draft_parameter_lifecycle.test.ts` (live backend API & client integration covering deprecation, replacement assign/change/clear, `noOp`, `409`/`400`/`403`, cold restart persistence, dependency updates, and full-body SHA-256 + component cache-hit invariance) — **180 backend, 133 frontend, 6 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), backend HTTP endpoints (reuses existing `ANAT-224D.3B` endpoint), and user `presets.json`. Bound parameter deletion, parameter renaming/type changes, automatic parameter migration, semantic regions, geometry bindings, deformation operators, mesh import, and publishing remain unimplemented.

---

## [ANAT-224D.3B — Backend Parameter Lifecycle API] — 2026-12-29

### Added
- Focused parameter lifecycle validation & YAML updater `python_backend/services/parameter_lifecycle.py` (`check_allowed_lifecycle_change_keys()`, `resolve_and_validate_lifecycle_changes()`, `apply_parameter_lifecycle_to_yaml()`): enforces allow-listed `deprecated`/`replacementParameter` keys, explicit PATCH semantics (omitted vs `null`, auto-clearing `replacementParameter` on reactivation while rejecting explicit non-null replacement with `deprecated: false`), no-op detection, full model replacement-graph validation via `validate_parameter_replacements()`, machine-readable error classification, and YAML preservation of unrelated fields, categories, parameter ordering, and all other parameters.
- Transactional no-op (`allow_noop=True`) and selective cache invalidation (`invalidate_geometry_caches=False`) support in `python_backend/services/draft_transaction.py` (`execute_draft_file_transaction()`, `invalidate_model_caches()`), plus geometry-focused component metadata fingerprinting in `CompositionEngine._data_fingerprint()` (`python_backend/models/composition.py`) so lifecycle-only updates evict `ModelLoader` without unnecessarily regenerating cached geometry.
- `DraftService.update_draft_parameter_lifecycle()` (`python_backend/services/draft_service.py`) and HTTP endpoint `PATCH /api/models/{model_id}/parameters/{parameter_id}/lifecycle` (`python_backend/api/router.py`): supports deprecating bound and unbound draft parameters, reactivating, assigning/changing/clearing replacements, and no-op updates (`noOp: true`) with optimistic concurrency (`409 revision_conflict` returning `currentModelRevision` + `currentParameter`), read-only model protection (`403 read_only_model`), and sanitized machine-readable error codes (`400`, `403`, `404`, `409`, `500`).
- Automated backend & live HTTP integration tests in `python_backend/tests/test_draft_parameter_lifecycle.py` covering all 25 scenarios (bound/unbound deprecation, reactivation, assign/change/clear replacement, missing/self/cycle/dead-end/type/vector/enum/immutable/read-only/404/stale/concurrent race, validation & filesystem rollbacks, YAML preservation, cold backend restart persistence, no-op snapshot avoidance, dependency integration, full-body geometry & cache-hit invariance, and preset compatibility) — **180 backend, 124 frontend, 5 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), user `presets.json`, and frontend Developer/Sculpt UI. Developer Mode lifecycle controls and Sculpt Mode deprecation warnings remain deferred to `ANAT-224D.3C+`.

---

## [ANAT-224D.3A — Parameter Deprecation Schema and Lifecycle Validation] — 2026-12-29

### Added
- Optional reversible parameter lifecycle metadata on `ParameterDefinition` (`python_backend/schemas/parameter_schema.py`): `deprecated` (strict `bool`, default `False`) and `replacement_parameter` / `replacementParameter` (`str | None`, default `None`), independent of `bindingStatus` and exposed in `ParameterDefinition.to_json()` (mirrored as optional read-only properties on `ParameterSchema` in `src/api/backendClient.ts` and marked immutable in `python_backend/services/parameter_editor.py`).
- Model-wide replacement graph & conservative compatibility validation `validate_parameter_replacements()` (`python_backend/schemas/parameter_schema.py`, invoked by `parse_parameter_definitions()` and `load_model_definition()` in `python_backend/models/loader.py`): validates strict boolean `deprecated`, valid replacement identifiers, `replacementParameter` requiring `deprecated == True`, missing targets, self-references, replacement cycles (iterative 3-color traversal without unguarded recursion), dead-end deprecated replacement chains, exact parameter type matching, matching vector dimensions, and enum option compatibility (all deprecated enum values must be supported by the replacement enum).
- Lifecycle replacement reference recognition in `python_backend/services/parameter_dependencies.py`: detects parameters referenced via `replacementParameter` (`kind: "replacement_target"`, `counts.replacementReferences`, blocking reason `code: "referenced_by_replacement"`) and exposes `deprecated` / `replacementParameter` in the parameter dependency report summary so active replacement targets cannot be classified as safely deletable.
- Automated backend tests in `python_backend/tests/test_parameter_deprecation_schema.py` (16 test methods covering all 19 scenarios: defaults, deprecated bound/unbound, reactivated metadata, valid replacements across all 7 types & multi-hop chains, missing/self/cycle/dead-end/invalid-ID/invalid-bool/incompatible-type/vector-dim/enum-option/without-deprecation rejections, JSON serialization, model loading, dependency analysis blocking, full-body geometry & derived-metric invariance, and preset compatibility) — **170 backend, 124 frontend, 5 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `CompositionEngine`, `baseline.json` (11/11 regression cases SHA-256 identical), and Sculpt/Developer UI behavior. Lifecycle editing APIs, deprecation controls/warnings, automatic migrations, and parameter renaming remain unimplemented (deferred to `ANAT-224D.3B+`).

---

## [ANAT-224D.2 — Safe Deletion of Unbound Parameters] — 2026-12-29

### Added
- Strictly read-only preset inspection diagnostics `PresetService.inspect_presets_for_parameter()` (`python_backend/services/preset_service.py`) distinguishing current-version, older-version, newer-version, legacy `{face, body}`, and other-model user presets while flagging corrupt, malformed, symlinked, or unreadable `presets.json` sources as incomplete without modifying user presets.
- Extended `python_backend/services/parameter_dependencies.py` (`analyze_parameter_dependencies()`) to inspect future `bindings`/`deformers` definitions when present (in `anatomy.yaml` or confined model YAML files), detect older-version built-in presets via migrations, report `analysisComplete`, `analyzedSources`, `incompleteSources`, `bindingReferences`, `counts.otherModelPresetsIgnored`, and `deletionSafety.deletable`, and block deletion whenever analysis is incomplete (`incomplete_dependency_analysis`).
- Pure parameter deletion validator & YAML remover `python_backend/services/parameter_deleter.py` (`evaluate_parameter_deletion_eligibility()`, `remove_parameter_from_yaml()`) enforcing all 8 conservative deletion invariants (editable user draft, parameter exists, `bindingStatus == "unbound"`, `analysisComplete == True`, `safetyStatus == "potentially_safe"`, zero references/blockers/warnings) and removing only the target parameter from `parameters.yaml` while preserving categories, remaining parameter order, unrelated top-level YAML keys, and zero-parameter schema validity.
- Locked in-transaction `changes_builder` hook in `python_backend/services/draft_transaction.py` (`execute_draft_file_transaction()`) and `DraftService.update_draft_files()` so `DraftService.delete_draft_parameter()` (`python_backend/services/draft_service.py`, `ParameterDeletionBlockedError`) acquires the single unified draft transaction lock, verifies `expectedModelRevision`, recomputes fresh ANAT-224D.1 dependencies against the live snapshot (zero TOCTOU, zero separate locks), validates eligibility, stages removal, validates the full model, commits atomically via immutable snapshots, and surgically invalidates only the affected model's caches. Also fixed cross-platform Windows newline handling (`newline=""`) in atomic draft file writes.
- HTTP endpoint `DELETE /api/models/{model_id}/parameters/{parameter_id}` in `python_backend/api/router.py` and JSON body parsing in `AnatomiaRequestHandler.do_DELETE()` (`python_backend/server.py`, wiring `preset_service` into `DraftService`) returning `{ modelId, parameterId, deleted: true, modelRevision, model, ... }` (`200 OK`) and sanitized machine-readable errors (`400`, `403`, `404`, `409` `revision_conflict` / `bound_parameter_protected` / `incomplete_dependency_analysis` / `deletion_blocked_caution` / `parameter_has_dependencies` / `deletion_blocked`, `500` `storage_error`).
- Frontend API client & Developer Mode deletion workflow: `fetchParameterDependencies()`, `deleteDraftParameter()`, `ParameterDependencyReport`, and extended `DraftParameterApiError` in `src/api/backendClient.ts`; `evaluateParameterDeletionUiState()`, `buildDeleteDraftParameterPayload()`, `isParameterDeletionBlockedError()`, `createDraftParameterDeleteConflict()`, and `reconcileSelectionAfterParameterDeletion()` in `src/workspaces/developer/draftParameters.ts`; safe deletion UI in `src/workspaces/developer/DraftParameterEditor.tsx` (editable drafts only, enabled only when `potentially_safe`, clear disabled explanations for `caution`/`blocked`/`bound`/incomplete/loading/error states, explicit confirmation dialog displaying parameter ID & name, deletion progress & duplicate-submission prevention, `409 revision_conflict` recovery with **Reload latest** only requiring re-confirmation without auto-retry, post-deletion selection reconciliation & zero-parameter model support); wired through `src/workspaces/developer/DeveloperWorkspace.tsx` and `src/App.tsx` (`handleDeleteDraftParameter()`) without triggering unnecessary 3D regeneration or affecting Sculpt Mode.
- Automated tests: `python_backend/tests/test_draft_parameter_deletion.py` (18 backend/HTTP/concurrency/TOCTOU/rollback/YAML/cache/geometry tests), `tests/frontend/draft_parameter_deletion.test.ts` (8 frontend/SSR/UI/conflict/isolation suites covering all 12 requirements), and `tests/e2e/draft_parameter_deletion.test.ts` (live backend E2E incl. cold restart persistence, full-body SHA-256 invariance, and blocked deletion checks) — **154 backend, 124 frontend, 5 E2E total**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), user `presets.json`, and Sculpt Mode rendering/state. Bound parameter deletion, parameter renaming/type changes/deprecation, semantic regions, geometry bindings, deformation operators, mesh import, and publishing remain unimplemented.

---

## [ANAT-224D.1 — Parameter Dependency Analysis and Usage Reporting] — 2026-12-29

### Added
- Reusable strictly read-only parameter dependency analysis service `python_backend/services/parameter_dependencies.py` (`ParameterDependencyService` and `analyze_parameter_dependencies()`):
  - Reports parameter identity, model metadata (`origin`, `status`, `isDraft`, `manifestRevision`, `modelRevision`), and `bindingStatus` (`"bound"` | `"unbound"`).
  - Detects referencing definitions (other parameters declaring `parameter_id` in `dependencies` and `manifest.yaml` `migrations` referencing `parameter_id` via `renames`, `removed`, or `defaults`).
  - Detects direct and transitive derived-metric expression references across `anatomy.yaml` expression sections using safe AST allow-list inspection aligned with `core/expressions.py` (never `eval`/`exec`, with cycle-safe shortest `via` paths).
  - Detects visibility dependencies across both canonical `{ parameter, ... }` and map-style `{ paramId: condition }` `visibleWhen` rules.
  - Detects both built-in YAML preset (`presets/*.yaml`) and user-saved preset (`ANATOMIA_DATA_DIR/presets.json`) references via a new strictly read-only helper `PresetService.list_presets_referencing_parameter()` (checking raw keys, legacy `human` `face`/`body` keys, and migrated keys without mutating `presets.json`).
  - Detects active component dependencies (`toggleKey`, explicit `affectsComponents`, and for bound parameters: primary component, matching `parameterGroups`, and downstream dependent components in the component DAG).
  - Computes conservative `deletionSafety` classification (`potentiallySafeToDelete`, `safetyStatus`: `"potentially_safe"` | `"caution"` | `"blocked"`, structured `blockingReasons`, `warnings`, and additive `counts`).
- Read-only HTTP API endpoint `GET /api/models/{model_id}/parameters/{parameter_id}/dependencies` in `python_backend/api/router.py` wired through `build_default_router()` in `python_backend/server.py`, with strict identifier validation (`400`), unknown model/parameter handling (`404` with `code: "parameter_not_found"`), sanitized `PermissionError` handling (`403`), and schema error handling (`422`).
- Automated tests: `python_backend/tests/test_parameter_dependencies.py` (9 unit, model-independent synthetic, live HTTP, read-only immutability, determinism, and error-sanitization tests) — **136 backend, 116 frontend, 4 E2E total (all passing)**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), draft storage, `presets.json`, and frontend UI. Strictly read-only analysis; no parameter deletion, renaming, deprecation, or schema mutation implemented.

---

## [ANAT-224C.4 — Parameter Creation Integration Validation] — 2026-12-29

### Validated & Added
- Audited backend, frontend, and live E2E coverage for the complete parameter creation workflow across all 7 parameter types (`float`, `integer`, `boolean`, `enum`, `color`, `vector`, `string`), unbound semantics, transactional concurrency, and Sculpt Mode isolation.
- Added targeted high-value integration tests without duplicating existing suites:
  - `python_backend/tests/test_draft_parameter_creation.py`: added `test_21_all_seven_unbound_types_preserve_derived_metrics_and_full_body_geometry` (verifying `compute_head_metrics()` / `compute_body_metrics()` equality, full-character SHA-256 invariance, and 100% cache hits across all 7 unbound types) and `test_22_permission_error_returns_403_without_leaking_paths_or_mutating_draft` (23 tests total in file).
  - `tests/frontend/draft_parameter_creation.test.ts`: added cross-workspace switching test verifying Sculpt `selectedModelId`, customized values, and undo/redo history stack + Developer component visibility, active component, topology mode, and vertex toggle isolation, plus enum option whitespace-trim validation consistency test (13 tests total in file).
  - `tests/e2e/draft_parameter_creation.test.ts`: added full-lifecycle live backend E2E test validating all-12-mesh (`head` + `body`) SHA-256 invariance at defaults and non-default unbound values (`cacheHits: ['body', 'head']`), cold backend process restart persistence, preservation of all 78 original human procedural parameters, live concurrent HTTP creation race (`201` + `409 revision_conflict` + retry recovery), and packaged `human` / Sculpt Mode full-character invariance (2 live E2E tests in file).
- Fixed a minor UI sync defect in `src/workspaces/developer/DraftParameterCreateForm.tsx`: normalized whitespace trimming when matching and rendering the selected enum default `<select>` value against trimmed `<option>` values.
- Created consolidated validation report `docs/project/ANAT_224C_VALIDATION.md` and updated `DRAFT_MODELS.md`, `DATA_MODEL.md`, `DEVELOPER_MODE.md`, `CURRENT_STATUS.md`, `ROADMAP.md`, `CHANGELOG.md`, and `PROJECT_CONTEXT.md`.
- Full verification passing: **127 backend tests** (including `11/11` baseline geometry regression cases unchanged), **116 frontend tests**, **4 E2E tests**, `npm run lint` (`tsc --noEmit`), `npm run build` (`vite build`), and Electron syntax checks (`node --check`).

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), API contracts, and Sculpt Mode rendering/behavior. No new application features introduced (parameter deletion, renaming, type changes, semantic regions, geometry bindings, deformation operators, mesh import, and publishing remain unimplemented).

---

## [ANAT-224C.3 — Developer Mode Parameter Creation UI] — 2026-12-29

### Added
- Frontend API client support in `src/api/backendClient.ts`: added `bindingStatus?: 'bound' | 'unbound'` and `advanced?: boolean` to `ParameterSchema`, added `parameterId?: string` to `DraftParameterApiError`, and implemented `createDraftParameter(modelId, payload)` targeting `POST /api/models/{model_id}/parameters` with structured parsing for `400` (`fieldErrors`), `403`, `409 duplicate_parameter_id`, `409 revision_conflict`, and `500` responses.
- Model-independent creation helpers & preview invariance in `src/workspaces/developer/draftParameters.ts`: added `createInitialNewParameterFormValues()`, `applyTypeChangeToNewParameterForm()`, `resizeCreateParameterVector()`, `validateNewParameterId()` / `validateNewDraftParameterForm()` (mirroring `parameter_creator.py` across all 7 types without silent clamping), `buildCreateDraftParameterPayload()` (strictly allow-listed fields per type + `expectedModelRevision`), `hasNewDraftParameterInput()`, distinct `isParameterDuplicateIdError()` vs `isParameterRevisionConflictError()` classifiers, `createNewDraftParameterConflict()`, `isParameterUnbound()`, and updated `doesParameterSchemaChangeAffectPreview()` / `doesParameterUpdateAffectPreview()` so creating or editing `unbound` parameters never triggers unnecessary 3D mesh regeneration.
- Inline Developer Mode parameter creation UI `src/workspaces/developer/DraftParameterCreateForm.tsx` integrated into `src/workspaces/developer/DraftParameterEditor.tsx`: exposes **Add Parameter** strictly for editable user-defined drafts (including 0-parameter drafts), dynamically populates categories and components from `ModelDetail`, renders only type-appropriate controls for `float`, `integer`, `boolean`, `enum`, `color`, `vector`, and `string`, guards against duplicate submissions, handles `409 revision_conflict` (**Reload latest** with concurrent duplicate-ID detection + **Retry create** preserving local input), automatically selects newly created parameters, and displays **Unbound** badges and non-geometry notices.
- Workspace wiring & unsaved-changes guard in `src/App.tsx` (`handleCreateDraftParameter`) and `src/workspaces/developer/DeveloperWorkspace.tsx`: refreshes Developer model detail and catalog revision tokens in place while preserving Developer component visibility, active component, visualization mode, camera pose, and Sculpt Mode isolation, and adds an accessible inline confirmation warning (**Keep editing** / **Discard & switch**) when attempting to switch models while draft edits or parameter creation inputs are dirty.
- Automated tests: `tests/frontend/draft_parameter_creation.test.ts` (11 frontend unit & SSR tests) and `tests/e2e/draft_parameter_creation.test.ts` (1 live backend HTTP integration test covering all 7 types, reload persistence, `409` duplicate/revision conflicts, `403` packaged protection, and byte-for-byte geometry invariance) — **125 backend, 114 frontend, 3 E2E total (all passing)**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), backend HTTP endpoints (reuses existing `POST /api/models/{model_id}/parameters`), and Sculpt Mode state/rendering. No parameter deletion, renaming, type changes after creation, semantic regions, geometry bindings, deformation operators, mesh import, or publishing implemented.

---

## [ANAT-224C.1 — Backend API for Creating New Model Parameters] — 2026-12-29

### Added
- Backward-compatible `bindingStatus` (`"bound"` | `"unbound"`) schema support in `python_backend/schemas/parameter_schema.py` (`VALID_BINDING_STATUSES`, `ParameterDefinition.binding_status` defaulting to `"bound"` when omitted in existing procedural YAML definitions, serialized as `bindingStatus` in `ParameterDefinition.to_json()`), and marked `bindingStatus` immutable in `python_backend/services/parameter_editor.py` so `PATCH` edits cannot spoof bound status.
- Unbound parameter geometry and cache invariance in `python_backend/models/composition.py` and `python_backend/plugins/human/metrics.py`: excludes parameters with `binding_status == "unbound"` from component cache keys (`_component_param_subset()`) and compiled derived metric inputs while locking unbound runtime values to defaults during plugin invocation, guaranteeing that creating or changing unbound parameters never modifies geometry or causes cache misses/regeneration.
- Focused parameter creation validation and YAML serialization module `python_backend/services/parameter_creator.py`: validates new parameter identifiers (`validate_new_parameter_id()` rejecting empty, non-ASCII/punctuation, leading-digit, leading-`__`, Python keyword, and reserved schema/API identifiers without renaming), enforces type-aware creation field allow-lists across all 7 existing parameter types (`float`, `integer`, `boolean`, `enum`, `color`, `vector`, `string`), validates categories and optional components/`affectsComponents` against model metadata without hardcoding human names, requires `bindingStatus: "unbound"` (rejecting forged `"bound"`), defaults `affectsComponents` to `[]`, and appends to `parameters.yaml` (`append_parameter_to_yaml()`) while preserving existing parameters, ordering, and unrelated top-level YAML keys with full-document `parse_parameter_definitions()` + round-trip YAML verification.
- Transactional parameter creation service `DraftService.create_draft_parameter()` (`python_backend/services/draft_service.py`, `DuplicateParameterIdError`) and HTTP endpoint `POST /api/models/{model_id}/parameters` (`python_backend/api/router.py`, returning `201 Created`): enforces read-only protection on packaged/published/deprecated models (`403`), duplicate parameter ID rejection (`409` with `code: "duplicate_parameter_id"`), required `expectedModelRevision` model-wide optimistic concurrency (`409` with `code: "revision_conflict"`), strict validation (`400` with sanitized `fieldErrors`), and atomic persistence exclusively through `DraftService.update_draft_files()` with rollback and surgical per-model cache invalidation.
- Automated tests: `python_backend/tests/test_draft_parameter_creation.py` (20 backend & live HTTP integration tests covering all 7 types, duplicate IDs, invalid/reserved IDs, invalid categories/components, model-independent custom categories, invalid bounds/defaults/options/vectors, unsupported fields & forged `bindingStatus: "bound"`, packaged/deprecated protection, stale revisions & concurrent race, transaction rollback, YAML preservation, restart reload, unbound cache hits, and byte-for-byte geometry invariance) — **125 backend, 103 frontend, 2 E2E total (all passing)**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), frontend Developer Mode UI, and Sculpt Mode state/rendering. No parameter creation UI, parameter deletion/renaming, type changes, semantic regions, geometry bindings, deformation operators, mesh import, or publishing implemented.

---

## [ANAT-224B — Edit Existing Parameter Definitions] — 2026-12-29

### Added
- Backend parameter editing validation and YAML updater `python_backend/services/parameter_editor.py`: enforces strict type-aware editable allow-lists (`label`, `description`, `category`, `order`, `default`, plus `min`, `max`, `step` for `float`/`integer`/`vector` only), rejects immutable or unknown fields (`id`, `type`, `scope`, `component`, `affectsComponents`, `vectorSize`, `options`, etc.), performs strict non-clamping validation across all 7 schema parameter types with structured `fieldErrors`, and deep-copies `parameters.yaml` (preserving unrelated top-level keys, `categories`, other parameters, and untouched attributes on the edited parameter) with round-trip YAML verification.
- Transactional parameter update service `DraftService.update_draft_parameter()` (`python_backend/services/draft_service.py`) and HTTP endpoint `PATCH /api/models/{model_id}/parameters/{parameter_id}` (`python_backend/api/router.py`): enforces read-only protection (`403`), unknown parameter handling (`404` with `code: "parameter_not_found"`), required `expectedModelRevision` model-wide optimistic concurrency (`409 Conflict` returning `currentModelRevision`, `currentManifestRevision`, `currentMetadata`, and `currentParameter`), and atomic persistence exclusively via `DraftService.update_draft_files()` with rollback and surgical per-model cache invalidation.
- Hardened load-time parameter bounds/type checks in `python_backend/schemas/parameter_schema.py` (`parse_parameter_definitions()`) and fixed `ModelPreset.to_legacy_face_body()` (`python_backend/schemas/model_schema.py`) to coerce only numeric scalar (`float`/`integer`) parameters into legacy `face`/`body` dicts so multi-type models serialize safely.
- Frontend API transport & validation: `updateDraftParameter()` and `DraftParameterApiError` (`src/api/backendClient.ts`), pure helper module `src/workspaces/developer/draftParameters.ts` (mirroring all backend validation rules, minimal change diffing, dirty tracking, conflict helpers, duplicate-submission guard, and `doesParameterUpdateAffectPreview()` / `doesParameterSchemaChangeAffectPreview()`).
- Developer Mode `DraftParameterEditor` (`src/workspaces/developer/DraftParameterEditor.tsx`) wired into `DeveloperWorkspace.tsx` (combining metadata + parameter dirty flags) and `src/App.tsx` (`handleSaveDraftParameter()`): model-independent category/parameter browser, type-appropriate controls for all 7 parameter types, inline `role="alert"` validation errors, Save/Discard actions, HTTP `409` conflict recovery (**Reload latest** / **Retry with my edits** preserving local edits), and read-only disabled inspection for packaged/published models.
- Smart Developer Mode preview regeneration in `src/components/Viewport3D.tsx`: tracks the last rendered `ModelDetail` and skips `generateModelMesh()` when parameter edits do not alter an output-affecting `default` for generated components, while preserving the Developer camera pose when an output-affecting default edit triggers regeneration.
- Automated tests: `python_backend/tests/test_draft_parameter_editing.py` (13 backend & live HTTP integration tests covering all 7 types, bounds, immutability, packaged/deprecated protection, concurrent 409 conflict & recovery, rollback, YAML preservation, surgical cache invalidation, and restart persistence) and `tests/frontend/draft_parameter_editing.test.ts` (9 frontend suites covering navigation, draft-only protection, dirty tracking, validation, SSR type controls, submission guard, 409 recovery, preview refresh decisions, and Sculpt isolation) — **105 backend, 103 frontend, 2 E2E total (all passing)**.

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), and Sculpt Mode state/rendering. No parameter creation/deletion/renaming, type changes, vector dimension changes, enum option editing, component/anatomy editing, or publishing implemented.

---

## [ANAT-224A — Model-Wide Revision Tracking and Transactional Updates] — 2026-12-29

### Added
- Deterministic model-wide revision tracking (`compute_model_revision()`, `collect_tracked_model_files()`, `extract_manifest_declared_files()`) in `python_backend/models/draft_storage.py`, computing a length-prefixed SHA-256 digest (`"sha256:<64-hex>"`) across sorted normalized POSIX paths and raw bytes of `manifest.yaml`, `parameters.yaml`, `anatomy.yaml`, `profiles.yaml`, `materials.yaml`, manifest-declared component/definition YAML files, and `presets/*.yaml`, while excluding temporary/hidden/staging/lock/cache/unrelated files and rejecting symlinks.
- Unambiguous revision contract across backend and frontend (`ModelDefinition.manifest_revision` / `model_revision`, `to_summary_json()`, `DraftService`, `APIRouter`, `src/api/backendClient.ts`, `src/App.tsx`): exposes `manifestRevision` and `modelRevision` alongside backwards-compatible `revision` (`manifestRevision` alias) on model catalog/detail/draft/metadata responses, plus `currentManifestRevision` and `currentModelRevision` in HTTP `409 Conflict` payloads.
- Cross-platform atomic multi-file snapshot storage in `python_backend/models/draft_storage.py`: `validate_draft_relative_path()` strict `.yaml` allow-list, `commit_draft_snapshot()` (stage under `revisions/.staging-<snap>-<uuid>.tmp` → symlink check → `os.replace()` into `revisions/<snap>/` → atomic `CURRENT` JSON pointer via `write_text_atomic()` + best-effort directory `fsync` → post-commit cleanup), `resolve_draft_content_dir()`, `recover_draft()`, and Windows `msvcrt.locking` advisory lock fallback alongside POSIX `fcntl.flock` in `DraftStorage.draft_lock()`.
- Multi-file transactional update engine in `python_backend/services/draft_transaction.py` exposed via `DraftService.update_draft_files(draft_id, expected_revision, changes)` (`python_backend/services/draft_service.py`): enforces unified lock ordering (`service_lock` → `draft_lock`), read-only protection for packaged/published/deprecated models, live `modelRevision` verification (`RevisionConflictError`), immutable manifest identity/lifecycle guards, automatic `updated_at` advancement (with `+1µs` same-second bump), full pre-commit validation (`load_model_definition` + `PluginRegistry`), atomic commit/rollback, and post-commit-only surgical cache invalidation. Updated `DraftService.update_draft_metadata()` to preserve immutable snapshots once a draft is versioned.
- Lock-free optimistic reader retry in `ModelLoader.load()` / `ModelLoader.load_entry()` (`python_backend/models/loader.py`) so concurrent readers never hit torn reads or transient `ModelNotFoundError` when `CURRENT` advances mid-read, plus surgical per-model cache eviction across `ModelLoader.invalidate_model()`, `CompositionEngine.invalidate_model()` (`python_backend/models/composition.py`, with `model_revision` included in `_data_fingerprint()` and wired into `DraftService` in `python_backend/server.py`), and `plugins.human.metrics.invalidate_model_graphs()` (`python_backend/plugins/human/metrics.py`).
- Automated tests: `python_backend/tests/test_draft_transactions.py` (12 test methods covering all 27 ANAT-224A scenarios across revision tracking, multi-file transactions, rollback, crash recovery, concurrency, reader consistency, surgical cache invalidation, and ANAT-221/222/223 compatibility) and expanded revision-contract test in `tests/frontend/draft_metadata_editing.test.ts` (92 backend, 94 frontend, 2 E2E total — all passing).

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), Sculpt Mode behavior, and existing ANAT-221/222/223 API contracts. No parameter/anatomy/profile/component editing UI or generic arbitrary-file-write HTTP endpoints added.

---

## [ANAT-223 — Draft Model Metadata Editing & Optimistic Concurrency] — 2026-12-29

### Added
- Non-breaking optional `tags` manifest metadata support in `python_backend/schemas/model_schema.py` (`ModelDefinition.tags`) and `python_backend/models/loader.py`, with shared strict validation helpers (`validate_metadata_name`, `validate_metadata_description`, `validate_metadata_tags`) in `python_backend/models/draft_storage.py`.
- Optimistic concurrency protection across draft metadata loading and saving:
  - Content-hashed `revision` tokens (`sha256:<64-hex>`) computed from `manifest.yaml` bytes in `load_model_definition()` (`compute_manifest_revision()`) and returned by `GET /api/models`, `GET /api/models/{id}`, `POST /api/models/{id}/drafts`, and `PATCH /api/models/{id}/metadata`.
  - Required `expectedRevision` validation (`validate_revision_token()`) on `PATCH /api/models/{model_id}/metadata` returning HTTP `400` with `fieldErrors.expectedRevision` when missing or malformed.
  - Exclusive per-draft advisory file locking (`DraftStorage.draft_lock()` placing lockfiles at `ANATOMIA_DATA_DIR/models/.locks/<draft_id>.lock` outside `models/drafts/`) combined with in-process locking so revision verification, atomic write, and rollback execute atomically; stale or concurrent competing writes return HTTP `409 Conflict` (`{ error, code: "revision_conflict", currentRevision, currentMetadata }`) without overwriting the winning save.
- Safe draft metadata update API `PATCH /api/models/{model_id}/metadata` via `DraftService.update_draft_metadata()` (`python_backend/services/draft_service.py`), `APIRouter.handle_patch()` (`python_backend/api/router.py`), and HTTP `do_PATCH` + CORS `PATCH` support in `python_backend/server.py`. Enforces read-only protection on packaged, published, and deprecated models (`403`), strictly rejects immutable or unknown fields (`400`), returns structured `fieldErrors` on validation failures, persists `manifest.yaml` atomically with post-write validation & rollback, advances only `updated_at`, and sanitizes error responses.
- Consistent frontend validation, eligibility, revision extraction, conflict helpers (`isRevisionConflictError`, `createDraftMetadataConflict`), change-tracking, tag helpers, and submission guard in `src/workspaces/developer/draftMetadata.ts`, plus `updateDraftMetadata()` / `DraftMetadataApiError` (`409` `code`, `currentRevision`, `currentMetadata` parsing) in `src/api/backendClient.ts`.
- Developer Mode `DraftMetadataEditor` (`src/workspaces/developer/DraftMetadataEditor.tsx`) wired into `DeveloperWorkspace.tsx` and `src/App.tsx` with Display Name, Description, and Tags editing strictly for user-defined drafts, read-only protection notice for packaged/published models, Save & Discard controls, `DeveloperWorkspaceState.isDirty` tracking (`setDeveloperDirty`, reset on model switch), inline field errors, duplicate-submission prevention, HTTP `409` conflict recovery banner preserving unsaved local edits with **Reload latest** (`handleReloadDraftMetadata`) and **Overwrite with my edits** actions, and read-only `Tags` display in `ModelInspector.tsx`. Saving or reloading updates catalog and detail metadata in place without rebuilding 3D geometry, moving the Developer camera, or touching Sculpt Mode.
- Automated tests in `python_backend/tests/test_draft_metadata_editing.py` (10 backend, live HTTP, 409 stale, multi-threaded concurrent barrier race & recovery tests; 80 backend total) and `tests/frontend/draft_metadata_editing.test.ts` (5 frontend validation, eligibility, dirty-state, 409 parsing, conflict recovery & SSR suites; 93 frontend, 2 E2E total).

### Unchanged
- `data/models/human/`, procedural human geometry algorithms, `baseline.json` (11/11 regression cases SHA-256 identical), parameter schemas, component definitions, plugins, publishing behavior, and Sculpt Mode state/rendering.

---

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
