# Anatomia — Project Context (AI Onboarding)

> Concise snapshot of the **current implemented state** (`2026-12-28`). Verify details against linked docs and source files.

## What It Is
Interactive 3D parametric human head, bust, and full-body character mesh generator with **React 19 + Three.js** UI, **Electron** desktop shell, **Express + Vite** web bridge (port `3000`), and a **zero-dependency pure-Python stdlib** backend. Exports Wavefront `.obj` (+ optional `.mtl`).

## Runtime Topology
- **Electron mode (`npm run electron:dev`):** `electron/dev.mjs` → Vite (free port) + Electron (`electron/main.cjs`) → spawns `python_backend/server.py` on `127.0.0.1:0` → renderer fetches directly via `window.electronAPI.getBackendUrl()`.
- **Web mode (`npm run dev`):** `server.ts` (Express + Vite middleware on `:3000`) → spawns Python on `127.0.0.1:0` → proxies `/api/*`.
- **Standalone Python (`npm run python:backend`):** `python_backend/server.py --port 8765`.
- **Handshake:** Python prints `ANATOMIA_SERVER_READY port=<port>` on stdout.

## Active Architecture (Read These First)
- **Data (`data/models/human/`):** `manifest.yaml`, `parameters.yaml` (12 categories, 78 float params), `anatomy.yaml` (60 head + 24 body derived metrics, sculpt constants), `profiles.yaml`, `materials.yaml`, `components/{head,body}.yaml`, `presets/*.yaml` (6 sparse presets).
- **Backend (`python_backend/`):**
  - `server.py` — `ThreadingHTTPServer`, `build_default_router()`, CLI flags (`--host`, `--port`, `--data-dir`, `--models-dir`).
  - `api/router.py` — `APIRouter` serving `/api/models/*` and legacy `/api/*` aliases (`default_model_id = "human"`).
  - `services/{model_service,preset_service,generation_service}.py` — metadata, sparse versioned `presets.json` (+ legacy migration), generation/stats/OBJ export.
  - `models/{loader,registry,attachments,base,composition}.py` — mtime-cached `ModelLoader`, trusted `PluginRegistry`, neutral `AttachmentPoint` (`neck_base`), LRU `CompositionEngine` (32 entries).
  - `core/{math_utils,mesh,expressions}.py` + `core/serialization/yaml_loader.py` — geometry/math primitives, AST-safe expression DAG, strict safe YAML 1.2 subset parser.
  - `schemas/{parameter_schema,model_schema}.py` — typed validation & component graph checks.
  - `plugins/human/{plugin,metrics,head,body}.py` — `HumanFamilyPlugin`, `HumanHeadPlugin` (`bust`, ears, brows, lashes, eye transforms), `HumanBodyPlugin` (torso, arms/hands+digits, legs/feet+toes).
- **Frontend (`src/`):**
  - `App.tsx` — state (`modelDetail`, `face`, `body`, `extraValues`, `appearance`, 25-step undo, shortcuts).
  - `api/backendClient.ts` — typed API client + base64 `Float32Array`/`Uint32Array` → `THREE.BufferGeometry` decoder.
  - `components/{Viewport3D,ControlDock,SchemaParameterControl,ExportModal}.tsx` — Three.js scene (on-demand rendering, software-GL fallback, 65ms debounce + `AbortController`), schema-driven dock, OBJ export modal.
  - `three/materials.ts` — procedural `CanvasTexture` PBR maps & eye albedo generator.
  - `types/{faceParams,electron.d}.ts` — fallback defaults/UI metadata & `window.electronAPI` types.

## Legacy (Do NOT Edit for Runtime Changes)
`python_backend/{face_generator.py,body_generator.py,obj_exporter.py,params.py}` are not imported by `server.py` (used only by `tests/capture_baseline.py`). `mesh_utils.py` is a re-export shim.

## Critical Constraints & Gotchas
1. **Pure Python stdlib only** (no `PyYAML`, `numpy`, `pytest`). Verified on Python `3.11.2`, Node `v22.24.0`, npm `10.9.9`.
2. **Never overwrite** `python_backend/tests/fixtures/baseline.json` (11 cases, 112/112 meshes SHA-256 verified).
3. **Safe YAML rules:** no tabs, tags, anchors, aliases, duplicate keys, or `.inf`/`.nan`; quote flow-mapping strings with commas.
4. **Known bugs/gaps:**
   - `enum` `options` mismatch (`{value,label}` dicts in Python vs `string[]` in TS/UI).
   - `height`, `muscleTone`, `bodyWeight` are `scope: global`, causing unnecessary `head` cache invalidation.
   - `ControlDock.tsx` does not gate top-level flags like `randomization`, `customPresets`, `materials`, `resolution`, `genderQuickSelect`, `symmetry`.
   - `App.tsx` hardcodes `human`; `Viewport3D.tsx` renders fixed head/body mesh names.
   - `PresetService.create_preset()` silently drops unknown keys.
   - No Git repo (`.git` missing); Electron GUI cannot launch in headless Linux.

## Verification Commands
```bash
python3 -m unittest discover -s python_backend/tests -v   # 11 tests, ~13.6s
npm run lint                                                # tsc --noEmit
npm run build                                               # vite build
node --check electron/main.cjs electron/preload.cjs electron/dev.mjs
```

## Detailed Docs
[Index](../README.md) · [Overview](../architecture/OVERVIEW.md) · [Backend](../architecture/BACKEND.md) · [Frontend](../architecture/FRONTEND.md) · [Data Model](../architecture/DATA_MODEL.md) · [Pipeline](../architecture/GENERATION_PIPELINE.md) · [API](../architecture/API.md) · [Status](../project/CURRENT_STATUS.md) · [Tech Debt](../project/TECHNICAL_DEBT.md) · [Testing](../development/TESTING.md) · [ADRs](../decisions/README.md)
