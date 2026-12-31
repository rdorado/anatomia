# Geometry Bindings Architecture (`geometry_bindings.yaml`)

> **Status:** **Phase 2.6 — Geometry Bindings (Complete & Closed)** through **ANAT-305A** (optional persistent `geometry_bindings.yaml` schema, strict canonical topology & semantic region validation, verified blob integrity checks, read-only dependency reporting, bound-region deletion guard, catalog isolation, and read-only `GET /api/models/{model_id}/geometry-bindings` inspection), **ANAT-305B** (transactional create, membership `replace`/`add`/`remove`, explicit delete, and bounded atomic bulk assignment for editable user-defined drafts via `DraftService.update_draft_files()`), **ANAT-305C** (Developer Mode 8th **Bindings** workspace destination, wired **Bindings** toolbar entry point, typed `backendClient.ts` helpers, pure `geometryBindings.ts` selection-to-binding validation & payload builders, and accessible `GeometryBindingsPanel.tsx` with explicit create/add/remove/replace/delete, bounded element-ID display, region deletion-guard visibility, and HTTP `409` conflict recovery), and **ANAT-305D** (connected 44-step live HTTP E2E, identity/membership/bulk/dependency/UI/security audit, full regression gate, and Phase 3 handoff in [ANAT_305D_PHASE_2_6_VALIDATION.md](../project/ANAT_305D_PHASE_2_6_VALIDATION.md)).
> Region mesh highlighting, automatic binding proposals, Phase 3.1 dynamic parameters, Phase 3.2 deformation operators, and Phase 3.3 non-destructive evaluation are intentionally not implemented yet.

---

## 1. Purpose and Architectural Boundaries

A **geometry binding** establishes a persistent, model-independent link between:

- a persistent semantic region identity: `(modelId, regionId)` (declared in `semantic_regions.yaml`)
- an immutable source mesh topology identity: `(assetId, contentSha256, topologySchemaVersion, elementKind, elementId)` (declared in `assets.yaml` and verified from draft-scoped SHA-256 blobs)

### Strict Separation of Concerns

| Concern | Milestone | Storage & Scope | Mutability |
|---|---|---|---|
| **Immutable Mesh Assets & Source Topology** | Phase 2.3 (`ANAT-301`, `ANAT-302A`–`302D`) | Draft-scoped blobs + `assets.yaml`; canonical `v:<idx>`, `e:<idx>`, `f:<idx>` | Immutable per blob SHA-256 |
| **Interactive Geometry Selection** | Phase 2.4 (`ANAT-303A`–`303D`) | Frontend session-local `GeometrySelectionState` | Ephemeral (never persisted) |
| **Semantic Region Hierarchy** | Phase 2.5 (`ANAT-304A`–`304D`) | Optional `semantic_regions.yaml` (`schemaVersion: "1.0"`) | Persistent conceptual tree (zero mesh IDs) |
| **Geometry Bindings** | Phase 2.6 (`ANAT-305A`–`305D`, Complete & Closed) | Optional `geometry_bindings.yaml` (`schemaVersion: "1.0"`) tracked per snapshot + Developer Mode **Bindings** workspace (`GeometryBindingsPanel.tsx`, `geometryBindings.ts`) | Persistent binding document; transactional draft create/membership/bulk/delete via `DraftService.update_draft_files()` & explicit Developer UI actions |

**Hard Invariants:**
- `semantic_regions.yaml` **never** embeds mesh element IDs, `assetId`, or binding records; semantic hierarchy remains completely independent of geometry membership.
- `geometry_bindings.yaml` **never** embeds raw vertex coordinates, derived render triangle indices, GPU buffer indices, deformation operators, parameter expressions, executable formulas, or external file paths. Unknown fields on both the document root and binding records are rejected (`unknown_document_field`, `unknown_binding_field`).
- Existing models (including packaged `data/models/human/`) and historical draft snapshots without `geometry_bindings.yaml` load cleanly as an empty binding set (`hasDocument: false`, `bindings: []`, `count: 0`) without creating files on disk or changing their `modelRevision`.

---

## 2. Document Schema & Binding Identity (`schemaVersion: "1.0"`)

Optional file path: `<model_or_snapshot_dir>/geometry_bindings.yaml`.

```yaml
schemaVersion: "1.0"
bindings:
  - bindingId: bind_right_hand_faces
    regionId: region_right_hand
    assetId: asset_sha256_0123456789abcdef01234567
    contentSha256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
    topologySchemaVersion: "1.0"
    elementKind: face
    elementIds:
      - f:0
      - f:1
```

### Top-Level Fields (`ALLOWED_TOP_LEVEL_FIELDS`)

| Field | Type | Required | Rules |
|---|---|---|---|
| `schemaVersion` | `string` | Yes | Must be `"1.0"` (`SUPPORTED_GEOMETRY_BINDING_SCHEMA_VERSIONS`). |
| `bindings` | `list` | Yes | List of binding record mappings (`0..512` entries). |

### Binding Record Fields (`ALLOWED_BINDING_FIELDS`)

| Field | Type | Required | Rules |
|---|---|---|---|
| `bindingId` | `string` | Yes | Stable immutable canonical ID matching `^[a-z][a-z0-9_]{0,63}$`; max 64 chars; rejects reserved IDs (`null`, `none`, `true`, `false`, `__proto__`, `constructor`, `prototype`); unique within document. Independent of region display names. |
| `regionId` | `string` | Yes | Canonical region identifier (`^[a-z][a-z0-9_]{0,63}$`) that must exist in the same model's `semantic_regions.yaml`. |
| `assetId` | `string` | Yes | Content-derived immutable asset identifier (`^asset_sha256_[0-9a-f]{24}$`) registered in the same model's `assets.yaml` and matching `derive_asset_id(contentSha256)`. |
| `contentSha256` | `string` | Yes | 64-character lowercase hex SHA-256 matching the registered asset's `contentSha256`. |
| `topologySchemaVersion` | `string` | Yes | Must equal `"1.0"` (`TOPOLOGY_SCHEMA_VERSION`). |
| `elementKind` | `string` | Yes | Strictly one of `"vertex"`, `"edge"`, or `"face"`. |
| `elementIds` | `list[string]` | Yes | Non-empty list (`1..10,000`) of unique canonical source element IDs matching `v:<0\|[1-9][0-9]*>`, `e:<0\|[1-9][0-9]*>`, or `f:<0\|[1-9][0-9]*>` for `elementKind`. Stored and serialized in ascending numeric index order (`v:0`, `v:2`, `v:10`). |

### Binding Semantics, Overlap Policy, and Duplicates

- **Cardinality:** One binding targets exactly one semantic region, references exactly one immutable asset, and contains one `elementKind`. A region may have multiple bindings (e.g., separate vertex, edge, and face bindings, or bindings referencing multiple assets).
- **Cross-Region Overlap Policy (Allowed):** Overlapping or identical `elementIds` across **different** semantic regions are explicitly permitted because anatomical and conceptual regions frequently share boundary vertices, seam edges, or nested sub-surfaces.
- **Exact Duplicate Policy (Rejected):** Two binding records within the same document sharing the exact same `(regionId, assetId, contentSha256, topologySchemaVersion, elementKind, canonical_sorted_elementIds)` are rejected with `duplicate_binding_record` and are **never** silently merged.
- **Intra-Binding Duplicates (Rejected):** Repeated element IDs within one binding's `elementIds` list are rejected with `duplicate_element_id`.
- **Canonical Ordering & Serialization:** `GeometryBindingDocument.ordered_bindings()` orders records deterministically by `(regionId, assetId, elementKind, bindingId)`, and `dump_geometry_binding_yaml()` re-validates and emits canonical sorted YAML via `core/serialization/yaml_loader.py` (which rejects duplicate YAML mapping keys, tags, anchors, aliases, and tabs). Read/inspect calls never rewrite files on disk.

---

## 3. Asset Integrity & Authoritative Topology Validation

Implemented in `python_backend/schemas/geometry_binding_schema.py` (pure schema/identity/bounds validation) and `python_backend/services/geometry_binding_service.py` (cross-reference, blob integrity, topology bounds, and dependency index).

For every binding in `geometry_bindings.yaml`:
1. **Region check:** Verifies `regionId` exists in the same model's `semantic_regions.yaml` (`missing_region_reference`).
2. **Asset manifest check:** Resolves `assetId` strictly through the same model's `assets.yaml` (`missing_asset_reference`) and verifies `contentSha256` match (`asset_identity_mismatch` / `asset_hash_mismatch`) and supported format (`"obj"`). Never resolves foreign drafts or arbitrary filesystem paths.
3. **Confined blob verification:** Reads immutable bytes via `DraftStorage.read_verified_draft_blob()` / `read_verified_blob_under_root()`, rejecting symlinks/escapes (`PathEscapeError`) and missing/wrong-length/hash-mismatched blobs (`AssetIntegrityError`, fail-closed without automatic repair).
4. **Authoritative topology bounds:** Invokes ANAT-302A `inspect_obj_topology()` (backed by the ANAT-301 safe OBJ parser, never following `mtllib`/`usemtl`) to obtain authoritative source `(vertex_count, edge_count, face_count)` counts. Client-supplied or forged `assets.yaml` metadata counts are **never** trusted.
5. **Bounded invocation-local validation cache:** Multiple bindings referencing the same `assetId` reuse the counts computed during the same validation call (capped at `MAX_VALIDATED_ASSETS_PER_MODEL = 32` distinct assets). No shared or persistent cache (`CompositionEngine`, `_GRAPH_CACHE`) is ever populated.
6. **Strict element ID bounds:** Rejects negative IDs, leading zeros (`v:01`, `v:00`), wrong kind prefixes, derived render triangle indices (`t:0`, `tri:0`), GPU buffer indices (`gpu:0`, bare integers), and out-of-bounds indices (`index >= authoritative_count` → `element_index_out_of_bounds`). No implicit remapping across changed assets.

---

## 4. Resource & Complexity Limits

All validation is **strictly iterative** (zero recursion) and bounded by documented constants in `python_backend/schemas/geometry_binding_schema.py`:

| Limit | Constant | Value | Diagnostic Code |
|---|---|---|---|
| Max serialized document bytes (checked before YAML parse) | `MAX_GEOMETRY_BINDINGS_FILE_BYTES` | `2 MiB` (`2,097,152`) | `binding_document_size_exceeded` |
| Max bindings per model | `MAX_GEOMETRY_BINDINGS` | `512` | `binding_count_exceeded` |
| Max element IDs per binding | `MAX_ELEMENT_IDS_PER_BINDING` | `10,000` | `binding_element_count_exceeded` |
| Max total element references per model | `MAX_TOTAL_ELEMENT_REFERENCES` | `100,000` | `total_element_references_exceeded` |
| Max distinct assets validated per model | `MAX_VALIDATED_ASSETS_PER_MODEL` | `32` | `validated_asset_limit_exceeded` |
| Max `bindingId` length | `MAX_BINDING_ID_LENGTH` | `64` | `invalid_binding_id` |
| API pagination default / max `limit` | `DEFAULT_BINDING_PAGE_LIMIT` / `MAX_BINDING_PAGE_LIMIT` | `100` / `512` | `invalid_request` (`400`) |

All existing ANAT-301 `ObjParserLimits` and ANAT-302A `MeshTopologyLimits` remain unconditionally enforced when inspecting referenced OBJ assets.

---

## 5. Dependency Contracts & Deletion Guards

Because ANAT-305A introduces no parameter-to-geometry references, `ParameterDependencyService` remains cleanly focused on parameter definitions and parameter deletion safety. Instead, `python_backend/services/geometry_binding_service.py` provides a dedicated, strictly read-only **Geometry Binding Dependency Index**:

- **`build_geometry_binding_dependency_index(model)`:**
  - `summary`: `totalBindings`, `totalElementReferences`, `boundRegionCount`, `boundAssetCount`, `countsByKind` (`vertex`/`edge`/`face`), `protectedRegionIds`, `protectedAssetIds`.
  - `byRegion[regionId]`: `bindingIds`, `assetIds`, `bindingCount`, `elementCounts`, `deletable: false`, `blockingReason: "region_referenced_by_bindings"`.
  - `byAsset[assetId]`: `bindingIds`, `regionIds`, `bindingCount`, `elementCounts`, `deletable: false`, `blockingReason: "asset_referenced_by_bindings"`.
  - `byBinding[bindingId]`: `regionId`, `assetId`, `contentSha256`, `topologySchemaVersion`, `elementKind`, `elementCount`.
- **Deletion Guards:**
  - `inspect_region_binding_dependencies(model, region_id)` is already enforced inside `DraftService.delete_draft_semantic_region()`: attempting to delete a leaf semantic region referenced by any geometry binding is rejected with HTTP `409 Conflict` (`code: "region_referenced_by_bindings"`, `bindingIds: [...]`) until the bindings are explicitly resolved.
  - `inspect_asset_binding_dependencies(model, asset_id)` provides the matching read-only guard contract for future asset deletion workflows (not implemented in ANAT-305A).

---

## 6. Model Loading, Snapshots, Cloning, Revisions & Cache Invariance

- **Tracked Optional File:** `geometry_bindings.yaml` is registered in `DraftStorage.TOP_LEVEL_TRACKED_YAML` and `OPTIONAL_TOP_LEVEL_YAML`.
  - When absent (packaged `human` and historical snapshots), `compute_model_revision()` produces the **exact same SHA-256** as before ANAT-305A.
  - When present or modified in a snapshot, `modelRevision` advances deterministically.
- **Geometry & Cache Invariance:** `compute_geometry_config_revision()` intentionally excludes `geometry_bindings`. At Phase 2.6 binding authoring stage, geometry bindings are persistent authoring metadata and do **not** alter `geometryConfigRevision`, procedural geometry generation, `CompositionEngine` caches, metric-graph caches, immutable OBJ blobs, canonical topology IDs, or session-local `GeometrySelectionState`. *(Future deformation operators that alter rendered geometry from bindings will define separate geometry-affecting revision rules.)*
- **Draft Cloning (`DraftService.create_draft_from_model`):** Cloning a draft with `assets.yaml` and/or `geometry_bindings.yaml` verifies and copies committed blobs into the staged draft's `assets/blobs/sha256/...` store alongside the YAML manifests and runs complete pre-commit validation before atomic promotion. Cloning packaged models without assets/bindings remains unchanged.
- **Catalog & Validation Isolation:**
  - Invalid `geometry_bindings.yaml` isolates only the affected draft in `GET /api/models` `errors` (`recoveryCode: "invalid_geometry_bindings"`) and `GET /api/models/{id}/validate` (`category: "geometry_bindings"`, `stages.schema: "failed"`, `autoRepaired: false`), keeping packaged `human` and healthy sibling drafts completely unaffected.
  - Missing or tampered committed blobs referenced by bindings fail closed with `AssetIntegrityError` (`recoveryCode: "asset_integrity_error"`, HTTP `500` on read, never auto-repaired).

---

## 7. Read-Only HTTP API (`GET /api/models/{model_id}/geometry-bindings`)

Strictly read-only endpoint performing zero disk writes, zero snapshot changes, and zero shared cache mutations.

### Query Parameters

| Parameter | Type | Default | Description |
|---|---|---|---|
| `summaryOnly` | boolean | `false` | When `true`, omits `elementIds[]` arrays and returns `elementCount` per binding alongside full `dependencies`. |
| `offset` | int (`>= 0`) | `0` | Pagination offset over the deterministic ordered/filtered binding list. |
| `limit` | int (`1..512`) | `100` | Maximum bindings returned per page. |
| `regionId` | string | — | Filter bindings targeting a specific canonical `regionId`. |
| `assetId` | string | — | Filter bindings referencing a specific canonical `assetId`. |
| `elementKind` | string | — | Filter by `vertex`, `edge`, or `face`. |

### Response Codes

- `200 OK`: `{ modelId, draftId?, modelVersion, modelRevision, geometryConfigRevision, schemaVersion, hasDocument, bindings, count, totalCount, filteredCount, pagination, dependencies, validation }`
- `400 Bad Request`: Invalid `model_id` or query parameter (`code: "invalid_request"`)
- `403 Forbidden`: Filesystem permission error
- `404 Not Found`: Unknown model
- `422 Unprocessable Entity`: Invalid `geometry_bindings.yaml` (`code: "invalid_geometry_bindings"`, sanitized `diagnostics[]` with zero host path leakage)
- `500 Internal Server Error`: Tampered or missing referenced asset blob (`code: "asset_integrity_error"`)

---

## 8. Transactional Mutation APIs (`ANAT-305B`)

Implemented in `python_backend/services/geometry_binding_mutations.py`, `DraftService`, and `APIRouter`. All mutations operate strictly on editable user-defined drafts, require `expectedModelRevision`, and commit atomically through `DraftService.update_draft_files(..., invalidate_geometry_caches=False, validate_geometry=False)` (single immutable snapshot per actual change; zero snapshots on no-op; `geometryConfigRevision`, procedural caches, OBJ asset bytes, topology IDs, and session-local `GeometrySelectionState` preserved).

### Endpoints

| Method | Path | Purpose | Status |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/models/{model_id}/geometry-bindings` | Create a new binding (creates initial `geometry_bindings.yaml` if absent; never auto-generates `bindingId`). Accepts flat fields or nested `binding` object. | `201 Created` |
| `PATCH` | `/api/models/{model_id}/geometry-bindings/{binding_id}` | Update `elementIds` membership using explicit `operation`: `"replace"`, `"add"`, or `"remove"`. Rejects immutable identity fields (`bindingId`, `regionId`, `assetId`, `contentSha256`, `topologySchemaVersion`, `elementKind`). | `200 OK` |
| `DELETE` | `/api/models/{model_id}/geometry-bindings/{binding_id}` | Explicitly delete one binding by `bindingId` (zero cascade; never deletes semantic regions or OBJ blobs). Updates dependency guards immediately so previously bound regions become deletable once unbound. | `200 OK` |
| `POST` | `/api/models/{model_id}/geometry-bindings/bulk` | Atomically apply a bounded list (`1..64`) of `create`, `replace`, `add`, `remove`, and `delete` operations in a single snapshot (all-or-nothing; zero partial success). | `200 OK` |

### Membership Operation Semantics (`PATCH` & Bulk)

- **`replace`:** Replaces `elementIds` with the canonical sorted incoming list. Empty `[]` rejected with `400 empty_binding_not_allowed`. Identical resulting set returns `200 OK` with `noOp: true` and zero new snapshots.
- **`add`:** Unions incoming validated in-bounds `elementIds` with existing IDs and sorts canonically. Adding already-present IDs returns `200 OK` with `noOp: true` and zero new snapshots.
- **`remove`:** Subtracts incoming validated in-bounds `elementIds` from existing IDs. Removing absent (valid in-bounds) IDs returns `200 OK` with `noOp: true` and zero new snapshots. Removing the final element(s) is rejected with `400 empty_binding_not_allowed` (never auto-deletes an empty binding).
- **Immutable Identity:** To change `regionId`, `assetId`, `contentSha256`, `topologySchemaVersion`, or `elementKind`, delete the old binding and create a new one.

### Bulk Transaction Limits & Conflict Rules

- `MAX_BULK_BINDING_OPERATIONS = 64` operations per request; cumulative incoming element references capped at `MAX_TOTAL_ELEMENT_REFERENCES = 100,000`.
- Targeting the same `bindingId` in more than one operation within a single bulk request is rejected (`400 invalid_bulk_operation`).
- All operations execute against one copied document sharing one invocation-local asset-counts cache; any invalid operation or final-state error rolls back completely before disk staging. If every operation in a bulk batch is a no-op, returns `noOp: true` with zero new snapshots.

### Mutation Error Codes

- `400 Bad Request`: `invalid_request`, `invalid_binding_id`, `duplicate_binding_id`, `duplicate_binding_record`, `invalid_element_id`, `empty_binding_not_allowed`, `invalid_bulk_operation`
- `403 Forbidden`: `model_not_editable` (packaged/published/deprecated), `permission_denied`
- `404 Not Found`: `model_not_found`, `binding_not_found`
- `409 Conflict`: `revision_conflict` (includes `currentModelRevision`, `currentGeometryConfigRevision`, `currentMetadata`)
- `422 Unprocessable Entity`: `invalid_geometry_bindings`, `missing_region_reference`, `missing_asset_reference`, `asset_hash_mismatch`, `topology_schema_mismatch`, `element_out_of_bounds`
- `500 Internal Server Error`: `asset_integrity_error` (tampered/missing blob), sanitized `internal_error` (I/O rollback)

---

## 9. Developer Mode Geometry Binding Editor (`ANAT-305C`)

Implemented strictly on the frontend in `src/api/backendClient.ts`, `src/workspaces/developer/geometryBindings.ts`, `src/workspaces/developer/GeometryBindingsPanel.tsx`, `src/workspaces/developer/DeveloperWorkspaceState.ts`, `src/workspaces/developer/draftLifecycle.ts`, `src/workspaces/developer/DeveloperToolbar.tsx`, `src/workspaces/developer/DeveloperWorkspace.tsx`, and `src/App.tsx`:

- **8th Workspace Destination & Toolbar Entry:** Extends `DeveloperSectionId` with `'bindings'` (`Overview`, `Mesh Assets`, `Components`, `Parameters`, `Configuration`, `Regions`, `Bindings`, `Validation`), maps `geometry_bindings` validation diagnostics to `developer-geometry-bindings-panel`, and wires the `DeveloperToolbar` **Bindings** button to open the workspace (keeping the 3 remaining unimplemented planned tools — `Regions`, `Parameters`, `Deformers` — disabled).
- **Typed API Client (`src/api/backendClient.ts`):** `fetchGeometryBindings()`, `createGeometryBinding()`, `updateGeometryBinding()`, `deleteGeometryBinding()`, `bulkUpdateGeometryBindings()`, and `GeometryBindingApiError` consume the exact ANAT-305A/305B endpoints with zero new backend routes.
- **Strict Selection-to-Binding Scope Validation (`validateSelectionForBindingAssignment()`):** Enforces Developer Mode, editable draft status, existing target `regionId`, registered `assetId`, active non-disposed non-partial imported OBJ preview (`previewSource === 'imported'`), matching `GeometrySelectionScope` (`modelId`, `assetId`, `contentSha256`, `topologySchemaVersion === "1.0"`, verified source counts), non-empty canonical selection for the chosen `elementKind`, and canonical `v:`/`e:`/`f:` bounds before enabling Create/Add/Remove/Replace.
- **Explicit Authoring & Bounded Display:** Requires user-specified immutable `bindingId` (never auto-generated), supports explicit **Create Binding**, **Add Selected**, **Remove Selected** (blocking final-element removal with `empty_binding_not_allowed` instead of auto-deleting), **Replace With Selection** (inline confirmation), and **Delete Binding** (inline confirmation, zero cascade), bounds DOM element-ID chips to `MAX_DISPLAYED_ELEMENT_IDS = 24` with `+N more` counts, and surfaces live `byRegion` deletion-guard status.
- **Non-Persistence of Selection, Conflict & Async Isolation:** Session-local `GeometrySelectionState` is never persisted to `localStorage`/`IndexedDB` and picking viewport elements never marks the draft dirty (only pending authoring intent / confirmations / unresolved HTTP `409` conflicts report dirty). HTTP `409 revision_conflict` displays `currentModelRevision`, preserves pending intent and selection, and requires explicit **Reload Latest** before retry. Hidden panels defer read-only GETs (`isActive` gate), abort in-flight GETs on hide without canceling explicit mutations, and commit deduplication cache keys strictly on success. `handleSyncDraftRevisionForBindings()` updates `modelRevision` in place without clearing imported previews, `GeometrySelectionState`, camera pose, or Sculpt Mode state.

---

## 10. Future Integration & Known Limitations

- **Closure & Next Planned Phases:** Phase 2.6 (**Geometry Bindings**) is formally closed in [ANAT_305D_PHASE_2_6_VALIDATION.md](../project/ANAT_305D_PHASE_2_6_VALIDATION.md). Upcoming phases preserve original roadmap numbering: **Phase 3.1 — Dynamic Parameters**, **Phase 3.2 — Deformation Operators**, and **Phase 3.3 — Non-destructive Evaluation**.
- **Binding Deletion Guard (`ANAT-306A`):** Both `DELETE /api/models/{id}/geometry-bindings/{bindingId}` and bulk `delete` check `inspect_binding_target_dependencies()`: attempting to delete a binding referenced by any enabled parameter target in `parameter_targets.yaml` is rejected with HTTP `409 Conflict` (`code: "binding_referenced_by_targets"`, `targetIds: [...]`); see [PARAMETER_TARGETS.md](PARAMETER_TARGETS.md).
- **Known Limitations (`ANAT-305A`–`ANAT-305D`):**
  - No viewport region-mesh highlighting, automatic binding proposals, deformation operators, asset deletion, or parameter-to-geometry bindings exist yet.
  - Only Wavefront OBJ (`format: "obj"`) assets with `topologySchemaVersion: "1.0"` and complete (non-partial) imported previews are bindable.
  - Bindings carry no automatic remapping if an OBJ asset is modified and re-imported under a new SHA-256 identity.
  - Bulk operations are exposed via typed client (`bulkUpdateGeometryBindings()`) and pure batch validator (`validateBulkBindingOperations()`) with live HTTP E2E coverage, while the panel intentionally focuses on explicit single-binding actions.
  - Live interactive browser/Electron DOM click, focus, and WebGL rendering checks remain **NOT VERIFIED** in headless automated runs.
