# AGENTS.md

Entry point for AI coding assistants working in **Anatomia**.

## Read First

1. [`docs/ai/PROJECT_CONTEXT.md`](docs/ai/PROJECT_CONTEXT.md) — concise system map, key files, and limitations.
2. [`docs/ai/AI_ASSISTANT_GUIDE.md`](docs/ai/AI_ASSISTANT_GUIDE.md) — inspection, editing, testing, and documentation workflow.
3. [`docs/project/CURRENT_STATUS.md`](docs/project/CURRENT_STATUS.md) & [`docs/project/TECHNICAL_DEBT.md`](docs/project/TECHNICAL_DEBT.md) — what is implemented, legacy, or broken.

## Essential Rules

1. **Zero external Python dependencies.** `python_backend/` runs strictly on the Python 3.10+ standard library (verified on Python `3.11.2`). Do not import `PyYAML`, `numpy`, or `pytest`.
2. **Do not bypass safety checks.** Keep all YAML loading in `python_backend/core/serialization/yaml_loader.py` and all derived-metric expressions in `python_backend/core/expressions.py` (never use `eval`/`exec`).
3. **Preserve regression compatibility.** Do not modify or overwrite `python_backend/tests/fixtures/baseline.json`. Run the full unittest suite after generator, YAML, or schema changes.
4. **Edit the active code path, not legacy modules.** Active generation uses `python_backend/plugins/human/` and `python_backend/services/`. Legacy `face_generator.py`, `body_generator.py`, `obj_exporter.py`, `params.py`, and `mesh_utils.py` are not imported by `server.py`.
5. **Respect Electron security boundaries.** Keep `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true` in `electron/main.cjs`. Expose only narrow IPC handlers in `electron/preload.cjs`.
6. **Keep `vite.config.ts` `base: './'`.** Required for Electron `file://` asset loading in packaged builds.
7. **Verify before finishing:**
   ```bash
   python3 -m unittest discover -s python_backend/tests -v
   npm run lint
   npm run build
   ```
8. **Document reality only.** Never claim unverified behavior or present planned architecture as implemented. Update `docs/` when APIs, schemas, or files change.
