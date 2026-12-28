# Architecture Overview

Anatomia is a hybrid desktop/web procedural 3D character sculpting application. Geometry generation, parameter validation, preset persistence, and OBJ export run in a local **pure-Python HTTP server**. A **React 19 + Three.js** frontend handles interactive 3D rendering and schema-driven sculpting controls. The same frontend and Python backend run under either an **Electron** desktop shell or an **Express + Vite** web bridge.

## High-Level Component Diagram

```mermaid
flowchart TB
  subgraph Renderer["Frontend (src/)"]
    App["App.tsx<br/>state, undo history, shortcuts"]
    Dock["ControlDock.tsx<br/>+ SchemaParameterControl.tsx"]
    VP["Viewport3D.tsx<br/>Three.js + OrbitControls"]
    Export["ExportModal.tsx"]
    Client["api/backendClient.ts<br/>base64 BufferGeometry decoder"]
    App --> Dock
    App --> VP
    App --> Export
    App --> Client
    VP --> Client
    Export --> Client
  end

  subgraph Hosts["Runtime Hosts"]
    Preload["electron/preload.cjs<br/>window.electronAPI"]
    Main["electron/main.cjs<br/>lifecycle + native save dialogs"]
    Express["server.ts :3000<br/>Express + Vite middleware + /api proxy"]
    Preload --> Main
  end

  subgraph Backend["Python Backend (python_backend/)"]
    Server["server.py<br/>ThreadingHTTPServer"]
    Router["api/router.py<br/>APIRouter"]
    ModelSvc["services/model_service.py"]
    PresetSvc["services/preset_service.py"]
    GenSvc["services/generation_service.py"]
    Loader["models/loader.py<br/>ModelLoader (mtime cache)"]
    Registry["models/registry.py<br/>PluginRegistry"]
    Comp["models/composition.py<br/>CompositionEngine (LRU cache)"]
    Human["plugins/human/<br/>HumanFamilyPlugin"]
    Core["core/<br/>math_utils, mesh, expressions, yaml_loader"]
    Schemas["schemas/<br/>parameter_schema, model_schema"]

    Server --> Router
    Router --> ModelSvc
    Router --> PresetSvc
    Router --> GenSvc
    ModelSvc --> Loader
    ModelSvc --> Registry
    GenSvc --> Comp
    GenSvc --> Registry
    Comp --> Registry
    Registry --> Human
    Loader --> Core
    Loader --> Schemas
    Human --> Core
    Human --> Schemas
  end

  subgraph Storage["Disk Storage"]
    YAML["data/models/human/*.yaml<br/>read-only model definitions"]
    UserData["ANATOMIA_DATA_DIR/presets.json<br/>read/write custom presets"]
  end

  Client -- "Electron: direct HTTP 127.0.0.1:port" --> Server
  Client -- "Web: relative /api/*" --> Express
  Express -- "HTTP proxy 127.0.0.1:port" --> Server
  App -. "IPC save/reveal" .-> Preload
  Main -- "spawn -u server.py" --> Server
  Express -- "spawn -u server.py" --> Server
  Loader --> YAML
  PresetSvc --> UserData
```

## Technology Stack

Verified from `package.json`, `python_backend/requirements.txt`, and local runtime checks (`node -v`, `npm -v`, `python3 --version`):

| Layer | Technology | Version / Notes |
| :--- | :--- | :--- |
| Frontend UI | React, React DOM | `^19.0.1` |
| Styling | Tailwind CSS (`@tailwindcss/vite`) | `^4.3.3` |
| Icons | `lucide-react` | `^0.546.0` |
| 3D Rendering | Three.js (`@types/three`) | `^0.188.0` (WebGL2/WebGL, OrbitControls, RoomEnvironment, RectAreaLight) |
| Bundler / Dev | Vite, `@vitejs/plugin-react` | `^8.3.0` (`base: './'` for Electron `file://`) |
| Desktop Shell | Electron, `electron-builder` | `^45.8.2`, `^26.18.0` |
| Web Bridge | Express, `tsx` | `^4.21.2`, `^4.21.0` |
| Language (UI) | TypeScript | `^7.0.2` (`tsc --noEmit`) |
| Backend | Python stdlib only | Verified on Python `3.11.2`; `requirements.txt` specifies `3.10+` |
| Model Data | YAML 1.2 subset | Parsed by custom safe loader (`python_backend/core/serialization/yaml_loader.py`) |
| Verified Runtime | Node / npm / Python | `v22.24.0` / `10.9.9` / `3.11.2` |

> **Unused dependencies present in `package.json`:** `@google/genai` (`^2.4.0`) and `dotenv` (`^17.2.3`) are installed but not imported anywhere in `src/`, `server.ts`, `electron/`, or `python_backend/`.

## Runtime Modes

1. **Electron desktop mode (`npm run electron:dev` / `electron:start`)**
   - `electron/dev.mjs` launches Vite on a free loopback port (`127.0.0.1:0`), waits for TCP readiness, then spawns the Electron binary directly (avoiding Windows `.cmd` `EINVAL` issues) with `VITE_DEV_SERVER_URL`.
   - `electron/main.cjs` spawns `python_backend/server.py --host 127.0.0.1 --port 0 --data-dir <userData>/data`, parses stdout for `ANATOMIA_SERVER_READY port=<port>`, and exposes the URL over IPC (`anatomia:get-backend-url`).
   - Renderer calls Python directly on `http://127.0.0.1:<port>/api/...` (CORS allows `localhost`, `127.0.0.1`, and `Origin: null` for `file://`).
   - Packaged builds (`electron-builder`) copy `python_backend/**/*.py` (excluding `tests/**`), `python_backend/requirements.txt`, and `data/**/*` into `process.resourcesPath`.
2. **Web browser mode (`npm run dev` / `node server.ts`)**
   - `server.ts` spawns the same Python backend using `ANATOMIA_DATA_DIR` (default `./.data`), listens on `0.0.0.0:$PORT` (default `3000`), proxies `/api/*` directly to Python, and mounts Vite in middleware mode (or serves `dist/` when `NODE_ENV=production`).
   - Renderer uses relative `/api/...` URLs because `window.electronAPI` is absent.
3. **Standalone Python backend (`npm run python:backend`)**
   - Runs `python_backend/server.py --port 8765` for direct API debugging or integration tests.

## Directory Structure

```text
.
├── data/models/human/          # Versioned YAML model definition, schemas, profiles, presets
│   ├── components/             # head.yaml, body.yaml
│   └── presets/                # 6 sparse built-in presets
├── electron/                   # dev.mjs, main.cjs, preload.cjs
├── python_backend/
│   ├── api/                    # router.py (HTTP endpoint dispatch)
│   ├── core/                   # math_utils.py, mesh.py, expressions.py, serialization/yaml_loader.py
│   ├── models/                 # attachments.py, base.py, registry.py, loader.py, composition.py
│   ├── plugins/human/          # plugin.py, metrics.py, head.py, body.py
│   ├── schemas/                # parameter_schema.py, model_schema.py
│   ├── services/               # model_service.py, preset_service.py, generation_service.py
│   ├── tests/                  # capture_baseline.py, test_regression.py, fixtures/baseline.json
│   ├── server.py               # ThreadingHTTPServer + CLI + READY handshake
│   ├── requirements.txt        # Zero external dependencies note
│   ├── face_generator.py       # LEGACY (not imported by server.py)
│   ├── body_generator.py       # LEGACY (not imported by server.py)
│   ├── obj_exporter.py         # LEGACY (not imported by server.py)
│   ├── params.py               # LEGACY (not imported by server.py)
│   └── mesh_utils.py           # LEGACY compatibility re-export shim
├── src/
│   ├── api/backendClient.ts    # Typed API client + base64 Float32/Uint32 decoder
│   ├── components/             # Viewport3D, ControlDock, SchemaParameterControl, ExportModal
│   ├── three/materials.ts      # Procedural CanvasTexture generators & PBR materials
│   ├── types/                  # faceParams.ts (static fallback + types), electron.d.ts
│   ├── App.tsx                 # Top-level state, undo stack, keyboard shortcuts
│   ├── index.css               # Tailwind CSS import & custom studio-slider styles
│   └── main.tsx                # React mount point
├── server.ts                   # Express + Vite bridge & /api proxy
├── vite.config.ts              # Relative base './', asset copy plugin, HMR env toggle
└── package.json                # Scripts & electron-builder config
```

## Key Architectural Properties

- **Coordinate system:** Right-handed, Y-up, facing `+Z`, right `+X`, units `studio_meters` (declared in `data/models/human/manifest.yaml`).
- **Component decoupling:** `HumanBodyPlugin` never imports from `HumanHeadPlugin`. They communicate strictly via `AttachmentPoint(name="neck_base", kind="elliptic_ring", space="world")`.
- **Dual API compatibility:** Primary endpoints live under `/api/models/{model_id}/*`; legacy endpoints (`/api/config`, `/api/presets`, `/api/mesh/generate`, `/api/mesh/stats`, `/api/randomize`, `/api/export/obj`) forward to the same services using `default_model_id = "human"`.
- **Graceful UI fallback:** If `/api/models/human` has not loaded yet or fails, `ControlDock.tsx` falls back to static definitions in `src/types/faceParams.ts`.
