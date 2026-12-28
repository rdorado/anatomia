# Procedural 3D Character Generator Architecture

## Purpose and constraints
Refactor the existing Python `face_generator.py` and `body_generator.py` into a data-driven, component-based procedural character system. Preserve the current visual output, topology, parameter semantics, frontend, and performance. This is an incremental migration, not a rewrite.

## Current system
- `face_generator.py`: `build_head_bust`, anatomical metric calculations, head profile stations, face deformation, ears, brows, lashes, eye transforms, and `NeckJointInfo`.
- `body_generator.py`: `build_character_body`, loft-based torso, arms, digits, legs and feet. It currently imports `NeckJointInfo` from the face generator.
- Both use shared `mesh_utils` and resolution configuration from `params`.

## Architectural principles
1. **Algorithms versus data:** reusable geometry/math in core; model-specific anatomical coefficients, profiles and defaults in validated YAML; complex anatomy algorithms in trusted Python plugins.
2. **Composition:** a character is an assembly of components, not one monolithic generator. Head and body are components of the same human model family.
3. **Metadata-driven UX:** frontend discovers models, components, parameters and capabilities from backend contracts, rather than hardcoding face sliders.
4. **Stable contracts:** typed inputs/outputs, explicit versioning and migrations, deterministic generation, and regression tests.
5. **Pragmatic abstraction:** avoid turning every literal into YAML or every method into a plugin. Extract only meaningful model-specific data.

## Layers
| Layer | Responsibility | Must not do |
|---|---|---|
| Core geometry | Mesh building, lofting, interpolation, transforms, UVs, validation, merging | Depend on human anatomy |
| Model data | YAML parameter schemas, anatomical coefficients, profile definitions, materials, presets | Contain executable Python |
| Family plugins | Head/torso/limb-specific formulas and deformation algorithms | Hardcode UI layout or transport APIs |
| Composition | Component graph, attachment contracts, shared parameter propagation | Import one component's internal dataclass |
| Services | Registry, loading, validation, generation, caching, preset migration | Bind to frontend widgets |
| API | Model metadata and generation endpoints | Duplicate model-specific rules |
| Frontend | Render controls based on schemas and capability metadata | Assume every model is a human |

## Model concepts
- **Family:** e.g. `human`; owns compatible generators and component definitions.
- **Variation:** e.g. realistic/stylized; may reuse the same plugin with different data.
- **Component:** head, torso, arm, leg, etc.; declares dependencies, output meshes and attachments.
- **Assembly:** a composed character with a component dependency graph.
- **Preset:** a sparse set of parameter values referencing a model/version, not a copy of the whole definition.

## Suggested structure
```text
backend/
  core/{geometry,mesh,math,validation,serialization}/
  models/{base.py,registry.py,loader.py,composition.py,attachments.py}
  plugins/human/{generator.py,metrics.py,components/}
  services/{generation_service.py,model_service.py,preset_service.py}
  api/{models.py,generation.py}
  schemas/{model_schema.py,parameter_schema.py}
  tests/
data/models/human/
  manifest.yaml
  parameters.yaml
  anatomy.yaml
  profiles.yaml
  materials.yaml
  components/{head.yaml,torso.yaml,arms.yaml,legs.yaml}
  presets/default.yaml
```
Adapt to the actual project and avoid unnecessary files or dependencies.

## Data schema
YAML is for human editing, JSON for APIs and serialization. Validate and cache definitions at load time. Each model declares `schema_version`, `model_id`, `model_version`, plugin identifier, components and capabilities.

Example (illustrative; extract actual values from the existing project):
```yaml
parameters:
  noseWidth:
    type: float
    default: 0.0
    min: -1.0
    max: 1.0
    step: 0.01
    category: nose
    label: Nose Width
    description: Controls nose width
```
Parameter metadata may include type, default, bounds, step, unit, label, description, group, order, visibility, dependencies and advanced/basic classification. Support float, integer, boolean, enum, color, vector and string where meaningful.

### Derived metrics
Keep complex procedural deformations in Python. Support a small safe declarative operation vocabulary for simple relationships, e.g. linear combinations, arithmetic, interpolation, clamp, smoothstep and Gaussian. Resolve dependencies in topological order; reject cycles, missing references and unsupported operators. Never evaluate arbitrary Python from YAML. Precompute metrics outside per-vertex loops.

## Parameter scopes and dependencies
- Global character parameters (e.g. height or body weight) can affect several components.
- Family parameters express shared model-specific traits.
- Component parameters express local shape controls.

Use canonical parameter IDs and explicit dependency mapping. A change invalidates the affected components and their dependents, not necessarily the entire assembly. Preserve existing IDs and semantics; avoid duplicate sources of truth.

## Component contract
Each component provides an identifier, generator plugin, parameter schema, dependencies, supported capabilities, meshes, and attachment points. Define a shared attachment type with name, position, rotation, scale, dimensions and coordinate-system convention. Move `NeckJointInfo` semantics to a neutral shared contract or adapter, keeping existing head/body alignment. Specify units, axes, handedness and local/world transforms. Validate attachment compatibility.

## Plugin registry and generation
Only installed, trusted Python plugins execute code. Registry resolves a family/component identifier to an implementation without scattered `if model == human` checks. Plugin contract includes metadata, parameter schema, validation and `generate(parameters, options)`; component plugins can expose attachments and dependencies.

Pipeline:
1. Load and validate model/variation definitions.
2. Resolve assembly graph, shared inputs and derived metrics.
3. Determine dirty components and cached reusable results.
4. Generate meshes in dependency order.
5. Resolve attachment transforms and assemble outputs.
6. Validate meshes and return component meshes plus metadata.

Cache immutable definitions and computed outputs using model/version, relevant parameters, resolution and options. Preserve deterministic generation.

## API and frontend
Suggested endpoints (adapt to existing routes):
- `GET /api/models`
- `GET /api/models/{model_id}`
- `GET /api/models/{model_id}/parameters`
- `GET /api/models/{model_id}/components`
- `GET /api/models/{model_id}/presets`
- `POST /api/models/{model_id}/generate`

Frontend maps parameter types to sliders, numeric inputs, checkboxes, dropdowns, color pickers and vector controls. Use schema categories, grouping, labels, tooltips, ordering, visibility and dependencies. Model capabilities determine which tools appear, e.g. symmetry, materials, resolution, export, randomization and component visibility. Adding a supported parameter or preset requires no frontend source change. A genuinely new geometry behavior still requires a suitable plugin.

## Versioning and persistence
- Model data declares schema and model versions.
- Presets store `model_id`, `model_version`, and sparse parameter values.
- Validate defaults, bounds, references, component IDs, attachments and expression graph.
- Provide explicit migrations for renamed or removed parameters; do not silently reinterpret saved characters.
- Separate user-edited presets from packaged model definitions.

## Compatibility and quality gates
Before modifying generation logic, capture baseline fixtures from existing generators at default, extreme and mixed parameters, across resolutions and head-only/body-only/full-character modes. Compare vertex/triangle counts, positions, indices, UVs, colors, eye transforms, bounds, and attachment alignment. Prefer exact matches, otherwise documented numerical tolerances. Benchmark representative generation times and memory. Do not remove old paths until tests pass.

## Incremental rollout
1. Inventory generator logic, constants, parameters, API, frontend and presets.
2. Add baseline tests and performance measurements.
3. Introduce schemas and validated loaders.
4. Extract meaningful model data while preserving formulas.
5. Introduce shared component and attachment contracts.
6. Add plugin registry and composition pipeline.
7. Expose model metadata and generation API.
8. Convert frontend controls to schema-driven UI.
9. Verify compatibility and performance, then remove obsolete configuration.

Keep the application running at each stage; avoid unrelated refactors.

## Acceptance criteria
- Human-editable YAML can change model coefficients, defaults and presets without Python edits.
- Existing character geometry, appearance, IDs and saved presets remain compatible.
- Head, body and full character generate correctly with matching attachments.
- Shared parameters propagate and component invalidation is correct.
- Model plugins can be registered without modifying core geometry.
- Frontend discovers parameters, components and capabilities without model-specific hardcoding.
- Invalid data fails with actionable errors; no arbitrary code execution from definitions.
- Regression and performance tests demonstrate acceptable equivalence and overhead.
