# Semantic Regions Architecture (`semantic_regions.yaml`)

> **Status:** **Phase 2.5 — Semantic Region Hierarchy (Complete & Closed)** through **ANAT-304A** (schema, iterative hierarchy validation, read-only inspection), **ANAT-304B** (transactional CRUD, reparent, reorder, and conservative leaf deletion for editable user-defined drafts), **ANAT-304C** (Developer Mode **Regions** 7th workspace destination, accessible hierarchy tree, details editor, reparent/reorder/leaf-delete workflows, 409 conflict preservation, dirty-state integration, and read-only packaged protection), and **ANAT-304D** (connected 35-step live E2E, security/transaction/cache/UI audit, full regression gate, and Phase 2.6 handoff in [ANAT_304D_PHASE_2_5_VALIDATION.md](../project/ANAT_304D_PHASE_2_5_VALIDATION.md)).
> **Phase 2.6 — Geometry Bindings (Complete & Closed):** `ANAT-305A`–`ANAT-305D` persistent `geometry_bindings.yaml` schema, cross-reference/integrity validation, dependency index, bound-region deletion guard `409 region_referenced_by_bindings`, read-only `GET /api/models/{id}/geometry-bindings`, transactional create/membership(`replace`/`add`/`remove`)/delete/bounded-bulk APIs, Developer Mode 8th **Bindings** workspace editor (`GeometryBindingsPanel.tsx` / `geometryBindings.ts`), and 44-step closure validation implemented & accepted; see [GEOMETRY_BINDINGS.md](GEOMETRY_BINDINGS.md) and [ANAT_305D_PHASE_2_6_VALIDATION.md](../project/ANAT_305D_PHASE_2_6_VALIDATION.md).

---

## 1. Purpose and Architectural Boundaries

A **semantic region** represents a named conceptual part of a model (for example, `Right Hand -> Index Finger -> Nail`, or `Chassis Frame -> Left Actuator` for a non-human plugin). Semantic regions are **model-independent** and contain zero human-anatomy assumptions.

### Strict Separation of Concerns

| Concern | Milestone | Storage & Scope | Mutability |
|---|---|---|---|
| **Immutable Mesh Assets & Source Topology** | Phase 2.3 (`ANAT-301`, `ANAT-302A`–`302D`) | Draft-scoped content-addressed blobs + `assets.yaml`; canonical `(assetId, contentSha256, topologySchemaVersion, elementKind, elementId)` (`v:`, `e:`, `f:`) | Immutable per blob SHA-256 |
| **Interactive Geometry Selection** | Phase 2.4 (`ANAT-303A`–`303D`) | Frontend session-local `GeometrySelectionState` scoped to `(modelId, assetId, contentSha256, topologySchemaVersion)` | Ephemeral (cleared on reload/asset change) |
| **Semantic Region Hierarchy** | Phase 2.5 (`ANAT-304A`–`304D`, Complete & Closed) | Optional `semantic_regions.yaml` (`schemaVersion: "1.0"`) tracked per snapshot | Persistent conceptual hierarchy; transactional draft mutations via `DraftService.update_draft_files()` |
| **Semantic Geometry Bindings** | Phase 2.6 (`ANAT-305A`–`305D`, Complete & Closed) | Optional `geometry_bindings.yaml` (`schemaVersion: "1.0"`) linking `(modelId, regionId)` to immutable `(assetId, contentSha256, topologySchemaVersion, elementKind, elementId)` + Developer Mode **Bindings** workspace; see [GEOMETRY_BINDINGS.md](GEOMETRY_BINDINGS.md) & [ANAT_305D_PHASE_2_6_VALIDATION.md](../project/ANAT_305D_PHASE_2_6_VALIDATION.md) | Persistent schema, dependency guards, transactional create/membership/bulk/delete APIs & Developer Mode Binding Editor |
| **Dynamic Parameter Targets** | Phase 3.1 (`ANAT-306A`) | Optional `parameter_targets.yaml` (`schemaVersion: "1.0"`) linking `(modelId, parameterId)` to `(modelId, bindingId)` without modifying `semantic_regions.yaml`; see [PARAMETER_TARGETS.md](PARAMETER_TARGETS.md) | Persistent schema, compatibility validation, active deletion guards & read-only `GET /parameter-targets` (`ANAT-306B` mutations planned) |

**Hard Invariants:**
- `semantic_regions.yaml` **never** embeds mesh vertices, edges, faces, triangle indices, `assetId`, `selection`, or geometry binding lists. Unknown fields on both the document root and region records are rejected with `unknown_document_field` / `unknown_region_field`.
- Semantic regions **never** alter procedural geometry generation, `geometryConfigRevision`, `CompositionEngine` caches, or Sculpt Mode behavior.
- Existing models (including packaged `data/models/human/`) and historical draft snapshots without `semantic_regions.yaml` load identically as an empty region hierarchy (`has_document = False`, `regions = []`, `count = 0`) without creating files on disk or changing their `modelRevision`.

---

## 2. Document Schema (`schemaVersion: "1.0"`)

Optional file path: `<model_or_snapshot_dir>/semantic_regions.yaml`.

```yaml
schemaVersion: "1.0"
regions:
  - regionId: region_right_hand
    name: Right Hand
    parentRegionId: null
    description: Hand region
    order: 0
  - regionId: region_index_finger
    name: Index Finger
    parentRegionId: region_right_hand
    description: Index finger
    order: 0
  - regionId: region_index_finger_nail
    name: Nail
    parentRegionId: region_index_finger
    description: Fingernail
    order: 0
```

### Top-Level Fields (`ALLOWED_TOP_LEVEL_FIELDS`)

| Field | Type | Required | Rules |
|---|---|---|---|
| `schemaVersion` | `string` | Yes | Must be `"1.0"` (`SUPPORTED_SEMANTIC_REGION_SCHEMA_VERSIONS`). |
| `regions` | `list` | Yes | List of region record mappings (`0..512` entries). |

### Region Record Fields (`ALLOWED_REGION_FIELDS`)

| Field | Type | Required | Rules |
|---|---|---|---|
| `regionId` | `string` | Yes | Stable immutable canonical ID matching `^[a-z][a-z0-9_]{0,63}$`; max 64 chars; rejects reserved IDs (`null`, `none`, `true`, `false`, `__proto__`, `constructor`, `prototype`). Never derived from `name` and never auto-trimmed/repaired. |
| `name` | `string` | Yes | Non-empty, already-trimmed single-line plain text, max 100 chars; rejects NUL, ASCII control chars, and Unicode BiDi override/embedding characters. Display names **may repeat** (e.g., `"Nail"` under different fingers) because `regionId` is the sole canonical identity. |
| `parentRegionId` | `string \| null` | Optional (default `null`) | `null` for root regions, or an existing `regionId` in the same document (never a display name). Multi-root forests are allowed. |
| `description` | `string` | Optional (default `""`) | Plain text (newlines/tabs allowed), max 512 chars; rejects NUL, non-whitespace control chars, and BiDi overrides. |
| `order` | `integer` | Yes | Nonnegative integer `0..1_000_000`; strictly rejects booleans (`true`/`false`), floats, strings, and negatives. Must be unique among siblings sharing the same `parentRegionId` (including roots where `parentRegionId: null`). |

---

## 3. Hierarchy Validation, Bounds, and Deterministic Ordering

Implemented in `python_backend/schemas/semantic_region_schema.py` (pure Python 3.10+ stdlib, zero external dependencies).

### Safety Limits

| Limit | Constant | Value |
|---|---|---|
| Max region count per document | `MAX_SEMANTIC_REGIONS` | `512` |
| Max hierarchy depth | `MAX_SEMANTIC_REGION_DEPTH` | `16` levels (root depth `0` through `15`) |
| Max `regionId` length | `MAX_REGION_ID_LENGTH` | `64` |
| Max `name` length | `MAX_REGION_NAME_LENGTH` | `100` |
| Max `description` length | `MAX_REGION_DESCRIPTION_LENGTH` | `512` |
| Max sibling `order` value | `MAX_SIBLING_ORDER` | `1_000_000` |

### Iterative Graph Validation

`validate_semantic_region_hierarchy()` performs **strictly iterative** (zero recursion) validation so maliciously deep or cyclic inputs cannot trigger `RecursionError`:
1. Node count budget (`region_count_exceeded`).
2. Duplicate `regionId` detection (`duplicate_region_id`).
3. Self-parent rejection (`self_parent_region`).
4. Missing parent rejection (`missing_parent_region`).
5. Sibling `order` uniqueness per parent scope (`duplicate_sibling_order`).
6. Iterative 3-color parent-chain traversal for direct and transitive cycles (`region_hierarchy_cycle`).
7. Iterative depth calculation against `MAX_SEMANTIC_REGION_DEPTH` (`region_hierarchy_depth_exceeded`).

### Deterministic Ordering and YAML Round-Trip

- `SemanticRegionDocument.ordered_regions()` performs an iterative depth-first pre-order traversal sorting siblings under each parent by `(order, regionId)`.
- Reading or inspecting a model **never** rewrites `semantic_regions.yaml` on disk.
- `serialize_semantic_region_document()` and `dump_semantic_region_yaml()` re-validate the entire document and emit canonical YAML via `python_backend/core/serialization/yaml_loader.py` (`dump_yaml`), preserving exact round-trip stability while rejecting duplicate YAML mapping keys, tags, anchors, aliases, and tabs via `load_yaml_string()`.

### Diagnostic Codes

- Document-level: `invalid_document_type`, `unknown_document_field`, `missing_schema_version`, `unsupported_schema_version`, `missing_regions_field`, `invalid_regions_type`, `region_count_exceeded`
- Entry-level: `invalid_region_entry`, `unknown_region_field`, `invalid_region_id`, `invalid_region_name`, `invalid_region_description`, `invalid_parent_region_id`, `invalid_region_order`
- Hierarchy-level: `duplicate_region_id`, `self_parent_region`, `missing_parent_region`, `duplicate_sibling_order`, `region_hierarchy_cycle`, `region_hierarchy_depth_exceeded`

---

## 4. Model Loading, Snapshots, Revisions, and Catalog Isolation

- **Tracked Optional File:** `semantic_regions.yaml` is registered in `DraftStorage` (`TOP_LEVEL_TRACKED_YAML`, `OPTIONAL_TOP_LEVEL_YAML`) and `DraftService._OPTIONAL_TOP_LEVEL_YAML`.
  - When absent (e.g., packaged `human` or historical snapshots), `compute_model_revision()` produces the exact same SHA-256 digest as before ANAT-304A.
  - When present or modified in a snapshot, `modelRevision` advances deterministically.
  - `geometryConfigRevision` (`compute_geometry_config_revision()`) intentionally excludes `semantic_regions`, so procedural generation and `CompositionEngine` caches are unaffected.
- **Loader Confinement:** `load_model_definition()` loads optional `semantic_regions.yaml` via `_safe_child_file(..., reject_symlinks=is_draft_origin)`, rejecting path traversal and symlinks in user drafts.
- **Catalog & Validation Isolation:**
  - `ModelService.list_catalog()` catches `SemanticRegionValidationError` (subclass of `SchemaValidationError`), isolates only the invalid model in `errors` with `code: "invalid_model"` and `recoveryCode: "invalid_semantic_regions"`, and keeps packaged models and healthy sibling drafts completely unaffected.
  - `DraftValidationService.validate_model()` classifies `SemanticRegionValidationError` under `recovery.code = "invalid_semantic_regions"`, marks `stages.schema = "failed"`, and emits per-field structured diagnostics under `category = "semantic_regions"` with zero disk/cache mutation.

---

## 5. HTTP API Contracts (`ANAT-304A` & `ANAT-304B`)

### Read-Only Inspection: `GET /api/models/{model_id}/semantic-regions`

- **200 OK** (packaged or draft model, with or without `semantic_regions.yaml`):
  ```json
  {
    "modelId": "human",
    "modelVersion": "1.0.0",
    "modelRevision": "sha256:<64-hex>",
    "schemaVersion": "1.0",
    "regions": [],
    "count": 0
  }
  ```
- **400 Bad Request**: Invalid `model_id` syntax.
- **404 Not Found**: Unknown model.
- **422 Unprocessable Entity**: Model exists with an invalid `semantic_regions.yaml`; returns sanitized `error`, `code: "invalid_semantic_regions"`, and structured `diagnostics[]` with zero host filesystem path leakage.

### Transactional Mutations (Editable User-Defined Drafts Only — `ANAT-304B`)

Implemented in `python_backend/services/semantic_region_service.py` and wired through `DraftService.update_draft_files()` (`allow_noop=True`, `invalidate_geometry_caches=False`, `validate_geometry=False`). Every mutation requires `expectedModelRevision`, executes atomically inside the unified per-draft lock (`service_lock` → `draft_lock`), stages a single immutable snapshot via `CURRENT`, rolls back completely on any validation or I/O failure, advances `modelRevision`, and preserves `geometryConfigRevision`, `CompositionEngine` / metric-graph caches, imported mesh asset blobs, and asset topology identities.

1. **Create Region (`POST /api/models/{model_id}/semantic-regions` → `201 Created`):**
   - Accepts `{ expectedModelRevision, regionId, name, parentRegionId?, description?, order }` (or nested `{ expectedModelRevision, region: { ... } }`). Rejects unknown/embedded-geometry fields, duplicate `regionId` (`400 duplicate_region_id`), duplicate sibling order (`400 duplicate_sibling_order`), unknown parent (`400 invalid_request`), depth > 16 (`422 hierarchy_depth_exceeded`), and count > 512 (`422 invalid_semantic_regions`).
   - Creating the first region on a draft without `semantic_regions.yaml` creates the optional document transactionally.
2. **Update Region Metadata (`PATCH /api/models/{model_id}/semantic-regions/{region_id}` → `200 OK`):**
   - Accepts `{ expectedModelRevision, name?, description? }` (or nested `{ expectedModelRevision, changes: { name?, description? } }`).
   - `regionId`, `parentRegionId`, and `order` are immutable here and rejected with `400 invalid_request`.
   - Identical values return `noOp: true` with zero new snapshots, unchanged revisions, and zero cache eviction.
3. **Reparent Region (`POST /api/models/{model_id}/semantic-regions/{region_id}/reparent` → `200 OK`):**
   - Accepts `{ expectedModelRevision, parentRegionId: string | null, order?: int }`.
   - Preserves `regionId` and all attached descendants (never detaches children).
   - **Explicit Destination Sibling Order Policy:** If `order` is provided, it must not collide with any existing sibling under the destination parent (`400 duplicate_sibling_order`), and unrelated siblings are never shifted. If `order` is omitted and destination parent equals current parent, returns `noOp: true`. If `order` is omitted and destination parent differs, appends deterministically at `max(dest_sibling.order) + 1` (or `0` when empty) without reordering unrelated branches.
   - Rejects self-parenting and moving into any descendant (`422 hierarchy_cycle`) and subtree depth overflow (`422 hierarchy_depth_exceeded`).
4. **Reorder Complete Sibling Group (`POST /api/models/{model_id}/semantic-regions/reorder` → `200 OK`):**
   - Accepts `{ expectedModelRevision, parentRegionId: string | null, regionIds: string[] }`.
   - Requires the **complete**, duplicate-free list of sibling `regionId`s under `parentRegionId` (partial payloads, duplicates, foreign IDs, or unknown parents return `400 invalid_reorder_payload`).
   - Assigns contiguous deterministic integer orders `0..n-1` while leaving all other parent groups untouched. Returns `noOp: true` when already in that exact order.
5. **Conservative Leaf Deletion (`DELETE /api/models/{model_id}/semantic-regions/{region_id}` → `200 OK`):**
   - Accepts `{ expectedModelRevision }` in JSON body.
   - **Conservative Policy:** Only leaf regions may be deleted. Attempting to delete a non-leaf region is rejected with `409 region_has_children` (including `childRegionIds[]`) — no implicit cascade deletion.
   - Preserves all unrelated regions (and their existing sibling `order` values), mesh assets, parameters, and components.

### Structured Mutation Error Codes

| HTTP Status | Codes |
| :--- | :--- |
| `400 Bad Request` | `invalid_request`, `invalid_region_id`, `duplicate_region_id`, `invalid_region_name`, `duplicate_sibling_order`, `invalid_reorder_payload` |
| `403 Forbidden` | `model_not_editable`, `permission_denied` |
| `404 Not Found` | `model_not_found`, `region_not_found` |
| `409 Conflict` | `revision_conflict` (includes `currentModelRevision`), `region_has_children` (includes `childRegionIds`) |
| `422 Unprocessable Entity` | `invalid_semantic_regions`, `hierarchy_cycle`, `hierarchy_depth_exceeded` |
| `500 Internal Server Error` | `internal_error` (sanitized, zero host paths) |

---

## 6. Developer Mode Semantic Region Editor (`ANAT-304C`)

- **Seven-Workspace Navigation (`DeveloperWorkspaceState.ts`, `DeveloperWorkspace.tsx`):** Extends `DeveloperSectionId` with `'regions'` (`Overview`, `Mesh Assets`, `Components`, `Parameters`, `Configuration`, `Regions`, `Validation`) using WAI-ARIA `tablist`/`tab`/`tabpanel`, roving `tabIndex`, `Arrow`/`Home`/`End` navigation, hidden-panel focus safety (`transferFocusOutOfHiddenPanels()`), mounted-hidden panel preservation, persistent `<Viewport3D>`, and diagnostic jump routing (`semantic_regions` diagnostics → `developer-semantic-regions-panel`).
- **Typed API Client (`src/api/backendClient.ts`):** `fetchSemanticRegions()`, `createSemanticRegion()`, `updateSemanticRegion()`, `reparentSemanticRegion()`, `reorderSemanticRegions()`, `deleteSemanticRegion()`, and `SemanticRegionApiError` consuming the existing ANAT-304A/304B endpoints with zero invented routes.
- **Pure State & Accessible UI (`src/workspaces/developer/semanticRegions.ts`, `SemanticRegionsPanel.tsx`):**
  - Strictly iterative tree construction (`buildSemanticRegionTree()`) and flattening (`flattenVisibleRegionTree()`) preserving server sibling order `(order, regionId)`, `MAX_SEMANTIC_REGIONS = 512`, `MAX_SEMANTIC_REGION_DEPTH = 16`, stable React keys from `regionId`, WAI-ARIA `role="tree"` / `role="treeitem"` keyboard navigation, expand/collapse controls, and XSS-safe plain-text rendering.
  - **Create Root / Create Child:** Validates `regionId` syntax/reserved/duplicate, `name`, `description`, parent existence/depth, and sibling order uniqueness locally before explicit confirmation; never auto-generates `regionId`.
  - **Details Editor:** Displays immutable `regionId`, parent, order, and child count; edits `name` & `description` with Save/Discard, status pills (`Saved`/`Unsaved`/`Saving`/`Conflict`/`Error`/`Read-only`), and no-op handling.
  - **Safe Reparent (`Move Region`) & Sibling Reorder (`Move Up` / `Move Down`):** Filters out self, descendants, and depth-overflowing destinations; displays subtree-move explanation; sends complete sibling `regionIds[]` payloads preserving unrelated parent groups (no drag-and-drop).
  - **Conservative Leaf Deletion:** Disables deletion for non-leaf regions with explicit `region_has_children` explanation; requires explicit confirmation for leaf deletion and clears selected region on success.
  - **Conflict, Dirty-State & Async Safety:** HTTP `409 revision_conflict` preserves local edits, displays `currentModelRevision`, offers **Reload Latest**, and requires explicit retry. Unsaved create/edit input integrates into Developer Mode's dirty badge and model-switch warning. Deferred `isActive` GET loading aborts stale reads on hide/switch/unmount without canceling committed mutations; successful mutations synchronize `modelRevision` in `App.tsx` without altering `geometryConfigRevision`, procedural/imported previews, `GeometrySelectionState`, camera pose, or Sculpt Mode.
  - **Read-Only Models:** Packaged, published, deprecated, and broken models display read-only hierarchy/sanitized diagnostics with all mutation buttons disabled and zero mutation requests sent.

---

## 7. Known Limitations & Future Integration Path

- **No Drag-and-Drop:** Reparenting uses explicit destination selection and sibling ordering uses **Move Up / Move Down** controls.
- **No Cascade Deletion:** Non-leaf regions must have their children deleted or reparented explicitly before deletion.
- **No Geometry Bindings or Region Mesh Highlighting Yet (Phase 2.6):** Regions remain strictly conceptual; connecting `regionId`s to asset-scoped `(assetId, contentSha256, topologySchemaVersion, elementKind, elementId)` identities will live in a separate Phase 2.6 binding contract rather than mutating `semantic_regions.yaml` records.
- **Headless Manual Browser Gap:** Interactive DOM click/keyboard/focus flows in live Electron/browser windows were not manually executed in headless tests; pure state, SSR markup, and live HTTP client E2E are verified automatically.
