# Dynamic Parameter-to-Binding Targets Architecture (`parameter_targets.yaml`)

> **Status:** Implemented in **ANAT-306A** (optional persistent `parameter_targets.yaml` schema, parameter/binding cross-reference & plugin-extensible compatibility validation, active-only dependency index, parameter & binding deletion guards, loader/storage/cloning/validator/catalog isolation, and strictly read-only `GET /api/models/{model_id}/parameter-targets`) under **Phase 3.1 — Dynamic Parameters**.
> Parameter target mutation APIs (`ANAT-306B`), Developer Mode target editor UI, Phase 3.2 deformation operators, and Phase 3.3 non-destructive deformation evaluation are intentionally not implemented yet.

---

## 1. Purpose and Architectural Boundaries

A **parameter target** establishes a persistent, model-independent declarative link between:

- an existing model parameter: `(modelId, parameterId)` (declared in `parameters.yaml`)
- a persistent geometry binding: `(modelId, bindingId)` (declared in `geometry_bindings.yaml`)

without modifying `parameters.yaml`, `semantic_regions.yaml`, or `geometry_bindings.yaml`, and without executing any mesh deformation.

### Strict Separation of Concerns

| Concern | Roadmap Phase | Storage & Scope | Mutability |
|---|---|---|---|
| **Immutable Mesh Assets & Source Topology** | Phase 2.3 (`ANAT-301`–`302D`) | Draft-scoped SHA-256 blobs + `assets.yaml`; canonical `v:`, `e:`, `f:` | Immutable per blob SHA-256 |
| **Interactive Geometry Selection** | Phase 2.4 (`ANAT-303A`–`303D`) | Frontend session-local `GeometrySelectionState` | Ephemeral (never persisted) |
| **Semantic Region Hierarchy** | Phase 2.5 (`ANAT-304A`–`304D`) | Optional `semantic_regions.yaml` (`schemaVersion: "1.0"`) | Persistent conceptual tree |
| **Geometry Bindings** | Phase 2.6 (`ANAT-305A`–`305D`) | Optional `geometry_bindings.yaml` (`schemaVersion: "1.0"`) | Persistent `(regionId -> assetId/elementIds)` |
| **Dynamic Parameter Targets** | Phase 3.1 (`ANAT-306A`) | Optional `parameter_targets.yaml` (`schemaVersion: "1.0"`) | Persistent `(parameterId -> bindingId)` schema, validation, deletion guards & read-only API (`ANAT-306B` mutations planned) |

**Hard Invariants:**
- `parameter_targets.yaml` **never** embeds vertex coordinates, geometry transforms, deformation matrices, executable formulas, Python expressions, GPU indices, raw OBJ paths, or direct topology `elementIds`. Unknown top-level and record fields are rejected (`unknown_document_field`, `unknown_target_field`), and `metadata` forbids geometry/formula/transform/path keys (`forbidden_target_metadata_key`).
- Existing models (including packaged `data/models/human/`) and historical snapshots without `parameter_targets.yaml` load identically as an empty target set (`hasDocument: false`, `targets: []`, `count: 0`) without creating files on disk or changing their `modelRevision`.

---

## 2. Document Schema & Target Identity (`schemaVersion: "1.0"`)

Optional file path: `<model_or_snapshot_dir>/parameter_targets.yaml`.

```yaml
schemaVersion: "1.0"
targets:
  - targetId: target_bend_hand_faces
    parameterId: custom_bend
    bindingId: bind_hand_faces
    mappingType: deformation_input
    enabled: true
    metadata:
      axis: y
```

### Top-Level Fields (`ALLOWED_TOP_LEVEL_FIELDS`)

| Field | Type | Required | Rules |
|---|---|---|---|
| `schemaVersion` | `string` | Yes | Must be `"1.0"` (`SUPPORTED_PARAMETER_TARGET_SCHEMA_VERSIONS`). |
| `targets` | `list` | Yes | List of target record mappings (`0..512` entries). |

### Target Record Fields (`ALLOWED_TARGET_FIELDS`)

| Field | Type | Required | Rules |
|---|---|---|---|
| `targetId` | `string` | Yes | Immutable canonical ID matching `^[a-z][a-z0-9_]{0,63}$`; max 64 chars; rejects reserved IDs (`null`, `none`, `true`, `false`, `__proto__`, `constructor`, `prototype`); unique within `parameter_targets.yaml`. Never derived from UI labels and never auto-generated; stable across parameter label changes, region rename/reparent, and binding membership updates. |
| `parameterId` | `string` | Yes | Existing parameter ID in the same model's `parameters.yaml` (`^[A-Za-z_][A-Za-z0-9_]{0,63}$`). |
| `bindingId` | `string` | Yes | Existing geometry binding ID in the same model's `geometry_bindings.yaml` (`^[a-z][a-z0-9_]{0,63}$`). |
| `mappingType` | `string` | Yes | Initial supported value: `"deformation_input"` (declares future deformation input intent without defining or executing an operator). Extensible via `ModelFamilyPlugin.get_parameter_target_compatibility(model)`. |
| `enabled` | `boolean` | Yes | Strict boolean (`true` or `false`; rejects `0`, `1`, `"true"`). |
| `metadata` | `mapping` | Optional | Strictly bounded flat key→scalar mapping (`<= 8` keys, key `<= 64` chars, string value `<= 256` chars, serialized JSON `<= 1024` bytes; no nested dicts/lists, no control/BiDi chars, no forbidden geometry/formula/path keys). |

---

## 3. Parameter, Binding & Compatibility Validation

Implemented in `python_backend/schemas/parameter_target_schema.py` (pure schema/identity/duplicate/limit validation) and `python_backend/services/parameter_target_service.py` (cross-document validation, compatibility checks, dependency index, and read-only service).

### Plugin-Extensible Compatibility Contract (`ModelFamilyPlugin.get_parameter_target_compatibility`)

Generic validation services never hardcode human parameter names. Instead, `validate_model_parameter_targets()` queries `ModelFamilyPlugin.get_parameter_target_compatibility(model)` (defaulting safely when plugins do not override it):

- **Initial Default (`mappingType: "deformation_input"`):**
  - Accepts scalar numeric parameters (`type in ("float", "integer")`).
  - Explicitly rejects `boolean`, `string`, `enum`, `color`, and `vector` (`incompatible_parameter_type`) — non-numeric parameters never silently coerce into numeric deformation inputs.
  - Enforces strictly ordered finite bounds (`min_value` and `max_value` finite with `min_value < max_value`, and finite numeric `default` within `[min_value, max_value]`) (`invalid_parameter_bounds`).
  - Validates parameter `scope` (`global` | `family` | `component`) and verifies any declared `component` or `affectsComponents` IDs exist in `model.components` (`incompatible_parameter_scope`).
- **Lifecycle Policy (Aligned with `ANAT-224D`):**
  - Active parameters (`deprecated: false`) are valid on both enabled and disabled targets.
  - Deprecated parameters (`deprecated: true`) on **enabled** targets (`enabled: true`) are **rejected** with `deprecated_parameter_target` (citing `replacementParameter` when present).
  - Deprecated parameters (`deprecated: true`) on **disabled** targets (`enabled: false`) are **permitted with a non-blocking warning** (`deprecated_parameter_disabled_target`) so existing disabled records stay valid when parameters are deprecated.
  - Inconsistent lifecycle metadata (e.g., `deprecated: false` with non-null `replacementParameter`) is rejected with `invalid_parameter_lifecycle`.
- **Future Extension (Documented Only — Not Implemented Yet):** Future plugins/phases may extend `get_parameter_target_compatibility()` with additional mapping types (e.g., vector displacement inputs accepting `vector` parameters or discrete mode selectors accepting `enum` parameters) without changing the core validation pipeline.

### Binding Cross-Validation (Reusing `ANAT-305A`)

- `bindingId` must exist in the same model's `geometry_bindings.yaml` (`missing_binding_reference`), with valid `regionId`, valid same-model `assetId` / `contentSha256`, and `topologySchemaVersion == "1.0"`.
- Invalid or corrupt `geometry_bindings.yaml` or tampered/missing asset blobs fail closed via `validate_model_geometry_bindings()` (`invalid_geometry_bindings` / `asset_integrity_error`).
- No cross-model or cross-draft references and no implicit remapping after asset changes.

---

## 4. Duplicate, Overlap & Disabled Target Policy

- **Many-to-Many Allowed:** Multiple parameters may target the same `bindingId`, and one parameter may target multiple `bindingId`s.
- **Unique `targetId`:** Duplicate `targetId` anywhere in `targets` is rejected (`duplicate_target_id`).
- **Exact Duplicate Active Mapping Rejected:** Two **enabled** (`enabled: true`) targets sharing `(parameterId, bindingId, mappingType)` are rejected with `duplicate_active_mapping` (never silently merged).
- **Disabled Targets (`enabled: false`):**
  - Remain in `parameter_targets.yaml`, must still satisfy schema/reference/type rules, and do not conflict with an active mapping.
  - Do **not** participate in active dependency reporting (`byParameter`, `byBinding`, `protectedParameterIds`, `protectedBindingIds`, or `ParameterDependencyService.bindingReferences`) and do **not** trigger active deletion guards (`byTarget[targetId].participatesInDependencies: false`).
  - Because `parameter_targets.yaml` enforces referential integrity on load with zero cascade deletion, disabled target records referencing a deleted parameter or binding must still be resolved before committing a snapshot that removes that parameter or binding.

---

## 5. Resource Limits & Security Boundaries

All parsing and validation are **strictly iterative** (zero recursion, zero `eval`/`exec`, pure Python 3.10+ stdlib only):

| Limit | Constant | Value | Diagnostic Code |
|---|---|---|---|
| Max serialized file size (checked pre-parse) | `MAX_PARAMETER_TARGETS_FILE_BYTES` | `1 MiB` (`1,048,576`) | `target_document_size_exceeded` |
| Max target records per model | `MAX_PARAMETER_TARGETS` | `512` | `target_count_exceeded` |
| Max `targetId` length | `MAX_TARGET_ID_LENGTH` | `64` | `invalid_target_id` |
| Max metadata keys / string length / serialized bytes | `MAX_TARGET_METADATA_{KEYS,STRING_LENGTH,BYTES}` | `8` / `256` / `1024` | `target_metadata_limit_exceeded` |
| API pagination default / max `limit` | `DEFAULT_TARGET_PAGE_LIMIT` / `MAX_TARGET_PAGE_LIMIT` | `100` / `512` | `invalid_request` (`400`) |

- Draft loading rejects symlinked/escaping `parameter_targets.yaml` (`_safe_child_file(..., reject_symlinks=True)`).
- Invalid `parameter_targets.yaml` isolates only the affected draft in `GET /api/models` `errors` (`recoveryCode: "invalid_parameter_targets"`) and `GET /api/models/{id}/validate` (`category: "parameter_targets"`, `stages.schema: "failed"`, `autoRepaired: false`), leaving packaged `human` and healthy sibling drafts unaffected.

---

## 6. Dependency Contracts & Deletion Guards

- **Parameter Target Dependency Index (`build_parameter_target_dependency_index(model)`):**
  - `summary`: `totalTargets`, `enabledTargets`, `disabledTargets`, `targetedParameterCount`, `targetedBindingCount`, `countsByMappingType`, `protectedParameterIds`, `protectedBindingIds`.
  - `byParameter[parameterId]`: `targetIds`, `bindingIds`, `mappingTypes`, `targetCount`, `deletable: false`, `blockingReason: "parameter_referenced_by_targets"`.
  - `byBinding[bindingId]`: `targetIds`, `parameterIds`, `mappingTypes`, `targetCount`, `deletable: false`, `blockingReason: "binding_referenced_by_targets"`.
  - `byTarget[targetId]`: `targetId`, `parameterId`, `bindingId`, `mappingType`, `enabled`, `participatesInDependencies`.
- **Enforced Parameter Deletion Guard (`ParameterDependencyService`):**
  - `_analyze_binding_references()` inspects enabled targets in `model.parameter_targets`, reporting each match under `bindingReferences` (`source: "parameter_targets.yaml"`, `kind: "parameter_target"`, `targetId`, `bindingId`, `mappingType`) and setting `deletionSafety.safetyStatus = "blocked"` (`code: "referenced_by_binding"`, `deletable: false`), while preserving all existing expression, preset, visibility, and component dependency reports. `DELETE /api/models/{id}/parameters/{parameterId}` rejects referenced parameters with HTTP `409`.
- **Enforced Binding Deletion Guard (`geometry_binding_mutations.py`):**
  - Both `DELETE /api/models/{id}/geometry-bindings/{bindingId}` and `POST /api/models/{id}/geometry-bindings/bulk` (`operation: "delete"`) check `inspect_binding_target_dependencies()` and reject deleting any binding referenced by an enabled target with HTTP `409 Conflict` (`code: "binding_referenced_by_targets"`, `targetIds: [...]`).

---

## 7. Revisions, Snapshots, Cloning & Cache Invariance

- **Tracked Optional File:** `parameter_targets.yaml` is registered in `DraftStorage.TOP_LEVEL_TRACKED_YAML`, `DraftStorage.OPTIONAL_TOP_LEVEL_YAML`, and `DraftService._OPTIONAL_TOP_LEVEL_YAML` (cloning copies `parameter_targets.yaml` alongside `assets.yaml`, `semantic_regions.yaml`, and `geometry_bindings.yaml`).
  - Absent → historical `modelRevision` hashes remain bit-for-bit identical.
  - Present/modified → `modelRevision` advances deterministically.
- **Geometry & Cache Invariance:** `compute_geometry_config_revision()` intentionally excludes `parameter_targets`. Until Phase 3.2/3.3 deformation evaluation exists, `parameter_targets.yaml` is authoring metadata and does **not** alter `geometryConfigRevision`, procedural geometry caches (`CompositionEngine`), metric-graph caches, imported OBJ bytes, canonical topology IDs, `GeometrySelectionState`, or `semantic_regions.yaml`.

---

## 8. Read-Only HTTP API (`GET /api/models/{model_id}/parameter-targets`)

Strictly read-only endpoint performing zero disk writes, zero snapshot changes, zero revision changes, and zero shared cache mutations. No `POST`/`PATCH`/`DELETE` routes exist in ANAT-306A (returns `404`).

### Query Parameters

| Parameter | Type | Default | Description |
|---|---|---|---|
| `summaryOnly` | boolean | `false` | Omits `metadata` maps and includes `hasMetadata` boolean per target alongside full `dependencies`. |
| `offset` | int (`>= 0`) | `0` | Pagination offset over the deterministic ordered/filtered target list. |
| `limit` | int (`1..512`) | `100` | Maximum targets returned per page. |
| `parameterId` | string | — | Filter targets referencing a specific `parameterId`. |
| `bindingId` | string | — | Filter targets referencing a specific `bindingId`. |
| `mappingType` | string | — | Filter by `mappingType` (`"deformation_input"`). |
| `enabled` | boolean | — | Filter by `enabled` (`true` / `false`). |

### Response Codes

- `200 OK`: `{ modelId, draftId?, modelVersion, modelRevision, geometryConfigRevision, schemaVersion, hasDocument, targets, count, totalCount, filteredCount, pagination, dependencies, validation }`
- `400 Bad Request`: Invalid `model_id` or query parameter (`code: "invalid_request"`)
- `403 Forbidden`: Filesystem permission error
- `404 Not Found`: Unknown model (or unsupported mutation verb)
- `422 Unprocessable Entity`: Invalid `parameter_targets.yaml` (`code: "invalid_parameter_targets"`) or invalid underlying `geometry_bindings.yaml` (`code: "invalid_geometry_bindings"`) with sanitized `diagnostics[]` and zero host path leakage
- `500 Internal Server Error`: Tampered/missing referenced asset blob (`code: "asset_integrity_error"`)

---

## 9. Future Integration & Known Limitations

- **Next Planned Milestones:**
  - `ANAT-306B`: Transactional revision-protected parameter target CRUD/toggle APIs via `DraftService.update_draft_files()`.
  - Developer Mode Parameter Targets editor UI.
  - **Phase 3.2 — Deformation Operators** & **Phase 3.3 — Non-destructive Evaluation**: Bind deformation operators to persistent `targetId`/`bindingId` records with dedicated geometry-affecting revision/cache rules.
- **Known Limitations (`ANAT-306A`):**
  - Read-only schema, validation, dependency guards, and inspection endpoint only — no public mutation APIs or frontend target editor UI yet.
  - Only scalar numeric (`float`/`integer`) parameters with strictly ordered finite bounds (`min < max`) are supported for `"deformation_input"` by default.
  - No deformation operators, non-destructive mesh evaluation, cascade deletion, or automatic target migration across asset changes exist yet.
