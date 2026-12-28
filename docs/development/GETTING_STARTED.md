# Getting Started

## Prerequisites

- **Node.js** `>= 22` (verified on `v22.24.0`)
- **npm** `>= 10` (verified on `10.9.9`)
- **Python** `>= 3.10` as `python3` (macOS/Linux) or `python` (Windows) (verified on `3.11.2`)
  - Zero third-party Python packages are required (`python_backend/requirements.txt`).

Verify tools:
```bash
node -v
npm -v
python3 --version   # or: python --version
```

## Installation

```bash
npm install
```

No `pip install` or Python virtual environment is required.

## Running in Development

### Electron Desktop Mode
```bash
npm run electron:dev
```
Runs `node electron/dev.mjs`: starts Vite on a free loopback port, waits for TCP readiness, then spawns the Electron executable directly (avoiding Windows `.cmd` `EINVAL` issues) with `VITE_DEV_SERVER_URL`. Electron's main process spawns Python automatically.

### Web Browser Mode (Port 3000)
```bash
npm run dev
```
Runs `tsx server.ts`: spawns Python on `127.0.0.1:0` (data dir `./.data`), proxies `/api/*`, and mounts Vite middleware on `http://localhost:3000`.

### Standalone Python Backend
```bash
npm run python:backend
```
Or with explicit flags:
```bash
python3 -u python_backend/server.py --host 127.0.0.1 --port 8765 --data-dir ./.data --models-dir ./data/models
```
Wait for `ANATOMIA_SERVER_READY port=8765`.

## Debugging

### Renderer (React / Three.js)
- In Electron: press `Ctrl+Shift+I` (`Cmd+Option+I` on macOS) or **View → Toggle Developer Tools**.
- In browser: open DevTools to inspect WebGL context, `/api/models/*` responses, and `generationMs` / `cacheHits` / `cacheMisses`.

### Electron Main Process
Start Vite in terminal 1:
```bash
npx vite --host 127.0.0.1 --port 5173 --strictPort
```
Start Electron with inspector in terminal 2:
```bash
VITE_DEV_SERVER_URL=http://127.0.0.1:5173 npx electron --inspect=9229 .
```
Attach via `chrome://inspect` or VS Code.

### Python Backend
- Both `electron/main.cjs` and `server.ts` start Python with `-u` and `PYTHONUNBUFFERED=1`; `stderr` lines appear prefixed with `[python-backend]`.
- Test endpoints directly against `npm run python:backend`:
  ```bash
  curl http://127.0.0.1:8765/api/health
  curl http://127.0.0.1:8765/api/models
  curl http://127.0.0.1:8765/api/models/human/capabilities
  ```
- For breakpoints, run `python_backend/server.py` standalone and use `breakpoint()` (`pdb`) or `debugpy`.

## Building & Packaging

| Command | Output / Effect |
| :--- | :--- |
| `npm run build` | Builds frontend bundle into `dist/` |
| `npm run lint` | Runs `tsc --noEmit` |
| `npm run electron:start` | Runs `npm run build` then `electron .` |
| `npm run electron:pack` | Creates unpacked app directory under `release/` |
| `npm run electron:build` | Builds distributable packages (macOS, Windows NSIS, Linux AppImage) under `release/` |
| `npm run clean` | Removes `dist/`, `release/`, and `server.js` |

`electron-builder` bundles `python_backend/**/*.py` (excluding `tests/**`), `python_backend/requirements.txt`, and `data/**/*` via `extraResources` in `package.json`. Target machines still need **Python 3.10+** installed.

## Troubleshooting

- **"Failed to launch Python"**: Confirm `python3` / `python` is on `PATH`, or set `ANATOMIA_PYTHON=/path/to/python3`.
- **"Timed out waiting for Python backend to start"**: Run `python3 -u python_backend/server.py --port 8765` to view startup errors.
- **Blank window in packaged Electron**: Ensure `npm run build` ran before packaging and `base: './'` remains in `vite.config.ts`.
- **High-resolution slider lag**: Lower **Preview Density** to `Low` or `Medium` while sculpting; export at `High` in **Export OBJ**.
- **YAML parse errors after editing `data/models/`**: Remember no tabs, no anchors/aliases/tags, no duplicate keys, and quote flow-mapping strings that contain commas.
