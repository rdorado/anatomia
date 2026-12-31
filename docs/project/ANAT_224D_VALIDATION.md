# ANAT-224D Validation Report: Parameter Lifecycle Integration

**Milestone:** ANAT-224D (`ANAT-224D.1`, `ANAT-224D.2`, `ANAT-224D.3A`, `ANAT-224D.3B`, `ANAT-224D.3C`, `ANAT-224D.3D`)  
**Phase:** Phase 2.2 — Model Draft Management  
**Validation Date:** `2026-12-29`  
**Status:** Accepted (Automated Backend, Frontend, and Live Backend E2E Suites Passing; Browser WebGL / Electron GUI Not Verified in Headless Test Runs)

---

## 1. Completed Implementation Scope

ANAT-224D delivers complete, conservative, transactional parameter lifecycle management for user-defined model drafts across dependency analysis, safe unbound deletion, reversible deprecation metadata, backend lifecycle APIs, and Developer/Sculpt UI integration:

- **ANAT-224D.1 (Read-Only Parameter Dependency Analysis):**
  - Strictly read-only `python_backend/services/parameter_dependencies.py` (`ParameterDependencyService`, `analyze_parameter_dependencies()`) and `GET /api/models/{model_id}/parameters/{parameter_id}/dependencies`.
  - Inspects referencing definitions (`dependencies`, `migrations`, `replacementParameter`), direct and transitive AST-parsed derived-metric expressions (`anatomy.yaml`, never `eval`/`exec`), canonical & map-style `visibleWhen` rules, built-in YAML presets and read-only user `presets.json` (`PresetService.inspect_presets_for_parameter()`), component dependencies (`toggleKey`, `affectsComponents`, primary/group/downstream components), future `bindings`/`deformers` declarations, completeness (`analysisComplete`, `analyzedSources`, `incompleteSources`), and conservative `deletionSafety` (`potentially_safe` | `caution` | `blocked`).
- **ANAT-224D.2 (Safe Deletion of Unbound Parameters):**
  - Pure eligibility and YAML removal helpers in `python_backend/services/parameter_deleter.py`, locked in-transaction `changes_builder` hook in `python_backend/services/draft_transaction.py`, `DraftService.delete_draft_parameter()`, and `DELETE /api/models/{model_id}/parameters/{parameter_id}`.
  - Revalidates dependencies inside the single unified draft transaction lock (zero TOCTOU), blocks bound/referenced/caution/incomplete deletions (`409`), preserves YAML order/fields, and integrates explicit confirmation + `409 revision_conflict` **Reload latest** recovery in `DraftParameterEditor.tsx`.
- **ANAT-224D.3A (Parameter Deprecation Schema & Lifecycle Validation):**
  - Optional `deprecated: bool` (default `false`) and `replacementParameter: str | null` (default `null`, valid only when `deprecated: true`) on `ParameterDefinition` (`python_backend/schemas/parameter_schema.py`).
  - Iterative 3-color directed-graph validation (`validate_parameter_replacements()`) rejecting missing targets, self-references, cycles, dead-end deprecated chains, type mismatches, vector dimension mismatches, and enum option incompatibilities.
  - Dependency analysis recognition of incoming `replacement_target` references (`counts.replacementReferences`, blocking reason `referenced_by_replacement`).
- **ANAT-224D.3B (Backend Parameter Lifecycle API & Windows `CURRENT` Concurrency Fix):**
  - `python_backend/services/parameter_lifecycle.py`, `DraftService.update_draft_parameter_lifecycle()`, no-op (`allow_noop=True`) and geometry-cache preservation (`invalidate_geometry_caches=False`) hooks in `draft_transaction.py`, geometry-focused `CompositionEngine._data_fingerprint()`, and `PATCH /api/models/{model_id}/parameters/{parameter_id}/lifecycle`.
  - Resolved Windows concurrent `os.replace(..., CURRENT)` `WinError 5` sharing races via per-path pointer locking and narrowly scoped bounded Windows sharing retries in `python_backend/models/draft_storage.py` and `python_backend/models/loader.py`.
- **ANAT-224D.3C (Developer Mode Lifecycle Controls & Sculpt Mode Warnings):**
  - `updateDraftParameterLifecycle()` in `src/api/backendClient.ts`; schema-driven replacement compatibility/cycle filtering and tightened `isParameterRevisionConflictError()` in `src/workspaces/developer/draftParameters.ts`.
  - Separate **Parameter Lifecycle** editor, read-only packaged/published/deprecated presentation, list/detail `Active`/`Deprecated` + `Replacement` indicators distinct from `Bound`/`Unbound`, dirty-state model-switch integration, `noOp` skip-refresh, dependency refresh, and `409 revision_conflict` recovery in `DraftParameterEditor.tsx` / `DeveloperWorkspace.tsx` / `App.tsx`.
  - Informational-only Sculpt Mode `Deprecated` badges, tooltips, and recommended replacement notices across all 7 control types in `SchemaParameterControl.tsx` & `ControlDock.tsx`.
- **ANAT-224D.3D (Integration Validation & Documentation):**
  - Coverage audit across backend, frontend, and live E2E test suites; closed 5 targeted gaps:
    1. Complete 12-step live HTTP unbound parameter lifecycle E2E test (`create draft` → `create unbound` → `edit` → `deprecate` → `assign replacement` → `protect replacement target from deletion` → `change replacement` → `clear replacement` → `reactivate` → `verify functional` → `delete` → `cold restart reload`).
    2. Bound procedural parameter live E2E protection (deprecate/reactivate, retain non-default value & geometry behavior, reject deletion with `409 bound_parameter_protected`, preserve user presets).
    3. Live concurrent HTTP lifecycle race (`Promise.allSettled` → `1×200`, `1×409 revision_conflict`) + zero orphaned `.staging-*` snapshot check.
    4. Full deterministic geometry fingerprinting covering `positions`, `normals`, `uvs`, `colors`, `indices`, `leftEye`/`rightEye` transforms, component `attachments` (`neck_base`), and `groundY` across both backend and live E2E suites.
    5. Cross-workspace Developer dirty-state & stale async guard verification in `tests/frontend/draft_parameter_lifecycle.test.ts`.

**Explicitly Out of Scope (Not Implemented):** Parameter renaming, bound parameter deletion, automatic parameter/preset migrations, anatomy/profile/material/component editing, semantic regions, geometry bindings, deformation operators, mesh import, and model publishing.

---

## 2. Complete Parameter Lifecycle Workflow

Verified end-to-end against a live Python backend subprocess in an isolated temporary `ANATOMIA_DATA_DIR` (`tests/e2e/draft_parameter_lifecycle.test.ts`):

1. **Create Draft:** Clone packaged `human` via `POST /api/models/human/drafts` (leaving packaged `data/models/human/` untouched).
2. **Create Unbound Parameter:** Create `e2eLifecycleParam` (plus unbound targets `e2eReplaceTargetA`, `e2eReplaceTargetB`, and incompatible integer `e2eIntParam`) via `POST /api/models/{id}/parameters`.
3. **Edit Definition:** Update `label`, `description`, and `default` via `PATCH /api/models/{id}/parameters/e2eLifecycleParam`.
4. **Deprecate & Assign Replacement:** Mark `e2eLifecycleParam` `deprecated: true` with `replacementParameter: "e2eReplaceTargetA"` via `PATCH /api/models/{id}/parameters/e2eLifecycleParam/lifecycle`.
5. **Verify Dependency Protection:** `GET .../e2eReplaceTargetA/dependencies` reports `counts.replacementReferences: 1`, `safetyStatus: "blocked"`, `deletable: false`; `DELETE .../e2eReplaceTargetA` is rejected with HTTP `409` (`parameter_has_dependencies`).
6. **Multi-Hop & Change Replacement:** Validate multi-hop chain (`e2eLifecycleParam -> e2eReplaceTargetA -> e2eReplaceTargetB`), reject dead-end deprecated targets (`400 invalid_replacement_chain`) and incompatible types (`400 incompatible_replacement`), then switch `e2eLifecycleParam` to `e2eReplaceTargetB` and confirm `e2eReplaceTargetA`'s incoming `replacementReferences` drops to `0`.
7. **Clear Replacement:** Set `replacementParameter: null` while keeping `deprecated: true`; confirm `e2eReplaceTargetB` returns to `replacementReferences: 0` and `safetyStatus: "potentially_safe"`.
8. **Reactivate:** Set `deprecated: false`; verify `replacementParameter` is `null`.
9. **Verify Functional Unbound Behavior:** Generate with non-default runtime value (`e2eLifecycleParam: 0.9`); verify `100%` component cache hits (`cacheMisses: []`) and identical geometry fingerprint.
10. **Safe Delete:** Confirm `e2eLifecycleParam` is `potentially_safe`, delete via `DELETE /api/models/{id}/parameters/e2eLifecycleParam`, and confirm removal.
11. **Bound Parameter Protection:** Deprecate bound `noseWidth` → `noseLength` while preserving non-default `noseWidth: 0.45` geometry output, preserving user preset `Bound Lifecycle Preset`, and blocking `DELETE .../noseWidth` with `409 bound_parameter_protected`.
12. **Cold Restart Persistence:** Stop and restart `server.py` against the same temporary `ANATOMIA_DATA_DIR`; verify `modelRevision`, parameter set, saved presets, and packaged `human` isolation remain intact.

---

## 3. Validation & Dependency Protection Results

| Check | Enforcement & Verified Outcome |
| :--- | :--- |
| **Bound parameter protection** | Bound procedural parameters (`bindingStatus: "bound"`) can be deprecated and reactivated on editable drafts, keep their values/geometry/presets unchanged, and are unconditionally rejected on `DELETE` (`409 bound_parameter_protected`). |
| **Replacement target protection** | Any parameter referenced via `replacementParameter` reports `kind: "replacement_target"`, `counts.replacementReferences >= 1`, and blocking reason `referenced_by_replacement`, preventing deletion until all incoming references are changed or cleared. |
| **Replacement graph rules** | Valid direct and multi-hop chains pass; missing targets (`400 replacement_not_found`), self-references (`400 replacement_self_reference`), 2-node/3-node cycles (`400 replacement_cycle`), dead-end deprecated targets (`400 invalid_replacement_chain`), cross-type targets (`400 incompatible_replacement`), vector dimension mismatches (`400`), and enum option mismatches (`400`) are rejected identically by backend graph validation and frontend candidate filtering. |
| **Preset, migration, expression, visibility & component safety** | Built-in YAML presets, user `presets.json` (current, older, newer, legacy `{face, body}`), manifest `migrations`, AST-parsed derived metrics, `visibleWhen` rules, component `toggleKey`/`affectsComponents`, and future `bindings`/`deformers` block deletion; corrupt/unreadable preset sources trigger `incomplete_dependency_analysis` (`409`). |
| **Read-only model boundaries** | Packaged, published, and deprecated *models* reject all lifecycle/edit/create/delete mutations with `403 read_only_model` and render strictly read-only in Developer Mode. |

---

## 4. Transaction & Concurrency Results

- **Model-Wide Optimistic Concurrency:** All lifecycle, edit, create, and delete mutations require `expectedModelRevision` (`sha256:<64-hex>`). Missing/malformed tokens return `400`; stale revisions return `409 revision_conflict` with `currentModelRevision` and `currentParameter`.
- **Concurrent Races:** Multi-threaded backend races (`test_draft_parameter_lifecycle.py`, `test_draft_parameter_deletion.py`, `test_draft_transactions.py`) and live HTTP `Promise.allSettled` races (`tests/e2e/draft_parameter_lifecycle.test.ts`) commit exactly one winner (`200`) and reject competing stale writers (`409 revision_conflict`) with zero silent overwrites and zero orphaned `.staging-*` directories.
- **Windows `CURRENT` Concurrency Hardening:** High-contention concurrent reader/writer stress tests (`test_28_concurrent_current_pointer_stress_and_transient_sharing_recovery`, `test_29_bounded_windows_retry_and_immediate_failure_for_non_transient_permissions`) verify atomic `CURRENT` pointer consistency and bounded recovery from transient Windows sharing locks (`WinError 5`/`32`) while failing fast on non-transient permissions.
- **Atomic Rollback & No-Op Semantics:** Validation and simulated filesystem failures roll back cleanly without mutating `CURRENT`, files, or caches. No-op lifecycle requests return `200` with `noOp: true`, creating zero snapshots, preserving `modelRevision`, and performing zero cache invalidations.
- **YAML Preservation:** Unrelated top-level YAML keys, categories, parameter ordering, and all other parameters remain intact across all lifecycle and deletion mutations.

---

## 5. Geometry, Cache & Preset Invariance

- **Deterministic Geometry Fingerprint:** Backend (`test_draft_parameter_lifecycle.py`) and live E2E (`tests/e2e/draft_parameter_lifecycle.test.ts`) compute SHA-256 fingerprints across all 12 head + body meshes (`positions`, `normals`, `uvs`, `colors`, `indices`), `leftEye`/`rightEye` transforms, component `attachments` (`neck_base`), and `groundY`.
  - Default full-body fingerprints before and after deprecating bound and unbound parameters, assigning/changing/clearing replacements, and reactivating are **bit-for-bit identical**.
  - Non-default deprecated bound parameter (`noseWidth: 0.45`) produces the **exact same** fingerprint as packaged `human` with `noseWidth: 0.45` (zero redirection to replacement `noseLength`).
  - Derived head and body metrics (`compute_head_metrics()`, `compute_body_metrics()`) are **exact dict matches** before and after lifecycle mutations.
- **Component Cache Preservation:** Lifecycle-only commits pass `invalidate_geometry_caches=False` and `CompositionEngine._data_fingerprint()` hashes geometry-relevant component metadata rather than `model_revision`, producing `100%` component cache hits (`cacheHits: ["body", "head"]`, `cacheMisses: []`) immediately after lifecycle updates. Frontend `buildDeveloperPreviewCacheKey`, `buildGenerationCacheKey`, and `doesParameterSchemaChangeAffectPreview` are likewise invariant.
- **Baseline Regression:** All **11 / 11** packaged geometry regression cases (`112 / 112` meshes) in `python_backend/tests/fixtures/baseline.json` pass SHA-256 exact equivalence unchanged (`baseline.json` untouched).
- **Preset Compatibility:** Built-in YAML presets and user `presets.json` files are never mutated by lifecycle or dependency operations; user presets referencing deprecated parameters load cleanly with exact values preserved across cold restarts.

---

## 6. Cross-Workspace Isolation

### Automated Verification

- **Developer ↔ Sculpt Isolation:** `tests/frontend/draft_parameter_lifecycle.test.ts` verifies that Developer Mode lifecycle edits do not alter Sculpt Mode parameter values, presets, or 25-step undo/redo history, while preserving Developer selected model, visible components, active component, topology visualization mode, vertex visibility, and camera pose.
- **Sculpt Deprecation Warnings:** Verified across all 7 control types (`float`, `integer`, `boolean`, `enum` segmented & `<select>`, `color`, `vector`, `string`) that `SchemaParameterControl` and `ControlDock` show subtle `Deprecated` indicators, tooltips, and schema-resolved recommended replacements without hiding parameters, disabling controls, or redirecting values.
- **Dirty-State & Stale Async Guards:** Verified `DeveloperWorkspaceState.isDirty` surfaces modified state when lifecycle edits are unsaved (integrating with Developer Mode's model-switch confirmation guard) and that `createAsyncRequestGuard` + `createDraftParameterSubmissionGuard` reject stale responses after rapid model/parameter switching.

### Manual / Unverified Checks

- **Interactive Browser DOM & Live WebGL Canvas:** Real browser click/keyboard events, focus transitions, and interactive WebGL viewport inspection during lifecycle editing and Sculpt sculpting were **not** executed (no Playwright/Chromium WebGL runner in the repository).
- **Electron Desktop GUI:** Launching `npm run electron:dev`, OS-native save dialogs, and packaged desktop installers were **not** manually tested in this validation pass (only JS syntax checks via `node --check`).

---

## 7. Verification Suite Results

Executed on `2026-12-29` (Windows host, Python `3.12`, Node `v22`):

| Suite | Command | Passed | Failed | Skipped | Notes |
| :--- | :--- | ---: | ---: | ---: | :--- |
| Backend unittest suite | `python -m unittest discover -s python_backend/tests -v` | **180** | 0 | 3 | 3 Windows unprivileged symlink skips; `11/11` baseline geometry regression cases exact SHA-256 match |
| Python bytecode compile | `python -m compileall -q python_backend` | **Pass** | 0 | 0 | Exit code `0` |
| Frontend unit & SSR tests | `npm run test:frontend` | **134** | 0 | 0 | `25` suites |
| Live backend E2E tests | `npm run test:e2e` | **7** | 0 | 0 | `5` suites (incl. complete 12-step lifecycle & live concurrent race) |
| TypeScript static check | `npm run lint` (`tsc --noEmit`) | **Pass** | 0 | 0 | `0` errors |
| Production web bundle | `npm run build` (`vite build`) | **Pass** | 0 | 0 | Clean production bundle |
| Electron JS syntax check | `node --check electron/main.cjs electron/preload.cjs electron/dev.mjs` | **Pass** | 0 | 0 | Exit code `0` |

---

## 8. Known Limitations

- **Informational Deprecation Only:** No automatic preset migration, value coercion, or runtime value redirection to `replacementParameter` is performed.
- **Unbound-Only Deletion:** Bound procedural parameters cannot be deleted (`409 bound_parameter_protected`); parameter renaming and type changes remain unsupported.
- **YAML Comment Normalization:** Mutating `parameters.yaml` through the zero-dependency structured serializer (`dump_yaml`) preserves semantic keys, categories, and ordering verbatim but does not preserve inline YAML comments.
- **Headless Frontend Testing:** Frontend validation relies on Node SSR rendering (`renderToStaticMarkup`) and pure state/client tests rather than a live browser DOM/WebGL runner.

---

## 9. Remaining Risks

1. **Interactive Browser UX Edge Cases:** Focus management, checkbox/dropdown keyboard accessibility, and live WebGL interaction while editing lifecycle settings have not been exercised in an automated real browser.
2. **External Out-of-Process Writers:** Per-draft advisory file locks (`DraftStorage.draft_lock`) and atomic `CURRENT` swaps protect concurrent requests within the Anatomia backend; arbitrary external editors manually modifying draft files concurrently remain unsupported.
3. **Future Binding Transitions (`ANAT-224E` / Phase 3):** Introducing anatomical/profile/material editing or declarative geometry bindings will expand the set of tracked model YAML files and cross-file parameter references; any new expression/binding sources must be registered in `ParameterDependencyService` so deletion safety remains complete.

---

## 10. Readiness for ANAT-224E

**Ready to proceed to ANAT-224E (Anatomical / Additional Model Definition Editing).**

- The full parameter lifecycle (`create` → `edit` → `deprecate` → `replace` → `clear` → `reactivate` → `dependency analysis` → `safe delete`) is validated end-to-end across backend, frontend, persistence, cold restarts, and concurrent races.
- All 11 geometry regression fixtures, derived metrics, attachments, UVs/normals/colors, component cache hits, presets, and Sculpt Mode isolation remain intact.
- Transactional snapshots (`DraftService.update_draft_files()`), model-wide `modelRevision` concurrency protection, and Windows `CURRENT` pointer reliability provide a solid foundation for editing additional YAML model files in ANAT-224E.
