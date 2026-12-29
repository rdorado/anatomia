# Data Model & YAML Schemas

Packaged read-only model definitions reside under `data/models/<model_id>/` (currently `data/models/human/`). User-created model drafts are stored separately under `ANATOMIA_DATA_DIR/models/drafts/<draft_id>/` (see [DRAFT_MODELS.md](DRAFT_MODELS.md)), and user-saved presets are stored as JSON in `ANATOMIA_DATA_DIR/presets.json`.

## Human Model File Layout

| File | Lines | Purpose |
| :--- | ---: | :--- |
| `data/models/human/manifest.yaml` | 83 | Model identity (`human` v`1.0.0`), plugin ID, coordinate system, capabilities, modes, resolutions, component file list, migration hooks |
| `data/models/human/parameters.yaml` | 118 | 12 categories and 78 typed parameter definitions (`float`, scoped `global` / `family` / `component`) |
| `data/models/human/anatomy.yaml` | 202 | 60 `derivedHeadMetrics` + 24 `derivedBodyMetrics` expressions, eyebrow/eyelash/ear configs, `headSculpt`, `bodySculpt` |
| `data/models/human/profiles.yaml` | 111 | Cross-section loft station tables for `head` and `body` (torso, arm/fingers, leg/toes) |
| `data/models/human/materials.yaml` | 86 | 6 finishes, skin/iris/hair/lip palettes, material defaults, Wavefront `.mtl` definitions (`Skin_Sculpt`, `Eye_Surface`, `Hair_Sculpt`) |
| `data/models/human/components/head.yaml` | 30 | `head` component descriptor (`plugin: human.head`, provides `neck_base`) |
| `data/models/human/components/body.yaml` | 24 | `body` component descriptor (`plugin: human.body`, depends on `head`, requires `neck_base`) |
| `data/models/human/presets/*.yaml` | 6 files | Sparse built-in presets: `balanced`, `feminine`, `masculine`, `athletic`, `editorial`, `sylvan` |

## Safe YAML Loader (`python_backend/core/serialization/yaml_loader.py`)

Because Anatomia uses zero external Python packages, YAML is parsed by a strict pure-Python loader implementing the YAML 1.2 subset needed for model data:
- **Supported:** nested block mappings, block sequences (`- item` and inline mapping items), flow mappings (`{...}`), flow sequences (`[...]`), double-quoted strings with escapes (`\n`, `\t`, `\r`, `\"`, `\\`, `\/`), single-quoted strings (`''` escape), block scalars (`|`, `|-`, `>`, `>-`), comments (`#`), and scalars (`true`/`false`, `null`/`~`, `int`, `float`, string).
- **Explicitly rejected (`YAMLLoadError`):** tags (`!`, `!!python/...`), anchors (`&`), aliases (`*`), tab indentation, duplicate mapping keys, non-finite literals (`.inf`, `+.inf`, `-.inf`, `.nan`), and trailing unexpected tokens.
- **Note:** Flow-mapping values containing commas (such as category `description` strings) must be quoted.

## Core Schema Classes

### `ModelDefinition` (`python_backend/schemas/model_schema.py`)
Loaded and validated by `load_model_definition(model_dir, origin=...)` and cached by `ModelLoader` using `(relative_path, st_mtime_ns, st_size)` directory signatures (scanning packaged `data/models/` and user-defined `ANATOMIA_DATA_DIR/models/drafts/`, transparently resolving both flat drafts and versioned `CURRENT` → `revisions/<snapshotId>/` snapshots with lock-free retry on snapshot advance, plus surgical eviction via `ModelLoader.invalidate_model()`):
- Required manifest fields: `schema_version`, `model_id`, `model_version` (semver), `plugin`, non-empty `components` list.
- Lifecycle & origin fields: `status` (`published`, `draft`, `deprecated`; defaults to `published` for packaged models), `origin` (`packaged` or `user-defined`), and draft metadata (`draft_id`, `created_at`, `updated_at`) required for user-defined drafts under `models/drafts/` (where `status` must explicitly be `draft`).
- Revision tokens: `manifest_revision` (also exposed as backwards-compatible `revision` — SHA-256 of `manifest.yaml` bytes) and `model_revision` (deterministic SHA-256 across all tracked model-definition `.yaml` files in sorted normalized relative path order via `compute_model_revision()`).
- `coordinateSystem`: defaults to `studio_meters`, `Y`-up, `+Z` forward, `+X` right, `right`-handed.
- `capabilities`: dict of feature flags exposed to clients.
- `resolutions`: map of resolution name (`low`, `medium`, `high`) to integer segment counts.
- `modes`: list of UI mode definitions (`face`, `body`, `surface`).
- `migrations`: list of `MigrationSpec` (`fromVersion`, `toVersion`, `renames`, `removed`, `defaults`). Currently `human` declares a placeholder no-op migration from `"0.9.0"` to `"1.0.0"`.

### `ParameterDefinition` & `CategoryDefinition` (`python_backend/schemas/parameter_schema.py`)
- Supported types (`VALID_PARAM_TYPES`): `float`, `integer`, `boolean`, `enum`, `color`, `vector`, `string`.
- Supported scopes (`VALID_PARAM_SCOPES`): `global`, `family`, `component`.
- Supported binding statuses (`VALID_BINDING_STATUSES`): `bound` (default when `bindingStatus` is omitted in YAML for existing procedural parameters) and `unbound` (explicitly written for newly created draft parameters via `ANAT-224C.1`, serialized as `bindingStatus` in parameter JSON). Unbound parameters are excluded from `CompositionEngine` component cache keys and `plugins/human/metrics.py` derived metric inputs so they do not alter generated geometry or trigger regeneration until a future binding/deformer is attached.
- Every parameter requires `category` (validated against declared categories) and `label`, its `id` must be a valid Python identifier (`isidentifier()`), and `order` must be a non-negative integer.
- Load-time validation (`parse_parameter_definitions()`) enforces finite numeric `min`/`max`/`step` (`min <= max`, `step > 0`), exact integer values for `integer` parameters, `default` within `[min, max]` (without silent clamping), fixed-dimension finite in-bounds `vector` defaults, valid `#RRGGBB` `color` defaults, allow-listed `enum` defaults, `string` defaults up to `128` characters, and valid `bindingStatus` (`bound` | `unbound`). Runtime `sanitize(value)` enforces type coercion, finite checks, min/max clamping, enum allow-lists, `#RRGGBB` color regex, vector length, and 128-char string truncation.
- `ModelPreset.to_legacy_face_body()` (`python_backend/schemas/model_schema.py`) coerces only numeric scalar (`float` / `integer`) parameters into legacy `face`/`body` float maps so models containing `boolean`, `enum`, `color`, `vector`, or `string` parameters serialize cleanly.
- `affectsComponents` is validated against loaded component IDs in `load_model_definition()`.
- **Draft parameter creation (`ANAT-224C.1` / `ANAT-224C.3` / `ANAT-224C.4`):** `python_backend/services/parameter_creator.py` and `src/workspaces/developer/draftParameters.ts` validate new parameter identifiers (rejecting keywords, leading `__`, and reserved keys without renaming), model-defined categories/components, and all 7 parameter types without clamping; backend writes `bindingStatus: unbound` and empty `affectsComponents: []` by default, reuses `parse_parameter_definitions()` for full-document validation, and preserves all existing parameters, ordering, and unrelated YAML fields. End-to-end full-body geometry invariance, derived-metric invariance, cold restart persistence, and live concurrent creation conflict recovery are verified in [ANAT_224C_VALIDATION.md](../project/ANAT_224C_VALIDATION.md).
- **Draft parameter editing (`ANAT-224B`):** `python_backend/services/parameter_editor.py` and `src/workspaces/developer/draftParameters.ts` enforce identical strict non-clamping validation for editing `label`, `description`, `category`, `order`, type-appropriate `min`/`max`/`step`, and `default` on existing draft parameters while preserving all unrelated YAML structure and rejecting immutable field changes (including `bindingStatus`).
- **Frontend schema binding (`ANAT-205`):** `src/workspaces/sculpt/modelParameters.ts` mirrors all 7 parameter types via `validateParameterValue()` and `initializeModelParameterValues()` (stripping keys absent from the active model's schema so parameters never leak across models), resolves arbitrary `modes` (supporting `defaultCategory` and optional `showBody`) and `categories` without restricting to human IDs, filters parameters by declared `components`, and evaluates `visibleWhen` scalar, array, and operator rules (`equals`, `not`, `in`, `min`, `max`).

#### Current `human` Parameter Inventory (verified via `ModelLoader`)
- **Total:** `78` parameters (all `type: float`), `12` categories.
- **By group / primary component:** `58` `face` (`head`), `20` `body` (`body`).
- **By scope:**
  - `component` (`71`): includes `neckLength`, `neckWidth`, `neckDepth` which also declare `affectsComponents: [head, body]`.
  - `family` (`4`): `gender` (`affectsComponents: [head, body]`), `age` (`[head]`), `shoulderWidth` (`[head, body]`), `collarbone` (`[head, body]`).
  - `global` (`3`): `height`, `muscleTone`, `bodyWeight` (primary `component: body`, `affectsComponents: [body]`; note cache-invalidation side effect documented in [TECHNICAL_DEBT.md](../project/TECHNICAL_DEBT.md)).

### Component Descriptors & Dependency Graph
`ComponentDescriptor` defines `id`, `label`, `plugin`, `optional`, `defaultEnabled`, `toggleKey`, `dependencies`, `meshes`, `capabilities`, `attachments`, and `parameterGroups`.

`validate_component_graph()` performs two load-time checks:
1. Dependency existence and topological cycle detection.
2. Attachment contract matching: every `requires` attachment must be provided by an upstream transitive dependency with matching `name`, `kind`, and `space`.

```mermaid
flowchart LR
  Head["component: head<br/>plugin: human.head<br/>optional: false, defaultEnabled: true"]
  Body["component: body<br/>plugin: human.body<br/>optional: true, defaultEnabled: false"]
  Head -- "provides neck_base<br/>(elliptic_ring, world)" --> Body
```

### Neutral Attachment Contract (`python_backend/models/attachments.py`)
`AttachmentPoint` is a frozen dataclass carrying:
- `name` (`"neck_base"`), `kind` (`"elliptic_ring"`), `space` (`"world"`).
- Transform: `position` (`(0.0, y, zCenter)`), `rotation` (Euler XYZ radians), `scale`.
- Cross-section `dimensions`: `{"rx": ..., "rzFront": ..., "rzBack": ...}`.
- Coordinate metadata: `units`, `up_axis`, `forward_axis`, `handedness`.

`to_legacy_neck_joint_dict()` adapts `neck_base` back to `{ y, rx, rzFront, rzBack, zCenter }` for legacy API consumers.

## Derived Metric Expression Engine (`python_backend/core/expressions.py`)

`CompiledMetricGraph` parses declarative formulas in `anatomy.yaml` with Python's `ast.parse(..., mode="eval")` and never calls `eval()` or `exec()`.
- **Allowed syntax:** numeric constants, identifier lookups, binary `+ - * / **`, unary `+ -`, and calls to `lerp`, `clamp`, `smoothstep`, `gauss`, `gauss2`, `min`, `max`, `abs`, `sin`, `cos`, `sqrt`.
- **Rejected:** booleans, strings, keyword arguments, attribute access, subscripts, lambdas, comprehensions, unknown symbols, symbol collisions with inputs, division by zero, non-finite results, and dependency cycles.
- **Naming convention:** In `data/models/human/anatomy.yaml`, `derivedHeadMetrics` uses `snake_case` names (e.g., `nose_width`, `nostril_flare`) so derived keys never collide with `camelCase` input parameters (e.g., `noseWidth`). Notably, `nostril_flare` explicitly references input `noseWidth`, matching the pre-refactor formula.
- `plugins/human/metrics.py` caches compiled graphs keyed by `(cache_tag, sha256(exprs + allowed_inputs))` and exposes `invalidate_model_graphs(model_id)` to evict entries strictly for a single modified model.

## Resolution Segment Table (`data/models/human/manifest.yaml`)

| Segment Key | `low` | `medium` | `high` |
| :--- | ---: | ---: | ---: |
| `radial` / `vertical` (head bust) | 68 / 64 | 128 / 114 | 168 / 144 |
| `earU` / `earV` | 16 / 22 | 24 / 32 | 32 / 44 |
| `eyeSegs` | 16 | 24 | 36 |
| `bodyRadial` / `bodyVertical` | 36 / 40 | 72 / 76 | 92 / 98 |
| `limbRadial` / `limbVertical` | 16 / 28 | 30 / 50 | 38 / 62 |

## Preset Storage Formats

### Built-in Presets (`data/models/human/presets/*.yaml`)
Sparse YAML records validated against `parameters.yaml` at load time (unknown parameter keys raise `SchemaValidationError`):
```yaml
id: feminine
model_id: human
model_version: "1.0.0"
name: Feminine
subtitle: "Soft high cheeks & hourglass"
values:
  gender: -0.92
  bustSize: 0.68
```

### User Presets (`ANATOMIA_DATA_DIR/presets.json`)
Written atomically (`.tmp` → `replace`) by `PresetService`:
```json
{
  "schemaVersion": "1.0",
  "presets": [
    {
      "id": "custom-hero-1735390000000",
      "modelId": "human",
      "modelVersion": "1.0.0",
      "name": "Hero",
      "subtitle": "Custom",
      "values": { "gender": 0.72, "height": 0.35 },
      "custom": true
    }
  ]
}
```
Only non-default values (delta `> 1e-9` for floats) are saved. Legacy list-root records shaped as `{id, name, subtitle, face, body}` are transparently merged, migrated via `migrate_preset_values()`, sanitized, and converted to sparse form on read. `PresetService.create_preset()` silently ignores unknown keys rather than raising (only YAML built-in preset loading rejects unknown keys).
