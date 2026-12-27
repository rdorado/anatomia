# Anatomia

Anatomia is an interactive 3D parametric face and full-body character mesh generator built with **React + Three.js** inside an **Electron** desktop shell, backed by a **pure-Python (standard library only)** procedural geometry and export server.

It lets you sculpt anatomical proportions (head, cranium, eyes, brows, lashes, nose, mouth, ears, neck, torso, arms, and legs), inspect studio finishes and wireframes in real time, manage custom presets saved to disk, and export Wavefront `.obj` (with optional `.mtl`) meshes via native OS save dialogs.

---

## Features

- **Parametric Head & Full Body Sculpting**: Sliders covering identity, cranium, eyes/lashes, eyebrows, nose, mouth/lips, ears, neck/clavicles, build, torso, arms/hands, and legs/feet.
- **Studio Viewport (Three.js)**: Interactive orbit camera, 5 camera presets (`1`–`5`), lighting rig, wireframe overlay, and material finishes (Clay, Plaster, Skin with customizable tones/iris/hair/lip tints, Graphite, Bronze, and Normals).
- **Pure-Python Backend (`python_backend/`)**: Zero third-party Python dependencies—runs directly on Python 3.10+ stdlib:
  - Parametric head/bust, ear, eyebrow, eyelash, and full-body mesh generation
  - Randomized character generation
  - Persistent custom preset storage (`presets.json` with atomic writes)
  - Mesh vertex/triangle/file-size estimation
  - Wavefront `.obj` and `.mtl` export
- **Hardened Electron Shell (`electron/`)**:
  - Automatically spawns and stops the local Python backend on an ephemeral loopback port (`127.0.0.1:0`)
  - `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
  - Native Save Dialog and "Show in Folder" integration via `window.electronAPI`
- **Web Mode Compatibility (`server.ts`)**: Runs on port `3000` with Express + Vite proxying `/api/*` to the exact same Python backend.

---

## Architecture

```text
┌─────────────────────────────┐
│   React + Three.js UI       │  src/
│   (Viewport3D, ControlDock, │  Decodes base64 Float32/Uint32 buffers
│    ExportModal)             │  from to_payload() into BufferGeometry
└──────────────┬──────────────┘
               │
    ┌──────────┴──────────┐
    │                     │
Electron Shell        Web Bridge
(electron/main.cjs)   (server.ts :3000)
IPC save dialogs      Express + Vite + /api proxy
    │                     │
    └──────────┬──────────┘
               │ HTTP (127.0.0.1:<port>)
┌──────────────▼──────────────┐
│  Python Backend Server      │  python_backend/
│  (stdlib ThreadingHTTPServer)│  No pip installs required
└─────────────────────────────┘
```

### Project Layout

```text
.
├── electron/
│   ├── dev.mjs              # Dev launcher (starts Vite + Electron)
│   ├── main.cjs             # Main process (Python lifecycle, IPC, menus)
│   └── preload.cjs          # contextBridge API (window.electronAPI)
├── python_backend/
│   ├── server.py            # Local HTTP API server (ANATOMIA_SERVER_READY handshake)
│   ├── face_generator.py    # Head, bust, ear, brow, and eyelash generator
│   ├── body_generator.py    # Torso, arms/hands, and legs/feet generator
│   ├── mesh_utils.py        # MeshData container, normals, bbox, base64 to_payload()
│   ├── obj_exporter.py      # Wavefront OBJ/MTL exporter & stats estimator
│   ├── params.py            # Defaults, sanitization, randomizer, PresetStore
│   └── requirements.txt     # Notes zero external dependencies
├── src/
│   ├── api/backendClient.ts # Typed client for Python API + base64 decoder
│   ├── components/          # Viewport3D, ControlDock, ExportModal
│   ├── three/materials.ts   # Procedural PBR textures & Three.js materials
│   ├── types/               # Parameter types, UI slider metadata, Electron types
│   ├── App.tsx
│   └── main.tsx
├── server.ts                # Express + Vite server for browser/web mode
├── vite.config.ts           # Relative base ('./') for Electron file:// packaging
└── package.json             # Scripts and electron-builder configuration
```

---

## Prerequisites

- **Node.js** `>= 22` (required for `node server.ts` and tooling; Vite/Electron also work on Node 20+ via `tsx`)
- **npm** `>= 10`
- **Python** `>= 3.10` available as `python3` (macOS/Linux) or `python` (Windows)
  - No virtual environment or `pip install` is needed.
  - If your Python binary has a different name or path, set `ANATOMIA_PYTHON` (see [Environment Variables](#environment-variables)).

Verify your environment:

```bash
node -v
npm -v
python3 --version   # or: python --version
```

---

## Installation

1. Clone or extract the repository.
2. Install Node dependencies (includes `electron` and `electron-builder` as dev dependencies):

```bash
npm install
```

No Python packages need to be installed.

---

## Running in Development Mode

### 1. Electron Desktop App (Recommended)

Starts Vite on an available local loopback port, launches the Electron window pointing at it, and automatically spawns the Python backend:

```bash
npm run electron:dev
```

### 2. Web Browser Mode

Starts Express + Vite on `http://localhost:3000`, spawns the Python backend, and proxies `/api/*` requests to it:

```bash
npm run dev
```

### 3. Standalone Python Backend (Optional)

Run only the Python server on port `8765` to test endpoints directly:

```bash
npm run python:backend
```

You can also invoke it with custom flags:

```bash
python3 -u python_backend/server.py --host 127.0.0.1 --port 8765 --data-dir ./.data
```

When ready, it prints a handshake line to stdout:

```text
ANATOMIA_SERVER_READY port=8765
```

---

## Running in Debug Mode

You can debug each layer independently or together:

### Debug the React / Three.js Renderer

Inside the Electron window:
- Press **`Ctrl+Shift+I`** (Windows/Linux) or **`Cmd+Option+I`** (macOS), or use **View → Toggle Developer Tools**.
- Inspect WebGL rendering, base64 mesh decode timings, and `/api/*` requests in the **Network** and **Console** tabs.

### Debug the Electron Main Process

Start Vite in one terminal and launch Electron with the Node inspector attached in another:

**Terminal 1 (Vite dev server):**
```bash
npx vite --host 127.0.0.1 --port 5173 --strictPort
```

**Terminal 2 (Electron main process with debugger):**
```bash
VITE_DEV_SERVER_URL=http://127.0.0.1:5173 npx electron --inspect=9229 .
```

Or break on the very first line of `electron/main.cjs`:

```bash
VITE_DEV_SERVER_URL=http://127.0.0.1:5173 npx electron --inspect-brk=9229 .
```

Then open **`chrome://inspect`** in Chromium/Chrome (or attach from VS Code) to set breakpoints in `electron/main.cjs` and inspect IPC handlers.

> On Windows PowerShell:
> ```powershell
> $env:VITE_DEV_SERVER_URL="http://127.0.0.1:5173"
> npx electron --inspect=9229 .
> ```

### Debug the Python Backend

1. **Unbuffered stderr output**: When launched by Electron or `server.ts`, Python is already started with `-u` and `PYTHONUNBUFFERED=1`. Any errors written to `sys.stderr` appear in your terminal prefixed with `[python-backend]`.
2. **Test the Python API directly**:
   ```bash
   # Start backend on a known port
   npm run python:backend

   # Health check
   curl http://127.0.0.1:8765/api/health

   # Estimate mesh stats
   curl -X POST http://127.0.0.1:8765/api/mesh/stats \
     -H "Content-Type: application/json" \
     -d '{"resolution":"medium","includeBody":true,"includeEars":true,"includeEyes":true,"includeBrows":true,"includeLashes":true}'

   # Randomize parameters
   curl -X POST http://127.0.0.1:8765/api/randomize \
     -H "Content-Type: application/json" -d '{}'
   ```
3. **Interactive breakpoints with `pdb`**:
   Run `python3 -u python_backend/server.py --port 8765` in a terminal with `breakpoint()` added to any function in `python_backend/`.
4. **Remote debugging with VS Code (`debugpy`)**:
   If you have `debugpy` installed, run the backend standalone for API debugging (or set `ANATOMIA_PYTHON` to a small wrapper script that invokes `python3 -m debugpy --listen 5678`):
   ```bash
   pip install debugpy
   python3 -m debugpy --listen 5678 --wait-for-client python_backend/server.py --port 8765
   ```
5. **Quick smoke test (no server port conflicts)**:
   ```bash
   python3 -c "
   from python_backend.params import DEFAULT_FACE_PARAMS, DEFAULT_BODY_PARAMS
   from python_backend.face_generator import build_head_bust
   from python_backend.body_generator import build_character_body
   h = build_head_bust(DEFAULT_FACE_PARAMS, 'medium', True)
   b = build_character_body(DEFAULT_FACE_PARAMS, DEFAULT_BODY_PARAMS, h.neck_joint, 'medium')
   print('Head:', h.vertex_count, 'verts | Body:', b.vertex_count, 'verts')
   "
   ```

### Type-Check & Syntax Verification

```bash
# TypeScript check
npm run lint

# Electron JS syntax checks
node --check electron/main.cjs
node --check electron/preload.cjs
node --check electron/dev.mjs

# Production frontend build
npm run build
```

---

## Building & Packaging the Desktop App

| Command | Description |
| :--- | :--- |
| `npm run build` | Builds the Vite frontend into `dist/` |
| `npm run electron:start` | Builds `dist/` and launches Electron in production mode |
| `npm run electron:pack` | Creates an unpacked app directory under `release/` (fast packaging test) |
| `npm run electron:build` | Builds distributable installers/packages under `release/` (macOS / Windows NSIS / Linux AppImage) |
| `npm run clean` | Removes `dist/`, `release/`, and temporary build files |

`electron-builder` bundles `python_backend/*.py` into the app's `resources/python_backend/` directory via `extraResources`. **Python 3.10+ must be installed on the target machine** at runtime.

---

## Python Backend API Reference

All endpoints run on `http://127.0.0.1:<port>` (or `/api/*` via the web proxy in `server.ts`).

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Returns engine info, Python version, and active `presets.json` path |
| `GET` | `/api/config` | Returns default face/body params and built-in presets |
| `GET` | `/api/presets` | Lists custom presets loaded from `presets.json` |
| `POST` | `/api/presets` | Creates and persists a custom preset (`{ name, face, body }`) |
| `DELETE` | `/api/presets/:id` | Deletes a custom preset by ID |
| `POST` | `/api/randomize` | Generates randomized `{ face, body }` parameters (optional `{ currentGender }`) |
| `POST` | `/api/mesh/stats` | Estimates vertex count, triangle count, and approximate OBJ size in MB |
| `POST` | `/api/mesh/generate` | Builds head bust (+ optional full body) meshes and returns geometry payloads + `generationMs` |
| `POST` | `/api/export/obj` | Generates Wavefront `.obj` content (and optional `.mtl` content) |

### Binary Mesh Payload Format (`MeshData.to_payload()`)

To avoid verbose JSON number arrays, `python_backend/mesh_utils.py` packs each mesh part (`bust`, `leftEar`, `rightEar`, `leftBrow`, `rightBrow`, `leftLash`, `rightLash`, and optional `torso`, `leftArm`, `rightArm`, `leftLeg`, `rightLeg`) using `array('f')` / `array('I')` encoded as base64:

```json
{
  "vertexCount": 14900,
  "triangleCount": 29184,
  "positions": "<base64 little-endian Float32Array>",
  "uvs": "<base64 little-endian Float32Array>",
  "normals": "<base64 little-endian Float32Array>",
  "colors": "<base64 little-endian Float32Array>",
  "indices": "<base64 little-endian Uint32Array>",
  "bboxMin": [-1.24, -1.78, -0.95],
  "bboxMax": [1.24, 1.58, 1.09]
}
```

`src/api/backendClient.ts` decodes these directly into `THREE.BufferGeometry` attributes with minimal overhead.

---

## Environment Variables & Data Storage

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `ANATOMIA_PYTHON` | `python3` (POSIX) / `python` (Windows) | Override the Python executable launched by Electron or `server.ts` |
| `ANATOMIA_PY_PORT` | `0` (auto-assigned) | Default port when running `python_backend/server.py` directly |
| `ANATOMIA_DATA_DIR` | Electron `userData/data` / `./.data` (web) / `~/.anatomia` (standalone) | Directory where `presets.json` is stored |
| `VITE_DEV_SERVER_URL` | *(unset)* | When set, Electron loads this dev server URL instead of `dist/index.html` |
| `PORT` | `3000` | Port used by `server.ts` in web mode |

You can open the Electron data directory anytime from the app menu: **File → Open Data Folder**.

---

## Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `1` – `5` | Switch camera presets (`3/4 View`, `Front`, `Profile`, `Back`, `Top`) |
| `H` | Collapse / expand the sculpting control dock |
| `Ctrl+Z` / `Cmd+Z` | Undo last sculpt change |
| `Esc` | Close the Export OBJ dialog |

---

## Troubleshooting

- **"Failed to launch Python"**: Ensure Python 3.10+ is installed and on your `PATH`, or run with `ANATOMIA_PYTHON=/full/path/to/python3 npm run electron:dev`.
- **"Timed out waiting for Python backend to start"**: Run `python3 -u python_backend/server.py --port 8765` directly to inspect any startup traceback.
- **Blank white/black screen in packaged Electron**: Confirm `npm run build` was run first and `base: './'` remains in `vite.config.ts` so assets resolve over `file://`.
- **High-resolution slider lag**: Switch **Preview Density** under **Surface** to `Low` or `Medium` while sculpting, then export at `High` in the Export OBJ dialog.
