# Backend Architecture

The backend lives in `python_backend/` and runs exclusively on the Python 3.10+ standard library (`http.server`, `json`, `array`, `base64`, `ast`, `hashlib`, `threading`, `math`, `pathlib`, `re`).

## Layering & Responsibilities

```mermaid
flowchart TD
  CLI["server.py<br/>AnatomiaHTTPServer / RequestHandler"] --> Router["api/router.py<br/>APIRouter"]
  Router --> MS["services/model_service.py<br/>ModelService"]
  Router --> PS["services/preset_service.py<br/>PresetService"]
  Router --> GS["services/generation_service.py<br/>GenerationService"]

  MS --> Loader["models/loader.py<br/>ModelLoader"]
  MS --> Reg["models/registry.py<br/>PluginRegistry"]
  GS --> Reg
  GS --> Comp["models/composition.py<br/>CompositionEngine"]
  Comp --> Reg
  Reg --> HFP["plugins/human/plugin.py<br/>HumanFamilyPlugin"]
  HFP --> HP["plugins/human/head.py<br/>HumanHeadPlugin"]
  HFP --> BP["plugins/human/body.py<br/>HumanBodyPlugin"]
  HP --> HM["plugins/human/metrics.py"]
  BP --> HM

  Loader --> YAML["core/serialization/yaml_loader.py"]
  Loader --> MSch["schemas/model_schema.py"]
  Loader --> PSch["schemas/parameter_schema.py"]
  Loader --> Expr["core/expressions.py"]
  HP --> Mesh["core/mesh.py + core/math_utils.py"]
  BP --> Mesh
  HP --> Att["models/attachments.py"]
  BP --> Att
```

## Module Breakdown

### Server & Routing
- **`python_backend/server.py` (205 lines)**
  - `build_default_router(data_dir, models_dir=None)` wires `ModelLoader`, `PluginRegistry` (registers `HumanFamilyPlugin`), `CompositionEngine`, `ModelService`, `PresetService`, `GenerationService`, and `APIRouter`.
  - `AnatomiaHTTPServer` subclasses `ThreadingHTTPServer` with `allow_reuse_address = True` and `daemon_threads = True`.
  - `AnatomiaRequestHandler` enforces a `2 MiB` JSON body limit (`MAX_BODY_BYTES`), loopback/Electron-`null` CORS policy (`_is_allowed_origin`), `Cache-Control: no-store`, and silences per-request stdout logs so stdout stays clean for `ANATOMIA_SERVER_READY port=<port>`.
  - Supports running as either `python3 python_backend/server.py` or `python3 -m python_backend.server`.
  - CLI flags: `--host` (default `127.0.0.1`), `--port` (env `ANATOMIA_PY_PORT`, default `0`), `--data-dir` (env `ANATOMIA_DATA_DIR`, default `~/.anatomia`), `--models-dir` (env `ANATOMIA_MODELS_DIR`, default `<repo_root>/data/models`).
- **`python_backend/api/router.py` (187 lines)**
  - Regex-validates `model_id` (`^[a-zA-Z0-9_-]{1,64}$`) and `preset_id` (`^[a-zA-Z0-9_-]{1,80}$`).
  - Dispatches `/api/models/*` and legacy `/api/*` routes (defaulting to `DEFAULT_MODEL_ID = "human"`).
  - Maps `YAMLLoadError`, `SchemaValidationError`, `ExpressionError` on `GET` to `422 Unprocessable Entity`, and validation/attachment/value errors on `POST` to `400 Bad Request`.

### Services
- **`services/model_service.py` (61 lines):** Read-only facade returning model summaries, full details, sorted parameter lists, component descriptors, and capability flags.
- **`services/preset_service.py` (258 lines):** Thread-safe (`threading.Lock`) preset repository storing user presets in `<data_dir>/presets.json` with atomic write (`presets.tmp` → `replace`). Automatically normalizes and migrates legacy `{id, name, subtitle, face, body}` records into sparse `{schemaVersion: "1.0", presets: [...]}` entries using `migrate_preset_values()` and `_extract_sparse_values()`. Also exposes `migrate_all_legacy_records()` for in-place migration.
- **`services/generation_service.py` (397 lines):**
  - Merges request parameters in priority order: `face` < `body` < `values`, then sanitizes via `model.sanitize_values()`.
  - Resolves requested `components` list or falls back to `includeBody` / `defaultEnabled`.
  - Invokes `CompositionEngine.generate()`, packs meshes via `MeshData.to_payload()`, and emits both generic `components.{cid}` and legacy top-level `head`/`body` response keys.
  - Delegates `randomize()` and `estimate_stats()` to the registered `ModelFamilyPlugin`.
  - Implements `export_obj()` using `CompositionEngine` outputs, generating eyeballs via `build_uv_sphere()` from `head` metadata and optional `.mtl` text from `materials.yaml`.

### Model Loading, Registry & Composition
- **`models/loader.py` (245 lines):**
  - `load_model_definition(model_dir)` reads and validates `manifest.yaml`, `parameters.yaml`, `components/*.yaml`, `anatomy.yaml`, `profiles.yaml`, `materials.yaml`, and `presets/*.yaml`.
  - Validates the component dependency graph (`validate_component_graph`), `affectsComponents` references, preset parameter keys, and compiles `derivedHeadMetrics`/`derivedBodyMetrics` via `CompiledMetricGraph`.
  - `ModelLoader` accepts `str | Path`, caches loaded `ModelDefinition` instances keyed by `(relative_path, st_mtime_ns)` directory signature (`_dir_signature`), and supports `load(model_id, force_reload=False)` and `clear_cache()`.
- **`models/registry.py` (53 lines):** `PluginRegistry` maps trusted `family_id` and `plugin_id` strings to Python plugin instances. Rejects unregistered IDs with `PluginNotFoundError` (no dynamic arbitrary code loading from YAML).
- **`models/attachments.py` (92 lines):** Defines frozen `AttachmentPoint` (`name`, `kind`, `position`, `rotation`, `scale`, `dimensions`, `space`, `units`, `up_axis`, `forward_axis`, `handedness`), `make_neck_base_attachment()`, `validate_attachment_compatibility()`, and `to_legacy_neck_joint_dict()`.
- **`models/base.py` (84 lines):** Abstract `ComponentPlugin`, `ModelFamilyPlugin`, plus `GenerationOptions` and `ComponentOutput`.
- **`models/composition.py` (223 lines):**
  - Topologically orders active components and their transitive dependencies.
  - Validates required upstream `AttachmentPoint` entries (`name`, `kind`, `space`) before calling a downstream component plugin.
  - Computes a SHA-256 cache key per component from: model data fingerprint (`model_id`, `model_version`, `anatomy`, `profiles`, `resolutions`), component ID, relevant parameter subset, capability-gated options (`trimForAssembly`, `lipTint`), and serialized upstream attachments.
  - Stores outputs in a thread-safe `OrderedDict` LRU cache (`max_cache_entries = 32`).
  - Validates every generated mesh via `MeshData.validate()` on cache miss.
  - Computes `ground_y` from `body.metadata["soleY"]` when `body` is present, otherwise `head.meshes["bust"].bbox_min[1]`.

### Core Utilities
- **`core/math_utils.py` (71 lines):** `clamp`, `lerp`, `smoothstep`, `gauss`, `gauss2`, `sign`, `hash01`, `catmull_rom`, `hex_to_linear_rgb`.
- **`core/mesh.py` (422 lines):** `MeshData` (`array('f')` / `array('I')`), `compute_vertex_normals()`, `compute_bounding_box()`, `validate()`, `to_payload()` (base64), `merge_meshes()`, `build_uv_sphere()`, `LoftStation`, `sample_loft()`, `loft_tube_geometry()`, `build_tapered_tube()`.
- **`core/expressions.py` (217 lines):** AST-based safe evaluator (`CompiledMetricGraph`) supporting numeric literals, variables, `+ - * / **`, unary `+ -`, and allow-listed math functions (`lerp`, `clamp`, `smoothstep`, `gauss`, `gauss2`, `min`, `max`, `abs`, `sin`, `cos`, `sqrt`). Performs cycle detection and rejects missing references, non-finite results, division by zero, attributes, indexing, keywords, and arbitrary calls.
- **`core/serialization/yaml_loader.py` (404 lines):** Custom safe YAML 1.2 subset parser supporting block/flow mappings & sequences, quoted strings, comments, literal/folded blocks, bool/null/int/float/string scalars. Rejects tags (`!`), anchors (`&`), aliases (`*`), tab indentation, duplicate keys, and `.inf`/`.nan`.

### Human Family Plugin (`plugins/human/`)
- **`plugin.py` (190 lines):** `HumanFamilyPlugin` registers `human.head` and `human.body`, implements gender-correlated `randomize_parameters()` (with schema-driven fallback for newly added YAML float params), and `estimate_export_stats()`.
- **`metrics.py` (128 lines):** Caches `CompiledMetricGraph` instances keyed by `(cache_tag, sha256(exprs + inputs))` and evaluates `derivedHeadMetrics` (60 expressions) and `derivedBodyMetrics` (24 expressions).
- **`head.py` (1,153 lines):** `HumanHeadPlugin` builds `bust`, `leftEar`, `rightEar`, `leftBrow`, `rightBrow`, `leftLash`, `rightLash`, computes `leftEye`/`rightEye` transforms, and emits the `neck_base` `AttachmentPoint`.
- **`body.py` (668 lines):** `HumanBodyPlugin` consumes the `neck_base` `AttachmentPoint` (zero import from `head.py`) and builds `torso`, `leftArm`, `rightArm`, `leftLeg`, `rightLeg`, reporting `soleY` and `topY` metadata.

## Legacy Modules (Not Used by Active Server)

A grep across `python_backend/` confirms `server.py` and its dependency tree do **not** import these files:

| File | Lines | Current References |
| :--- | ---: | :--- |
| `python_backend/face_generator.py` | 1,145 | `obj_exporter.py`, `tests/capture_baseline.py` |
| `python_backend/body_generator.py` | 791 | `obj_exporter.py`, `tests/capture_baseline.py` (already patched with neutral `NeckJointLike` protocol) |
| `python_backend/obj_exporter.py` | 260 | None (unreferenced) |
| `python_backend/params.py` | 484 | `face_generator.py`, `body_generator.py`, `obj_exporter.py`, `tests/capture_baseline.py` |
| `python_backend/mesh_utils.py` | 31 | Compatibility re-export shim of `core/math_utils.py` and `core/mesh.py` |
