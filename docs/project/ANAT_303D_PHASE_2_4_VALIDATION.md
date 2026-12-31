# ANAT-303D Phase 2.4 Validation & Closure Report

**Milestone:** `ANAT-303D` — Phase 2.4 Geometry Selection Integration, Regression, Security, and Documentation Closure  
**Authoritative Roadmap Phase:** **Phase 2.4 — Geometry Selection** (`ANAT-303A`, `ANAT-303B`, `ANAT-303C`, `ANAT-303D`)  
**Next Planned Phases:** Phase 2.5 — Semantic Region Hierarchy · Phase 2.6 — Geometry Bindings  
**Validation Date:** `2026-12-30`  
**Closure Status:** **ACCEPTED** (All Automated Backend, Frontend, Connected 30-Step Live HTTP E2E, Security, Build & Geometry Regression Gates Passing; `ANAT-303B` Interactive Picking Manually Confirmed in Browser; `ANAT-303C` Live WebGL Overlay Rendering, Modifier Feel, HiDPI Depth Ergonomics & Electron Desktop Runtime Disclosed as **NOT VERIFIED**)

---

## 1. Phase 2.4 Milestone Acceptance Matrix

| Ticket ID | Capability | Key Implementation Files | Automated Verification Evidence | Status |
| :--- | :--- | :--- | :--- | :---: |
| **ANAT-303A** | Session-local canonical geometry selection state & identity contracts (`GeometryElementKind`, `GeometryElementReference`, `GeometrySelectionScope`, `GeometrySelectionState`), strict zero-based `v:`/`e:`/`f:` parser rejecting GPU/triangle/negative/malformed IDs, source-count bounds validation, pure immutable single/add/remove/toggle/clear operations, per-kind preservation, stale topology rejection, duplicate-import stability, single Developer store integration | `src/workspaces/developer/geometrySelection.ts`, `DeveloperWorkspaceState.ts`, `modelSelectionState.ts`, `draftLifecycle.ts`, `App.tsx`, `DeveloperWorkspace.tsx`, `DraftMeshAssetsPanel.tsx` | `tests/frontend/geometry_selection.test.ts` (10 tests / 3 suites covering all 25 criteria) | **Accepted** |
| **ANAT-303B** | Interactive read-only canonical vertex (`v:*`), perimeter-only edge (`e:*`, zero fan diagonals), and source polygon face (`f:*` via `triangleToSourceFace`) picking on complete imported OBJ previews; CSS-pixel thresholds, deterministic tie-breaking, `'surface'` vs `'through'` occlusion, primary-click-only `createViewportPickPointerTracker()` preserving unobstructed `OrbitControls`, `resolveGeometryPickingEligibility()` disabling Partial Inspection Mode/stale/disposed/procedural/Sculpt contexts, `DeveloperToolbar` `Vertices`/`Edges`/`Faces` enablement | `src/workspaces/developer/geometryPicking.ts`, `Viewport3D.tsx`, `DeveloperToolbar.tsx`, `DeveloperWorkspace.tsx`, `DraftMeshAssetsPanel.tsx`, `DeveloperWorkspaceState.ts`, `App.tsx` | `tests/frontend/geometry_picking.test.ts` (8 tests / 2 suites) + manually confirmed in browser | **Accepted** |
| **ANAT-303C** | Deterministic click modifiers (`Plain` replace, `Shift` add, `Ctrl/Cmd` toggle, `Alt` remove; plain miss clears active kind, modified miss preserves), dedicated GPU-safe `DeveloperImportedSelectionOverlay` group & 6 disposable active/subtle materials in `Viewport3D`, bounded non-truncating overlay geometry builder (`geometrySelectionOverlay.ts`) expanding quads/N-gons across all derived triangles, accessible `Clear <Kind>` & `Clear All` controls, modifier guide, and matching legend | `src/workspaces/developer/geometrySelectionOverlay.ts`, `geometryPicking.ts`, `Viewport3D.tsx`, `DraftMeshAssetsPanel.tsx`, `DeveloperWorkspace.tsx`, `DeveloperWorkspaceState.ts`, `App.tsx` | `tests/frontend/geometry_selection_overlays.test.ts` (4 tests / 3 suites) | **Accepted** |
| **ANAT-303D** | Connected 30-step Phase 2.4 closure E2E (`phase_2_4_geometry_selection.test.ts`), security/non-persistence/GPU/async audit, full regression gate, doc sync & Phase 2.5 handoff | `tests/e2e/phase_2_4_geometry_selection.test.ts`, `ANAT_303D_PHASE_2_4_VALIDATION.md` + 8 synced docs | `1/1` live 30-step closure E2E + full regression gate (`289` backend [3 skipped], `214` frontend, `19` E2E) | **Accepted** |

---

## 2. Connected 30-Step Selection Workflow Findings

Verified live against a fresh pure-Python backend subprocess with an isolated temporary `ANATOMIA_DATA_DIR` in `tests/e2e/phase_2_4_geometry_selection.test.ts`:

1. Discovered packaged `human` in `GET /api/models` (`origin: "packaged"`); recorded bit-for-bit `data/models/human/` directory SHA-256 and generated head mesh SHA-256.
2. Created an editable draft via `POST /api/models/human/drafts` and warmed its procedural `CompositionEngine` cache.
3. Imported a multi-polygon OBJ (`1` quad `f:0` + `1` shared-vertex triangle `f:1` + `1` occluded back triangle `f:2` behind the quad) via `importDraftMeshAsset()`.
4. Verified deterministic immutable `asset_sha256_<24hex>` identity, `bindingStatus: "unbound"`, `modelRevision` advance, and invariant `geometryConfigRevision`.
5. Fetched authoritative `summaryOnly=true` topology summary (`8` vertices, `3` faces, `9` canonical perimeter edges, `4` derived triangles) and verified exact backend↔client canonical edge pair and `fan_ordered` provenance parity (`['f:0', 'f:0', 'f:1', 'f:2']`).
6. Loaded verified preview via `loadImportedMeshPreview()` and bound `GeometrySelectionScope` inside `DeveloperWorkspaceState`.
7. Verified `resolveGeometryPickingEligibility().enabled === true` in Developer imported preview and captured `networkCallCount` before selection operations.
8. Activated `vertex` tool, picked `v:0` (`vertices: 1`), and verified solid `'surface'` occlusion rejects occluded back vertex `v:5` while wireframe `'through'` mode allows selecting `v:5`.
9. Activated `edge` tool, verified internal quad fan diagonal `(0,2)` returns `miss`, picked canonical perimeter edge `e:0` (`edges: 1`), and verified `v:0` remained preserved.
10. Activated `face` tool, picked both derived triangles of quad `f:0` and confirmed both map identically to canonical `f:0`; added `f:1` with `Shift` (`'add'`), toggled with `Ctrl/Cmd` (`'toggle'`), removed `f:1` with `Alt` (`'remove'`), and verified orbit drags (`> 4px`) are suppressed.
11. Built `GeometrySelectionOverlayBundle`: verified `1` vertex point, `2` edge endpoints (perimeter-only), `2` triangles (`6` vertices) for quad `f:0`, independent `BufferAttribute` ownership, non-truncating `budget_exceeded` refusal when exceeding `maxOverlayFaceTriangles`, and idempotent `bundle.dispose()` leaving `previewA` intact.
12. Verified `clearDeveloperGeometrySelectionKind()` clears faces while preserving `v:0`/`e:0`, and `clearDeveloperGeometrySelection()` clears all kinds while preserving `scope`. Confirmed **zero network calls** and `isDirty === false` across every selection operation.
13. Switched `imported → procedural → imported`: confirmed picking disables and overlays hide in procedural preview without mutating selection.
14. Verified duplicate identical OBJ re-import (`noOp: true`) preserves existing `GeometrySelectionScope` and selections.
15. Imported a distinct second OBJ Asset B (`changed source bytes` → new `assetId`), switched scope to Asset B, and confirmed stale selections cleared and stale Asset A topology summaries could not resurrect Asset A selections; verified cross-draft lookup returns HTTP `404`.
16. Verified draft procedural generation hit `100%` warm cache (`cacheMisses: []`) with identical mesh SHA-256.
17. Closed draft, cold-restarted Python backend, reopened draft: verified selection reset to empty (`scope: null`, `0` selected), Asset A persisted with identical `assetId`/`contentSha256`/`topologySchemaVersion: "1.0"`/`counts`, zero `*selection*` files were written to disk, and packaged `human` files, procedural geometry, and Sculpt Mode state remained completely unchanged.

---

## 3. Canonical Selection Identity Contract (Authoritative for Phase 2.5)

Every selected source element is identified strictly by:

```text
(assetId, contentSha256, topologySchemaVersion, elementKind, elementId)
```

- `assetId`: `asset_sha256_<24hex>` derived from immutable raw OBJ bytes.
- `contentSha256`: 64-char lowercase SHA-256 digest of immutable OBJ bytes.
- `topologySchemaVersion`: `"1.0"` (`identityScope: "immutable_asset_content"`).
- `elementKind`: `"vertex"` | `"edge"` | `"face"`.
- `elementId`: zero-based canonical source ID (`v:<source_index>`, `e:<canonical_edge_index>`, `f:<source_polygon_index>`).
- **Strict Exclusions:** Derived render triangle indices (`counts.triangles`), GPU vertex/index buffer indices, negative/leading-zero/malformed IDs, and cross-asset/cross-hash/cross-schema references are strictly rejected by `parseGeometryElementId()` and `validateGeometryElementReference()`.

---

## 4. Picking, Modifier, Occlusion & Overlay Lifecycle Findings

- **Thresholds & Tie-Breaking (`geometryPicking.ts`):**
  - CSS-pixel thresholds (DPR- and world-scale-independent): `10px` vertex radius, `7px` edge distance, `4px` click-vs-drag threshold.
  - Deterministic tie-breaking: `(screenDistancePx, hitDistance, sourceIndex)` for vertices and edges (handling duplicate-position vertices deterministically); `(hitDistance, sourceIndex)` for faces (`THREE.DoubleSide` matching displayed imported surface).
  - Perspective-aware near/far view-space clipping and zero-length segment handling for canonical edges.
- **Modifier Semantics (`resolveSelectionModifierMode()`, precedence `Ctrl/Cmd > Alt > Shift > Plain`):**
  - Plain click replaces active kind (empty canvas clears active kind only); `Shift` adds; `Ctrl/Cmd` toggles; `Alt` removes (conflict-free with `OrbitControls`); modified empty-canvas clicks preserve selection; orbit drags (`> 4px`), wheel zoom, right/middle clicks, multi-touch, UI overlay clicks, out-of-canvas clicks, disabled tools, Partial Inspection Mode, and disposed/stale previews never change selection.
- **Occlusion Policy:**
  - Solid display modes (`Solid`, `Solid + Wireframe`): `'surface'` candidate-ray occlusion over `<= 64` sorted screen-threshold candidates against `shadedGeometry`.
  - Wireframe-only modes (`Wireframe`, `Wireframe + Vertices`): `'through'` selection allowing visible wireframe elements with deterministic depth/index tie-breaking.
- **Overlay Architecture & GPU Safety (`geometrySelectionOverlay.ts` & `Viewport3D.tsx`):**
  - Isolated `DeveloperImportedSelectionOverlay` group (`importedSelectionOverlayGroup`) + 6 dedicated disposable active/subtle materials (`selFaceActiveMat`, `selFaceSubtleMat`, `selEdgeActiveMat`, `selEdgeSubtleMat`, `selVertexActiveMat`, `selVertexSubtleMat`), depth-tested (`depthTest: true, depthWrite: false`) with face `polygonOffset: -2/-2`.
  - Strictly overlay-owned `Float32Array` buffers: disposing overlays on selection change, preview/asset/model switch, draft close/reopen, WebGL context loss, or unmount never disposes or mutates shared imported, procedural, or Sculpt GPU buffers.
  - Explicit non-truncating budgets (`25,000` verts / `50,000` edges / `25,000` faces / `50,000` overlay face tris / `150,000` total overlay verts) return `status: 'budget_exceeded'`, `truncated: false`, zero geometries, and surface a UI notice.

---

## 5. Security, Non-Persistence & State/Async Isolation Findings

- **Strict In-Memory Non-Persistence:** Zero selection writes to `assets.yaml`, `anatomy.yaml`, `profiles.yaml`, `parameters.yaml`, draft snapshots, `localStorage`, `sessionStorage`, or `IndexedDB`; zero backend `/selection` endpoints; zero per-click network calls (`fetch` absent from all three selection/picking/overlay modules).
- **Revision, Cache & Dirty-State Invariance:** Selection, picking, modifier, clear, and overlay operations never change `isDirty`, `modelRevision`, `geometryConfigRevision`, or procedural `CompositionEngine` / `CompiledMetricGraph` caches, and preserve unsaved metadata/configuration edits, HTTP `409` recovery, camera pose, visualization mode, `activeComponentId`, and Sculpt Mode isolation.
- **Backend & Shell Security Audit:** `86` Python files verified with zero external dependencies (`yaml`/`numpy`/`pytest`), zero runtime `eval()`/`exec()`, intact cross-draft `404` isolation, Electron `contextIsolation: true` / `nodeIntegration: false` / `sandbox: true`, and `vite.config.ts` `base: './'`.
- **Defects Found During ANAT-303D Audit:** None (`0` production defects discovered).

---

## 6. Automated Regression Gate vs. Manual Runtime Verification Matrix

### Automated Verified (Executed & Passing)
- **Backend unittest (`python -m unittest discover -s python_backend/tests -v`, solo):** `289` ran, `0` failed, `3` skipped (Windows symlink privilege skips); `test_exact_equivalence_all_11_baseline_cases` **OK** (`11/11` cases, `112/112` meshes SHA-256 unchanged; `baseline.json` SHA-256 `F9924669F4ED78F8165D2A415D2258517E7944A334DAAE2639BAE3ECF26F87F0`).
- **Frontend tests (`npm run test:frontend`):** `214` passed, `0` failed (`41` suites; includes `geometry_selection.test.ts` [10], `geometry_picking.test.ts` [8], and `geometry_selection_overlays.test.ts` [4]).
- **Live HTTP E2E tests (`npm run test:e2e`):** `19` passed, `0` failed (including `phase_2_4_geometry_selection.test.ts`).
- **Static & Build checks:** `python -m compileall -q python_backend`, `npm run lint` (`tsc --noEmit`), `npm run build` (`vite build`), and `node --check electron/main.cjs electron/preload.cjs electron/dev.mjs` all exited `0`.

### Manual Runtime Verification Matrix

| Manual Scenario | Exact Reproducible Steps | Status |
| :--- | :--- | :---: |
| **Interactive Vertex/Edge/Face Picking (`ANAT-303B`)** | Developer Mode → editable draft → import OBJ → **Preview Imported Mesh** → click **Vertices** / **Edges** / **Faces** in toolbar → click canvas elements and confirm canonical `v:`/`e:`/`f:` updates in Mesh Assets. | **Previously confirmed in browser (`ANAT-303B`); re-verify with `ANAT-303C` overlays** |
| **Selection Visual Overlays (`ANAT-303C`)** | Pick vertex (`v:*`), perimeter edge (`e:*`), and quad face (`f:*`); confirm cyan-sky active highlight renders crisply without z-fighting across `Solid`, `Wireframe`, `Wireframe + Vertices`, and `Solid + Wireframe`, and quad highlights both halves cleanly. | **NOT VERIFIED** |
| **Modifier Keys (`Shift` / `Ctrl-Cmd` / `Alt`) & Orbit Safety** | Use `Shift+click` (add), `Ctrl/Cmd+click` (toggle), `Alt+click` (remove), plain empty-canvas click (clear active only), modified empty-canvas click (preserve), left-drag orbit, right-drag / Shift-drag pan, and wheel zoom (confirm zero unwanted selection change). | **NOT VERIFIED** |
| **Solid vs. Wireframe Occlusion & Fit / Switch** | Compare clicking behind front faces in `Solid` vs. `Wireframe` mode; click **Fit Imported Mesh** and **Return to Procedural Preview** (confirm highlights hide without losing selection, then reappear when returning to Imported Preview). | **NOT VERIFIED** |
| **Asset/Model Switch, Close/Reopen & WebGL Context Recovery** | Switch imported assets, switch models, close & reopen draft (confirm selection clears cleanly); inspect DevTools GPU memory across repeated selections and WebGL context loss/restore. | **NOT VERIFIED** |
| **Electron Desktop Packaging** | Run `npm run electron:dev` / `npm run electron:pack` and confirm identical picking, overlay rendering, and OrbitControls feel. | **NOT VERIFIED** |

---

## 7. Remaining Risks & Limitations

- Live browser WebGL rendering of `ANAT-303C` overlays, visual contrast/z-fighting ergonomics across diverse GPUs/HiDPI displays, native pointer modifier ergonomics, and Electron desktop packaging are not exercised by headless CLI tests.
- Interactive picking and selection overlays are intentionally disabled in Partial Inspection Mode (`> 100k` vertices / `> 300k` edges / `> 200k` triangles) and paused with an explicit UI notice when selections exceed overlay safety budgets (`25k` verts / `50k` edges / `25k` faces / `50k` face tris / `150k` overlay verts).
- Box/lasso/marquee selection and persistent selection storage are intentionally excluded from Phase 2.4.

---

## 8. Readiness Recommendation for Phase 2.5 — Semantic Region Hierarchy

**RECOMMENDATION: CLOSE PHASE 2.4 (`ANAT-303A`–`ANAT-303D`) AND PROCEED TO PHASE 2.5 (SEMANTIC REGION HIERARCHY) WHEN AUTHORIZED.**

Phase 2.5 can build cleanly on the closed Phase 2.4 baseline with these verified contracts:
1. **Stable Region Membership Contract:** Persist semantic region memberships strictly as canonical source IDs `(assetId, contentSha256, topologySchemaVersion: "1.0", elementKind, elementId)` (`v:*` / `e:*` / `f:*`) read directly from `GeometrySelectionState` — never storing derived triangles or GPU buffer indices.
2. **Draft Transaction & Revision Integration:** Persist semantic region YAML definitions via `DraftService.update_draft_files()` tracked under `modelRevision` while leaving `geometryConfigRevision` and procedural caches untouched until Phase 2.6 binds parameters/deformers.
3. **Immutable Asset Reference Integrity:** Validate persisted region definitions against committed `assets.yaml` entries in `DraftValidationService` (`GET /api/models/{id}/validate`), rejecting missing/mismatched `assetId`, `contentSha256`, `topologySchemaVersion`, or out-of-range source element indices without silently remapping across modified meshes.
4. **Zero-Regression Isolation:** Keep all semantic region overlays and editors isolated within Developer Mode without altering Sculpt Mode, procedural generation, or the `11/11` (`112/112` meshes) geometry baseline.
