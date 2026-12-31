# ANAT-224E Implementation Plan: Anatomical & Model Configuration Editing

**Phase:** Phase 2.2 — Model Draft Management  
**Prerequisite:** ANAT-224D (Complete & Validated — see [ANAT_224D_VALIDATION.md](ANAT_224D_VALIDATION.md))  
**Design Basis:** [ANATOMICAL_CONFIGURATION.md](../architecture/ANATOMICAL_CONFIGURATION.md)  
**Status:** In Progress (ANAT-224E.1, ANAT-224E.2A, ANAT-224E.2B, ANAT-224E.3A, ANAT-224E.3B, ANAT-224E.4A, and ANAT-224E.4B Complete; ANAT-224E.5 Planned)

---

## 1. Recommended Implementation Sequence

To minimize geometry regression risk, ANAT-224E should proceed in four incremental, independently testable milestones from lowest risk (bounded numeric coefficients + validation foundation) to highest complexity (derived metric expressions and profile stations):

| Milestone | Scope | Risk | Depends On |
| :--- | :--- | :---: | :--- |
| **ANAT-224E.1** *(Done)* | Read-only configuration inventory, field classification, dependency/cache audit, validation & preview/commit contracts | Low | ANAT-224D.3D |
| **ANAT-224E.2A** *(Done)* | Optional `ModelFamilyPlugin` configuration hooks, Tier C geometry validator (`geometry_validator.py`), deterministic `geometryConfigRevision` + frontend preview cache integration, non-destructive isolated preview endpoint (`POST /api/models/{model_id}/configuration/preview`) + `AbortController`/stale-response preview guard | Medium | ANAT-224E.1 |
| **ANAT-224E.2B** *(Done)* | Transactional numeric anatomical coefficient save API (`PATCH /api/models/{model_id}/configuration` via `DraftService.update_draft_files()`) + `ModelDetail.configurationSchema` exposure + schema-driven Developer Mode `DraftConfigurationEditor` (explicit Preview with isolated viewport override, Save/Discard, diagnostics, dirty-state guard, and `409 revision_conflict` recovery) | Medium | ANAT-224E.2A |
| **ANAT-224E.3A** *(Done)* | Hardened derived-metric expression validation (`core/expressions.py`, `services/expression_validator.py`), load-time/runtime bound-numeric input alignment, plugin-declared expression sections & required metric outputs (`get_required_metric_outputs()`), iterative AST complexity/depth/cycle guards, bounded representative numerical boundary sampling, and consistent dependency analyzer incomplete-analysis protection | Medium | ANAT-224E.2B |
| **ANAT-224E.3B** *(Done)* | Derived-metric expression editing via `PATCH /api/models/{model_id}/configuration` & `POST .../configuration/preview` (strictly existing formula values only, full AST/boundary/Tier C validation, zero `_GRAPH_CACHE`/LRU pollution, `currentConfigurationSchema` on `409`, immediate dependency sync) + schema-driven Developer Mode **Derived Metrics** editor UI | High | ANAT-224E.3A |
| **ANAT-224E.4A** *(Done)* | Model-independent profile schema contracts (`ModelFamilyPlugin.get_profile_schema()` / `validate_profiles()`, `services/profile_validator.py`, `plugins/human/profile_schema.py`), fixed station count & ordering invariants (`15`/`9`/`9`/`11`, monotonic `s ∈ [0, 1]`), numeric/flatness/divisor/torso-ratio/digit-tuple/symbolic-reference validation, hardened Tier C attachment & torso top-ring seam validation (`geometry_validator.py`, `HumanFamilyPlugin.validate_assembly_geometry()`), and load-time/catalog/preview integration (`profiles.yaml` stays read-only) | High | ANAT-224E.3B |
| **ANAT-224E.4B** *(Done)* | Controlled editing of existing numeric profile shaping values (`profiles.head`, `profiles.body.{torso,arm,leg}` scalars & indexed `stations[]`) via `POST .../configuration/preview` & `PATCH .../configuration` (`DraftService.update_draft_files()`), locked station topology/ordering/`s`/`neckJointStationIndex`/landmarks/`mult`/digits/`digitSegsRatio`, Tier C `neck_base` seam blocking vs warnings, and schema-driven Developer Mode **Profile Stations** editor | High | ANAT-224E.4A |
| **ANAT-224E.5** *(Next)* | ANAT-224E cross-system integration validation, stress/concurrency/rollback verification, baseline regression confirmation, and consolidated `ANAT_224E_VALIDATION.md` | Medium | ANAT-224E.2B–E.4B |

*(Note: Material swatch/MTL editing and bounded `resolutions` editing are intentionally deferred beyond ANAT-224E.4 or handled as separate follow-up sub-tickets so topology/memory budgets and appearance workflows stay cleanly decoupled from anatomical sculpting.)*

---

## 2. Detailed Milestone Scope

### ANAT-224E.2A — Validation Foundation, Plugin Contracts, `geometryConfigRevision` & Isolated Preview *(Complete)*
- **Backend (Implemented):**
  - Optional backward-compatible `get_configuration_schema()`, `validate_configuration()`, `validate_assembly_geometry()`, and `get_expression_sections()` hooks on `ModelFamilyPlugin` (`python_backend/models/base.py`), implemented for `HumanFamilyPlugin` (`python_backend/plugins/human/plugin.py`) with bounded editable numeric sections (`headSculpt`, `bodySculpt`, `ears`, non-topology `eyebrows`/`eyelashes` floats) and explicit read-only protection for topology counts, expressions, profiles, materials, components, and unknown keys.
  - Generic Tier C geometry validator (`python_backend/services/geometry_validator.py`): full per-vertex finite scan (closing `MeshData.validate()`'s `NaN` gap), index/UV/normal/color/bbox/budget/attachment checks, baseline-aware polar-cap degeneracy thresholds, and family-specific `neck_base` seam/eye/grounding validation.
  - Deterministic `geometryConfigRevision` (`compute_geometry_config_revision()` in `python_backend/schemas/model_schema.py`) exposed on `ModelSummary`/`ModelDetail` and reused by `CompositionEngine._data_fingerprint()`.
  - Non-destructive preview service & endpoint `POST /api/models/{model_id}/configuration/preview` (`python_backend/services/config_preview.py`, `router.py`, `server.py`) for editable user-defined drafts using in-memory candidate clones and isolated non-caching `CompositionEngine(registry, max_cache_entries=0)` (`use_cache=False`, `low` resolution), blocking unsafe output with HTTP `422` (`preview: null`).
- **Frontend (Implemented):**
  - Integrated `geometryConfigRevision` into `ModelSummary`, `ModelGenerationRequest`, `buildGenerationCacheKey()`, `buildDeveloperPreviewCacheKey()`, and `doesParameterSchemaChangeAffectPreview()` without altering Sculpt Mode behavior.
  - Added typed `previewDraftConfiguration()` (`src/api/backendClient.ts`, `ConfigurationPreviewApiError`) and `createConfigurationPreviewGuard()` (`src/workspaces/developer/developerPreview.ts`) with `AbortController`, scope/sequence stale-response rejection, and automatic stale mesh disposal.

### ANAT-224E.2B — Persistent Numeric Coefficient Editing API & Developer Mode UI *(Complete)*
- **Backend (Implemented):**
  - Attached plugin-declared `configurationSchema` (with current `value`/`default` and conservative bounds) to `ModelDetail` via `ModelService.get_model_detail()` and `DraftService._build_model_detail_json()`.
  - Implemented shared nested/section patch validation & YAML updater (`normalize_and_apply_configuration_patch()`, `run_isolated_geometry_validation()`, `apply_configuration_updates_to_yaml()` in `config_preview.py`), `DraftService.update_draft_configuration()` committing strictly via `DraftService.update_draft_files()`, and `PATCH /api/models/{model_id}/configuration` (`router.py`) enforcing in-lock revision verification, Tier A/B/C revalidation, no-op handling, `422 geometry_validation_failed` blocking, unrelated YAML preservation, and surgical cache invalidation.
- **Frontend (Implemented):**
  - Extended `src/api/backendClient.ts` (`ModelConfigurationSchema`, `updateDraftConfiguration()`), created `src/workspaces/developer/draftConfiguration.ts` and `DraftConfigurationEditor.tsx` (schema-driven controls, explicit **Preview Changes**, **Save**, **Discard**, diagnostics, duplicate-submission prevention, `409 revision_conflict` recovery, read-only packaged/published & unsupported-family views), integrated `previewOverrideMesh` into `Viewport3D.tsx` (instant saved-geometry restore on Discard without camera jump), and wired dirty-state model-switch protection and Sculpt isolation in `DeveloperWorkspace.tsx` & `App.tsx`.

### ANAT-224E.3A — Derived Metric Expression Validation & Dependency Analysis Hardening *(Complete)*
- **Backend (Implemented):**
  - Hardened `python_backend/core/expressions.py` with strictly iterative AST validation, evaluation, and 3-color cycle detection (`MAX_EXPRESSION_LENGTH = 2048`, `MAX_AST_NODES = 256`, `MAX_AST_DEPTH = 32`, `MAX_DEPENDENCY_DEPTH = 32`, `MAX_EXPONENT_ABS = 32.0`), guarding against division by zero, overflow, negative `sqrt`, complex fractional powers, and non-finite intermediate/final values.
  - Created `python_backend/services/expression_validator.py` sharing `get_allowed_expression_parameters()` (bound `float`/`integer` only) between load-time validation and `plugins/human/metrics.py` runtime evaluation, validating plugin-declared expression sections and `ModelFamilyPlugin.get_required_metric_outputs()` (`60` head / `24` body keys for `human`), and executing bounded representative boundary sampling (`defaults`, `all_min`, `all_max`, `param_min:<id>`, `param_max:<id>`).
  - Integrated optional `registry` into `load_model_definition()` / `ModelLoader` / `server.py` / `DraftService` / `draft_transaction.py`, and aligned `ParameterDependencyService` with plugin-declared expression sections and `core/expressions.py:extract_expression_references()`, reporting unanalyzable expression sections in `incompleteSources` so deletion is blocked rather than classified safe.

### ANAT-224E.3B — Derived Metric Expression Editing API & Developer UI *(Complete)*
- **Backend (Implemented):**
  - Extended `ModelFamilyPlugin.get_configuration_schema()` (`base.py`), `build_expression_section_schema()` (`expression_validator.py`), and `HumanFamilyPlugin.get_configuration_schema()` (`plugin.py`) to expose plugin-declared expression sections (`kind: "expressions"`, `type: "expression"`, `allowAddRemoveKeys: false`, `requiredOutput`, `referencedParameters`, `referencedMetrics`, `allowedFunctions`, `allowedInputParameters`, and complexity/depth `constraints`).
  - Extended `POST /api/models/{model_id}/configuration/preview` and `PATCH /api/models/{model_id}/configuration` (`config_preview.py`, `draft_service.py`, `router.py`) to validate and persist existing expression formulas via `validate_model_expressions()` (AST + bound-numeric inputs + cycles + complexity/depth + bounded boundary sampling) and isolated Tier C geometry validation wrapped in `isolated_metric_graph_evaluation()` (`metrics.py`, preventing `_GRAPH_CACHE` pollution), returning `currentConfigurationSchema` on `409 revision_conflict` and syncing `ParameterDependencyService` immediately after commit.
- **Frontend (Implemented):**
  - Extended `src/api/backendClient.ts`, `src/workspaces/developer/draftConfiguration.ts`, and `src/workspaces/developer/DraftConfigurationEditor.tsx` with a separate **Derived Metrics** editor (plugin-driven expression section & metric selectors, read-only metric IDs, referenced parameter/metric display, inline diagnostics, explicit **Preview Changes**, **Save**, **Discard**, combined dirty-state model-switch guard, stale preview disposal, and `409` latest-server-formula conflict recovery).

### ANAT-224E.4A — Profile Schema, Station Invariants, & Attachment Validation *(Complete)*
- **Backend (Implemented):**
  - Added optional backward-compatible `get_profile_schema(model)` and `validate_profiles(model)` hooks on `ModelFamilyPlugin` (`python_backend/models/base.py`), implemented model-independent contract validator `python_backend/services/profile_validator.py` (`PROFILE_S_TOLERANCE = 1e-9`, `validate_profile_schema_contract()`, `collect_model_profile_issues()`, `validate_model_profiles()`), and declared the human contract in `python_backend/plugins/human/profile_schema.py` (fixed station counts `15`/`9`/`9`/`11`, immutable `neckJointStationIndex == 12`, per-station symbolic landmarks & `mult` tags, numeric bounds, flatness `[0.0, 0.5]`, positive divisors `jawBaseRefWidth`/`chinBaseRefWidth`, strictly ascending torso ratios `0 < chestRatio < ribsRatio < waistRatio < hipRatio < pelvisRatio <= 1.0`, fixed finger/toe tuple & flatten/radii array shapes, and exact symbolic derived-metric availability).
  - Hardened Tier C attachment & seam validation in `python_backend/services/geometry_validator.py` (positive scale, extreme position offset, `model.coordinate_system` convention matching) and `HumanFamilyPlugin.validate_assembly_geometry()` (torso top ring vertical/horizontal/radius continuity with documented blocking, warning, and informational thresholds calibrated against packaged `human`).
  - Integrated load-time validation into `load_model_definition()` (`models/loader.py`), `ModelService._check_plugin_availability()` (isolating invalid models in catalog `errors`), and `HumanFamilyPlugin.validate_configuration()` (reused by `config_preview.py` while keeping `profiles.yaml` strictly read-only).

### ANAT-224E.4B — Profile Station Numeric Weight Editing, Preview & Transactional Save *(Complete)*
- **Backend (Implemented):**
  - Added model-independent `build_profile_configuration_sections()` (`services/profile_validator.py`) wired into `ModelFamilyPlugin.get_configuration_schema()` (`models/base.py`) and `HumanFamilyPlugin` (`plugins/human/profile_schema.py`, `plugin.py`), exposing editable numeric scalar and indexed station fields across `profiles.head` (15), `profiles.body.torso` (9), `profiles.body.arm` (9), and `profiles.body.leg` (11) while keeping `s`, `neckJointStationIndex`, symbolic `y`/`zFront`, `mult`, `scaleAbs`, `digitSegsRatio`, and digit/toe structures strictly read-only.
  - Extended `config_preview.py` (`_flatten_configuration_changes()`, `normalize_and_apply_configuration_patch()`, `apply_profile_updates_to_yaml()`) and `DraftService.update_draft_configuration()` (`draft_service.py`) to accept canonical indexed profile patches (`{ profiles: { head: { stations: { "4": { rx: 0.78 } } } } }`), enforce Tier A/B/C validation (blocking broken `neck_base` seams with `422` while allowing mild drift warnings), stage `profiles.yaml` atomically via `DraftService.update_draft_files()` (preserving all untouched YAML & `anatomy.yaml`), support zero-snapshot no-ops, and advance `modelRevision` & `geometryConfigRevision`.
- **Frontend (Implemented):**
  - Extended `src/api/backendClient.ts`, `src/workspaces/developer/draftConfiguration.ts`, and `src/workspaces/developer/DraftConfigurationEditor.tsx` with a separate schema-driven **Profile Stations** editor (`data-profile-editor="true"`) featuring profile group & station selectors, read-only structural/index/landmark badges, numeric controls with bounds/units/monotonic checks, explicit **Preview Changes**, **Save**, **Discard**, warning/error diagnostics, combined dirty-state switch protection, stale preview disposal, and `409` latest-server-value conflict recovery.

### ANAT-224E.5 — ANAT-224E Integration Validation & Documentation
- Complete end-to-end live HTTP validation across coefficients, derived expressions, profile stations, preview isolation, concurrent `409` races, rollback on geometry-validation failure, cold backend restart persistence, Sculpt Mode isolation, and all 11 packaged `human` baseline regression cases.
- Deliver `docs/project/ANAT_224E_VALIDATION.md` and update architecture/status/roadmap docs.

---

## 3. Dependencies & Prerequisites

- **Existing Foundations Reused (Zero New Dependencies):**
  - `DraftService.update_draft_files()` & immutable snapshots (`ANAT-224A`)
  - Pure-Python `yaml_loader.py` & `dump_yaml()` (`ANAT-222`)
  - Safe AST `CompiledMetricGraph` (`core/expressions.py`)
  - `ParameterDependencyService` (`ANAT-224D.1`)
  - `PluginRegistry` & `ModelFamilyPlugin` (`python_backend/models/`)
  - Developer Mode `Viewport3D` isolated `developerPreviewGroup` & `createAsyncRequestGuard()`
- **Required Pre-Edit Fixes:**
  1. *(Done — ANAT-224E.2A)* `geometryConfigRevision` exposure and frontend cache-key integration (eliminated stale Developer preview risk).
  2. *(Done — ANAT-224E.2A)* Per-vertex finite scan in Tier C geometry validator (closed `MeshData.validate()` `NaN` blind spot).
  3. *(Done — ANAT-224E.3A)* Bound-numeric-only input filtering, plugin-declared expression sections, required metric output checks, iterative complexity/depth limits, and bounded boundary sampling in `expression_validator.py` & `loader.py` (aligned load-time with `metrics.py` runtime and `ParameterDependencyService`).

---

## 4. Key Risks & Mitigations

| Risk | Impact | Mitigation |
| :--- | :---: | :--- |
| **Stale Developer preview after committing `anatomy.yaml`/`profiles.yaml`** | High | Introduce `geometryConfigRevision` in ANAT-224E.2 and include it in frontend preview cache keys without regressing lifecycle-only zero-regeneration. |
| **Unbound/non-numeric parameter referenced in edited expression** | High | Align `loader.py` with `metrics.py` allowed-input filter before enabling expression edits in ANAT-224E.3. |
| **Schema-valid extreme coefficients causing NaN vertices or severed neck seam** | High | Enforce Tier C geometry-output validation (full finite scan + seam alignment + bounding box checks) in both preview and locked commit. |
| **Preview latency on pure-Python generation** | Medium | Generate candidate previews at `low` resolution (`~0.3–0.8s`), debounce/explicitly trigger preview, cancel superseded requests via `AbortController`, and isolate from shared LRU cache. |
| **Hardcoding human-specific UI or backend validators** | Medium | Drive all configuration schemas, section lists, and semantic rules through optional `ModelFamilyPlugin` hooks; keep unknown YAML sections read-only and preserved verbatim. |

---

## 5. Testing Strategy

Every ANAT-224E implementation ticket must maintain:
1. **Backend Unit & HTTP Tests:** Tier A/B/C validation rejections (NaN, cycles, unbound refs, negative radii, detached neck, vertex budget), preview disk/cache immutability, `403` packaged protection, `409 revision_conflict` & concurrent races, atomic rollback, YAML field preservation, cold restart persistence, and surgical cache invalidation.
2. **Frontend Unit & SSR Tests:** Schema-driven control rendering for non-human synthetic models, preview stale-response cancellation, dirty-state model-switch protection, conflict recovery UI, `geometryConfigRevision` preview invalidation vs. lifecycle-only cache hit preservation, and Sculpt Mode isolation.
3. **Live E2E Integration Tests:** Isolated temporary `ANATOMIA_DATA_DIR` testing preview → commit → geometry fingerprint change (proving edit took effect) → cold restart persistence → packaged `human` SHA-256 invariance.
4. **Regression Baseline:** All 11 packaged `human` baseline geometry regression cases (`baseline.json`) must remain bit-for-bit identical.

---

## 6. Open Architectural Questions

1. **Preview Trigger Mode:** Should Developer Mode trigger candidate geometry preview automatically on debounced input changes (`~300ms`, `low` resolution) or via an explicit **Preview Changes** button (avoiding lag on slower CPUs during rapid numeric typing)?
2. **Extreme-Bounds Expression Sampling:** When validating edited derived metric expressions in Tier B, should the backend evaluate only at parameter defaults, or also at parameter `[min, max]` corner samples (e.g., all-min / all-max / per-referenced-param min & max) to catch domain errors like `sqrt(...)` or division-by-zero that only trigger away from defaults?
3. **Topology-Affecting Integer Counts (`strandCount`, `upperCount`, `lowerCount`, `segLen`, `resolutions`):** Should these remain read-only until a dedicated topology/resolution budget UI exists, or be exposed in ANAT-224E.2 with strict hard caps?
4. **Parameter Dependency Interaction on Unbound Parameters:** If a future milestone allows derived expressions to reference an **unbound** numeric parameter, should referencing it automatically be rejected (preserving strict `bindingStatus` immutability until Phase 3 declarative bindings) or explicitly promote it? Current recommendation: **reject unbound parameter references in derived expressions during ANAT-224E** so `bindingStatus` semantics remain clean and predictable.
5. **Material Defaults (`skinTone`, `lipColor`, `lipIntensity`):** Since `materials.defaults` can influence head vertex colors when a caller omits explicit appearance overrides, should material defaults editing live in a separate appearance-focused ticket after ANAT-224E.4 with dedicated swatch preview?
