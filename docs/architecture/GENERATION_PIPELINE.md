# Generation Pipeline

This document traces the **actual implemented** procedural mesh generation, caching, transport, rendering, and OBJ export pipeline.

## End-to-End Flow

```mermaid
sequenceDiagram
  autonumber
  participant UI as ControlDock / App.tsx
  participant VP as Viewport3D.tsx
  participant Client as backendClient.ts
  participant API as APIRouter / GenerationService
  participant Comp as CompositionEngine
  participant Head as HumanHeadPlugin
  participant Body as HumanBodyPlugin

  UI->>VP: Updated modelId/modelDetail/values/appearance/resolution
  VP->>VP: Invalidate on model switch, dedupe key, 65ms debounce + AbortController + async guard
  VP->>Client: generateModelMesh(buildModelGenerationRequest(...))
  Client->>API: POST /api/models/{modelId}/generate
  API->>API: Merge face < body < values & sanitize
  API->>Comp: generate(model, values, GenerationOptions)
  Comp->>Comp: Resolve deps & topological order

  alt Head cache miss
    Comp->>Head: generate(model, params, options, {})
    Head->>Head: compute_head_metrics() (cached CompiledMetricGraph)
    Head->>Head: Build bust, ears, brows, lashes, eye transforms
    Head->>Head: Emit neck_base AttachmentPoint
    Head-->>Comp: ComponentOutput(head)
    Comp->>Comp: MeshData.validate() & cache
  else Head cache hit
    Comp-->>Comp: Reuse cached ComponentOutput(head)
  end

  opt Body enabled
    Comp->>Comp: Validate neck_base (name, kind, space)
    alt Body cache miss
      Comp->>Body: generate(model, params, options, {neck_base})
      Body->>Body: compute_body_metrics() (cached CompiledMetricGraph)
      Body->>Body: Build torso, leftArm, rightArm, leftLeg, rightLeg
      Body-->>Comp: ComponentOutput(body)
      Comp->>Comp: MeshData.validate() & cache
    else Body cache hit
      Comp-->>Comp: Reuse cached ComponentOutput(body)
    end
  end

  Comp-->>API: AssemblyResult (cacheHits, cacheMisses, groundY, ms)
  API->>API: Pack Float32/Uint32 arrays as base64 payloads
  API-->>Client: JSON response (components + optional legacy head/body)
  Client->>VP: DecodedModelMesh (components + normalized parts + dispose())
  VP->>VP: Validate compatibility, dispose old meshes, mount parts/transforms, re-ground floor, requestRender()
```

## Procedural Geometry Systems (What Actually Exists)

### 1. Head & Bust (`python_backend/plugins/human/head.py`)
`HumanHeadPlugin.generate()` consumes `anatomy.yaml` (`derivedHeadMetrics`, `eyebrows`, `eyelashes`, `ears`, `headSculpt`) and `profiles.yaml` (`head`):
- **Cross-section lofting:** `_build_profile_stations()` constructs `ProfileStation` keyframes along the vertical profile (`s ∈ [0, 1]`), interpolated via Catmull-Rom splines (`_sample_station`). Cross-sections use asymmetric superellipse-like shaping (`_evaluate_cross_section`) with distinct front (`faceFlat`) and back (`backFullness`) exponents.
- **Anatomical sculpting:** Per-vertex deformation applies localized Gaussian/smoothstep displacements for brow ridge, eye sockets/lids, nose bridge/bump/tip/nostrils, philtrum, lips (with vertex-color lip tint blended against `skin_tone_hex`, `lip_color_hex`, and `lip_intensity`), cheekbones, jaw angle, chin, Adam's apple, sternocleidomastoid/neck contours, and clavicles.
- **Trimming for assembly:** When `options.include_body` is `True` (`trimForAssembly` capability), the bust terminates at the neck base instead of extending down to the shoulders/chest, and emits `neck_base` (`AttachmentPoint`, `kind="elliptic_ring"`, `space="world"`).
- **Sub-meshes:**
  - `bust` (head + neck, or head + bust when body disabled)
  - `leftEar` / `rightEar` (`_build_ear_geometry()` placed via `_find_side_surface_x_at()`)
  - `leftBrow` / `rightBrow` (`_build_eyebrow_geometry()` strand ribbons anchored via `_find_front_surface_at()`)
  - `leftLash` / `rightLash` (`_build_eyelash_geometry()` upper/lower curved strand ribbons)
- **Eye transforms (not a mesh from head plugin):** Returned in `metadata["leftEye"]` and `metadata["rightEye"]` as `{ "position": [x, y, z], "radius": r }`. Three.js renders these with a shared unit sphere scaled by `radius`; Wavefront OBJ export generates spheres using `build_uv_sphere()`.

### 2. Full Body (`python_backend/plugins/human/body.py`)
`HumanBodyPlugin.generate()` consumes `anatomy.yaml` (`derivedBodyMetrics`, `bodySculpt`), `profiles.yaml` (`body`), and the upstream `neck_base` `AttachmentPoint`:
- **Torso (`_build_torso`):** 9-station Catmull-Rom loft (`LoftStation`) anchored directly to `neck_base.position` and `dimensions` (`rx`, `rzFront`, `rzBack`), deformed for clavicles, trapezius, pectorals, bust volume, waist/ribs, glutes, and pelvic cleft.
- **Arms & Hands (`_build_arm`):** Lofted shoulder→elbow→wrist→palm tube plus 5 tapered articulated digits (4 fingers + thumb via `build_tapered_tube()`), merged via `merge_meshes()`.
- **Legs & Feet (`_build_leg`):** Lofted hip→thigh→knee→calf→ankle→foot tube plus 5 tapered toes, merged via `merge_meshes()`.
- **Grounding metadata:** Returns `soleY` and `topY` in `ComponentOutput.metadata`. `CompositionEngine` sets `ground_y = soleY` when `body` is present, else `head.bust.bbox_min[1]`, and falls back to the minimum `mesh.bbox_min[1]` across all generated component meshes for non-human models without `head`/`body`. `ComponentOutput.__post_init__` automatically sums `vertex_count` and `triangle_count` from `meshes` when omitted by a component plugin.

### 3. Shared Geometry Primitives (`python_backend/core/mesh.py`)
- `MeshData` stores flat `array('f')` positions/uvs/normals/colors and `array('I')` triangle indices.
- `finalize()` computes area-weighted smooth vertex normals (`compute_vertex_normals()`) and axis-aligned bounding box (`compute_bounding_box()`).
- `validate()` verifies divisible-by-3 lengths, UV/normal/color counts, in-bounds indices, and finite bbox coordinates.
- `to_payload()` base64-encodes little-endian binary buffers directly from `array.tobytes()`.

### 4. Caching, Geometry Revision & Partial Regeneration (`python_backend/models/composition.py`)
- Per-component LRU cache (`max_cache_entries = 32`), thread-safe via `threading.Lock`.
- Cache key is SHA-256 of:
  - model data fingerprint derived from `compute_geometry_config_revision(model)` (`model_id`, `model_version`, `coordinateSystem`, `anatomy`, `profiles`, `resolutions`, and component geometry/plugin/attachment metadata; exposed externally as `geometryConfigRevision` on `ModelSummary`/`ModelDetail`)
  - component ID
  - relevant parameter subset (`component == cid` OR `cid in affects_components` OR `scope == "global"`, excluding `bindingStatus == "unbound"` parameters)
  - capability-gated options (`resolution`; `trimForAssembly` for `include_body`; `lipTint` for lip/skin hex & intensity)
  - serialized upstream attachments
- **Practical effect:** Editing a body-only parameter (including `height`, `muscleTone`, `bodyWeight`, `waistWidth`, and `armLength` — all `scope: component` with `affectsComponents: [body]`) hits the cached `head` output and rebuilds only `body`. Editing a head parameter that shifts `neck_base` invalidates both `head` and `body`.
- **Geometry-Affecting Config Edits, Tier C Validation, Isolated Preview & Transactional Save (`ANAT-224E.2A` / `ANAT-224E.2B`):**
  - `compute_geometry_config_revision()` (`python_backend/schemas/model_schema.py`) is the single source of truth shared by `ModelSummary`/`ModelDetail` (`geometryConfigRevision`) and `CompositionEngine._data_fingerprint()`. Metadata-only (`ANAT-223`, with `include_geometry_caches=False` in `DraftService.update_draft_metadata()` fixed in `ANAT-224E.5`), lifecycle-only (`ANAT-224D.3B/C`), unbound binary mesh asset imports (`ANAT-301`, `POST /api/models/{id}/assets/import` committing `assets.yaml` with `invalidate_geometry_caches=False`), read-only imported-mesh topology inspections (`ANAT-302A`–`302D`, closed in [ANAT_302D_PHASE_2_3_VALIDATION.md](../project/ANAT_302D_PHASE_2_3_VALIDATION.md)), session-local Phase 2.4 geometry selection, picking, and visual overlays (`ANAT-303A`–`303D`, closed in [ANAT_303D_PHASE_2_4_VALIDATION.md](../project/ANAT_303D_PHASE_2_4_VALIDATION.md) and [MESH_ASSET_STORAGE.md](MESH_ASSET_STORAGE.md)), and optional conceptual `semantic_regions.yaml` documents & transactional region mutations (`ANAT-304A`–`304D`, committing with `invalidate_geometry_caches=False` and `validate_geometry=False`, closed in [ANAT_304D_PHASE_2_5_VALIDATION.md](../project/ANAT_304D_PHASE_2_5_VALIDATION.md) and [SEMANTIC_REGIONS.md](SEMANTIC_REGIONS.md)), optional persistent `geometry_bindings.yaml` documents & transactional binding mutations (`ANAT-305A`–`305D`, excluded from `compute_geometry_config_revision()`, committing with `invalidate_geometry_caches=False` and `validate_geometry=False`, and validated via invocation-local asset caches without populating `CompositionEngine` or `_GRAPH_CACHE`, closed in [ANAT_305D_PHASE_2_6_VALIDATION.md](../project/ANAT_305D_PHASE_2_6_VALIDATION.md) and [GEOMETRY_BINDINGS.md](GEOMETRY_BINDINGS.md)), and optional persistent `parameter_targets.yaml` documents (`ANAT-306A`, excluded from `compute_geometry_config_revision()` and validated strictly read-only without executing deformation or touching `CompositionEngine` / `_GRAPH_CACHE`, see [PARAMETER_TARGETS.md](PARAMETER_TARGETS.md)) leave `geometryConfigRevision` invariant and preserve `100%` component cache hits (`cacheMisses: []`), whereas geometry-affecting edits (`anatomy`, `profiles`, `resolutions`, `coordinateSystem`, or component geometry metadata) advance `geometryConfigRevision` and flow into frontend `buildGenerationCacheKey()`, `buildDeveloperPreviewCacheKey()`, and `doesParameterSchemaChangeAffectPreview()`.
  - `python_backend/services/geometry_validator.py` implements **Tier C geometry-output validation** over every generated component mesh: full per-vertex finite scan (closing `MeshData.validate()`'s `NaN` blind spot when `positions[0]` is finite), index/UV/normal/color/bbox/budget/attachment checks, baseline-aware polar-cap degeneracy thresholds (`<= 7%` info, `> 7%` warning, `> 25%` blocking error), and family-specific `validate_assembly_geometry()` checks (including `human` `neck_base` seam alignment, eye transforms, and body grounding).
  - `python_backend/services/config_preview.py` (`POST /api/models/{model_id}/configuration/preview`) executes non-destructive candidate previews for editable user-defined drafts (supporting combined bounded numeric coefficients, existing derived metric expression formulas, and indexed profile numeric shaping in a single request) on an in-memory deep-copied `ModelDefinition` using an isolated `CompositionEngine(registry, max_cache_entries=0)` (`use_cache=False`, `low` resolution) wrapped in `isolated_metric_graph_evaluation()` (`plugins/human/metrics.py` thread-local `_GRAPH_CACHE` bypass), running Tier A, Tier B (including full AST + bounded boundary sampling + profile invariants), and Tier C validation without modifying disk files, snapshots, packaged models, user presets, or shared generation/metric caches. `Viewport3D` mounts the active preview via `previewOverrideMesh` while retaining `savedDevDecoded` so **Discard** restores the saved geometry instantaneously with zero network refetch or camera jump.
  - `DraftService.update_draft_configuration()` (`PATCH /api/models/{model_id}/configuration`) commits bounded numeric anatomical coefficient, existing derived-metric expression, and indexed profile numeric shaping edits atomically (including combined cross-file `anatomy.yaml` + `profiles.yaml` transactions, validated end-to-end in [ANAT_224E_VALIDATION.md](../project/ANAT_224E_VALIDATION.md) and closed in [ANAT_226_PHASE_2_2_VALIDATION.md](../project/ANAT_226_PHASE_2_2_VALIDATION.md)) strictly inside `DraftService.update_draft_files()`'s unified transaction lock: re-verifies `expectedModelRevision`, runs complete-draft validation (`python_backend/services/draft_validator.py:validate_model_definition_complete()`, covering schema, plugin, configuration, AST + bounded boundary expression validation, profile invariants, dependency integrity, and isolated non-caching low-res Tier C geometry/attachment validation per `ANAT-225A`/`225B`), blocks unsafe geometry with HTTP `422` (`geometry_validation_failed`, leaving disk/revisions/caches untouched), passes non-blocking warnings through (`valid_with_warnings`), stages updated YAML files into one immutable snapshot, commits via `CURRENT`, advances `modelRevision` and `geometryConfigRevision`, and surgically invalidates only the affected model's caches (`ModelLoader`, `CompositionEngine`, and `CompiledMetricGraph`) so Developer Mode, reopen/cold-restart reloads from `CURRENT`, and `ParameterDependencyService` immediately reflect the committed configuration. Non-geometry transactional saves (`update_draft_files()` with `validate_geometry=False`) also execute complete schema/plugin/expression/profile/dependency validation without unnecessary geometry regeneration or geometry-cache eviction on metadata/lifecycle edits.
  - **Hardened Derived Metric Expression Validation (`ANAT-224E.3A`):** `load_model_definition()` (`python_backend/models/loader.py`) delegates to `python_backend/services/expression_validator.py` using plugin-declared `get_expression_sections()` and `get_required_metric_outputs()`, exposing strictly bound numeric parameters (`float`/`integer`, `bindingStatus != "unbound"`) to match `plugins/human/metrics.py` runtime evaluation, enforcing iterative AST complexity/depth/cycle/exponentiation limits in `core/expressions.py`, and evaluating bounded representative boundary samples (`defaults`, `all_min`, `all_max`, `param_min:<id>`, `param_max:<id>`) before any model enters `ModelLoader`'s cache.
  - **Profile Schema, Station Invariants, Editing & Attachment Validation (`ANAT-224E.4A` / `ANAT-224E.4B`):** `load_model_definition()` and `ModelService` invoke `python_backend/services/profile_validator.py:validate_model_profiles()` against plugin-declared `ModelFamilyPlugin.get_profile_schema()` / `validate_profiles()` hooks, and `HumanFamilyPlugin.validate_configuration()` reuses the exact same rules during configuration preview and transactional save. `ANAT-224E.4B` extends `POST /api/models/{model_id}/configuration/preview` and `PATCH /api/models/{model_id}/configuration` to accept strictly allow-listed numeric profile scalars and indexed `stations` patches (`apply_profile_updates_to_yaml()` staged via `DraftService.update_draft_files()`), preserving fixed station counts/order/`s`/landmarks/`mult`/digits/`digitSegsRatio` while advancing `geometryConfigRevision` and surgically invalidating affected caches. `geometry_validator.py:_validate_attachment()` validates finite/positive attachment scale, extreme position offsets (`|coord| <= 100`), positive radii, and `model.coordinate_system` convention matching (`units`/`upAxis`/`forwardAxis`/`handedness`), while `HumanFamilyPlugin.validate_assembly_geometry()` verifies torso top ring (`iv = 0`) vertical/horizontal/radius continuity against `neck_base` with calibrated blocking (`422`), drift (`warning`, allowed on save), and alignment-summary (`info`) classifications. See [ANATOMICAL_CONFIGURATION.md](ANATOMICAL_CONFIGURATION.md).

### 5. Wavefront OBJ & MTL Export (`services/generation_service.py`)
`GenerationService.export_obj()` and `estimate_stats()`:
1. Enforce `capabilities.exportObj` (raising `ValueError` → HTTP `400` when `false`) and gate `.mtl` emission by `capabilities.exportMtl`.
2. Reuse `CompositionEngine.generate(..., use_cache=True)` so exporting the current viewport state hits the component cache when resolution/parameters match. When a custom `ModelFamilyPlugin` does not implement `estimate_export_stats()`, `estimate_stats()` falls back to cached `CompositionEngine.generate()` to report exact vertex/triangle/MB estimates.
3. Format named objects (`Head_Neck` or `Head_Bust`, `Ear_Left/Right`, `Eye_Left/Right`, `Eyebrow_Left/Right`, `Eyelash_Left/Right`, `Torso`, `Arm_Left/Right`, `Leg_Left/Right` for human layouts; `{cid}_{meshName}` with component/model-declared MTL materials and `# Scope: components (...)` headers for non-human models) with 1-based `v/vt/vn` indices and `5` decimal places.
4. Generate human eyeballs on demand using `build_uv_sphere(radius, eyeSegs, eyeSegs, position, -pi/2)`.
5. Optionally write `.mtl` definitions from `model.materials["mtl"]` (`Skin_Sculpt`, `Eye_Surface`, `Hair_Sculpt` for `human`; declared material names for custom models).
6. **Known scope:** Vertex colors (e.g., lip tint) are **not** exported to `.obj`/`.mtl`; `.mtl` uses static YAML material colors rather than the active UI finish/skin/lip/hair swatches.

### 6. Rendering Pipeline (`src/components/Viewport3D.tsx`, `modelGeneration.ts`, `cameraFraming.ts` & `developerPreview.ts`)
- Builds strictly schema-scoped requests via `buildModelGenerationRequest()` (`src/workspaces/sculpt/modelGeneration.ts`) for Sculpt Mode and `buildDeveloperPreviewRequest()` (`src/workspaces/developer/developerPreview.ts`) for Developer Mode, deduplicates with `buildGenerationCacheKey()`, and protects against out-of-order responses using `AbortController` + `createAsyncRequestGuard()`. `GenerationService._resolve_components()` rejects unknown component IDs in `components[]` with `ValueError` (HTTP `400`), while `CompositionEngine._resolve_requested_components()` resolves transitive component dependencies in topological order so dependent components (such as `body` depending on `head` via `neck_base`) generate and align cleanly. `python_backend/server.py` also handles client disconnects (`BrokenPipeError`, `ConnectionResetError`, `ConnectionAbortedError`) cleanly when aborted requests close sockets mid-response.
- Decodes `components` (or legacy top-level `head`/`body` fallback) via `decodeGeneratedModelResponse()` into `DecodedModelMesh` (`components`, normalized `parts[]` with `BufferGeometry` or `sphere` primitives, `transform`, `materialRef`, `visibilityKey`, `wireframeOverlay`, and `dispose()`).
- Validates geometry & material compatibility via `validateDecodedModelCompatibility()` (plus `validateVisibleComponentsPresent()` for Developer Mode component previews) before mounting; displays a clear `role="alert"` error and clears stale meshes if a model contains unsupported geometry/materials, missing component geometry, or becomes unavailable in the catalog (`selectionError`), and recovers automatically when switching to a valid model.
- **Bounds-based camera framing (`src/workspaces/sculpt/cameraFraming.ts` & `src/workspaces/developer/developerPreview.ts`):** Preserves `HEAD_CAMERA_PRESETS` / `BODY_CAMERA_PRESETS` and default clipping for human-compatible models in Sculpt Mode; for non-human Sculpt models and all Developer Mode component previews, computes transform-aware world-space bounds (`computeDecodedModelBounds()` / visible-only `computeVisibleDeveloperBounds()`, excluding hidden dependency-only components), frames cleanly via `computeBoundsCameraPose()` / `computeDeveloperCameraPose()`, and scales camera clip planes, orbit distance limits, fog density, floor/grid scale, and shadow frustum (`computeViewportClipAndLightRange()`).
- Renders on-demand with `ACESFilmicToneMapping`, `RoomEnvironment` IBL, 5 lights (+ `RectAreaLight` on hardware GL), procedural `CanvasTexture` PBR maps (`src/three/materials.ts`), per-part wireframe overlays (`scale: 1.0015`), isolated neutral clay / active-highlight materials for Developer Mode `developerPreviewGroup`, a completely separate `importedAssetPreviewGroup` (`ANAT-302C`, read-only imported OBJ visualization with flat per-source-polygon shading, canonical source perimeter edges, boundary/non-manifold edge highlights, source vertices, explicit procedural/imported switching without automatic camera reset, deliberate **Fit Imported Mesh**, and independent GPU disposal), a separate `importedSelectionOverlayGroup` (`ANAT-303C`, overlay-owned GPU buffers and 6 disposable active/subtle materials for selected canonical `v:*`/`e:*`/`f:*` elements hidden automatically on procedural/Sculpt switch without mutating selection), and dynamic floor/grid repositioning from `groundY`.
- Uses `detectSoftwareGL()` to fall back cleanly on SwiftShader/llvmpipe environments.

## Performance Baseline (Verified Locally)

Measured by `python3 -m unittest discover -s python_backend/tests -v` on Python `3.11.2`:

| Case | Vertices | Triangles | Refactored Time | Pre-Refactor Baseline (`baseline.json`) |
| :--- | ---: | ---: | ---: | ---: |
| `defaults_low_head` | 7,286 | 12,284 | 298.1 ms | 311.69 ms |
| `defaults_medium_full` | 34,361 | 65,036 | 862.3 ms | 929.45 ms |
| `defaults_high_head` | 31,654 | 60,448 | 1,067.2 ms | 1,403.85 ms |
| `defaults_high_full` | 54,589 | 105,076 | 1,374.1 ms | 1,926.91 ms |

Exact numerical equivalence holds across all 11 baseline cases (112/112 meshes, SHA-256 identical). See [TESTING.md](../development/TESTING.md) for anomalies in two `baseline.json` timing entries.
