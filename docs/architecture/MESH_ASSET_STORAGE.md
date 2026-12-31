# Binary Mesh Asset Storage & Safe Import Architecture (Phase 2.3)

**Milestones:** `ANAT-301` (`ANAT-301A`–`ANAT-301F`), `ANAT-302A`, `ANAT-302B`, `ANAT-302B-FIX.1`, `ANAT-302C`, `ANAT-302C.1`, `ANAT-302UX.1`–`UX.3`, `ANAT-302D`, `ANAT-303A`, `ANAT-303B`, `ANAT-303C`, `ANAT-303D`  
**Authoritative Roadmap Phases:** **Phase 2.3 — Mesh Import and Inspection** (Complete & Closed; see [ANAT_302D_PHASE_2_3_VALIDATION.md](../project/ANAT_302D_PHASE_2_3_VALIDATION.md)) · **Phase 2.4 — Geometry Selection** (Complete & Closed; see [ANAT_303D_PHASE_2_4_VALIDATION.md](../project/ANAT_303D_PHASE_2_4_VALIDATION.md))  
**Next Planned Phases:** Phase 2.5 — Semantic Region Hierarchy (Complete & Closed; see [SEMANTIC_REGIONS.md](SEMANTIC_REGIONS.md) & [ANAT_304D_PHASE_2_5_VALIDATION.md](../project/ANAT_304D_PHASE_2_5_VALIDATION.md)) · Phase 2.6 — Geometry Bindings (Complete & Closed; `ANAT-305A`–`ANAT-305D`; see [GEOMETRY_BINDINGS.md](GEOMETRY_BINDINGS.md) & [ANAT_305D_PHASE_2_6_VALIDATION.md](../project/ANAT_305D_PHASE_2_6_VALIDATION.md)) · Phase 3.1 Dynamic Parameters · Phase 3.2 Deformation Operators · Phase 3.3 Non-destructive Evaluation  
**Status:** Implemented, Verified & Closed for Phase 2.3, Phase 2.4, Phase 2.5 & Phase 2.6 (`ANAT-305A`–`ANAT-305D` Geometry Binding Schema, Transactional Management, Developer Mode Binding Editor & 44-Step Closure Validation)  
**Last Verified Against Codebase:** `2026-12-31`

This document specifies Anatomia's content-addressed, immutable binary mesh asset storage system for user-defined model drafts, its pure-Python Wavefront OBJ validation contract, transactional snapshot integration, HTTP upload/retrieval contracts, security boundaries, and future Phase 3 integration points.

---

## 1. Storage Architecture & Blob Retention Policy

### Directory Layout (Draft-Scoped Immutable Blob Store)

Each editable user-defined draft stores committed mesh asset bytes in a **draft-scoped, write-once, content-addressed blob store** alongside its immutable versioned snapshots (`revisions/<rev_id>/`) and atomic `CURRENT` pointer:

```text
<ANATOMIA_DATA_DIR>/models/drafts/<draft_id>/
  CURRENT                                    # atomic pointer -> {"snapshotId": "rev_<hex>"}
  assets/
    blobs/
      sha256/
        <aa>/                                # first 2 lowercase hex chars of SHA-256
          <sha256_64hex>.blob                # immutable raw uploaded bytes (never original filename)
    .staging/                                # ephemeral temp upload staging (never visible to readers)
  revisions/
    rev_<hex>/
      manifest.yaml
      parameters.yaml
      anatomy.yaml
      profiles.yaml
      materials.yaml
      assets.yaml                            # per-snapshot asset manifest (tracked in modelRevision)
      semantic_regions.yaml                  # optional conceptual region hierarchy (ANAT-304A–304D; tracked in modelRevision, zero mesh refs)
      geometry_bindings.yaml                 # optional geometry binding document (ANAT-305A; tracked in modelRevision, links regionId -> assetId/elementIds)
      components/*.yaml
      presets/*.yaml
```

### Architectural Rationale & Retention Rules

1. **Zero Redundant Byte Copies:** Subsequent metadata, parameter, configuration, or asset commits create new immutable snapshots under `revisions/rev_<next>/` whose `assets.yaml` references the exact same immutable blob under `assets/blobs/sha256/<aa>/<sha256>.blob`.
2. **Historical Snapshot Reproducibility:** Earlier snapshots keep their own `assets.yaml` referencing immutable content-addressed blobs inside the draft. `DraftStorage._cleanup_superseded_artifacts()` and `DraftStorage.recover_draft()` **never** delete `assets/` or `assets/blobs/` (only ephemeral files inside `assets/.staging/` are eligible for recovery cleanup).
3. **No Automatic Garbage Collection (ANAT-301):** Committed blobs are write-once immutable and are never automatically deleted or rewritten.
4. **Fail-Closed Hash Collision / Integrity Protection:** Before reusing an existing blob at `assets/blobs/sha256/<aa>/<sha256>.blob`, `DraftStorage.store_draft_blob()` reads the existing file and verifies exact SHA-256 and byte equality (`existing_bytes == raw_bytes`). Any discrepancy fails closed with `AssetIntegrityError` (`409 asset_integrity_error`) without overwriting disk.
5. **No External Mutable References:** Snapshots may only reference canonical `assets/blobs/sha256/<aa>/<sha256>.blob` paths within their own confined draft root.

---

## 2. Asset Manifest Schema (`assets.yaml`)

Defined and strictly validated by `python_backend/schemas/asset_schema.py` (`parse_asset_manifest()`, `MeshAssetRecord`, `ASSET_MANIFEST_SCHEMA_VERSION = "1.0"`). Kept strictly distinct from procedural configuration (`anatomy.yaml`, `profiles.yaml`) and future semantic bindings.

```yaml
schema_version: "1.0"
assets:
  asset_sha256_0123456789abcdef01234567:
    assetId: "asset_sha256_0123456789abcdef01234567"
    contentSha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    storagePath: "assets/blobs/sha256/01/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.blob"
    originalFilename: "head_scan.obj"
    format: "obj"
    byteLength: 164
    importedAt: "2026-12-30T12:00:00Z"
    validationStatus: "valid"
    metadataSchemaVersion: "1.0"
    bindingStatus: "unbound"
    metadata:
      vertexCount: 4
      texcoordCount: 0
      normalCount: 0
      faceCount: 4
      triangleCount: 4
      quadCount: 0
      ngonCount: 0
      degenerateFaceCount: 0
      duplicateVertexCount: 0
      triangulationPolicy: "fan_ordered"
      bboxMin: [0.0, 0.0, 0.0]
      bboxMax: [1.0, 1.0, 1.0]
      objectNames: ["Pyramid"]
      groupNames: []
      ignoredMaterialReferences: []
      warningCodes: []
```

- **Stable Content-Derived Identity:** `assetId = f"asset_sha256_{content_sha256[:24]}"` verified against the full 64-hex `contentSha256`.
- **Untrusted Original Filename:** Sanitized by `sanitize_display_filename()` (strips POSIX `/` and Windows `\` path prefixes, NULs, ASCII control chars, and Unicode BiDi override characters; bounded to 128 chars) strictly as display metadata — **never** used for filesystem storage paths or HTTP `Content-Disposition` headers.
- **Catalog Isolation:** `load_model_definition()` parses `assets.yaml` whenever present; a corrupted or invalid `assets.yaml` fails loading for that draft only and isolates it cleanly in catalog `errors` without impacting packaged models or sibling drafts.

---

## 3. Safe Wavefront OBJ Parser & Policies (`python_backend/services/obj_mesh_parser.py`)

Implemented strictly on the Python 3.10+ standard library (`parse_and_validate_obj()`, `ObjParserLimits`). **Wavefront OBJ (`format: "obj"`) is the only accepted format**; `gltf`, `glb`, `fbx`, `stl`, and other formats are explicitly rejected (`400 unsupported_asset_format`).

### Resource Budgets (`ObjParserLimits` Defaults)

| Budget | Default Limit | Exceeded Code |
| :--- | ---: | :--- |
| Raw payload bytes (`max_bytes`) | `10 MiB` (`10,485,760`) | `asset_size_exceeded` (`413`) |
| Total lines (`max_lines`) | `2,000,000` | `line_budget_exceeded` (`422`) |
| Vertices (`max_vertices`) | `250,000` | `vertex_budget_exceeded` (`422`) |
| Faces (`max_faces`) | `500,000` | `face_budget_exceeded` (`422`) |
| Triangulated triangles (`max_triangles`) | `500,000` | `triangle_budget_exceeded` (`422`) |
| Polygon complexity (`max_face_vertices`) | `64` vertices/face | `polygon_complexity_exceeded` (`422`) |
| Coordinate magnitude (`max_coordinate_abs`) | `1,000,000.0` | `coordinate_out_of_bounds` (`422`) |

### Explicit Parser Policies

| Topic | Policy | Diagnostic Code(s) |
| :--- | :--- | :--- |
| **Encoding** | Strict UTF-8 (leading BOM stripped). Embedded NUL bytes and invalid UTF-8 rejected. | `binary_nul_byte_rejected`, `invalid_utf8_encoding` |
| **Line continuations (`\`)** | Explicitly rejected to prevent line-folding ambiguity. | `unsupported_line_continuation` |
| **Vertex records (`v`, `vt`, `vn`)** | Finite floats only (`NaN`, `±Inf`, zero homogeneous `w`, and extreme magnitudes rejected). | `malformed_vertex_record`, `non_finite_coordinate`, `coordinate_out_of_bounds` |
| **Face indices (`f`)** | Supports `v`, `v/vt`, `v//vn`, `v/vt/vn` with positive 1-based and negative relative indices (`-1` = most recently defined record). Rejects `0`, out-of-range, `<3` vertices, and repeated vertex indices within a face. | `zero_face_index`, `face_index_out_of_range`, `insufficient_face_vertices`, `duplicate_face_vertex_index`, `malformed_face_record` |
| **Triangulation policy** | Deterministic ordered fan triangulation `fan_ordered` `(0, i, i+1)` for quads and N-gons (`4..64` vertices); source bytes are preserved verbatim without modification. | Info `ngon_faces_triangulated` |
| **Degenerate faces** | Zero-area triangles (`area < 1e-12`) emit a warning when partial; 100%-degenerate meshes are blocked. | Warning `degenerate_faces_detected`, Error `all_faces_degenerate` |
| **Duplicate vertices** | Exact duplicate `(x, y, z)` coordinates are counted informational-only; source bytes remain untouched. | Info `duplicate_vertices_present` |
| **External references (`mtllib`, `usemtl`)** | Treated strictly as untrusted text. Never opened, read, resolved, or executed. Recorded sanitized in `ignoredMaterialReferences` with a non-blocking warning. | Warning `external_material_reference_ignored` |
| **Forbidden / unsupported records** | `call` and `csh` rejected as security violations; free-form curves/surfaces (`vp`, `cstype`, `curv`, `surf`, `l`, `p`, etc.) and unknown keywords rejected. | `forbidden_obj_directive`, `unsupported_obj_record` |
| **Empty geometry** | Meshes with `0` vertices or `0` faces are rejected. | `empty_mesh_vertices`, `empty_mesh_faces` |

---

## 4. Transaction Boundaries, Revisions & Cache Invariance

Asset import executes strictly through `MeshAssetService.import_mesh_asset()` (`python_backend/services/asset_service.py`) delegating to `DraftService.update_draft_files(..., allow_noop=True, invalidate_geometry_caches=False, validate_geometry=False)`:

1. **Pre-lock Checks:** Validates `model_id`, `expectedModelRevision`, `format` (`obj`), filename sanitization, byte length (`413` before buffering on HTTP), read-only protection (`403`), and full in-memory OBJ parsing (`422`).
2. **Unified Lock (`service_lock` → `DraftStorage.draft_lock`):** Re-verifies editable user draft and live `expectedModelRevision` (`409 revision_conflict` on stale/concurrent writer).
3. **Deterministic Duplicate / No-Op Handling:** If `assetId` already exists in committed `assets.yaml`, verifies manifest metadata and on-disk blob byte equality (failing closed on mismatch) and returns `200 OK` with `noOp: true`, `alreadyImported: true`, creating **zero** new snapshots and leaving `modelRevision` untouched.
4. **Immutable Blob Staging & Snapshot Commit:** Persists raw bytes via temp+`fsync`+atomic replace in `<draft_root>/assets/blobs/sha256/<aa>/<sha256>.blob`, writes updated `assets.yaml` into the staged snapshot under `revisions/.staging-<snap>.tmp`, runs full `load_model_definition()` + `validate_model_definition_complete(include_geometry=False)`, promotes the snapshot, and flips `CURRENT` atomically.
5. **Crash & Rollback Safety:** If snapshot staging or `CURRENT` replacement fails (`500`), `CURRENT` and prior snapshots stay untouched (zero orphaned committed references). Interrupted files in `assets/.staging/` are reported non-destructively by `GET /api/models/{id}/validate` (`interrupted_staging_artifacts`) and cleaned safely by `DraftStorage.recover_draft()` without ever deleting committed blobs under `assets/blobs/`.
6. **Revision & Cache Rules:**
   - **`modelRevision`:** Advances when `assets.yaml` is created or modified (because `assets.yaml` is in `TOP_LEVEL_TRACKED_YAML`).
   - **`geometryConfigRevision`:** **Unchanged** when importing unbound assets (`compute_geometry_config_revision()` excludes `assets`).
   - **Procedural Geometry & Shared Caches:** Importing an unbound mesh asset passes `invalidate_geometry_caches=False`, preserving `100%` warm `CompositionEngine` component cache hits (`cacheMisses: []`) and `CompiledMetricGraph` caches, with zero change to procedural geometry.

---

## 5. HTTP API Contracts & Error Codes

### `POST /api/models/{model_id}/assets/import`
Supports two strictly bounded, zero-dependency upload modes:
1. **Raw Binary Upload (`Content-Type: application/octet-stream` or `text/plain`):**
   - Required headers: `Content-Length` (checked `<= 10 MiB` **before** buffering), `X-Expected-Model-Revision: sha256:<64-hex>`, `X-Asset-Format: obj`.
   - Optional header: `X-Original-Filename: <untrusted display name>`.
   - Body: raw OBJ bytes.
2. **JSON Base64 Upload (`Content-Type: application/json`, max body `14 MiB`):**
   - Body: `{ "expectedModelRevision": "sha256:<64-hex>", "format": "obj", "filename": "head.obj", "contentBase64": "..." }`.

- **Success:** `201 Created` (new asset committed) or `200 OK` (`noOp: true, alreadyImported: true`) returning `{ draftId, modelId, modelVersion, asset, imported, noOp, alreadyImported, revision, manifestRevision, modelRevision, geometryConfigRevision, updatedAt, validation }`.
- **Errors (sanitized; never logs uploaded bytes or exposes host paths):**
  - `400`: invalid `model_id`, missing/bad `expectedModelRevision`, `unsupported_asset_format`, `empty_asset_payload`, `invalid_base64`, `invalid_filename`, `invalid_request`
  - `403`: `read_only_model` (packaged/published/deprecated) or `permission_denied`
  - `404`: unknown model
  - `409`: `revision_conflict` (with `currentModelRevision`), `asset_integrity_error` (existing blob conflict)
  - `413`: `asset_size_exceeded` (enforced before unbounded buffering)
  - `422`: OBJ parser/geometry validation error (`non_finite_coordinate`, `zero_face_index`, `face_index_out_of_range`, `forbidden_obj_directive`, `unsupported_obj_record`, `vertex_budget_exceeded`, `all_faces_degenerate`, etc.) with structured `validation` diagnostics
  - `500`: `storage_error` (rolled back atomically)

### `GET /api/models/{model_id}/assets`
Returns committed assets declared in the model's active `CURRENT` snapshot (`{ modelId, draftId, modelVersion, modelRevision, geometryConfigRevision, assets: [...] }`). Packaged models cleanly return `assets: []`.

### `GET /api/models/{model_id}/assets/{asset_id}` (`?includeContent=true|false`)
Resolves strictly from the model's committed `CURRENT` snapshot (`404 asset_not_found` for unknown IDs or other drafts' assets), verifies confinement and SHA-256 + byte length of the on-disk blob (`500 asset_integrity_error` if corrupted/missing, never auto-repairs), and returns `{ modelId, draftId, modelRevision, integrityVerified: true, asset, contentBase64? }`.

### `GET /api/models/{model_id}/assets/{asset_id}/content`
Streams verified raw asset bytes with `Content-Type: application/octet-stream`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, and `Content-Disposition: attachment; filename="<asset_id>.obj"` (never using untrusted `originalFilename`).

### `GET /api/models/{model_id}/assets/{asset_id}/topology` (ANAT-302A)
Strictly read-only source topology inspection endpoint for committed, SHA-256-verified Wavefront OBJ assets (`python_backend/services/mesh_topology.py`, `MeshAssetService.inspect_asset_topology()`). Never mutates disk, snapshots, `CURRENT`, `modelRevision`, `geometryConfigRevision`, procedural geometry, or shared caches.

- **Query Options (defaults favor bounded responses):**
  - `summaryOnly=true|false` (default `false`): returns counts, metrics, diagnostics, and triangulation metadata without element arrays.
  - `includeAdjacency=true|false` (default `false`): when `true`, includes `vertex->edge`, `vertex->face`, `edge->face`, and ordered `face->edge` adjacency lists.
  - `includeTriangles=true|false` (default `false`): when `true`, includes paginated derived `fan_ordered` triangles with source polygon provenance.
  - `offset` (default `0`, integer `>= 0`) and `limit` (default `1000`, integer `1..5000`; out-of-range values return `400 invalid_request`).
  - `elementKind=all|vertices|edges|faces|triangles` (default `all`): restricts paginated payload to one element collection for efficient large-mesh streaming.
- **Response Contract (`topologySchemaVersion: "1.0"`, `identityScope: "immutable_asset_content"`):**
  - Returns `{ modelId, draftId, modelRevision, integrityVerified: true, assetId, contentSha256, topologySchemaVersion, identityScope, identityContract, assetSummary, summaryOnly, includeAdjacency, includeTriangles, counts, metrics, diagnostics, diagnosticSummary, elements?, triangulation, pagination }`.
- **Errors:** `400` (`invalid_model_id`, `invalid_asset_id`, `invalid_request`, `unsupported_asset_format`), `403` (`permission_denied`), `404` (`model_not_found`, `asset_not_found` incl. cross-draft or packaged models), `422` (`edge_budget_exceeded` / OBJ validation failure), `500` (`asset_integrity_error` on missing/tampered/symlinked blobs, never exposing absolute host paths).

---

## 6. Read-Only Source Topology Inspection Contract (ANAT-302A)

Implemented strictly on the Python standard library in `python_backend/services/mesh_topology.py` reusing `parse_and_validate_obj(..., collect_topology=True)`.

### Stable Element Identity Rules
- Scoped strictly to `(contentSha256, topologySchemaVersion: "1.0", elementKind, zeroBasedIndex)`:
  - **Vertex:** `v:<source_index>` — original 0-based OBJ vertex order (duplicate coordinates are **not** welded).
  - **Edge:** `e:<canonical_edge_index>` — 0-based index of unique undirected endpoint pairs `(min(va, vb), max(va, vb))` sorted lexicographically.
  - **Face:** `f:<source_polygon_index>` — original 0-based OBJ polygon face order with ordered vertex perimeter.
- **Stability Boundaries:** IDs are deterministic and stable across repeated calls, duplicate re-imports, and cold backend restarts for the exact same immutable asset bytes and topology schema version. They are **not** guaranteed stable across mesh edits, changed re-imports, or topology remapping, and **never** use GPU vertex/index buffer indices.

### Source Topology, Adjacency & Triangulation Provenance
- **Adjacency Tables:** `face->edge` (ordered around polygon perimeter `(v_0->v_1, ..., v_{k-1}->v_0)`), `edge->face` (sorted source face indices), `vertex->edge` (sorted canonical edge indices), and `vertex->face` (sorted source face indices).
- **Source vs. Derived Triangles:** Source polygons (`f:<index>`) are preserved separately from render-only triangles generated via ANAT-301's `fan_ordered` `(0, i, i+1)` policy. Each derived triangle records `{ triangleIndex, sourceFaceIndex, sourceFaceId, faceTriangleIndex, vertexIndices, vertexIds, degenerate }`. Derived triangle indices are **never** stable semantic-binding identities.
- **Known Triangulation Limitation:** Ordered fan triangulation does **not** guarantee geometrically accurate rendering for concave polygons (explicitly flagged via `triangulation.identityNote` and informational diagnostic `concave_fan_triangulation_note`).

### Topology Diagnostics & Severity Rules
Computed iteratively (using `collections.deque` BFS with zero recursion) under bounded budgets (`ObjParserLimits` + `DEFAULT_MAX_TOPOLOGY_EDGES = 1,500,000`, sample `elementIds` capped at `16` per diagnostic):
- **Errors (`severity: "error"`):** Fatal integrity or parse/budget failures fail closed before returning topology (`422` / `500 asset_integrity_error`).
- **Warnings (`severity: "warning"`):**
  - `non_manifold_edges_detected` — canonical edges incident to `> 2` source polygons.
  - `inconsistent_face_winding` — manifold interior edges (degree `2`) traversed in the identical directed half-edge orientation by both adjacent polygons.
  - `isolated_vertices_detected` — source vertices referenced by `0` source polygons.
  - `degenerate_polygons_detected` — source polygons containing at least one zero-area derived triangle (`area < 1e-12`).
  - `external_material_reference_ignored` — carried from OBJ parser when `mtllib`/`usemtl` declarations exist.
- **Information (`severity: "info"`):**
  - `boundary_edges_present` — canonical edges incident to exactly `1` source polygon.
  - `multiple_connected_components` — source vertex-edge graph `G=(V, E)` contains `> 1` connected component (reports both `connectedComponents` over all `V` and `surfaceConnectedComponents` excluding isolated vertices).
  - `concave_fan_triangulation_note` — present when quads or N-gons exist.
  - `duplicate_vertices_present` — exact duplicate `(x, y, z)` positions preserved without welding.
  - `euler_characteristic_caveat` — raw `V - E + F` is always reported in `metrics.eulerCharacteristic`, with `eulerApplicable: true` only when `nonManifoldEdges == 0` and `isolatedVertices == 0`.

---

## 7. Developer Mode Mesh Import & Asset Selection UI (ANAT-302B)

Implemented in `src/api/backendClient.ts`, `src/workspaces/developer/draftMeshAssets.ts`, `src/workspaces/developer/DraftMeshAssetsPanel.tsx`, `src/workspaces/developer/DeveloperWorkspace.tsx`, and `src/App.tsx`:

- **Typed Frontend API Client (`src/api/backendClient.ts`):**
  - `validateLocalMeshAssetFile()` performs early UX checks (non-empty, `<= 10 MiB`, `.obj` extension); backend parsing, SHA-256, filename sanitization, bounds, and authorization remain authoritative.
  - `importDraftMeshAsset()` prefers raw binary upload (`Content-Type: application/octet-stream`, `X-Expected-Model-Revision`, `X-Asset-Format: obj`, ASCII-safe `X-Original-Filename` or UTF-8 query fallback, `AbortSignal`), rejecting empty (`400`) and `> 10 MiB` (`413`) files before network transmission.
  - `listDraftMeshAssets()`, `fetchDraftMeshAssetMetadata()`, and `fetchDraftMeshAssetTopologySummary()` (strictly `GET .../topology?summaryOnly=true`, never fetching full adjacency or large element arrays) surface structured `MeshAssetApiError` across HTTP `400`, `403`, `404`, `409`, `413`, `415`, `422`, and `500`.
- **UI States & Conflict/Cancellation Behavior (`DraftMeshAssetsPanel.tsx` & `DeveloperToolbar.tsx`, updated in `ANAT-302C.1`):**
  - The top `DeveloperToolbar` **Import Mesh** button (`data-toolbar-import-mesh="true"`) is enabled for editable user-defined drafts and scrolls to / focuses the single existing OBJ file input inside `DraftMeshAssetsPanel` strictly once per click (never calling `input.click()` programmatically, so only direct interaction with the native Choose file control opens the OS chooser). For packaged, published, deprecated, broken, or unselected states, it stays disabled with an accurate reason tooltip (never `"planned for a future milestone"`), while `DraftMeshAssetsPanel` links directly to existing **Create Draft to Import** / **Select Model / Draft** workflows.
  - Accessible `.obj` file picker + explicit **Import OBJ** button (never auto-uploads on selection; disabled for packaged/published/deprecated/broken models and while uploading to prevent duplicate submissions).
  - Honest busy state (`Uploading & validating OBJ...`) with **Stop Waiting** (`AbortController.abort()`) and explicit caveat that aborting in the client does not guarantee the backend did not already commit the import; **no fake percentage progress bar** (not supported by `fetch()`).
  - On HTTP `409 revision_conflict`, preserves the staged local file, displays `currentModelRevision`, offers **Reload Latest**, and enables explicit **Retry Import OBJ** only after reload (never auto-retries).
  - Fetches active-snapshot assets, preserves selected `assetId` when still present after refresh (clearing if absent), displays read-only `summaryOnly=true` topology counts/metrics/diagnostics and the `fan_ordered` concave-polygon caveat as plain text (zero raw HTML injection, zero raw-byte browser storage, zero delete/rename controls).
  - Integrates pending staged files / active uploads into Developer Mode's unsaved-changes model-switch guard while keeping `selectedAssetId` independent of `activeComponentId`, `previewOverrideMesh`, camera pose, visualization preferences, dirty configuration edits (`DraftConfigurationEditor` preserves edits when only `modelRevision` advances with unchanged `geometryConfigRevision`), and Sculpt Mode.
- **Verification Disclosure:** Verified via Node/React SSR unit tests (`tests/frontend/draft_mesh_assets.test.ts`) and live HTTP subprocess E2E (`tests/e2e/developer_mesh_import_and_inspection.test.ts`). Interactive browser file-picker DOM events, WebGL viewport rendering, and Electron desktop GUI packaging remain unverified in headless runs.

---

## 8. Imported Mesh Visualization & Topology Overlays (ANAT-302C)

Implemented strictly read-only in `src/workspaces/developer/importedMeshPreview.ts`, `src/api/backendClient.ts`, `src/components/Viewport3D.tsx`, `src/workspaces/developer/DraftMeshAssetsPanel.tsx`, `src/workspaces/developer/DeveloperWorkspace.tsx`, and `src/App.tsx` (zero new backend endpoints required):

- **Data Contract & Identity Verification:** Downloads verified immutable OBJ bytes via `GET /api/models/{id}/assets/{assetId}/content` (`fetchDraftMeshAssetContent()`) alongside authoritative `GET .../topology?summaryOnly=true` (`fetchDraftMeshAssetTopologySummary()`), avoiding unnecessary multi-megabyte JSON topology transfers while cross-verifying `assetId`, `contentSha256` (client-side Web Crypto SHA-256 when available), `topologySchemaVersion === "1.0"`, `identityScope === "immutable_asset_content"`, and exact source vertex/face/edge/triangle/boundary/non-manifold/isolated counts before rendering. Bounded paginated element retrieval (`fetchDraftMeshAssetTopologyPage()` / `fetchBoundedTopologyElements()`) is also available for explicit bounded inspection without assuming `limit=5000` covers an entire large mesh.
- **Deterministic Source Topology & Triangulation Provenance:** `decodeImportedObjForPreview()` preserves original source vertex order (`v:0..v:(V-1)`, no welding), original source polygon order (`f:0..f:(F-1)`, supporting positive and negative OBJ indices), and lexicographically sorted canonical undirected edges (`e:0..e:(E-1)`). Derived render triangles use ANAT-301's `fan_ordered` `(0, i, i+1)` policy with explicit `triangleToSourceFace` and `triangleLocalIndex` provenance arrays; concave N-gon triangulation remains a documented limitation and derived triangles are never treated as stable semantic identities.
- **Client Resource Budgets & Explicit Partial Inspection Mode (`DEFAULT_IMPORTED_MESH_BUDGETS`):**
  - Hard reject ceilings: `10 MiB`, `250,000` vertices, `500,000` faces/triangles, `1,500,000` edges, `64` vertices/polygon.
  - Full-render client ceilings: `100,000` vertices, `150,000` source polygons, `300,000` canonical edges, `200,000` derived triangles. Meshes exceeding full-render ceilings automatically enter an explicitly labeled **Partial Inspection Mode** displaying exact rendered vs. source counts — never silently rendering a truncated mesh as complete.
- **Viewport Isolation, Overlays & GPU Lifecycle (`Viewport3D.tsx`):**
  - Renders inside a dedicated `importedAssetPreviewGroup` (`DeveloperImportedAssetPreview`) completely isolated from procedural `developerPreviewGroup`, `previewOverrideMesh`, and Sculpt `characterGroup`.
  - Explicit **Preview Imported Mesh** / **Return to Procedural Preview** switching never silently replaces procedural previews on asset selection and preserves camera pose, orbit target, `visualizationMode`, `showVertices`, component visibility, `activeComponentId`, dirty configuration edits, and Sculpt Mode. A deliberate **Fit Imported Mesh** action frames the imported mesh on demand.
  - Supports shaded surface (optional flat per-source-polygon tinting to distinguish quads/N-gons from derived triangles), canonical source polygon perimeter edges (without fake fan diagonals), source vertices, optional boundary (amber) and non-manifold (crimson) edge highlights, and a color legend.
  - Monotonic `AbortController` guards (`createImportedMeshPreviewGuard()`) cancel stale loads and dispose owned `BufferGeometry` instances (`sourceEdgesGeometry`, `boundaryEdgesGeometry`, `nonManifoldEdgesGeometry`, `sourceVerticesGeometry`, `shadedGeometry` — detaching shared position attributes cleanly) on asset/model switch, close/reopen, and unmount; `Viewport3D` disposes all 7 dedicated imported-asset materials on unmount without touching procedural or Sculpt GPU resources.
- **Manual Verification Requirement:** Automated Node/React SSR tests (`tests/frontend/imported_mesh_visualization.test.ts`) and live HTTP subprocess E2E (`tests/e2e/imported_mesh_visualization.test.ts`) verify decoding, provenance, budgets, disposal, and API contracts, but interactive browser WebGL rendering, live canvas inspection, and Electron GUI packaging remain unverified in headless environments and require manual runtime verification.

---

## 9. Session-Local Geometry Selection, Interactive Picking & Visual Overlays (Phase 2.4 — ANAT-303A, ANAT-303B & ANAT-303C)

Implemented strictly read-only and in-memory on the frontend in `src/workspaces/developer/geometrySelection.ts` (`ANAT-303A`), `src/workspaces/developer/geometryPicking.ts` (`ANAT-303B`/`ANAT-303C`), and `src/workspaces/developer/geometrySelectionOverlay.ts` (`ANAT-303C`), integrated into `DeveloperWorkspaceState.ts`, `DeveloperToolbar.tsx`, `DeveloperWorkspace.tsx`, `DraftMeshAssetsPanel.tsx`, `Viewport3D.tsx`, `modelSelectionState.ts`, `draftLifecycle.ts`, and `App.tsx` (zero backend changes, zero persistence, zero source-mesh mutation):

- **Authoritative Identity Tuple (`ANAT-303A`):** `(assetId, contentSha256, topologySchemaVersion: "1.0", elementKind, elementId)` bound strictly to an active `GeometrySelectionScope` (`modelId`, `assetId`, `contentSha256`, `topologySchemaVersion`, and authoritative source `bounds` `{ vertexCount, edgeCount, faceCount }` from `GET .../topology?summaryOnly=true`). Canonical zero-based source IDs only (`v:<source_index>`, `e:<canonical_edge_index>`, `f:<source_polygon_index>`). GPU buffer indices and derived render triangle indices are never stored as selection identities.
- **Interactive Picking Architecture & Identity Mapping (`ANAT-303B`):**
  - **Faces (`f:<source_polygon_index>`):** Raycasts `THREE.Raycaster` against `preview.geometries.shadedGeometry` using `THREE.DoubleSide` (matching displayed `importedSolidMat`/`importedPolyFaceMat` visibility for open shells) and maps `hit.faceIndex` through `preview.provenance.triangleToSourceFace` with strict bounds verification against `scope.bounds.faceCount`. Tie-broken by `(hitDistance, sourceIndex)`.
  - **Vertices (`v:<source_index>`):** Projects original source vertices (`sourceVerticesGeometry`) through the active camera and CSS viewport bounds using a scale- and DPR-independent `10px` CSS radius (`DEFAULT_VERTEX_PICK_THRESHOLD_PX`). Rejects vertices outside camera near/far clip planes or viewport bounds. Tie-broken deterministically by `(screenDistancePx, hitDistance, sourceIndex)` (deterministically resolving duplicate-position vertices to the lowest source index).
  - **Edges (`e:<canonical_edge_index>`):** Projects strictly `preview.canonicalTopology.edgeEndpoints` (original source polygon perimeter edges only — **never** `fan_ordered` internal diagonals), performs view-space near/far plane segment clipping, computes perspective-correct closest 3D points on projected 2D segments (handling zero-length projected segments safely) within a `7px` CSS threshold (`DEFAULT_EDGE_PICK_THRESHOLD_PX`), and tie-breaks deterministically by `(screenDistancePx, hitDistance, sourceIndex)`.
  - **Occlusion Policy:** When the solid shaded surface is displayed (`Solid`, `Solid + Wireframe`), vertex/edge picking runs `'surface'` candidate-ray occlusion testing strictly on the sorted screen-threshold candidate subset (capped at `MAX_OCCLUSION_CANDIDATES = 64`) against `shadedGeometry` to reject back-side elements hidden behind opaque faces. In wireframe-only modes (`Wireframe`, `Wireframe + Vertices`), back-side wireframe geometry is visually exposed, so `'through'` mode allows picking any visible element with deterministic depth/index tie-breaking.
- **Modifier Semantics, Clear Controls & Input Safety (`ANAT-303C`):**
  - `resolveSelectionModifierMode()` + `createViewportPickPointerTracker()` (`<= 4px` CSS drag threshold, unobstructed `OrbitControls`) enforce deterministic modifier precedence (`Ctrl/Cmd > Alt > Shift > Plain`):
    - **Plain primary click:** Replace active-kind selection (`selectGeometryElement`); empty-canvas click clears active kind only (`clearGeometrySelectionKind`).
    - **Shift+click:** Add hit to active-kind selection (`addGeometryElement`); empty-canvas click preserves selection.
    - **Ctrl+click / Cmd+click (macOS):** Toggle hit (`toggleGeometryElement`); empty-canvas click preserves selection.
    - **Alt+click:** Remove hit (`removeGeometryElement`, conflict-free with `OrbitControls`); empty-canvas click preserves selection.
    - **Drag/orbit, wheel, right/middle click, multi-touch, UI overlay click, mid-click context change:** Zero selection change.
  - `DraftMeshAssetsPanel` provides accessible **Clear Vertices/Edges/Faces** and **Clear All** actions (`aria-label`, disabled states), active tool, counts, last picked ID, modifier guidance, and matching color legend — never marking drafts dirty or persisting selection.
- **Visual Selection Overlays, Budgets & GPU Lifecycle (`ANAT-303C`):**
  - `Viewport3D.tsx` mounts a dedicated `DeveloperImportedSelectionOverlay` group (`importedSelectionOverlayGroup`) completely isolated from `importedAssetPreviewGroup`, `developerPreviewGroup`, and Sculpt `characterGroup`. Returning to procedural preview or Sculpt Mode hides selection highlights without mutating selection state or geometry.
  - `buildGeometrySelectionOverlayBundle()` allocates strictly overlay-owned `BufferGeometry`/`Float32Array` buffers: selected source vertices (`#38bdf8` active / `#0284c7` subtle), selected canonical perimeter edges (`#22d3ee` active / `#0891b2` subtle, zero fan diagonals), and selected source polygon faces (`#38bdf8` active `opacity: 0.42` / `#0ea5e9` subtle `opacity: 0.16`, `DoubleSide`, `depthTest: true`, `depthWrite: false`, `polygonOffset: -2/-2` expanding every derived triangle mapped via `triangleToSourceFace`).
  - **Bounded Overlays (No Silent Truncation):** Enforces `DEFAULT_SELECTION_OVERLAY_BUDGETS` (`25,000` selected vertices, `50,000` selected edges, `25,000` selected faces, `50,000` overlay face triangles, `150,000` total overlay buffer vertices). Exceeding any budget returns `status: 'budget_exceeded'`, `truncated: false`, zero geometries, and surfaces an explicit UI notice (`data-geometry-selection-limit-notice="true"`). Disabled on Partial Inspection Mode, stale scopes, and disposed previews.
  - **GPU Disposal Safety:** Overlay bundles and all 6 selection materials are disposed cleanly on selection change, asset/model switch, preview disposal, draft close/reopen, WebGL context loss, and unmount without ever touching shared imported, procedural, or Sculpt GPU resources.
- **Manual Verification Disclosure:** Node/React SSR unit tests (`tests/frontend/geometry_selection_overlays.test.ts`, `geometry_picking.test.ts`, and `geometry_selection.test.ts`) verify modifier semantics, Three.js raycasting/projection, overlay geometry construction, budget refusal, and GPU disposal deterministically (`ANAT-303B` picking was manually confirmed in browser), while live browser WebGL visual rendering of `ANAT-303C` overlays, z-fighting appearance across HiDPI displays, and Electron desktop runtime remain unverified in headless runs.

---

## 10. Security Assumptions & Future Phase 3 Integration Points

- **Local API Trust Model:** Uses Anatomia's existing localhost-only (`127.0.0.1`) HTTP server with origin allow-listing (`localhost` / `127.0.0.1` / `null` for Electron `file://`).
- **Untrusted Inputs:** Uploaded bytes, filenames, MIME types, and `mtllib`/`usemtl` declarations are treated as strictly untrusted and never executed, logged verbatim, rendered as HTML, stored in browser persistence, or resolved against the host filesystem.
- **Future Integration Points (Not Implemented Yet):**
  - **Phase 2.5 Semantic Region Hierarchy:** Persistent anatomical region definitions referencing verified `(assetId, contentSha256, topologySchemaVersion)` alongside stable `v:*`, `e:*`, and `f:*` source element IDs from Phase 2.4 (see [ANAT_303D_PHASE_2_4_VALIDATION.md](../project/ANAT_303D_PHASE_2_4_VALIDATION.md)).
  - **Phase 2.6 Geometry Bindings:** Declarative bindings transitioning `unbound` parameters/assets to runtime geometry drivers while never storing derived triangle or GPU buffer indices.
