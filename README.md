# Anatomia

Anatomia is an interactive 3D parametric face and full-body character mesh generator built with **React 19 + Three.js** inside an **Electron** desktop shell (with an **Express + Vite** web bridge on port `3000`), backed by a **pure-Python (standard library only)** procedural geometry and export server.

Model definitions, parameter schemas, anatomical coefficients, profiles, materials, component descriptors, and built-in presets are stored as validated YAML under `data/models/human/`.

## Quick Start

**Prerequisites:** Node.js `>= 22`, npm `>= 10`, Python `>= 3.10` (`python3` on POSIX, `python` on Windows). No `pip install` is required.

```bash
npm install

# Run Electron desktop app (spawns Vite + Electron + Python backend)
npm run electron:dev

# Run browser/web mode on http://localhost:3000 (Express + Vite + Python backend)
npm run dev

# Run standalone Python backend on 127.0.0.1:8765
npm run python:backend
```

## Common Commands

| Command | Description |
| :--- | :--- |
| `npm run electron:dev` | Start Vite on a free loopback port and launch Electron |
| `npm run dev` | Start Express + Vite web bridge on port `3000` with Python backend |
| `npm run python:backend` | Run `python_backend/server.py --port 8765` directly |
| `npm run build` | Build frontend assets to `dist/` |
| `npm run lint` | Run TypeScript type check (`tsc --noEmit`) |
| `npm run electron:start` | Build `dist/` and launch Electron in production mode |
| `npm run electron:pack` | Build unpacked desktop app under `release/` |
| `npm run electron:build` | Build platform installers under `release/` |
| `python3 -m unittest discover -s python_backend/tests -v` | Run Python regression, validation, caching, plugin, and HTTP API tests |

## Architecture Summary

```mermaid
flowchart LR
  UI["React + Three.js Renderer<br/>src/"] -->|fetch /api/models/*| Transport
  subgraph Transport["Host Shell"]
    Electron["Electron Main Process<br/>electron/main.cjs"]
    Web["Express + Vite Bridge<br/>server.ts :3000"]
  end
  Transport -->|HTTP 127.0.0.1:port| Py["Python Backend<br/>python_backend/server.py"]
  Py --> Router["APIRouter<br/>python_backend/api/router.py"]
  Router --> Services["Model / Preset / Generation Services"]
  Services --> Engine["CompositionEngine + PluginRegistry"]
  Engine --> Human["HumanFamilyPlugin<br/>plugins/human/"]
  Services --> Loader["ModelLoader (Safe YAML)<br/>data/models/human/"]
  Services --> Presets["User presets.json<br/>ANATOMIA_DATA_DIR"]
```

## Key Features Implemented

- **78 parametric float sliders** across 12 categories (`8` head/face, `4` body) loaded from `data/models/human/parameters.yaml`.
- **Two composable components** (`head` and optional `body`) linked via a neutral `neck_base` `AttachmentPoint` contract (`elliptic_ring`, `world` space).
- **Dependency-aware LRU component caching** in `CompositionEngine` (body-only edits reuse cached head geometry).
- **Real-time Three.js studio viewport** with OrbitControls, 5 camera presets (`1`–`5`), procedural PBR canvas textures, 6 material finishes, wireframe overlay, and software-GL fallback.
- **Wavefront `.obj` (+ optional `.mtl`) export** via native Electron Save Dialog (`window.electronAPI.saveExportFiles`) or browser download.
- **Built-in YAML presets (6)** and **persistent custom presets** stored sparsely in `presets.json` with automatic migration from the legacy `{face, body}` format.

## Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `1` – `5` | Switch camera presets (`3/4 View`, `Front`, `Profile`, `Back`, `Top`) |
| `H` | Collapse / expand the sculpting control dock |
| `Ctrl+Z` / `Cmd+Z` | Undo last sculpt change (up to 25 snapshots) |
| `Esc` | Close the Export OBJ dialog |

## Documentation

Start with [`docs/README.md`](docs/README.md) for the full documentation index:

- **Architecture:** [Overview](docs/architecture/OVERVIEW.md) · [Backend](docs/architecture/BACKEND.md) · [Frontend](docs/architecture/FRONTEND.md) · [Data Model](docs/architecture/DATA_MODEL.md) · [Generation Pipeline](docs/architecture/GENERATION_PIPELINE.md) · [API Reference](docs/architecture/API.md)
- **Development:** [Getting Started](docs/development/GETTING_STARTED.md) · [Contributing](docs/development/CONTRIBUTING.md) · [Testing](docs/development/TESTING.md)
- **Project:** [Current Status](docs/project/CURRENT_STATUS.md) · [Technical Debt](docs/project/TECHNICAL_DEBT.md) · [Roadmap](docs/project/ROADMAP.md) · [Changelog](docs/project/CHANGELOG.md)
- **Decisions:** [Architecture Decision Records](docs/decisions/README.md)
- **AI Assistants:** [Project Context](docs/ai/PROJECT_CONTEXT.md) · [Assistant Guide](docs/ai/AI_ASSISTANT_GUIDE.md) · [`AGENTS.md`](AGENTS.md)
