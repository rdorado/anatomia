# ANAT-224C Validation Report: Parameter Creation Integration

**Milestone:** ANAT-224C (ANAT-224C.1, ANAT-224C.3, ANAT-224C.4)  
**Phase:** Phase 2.2 — Model Draft Management  
**Validation Date:** `2026-12-29`  
**Status:** Accepted (Automated Backend, Frontend, and Live Backend E2E Suites Passing; Browser WebGL / Electron GUI Not Verified in Headless Environment)

---

## 1. Completed Implementation Scope

ANAT-224C delivers end-to-end creation of new, **unbound** parameter definitions on user-defined model drafts across backend API, transactional persistence, schema validation, and Developer Mode UI:

- **ANAT-224C.1 (Backend Parameter Creation API & Unbound Semantics):**
  - Backward-compatible `bindingStatus` (`"bound"` | `"unbound"`) in `python_backend/schemas/parameter_schema.py` (defaulting to `"bound"` for existing procedural parameters; immutable in `python_backend/services/parameter_editor.py`).
  - Unbound parameter isolation in `python_backend/models/composition.py` and `python_backend/plugins/human/metrics.py`.
  - Dedicated validation and YAML-preserving append logic in `python_backend/services/parameter_creator.py` (`validate_new_parameter_id()`, `validate_new_parameter_definition()`, `append_parameter_to_yaml()`).
  - Transactional service method `DraftService.create_draft_parameter()` (`python_backend/services/draft_service.py`) and HTTP endpoint `POST /api/models/{model_id}/parameters` (`python_backend/api/router.py`, returning `201 Created`).
- **ANAT-224C.3 (Developer Mode Parameter Creation UI):**
  - Frontend API client `createDraftParameter()` and error metadata (`DraftParameterApiError.parameterId`, `ParameterSchema.bindingStatus`) in `src/api/backendClient.ts`.
  - Model-independent validation, payload builder, distinct `409` error classifiers (`isParameterDuplicateIdError()` vs `isParameterRevisionConflictError()`), submission guard, and unbound preview-invariance checks (`doesParameterSchemaChangeAffectPreview()`, `doesParameterUpdateAffectPreview()`) in `src/workspaces/developer/draftParameters.ts`.
  - Inline parameter creation UI (`src/workspaces/developer/DraftParameterCreateForm.tsx`) integrated into `src/workspaces/developer/DraftParameterEditor.tsx` (**Add Parameter** action, automatic selection of newly created parameter, **Unbound** badge & notice).
  - Workspace wiring and inline unsaved-changes model-switch guard in `src/App.tsx` (`handleCreateDraftParameter`) and `src/workspaces/developer/DeveloperWorkspace.tsx`.
- **ANAT-224C.4 (Integration Validation & Documentation):**
  - Coverage audit across backend, frontend, and live E2E test suites; added targeted tests for all-7-types derived-metric & full-body geometry invariance, `PermissionError` (`403`) sanitization & rollback, cross-workspace Sculpt undo/redo + Developer viewport isolation, enum whitespace-trimming consistency, cold backend restart persistence, 78-parameter preservation, and live concurrent HTTP creation race + recovery.
  - Corrected one minor UI state-sync defect in `DraftParameterCreateForm.tsx` where enum option values containing surrounding whitespace could temporarily desync the `<select>` default value from trimmed `<option>` values.

**Explicitly Out of Scope (Not Implemented):** Parameter deletion, parameter renaming, parameter type changes after creation, semantic regions, geometry bindings, deformation operators, mesh import, model publishing, and new model families.

---

## 2. Parameter Creation Workflow

Verified end-to-end workflow for creating new parameters on a user-defined draft:

1. **Create Draft:** Clone an existing model (e.g., packaged `human`) via `POST /api/models/{id}/drafts` into an isolated user-defined draft under `ANATOMIA_DATA_DIR/models/drafts/<draft_id>/`.
2. **Select Draft in Developer Mode:** Select the draft via `ModelSelector`; load schema and `modelRevision` via `GET /api/models/{draft_id}`.
3. **Open Add Parameter:** Click **Add Parameter** in `DraftParameterEditor` (available strictly for user-defined drafts, including 0-parameter drafts; hidden with a read-only notice for packaged, published, and deprecated models).
4. **Configure Definition:** Enter parameter `id`, `label`, optional `description`, `type`, `category` (populated dynamically from `detail.categories`), `scope` (`component` | `family` | `global`), optional `component` (populated dynamically from `detail.components`), `order`, and type-specific bounds/options/default.
5. **Validate & Submit:** Frontend validates without silent clamping; `buildCreateDraftParameterPayload()` constructs an allow-listed payload with `expectedModelRevision` and sends `POST /api/models/{model_id}/parameters`.
6. **Transactional Commit:** Backend enforces read-only protection (`403`), field allow-lists (`400`), optimistic concurrency (`409 revision_conflict`), duplicate ID rejection (`409 duplicate_parameter_id`), strict schema validation (`400 fieldErrors`), preserves existing `parameters.yaml` entries/order, and commits atomically via `DraftService.update_draft_files()`.
7. **Post-Create State:** Returns `201 Created` with updated `modelRevision`, `parameter` (`bindingStatus: "unbound"`), and canonical `model` detail. Developer Mode updates `developerDetailsById` and catalog revision tokens in place, selects the newly created parameter, displays its **Unbound** badge, skips unnecessary 3D regeneration (`doesParameterSchemaChangeAffectPreview() === false`), preserves Developer camera/topology/component state, and leaves Sculpt Mode untouched.
8. **Persistence Across Restarts:** Reloading the draft after a cold backend server process restart restores all newly created unbound parameters and all existing procedural parameters identically.

---

## 3. Supported Parameter Types

All 7 existing schema parameter types are supported end-to-end across backend validation, YAML serialization, frontend form rendering, and live API E2E tests:

| Type | Required Fields | Optional Type-Specific Fields | Validation Rules |
| :--- | :--- | :--- | :--- |
| `float` | `id`, `type`, `label`, `category`, `default` (finite number) | `min`, `max`, `step` (`> 0`), `unit`, `leftLabel`, `rightLabel` | `min <= max`, `min <= default <= max`, finite numbers only (no silent clamping) |
| `integer` | `id`, `type`, `label`, `category`, `default` (whole integer) | `min`, `max`, `step` (positive integer), `unit`, `leftLabel`, `rightLabel` | Whole integers only for `min`, `max`, `step`, `default`; `min <= default <= max` |
| `boolean` | `id`, `type`, `label`, `category`, `default` (`true` / `false`) | — | Strict boolean; numeric/enum/vector keys rejected |
| `enum` | `id`, `type`, `label`, `category`, `options` (`1–64` unique values), `default` | — | Non-empty unique option values, no control chars, `default` must match an option value |
| `color` | `id`, `type`, `label`, `category`, `default` (`#RRGGBB`) | — | Strict 6-digit hex color `#RRGGBB` |
| `vector` | `id`, `type`, `label`, `category`, `default` (array of `1–16` finite numbers) | `vectorSize` (`1–16`), `min`, `max`, `step` (`> 0`) | Array length must match `vectorSize`; every element finite and within `[min, max]` if set |
| `string` | `id`, `type`, `label`, `category`, `default` (`0–128` chars) | — | No control characters or line breaks; numeric/enum/vector keys rejected |

---

## 4. Unbound Parameter Semantics

- **Explicit Persistence:** Every parameter created via `POST /api/models/{id}/parameters` is persisted with `bindingStatus: "unbound"` and `affectsComponents: []` (unless explicitly validated as an informational annotation; unbound parameters are still excluded from generation regardless).
- **Backwards Compatibility:** Existing procedural parameters omitting `bindingStatus` in YAML default cleanly to `"bound"`.
- **Immutability of Binding State:** Attempting to forge `bindingStatus: "bound"` during creation (`POST`) or via `PATCH /api/models/{id}/parameters/{param_id}` is rejected with HTTP `400 Bad Request`.
- **Backend Geometry & Cache Isolation:**
  - `CompositionEngine._component_param_subset()` excludes parameters where `binding_status == "unbound"` from component cache keys and locks unbound runtime values to defaults when invoking component plugins.
  - `python_backend/plugins/human/metrics.py` (`compute_head_metrics()`, `compute_body_metrics()`) filters out `binding_status == "unbound"` before compiling or evaluating derived metric graphs.
  - Verified: Creating all 7 unbound types on a `human` draft and passing radically non-default runtime values for all 7 types produces **byte-for-byte identical** full-character geometry (all 12 head/body meshes, eye transforms, and `groundY`), identical derived head/body metric dicts, and `100%` component cache hits (`cacheHits: ["body", "head"]`, `cacheMisses: []`).
- **Frontend Preview Isolation:** `doesParameterSchemaChangeAffectPreview()` and `doesParameterUpdateAffectPreview()` return `false` for creating or editing unbound parameters, preventing unnecessary `Viewport3D` regeneration calls while preserving Developer camera pose, topology visualization mode, and component selection.

---

## 5. Validation Behavior

Frontend (`src/workspaces/developer/draftParameters.ts`) and backend (`python_backend/services/parameter_creator.py`) enforce aligned strict validation without silent clamping or automatic identifier renaming:

- **Identifiers:** `^[A-Za-z_][A-Za-z0-9_]{0,63}$`, no leading/trailing whitespace, no leading `__`, rejects Python keywords (`class`, `def`, `True`, `False`, `None`, etc.), reserved literals (`null`, `true`, `false`, `nan`, `inf`), and reserved schema/API identifiers (`bindingStatus`, `expectedModelRevision`, `modelRevision`, etc.).
- **Duplicate Identifiers:** Rejected explicitly with HTTP `409 Conflict`, `code: "duplicate_parameter_id"`, and `parameterId` (never renamed or overwritten).
- **Model-Independent References:** `category` validated strictly against `model.categories`; optional `component` and `affectsComponents` validated against `model.components` without hardcoded human assumptions. Zero-component models default cleanly to `scope: "global"`.
- **Protection Boundaries:** Packaged, published, and deprecated models return HTTP `403 Forbidden` server-side and render read-only notices in `DraftParameterEditor`.
- **Sanitized Error Responses:** `APIRouter._sanitize_api_error()` strips internal filesystem paths and stack traces; `PermissionError` maps cleanly to HTTP `403`.

---

## 6. Transaction and Revision Handling

All parameter creations commit exclusively through ANAT-224A's transactional engine (`DraftService.update_draft_files()`):

- **Model-Wide Optimistic Concurrency:** Requires `expectedModelRevision` (`sha256:<64-hex>`). Missing/malformed tokens return HTTP `400`; stale or competing concurrent requests return HTTP `409 Conflict` with `code: "revision_conflict"`, `currentModelRevision`, `currentManifestRevision`, and `currentMetadata`.
- **Serialization & Locking:** Unified lock ordering (`DraftService._lock` → per-draft advisory file lock `ANATOMIA_DATA_DIR/models/.locks/<draft_id>.lock` via POSIX `fcntl.flock` / Windows `msvcrt.locking`).
- **Atomic Snapshot Commit & Rollback:** Candidate files are staged in hidden `revisions/.staging-<snap>-<uuid>.tmp`, validated in full (`load_model_definition()` + `PluginRegistry` + `parse_parameter_definitions()` + YAML round-trip), promoted atomically via `os.replace()`, and activated by atomically updating `CURRENT`. Simulated `OSError` (`500`) and `PermissionError` (`403`) failures leave `CURRENT`, `parameters.yaml`, `modelRevision`, and unrelated model caches completely untouched.
- **Selective Cache Invalidation:** Only the target draft's `ModelLoader`, `CompositionEngine`, and compiled metric graph caches are evicted post-commit; packaged `human` and unrelated drafts stay warm.
- **Frontend Conflict Recovery:** `DraftParameterCreateForm` preserves all local unsaved form values on `409 revision_conflict` and presents **Reload latest** (detecting if a concurrent commit already took the same `id`) and **Retry create** (retrying cleanly against `currentModelRevision`).

---

## 7. Test Coverage Matrix

### Automated Verification (Executed & Passing on `2026-12-29`)

| Area | Automated Verification Evidence |
| :--- | :--- |
| All 7 parameter types (`float`, `integer`, `boolean`, `enum`, `color`, `vector`, `string`) | `test_draft_parameter_creation.py` (`test_01`–`test_07`, `test_21`), `tests/frontend/draft_parameter_creation.test.ts` (SSR + payload tests), `tests/e2e/draft_parameter_creation.test.ts` (2 live backend tests) |
| Duplicate IDs (`409 duplicate_parameter_id`), invalid/reserved IDs (`400`), unknown categories/components (`400`), custom non-human models | `test_draft_parameter_creation.py` (`test_08`–`test_13`), `tests/frontend/draft_parameter_creation.test.ts`, `tests/e2e/draft_parameter_creation.test.ts` |
| Strict non-clamping validation & forged `bindingStatus: "bound"` rejection | `test_draft_parameter_creation.py` (`test_12`–`test_13`, `test_18`), `tests/frontend/draft_parameter_creation.test.ts` |
| Packaged / published / deprecated read-only protection (`403` + UI read-only) | `test_draft_parameter_creation.py` (`test_14`, HTTP test), `tests/frontend/draft_parameter_creation.test.ts`, `tests/e2e/draft_parameter_creation.test.ts` |
| Optimistic concurrency (`expectedModelRevision`), stale `409`, multi-threaded & live HTTP concurrent races, recovery retry | `test_draft_parameter_creation.py` (`test_15`, HTTP test), `tests/frontend/draft_parameter_creation.test.ts`, `tests/e2e/draft_parameter_creation.test.ts` (live `Promise.allSettled` race + retry) |
| Transaction rollback on `OSError` (`500`) and `PermissionError` (`403`) without path leaks | `test_draft_parameter_creation.py` (`test_16`, `test_22`), `test_draft_transactions.py` |
| Preservation of all 78 existing human parameters, ordering, unrelated YAML fields & cold backend restart persistence | `test_draft_parameter_creation.py` (`test_17`, `test_18`), `tests/e2e/draft_parameter_creation.test.ts` (process stop + fresh backend process boot on same `dataDir`) |
| Unbound geometry invariance (all 12 head/body meshes SHA-256 identical), derived metrics invariance, 100% cache hit on non-default unbound values | `test_draft_parameter_creation.py` (`test_19_and_20`, `test_21`), `tests/e2e/draft_parameter_creation.test.ts` (full `head`+`body` SHA-256 before/after defaults & non-defaults) |
| Baseline procedural geometry regression (`11/11` cases, `112/112` meshes) | `python_backend/tests/test_regression.py` (`BaselineRegressionTests.test_exact_equivalence_all_11_baseline_cases`) |
| Cross-workspace isolation (Sculpt `selectedModelId`, parameter values, undo/redo history, Developer component visibility, active component, topology mode, vertex toggle) | `tests/frontend/draft_parameter_creation.test.ts`, `tests/frontend/workspaces.test.ts`, `tests/e2e/draft_parameter_creation.test.ts` |
| TypeScript typecheck, production Vite bundle, and Electron script syntax | `npm run lint` (`tsc --noEmit`), `npm run build` (`vite build`), `node --check electron/*.cjs electron/dev.mjs` |

### Manual Verification

- None performed in this headless container environment (no display server, Chromium WebGL runner, or Electron GUI runtime is available).

### Not Verified

- **Interactive Browser DOM / React Effects / WebGL Canvas:** Live pointer/keyboard interaction inside a browser, real WebGL rendering of Developer topology overlays during form submission, and browser focus management in `DraftParameterCreateForm` / `DeveloperWorkspace` model-switch confirmation.
- **Electron Desktop Runtime & Packaging:** Launching the desktop app via `npm run electron:dev`, OS-native save dialogs, and packaged Windows/macOS installers.
- **Native Windows File Locking:** The `msvcrt.locking` branch in `DraftStorage.draft_lock()` is structurally verified via code inspection only (executed on Linux POSIX `fcntl.flock`).

---

## 8. Test Results

Observed results from the final verification run on `2026-12-29` (Python `3.11.2`, Node `v22.24.0`):

| Suite | Command | Result |
| :--- | :--- | :--- |
| Backend unit & HTTP integration tests | `python3 -m unittest discover -s python_backend/tests -v` | **127 / 127 passed** (`0` failures, `0` errors; `11/11` geometry regression cases unchanged) |
| Frontend unit & SSR tests | `npm run test:frontend` | **116 / 116 passed** (`25` suites, `0` failures) |
| Live backend E2E integration tests | `npm run test:e2e` | **4 / 4 passed** (`3` suites, `0` failures) |
| Electron JS syntax check | `node --check electron/main.cjs electron/preload.cjs electron/dev.mjs` | **Passed** |
| TypeScript static check | `npm run lint` (`tsc --noEmit`) | **Passed** (`0` errors) |
| Production web bundle | `npm run build` (`vite build`) | **Passed** |

---

## 9. Known Limitations

- Newly created parameters are strictly **unbound** (`bindingStatus: "unbound"`) and have zero effect on generated 3D geometry until future semantic region and geometry-binding milestones are implemented.
- Parameter deletion, parameter renaming, parameter type changes, enum option list editing on existing parameters, and vector dimension resizing on existing parameters are not implemented yet (deferred to ANAT-224D and later milestones).
- Existing `parameters.yaml` comments or custom YAML formatting styles are normalized when serialized via pure-Python `dump_yaml()`, though all semantic keys, parameter ordering, and unrelated top-level fields are preserved verbatim.
- No browser-driven Playwright/WebGL or Electron GUI automated test runner exists in the repository.

---

## 10. Remaining Risks

1. **Unverified Browser DOM & WebGL Interaction:** While React SSR markup, state transitions, validation logic, and live HTTP API integration are thoroughly tested, real browser event timing (e.g., focus/blur ordering, rapid typing during React re-renders, and WebGL canvas interaction while the create form is open) has not been exercised in a real browser.
2. **Cross-Platform Locking (`msvcrt`):** Concurrent multi-process locking on Windows relies on `msvcrt.locking` and has not been runtime-tested on a Windows host.
3. **Future Binding Schema Evolution:** When future milestones introduce declarative geometry bindings and allow transitioning `bindingStatus` from `"unbound"` to `"bound"`, both `CompositionEngine` cache-key construction and `doesParameterSchemaChangeAffectPreview()` will need to handle binding transitions atomically under `modelRevision`.

---

## 11. Readiness for ANAT-224D

**Ready to proceed to ANAT-224D (Parameter Lifecycle Management / Deletion & Related Operations).**

- The transactional snapshot engine (`DraftService.update_draft_files()`), model-wide SHA-256 `modelRevision` contract, optimistic concurrency (`409 revision_conflict`), read-only protection (`403`), and surgical cache invalidation are verified end-to-end across creation and editing workflows.
- `bindingStatus` cleanly distinguishes procedural/bound parameters from newly created unbound parameters, providing a safe foundation for ANAT-224D to protect bound procedural parameters (or require explicit dependency checks) when implementing parameter deletion or lifecycle operations.
- Zero baseline geometry regressions (`11/11` cases unchanged) and complete Sculpt Mode isolation are confirmed.
