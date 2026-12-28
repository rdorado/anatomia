# Anatomia Documentation Index

Technical documentation describing the **current, implemented state** of Anatomia. Source code in this repository is always the ground truth; where behavior is partial, legacy, or unverified in this environment, it is explicitly labeled.

## Architecture

| Document | Contents |
| :--- | :--- |
| [OVERVIEW.md](architecture/OVERVIEW.md) | System boundaries, layers, technologies, runtime modes, and directory map |
| [BACKEND.md](architecture/BACKEND.md) | Python HTTP server, services, plugin registry, caching, and legacy modules |
| [FRONTEND.md](architecture/FRONTEND.md) | React state, schema-driven controls, Three.js viewport, materials, and Electron bridge |
| [DATA_MODEL.md](architecture/DATA_MODEL.md) | YAML schemas, safe loader, expression engine, parameters, attachments, and preset storage |
| [GENERATION_PIPELINE.md](architecture/GENERATION_PIPELINE.md) | End-to-end mesh generation, human head/body algorithms, binary payloads, and OBJ export |
| [API.md](architecture/API.md) | HTTP endpoints (`/api/models/*` and legacy `/api/*`), IPC channels, and env vars |

## Development

| Document | Contents |
| :--- | :--- |
| [GETTING_STARTED.md](development/GETTING_STARTED.md) | Prerequisites, installation, dev/debug modes, and Electron packaging |
| [CONTRIBUTING.md](development/CONTRIBUTING.md) | Extension points: adding YAML parameters, presets, components, and model families |
| [TESTING.md](development/TESTING.md) | Test suites, baseline fixtures, benchmarks, and verification commands |

## Project & History

| Document | Contents |
| :--- | :--- |
| [CURRENT_STATUS.md](project/CURRENT_STATUS.md) | Implemented, partial, legacy, missing features, and verification status |
| [TECHNICAL_DEBT.md](project/TECHNICAL_DEBT.md) | Verified bugs, architectural weaknesses, coupling, and performance concerns |
| [ROADMAP.md](project/ROADMAP.md) | Prioritized recommendations separated from implemented features |
| [CHANGELOG.md](project/CHANGELOG.md) | Change log (notes absence of Git history) and maintenance process |

## Decisions & AI Context

| Document | Contents |
| :--- | :--- |
| [decisions/README.md](decisions/README.md) | ADR template and evidence-backed decisions found in the codebase |
| [ai/PROJECT_CONTEXT.md](ai/PROJECT_CONTEXT.md) | Concise snapshot for onboarding AI assistants quickly |
| [ai/AI_ASSISTANT_GUIDE.md](ai/AI_ASSISTANT_GUIDE.md) | Practical workflow for inspecting, editing, testing, and documenting Anatomia |

## Source Specification Reference

The repository also retains the original refactor specification at [`../public/assets/aistudio/ARCHITECTURE_aa83136b.md`](../public/assets/aistudio/ARCHITECTURE_aa83136b.md). That file is a **design specification**, not a description of runtime status—use the documents above for what is currently built.
