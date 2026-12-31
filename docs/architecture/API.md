# API, IPC & Environment Reference

All HTTP endpoints are served by `python_backend/server.py` (`ThreadingHTTPServer`, `127.0.0.1:<port>`). In web mode (`server.ts`), Express proxies `/api/*` transparently to the Python server.

- **Body size limit:** `2 MiB` (`MAX_BODY_BYTES = 2 * 1024 * 1024`) for standard JSON routes; `10 MiB` raw (`MAX_ASSET_UPLOAD_BYTES`) / `14 MiB` JSON base64 (`MAX_ASSET_JSON_BODY_BYTES`) for `POST /api/models/{id}/assets/import` enforced via `Content-Length` before buffering.
- **CORS:** Allows requests without `Origin`, `Origin: null` (packaged Electron `file://`), and `http(s)://(localhost|127.0.0.1)(:<port>)?`; allows `Content-Type, X-Expected-Model-Revision, X-Asset-Format, X-Original-Filename`.
- **Caching header:** `Cache-Control: no-store`.
- **ID validation:** `model_id` matches `^[a-zA-Z0-9_-]{1,64}$`; `preset_id` matches `^[a-zA-Z0-9_-]{1,80}$`; `parameter_id` matches `^[A-Za-z_][A-Za-z0-9_]{0,63}$`.
- **Error mapping (`python_backend/api/router.py`):**
  - `GET` schema/YAML/expression/draft-storage errors, and `POST /api/models/{id}/configuration/preview` or `PATCH /api/models/{id}/configuration` blocking Tier C geometry validation errors (`geometry_validation_failed`) → `422 Unprocessable Entity`
  - `GET` / `POST` / `PATCH` / `DELETE` read-only model (`read_only_model`) or filesystem permission errors → `403 Forbidden`
  - `POST` / `PATCH` / `DELETE` validation/attachment/value/schema/YAML/expression/plugin/draft-storage errors → `400 Bad Request`
  - Duplicate draft/model/parameter identifier collision, optimistic concurrency conflict, or deletion safety/dependency block → `409 Conflict`
  - Missing model/parameter/preset/endpoint → `404 Not Found`
  - Invalid `Content-Length` / invalid JSON / non-object JSON → `400 Bad Request`
  - Body > 2 MiB → `413 Request Entity Too Large`
  - Draft filesystem write failure / unhandled exception → `500 Internal Server Error`

## Primary Model Endpoints (`/api/models/*`)

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Health check: `{ status, engine: "python", pythonVersion, presetsFile, models }` |
| `GET` | `/api/models` | List discovered YAML model catalog: `{ models: ModelSummary[], errors: ModelCatalogError[] }`. Supports optional `?status=published\|draft\|deprecated` and `?publishedOnly=true\|1\|yes` (invalid `status` returns `400`). |
| `GET` | `/api/models/{id}` | Full `ModelDetail`: summary + `categories`, `parameters`, `components`, `materials`, `presets`, and plugin-declared `configurationSchema` |
| `GET` | `/api/models/{id}/validate` | Strictly read-only complete draft/model validation & recovery diagnostics (`?includeGeometry=true\|false`, default `true`): returns `status` (`valid` \| `valid_with_warnings` \| `invalid` \| `validation_failed`), `readiness` (`readyToSave`, `saveStatus`, `publishingEvaluated: false`), categorized `diagnostics`/`errors`/`warnings`/`info`, `stages`, `summary`, and optional non-destructive `recovery` info |
| `POST` | `/api/models/{id}/assets/import` | Validate and transactionally import a bounded Wavefront OBJ binary mesh asset (`application/octet-stream` / `text/plain` `<= 10 MiB` or JSON base64 `<= 14 MiB`) into an editable draft's content-addressed blob store (`201 Created` or `200 OK` no-op duplicate; see [MESH_ASSET_STORAGE.md](MESH_ASSET_STORAGE.md)) |
| `GET` | `/api/models/{id}/assets` | List committed mesh assets declared in the model's active `CURRENT` snapshot (`assets: []` for models without imported assets) |
| `GET` | `/api/models/{id}/assets/{assetId}` | Retrieve SHA-256 integrity-verified metadata (`?includeContent=true` includes `contentBase64`) for a committed mesh asset (`404` for other drafts, `500 asset_integrity_error` on corruption without auto-repair) |
| `GET` | `/api/models/{id}/assets/{assetId}/content` | Download verified raw bytes (`application/octet-stream`, `X-Content-Type-Options: nosniff`, safe `<assetId>.obj` disposition) for a committed mesh asset (consumed by `fetchDraftMeshAssetContent()` for read-only imported OBJ visualization in `ANAT-302C`) |
| `GET` | `/api/models/{id}/assets/{assetId}/topology` | Strictly read-only source topology inspection (`topologySchemaVersion: "1.0"`, stable `(assetId, topologySchemaVersion, elementKind, elementId)` `v:*`/`e:*`/`f:*` IDs scoped to `immutable_asset_content`, canonical edges, adjacency, `fan_ordered` triangulation provenance, iterative diagnostics, and bounded pagination via `?summaryOnly=&includeAdjacency=&includeTriangles=&offset=&limit=&elementKind=`; consumed in Developer Mode via `backendClient.ts` helpers `importDraftMeshAsset`, `listDraftMeshAssets`, `fetchDraftMeshAssetMetadata`, `fetchDraftMeshAssetTopologySummary`, `fetchDraftMeshAssetTopologyPage`, and `fetchDraftMeshAssetContent` with `MeshAssetApiError`; Phase 2.3 closure evidence in [MESH_ASSET_STORAGE.md](MESH_ASSET_STORAGE.md) & [ANAT_302D_PHASE_2_3_VALIDATION.md](../project/ANAT_302D_PHASE_2_3_VALIDATION.md)) |
| `GET` | `/api/models/{id}/parameters` | `{ modelId, modelVersion, categories, parameters, defaults }` |
| `GET` | `/api/models/{id}/components` | `{ modelId, modelVersion, components }` |
| `GET` | `/api/models/{id}/capabilities` | `{ modelId, modelVersion, capabilities, resolutions, modes }` |
| `GET` | `/api/models/{id}/semantic-regions` | Strictly read-only validated semantic region hierarchy (`schemaVersion: "1.0"`, deterministic depth-first sibling order, empty list when optional `semantic_regions.yaml` is absent; `422 invalid_semantic_regions` with sanitized diagnostics when invalid; zero mutation; consumed via `fetchSemanticRegions()` in `backendClient.ts`; Phase 2.5 closure evidence in [SEMANTIC_REGIONS.md](SEMANTIC_REGIONS.md) & [ANAT_304D_PHASE_2_5_VALIDATION.md](../project/ANAT_304D_PHASE_2_5_VALIDATION.md)) |
| `POST` | `/api/models/{id}/semantic-regions` | Transactionally create a semantic region on an editable draft (`201 Created`, creates initial `semantic_regions.yaml` if absent; requires `expectedModelRevision`; `400`/`403 model_not_editable`/`404 model_not_found`/`409 revision_conflict`/`422`; client: `createSemanticRegion()`) |
| `PATCH` | `/api/models/{id}/semantic-regions/{regionId}` | Transactionally update editable region metadata (`name`, `description`) preserving immutable `regionId`, parent, and order (`200 OK`, `noOp: true` on unchanged metadata; requires `expectedModelRevision`; client: `updateSemanticRegion()`) |
| `POST` | `/api/models/{id}/semantic-regions/{regionId}/reparent` | Transactionally move a region and its intact subtree to another parent or root `null` with cycle/depth validation and deterministic append/non-colliding destination order policy (`200 OK`, `noOp` supported; `422 hierarchy_cycle` / `hierarchy_depth_exceeded`; client: `reparentSemanticRegion()`) |
| `POST` | `/api/models/{id}/semantic-regions/reorder` | Transactionally reorder one complete sibling group (`parentRegionId`, `regionIds[]`) assigning deterministic `0..n-1` orders while preserving unrelated groups (`200 OK`, `noOp` supported; `400 invalid_reorder_payload` on partial/duplicate/foreign lists; client: `reorderSemanticRegions()`) |
| `DELETE` | `/api/models/{id}/semantic-regions/{regionId}` | Conservatively and transactionally delete a leaf semantic region (`200 OK`; rejects non-leaf regions with `409 region_has_children` + `childRegionIds[]` and bound regions with `409 region_referenced_by_bindings` + `bindingIds[]`; zero cascade deletion; requires `expectedModelRevision` in JSON body; client: `deleteSemanticRegion()`) |
| `GET` | `/api/models/{id}/geometry-bindings` | Strictly read-only validated geometry bindings (`schemaVersion: "1.0"`) and dependency index (`byRegion`, `byAsset`, `byBinding`, `summary`) linking `(modelId, regionId)` to verified immutable `(assetId, contentSha256, topologySchemaVersion, elementKind, elementIds[])`; supports `?summaryOnly=&offset=&limit=&regionId=&assetId=&elementKind=`; empty list when optional `geometry_bindings.yaml` is absent; `422 invalid_geometry_bindings` with sanitized diagnostics on invalid references/schema; `500 asset_integrity_error` on tampered/missing blob; zero disk/cache mutation (client: `fetchGeometryBindings()`; Phase 2.6 closure evidence in [GEOMETRY_BINDINGS.md](GEOMETRY_BINDINGS.md) & [ANAT_305D_PHASE_2_6_VALIDATION.md](../project/ANAT_305D_PHASE_2_6_VALIDATION.md)) |
| `POST` | `/api/models/{id}/geometry-bindings` | Transactionally create a geometry binding on an editable draft (`201 Created`, creates initial `geometry_bindings.yaml` if absent; never auto-generates `bindingId`; requires `expectedModelRevision`; preserves `geometryConfigRevision` & procedural caches; `400`/`403 model_not_editable`/`404 model_not_found`/`409 revision_conflict`/`422`/`500`; client: `createGeometryBinding()`) |
| `PATCH` | `/api/models/{id}/geometry-bindings/{bindingId}` | Transactionally update `elementIds` membership (`operation`: `"replace"`, `"add"`, `"remove"`) on an existing draft binding while enforcing immutable identity (`200 OK`; `noOp: true` with zero snapshots on add-existing/remove-absent/identical replace; rejects empty/final-element removal with `400 empty_binding_not_allowed`; requires `expectedModelRevision`; client: `updateGeometryBinding()`) |
| `DELETE` | `/api/models/{id}/geometry-bindings/{bindingId}` | Explicitly and transactionally delete one geometry binding by `bindingId` (`200 OK`; zero cascade—preserves semantic regions & OBJ blobs; updates dependency guards immediately; rejects bindings referenced by enabled parameter targets with `409 binding_referenced_by_targets` + `targetIds[]`; requires `expectedModelRevision` in JSON body; `404 binding_not_found` on unknown ID; client: `deleteGeometryBinding()`) |
| `POST` | `/api/models/{id}/geometry-bindings/bulk` | Atomically apply a bounded batch (`1..64` operations: `create`, `replace`, `add`, `remove`, `delete`) in one immutable snapshot (`200 OK`; all-or-nothing rollback on any error; rejects conflicting duplicate `bindingId` targets in one batch with `400 invalid_bulk_operation` and deletes targeting parameter-bound bindings with `409 binding_referenced_by_targets`; `noOp: true` with zero snapshots if no operation changes state; requires `expectedModelRevision`; client: `bulkUpdateGeometryBindings()`) |
| `GET` | `/api/models/{id}/parameter-targets` | Strictly read-only validated parameter-to-binding targets (`schemaVersion: "1.0"`) and active dependency index (`byParameter`, `byBinding`, `byTarget`, `summary`) linking `(modelId, parameterId)` to `(modelId, bindingId)` (`mappingType: "deformation_input"`); supports `?summaryOnly=&offset=&limit=&parameterId=&bindingId=&mappingType=&enabled=`; empty list when optional `parameter_targets.yaml` is absent; `422 invalid_parameter_targets` / `invalid_geometry_bindings` with sanitized diagnostics; `500 asset_integrity_error` on tampered/missing blob; zero disk/cache mutation; no mutation routes yet (see [PARAMETER_TARGETS.md](PARAMETER_TARGETS.md)) |
| `GET` | `/api/models/{id}/presets` | Built-in YAML presets + custom user presets for `{id}`: `{ presets }` |
| `POST` | `/api/models/{id}/drafts` | Clone existing packaged or draft model into an independent user draft (`201 Created`) |
| `PATCH` | `/api/models/{id}/metadata` | Atomically update editable draft metadata (`name`, `description`, `tags`) with optimistic concurrency (`expectedRevision`) |
| `GET` | `/api/models/{id}/parameters/{parameterId}/dependencies` | Read-only dependency analysis and deletion-safety report for a parameter (expressions, definitions, visibility rules, built-in & user presets, components) |
| `POST` | `/api/models/{id}/parameters` | Transactionally create a new unbound parameter definition in a user-defined draft (`201 Created`) with model-wide optimistic concurrency (`expectedModelRevision`) |
| `PATCH` | `/api/models/{id}/parameters/{parameterId}` | Transactionally update an existing parameter definition in a user-defined draft with model-wide optimistic concurrency (`expectedModelRevision`) |
| `PATCH` | `/api/models/{id}/parameters/{parameterId}/lifecycle` | Transactionally deprecate, reactivate, or assign/change/clear `replacementParameter` on a draft parameter with optimistic concurrency (`expectedModelRevision`) and no-op detection |
| `DELETE` | `/api/models/{id}/parameters/{parameterId}` | Safely and transactionally delete an unused **unbound** parameter from a user-defined draft with in-lock dependency revalidation and optimistic concurrency (`expectedModelRevision`) |
| `POST` | `/api/models/{id}/configuration/preview` | Non-destructive isolated low-resolution preview of strictly allow-listed candidate numeric coefficient, derived-metric expression, or indexed profile patches on editable user-defined drafts with Tier A/B/C validation (`geometryConfigRevision`, zero disk or shared LRU/`_GRAPH_CACHE` writes) |
| `PATCH` | `/api/models/{id}/configuration` | Transactionally update plugin-declared bounded numeric anatomical coefficients, existing derived-metric expression formulas, and indexed profile station numeric shaping on an editable user-defined draft via `DraftService.update_draft_files()` with in-lock complete-draft validation (`validate_model_definition_complete()`), optimistic concurrency (`expectedModelRevision`), no-op detection, warning pass-through, and surgical cache invalidation |
| `POST` | `/api/models/{id}/presets` | Save sparse custom preset (`201 Created`): `{ preset }` |
| `DELETE` | `/api/models/{id}/presets/{presetId}` | Delete custom preset: `{ deleted: true, id, modelId }` |
| `POST` | `/api/models/{id}/generate` | Generate component meshes and return base64 payloads + metadata |
| `POST` | `/api/models/{id}/randomize` | Run family plugin randomizer: `{ modelId, values, face, body }` |
| `POST` | `/api/models/{id}/stats` | Estimate export `{ vertices, triangles, approxMB }` |
| `POST` | `/api/models/{id}/export/obj` | Generate Wavefront `.obj` (+ optional `.mtl`) text |

## Legacy Compatibility Endpoints

All forward to the same services targeting `DEFAULT_MODEL_ID = "human"`:

| Method | Legacy Path | Equivalent Primary Path |
| :--- | :--- | :--- |
| `GET` | `/api/config` | Returns `{ defaultFace, defaultBody, builtInPresets, model }` |
| `GET` | `/api/presets` | `GET /api/models/human/presets` |
| `POST` | `/api/presets` | `POST /api/models/human/presets` |
| `DELETE` | `/api/presets/{presetId}` | `DELETE /api/models/human/presets/{presetId}` |
| `POST` | `/api/randomize` | `POST /api/models/human/randomize` |
| `POST` | `/api/mesh/stats` | `POST /api/models/human/stats` |
| `POST` | `/api/mesh/generate` | `POST /api/models/human/generate` |
| `POST` | `/api/export/obj` | `POST /api/models/human/export/obj` |

## Key Request & Response Shapes

### `GET /api/models`
Optional query parameters:
- `status`: `published`, `draft`, or `deprecated` (invalid value returns HTTP `400`).
- `publishedOnly`: `true`, `1`, or `yes` to return only published models.

**Response body:**
- `models`: array of canonical `ModelSummary` objects discovered from packaged `data/models/` first and user-defined `ANATOMIA_DATA_DIR/models/drafts/` second. Includes all existing fields (`schemaVersion`, `modelId`, `modelVersion`, `family`, `variation`, `label`, `description`, `tags`, `plugin`, `coordinateSystem`, `capabilities`, `resolutions`, `modes`, `componentIds`) plus `name`, `status` (`published` | `draft` | `deprecated`), `origin` (`"packaged"` | `"user-defined"`), `available` (`true`), `revision` (backwards-compatible alias for `manifestRevision`), `manifestRevision` (`"sha256:<64-hex>"` over `manifest.yaml`), `modelRevision` (`"sha256:<64-hex>"` over all tracked model-definition `.yaml` files), `geometryConfigRevision` (`"sha256:<64-hex>"` over strictly geometry-relevant model configuration inputs, shared with `CompositionEngine._data_fingerprint()`), `components` (full component metadata descriptors), and for user-defined drafts: `draftId`, `createdAt`, `updatedAt`, plus optional structured `derivedFrom` (`{ modelId, modelVersion?, origin?, draftId? }`) and flat `sourceModelId`/`sourceModelVersion`/`sourceOrigin`/`sourceDraftId` provenance fields.
- `errors`: array of controlled `ModelCatalogError` objects (`{ modelId, code, error, origin?, recoveryCode?, guidance?, availableSnapshots?, orphanedStaging? }`) isolating broken packaged or draft entries without failing the catalog or `/api/health`. Primary catalog `code` values: `duplicate_model_id`, `plugin_unavailable`, `invalid_model`, `storage_error`; non-destructive `recoveryCode` values (`ANAT-225D`, `ANAT-304A`): `missing_current_pointer`, `corrupt_current_pointer`, `missing_snapshot`, `incomplete_snapshot`, `malformed_yaml`, `invalid_profile_schema`, `invalid_expression_schema`, `invalid_semantic_regions`, `invalid_geometry_bindings`, `invalid_parameter_targets`, `asset_integrity_error`, `invalid_model_schema`, `plugin_unavailable`, `symlink_escape_detected`, `unsafe_draft_path`, `permission_denied`, `storage_io_error`.

### `GET /api/models/{id}/validate`
Strictly read-only complete validation and recovery inspection entry point (`python_backend/services/draft_validator.py:DraftValidationService`, `ANAT-225A` / `ANAT-225D`; full Phase 2.2 closure evidence in [ANAT_226_PHASE_2_2_VALIDATION.md](../project/ANAT_226_PHASE_2_2_VALIDATION.md)). Never mutates disk, `CURRENT`, snapshots, revisions, presets, `ModelLoader` caches, `CompositionEngine` caches, or `_GRAPH_CACHE`.

- Optional query parameter: `includeGeometry=true|false` (defaults to `true`; invalid values return `400`).
- Returns `200 OK` with canonical structured validation report for `valid`, `valid_with_warnings`, `invalid`, and `validation_failed` (including corrupted user drafts on disk so Developer Mode can display non-destructive recovery diagnostics). Returns `400` for invalid IDs/flags, `403` for permission errors, and `404` for unknown models.
- `readiness` explicitly separates authoring save readiness (`readyToSave`, `saveStatus: "ready" | "ready_with_warnings" | "blocked"`) from future publishing (`publishingEvaluated: false`, `publishingNote`).
- When storage/load corruption or orphaned staging artifacts exist, includes `recovery: { corrupted, code, autoRepaired: false, availableSnapshots, orphanedStaging, guidance }`. Anatomia never silently rewrites `CURRENT`, deletes snapshots, or auto-selects an older snapshot.

### `POST /api/models/{id}/drafts`
Creates an independent validated draft copy from an existing packaged model or user-defined draft without modifying the source model.

**Request body:**
```json
{
  "name": "My Custom Human"
}
```

**Response body (`201 Created`):**
```json
{
  "draftId": "draft_my_custom_human",
  "modelId": "my_custom_human",
  "modelVersion": "1.0.0",
  "schemaVersion": "1.0",
  "name": "My Custom Human",
  "label": "My Custom Human",
  "status": "draft",
  "origin": "user-defined",
  "createdAt": "2026-12-28T15:00:00Z",
  "updatedAt": "2026-12-28T15:00:00Z",
  "derivedFrom": {
    "modelId": "human",
    "modelVersion": "1.0.0",
    "origin": "packaged"
  },
  "sourceModelId": "human",
  "sourceModelVersion": "1.0.0",
  "sourceOrigin": "packaged",
  "revision": "sha256:<manifest-hex>",
  "manifestRevision": "sha256:<manifest-hex>",
  "modelRevision": "sha256:<model-wide-hex>"
}
```
When cloned from an existing user-defined draft, `derivedFrom.origin` (`sourceOrigin`) is `"user-defined"` and `derivedFrom.draftId` (`sourceDraftId`) is included. Provenance is purely informational with zero runtime dependency on the source model. Controlled errors never expose internal filesystem paths or stack traces: `400` (invalid `name`, invalid source ID, unsafe path/symlink, invalid source definition, or unavailable plugin), `403` (permission denied), `404` (source model not found), `409` (explicit duplicate identifier), `500` (atomic staging/filesystem write failure, rolled back cleanly).

### `PATCH /api/models/{id}/metadata`
Atomically updates editable descriptive metadata (`name`, `description`, `tags`) of an existing user-defined draft (`origin: "user-defined"`, `status: "draft"`) with optimistic concurrency protection. Automatically advances `updatedAt` and returns updated `revision` (`manifestRevision`) and `modelRevision` tokens while leaving all immutable metadata, components, parameters, presets, and packaged models completely untouched. *(Note: multi-file transactional updates via `DraftService.update_draft_files()` are backend infrastructure only; no generic arbitrary-file-write HTTP endpoint is exposed.)*

**Request body:**
```json
{
  "name": "Refined Studio Hero",
  "description": "Updated studio portrait draft.",
  "tags": ["Portrait", "Studio v2"],
  "expectedRevision": "sha256:<64-hex-revision-from-load>"
}
```

**Response body (`200 OK`):** Updated canonical `ModelSummary` JSON (with `available: true`, updated `name`/`label`, `description`, `tags`, `updatedAt`, `revision`, `manifestRevision`, and `modelRevision`).

**Controlled errors (sanitized, no internal paths or stack traces):**
- `400 Bad Request`: missing or malformed `expectedRevision` (`fieldErrors.expectedRevision`), attempt to modify immutable or unrecognized fields (`draft_id`, `model_id`, `model_version`, `schema_version`, `plugin`, `status`, `origin`, `derived_from`, `created_at`, `updated_at`, `components`, `parameters`, etc.), invalid field types/lengths/characters/duplicate tags (returns structured `fieldErrors` map when applicable), or unsafe identifier/symlink.
- `403 Forbidden`: target model is read-only (packaged, published, or deprecated) or storage permission denied.
- `404 Not Found`: model ID not found.
- `409 Conflict`: `expectedRevision` does not match the current on-disk manifest revision (stale or competing concurrent write). Response body: `{ error, code: "revision_conflict", currentRevision, currentManifestRevision, currentModelRevision, currentMetadata }`.
- `500 Internal Server Error`: atomic write/storage error (rolls back cleanly).

### `POST /api/models/{id}/parameters`
Transactionally appends a new **unbound** parameter definition (`bindingStatus: "unbound"`) to a user-defined draft (`origin: "user-defined"`, `status: "draft"`) via `DraftService.update_draft_files()`. Supports all 7 schema parameter types (`float`, `integer`, `boolean`, `enum`, `color`, `vector`, `string`), validates categories and optional components against the target model's metadata, preserves existing parameters and unrelated YAML fields, and does not alter generated geometry.

**Request body:**
```json
{
  "expectedModelRevision": "sha256:<64-hex-model-revision>",
  "parameter": {
    "id": "rightIndexNailLength",
    "type": "float",
    "label": "Right Index Nail Length",
    "description": "Controls nail length on the right index finger.",
    "category": "arms",
    "scope": "component",
    "component": "body",
    "default": 0.25,
    "min": 0.0,
    "max": 1.0,
    "step": 0.05
  }
}
```
Allow-listed `parameter` keys: `id`, `type`, `label`, `description`, `category`, `scope`, `group`, `component`, `affectsComponents`, `order`, `unit`, `advanced`, `leftLabel`, `rightLabel`, `bindingStatus` (optional; if provided must be `"unbound"`), `default`, plus `min`/`max`/`step` (`float`/`integer`/`vector`), `options` (`enum`), and `vectorSize` (`vector`). When omitted, `affectsComponents` defaults to `[]`.

**Response body (`201 Created`):**
```json
{
  "draftId": "draft_my_custom_human",
  "modelId": "my_custom_human",
  "modelVersion": "1.0.0",
  "revision": "sha256:<manifest-hex>",
  "manifestRevision": "sha256:<manifest-hex>",
  "modelRevision": "sha256:<model-wide-hex>",
  "updatedAt": "2026-12-29T12:15:00Z",
  "bindingStatus": "unbound",
  "parameter": { "id": "rightIndexNailLength", "type": "float", "bindingStatus": "unbound", "affectsComponents": [], "...": "..." },
  "model": { "modelId": "my_custom_human", "modelRevision": "sha256:...", "parameters": ["..."] }
}
```

**Controlled errors (sanitized, no internal paths or stack traces):**
- `400 Bad Request`: invalid `model_id`, missing/malformed `expectedModelRevision`, empty/non-object `parameter`, unsupported or type-mismatched fields, attempting to set `bindingStatus` to `"bound"`, invalid or reserved parameter identifier, unknown category or component, or invalid default/bounds/step/options/vector/color/string (returning structured `fieldErrors`).
- `403 Forbidden`: target model is read-only (packaged, published, or deprecated) or storage permission denied.
- `404 Not Found`: model ID not found.
- `409 Conflict`: duplicate parameter ID (`{ error, code: "duplicate_parameter_id", parameterId }`) or stale `expectedModelRevision` (`{ error, code: "revision_conflict", currentRevision, currentManifestRevision, currentModelRevision, currentMetadata }`).
- `500 Internal Server Error`: atomic transaction/storage failure (rolled back cleanly).

### `PATCH /api/models/{id}/parameters/{parameterId}`
Transactionally updates editable fields on an existing parameter definition inside a user-defined draft (`origin: "user-defined"`, `status: "draft"`) via `DraftService.update_draft_files()`. Enforces model-wide optimistic concurrency (`expectedModelRevision`), strict non-clamping validation, immutable field protection, unrelated YAML preservation, and surgical per-model cache invalidation.

**Request body:**
```json
{
  "expectedModelRevision": "sha256:<64-hex-model-revision>",
  "changes": {
    "label": "Hero Face Width",
    "description": "Controls horizontal cranium scale.",
    "category": "cranium",
    "order": 2,
    "min": -0.5,
    "max": 1.0,
    "step": 0.02,
    "default": 0.25
  }
}
```
Allow-listed `changes` keys: `label`, `description`, `category`, `order`, `default`, plus `min`, `max`, `step` (strictly for `float`, `integer`, and `vector` parameters).

**Response body (`200 OK`):**
```json
{
  "draftId": "draft_my_custom_human",
  "modelId": "my_custom_human",
  "modelVersion": "1.0.0",
  "revision": "sha256:<manifest-hex>",
  "manifestRevision": "sha256:<manifest-hex>",
  "modelRevision": "sha256:<model-wide-hex>",
  "updatedAt": "2026-12-29T12:00:00Z",
  "parameter": { "id": "headScaleX", "label": "Hero Face Width", "...": "..." },
  "model": { "modelId": "my_custom_human", "modelRevision": "sha256:...", "parameters": ["..."] }
}
```

**Controlled errors (sanitized, no internal paths or stack traces):**
- `400 Bad Request`: invalid `model_id`/`parameter_id`, missing or malformed `expectedModelRevision`, empty/non-object `changes`, attempt to modify immutable or unsupported fields (`id`, `type`, `scope`, `component`, `affectsComponents`, `vectorSize`, `options`, numeric bounds on non-numeric types, unknown keys), or validation failure (`min > max`, `step <= 0`, `default` outside `[min, max]`, invalid category/order/type/color/enum/vector/string) returning structured `fieldErrors`.
- `403 Forbidden`: target model is read-only (packaged, published, or deprecated) or storage permission denied.
- `404 Not Found`: model not found, or parameter not found (`code: "parameter_not_found"`).
- `409 Conflict`: `expectedModelRevision` does not match the current on-disk model-wide revision. Response body: `{ error, code: "revision_conflict", currentRevision, currentManifestRevision, currentModelRevision, currentMetadata, currentParameter }`.
- `500 Internal Server Error`: atomic transaction/storage failure (rolled back cleanly).

### `PATCH /api/models/{id}/parameters/{parameterId}/lifecycle`
Transactionally updates reversible parameter lifecycle metadata (`deprecated`, `replacementParameter`) on an existing parameter (bound or unbound) inside a user-defined draft (`origin: "user-defined"`, `status: "draft"`) strictly via `DraftService.update_draft_files()`. Validates the complete resulting model replacement graph, skips unnecessary snapshots and cache invalidation on no-op updates, preserves unrelated YAML fields/categories/order, and keeps component geometry caches warm so lifecycle-only updates do not regenerate geometry.

**PATCH field semantics (`changes`):**
- `deprecated` (optional strict boolean): when omitted, preserves current `deprecated`.
- `replacementParameter` (optional identifier string or `null`):
  - `null` clears any replacement reference.
  - Non-null identifier requires resulting `deprecated: true` and passes full replacement compatibility and acyclic chain validation.
  - Omitted: retains current `replacementParameter` when resulting `deprecated: true`; automatically clears `replacementParameter` to `null` when reactivating (`deprecated: false`).

**Request body:**
```json
{
  "expectedModelRevision": "sha256:<64-hex-model-revision>",
  "changes": {
    "deprecated": true,
    "replacementParameter": "noseWidth"
  }
}
```

**Response body (`200 OK`):**
```json
{
  "draftId": "draft_my_custom_human",
  "modelId": "my_custom_human",
  "modelVersion": "1.0.0",
  "parameterId": "oldNoseWidth",
  "deprecated": true,
  "replacementParameter": "noseWidth",
  "noOp": false,
  "revision": "sha256:<manifest-hex>",
  "manifestRevision": "sha256:<manifest-hex>",
  "modelRevision": "sha256:<model-wide-hex>",
  "updatedAt": "2026-12-29T16:30:00Z",
  "parameter": { "id": "oldNoseWidth", "deprecated": true, "replacementParameter": "noseWidth", "...": "..." },
  "model": { "modelId": "my_custom_human", "modelRevision": "sha256:...", "parameters": ["..."] }
}
```
When the requested lifecycle state already matches the current parameter (`noOp: true`), no snapshot is created, `modelRevision` and `updatedAt` remain unchanged, and zero caches are invalidated.

**Controlled errors (machine-readable `code`, sanitized — no internal paths or stack traces):**
- `400 Bad Request`: invalid model/parameter ID (`invalid_model_id`, `invalid_parameter_id`), missing/malformed `expectedModelRevision` (`invalid_revision`), non-lifecycle or unknown fields (`immutable_field`), invalid boolean or replacement without deprecation (`invalid_lifecycle_field`), invalid identifier (`invalid_replacement_identifier`), missing replacement target (`replacement_not_found`), self-reference (`replacement_self_reference`), cycle (`replacement_cycle`), dead-end deprecated chain (`invalid_replacement_chain`), or type/vector-dimension/enum-option incompatibility (`incompatible_replacement`), returning structured `fieldErrors`.
- `403 Forbidden`: packaged, published, or deprecated model (`read_only_model`), or filesystem permission denied (`permission_denied`).
- `404 Not Found`: unknown model (`model_not_found`) or unknown parameter (`parameter_not_found`).
- `409 Conflict`: stale `expectedModelRevision` (`code: "revision_conflict"`, returning `currentRevision`, `currentManifestRevision`, `currentModelRevision`, `currentMetadata`, and `currentParameter`).
- `500 Internal Server Error`: atomic storage failure (`storage_error`, rolled back cleanly).

### `DELETE /api/models/{id}/parameters/{parameterId}`
Safely and transactionally deletes an unused, explicitly **unbound** parameter (`bindingStatus == "unbound"`) from an editable user-defined draft (`origin: "user-defined"`, `status: "draft"`) via `DraftService.update_draft_files()`. Inside the existing draft transaction lock, the backend verifies `expectedModelRevision`, recomputes the ANAT-224D.1 dependency analysis (`require_complete=True`), confirms `analysisComplete == true` and `deletionSafety.safetyStatus == "potentially_safe"` (zero references, zero blockers, zero warnings; `"caution"` and `"blocked"` are strictly non-deletable), removes only the target parameter from `parameters.yaml` while preserving remaining order and unrelated YAML fields, validates the complete staged model, and commits atomically via immutable snapshots. Never modifies packaged models or user presets.

**Request body:**
```json
{
  "expectedModelRevision": "sha256:<64-hex-model-revision>"
}
```

**Response body (`200 OK`):**
```json
{
  "draftId": "draft_my_custom_human",
  "modelId": "my_custom_human",
  "modelVersion": "1.0.0",
  "parameterId": "customUnusedParam",
  "deleted": true,
  "revision": "sha256:<manifest-hex>",
  "manifestRevision": "sha256:<manifest-hex>",
  "modelRevision": "sha256:<model-wide-hex>",
  "updatedAt": "2026-12-29T16:00:00Z",
  "model": { "modelId": "my_custom_human", "modelRevision": "sha256:...", "parameters": ["..."] }
}
```

**Controlled errors (machine-readable `code`, sanitized — no internal paths or stack traces):**
- `400 Bad Request`: invalid `model_id` (`invalid_model_id`), invalid `parameter_id` (`invalid_parameter_id`), missing/malformed `expectedModelRevision` (`invalid_request`, `fieldErrors.expectedModelRevision`), or unsupported request fields (`invalid_request`).
- `403 Forbidden`: target model is packaged, published, or deprecated (`read_only_model`), or filesystem permission denied (`permission_denied`).
- `404 Not Found`: unknown model (`model_not_found`) or unknown parameter (`parameter_not_found`).
- `409 Conflict`:
  - `revision_conflict`: stale `expectedModelRevision` (`currentRevision`, `currentManifestRevision`, `currentModelRevision`, `currentMetadata`, optional `currentParameter`).
  - `bound_parameter_protected`: parameter has `bindingStatus != "unbound"` (bound procedural parameters are never deletable).
  - `incomplete_dependency_analysis`: dependency analysis could not inspect all required sources (e.g., corrupt/unreadable `presets.json` or binding files; includes `incompleteSources` and `dependencyReport`).
  - `deletion_blocked_caution`: parameter is classified `"caution"` (e.g., user preset, migration, or non-empty `affectsComponents` warning; includes `warnings`, `counts`, `dependencyReport`).
  - `parameter_has_dependencies` / `deletion_blocked`: parameter has blocking references (expressions, parameter dependencies, visibility rules, built-in presets, component toggle, or future binding definitions; includes `blockingReasons`, `counts`, `dependencyReport`).
- `500 Internal Server Error`: atomic transaction/storage failure (`storage_error`, rolled back completely).

### `GET /api/models/{id}/parameters/{parameterId}/dependencies`
Performs a strictly **read-only** dependency and usage analysis for `parameterId` within model `{id}` (packaged or user-defined draft) without mutating YAML files, draft storage, or `presets.json`. Derived-metric expressions are inspected exclusively via Python's AST allow-list (`core/expressions.py`, never `eval`/`exec`).

**Response body (`200 OK`):**
```json
{
  "readOnlyAnalysis": true,
  "model": {
    "modelId": "human",
    "modelVersion": "1.0.0",
    "origin": "packaged",
    "status": "published",
    "isDraft": false,
    "plugin": "human",
    "manifestRevision": "sha256:...",
    "modelRevision": "sha256:..."
  },
  "parameter": {
    "id": "eyeSize",
    "label": "Eye Size",
    "type": "float",
    "scope": "component",
    "group": "face",
    "category": "eyes",
    "component": "head",
    "order": 0,
    "affectsComponents": ["head"]
  },
  "bindingStatus": "bound",
  "referencingDefinitions": [],
  "referencingExpressions": [
    {
      "section": "derivedHeadMetrics",
      "metric": "eye_radius",
      "expression": "(0.114 + eyeSize * 0.016 - gender * 0.005) * min(head_sx, 1.08)",
      "referenceType": "direct",
      "via": []
    }
  ],
  "visibilityDependencies": [],
  "presetReferences": [
    {
      "presetId": "editorial",
      "name": "Editorial",
      "source": "built-in",
      "modelVersion": "1.0.0",
      "value": 0.25,
      "matchedViaMigration": false
    }
  ],
  "componentDependencies": [],
  "counts": {
    "referencingDefinitions": 0,
    "parameterDependencies": 0,
    "migrationReferences": 0,
    "referencingExpressions": 2,
    "directExpressions": 2,
    "transitiveExpressions": 0,
    "visibilityDependencies": 0,
    "presetReferences": 3,
    "builtInPresets": 3,
    "userPresets": 0,
    "componentDependencies": 1,
    "totalReferences": 6,
    "blockingReasons": 4,
    "warnings": 0
  },
  "deletionSafety": {
    "potentiallySafeToDelete": false,
    "safetyStatus": "blocked",
    "blockingReasons": [
      { "code": "read_only_model", "category": "model", "message": "...", "count": 1 },
      { "code": "bound_parameter", "category": "binding", "message": "...", "count": 1 }
    ],
    "warnings": []
  }
}
```
`deletionSafety.safetyStatus` is `"blocked"` when any structural/validation blocker exists (`read_only_model`, `bound_parameter`, `incomplete_dependency_analysis`, `referenced_by_binding`, `referenced_by_expression`, `referenced_by_parameter_dependency`, `referenced_by_visibility_rule`, `referenced_by_builtin_preset`, `referenced_by_component_toggle`), `"caution"` when no blockers exist but warnings remain (`referenced_by_user_preset`, `referenced_by_migration`, `declared_affects_components`), and `"potentially_safe"` when neither blockers nor warnings exist. `deletionSafety.deletable` is `true` strictly when `safetyStatus == "potentially_safe"`, `analysisComplete == true`, `bindingStatus == "unbound"`, and `counts.totalReferences == 0`. Preset references also report `versionRelation` (`"current"` | `"older"` | `"newer"`) and `legacyFormat`, while unrelated other-model user presets are ignored cleanly and counted in `counts.otherModelPresetsIgnored`.

**Controlled errors (sanitized, no internal paths or stack traces):**
- `400 Bad Request`: invalid `model_id` or invalid `parameter_id` (`code: "invalid_parameter_id"`).
- `403 Forbidden`: filesystem permission denied accessing model.
- `404 Not Found`: model not found, or parameter not found (`code: "parameter_not_found"`).
- `422 Unprocessable Entity`: invalid model YAML, schema, or derived-metric definition.

### `POST /api/models/{id}/configuration/preview`
Non-destructive, isolated preview of a candidate configuration patch on an editable user-defined draft (`origin: "user-defined"`, `status: "draft"`). Constructs an in-memory deep copy of the live `ModelDefinition`, validates the strictly allow-listed patch against the model family plugin's `get_configuration_schema()` (Tier A) and `validate_configuration()` (Tier B), generates `low`-resolution geometry via an isolated non-caching `CompositionEngine(registry, max_cache_entries=0)` (`use_cache=False`), and runs Tier C geometry-output validation (`geometry_validator.py` + `plugin.validate_assembly_geometry()`). Never writes to draft files, `CURRENT`, snapshots, packaged models, user presets, or shared generation caches.

**Request body:**
```json
{
  "expectedModelRevision": "sha256:<64-hex-model-revision>",
  "changes": {
    "anatomy.headSculpt": {
      "cheekProjection": 0.14
    }
  },
  "components": ["head", "body"],
  "values": {},
  "requestSeq": 3
}
```
Allow-listed patch sections/fields are declared dynamically by `ModelFamilyPlugin.get_configuration_schema()` (for `human`: bounded finite floats in `anatomy.headSculpt`, `anatomy.bodySculpt`, `anatomy.ears`, and non-topology `anatomy.eyebrows`/`anatomy.eyelashes` fields; existing formula strings in `anatomy.derivedHeadMetrics`/`anatomy.derivedBodyMetrics`; and bounded numeric scalars and indexed `stations` fields in `profiles.head`, `profiles.body.torso`, `profiles.body.arm`, and `profiles.body.leg`; max `32` sections and `128` fields per patch; topology counts, station list replacement, `s`, `neckJointStationIndex`, symbolic landmarks, `mult` tags, `digitSegsRatio`, digit structures, `materials`, `manifest.resolutions`, `components`, and unknown keys are rejected). `resolution` is always forced to `"low"` for preview responsiveness.

**Response body (`200 OK`):**
```json
{
  "readOnlyPreview": true,
  "draftId": "draft_my_custom_human",
  "modelId": "my_custom_human",
  "modelVersion": "1.0.0",
  "expectedModelRevision": "sha256:...",
  "modelRevision": "sha256:...",
  "baseGeometryConfigRevision": "sha256:...",
  "candidateGeometryConfigRevision": "sha256:...",
  "requestSeq": 3,
  "resolution": "low",
  "preview": { "modelId": "my_custom_human", "components": { "...": "..." }, "vertexCount": 0, "triangleCount": 0, "groundY": 0.0 },
  "validation": {
    "valid": true,
    "hasErrors": false,
    "hasWarnings": false,
    "counts": { "errors": 0, "warnings": 0, "info": 2 },
    "errors": [],
    "warnings": [],
    "info": [],
    "metrics": { "vertexCount": 0, "triangleCount": 0 }
  }
}
```

**Controlled errors (machine-readable `code`, sanitized — no internal paths or stack traces):**
- `400 Bad Request`: invalid `model_id` (`invalid_model_id`), missing/malformed `expectedModelRevision` (`invalid_revision`), unsupported/unknown/read-only section or field (`read_only_field`, `invalid_configuration_patch`), out-of-bounds/non-finite/non-numeric value, oversized patch, invalid component ID, or plugin with no editable configuration schema (`configuration_preview_unsupported`), returning structured `fieldErrors` and/or `validation`.
- `403 Forbidden`: packaged, published, or deprecated model (`read_only_model`), or permission denied (`permission_denied`).
- `404 Not Found`: unknown model (`model_not_found`).
- `409 Conflict`: stale `expectedModelRevision` (`code: "revision_conflict"`, returning `currentRevision`, `currentManifestRevision`, `currentModelRevision`, `currentGeometryConfigRevision`).
- `422 Unprocessable Entity`: candidate generated geometry failed Tier C blocking validation (non-finite vertex/attribute, invalid indices, collapsed/exploded bounds, budget overflow, or broken attachment/seam alignment). Response includes `code: "geometry_validation_failed"`, `preview: null`, `validation`, `modelRevision`, `baseGeometryConfigRevision`, `candidateGeometryConfigRevision`, and `requestSeq`.

### `PATCH /api/models/{id}/configuration`
Transactionally updates existing, plugin-declared bounded numeric anatomical coefficients, existing derived-metric expression formulas, and/or existing numeric profile shaping values (`profiles.yaml` scalars and indexed `stations`) on an editable user-defined draft (`origin: "user-defined"`, `status: "draft"`) strictly via `DraftService.update_draft_files()`. Inside the unified draft transaction lock, the backend verifies `expectedModelRevision`, re-validates the patch against `ModelFamilyPlugin.get_configuration_schema()` (Tier A), `validate_configuration()` (including full `ANAT-224E.4A` profile invariants) and `validate_model_expressions()` (Tier B: iterative AST allow-list, bound numeric inputs, required outputs, complexity/depth/cycle guards, and bounded representative boundary sampling), generates temporary low-resolution geometry through an isolated non-caching `CompositionEngine(registry, max_cache_entries=0)` (`use_cache=False`, wrapped in `isolated_metric_graph_evaluation()`), runs Tier C geometry-output and `neck_base` seam validation (`geometry_validator.py` + `plugin.validate_assembly_geometry()`), rejects blocking errors before staging (while allowing non-blocking warnings to persist and surface in `validation.warnings`), updates only the modified existing keys in `anatomy.yaml` and/or `profiles.yaml` (preserving all unrelated YAML sections, station counts/order, immutable fields, topology counts, and plugin-private fields), commits atomically via immutable snapshots + `CURRENT`, and surgically invalidates only the affected model's caches (`ModelLoader` + `CompositionEngine` + `CompiledMetricGraph`) so `ParameterDependencyService` immediately reflects updated expression references. Never trusts an earlier preview result and never modifies packaged models or user presets.

**Request body (nested domain form or dotted section form — numeric coefficients, existing derived metric expressions, and/or indexed profile numeric shaping):**
```json
{
  "expectedModelRevision": "sha256:<64-hex-model-revision>",
  "changes": {
    "anatomy": {
      "headSculpt": {
        "eyeHalfWRatio": 1.15
      },
      "derivedHeadMetrics": {
        "nose_width": "0.060 + gender * 0.01 + noseWidth * 0.020"
      }
    },
    "profiles": {
      "head": {
        "yOffset": 0.24,
        "stations": {
          "4": {
            "rx": 0.78
          }
        }
      },
      "body": {
        "torso": {
          "chestRatio": 0.26,
          "stations": {
            "3": {
              "rxScale": 1.08
            }
          }
        }
      }
    }
  }
}
```
Allow-listed editable sections for `human`: bounded numeric fields in `anatomy.headSculpt`, `anatomy.bodySculpt`, `anatomy.ears`, and non-topology `anatomy.eyebrows`/`anatomy.eyelashes`; existing formula strings in plugin-declared `anatomy.derivedHeadMetrics` and `anatomy.derivedBodyMetrics`; and bounded numeric scalars and indexed station fields (`stations.<index>.<field>`) in `profiles.head` (`0..14`), `profiles.body.torso` (`0..8`), `profiles.body.arm` (`0..8`), and `profiles.body.leg` (`0..10`). Adding/removing/renaming keys, replacing `stations` with a list, invalid station indices (`invalid_station_index`), changing field types, and modifying topology counts (`strandCount`, `segLen`, `upperCount`, `lowerCount`, `digitSegsRatio`), `s`, `neckJointStationIndex`, symbolic landmarks, `mult` tags, `scaleAbs`, digit structures (`fingers`, `toes`, flatten/radii arrays), `materials`, `manifest.resolutions`, `components`, or unknown plugin-private keys are strictly rejected.

**Response body (`200 OK`):**
```json
{
  "modelId": "my_custom_human",
  "draftId": "draft_my_custom_human",
  "modelVersion": "1.0.0",
  "revision": "sha256:<manifest-hex>",
  "manifestRevision": "sha256:<manifest-hex>",
  "modelRevision": "sha256:<model-wide-hex>",
  "geometryConfigRevision": "sha256:<geometry-config-hex>",
  "updatedAt": "2026-12-29T20:15:00Z",
  "noOp": false,
  "validation": { "valid": true, "errors": [], "warnings": [], "info": [], "summary": { "...": "..." } },
  "model": { "modelId": "my_custom_human", "geometryConfigRevision": "sha256:...", "configurationSchema": { "...": "..." } }
}
```
When all submitted values already match the saved draft (`noOp: true`), zero snapshots are created, `modelRevision` and `geometryConfigRevision` remain unchanged, and zero caches are invalidated.

**Controlled errors (machine-readable `code`, sanitized — no internal paths or stack traces):**
- `400 Bad Request`: invalid `model_id` (`invalid_model_id`), missing/malformed `expectedModelRevision` (`invalid_revision`), unsupported top-level keys (`immutable_field`), read-only section or topology count (`read_only_field`), unknown/non-existent/out-of-range/non-finite/non-numeric/boolean/non-string field or empty patch (`invalid_configuration_patch`), AST/unbound/non-numeric/cycle/complexity/boundary expression failure (`expression_validation_failed`, with per-metric `fieldErrors`), Tier B semantic error (`configuration_validation_failed`), or non-editable plugin (`configuration_not_editable` / `plugin_unavailable`).
- `403 Forbidden`: packaged, published, or deprecated model (`read_only_model`), or filesystem permission denied (`permission_denied`).
- `404 Not Found`: unknown model (`model_not_found`).
- `409 Conflict`: stale `expectedModelRevision` (`code: "revision_conflict"`, returning `currentRevision`, `currentManifestRevision`, `currentModelRevision`, `currentGeometryConfigRevision`, `currentConfigurationSchema`, and `currentMetadata`).
- `422 Unprocessable Entity`: blocking Tier C geometry validation error (`code: "geometry_validation_failed"`, `valid: false`, `validation`, leaving draft files, revisions, and shared caches untouched).
- `500 Internal Server Error`: atomic storage failure (`storage_error`, rolled back cleanly).

### `POST /api/models/{id}/generate`
**Request body:**
```json
{
  "values": { "gender": 0.0, "waistWidth": -0.2 },
  "face": {},
  "body": {},
  "components": ["head", "body"],
  "includeBody": true,
  "resolution": "medium",
  "skinTone": "#dfae8e",
  "lipColor": "#b66c65",
  "lipIntensity": 0.72
}
```
Parameter merge precedence: `face` < `body` < `values` (unknown keys ignored; known keys sanitized). If `components` is omitted, `includeBody: true` enables all model components when `body` exists; otherwise `defaultEnabled` components are used.

**Response body:**
- Top-level: `modelId`, `modelVersion`, `resolution`, `includeBody`, `components`, `attachments`, `cacheHits`, `cacheMisses`, `vertexCount`, `triangleCount`, `groundY`, `generationMs`.
- Generic `components.{cid}`: `{ meshes: { name: RawMeshPayload }, attachments, metadata, vertexCount, triangleCount }`.
- Legacy compatibility aliases: `head` (meshes merged with `leftEye`, `rightEye`, `neckJoint`, `bustBottomY`) and optional `body` (meshes merged with `soleY`, `topY`).

### `RawMeshPayload` (`MeshData.to_payload()`)
```json
{
  "vertexCount": 7286,
  "triangleCount": 12284,
  "positions": "<base64 little-endian Float32Array>",
  "uvs": "<base64 little-endian Float32Array>",
  "normals": "<base64 little-endian Float32Array>",
  "colors": "<base64 little-endian Float32Array>",
  "indices": "<base64 little-endian Uint32Array>",
  "bboxMin": [-1.24, -1.78, -0.95],
  "bboxMax": [1.24, 1.58, 1.09]
}
```
`normals` and `colors` are included when non-`None`.

### `POST /api/models/{id}/stats`
Accepts `{ resolution, components?, values?, includeBody?, includeEars?, includeEyes?, includeBrows?, includeLashes? }`. Delegates to `ModelFamilyPlugin.estimate_export_stats()` when implemented; otherwise falls back to cached `CompositionEngine.generate()` to return exact `{ vertices, triangles, approxMB }`.

### `POST /api/models/{id}/export/obj`
Accepts generation params (`values`, `components`, `resolution`, plus optional human flags `face`, `body`, `includeBody`, `includeEars`, `includeEyes`, `includeBrows`, `includeLashes`), `includeMtl` (default `false`), and `filename`.
- Returns HTTP `400` if `capabilities.exportObj` is `false`.
- Forces `includeMtl` to `false` if `capabilities.exportMtl` is `false`.
- For non-human models without a `head` component, emits `# Scope: components (<ids>)` and resolves per-part material references from component `metadata.materials` / `metadata.material` against `model.materials.mtl`.
Returns:
```json
{
  "filename": "anatomia-character.obj",
  "mtlFilename": "anatomia-character.mtl",
  "objContent": "# Anatomia 3D ...",
  "mtlContent": "# Anatomia Material Library ...",
  "vertexCount": 34361,
  "triangleCount": 65036,
  "byteSize": 5123456
}
```

### `POST /api/models/{id}/presets`
Accepts `{ name, subtitle?, values?, face?, body? }`. Returns `201` with `{ preset }`.

## Electron IPC Bridge (`electron/preload.cjs` ↔ `electron/main.cjs`)

Exposed on `window.electronAPI` when running inside Electron (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`):

| Method | IPC Channel | Purpose |
| :--- | :--- | :--- |
| `getBackendUrl()` | `anatomia:get-backend-url` | Returns `http://127.0.0.1:<port>` (or `null`) |
| `getAppInfo()` | `anatomia:get-app-info` | Returns `{ isElectron: true, version, platform, dataDir }` |
| `saveExportFiles(payload)` | `anatomia:save-export-files` | Opens native Save Dialog and writes `.obj` (and optional `.mtl`) |
| `revealFile(filePath)` | `anatomia:reveal-file` | Calls `shell.showItemInFolder(path.resolve(filePath))` |

## Environment Variables & CLI Flags

| Variable | Default | Where Used | Purpose |
| :--- | :--- | :--- | :--- |
| `ANATOMIA_PYTHON` | `python3` (POSIX) / `python` (Windows) | `electron/main.cjs`, `server.ts` | Override Python executable path |
| `ANATOMIA_PY_PORT` | `0` (ephemeral) | `python_backend/server.py` | Default `--port` flag value |
| `ANATOMIA_DATA_DIR` | Electron `userData/data` / `./.data` (web) / `~/.anatomia` (standalone) | `server.py`, `server.ts` | User-writable directory holding `presets.json` and `models/drafts/` |
| `ANATOMIA_MODELS_DIR` | `<repo_root>/data/models` | `python_backend/server.py` | Directory containing YAML model folders |
| `VITE_DEV_SERVER_URL` | *(unset)* | `electron/main.cjs`, `electron/dev.mjs` | Dev URL loaded instead of `dist/index.html` |
| `PORT` | `3000` | `server.ts` | Express HTTP listening port |
| `NODE_ENV` | *(unset)* | `server.ts` | Serves static `dist/` when `"production"` |
| `DISABLE_HMR` | *(unset)* | `vite.config.ts` | Disables Vite HMR and file watching when `"true"` |

`python_backend/server.py` CLI flags: `--host`, `--port`, `--data-dir`, `--models-dir`.

Startup handshake printed to stdout and parsed by both `electron/main.cjs` and `server.ts`:
```text
ANATOMIA_SERVER_READY port=<bound_port>
```
