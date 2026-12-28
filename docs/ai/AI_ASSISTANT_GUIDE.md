# AI Assistant Guide

Practical workflow for AI coding assistants inspecting, modifying, testing, and documenting **Anatomia**.

## 1. Before Making Changes
- Read [`PROJECT_CONTEXT.md`](PROJECT_CONTEXT.md) first, then the specific doc matching your task (`BACKEND.md`, `FRONTEND.md`, `DATA_MODEL.md`, `API.md`, or `TECHNICAL_DEBT.md`).
- Confirm you are targeting the **active code path**:
  - Generation: `python_backend/plugins/human/` + `data/models/human/` (NOT `face_generator.py` / `body_generator.py` / `params.py` / `obj_exporter.py`).
  - API routing: `python_backend/api/router.py` + `python_backend/services/`.
  - UI: `src/App.tsx`, `src/components/`, `src/api/backendClient.ts`.
- Never assume features exist from `public/assets/aistudio/ARCHITECTURE_aa83136b.md`—verify in live code.

## 2. Safe Editing Guidelines
- **Python backend:** Use standard library only. Never introduce `eval()`, `exec()`, `pickle`, or third-party imports.
- **YAML data:** Always validate edits through `ModelLoader` / `unittest`. Quote strings containing commas inside `{ ... }` flow mappings. Never name a derived metric in `anatomy.yaml` identically to an input parameter ID.
- **Composition & caching:** When adding or changing cross-component dependencies, update both `components/*.yaml` (`attachments`) and `parameters.yaml` (`affectsComponents`, `scope`).
- **Frontend:** Keep `vite.config.ts` `base: './'` intact. Dispose replaced `THREE.BufferGeometry` / `Material` / `Texture` objects in `Viewport3D.tsx`. Preserve `AbortController` cancellation on async mesh requests.
- **Electron:** Preserve `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`. Add only minimal, input-validated IPC handlers.
- **Surgical diffs:** Match existing style, avoid unrelated refactoring, and never modify `python_backend/tests/fixtures/baseline.json` unless explicitly asked for a breaking geometry change.

## 3. Debugging Tips
- Check Python backend directly via `python3 -u python_backend/server.py --port 8765` and `curl http://127.0.0.1:8765/api/health`.
- Inspect `cacheHits`, `cacheMisses`, and `generationMs` in `POST /api/models/human/generate` responses when diagnosing slowness or stale geometry.
- If a YAML edit appears ignored, verify `st_mtime_ns` updated or pass `force_reload=True` to `ModelLoader.load()` in tests.
- If TypeScript passes but a new YAML parameter type misbehaves in the UI, inspect `SchemaParameterControl.tsx` and compare serialized JSON from `GET /api/models/human/parameters`.

## 4. Required Verification
Run relevant checks before finishing:
- **Backend / YAML / schema / plugin edits:**
  ```bash
  python3 -m unittest discover -s python_backend/tests -v
  python3 -m compileall -q python_backend
  ```
- **Frontend / TS / Electron edits:**
  ```bash
  npm run lint
  npm run build
  node --check electron/main.cjs electron/preload.cjs electron/dev.mjs
  ```
- **Be honest about environment limits:** Do not claim Electron desktop GUI windows or native OS dialogs were visually tested in headless Linux.

## 5. Keeping Documentation Accurate
Update docs in the same task when changing:
- Endpoints, payloads, IPC, or env vars → `docs/architecture/API.md`
- YAML schema fields, parameters, or preset formats → `docs/architecture/DATA_MODEL.md`
- Modules, plugins, or lifecycle → `docs/architecture/OVERVIEW.md`, `BACKEND.md`, `FRONTEND.md`
- Resolved/new bugs or debt → `docs/project/TECHNICAL_DEBT.md`, `CURRENT_STATUS.md`, `CHANGELOG.md`
- Significant architectural trade-offs → new ADR in `docs/decisions/`
- Top-level summary → `docs/ai/PROJECT_CONTEXT.md`
