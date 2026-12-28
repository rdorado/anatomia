# Architecture and Data Integrity Validation (Milestone 1.2)

Date: `2026-12-28`  
Scope: Phase 1, Milestone 1.2 — stabilize contracts, error handling, parameter scopes, caching, and strict preset validation without changing geometry formulas, anatomical coefficients, or baseline fixtures (`python_backend/tests/fixtures/baseline.json`).

---

## 1. Confirmed Defects Corrected

| ID | Defect | Root Cause | Fix | Verification |
| :--- | :--- | :--- | :--- | :--- |
| **A** | Unknown model IDs returned HTTP `500` instead of `404` | `ModelLoader.load()` raised plain `KeyError`, while `APIRouter` only caught `FileNotFoundError` (and `handle_post` also mapped any `KeyError` to `400`). | Added `ModelNotFoundError(KeyError)` in `python_backend/models/loader.py`; caught `(ModelNotFoundError, FileNotFoundError)` as HTTP `404` with `{"error": "Model '<id>' not found."}` in `handle_get` and `handle_post`; removed bare `KeyError` from `handle_post`'s `400` handler so genuine internal `KeyError` bugs return HTTP `500`. | `test_unknown_model_404_internal_error_500_and_preset_validation` (`test_api_and_e2e.py`) + live dev server `curl` check |
| **B** | Expression overflow / invalid arithmetic leaked `OverflowError` / `ZeroDivisionError` / `ValueError` | `CompiledMetricGraph` evaluated `_BIN_OPS` and `_SAFE_FUNCS` directly without catching arithmetic exceptions or validating finite inputs. | Wrapped `_BIN_OPS` and `_SAFE_FUNCS` in `try/except (ZeroDivisionError, OverflowError, ValueError)` raising `ExpressionError`; added `math.isfinite` checks on unary ops and all graph `inputs` in `python_backend/core/expressions.py`. | `test_expression_errors` (tightened strictly to `ExpressionError`) & `test_expression_non_finite_and_boundary_values` (`test_core_unit.py`) |
| **C** | `enum` option contract mismatch (`{ value, label }` vs `string[]`) & `vectorSize` vs `length` | Backend `parameter_schema.py` emitted `{ value, label }` objects and `vectorSize`, while `src/api/backendClient.ts` typed `options?: string[]` and `length?: number`, and `SchemaParameterControl.tsx` rendered options directly as strings. | Added `ParameterOption { value: string; label: string }`, switched `ParameterSchema.options` to `ParameterOption[]` and `length` to `vectorSize` in `src/api/backendClient.ts`; updated `SchemaParameterControl.tsx` segmented buttons and `<select>` to bind `opt.value` and render `opt.label`; tightened `parse_parameter_definitions` to reject empty or duplicate enum values and invalid labels. | `test_enum_canonical_contract_and_strict_validation` (`test_core_unit.py`), `tests/frontend/schema_and_client.test.ts` (4/4) |

---

## 2. Parameter Dependency Verification (All 78 Human Parameters)

Automated cross-reference against `data/models/human/anatomy.yaml` (60 `derivedHeadMetrics`, 24 `derivedBodyMetrics`), `python_backend/plugins/human/metrics.py`, `head.py`, `body.py`, and `src/types/faceParams.ts`:

- **Unused parameters:** `0` (`unused: []`).
- **Missing derived metrics:** `0`. Intermediate metrics `ear_scale` and `nose_length` feed `ear_height` and `nose_base_y` inside `derivedHeadMetrics`.
- **Defaults & bounds parity (`parameters.yaml` vs `src/types/faceParams.ts`):** All `78` defaults, `min`, `max`, and `step` values match; `materials.yaml` counts match (`6` finishes, `6` skin tones, `6` iris colors, `6` hair colors, `8` lip colors).
- **Verified scope defect fixed:**
  - `height`, `muscleTone`, and `bodyWeight` were declared `scope: global` in `data/models/human/parameters.yaml` despite declaring `affectsComponents: [body]` and having zero reads in `head.py` or `derivedHeadMetrics`.
  - Because `CompositionEngine._component_param_subset()` includes every `scope == "global"` parameter in every component's cache key, editing those 3 sliders unnecessarily rebuilt `head`.
  - **Fix:** Changed their `scope` to `component` (preserving `affectsComponents: [body]`).
- **Verified shared parameters (unchanged):**
  - `gender`, `shoulderWidth`, `collarbone` (`scope: family`, `affectsComponents: [head, body]`).
  - `neckLength`, `neckWidth`, `neckDepth` (`scope: component`, `affectsComponents: [head, body]`).
  - `age` (`scope: family`, `affectsComponents: [head]`).
  - Attachment propagation verified: changing `chinHeight` rebuilds `head`, emits a modified `neck_base` `AttachmentPoint`, and automatically invalidates `body` via `upstream_attachments` in its cache key.

---

## 3. Caching Validation & Hardening

| Cache | Change | Validation |
| :--- | :--- | :--- |
| `ModelLoader` (`models/loader.py`) | `_dir_signature()` now includes `(relative_path, st_mtime_ns, st_size)` so same-mtime edits of different byte length invalidate the cache. | `test_model_loader_caching_traversal_and_missing` (`test_core_unit.py`) |
| `CompiledMetricGraph` (`plugins/human/metrics.py`) | Converted unbounded `_GRAPH_CACHE` dict to bounded LRU `OrderedDict` (`_MAX_GRAPH_CACHE = 64`) and added `clear_graph_cache()`. | `test_parameter_scope_invalidation_mutation_safety_and_concurrency` (`test_regression.py`) |
| `CompositionEngine` (`models/composition.py`) | Added `_clone_mesh`, `_clone_attachment`, and `_clone_component_output` (copies `array` buffers, `AttachmentPoint.dimensions`, and deep-copies `metadata`) on cache store and cache hit so callers cannot mutate cached outputs. | Mutating returned `positions[0]`, `metadata["soleY"]`, and `neck_base.dimensions["rx"]` verified not to corrupt subsequent cache hits; 6-thread concurrent `generate()` test passes cleanly |

---

## 4. Preset Compatibility & Strict Validation

- Added `ParameterDefinition.validate_value()` covering all 7 types (`float`, `integer`, `boolean`, `enum`, `color`, `vector`, `string`) with actionable `ValueError` messages naming the parameter ID.
- `PresetService.create_preset()` now rejects:
  - Unknown parameter keys across `raw_values`, `face`, and `body` (`ValueError` → HTTP `400`).
  - Invalid types, non-finite numbers (`NaN`/`inf`), booleans as numbers, out-of-bounds values, non-integers for `integer`, invalid enums, invalid hex colors, wrong-length/out-of-bounds vectors, and strings > 128 chars.
  - Writes nothing to disk when validation fails.
- Preserved forgiving `_normalize_record()` for reading existing and legacy `{face, body}` presets, version migrations (`migrate_preset_values`), corrupt JSON handling, atomic `.tmp` replacement writes, and cross-model isolation.
- All 6 built-in YAML presets (`balanced`, `feminine`, `masculine`, `athletic`, `editorial`, `sylvan`) pass strict `validate_value()` checks (`test_human_model_schema_integrity`).

---

## 5. Lockfile Synchronization & Verification Results

- Verified `bun.lock` matches `package.json` cleanly via `bun install --frozen-lockfile` (`430` installs across `473` packages, zero changes; `@google/genai` and `dotenv` are absent from root `workspaces."".dependencies`; `dotenv` remains only transitively under `electron-builder`'s `app-builder-lib` / `dotenv-expand`).
- All 11 geometry regression cases (112 meshes) in `python_backend/tests/fixtures/baseline.json` pass unchanged with exact SHA-256 parity.

| Suite / Check | Result | Duration |
| :--- | :--- | :--- |
| `python_backend/tests` (`unittest`) | **41 passed, 0 failed, 0 skipped** (up from 35) | `27` (`9.11 s`) + `13` (`22.64 s`) + `1` (`39.13 s`) |
| `npm run test:frontend` | **4 passed, 0 failed, 0 skipped** | `1.19 s` |
| `npm run test:e2e` | **1 passed, 0 failed, 0 skipped** | `1.35 s` |
| `npm run lint` (`tsc --noEmit`) | **Passed** | — |
| `npm run build` (`vite build`) | **Passed** | — |
| `python3 -m compileall -q python_backend` | **Passed** | — |
| `node --check electron/{main.cjs,preload.cjs,dev.mjs}` | **Passed** | — |
| `bun install --frozen-lockfile` | **Passed** | `27 ms` |
| Electron desktop GUI & native dialogs | **NOT VERIFIED** | Headless Linux container |
| Interactive WebGL browser E2E (canvas/clicks/undo) | **NOT VERIFIED** | No browser/DOM runner installed |

### Performance Impact (vs Milestone 1.1)

| Metric | Milestone 1.1 | Milestone 1.2 | Delta |
| :--- | :--- | :--- | :--- |
| `cache_low_full` hit latency | `0.82 ms` | `0.97 ms` | `+0.15 ms` (cost of full buffer/metadata cloning for mutation safety) |
| `low_full` peak memory (`tracemalloc`) | `1.69 MiB` | `1.71 MiB` | `+0.02 MiB` |
| `low_head` / `low_full` / `medium_head` / `medium_full` / `high_head` / `high_full` miss | `524.7 / 678.3 / 1132.8 / 1894.8 / 1771.0 / 2321.9 ms` *(1.2 run)* | — | Unchanged algorithms; variance reflects container CPU load |

---

## 6. Remaining Risks & Minor Notes

- **`visibleWhen` schema format discrepancy:** `python_backend/schemas/parameter_schema.py` validates `visible_when.get("parameter")`, whereas `SchemaParameterControl.tsx` (`isParameterVisible`) evaluates `{ [depKey]: expectedValue }`. Latent today because `human` uses no `visibleWhen` rules.
- **Incomplete capability gating in `ControlDock.tsx`:** Top-level flags (`randomization`, `presets`, `customPresets`, `materials`, `resolution`, `componentVisibility`, `symmetry`, `genderQuickSelect`) are declared in `manifest.yaml` but not yet enforced in `ControlDock.tsx`.
- **Static fallback retained:** `src/types/faceParams.ts` remains as the pre-load fallback (verified in sync with `data/models/human/parameters.yaml`).
- **Frontend `human`-specific structure:** `App.tsx` and `Viewport3D.tsx` remain coupled to `human` head/body mesh names (out of scope for Milestone 1.2).
