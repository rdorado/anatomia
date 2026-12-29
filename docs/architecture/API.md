# API, IPC & Environment Reference

All HTTP endpoints are served by `python_backend/server.py` (`ThreadingHTTPServer`, `127.0.0.1:<port>`). In web mode (`server.ts`), Express proxies `/api/*` transparently to the Python server.

- **Body size limit:** `2 MiB` (`MAX_BODY_BYTES = 2 * 1024 * 1024`).
- **CORS:** Allows requests without `Origin`, `Origin: null` (packaged Electron `file://`), and `http(s)://(localhost|127.0.0.1)(:<port>)?`.
- **Caching header:** `Cache-Control: no-store`.
- **ID validation:** `model_id` matches `^[a-zA-Z0-9_-]{1,64}$`; `preset_id` matches `^[a-zA-Z0-9_-]{1,80}$`; `parameter_id` matches `^[A-Za-z_][A-Za-z0-9_]{0,63}$`.
- **Error mapping (`python_backend/api/router.py`):**
  - `GET` schema/YAML/expression/draft-storage errors → `422 Unprocessable Entity`
  - `GET` / `POST` / `PATCH` read-only model or filesystem permission errors → `403 Forbidden`
  - `POST` / `PATCH` validation/attachment/value/schema/YAML/expression/plugin/draft-storage errors → `400 Bad Request`
  - Duplicate draft/model/parameter identifier collision or optimistic concurrency conflict → `409 Conflict`
  - Missing model/parameter/preset/endpoint → `404 Not Found`
  - Invalid `Content-Length` / invalid JSON / non-object JSON → `400 Bad Request`
  - Body > 2 MiB → `413 Request Entity Too Large`
  - Draft filesystem write failure / unhandled exception → `500 Internal Server Error`

## Primary Model Endpoints (`/api/models/*`)

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Health check: `{ status, engine: "python", pythonVersion, presetsFile, models }` |
| `GET` | `/api/models` | List discovered YAML model catalog: `{ models: ModelSummary[], errors: ModelCatalogError[] }`. Supports optional `?status=published\|draft\|deprecated` and `?publishedOnly=true\|1\|yes` (invalid `status` returns `400`). |
| `GET` | `/api/models/{id}` | Full `ModelDetail`: summary + `categories`, `parameters`, `components`, `materials`, `presets` |
| `GET` | `/api/models/{id}/parameters` | `{ modelId, modelVersion, categories, parameters, defaults }` |
| `GET` | `/api/models/{id}/components` | `{ modelId, modelVersion, components }` |
| `GET` | `/api/models/{id}/capabilities` | `{ modelId, modelVersion, capabilities, resolutions, modes }` |
| `GET` | `/api/models/{id}/presets` | Built-in YAML presets + custom user presets for `{id}`: `{ presets }` |
| `POST` | `/api/models/{id}/drafts` | Clone existing packaged or draft model into an independent user draft (`201 Created`) |
| `PATCH` | `/api/models/{id}/metadata` | Atomically update editable draft metadata (`name`, `description`, `tags`) with optimistic concurrency (`expectedRevision`) |
| `GET` | `/api/models/{id}/parameters/{parameterId}/dependencies` | Read-only dependency analysis and deletion-safety report for a parameter (expressions, definitions, visibility rules, built-in & user presets, components) |
| `POST` | `/api/models/{id}/parameters` | Transactionally create a new unbound parameter definition in a user-defined draft (`201 Created`) with model-wide optimistic concurrency (`expectedModelRevision`) |
| `PATCH` | `/api/models/{id}/parameters/{parameterId}` | Transactionally update an existing parameter definition in a user-defined draft with model-wide optimistic concurrency (`expectedModelRevision`) |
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
- `models`: array of canonical `ModelSummary` objects discovered from packaged `data/models/` first and user-defined `ANATOMIA_DATA_DIR/models/drafts/` second. Includes all existing fields (`schemaVersion`, `modelId`, `modelVersion`, `family`, `variation`, `label`, `description`, `tags`, `plugin`, `coordinateSystem`, `capabilities`, `resolutions`, `modes`, `componentIds`) plus `name`, `status` (`published` | `draft` | `deprecated`), `origin` (`"packaged"` | `"user-defined"`), `available` (`true`), `revision` (backwards-compatible alias for `manifestRevision`), `manifestRevision` (`"sha256:<64-hex>"` over `manifest.yaml`), `modelRevision` (`"sha256:<64-hex>"` over all tracked model-definition `.yaml` files), `components` (full component metadata descriptors), and for user-defined drafts: `draftId`, `createdAt`, `updatedAt`, plus optional structured `derivedFrom` (`{ modelId, modelVersion?, origin?, draftId? }`) and flat `sourceModelId`/`sourceModelVersion`/`sourceOrigin`/`sourceDraftId` provenance fields.
- `errors`: array of controlled `ModelCatalogError` objects (`{ modelId, code, error, origin? }`) isolating broken packaged or draft entries without failing the catalog or `/api/health`. Error codes: `duplicate_model_id`, `plugin_unavailable`, `invalid_model`, `storage_error`.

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
`deletionSafety.safetyStatus` is `"blocked"` when any structural/validation blocker exists (`read_only_model`, `bound_parameter`, `referenced_by_expression`, `referenced_by_parameter_dependency`, `referenced_by_visibility_rule`, `referenced_by_builtin_preset`, `referenced_by_component_toggle`), `"caution"` when no blockers exist but warnings remain (`referenced_by_user_preset`, `referenced_by_migration`, `declared_affects_components`), and `"potentially_safe"` when neither blockers nor warnings exist.

**Controlled errors (sanitized, no internal paths or stack traces):**
- `400 Bad Request`: invalid `model_id` or invalid `parameter_id` (`code: "invalid_parameter_id"`).
- `403 Forbidden`: filesystem permission denied accessing model.
- `404 Not Found`: model not found, or parameter not found (`code: "parameter_not_found"`).
- `422 Unprocessable Entity`: invalid model YAML, schema, or derived-metric definition.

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
