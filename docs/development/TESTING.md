# Testing & Verification

## Quick Commands (`package.json`)

```bash
npm run test            # Run backend, frontend, and E2E suites sequentially
npm run test:backend    # Python unittest discovery (python_backend/tests)
npm run test:frontend   # Frontend & client unit tests (node:test via tsx)
npm run test:e2e        # Standalone backend HTTP lifecycle E2E test (node:test via tsx)
```

Additional static checks:
```bash
npm run lint            # TypeScript check (tsc --noEmit)
npm run build           # Vite production bundle
python3 -m compileall -q python_backend
node --check electron/main.cjs
node --check electron/preload.cjs
node --check electron/dev.mjs
```

---

## Test Suite Inventory

### 1. Python Backend Suite (`python_backend/tests/` — **35 tests**)

Runs with Python's built-in `unittest` (zero external pip packages required):

| File | Category | Coverage |
| --- | --- | --- |
| `test_regression.py` (11 tests) | Geometry regression, security, extensibility, API smoke | Exact SHA-256 equivalence for all 11 `fixtures/baseline.json` cases (112 meshes), cache invalidation, YAML safety, `CompiledMetricGraph` safety/cycles, component DAG validation, YAML reload mutation, unknown preset param rejection, synthetic `OrbFamilyPlugin`, legacy preset migration, HTTP API routes & legacy aliases |
| `test_core_unit.py` (13 tests) | Unit | `math_utils`, `MeshData` finalize/validate/base64 roundtrip, `merge_meshes`, `sample_loft`, `loft_tube_geometry`, `build_tapered_tube`, valid & malformed/unsafe YAML, `CompiledMetricGraph` evaluation & error cases, all 7 parameter types, `PluginRegistry`, `ModelLoader` caching/traversal/missing dirs |
| `test_components_and_export.py` (4 tests) | Integration & export | Legacy equivalence for `balanced`/`athletic`/`editorial` presets + lip/skin tinting, standalone `HumanBodyPlugin` with synthetic `AttachmentPoint` + alignment check, LRU cache eviction, full structural Wavefront OBJ/MTL parser validation |
| `test_persistence_and_security.py` (4 tests) | Persistence & security | Preset CRUD, sparse serialization, atomic write (no leftover `.tmp`), cross-model isolation, corrupt/non-dict/non-list JSON safety, invalid name/ID rejection, `MigrationSpec` renames/removed/defaults |
| `test_api_and_e2e.py` (2 tests) | API security & E2E | `404` unknown route, `400` path traversal / invalid IDs / malformed or non-object JSON / empty preset name, `413` oversized body (>2 MiB via `Content-Length`), CORS preflight (`localhost`, Electron `null`, rejected external origin), full backend create→generate→persist→reload→export→delete workflow |
| `test_performance_baseline.py` (1 test) | Performance & memory | Isolated clean timings across `low`/`medium`/`high` × `head`/`full`, cache miss vs hit timing, and `tracemalloc` peak memory on `low_full` |

### 2. Frontend Suite (`tests/frontend/` — **4 tests**)

Runs with Node `v22+` built-in `node:test` via `tsx` (no Jest/Vitest/jsdom dependencies required):

| File | Coverage |
| --- | --- |
| `tests/frontend/schema_and_client.test.ts` | `isParameterVisible` (scalar, array, missing, multi-key), SSR rendering of `SchemaParameterControl` for all 7 types (`float`, `integer`, `boolean`, `enum` segmented & `<select>`, `color`, `vector`, `string`), `getGenderLabel`, and `backendClient.ts` fetch/base64-to-`THREE.BufferGeometry` decoding, preset CRUD wrappers, OBJ export wrapper, and error propagation |

### 3. End-to-End Suite (`tests/e2e/` — **1 test**)

| File | Coverage |
| --- | --- |
| `tests/e2e/web_smoke.test.ts` | Spawns standalone `python_backend/server.py` against a temporary `--data-dir`, waits for `ANATOMIA_SERVER_READY`, runs `GET /api/health` → `GET /api/models/human` → `POST /generate` (with base64 buffer verification) → `POST /presets` → `GET /presets` → `POST /export/obj` → `DELETE /presets/:id`, verifies atomic preset persistence without leftover `.tmp` files, and terminates the subprocess |

---

## Latest Verified Run Results (Milestone 1.1)

| Check | Result | Duration | Notes |
| --- | --- | --- | --- |
| `npm run test:backend` | **35 passed, 0 failed, 0 skipped** | `53.93 s` | See [`REGRESSION_BASELINE.md`](../project/REGRESSION_BASELINE.md) for timing & memory table |
| `npm run test:frontend` | **4 passed, 0 failed, 0 skipped** | `0.86 s` | SSR + mocked `fetch` |
| `npm run test:e2e` | **1 passed, 0 failed, 0 skipped** | `1.34 s` | Real ephemeral Python server subprocess |
| `npm run lint` (`tsc --noEmit`) | **Passed** | — | Exit code `0` |
| `npm run build` (`vite build`) | **Passed** | — | Clean production bundle |
| Python syntax (`compileall`) & Electron `node --check` | **Passed** | — | `main.cjs`, `preload.cjs`, `dev.mjs` |
| Web bridge health (`GET /api/health` on `:3000`) | **Passed** | — | `status: "ok"`, `models: ["human"]` |
| Electron desktop GUI & native save dialogs | **NOT VERIFIED** | — | Headless Linux container cannot launch Electron GUI |
| Interactive WebGL browser E2E (canvas, clicks, undo) | **NOT VERIFIED** | — | No browser runner (e.g., Playwright) or `jsdom` installed |

---

## Known Limitations & Coverage Gaps

- **No DOM interaction tests yet:** `SchemaParameterControl` is verified via `react-dom/server` static rendering; interactive slider changes, undo stack shortcuts (`Ctrl/Cmd+Z`), and React state hooks in `App.tsx` / `ControlDock.tsx` are not yet covered by a DOM runner (`jsdom`/`happy-dom`/Playwright).
- **No WebGL / visual screenshot tests:** `Viewport3D.tsx` and `src/three/materials.ts` require a WebGL-capable browser or headless GPU context.
- **No Electron GUI / IPC runtime tests:** `electron/main.cjs` IPC handlers (`dialog.showSaveDialog`, `shell.showItemInFolder`) and packaged builds remain `NOT VERIFIED` in headless Linux.
- **No CI workflow file yet:** Add a GitHub Actions (or equivalent) workflow running `npm run test`, `npm run lint`, `npm run build`, and `node --check electron/*` on pull requests.
- **Performance thresholds are informational:** `test_performance_baseline.py` prints timings and asserts structural validity rather than brittle wall-clock limits.
- **Known pre-existing defects not modified in Milestone 1.1:**
  - `GET /api/models/nonexistent` raises uncaught `KeyError` (500) instead of `404` (`ModelLoader` vs `APIRouter`).
  - `CompiledMetricGraph.evaluate()` raises `OverflowError` on overflowing exponentiation (e.g., `10 ** 1000`) instead of `ExpressionError`.
  - `enum` parameter `options` payload shape mismatch (`{ value, label }` vs `string[]`).
