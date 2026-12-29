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

### 4. Caching & Partial Regeneration (`python_backend/models/composition.py`)
- Per-component LRU cache (`max_cache_entries = 32`), thread-safe via `threading.Lock`.
- Cache key is SHA-256 of:
  - model data fingerprint (`model_id`, `model_version`, `anatomy`, `profiles`, `resolutions`)
  - component ID
  - relevant parameter subset (`component == cid` OR `cid in affects_components` OR `scope == "global"`)
  - capability-gated options (`resolution`; `trimForAssembly` for `include_body`; `lipTint` for lip/skin hex & intensity)
  - serialized upstream attachments
- **Practical effect:** Editing a body-only parameter (e.g., `waistWidth`, `armLength`) hits the cached `head` output and rebuilds only `body`. Editing a head parameter that shifts `neck_base` invalidates both `head` and `body`. *(Note: `height`, `muscleTone`, and `bodyWeight` are currently `scope: global`, so they also invalidate `head` — see [TECHNICAL_DEBT.md](../project/TECHNICAL_DEBT.md).)*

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
- Renders on-demand with `ACESFilmicToneMapping`, `RoomEnvironment` IBL, 5 lights (+ `RectAreaLight` on hardware GL), procedural `CanvasTexture` PBR maps (`src/three/materials.ts`), per-part wireframe overlays (`scale: 1.0015`), isolated neutral clay / active-highlight materials for Developer Mode `developerPreviewGroup`, and dynamic floor/grid repositioning from `groundY`.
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
