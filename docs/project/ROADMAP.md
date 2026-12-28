# Roadmap (Recommendations)

> Everything below is **planned or recommended work**, not currently implemented. See [CURRENT_STATUS.md](CURRENT_STATUS.md) for what exists today.

## Phase 2.2 — Model Draft Management (Remaining Tickets)

> **ANAT-221 (Draft model storage and lifecycle)** is implemented; see [DRAFT_MODELS.md](../architecture/DRAFT_MODELS.md).

1. **ANAT-222 — Create a draft from an existing model:** Clone packaged or existing models into `ANATOMIA_DATA_DIR/models/drafts/<draft_id>/` via `DraftStorage.stage_draft_directory()` without modifying packaged `data/models/`.
2. **ANAT-223 — Developer Mode model metadata editor:** Read/edit draft display name, description, version, and capabilities safely in Developer Mode.
3. **ANAT-224 — Draft configuration and parameter editor:** Edit draft parameters, defaults, ranges, and categories in Developer Mode.
4. **ANAT-225 — Draft validation, saving, and reopening:** Pre-save schema validation, atomic persistence (`write_text_atomic()`), dirty-state handling, and safe reopening.
5. **ANAT-226 — Integration testing and documentation:** End-to-end Phase 2.2 draft authoring verification and consolidated documentation.

## Near-Term (High Value, Low Risk)

1. **Fix `enum` parameter `options` contract (TD-01):** Align `SchemaParameterControl.tsx` and `backendClient.ts` with backend `{ value, label }` objects (and add a unit/component test).
2. **Fix `scope: global` cache over-invalidation (TD-02):** Change `height`, `muscleTone`, and `bodyWeight` in `data/models/human/parameters.yaml` to `scope: component` (`affectsComponents: [body]`), or stop forcing all `global` params into unrelated component cache keys in `CompositionEngine`. Add a cache-hit regression test for `height`/`muscleTone`/`bodyWeight`.
3. **Complete capability gating in `ControlDock.tsx` (TD-03):** Honor `genderQuickSelect`, `randomization`, `presets`, `customPresets`, `materials`, `resolution`, `componentVisibility`, and reconcile `fullBody` in `manifest.yaml`.
4. **Pass `--models-dir` explicitly in `electron/main.cjs` (TD-06):** Remove implicit sibling-directory assumption for packaged builds.
5. **Surface UI errors on preset/randomize failures:** Replace empty `catch(() => {})` blocks in `App.tsx` with non-blocking toast/inline error feedback.
6. **Clean up unused dependencies (TD-05):** Confirm whether `@google/genai` and `dotenv` are needed; remove if unused.

## Mid-Term (Maintainability & Testability)

1. **Retire legacy Python generators (TD-07):** After confirming nothing external imports them, decide whether to archive/remove `face_generator.py`, `body_generator.py`, `obj_exporter.py`, and `params.py` (updating `capture_baseline.py` documentation accordingly).
2. **Normalize `App.tsx` parameter state (TD-08):** Replace split `face` / `body` / `extraValues` state with a single canonical `values: Record<string, ModelParameterValue>` map driven directly by `ModelDetail.parameters`.
3. **Add frontend & export tests:**
   - Vitest/React Testing Library tests for `SchemaParameterControl` (all 7 types + `visibleWhen`) and `backendClient` decoding.
   - Python test parsing `export_obj()` output to verify object headers, index bounds, UV/normal counts, and `.mtl` references.
   - Re-capture clean `baseline.json` benchmark timings without `tracemalloc` active (keep mesh SHA-256 fixtures untouched).
4. **Decouple `GenerationService.export_obj()` metadata (TD-09):** Move OBJ object labels and part-to-material mappings into component YAML descriptors (`components/*.yaml`).

## Long-Term (Capability Expansion)

1. **Generic multi-component / multi-model viewport:** Update `Viewport3D.tsx` to build and dispose Three.js meshes dynamically from `response.components.{cid}.meshes`, and add a model switcher UI powered by `GET /api/models`.
2. **Redo stack & history polish:** Extend `App.tsx` undo stack with `Ctrl+Shift+Z` / `Ctrl+Y` redo.
3. **Enhanced export formats:** Support glTF/GLB export (preserving vertex colors, PBR finishes, and active swatches) and optional dynamic `.mtl` tint export.
4. **Performance acceleration:** Profile hot loops in `plugins/human/head.py` and `body.py`; evaluate faster base64/binary transport (e.g., `application/octet-stream` multipart or `Uint8Array.from` / `fetch` `arrayBuffer()`) if slider latency becomes a bottleneck.
5. **Versioned packaging & CI:** Initialize Git repository tracking, add CI checks (`unittest`, `tsc --noEmit`, `vite build`, `node --check`), and test packaged Electron builds on macOS, Windows, and Linux.
