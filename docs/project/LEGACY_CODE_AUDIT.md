# Legacy Code & Dependency Audit

**Milestone:** Phase 1 — Milestone 1.1 (Stabilize the Foundation)  
**Scope:** Entire repository (`python_backend/`, `src/`, `electron/`, `server.ts`, `data/`, `public/`, configs, and `package.json`)  
**Policy:** Only items classified `VERIFIED UNUSED` (zero references across runtime, tests, build, packaging, and compatibility workflows) are removed. `TEST-ONLY`, `COMPATIBILITY`, and `UNCERTAIN` items are retained.

## Classification Key

- **ACTIVE** — Required by the current runtime application.
- **COMPATIBILITY** — Required for existing APIs, saved data, migrations, or supported fallback workflows.
- **TEST-ONLY** — Required by regression tests or baseline fixture scripts.
- **VERIFIED UNUSED** — Zero references across code, tests, build/packaging, startup, or supported workflows.
- **UNCERTAIN** — Insufficient evidence to remove safely; retained pending future decision.

---

## Python Legacy Modules & Backend Audit

| Item | Size / Lines | Classification | Evidence & References | Action | Removal Risk |
| --- | --- | --- | --- | --- | --- |
| `python_backend/obj_exporter.py` | 261 lines | `VERIFIED UNUSED` | Zero imports anywhere in `python_backend/`, `tests/`, `server.ts`, `electron/`, or `src/`. Fully replaced by `python_backend/services/generation_service.py`. Previously copied into packaged Electron apps via `package.json` `build.extraResources` (`**/*.py`, `!tests/**`). | **Removed** | None (unreferenced) |
| `python_backend/face_generator.py` | 1,145 lines | `TEST-ONLY` | Imported by `python_backend/tests/capture_baseline.py` (and previously by removed `obj_exporter.py`). Also used by new legacy-equivalence tests in `test_components_and_export.py`. | Retain | High — breaks baseline fixture provenance & legacy-equivalence tests |
| `python_backend/body_generator.py` | 791 lines | `TEST-ONLY` | Imported by `python_backend/tests/capture_baseline.py` (and previously by removed `obj_exporter.py`). Already decoupled via local `NeckJointLike` protocol. | Retain | High — breaks baseline fixture provenance & legacy-equivalence tests |
| `python_backend/params.py` | 484 lines | `TEST-ONLY` | Imported by `face_generator.py`, `body_generator.py`, and `python_backend/tests/capture_baseline.py`. | Retain | High — breaks legacy baseline scripts |
| `python_backend/mesh_utils.py` | 31 lines | `TEST-ONLY` / `COMPATIBILITY` | Re-export shim over `core/math_utils.py` and `core/mesh.py`. Imported by `face_generator.py`, `body_generator.py`, and `capture_baseline.py`. | Retain | Medium — breaks legacy generators & external shim imports |
| `python_backend/core/*`, `schemas/*`, `models/*`, `plugins/human/*`, `services/*`, `api/*`, `server.py` | Active tree | `ACTIVE` | Imported by `python_backend/server.py` and active request pipeline. | Retain | Critical |
| `python_backend/requirements.txt` | 3 lines | `ACTIVE` | Referenced by `package.json` `build.extraResources` and documents zero external Python dependencies (Python 3.10+ stdlib only). | Retain | Low — packaging config lists it |

### Compatibility Shims & Legacy Routes (Retained)

| Item | Location | Classification | Purpose |
| --- | --- | --- | --- |
| Legacy `/api/*` endpoints (`/api/config`, `/api/presets`, `/api/randomize`, `/api/mesh/stats`, `/api/mesh/generate`, `/api/export/obj`, `DELETE /api/presets/{id}`) | `python_backend/api/router.py` | `COMPATIBILITY` | Preserves pre-refactor API contract for legacy callers and smoke tests. |
| `AttachmentPoint.to_legacy_neck_joint_dict()` | `python_backend/models/attachments.py` | `COMPATIBILITY` | Exposes legacy `neckJoint` dict in API response metadata. |
| Legacy `{face, body}` preset reader & `migrate_all_legacy_records()` | `python_backend/services/preset_service.py` | `COMPATIBILITY` | Automatically migrates older saved user presets into versioned sparse format. |
| Legacy `body`/`face` top-level response fields | `python_backend/services/generation_service.py` | `COMPATIBILITY` | Preserves `head`/`body` response shape alongside `components`. |

---

## Dependencies Audit (`package.json` & Python)

| Dependency | Version | Classification | Evidence | Action | Removal Risk |
| --- | --- | --- | --- | --- | --- |
| `@google/genai` | `^2.4.0` | `VERIFIED UNUSED` | Zero imports across `src/`, `server.ts`, `electron/`, and `python_backend/`. Anatomia uses no AI/LLM features (`metadata.json` `majorCapabilities: []`). | **Removed from `package.json`** | None (note: `bun.lock` & `node_modules` sync on next install) |
| `dotenv` | `^17.2.3` | `VERIFIED UNUSED` | Zero imports across `src/`, `server.ts`, `electron/`, and `vite.config.ts`. (`electron-builder` brings its own transitive `dotenv@^16.4.5` in `node_modules`.) | **Removed from `package.json`** | None (note: `bun.lock` & `node_modules` sync on next install) |
| `express`, `three`, `react`, `react-dom`, `lucide-react`, `vite`, `@vitejs/plugin-react`, `@tailwindcss/vite`, `@types/three` | Current | `ACTIVE` | Actively imported by `server.ts`, `vite.config.ts`, or `src/`. | Retain | Critical |
| `electron`, `electron-builder`, `tsx`, `typescript`, `tailwindcss`, `autoprefixer`, `esbuild`, `@types/*` | Current | `ACTIVE` | Used by Electron shell, packaging, dev bridge, build, lint, or new test scripts (`tsx --test`). | Retain | Critical |
| External Python packages (`PyYAML`, `numpy`, `pytest`) | None | N/A | Zero third-party Python dependencies installed or declared in `requirements.txt`. | N/A | N/A |

---

## Frontend, Config, Scripts & Assets Audit

| Item | Classification | Evidence & Notes | Action |
| --- | --- | --- | --- |
| `src/App.tsx`, `src/main.tsx`, `src/index.css` | `ACTIVE` | Entry point, application shell, Tailwind CSS. | Retain |
| `src/components/{ControlDock,ExportModal,SchemaParameterControl,Viewport3D}.tsx` | `ACTIVE` | All 4 components actively imported and rendered. | Retain |
| `src/three/materials.ts` | `ACTIVE` | Imported by `Viewport3D.tsx`. | Retain |
| `src/types/electron.d.ts` | `ACTIVE` | Ambient typing for `window.electronAPI`. | Retain |
| `src/types/faceParams.ts` (`FACE_SLIDERS`, `BODY_SLIDERS`, `BUILT_IN_PRESETS`, swatch arrays, `getGenderLabel`, defaults, interfaces) | `COMPATIBILITY` / `ACTIVE` | Actively imported by `App.tsx`, `ControlDock.tsx`, `ExportModal.tsx`, `Viewport3D.tsx`, `backendClient.ts`, `materials.ts` for defaults, resets, and schema-unavailable fallbacks. | Retain |
| `src/types/faceParams.ts` exports `GenderPresentation`, `SliderDefinition` | `UNCERTAIN` | Zero external references in `src/`, but part of shared type surface. | Retain |
| `src/api/backendClient.ts` exports `fetchModels`, `fetchModelParameters`, `fetchModelComponents`, `fetchModelPresets`, `getBackendBaseUrl` | `UNCERTAIN` | Zero external references in `src/` yet, but form the public multi-model API client surface (now exercised by frontend tests). | Retain |
| `electron/{main.cjs,preload.cjs,dev.mjs}` | `ACTIVE` | Desktop shell, IPC bridge, and Electron dev launcher. | Retain |
| `server.ts`, `vite.config.ts`, `tsconfig.json`, `index.html`, `metadata.json` | `ACTIVE` | Web bridge, Vite build config, TS config, HTML entry, applet metadata. | Retain |
| `data/models/human/**/*.yaml` | `ACTIVE` | Packaged YAML model definition, components, anatomy, profiles, materials, and 6 built-in presets. | Retain |
| `.data/` | `ACTIVE` | Empty runtime user-data directory for local web preview presets. | Retain |
| `.env.example` | `UNCERTAIN` | Contains AI Studio template placeholders (`GEMINI_API_KEY`, `APP_URL`); not read by Anatomia runtime. Retained because workspace tooling may expect `.env.example`. | Retain |
| `public/assets/aistudio/ARCHITECTURE_aa83136b.md` | `UNCERTAIN` | Archived copy of the original refactoring spec attachment. Not referenced by code, retained as historical spec artifact. | Retain |
| `package.json` `"name": "react-example"` | `UNCERTAIN` | Template artifact; cosmetic only. Left unchanged to avoid unnecessary config churn. | Retain |
| `python_backend/tests/fixtures/baseline.json` | `TEST-ONLY` | Pre-refactor regression fixture (687 KB, 11 cases). **Never regenerated to hide failures.** Note: `benchmarks` block contains two `tracemalloc`-skewed outliers (see [`REGRESSION_BASELINE.md`](./REGRESSION_BASELINE.md)). | Retain |
| `dist/` | Generated (gitignored) | Build output from `vite build`. Present on disk from verification runs; no `.git` directory exists in workspace. | Retain |

---

## Defects Discovered During Audit (Documented, Not Altered in Milestone 1.1)

To preserve existing application behavior during Milestone 1.1 cleanup, these verified defects are **documented here and tested where appropriate**, not silently changed:

1. **Unknown `model_id` error mismatch (`python_backend/models/loader.py` vs `api/router.py`):** `ModelLoader.load()` raises `KeyError` when a model directory is missing, whereas `APIRouter.handle_get()` only catches `FileNotFoundError`, so `GET /api/models/nonexistent` falls through to a `500 Internal backend error` instead of `404`.
2. **`enum` parameter `options` payload mismatch:** `parameter_schema.py` emits `{ value, label }` objects for `enum` options while `src/api/backendClient.ts` and `src/components/SchemaParameterControl.tsx` expect `string[]`.
3. **Cache over-invalidation for `head`:** `height`, `muscleTone`, and `bodyWeight` declare `scope: global` in `data/models/human/parameters.yaml`, so `CompositionEngine._component_param_subset()` invalidates `head` even though `plugins/human/head.py` does not read those parameters.
4. **Inconsistent unknown-parameter handling in presets:** Built-in YAML presets reject unknown keys with `SchemaValidationError`, while `PresetService.create_preset()` silently drops unknown keys.
5. **Lockfile sync note:** `bun.lock` still references `@google/genai` and `dotenv` until the next `bun install` / `npm install` run.
