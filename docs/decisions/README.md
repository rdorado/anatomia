# Architecture Decision Records (ADRs)

This directory tracks notable architectural decisions in Anatomia. Only decisions **directly evidenced by the current repository** are recorded below—no historical dates or unverified rationale are invented.

## ADR Format

Create new ADRs as `docs/decisions/NNN-short-title.md` using this template:

```markdown
# ADR-NNN: Title

- **Status:** Proposed | Accepted | Superseded by ADR-XXX | Deprecated
- **Evidence / Date:** Commit or snapshot date

## Context
What problem or constraint required a decision?

## Decision
What approach was chosen?

## Consequences
Trade-offs, benefits, and downsides observed in the codebase.
```

## Existing Decisions (Evidenced by Codebase)

### ADR-001: Pure Python Standard-Library Backend
- **Status:** Accepted (implemented)
- **Evidence:** `python_backend/requirements.txt`, `python_backend/core/serialization/yaml_loader.py`, `python_backend/server.py`
- **Context:** Users run Anatomia locally via Electron or Node without managing virtual environments or native wheel installs.
- **Decision:** Implement HTTP serving, mesh generation, binary packing, YAML parsing, expression evaluation, and OBJ export using only the Python 3.10+ standard library.
- **Consequences:** Zero `pip install` friction and simple `extraResources` packaging; trade-offs include a custom YAML 1.2 subset parser (no anchors/aliases/tags), pure-Python per-vertex loop speed (~`1.37s` on `high` full body), and reliance on Python `3.10+` being pre-installed on target machines.

### ADR-002: Base64-Encoded Typed Arrays for Mesh Transport
- **Status:** Accepted (implemented)
- **Evidence:** `python_backend/core/mesh.py` (`MeshData.to_payload()`), `src/api/backendClient.ts` (`decodeFloat32`, `decodeUint32`)
- **Context:** Serializing tens of thousands of floats/indices as JSON number arrays inflates payloads and parsing cost.
- **Decision:** Pack little-endian `array('f')` / `array('I')` buffers directly as base64 strings inside JSON responses, keeping HTTP envelopes uniform and JSON-debuggable.
- **Consequences:** Much smaller payloads than JSON arrays and direct `THREE.BufferAttribute` construction; slight CPU overhead from `atob()` byte loop decoding on the renderer main thread.

### ADR-003: Safe YAML Definitions + AST-Validated Derived Metrics
- **Status:** Accepted (implemented)
- **Evidence:** `data/models/human/*.yaml`, `python_backend/core/serialization/yaml_loader.py`, `python_backend/core/expressions.py`, `python_backend/models/loader.py`
- **Context:** Model constants, parameter schemas, and simple metric formulas need to be human-editable without executing arbitrary code or risking unsafe deserialization.
- **Decision:** Store editable model data in YAML loaded via a strict subset parser (rejecting tags/anchors/aliases/tabs/duplicate keys/non-finite floats) and evaluate declarative formulas through an AST allow-list DAG (`CompiledMetricGraph`).
- **Consequences:** Safe, validated edits take effect without modifying Python code; complex per-vertex sculpting stays in Python plugins.

### ADR-004: Trusted Python Plugin Registry + Neutral Attachment Contract
- **Status:** Accepted (implemented)
- **Evidence:** `python_backend/models/registry.py`, `python_backend/models/attachments.py`, `python_backend/plugins/human/`
- **Context:** Pre-refactor `body_generator.py` coupled directly to `face_generator.NeckJointInfo`, and extending to future model families should avoid conditional `if model == 'human'` branches in core services.
- **Decision:** Require YAML manifests to reference trusted pre-registered Python plugin IDs (`PluginRegistry`) and exchange inter-component geometry interfaces via neutral `AttachmentPoint` contracts (`neck_base`, `elliptic_ring`, `world` space).
- **Consequences:** Clean decoupling between `head` and `body` plugins and safe extensibility without dynamic code loading from disk.

### ADR-005: Hardened Electron Shell with Ephemeral Loopback Backend
- **Status:** Accepted (implemented)
- **Evidence:** `electron/main.cjs`, `electron/preload.cjs`, `electron/dev.mjs`, `vite.config.ts` (`base: './'`), `python_backend/server.py`
- **Context:** Desktop packaging needs native save dialogs and local Python lifecycle management without exposing Node.js APIs to the renderer or colliding on hardcoded ports.
- **Decision:** Spawn Python on `127.0.0.1:0` with a stdout `ANATOMIA_SERVER_READY port=<port>` handshake; enforce `contextIsolation: true`, `nodeIntegration: false`, and `sandbox: true`; expose 4 narrow IPC methods via `window.electronAPI`.
- **Consequences:** Strong renderer isolation and conflict-free ports; the same backend runs unchanged under `server.ts` for web preview.
