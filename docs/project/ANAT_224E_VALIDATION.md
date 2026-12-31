# ANAT-224E Validation Report: Anatomical Configuration Integration

**Milestone:** ANAT-224E (`ANAT-224E.1`, `ANAT-224E.2A`, `ANAT-224E.2B`, `ANAT-224E.3A`, `ANAT-224E.3B`, `ANAT-224E.4A`, `ANAT-224E.4B`, `ANAT-224E.5`)  
**Phase:** Phase 2.2 — Model Draft Management  
**Validation Date:** `2026-12-29`  
**Status:** Accepted (Automated Backend, Frontend, and Live Backend E2E Suites Passing; Interactive Browser WebGL DOM & Electron Desktop GUI Not Verified in Headless Runs)

---

## 1. Completed Implementation Scope

ANAT-224E delivers model-independent, schema-driven, isolated-previewed, and transactionally validated editing of geometry-affecting model configuration in user-defined drafts across three domains (`anatomy.yaml` bounded numeric coefficients, `anatomy.yaml` existing derived metric expressions, and `profiles.yaml` bounded numeric shaping scalars & indexed station fields):

- **ANAT-224E.1 (Read-Only Anatomical Configuration Inventory & Contracts):**
  - Source-verified inventory, impact/risk field classification, AST dependency map, cache-invalidation gap audit, 3-tier validation contracts, and implementation plan in [ANATOMICAL_CONFIGURATION.md](../architecture/ANATOMICAL_CONFIGURATION.md) and [ANAT_224E_PLAN.md](ANAT_224E_PLAN.md).
- **ANAT-224E.2A (Plugin Contracts, Tier C Geometry Validation, `geometryConfigRevision`, & Isolated Preview Foundation):**
  - Optional backward-compatible `ModelFamilyPlugin` hooks (`get_configuration_schema()`, `validate_configuration()`, `validate_assembly_geometry()`, `get_expression_sections()`).
  - Generic Tier C geometry validator (`python_backend/services/geometry_validator.py`) inspecting every vertex coordinate, triangle index, normal, UV, vertex color, bounding box, vertex/triangle budget, and attachment transform/dimension with baseline-aware polar-cap thresholds (`<= 7%` info, `> 7%` warning, `> 25%` blocking error) and family-specific `neck_base` seam checks.
  - Deterministic `geometryConfigRevision` (`compute_geometry_config_revision()`) shared by `ModelSummary`/`ModelDetail` and `CompositionEngine._data_fingerprint()`.
  - Isolated non-destructive `POST /api/models/{model_id}/configuration/preview` (`python_backend/services/config_preview.py`) and frontend `createConfigurationPreviewGuard()` (`AbortController`, scope/seq stale rejection, GPU `mesh.dispose()`).
- **ANAT-224E.2B (Transactional Numeric Anatomical Coefficient Editing):**
  - `PATCH /api/models/{model_id}/configuration` (`DraftService.update_draft_configuration()` committing strictly via `DraftService.update_draft_files()`) for plugin-declared bounded numeric sections (`anatomy.headSculpt`, `anatomy.bodySculpt`, `anatomy.ears`, non-topology floats in `anatomy.eyebrows`/`anatomy.eyelashes`) and schema-driven Developer Mode `DraftConfigurationEditor.tsx` with explicit **Preview Changes**, **Save**, **Discard**, `previewOverrideMesh`, and `409 revision_conflict` recovery.
- **ANAT-224E.3A & ANAT-224E.3B (Derived Metric Expression Hardening & Editing):**
  - Strictly iterative AST allow-list (`python_backend/core/expressions.py`) with length/node/depth/exponentiation/overflow/domain/div-by-zero guards, `python_backend/services/expression_validator.py` aligning load-time and runtime bound-numeric inputs (`float`/`integer`, `bindingStatus != "unbound"`), plugin-declared `get_expression_sections()` & `get_required_metric_outputs()`, bounded representative boundary sampling (`defaults`, `all_min`, `all_max`, `param_min`/`param_max`), `ParameterDependencyService` alignment, thread-local `isolated_metric_graph_evaluation()` (`plugins/human/metrics.py`), and separate Developer Mode **Derived Metrics** editor (`DraftConfigurationEditor.tsx`).
- **ANAT-224E.4A & ANAT-224E.4B (Profile Schema, Station Invariants, Attachment Validation & Profile Station Editing):**
  - Optional `ModelFamilyPlugin.get_profile_schema()` & `validate_profiles()` hooks, model-independent `python_backend/services/profile_validator.py` (`PROFILE_S_TOLERANCE = 1e-9`, `build_profile_configuration_sections()`), human profile schema `python_backend/plugins/human/profile_schema.py` enforcing fixed station counts (`15` head, `9` torso, `9` arm, `11` leg), strictly monotonic `s ∈ [0, 1]`, positive radii/divisors, flatness `[0, 0.5]`, monotonic torso ratios, immutable structural fields (`neckJointStationIndex`, `s`, symbolic landmarks, `mult` tags, `digitSegsRatio`, digit tuples), hardened attachment & torso top-ring seam validation (`geometry_validator.py`, `HumanFamilyPlugin.validate_assembly_geometry()`), canonical indexed profile preview/save (`apply_profile_updates_to_yaml()`), and separate Developer Mode **Profile Stations** editor (`DraftConfigurationEditor.tsx`).
- **ANAT-224E.5 (Full Cross-System Integration Validation & Defect Fix):**
  - Audited automated coverage across all ANAT-224E sub-milestones and added combined cross-file backend (`python_backend/tests/test_anatomical_config_integration.py` — 4 suites) and live HTTP subprocess E2E (`tests/e2e/anatomical_configuration_integration.test.ts` — 1 full 15-step + concurrent race + metadata/lifecycle + preset + OBJ/MTL export + cold restart suite) tests spanning `anatomy.yaml` coefficients + derived metric expressions + `profiles.yaml` stations in a single preview and a single atomic commit.
  - **Defect Discovered & Fixed:** `DraftService.update_draft_metadata()` (`python_backend/services/draft_service.py`) previously flushed `CompositionEngine` and `CompiledMetricGraph` caches on metadata-only edits (`name`, `description`, `tags`) even though `geometryConfigRevision` was unchanged. Added `include_geometry_caches: bool = True` to `DraftService._invalidate_model_caches()` and passed `include_geometry_caches=False` from `update_draft_metadata()`, preserving `100%` component cache hits (`cacheMisses == []`) across both metadata-only and lifecycle-only edits while still evicting `ModelLoader`.

**Explicitly Out of Scope (Not Implemented):** Structural profile editing (adding/removing/reordering stations, editing station `s`, `neckJointStationIndex`, symbolic landmarks, `mult` tags, digit topology, `digitSegsRatio`), adding/deleting/renaming derived metric keys, topology count editing, `materials.yaml` / `manifest.yaml` resolution / `components/*.yaml` editors, mesh import, semantic regions, custom geometry bindings, deformation operators, and model publishing.

---

## 2. Combined Cross-File Integration Workflow

Verified end-to-end against a live Python backend subprocess in an isolated temporary `ANATOMIA_DATA_DIR` (`tests/e2e/anatomical_configuration_integration.test.ts`) and in-process backend integration tests (`python_backend/tests/test_anatomical_config_integration.py`):

1. **Create Draft:** Clone packaged `human` via `POST /api/models/human/drafts` while recording packaged `human` revisions and full-body geometry SHA-256 fingerprint.
2. **Warm & Baseline Saved Geometry:** Generate the draft at `low` and `medium` resolutions to record deterministic SHA-256 geometry fingerprints and verify `100%` warm cache hits.
3. **Combined Multi-Domain Preview:** Submit one combined `POST /api/models/{id}/configuration/preview` containing:
   - a numeric coefficient edit (`anatomy.headSculpt.eyeHalfWRatio`),
   - an existing derived metric expression edit (`anatomy.derivedHeadMetrics.nose_width` introducing a new bound parameter reference `eyeWidth`), and
   - an indexed profile station numeric edit (`profiles.head.stations["4"].rx`, plus torso `chestRatio` in backend tests).
4. **Verify Candidate Geometry & Isolation:** Confirm candidate geometry SHA-256 differs from saved geometry, Tier A/B/C diagnostics report `valid: true` with `errorCount: 0`, and zero disk writes, zero snapshot creation, zero `CURRENT`/`modelRevision`/`geometryConfigRevision` mutations, zero `presets.json` mutations, and zero shared `CompositionEngine` or `_GRAPH_CACHE` pollution occurred.
5. **Discard & Saved Geometry Recovery:** Verify repeated saved-model generation returns the exact original geometry SHA-256 with `100%` component cache hits (`cacheMisses: []`) without needing any backend mutation or cache flush.
6. **Atomic Combined Cross-File Save:** Submit the combined `anatomy.yaml` + `profiles.yaml` patch via `PATCH /api/models/{id}/configuration` with `expectedModelRevision`.
7. **Verify Revisions, Snapshot Atomicity & Dependency Sync:** Confirm exactly one new immutable revision snapshot is created, both `modelRevision` and `geometryConfigRevision` advance, unrelated YAML keys/categories/parameters/stations remain preserved verbatim, `ParameterDependencyService` immediately reflects the new `eyeWidth` reference in `derivedHeadMetrics.nose_width`, and a repeated identical save returns `noOp: true` with zero new snapshots or revision changes.
8. **Invalid Cross-File Rollback & Concurrent Races:**
   - Valid `anatomy.yaml` + invalid torso ratio (`400 configuration_validation_failed`), valid `anatomy.yaml` + blocking `neck_base` seam defect (`422 geometry_validation_failed`), and simulated filesystem write failure during commit (`500`) all roll back atomically: neither `anatomy.yaml` nor `profiles.yaml` changes, `CURRENT` and revisions stay unchanged, no orphaned `.staging-*` directories remain, and warm caches stay un-evicted.
   - Concurrent competing `PATCH /api/models/{id}/configuration` requests (both multi-threaded backend and live HTTP `Promise.allSettled`) produce strictly `1×200` and `1×409 revision_conflict` returning `currentModelRevision` and `currentConfigurationSchema`.
9. **Cold Backend Restart & Packaged Invariance:** Stop and restart `server.py` against the same temporary `ANATOMIA_DATA_DIR`; verify combined coefficient, expression, and profile edits, `modelRevision`, `geometryConfigRevision`, saved user presets, and edited geometry persist identically while packaged `human` revisions, files, and full-body geometry fingerprint remain bit-for-bit unchanged.

---

## 3. Tier A / B / C Geometry, Expression & Profile Validation Results

| Layer / Check | Verified Enforcement |
| :--- | :--- |
| **Tier A — Schema & Allow-list** | Rejects unknown sections/fields (`400`), read-only structural/topology fields (`neckJointStationIndex`, `s`, `strandCount`, `mult`, `digitSegsRatio`, `materials`, `resolutions` → `400 read_only_field`), adding/removing/renaming expression keys or profile stations, invalid station indices (`400 invalid_station_index`), booleans/strings/`NaN`/`Infinity`, and out-of-range numeric bounds without silent clamping. |
| **Tier B — Semantic, Expression & Profile Invariants** | Enforces iterative AST allow-list (`MAX_EXPRESSION_LENGTH`, `MAX_AST_NODES`, `MAX_AST_DEPTH`, `MAX_DEPENDENCY_DEPTH`, `MAX_EXPONENT_ABS`), bound numeric inputs only (`float`/`integer`, `bindingStatus != "unbound"`), required output metric keys (`60` head / `24` body), cycle & symbol-collision rejection, bounded representative boundary sampling (`defaults`, `all_min`, `all_max`, `param_min`/`param_max`) catching division-by-zero/domain/overflow, fixed profile station counts (`15`/`9`/`9`/`11`), strictly monotonic `s ∈ [0, 1]`, positive radii/divisors, flatness `[0, 0.5]`, and strictly ascending torso ratios (`0 < chest < ribs < waist < hip < pelvis <= 1.0`). |
| **Tier C — Geometry & Attachment Output** | Scans every vertex coordinate, index, normal, UV, vertex color, bounding box, vertex/triangle budget, attachment finiteness/positive scale/offset/radii/`coordinateSystem` convention match, and `human` torso top-ring (`iv = 0`) continuity against `neck_base`. Blocking defects (`422 geometry_validation_failed`, `preview: null`) prevent preview output and transactional commit; mild alignment drifts emit `warning` diagnostics while permitting commit; expected polar-cap degeneracies (`<= 7%`) emit `info`. |
| **Dependency Sync** | `ParameterDependencyService` resolves plugin-declared expression sections via AST extraction (`core/expressions.py:extract_expression_references()`), immediately reflects committed expression edits, protects referenced parameters from deletion, and marks unanalyzable sections in `incompleteSources`. |

---

## 4. Cache, Revision & Preview Isolation Findings

- **`geometryConfigRevision` Semantics:**
  - Advances deterministically on any committed coefficient, expression, or profile edit.
  - Remains **strictly invariant** across draft metadata edits (`PATCH /api/models/{id}/metadata`) and parameter lifecycle edits (`PATCH /api/models/{id}/parameters/{pid}/lifecycle`).
- **Component Cache Behavior:**
  - After the ANAT-224E.5 fix to `DraftService.update_draft_metadata()` (`include_geometry_caches=False`), both metadata-only and lifecycle-only edits preserve `100%` component cache hits (`cacheHits: ["body", "head"]`, `cacheMisses: []`).
  - Failed previews (`400`/`422`), failed commits (`400`/`409`/`422`/`500`), and no-op commits (`noOp: true`) preserve warm `CompositionEngine` caches untouched.
  - Successful geometry-affecting commits invalidate **only** the edited draft's entries across `ModelLoader`, `CompositionEngine`, and `CompiledMetricGraph`; sibling drafts and packaged `human` retain warm cache hits (`cacheHits: ["body", "head"]`, `cacheMisses: []`).
- **Preview Isolation:**
  - `ConfigurationPreviewService` deep-copies the live `ModelDefinition` in memory, runs an isolated `CompositionEngine(registry, max_cache_entries=0)` (`use_cache=False`) inside `isolated_metric_graph_evaluation()`, leaves disk snapshots/`CURRENT`/revisions/presets/shared LRU/`_GRAPH_CACHE` completely untouched, and pairs with frontend `createConfigurationPreviewGuard()` to abort and `.dispose()` superseded GPU geometries while restoring `savedDevDecoded` on **Discard** with zero backend refetch.

---

## 5. Model, Preset, Lifecycle & Export Compatibility

- **Packaged `human` & Baseline Regression:** All **11 / 11** baseline geometry regression cases (`112 / 112` meshes) in `python_backend/tests/fixtures/baseline.json` match pre-refactor SHA-256 hashes identically (`baseline.json` and `data/models/human/` untouched).
- **Built-In & User Presets:** All 6 built-in YAML presets remain valid and generate cleanly on edited drafts; user presets created before and after combined configuration edits persist verbatim in `presets.json` without value mutation.
- **Draft Metadata & Parameter Lifecycle Compatibility:** Creating drafts, editing metadata (`name`/`description`/`tags`), creating/editing/deprecating/replacing/reactivating/deleting unbound parameters, and protecting bound procedural parameters remain fully operational alongside committed anatomical configuration changes.
- **Wavefront OBJ / MTL Export:** `POST /api/models/{id}/export/obj` exports valid `.obj` (named `Head_Neck`/`Torso`/`Arm_*`/`Leg_*` objects, valid `v`/`vt`/`vn`/`f` geometry with finite coordinates) and `.mtl` (`Skin_Sculpt`, `Eye_Surface`, `Hair_Sculpt`) using the updated draft geometry cleanly before and after cold restart.
- **Cross-Workspace Isolation:** Automated frontend tests verify that Developer Mode coefficient, expression, and profile edits, previews, discards, and saves keep Sculpt Mode parameter values, presets, undo/redo history, and viewport state completely isolated, while preserving Developer Mode selected model, active component, component visibility, visualization mode, and camera pose.

---

## 6. Automated vs. Manual / Unverified Coverage

### Automated Verification (Executed & Passing on `2026-12-29`, Windows host)

| Suite | Command | Passed | Failed | Skipped | Notes |
| :--- | :--- | ---: | ---: | ---: | :--- |
| Backend unittest suite | `python -m unittest discover -s python_backend/tests -v` | **239** | 0 | 3 | 3 Windows unprivileged symlink skips; `11/11` baseline regression cases exact SHA-256 match |
| Python bytecode compile | `python -m compileall -q python_backend` | **Pass** | 0 | 0 | Exit code `0` |
| Frontend unit & SSR tests | `npm run test:frontend` | **146** | 0 | 0 | `25` suites incl. coefficient, expression, profile, revision & preview guards |
| Live backend E2E tests | `npm run test:e2e` | **11** | 0 | 0 | `5` suites (`9` test files) incl. combined `ANAT-224E.5` 15-step cross-file E2E |
| TypeScript static check | `npm run lint` (`tsc --noEmit`) | **Pass** | 0 | 0 | `0` errors |
| Production web bundle | `npm run build` (`vite build`) | **Pass** | 0 | 0 | Clean Vite bundle (`base: './'`) |
| Electron JS syntax check | `node --check electron/main.cjs; node --check electron/preload.cjs; node --check electron/dev.mjs` | **Pass** | 0 | 0 | Exit code `0` |

### Not Verified (Requires Interactive Runtime)

- **Interactive Browser DOM & Live WebGL Canvas:** Real browser click/input/focus workflows, interactive orbit/zoom while toggling `previewOverrideMesh`, and visual inspection of WebGL rendering in Chromium/Playwright were **not** executed (frontend tests run via Node SSR `renderToStaticMarkup` and pure TypeScript state/client modules).
- **Electron Desktop GUI & Packaging:** Launching `npm run electron:dev`, OS-native save dialogs, and packaged desktop installers were **not** manually tested in this validation pass (only JS syntax checks via `node --check`).

---

## 7. Known Limitations & Remaining Risks

1. **Bounded Boundary Sampling Is Not Formal Proof:** `build_representative_input_samples()` tests `defaults`, `all_min`, `all_max`, and per-referenced-parameter min/max combinations deterministically without exponential blowup, so a pathological expression that only divides by zero at an interior multi-parameter cancellation point (e.g., `1 / (a - b)` where `a != b` at corners/defaults) could still fail at runtime if reached during sculpting.
2. **Low-Resolution Preview vs. High-Resolution Geometry:** Preview and save Tier C validation execute at `low` resolution for interactive responsiveness; subtle high-resolution self-intersections or dense-mesh artifacts are not checked at `high` resolution during save.
3. **YAML Comment Normalization:** Persisting `anatomy.yaml` and `profiles.yaml` through the pure-Python `dump_yaml()` serializer preserves all semantic keys, sections, ordering, and plugin-private fields verbatim, but does not preserve inline YAML comments.
4. **Interactive Browser & Electron UX:** Real-browser focus management, rapid multi-tab editor interactions, and Electron desktop packaging remain manually unverified in this headless test pass.
5. **External Concurrent File Writers:** Per-draft advisory file locks (`DraftStorage.draft_lock`) and atomic `CURRENT` pointer swaps protect Anatomia backend writers; external processes manually modifying files under `ANATOMIA_DATA_DIR/models/drafts/` concurrently remain unsupported.

---

## 8. Acceptance Status & Readiness for Next Phase

**ANAT-224E Status: ACCEPTED.**

All ANAT-224E sub-milestones (`ANAT-224E.1` through `ANAT-224E.5`) are implemented and verified end-to-end with zero test failures, zero regressions across the 11 packaged geometry baselines, verified cross-file (`anatomy.yaml` + `profiles.yaml`) transactional atomicity, isolated previews, hardened Tier A/B/C validation, and preserved metadata/lifecycle cache invariance.

**Recommended Next Steps:** Proceed to **`ANAT-225` (Draft Validation, Saving, and Reopening)** and **`ANAT-226` (Phase 2.2 Final Integration Testing & Documentation)** to complete Phase 2.2 before advancing to Phase 3 (semantic regions, custom geometry bindings, deformation operators, mesh import, and publishing).
