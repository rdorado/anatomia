# Current Implementation Status

This document distinguishes between **code existence** and **verified runtime/test coverage**. Last verified against the repository on `2026-12-28`.

## Implemented & Verified

| Area | Details | Verification |
| :--- | :--- | :--- |
| Pure-Python safe YAML loader | `core/serialization/yaml_loader.py` rejects tags, anchors, aliases, tabs, duplicate keys, `.inf`/`.nan` | Automated unit test (`SecurityAndValidationTests`) |
| Safe derived-metric evaluator | `core/expressions.py` AST allow-list with topological sort & cycle detection | Automated unit test (`SecurityAndValidationTests`) |
| Human YAML model data | `data/models/human/` (manifest, 12 categories, 78 float params, 84 derived metrics, profiles, materials, 2 components, 6 sparse presets) | Loaded & tested in `BaselineRegressionTests` + `DataDrivenAndExtensibilityTests` |
| Plugin registry & composition DAG | `PluginRegistry`, `CompositionEngine`, `AttachmentPoint` (`neck_base`), topological ordering, LRU cache (32) | Automated tests incl. synthetic `OrbFamilyPlugin` |
| Human procedural generators | `plugins/human/head.py` & `body.py` producing 112/112 meshes identical (SHA-256) to pre-refactor `baseline.json` | Automated regression test (`11/11` cases) |
| Legacy preset migration | `PresetService` reads legacy `{face, body}` JSON list and converts to sparse `schemaVersion: "1.0"` format | Automated unit test (`test_legacy_preset_migration_to_sparse_versioned_format`) |
| HTTP API & legacy aliases | `/api/models/*`, `/api/health`, security boundaries (`400`/`403`/`404`/`413`), plus backwards-compatible `/api/*` routes | Automated tests (`HttpApiSmokeTests`, `ApiSecurityAndE2ETests`) |
| Wavefront OBJ / MTL export | `GenerationService.export_obj()` structural OBJ/MTL syntax, indices, finite coords, material refs, part toggles | Automated test (`test_components_and_export.py`) |
| Frontend schema control & client transport | `SchemaParameterControl` SSR rendering (all 7 types), `isParameterVisible`, `backendClient.ts` base64-to-`BufferGeometry` decoding & error propagation | Automated tests (`tests/frontend/schema_and_client.test.ts` — 4/4) |
| Backend E2E lifecycle | Standalone `server.py` startup, model load, generation, preset save/reload, atomic write, OBJ export, delete | Automated E2E test (`tests/e2e/web_smoke.test.ts` — 1/1) |
| Web preview bridge | `server.ts` Express + Vite middleware + `/api` proxy on port `3000` | Live `GET /api/health` verified (`status: "ok"`) |
| TypeScript & Vite production build | `src/` compiles cleanly with `base: './'` | `npm run lint` (`tsc --noEmit`) & `npm run build` pass |

## Implemented (Code Exists, Not Automatically Tested)

- **Interactive React/WebGL UI:** `App.tsx`, `ControlDock.tsx`, `ExportModal.tsx`, `Viewport3D.tsx`, and `src/three/materials.ts` compile cleanly. No headless browser/WebGL or DOM interaction tests (clicks, undo stack, camera presets) exist yet.
- **Electron desktop shell & packaging:** `electron/main.cjs`, `electron/preload.cjs`, `electron/dev.mjs`, and `package.json` `build.extraResources` pass `node --check`. **Cannot be interactively launched or packaged-tested in this headless Linux container (`NOT VERIFIED`).**

## Partially Implemented

- **Capability-gated UI:** `ExportModal.tsx` and `ControlDock.tsx` honor `exportMtl`, `componentIds.includes('body')` / `fullBody`, and `head.capabilities.{ears,eyes,brows,lashes,lipTint}`. Top-level manifest flags (`genderQuickSelect`, `randomization`, `presets`, `customPresets`, `materials`, `resolution`, `componentVisibility`, `symmetry`) are declared in `manifest.yaml` but not checked in `ControlDock.tsx`.
- **Generic multi-component / multi-model frontend:** Backend supports arbitrary models/components via `/api/models/{id}/*` and `components.{cid}` payloads, but `App.tsx` hardcodes `modelId = 'human'` and `Viewport3D.tsx` binds fixed `head` and `body` mesh names.
- **Schema parameter types in UI:** `SchemaParameterControl.tsx` implements UI widgets for all 7 types (`float`, `integer`, `boolean`, `enum`, `color`, `vector`, `string`), but `human` only uses `float`, and `enum` has a verified backend/frontend contract mismatch (see [TECHNICAL_DEBT.md](TECHNICAL_DEBT.md)).
- **Version migration pipeline:** `manifest.yaml` defines a placeholder `0.9.0 -> 1.0.0` migration with empty `renames`/`removed`/`defaults`. `PresetService.migrate_preset_values()` is unit-tested with synthetic `MigrationSpec` data (`test_persistence_and_security.py`), while live models only exercise legacy `{face, body}` flattening.

## Legacy / Migration Status (Updated Milestone 1.1)

- **Removed (`VERIFIED UNUSED`):** `python_backend/obj_exporter.py` deleted; unused `@google/genai` and `dotenv` removed from `package.json` (`bun.lock` syncs on next install). See [LEGACY_CODE_AUDIT.md](LEGACY_CODE_AUDIT.md).
- **Retained (`TEST-ONLY` / `COMPATIBILITY`):** `python_backend/face_generator.py`, `body_generator.py`, `params.py`, and `mesh_utils.py` remain because `capture_baseline.py` and legacy-equivalence tests import them.
- `src/types/faceParams.ts` retains static defaults, slider metadata, palettes, and presets as active defaults/pre-load fallback.

## Not Implemented / Missing

- Model-selector UI for switching between multiple YAML model families.
- Vertex-color export or active material color baking in `.obj` / `.mtl` exports (only static `materials.yaml` `mtl` values are written).
- Undo/redo beyond single-direction undo (`Ctrl/Cmd+Z` works; there is no redo stack).
- Symmetry toggle UI, pose/rigging/skeleton export, glTF/FBX export, or texture map export.
- Interactive DOM / WebGL browser E2E tests (Playwright / `jsdom`) and Electron GUI tests.
- CI configuration (`.github/` or similar).
- Git repository metadata (`.git` is absent in this workspace snapshot).

## Known Limitations & Environment Constraints

- Electron desktop GUI and OS native save dialogs (`dialog.showSaveDialog`, `shell.showItemInFolder`) cannot be verified in headless Linux.
- Target machines running packaged Electron builds must have Python `3.10+` installed externally; Python is not embedded in the installer.
- High-resolution full-body generation runs on pure Python (~`1.37s` locally for `54,589` verts / `105,076` tris), which can feel sluggish while scrubbing sliders on `High` density.
