# ANAT-305D Phase 2.6 Validation & Closure Report

**Milestone:** `ANAT-305D` — Phase 2.6 Geometry Bindings Integration, Regression, Security, and Documentation Closure  
**Authoritative Roadmap Phase:** **Phase 2.6 — Geometry Bindings** (`ANAT-305A`, `ANAT-305B`, `ANAT-305C`, `ANAT-305D`)  
**Next Planned Phases:** **Phase 3.1 — Dynamic Parameters** · **Phase 3.2 — Deformation Operators** · **Phase 3.3 — Non-destructive Evaluation**  
**Validation Date:** `2026-12-31`  
**Closure Status:** **ACCEPTED** (All Automated Backend, Frontend, Connected 44-Step Live HTTP E2E, Security, Build & Geometry Regression Gates Passing; Interactive Live Browser / Electron DOM, WebGL & Pointer Checks Disclosed as **NOT VERIFIED**)

---

## 1. Phase 2.6 Milestone Acceptance Matrix

| Ticket ID | Capability | Key Implementation Files | Automated Verification Evidence | Status |
| :--- | :--- | :--- | :--- | :---: |
| **ANAT-305A** | Optional persistent `geometry_bindings.yaml` (`schemaVersion: "1.0"`), canonical `bindingId` & `v:`/`e:`/`f:` parser, cross-region overlap & exact-duplicate rejection, iterative resource budgets (`<= 2 MiB`, `<= 512` bindings, `<= 10,000`/binding, `<= 100,000` total refs, `<= 32` validated assets), confined SHA-256 blob verification & authoritative `inspect_obj_topology()` bounds (invocation-local cache), read-only dependency index & `409 region_referenced_by_bindings` guard, `DraftStorage`/cloning/validator/catalog isolation, and read-only `GET /api/models/{id}/geometry-bindings` | `python_backend/schemas/geometry_binding_schema.py`, `services/geometry_binding_service.py`, `models/draft_storage.py`, `schemas/model_schema.py`, `models/loader.py`, `services/draft_service.py`, `services/draft_transaction.py`, `services/draft_validator.py`, `api/router.py`, `docs/architecture/GEOMETRY_BINDINGS.md` | `test_geometry_binding_schema.py` (17 ran: 16 passed, 1 Windows symlink skip + cross-platform mocked symlink check); `tests/e2e/geometry_binding_schema_readonly.test.ts` (1/1) | **Accepted** |
| **ANAT-305B** | Revision-protected transactional backend binding management (`POST /geometry-bindings`, `PATCH /geometry-bindings/{bindingId}` [`replace`/`add`/`remove`], `DELETE /geometry-bindings/{bindingId}`, `POST /geometry-bindings/bulk` [`1..64` ops]) via `DraftService.update_draft_files()` (`invalidate_geometry_caches=False`, `validate_geometry=False`), immutable binding identity, `400 empty_binding_not_allowed` on empty/final removal, zero-snapshot no-ops, non-cascade deletion releasing region guards, `409 revision_conflict`, atomic I/O rollback, packaged `403 model_not_editable` guard, and non-human plugin compatibility | `python_backend/services/geometry_binding_mutations.py`, `services/draft_service.py`, `services/geometry_binding_service.py`, `api/router.py` | `test_geometry_binding_management.py` (6 suites covering all 28 scenarios); `tests/e2e/geometry_binding_management.test.ts` (1/1) | **Accepted** |
| **ANAT-305C** | 8th Developer Mode workspace destination (`bindings`: Overview, Mesh Assets, Components, Parameters, Configuration, Regions, Bindings, Validation), wired **Bindings** toolbar button (3 remaining planned tools disabled), typed binding client (`backendClient.ts`), pure selection-to-binding scope/preview/bounds validator & payload builders (`geometryBindings.ts`), accessible `GeometryBindingsPanel.tsx` with explicit Create/Add/Remove/Replace/Delete, inline confirmations, bounded ID display (`MAX_DISPLAYED_ELEMENT_IDS = 24`), region deletion-guard visibility, `409` recovery, deferred `isActive` GET loading, dirty-state isolation, zero selection persistence, and lightweight `App.tsx` revision sync | `src/api/backendClient.ts`, `src/workspaces/developer/geometryBindings.ts`, `GeometryBindingsPanel.tsx`, `DeveloperWorkspaceState.ts`, `draftLifecycle.ts`, `DeveloperToolbar.tsx`, `DeveloperWorkspace.tsx`, `src/App.tsx` | `tests/frontend/geometry_bindings_editor.test.ts` (10 suites covering all 17 areas); `tests/e2e/developer_geometry_bindings_editor.test.ts` (1/1) | **Accepted** |
| **ANAT-305D** | Connected 44-step Phase 2.6 closure E2E (`phase_2_6_geometry_bindings.test.ts`), identity/membership/bulk/dependency/UI/selection/security audit, full regression gate, closure report & Phase 3 readiness handoff | `tests/e2e/phase_2_6_geometry_bindings.test.ts`, `docs/project/ANAT_305D_PHASE_2_6_VALIDATION.md` + 11 synced docs | `1/1` live 44-step closure E2E + full regression gate (`344` backend [5 skipped], `234` frontend, `27` E2E) | **Accepted** |

---

## 2. Connected 44-Step Geometry Binding Workflow Findings

Verified live against a fresh pure-Python backend subprocess with an isolated temporary `ANATOMIA_DATA_DIR` in `tests/e2e/phase_2_6_geometry_bindings.test.ts`:

1. **Discovery, Draft Creation & Read-Only Protection (Steps 1–3):** Discovered packaged `human`, captured packaged & draft procedural baseline mesh SHA-256 digests, cloned an editable draft, and verified packaged `human` rejects binding creation with `403 model_not_editable`.
2. **Immutable OBJ Import, Authoritative Topology & Preview Selection (Steps 4–9):** Imported a quad + triangle OBJ (`5` verts, `6` canonical edges, `2` source faces [`1` quad + `1` tri], `3` derived `fan_ordered` triangles), verified content-derived `assetId = asset_sha256_<24hex>` and 64-hex `contentSha256`, fetched verified `/content` bytes, decoded the complete imported preview (`provenance.triangleToSourceFace = [0, 0, 1]`), established `GeometrySelectionScope`, selected source polygon `f:0`, and confirmed `buildGeometrySelectionOverlayBundle()` expands quad `f:0` to `2` rendered triangles.
3. **Semantic Region Hierarchy & Selection-to-Binding Persistence (Steps 10–15):** Created `right_hand -> index_finger -> nail`, validated selection eligibility via `validateSelectionForBindingAssignment()`, built and submitted `bind_nail_faces` (`201 Created`), verified committed `geometry_bindings.yaml` persistence on disk and zero mesh/binding keys in `semantic_regions.yaml`, and confirmed `f:0` targets the source polygon (rejecting derived triangle IDs `t:0` [`400`] and out-of-bounds `f:2` [`422`]).
4. **Membership Operations, No-Ops, Multi-Kind & Overlap Rules (Steps 16–25):** Verified `add` (`f:1` → sorted `['f:0', 'f:1']`), `remove` (`f:0` → `['f:1']`), `replace` (`['f:1', 'f:0']` → sorted `['f:0', 'f:1']`), zero-snapshot no-ops (`noOp: true`, unchanged `CURRENT` snapshot ID and `modelRevision`), client + server rejection of final-element removal (`400 empty_binding_not_allowed`, never auto-deleting), vertex (`bind_nail_verts`) and edge (`bind_nail_edges`) bindings, cross-region overlap allowance (`bind_finger_overlap_faces` on `index_finger`), and exact-duplicate record rejection (`400 duplicate_binding_record`).
5. **Dependencies, Bounded Atomic Bulk, Concurrency & Rollback (Steps 26–32):** Confirmed `409 region_referenced_by_bindings` blocks deleting bound leaf `nail`, verified `byRegion`/`byAsset`/`byBinding`/`summary` counts and `getRegionBindingDependencyStatus()`, executed a valid atomic bulk batch (single `CURRENT` snapshot advance), verified an all-no-op bulk batch (zero snapshot change), verified invalid bulk batch rollback (`422`, zero partial commit), verified stale `409 revision_conflict`, verified concurrent competing creates (`Promise.allSettled` → strictly `1` commit + `1` `409`, zero `.staging-*` leftovers), and verified injected `_atomic_replace_path` `OSError` rollback (`500 internal_error`, zero host path leakage, `CURRENT` snapshot intact, zero `.staging-*` leftovers).
6. **Revision, Cache, Asset, Selection & Overlay Invariance (Steps 33–36):** Confirmed `geometryConfigRevision` stayed identical across all mutations, procedural `POST /generate` returned `100%` warm cache hit (`cacheMisses: []`) with byte-identical head mesh SHA-256, verified `/content` bytes stayed bit-for-bit unchanged, and `GeometrySelectionState` plus overlay bundle stayed completely untouched by binding commits.
7. **Guard Release, Close/Reopen, Cold Restart & Sculpt Isolation (Steps 37–44):** Explicitly deleted all 3 `nail` bindings (zero cascade), verified `nail` became deletable and deleted cleanly, ran `closeDeveloperDraft()` → `reopenDeveloperDraft()`, cold-restarted the backend subprocess, confirmed persistent binding IDs, canonical source topology tuples, `modelRevision`, and `validateModelDraft()` (`status: "valid"`), verified zero geometry regeneration, bit-for-bit `data/models/human/` invariance, and Sculpt Mode catalog/geometry isolation.

---

## 3. Binding Identity & Source Topology Contract (Phase 3 Handoff)

Phase 3 (**Phase 3.1 Dynamic Parameters**, **Phase 3.2 Deformation Operators**, **Phase 3.3 Non-destructive Evaluation**) consumes persistent geometry bindings through the stable, immutable identity contract:

```text
Persistent Region:  (modelId, regionId)                                      [semantic_regions.yaml, schemaVersion "1.0"]
Persistent Binding: (bindingId, regionId, assetId, contentSha256,
                     topologySchemaVersion: "1.0", elementKind, elementIds)  [geometry_bindings.yaml, schemaVersion "1.0"]
Source Element:     (assetId, contentSha256, topologySchemaVersion: "1.0",
                     elementKind ∈ {vertex, edge, face}, elementId ∈ {v:idx, e:idx, f:idx})
```

- **Immutability:** `bindingId` (`^[a-z][a-z0-9_]{0,63}$`, reserved IDs rejected, never auto-generated), `regionId`, `assetId`, `contentSha256`, `topologySchemaVersion`, and `elementKind` are immutable after creation.
- **Authoritative Source Topology Only:** Never stores GPU buffer indices, derived `fan_ordered` render triangle indices, vertex coordinates, deformers, or external file paths. Source polygon face `f:<idx>` maps to its derived triangles strictly via `provenance.triangleToSourceFace`; no implicit remapping occurs across modified OBJ assets.
- **Persistence Separation:** Session-local `GeometrySelectionState` remains strictly in memory and is never auto-persisted into YAML, snapshots, `localStorage`, or `IndexedDB`.

---

## 4. Membership, Bulk, Dependency & Isolation Audit Findings

- **Membership Semantics (`ANAT-305B` / `ANAT-305C`):**
  - `add` existing → `noOp: true` (zero snapshots); `remove` absent valid in-bounds ID → `noOp: true` (zero snapshots); `replace` identical set → `noOp: true` (zero snapshots).
  - `replace []` or `remove` clearing final element → `400 empty_binding_not_allowed` (never auto-deletes).
  - Wrong-kind, malformed, duplicate intra-binding, or out-of-bounds IDs rejected deterministically; immutable identity fields rejected on `PATCH`.
  - No automatic binding creation from viewport picking and no automatic binding deletion.
- **Bulk Transactions:** Bounded to `1..64` operations (`MAX_BULK_BINDING_OPERATIONS = 64`) and `<= 100,000` cumulative incoming element refs; rejects duplicate target `bindingId`s in a single batch (`400 invalid_bulk_operation`); executes all-or-nothing in a single `DraftService.update_draft_files()` snapshot (zero snapshots on all-no-op batch) with immediate dependency index refresh.
- **Dependency & Deletion Safety:** Read-only `byRegion`, `byAsset`, `byBinding`, and `summary` index stays synchronized across all mutations; `DELETE /semantic-regions/{regionId}` enforces `409 region_referenced_by_bindings` while bound and succeeds immediately once the final binding targeting that region is deleted; unrelated regions remain unaffected; `ParameterDependencyService` remains cleanly unchanged; asset deletion remains intentionally unimplemented.
- **Developer Mode UI & Isolation:** Eight WAI-ARIA workspaces (`Overview`, `Mesh Assets`, `Components`, `Parameters`, `Configuration`, `Regions`, `Bindings`, `Validation`), wired **Bindings** toolbar button (leaving `Regions`, `Parameters`, `Deformers` disabled), diagnostic jump routing (`geometry_bindings` → `developer-geometry-bindings-panel`), explicit Create/Add/Remove/Replace/Delete with inline confirmations for Replace & Delete, bounded element-ID display (`MAX_DISPLAYED_ELEMENT_IDS = 24`), read-only protection for packaged/published/deprecated/broken models, dirty-state isolation (picking never marks draft dirty), `409` pending-intent preservation + explicit **Reload Latest** before retry, deferred `isActive` GET loading with abort-on-hide & success-only cache keys, duplicate-submission prevention, and complete preservation of `GeometrySelectionState`, selection overlays, imported/procedural previews, camera pose, active component, visualization mode, and Sculpt Mode.

---

## 5. Security & Recovery Audit Findings

- **Pure Python Stdlib & Safe Evaluation:** AST-verified **95 Python files** under `python_backend/` with **zero external imports** and **zero `eval()`/`exec()` calls**.
- **No Sensitive Leakage:** Zero raw YAML or raw mesh-byte logging in binding modules; error responses across `400`/`403`/`404`/`409`/`422`/`500` sanitize filesystem paths (`tempDataDir` verified absent in `500` rollback output).
- **Confinement & Fail-Closed Integrity:** Cross-draft asset references rejected (`missing_asset_reference`), symlinked/escaping `geometry_bindings.yaml` and asset blobs rejected (`PathEscapeError`), tampered or missing committed blobs fail closed with `500 asset_integrity_error`, corrupt `geometry_bindings.yaml` isolates only the affected draft in catalog `errors` (`recoveryCode: "invalid_geometry_bindings"`) and `GET /validate` (`autoRepaired: false`), and recovery never silently repairs bindings.
- **Frontend & Electron Boundaries:** Zero `localStorage`/`sessionStorage`/`IndexedDB`/`dangerouslySetInnerHTML`/`innerHTML` in binding modules; Electron security flags intact (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` in `electron/main.cjs`); `vite.config.ts` retains `base: './'`.
- **Non-Human Plugin Compatibility:** Verified against synthetic non-human plugins in both `test_geometry_binding_schema.py::test_14` and `test_geometry_binding_management.py::test_06`.
- **Defects Found During ANAT-305D Audit:** None (`0` production defects discovered).

---

## 6. Automated Regression Gate Results

| Verification Check | Command | Exact Result |
| :--- | :--- | :--- |
| **Python backend suite (solo)** | `python -m unittest discover -s python_backend/tests -v` | **344 ran, 339 passed, 5 skipped** (Windows unprivileged symlink skips), **0 failed** |
| **Geometry baseline regression** | Included in backend suite + SHA-256 check | **11/11 baseline cases, 112/112 meshes SHA-256 identical**; `baseline.json` SHA-256 `F9924669F4ED78F8165D2A415D2258517E7944A334DAAE2639BAE3ECF26F87F0` |
| **Frontend suite** | `npm run test:frontend` | **234 passed, 0 failed, 0 skipped** (43 suites) |
| **Live HTTP E2E suite** | `npm run test:e2e` | **27 passed, 0 failed, 0 skipped** (5 suites, incl. 44-step `phase_2_6_geometry_bindings.test.ts`) |
| **Python syntax / compileall** | `python -m compileall -q python_backend` | **Passed** (exit 0) |
| **Electron syntax checks** | `node --check electron/{main.cjs,preload.cjs,dev.mjs}` | **Passed** (exit 0) |
| **TypeScript check** | `npm run lint` (`tsc --noEmit`) | **Passed** (exit 0) |
| **Production bundle** | `npm run build` (`vite build`, `base: './'`) | **Passed** (exit 0) |

---

## 7. Manual Runtime Verification Matrix

Headless Node SSR and live HTTP E2E suites do **not** verify live browser/Electron WebGL rendering, native pointer hit-testing, or keyboard focus ring traversal. The following interactive checks are honestly reported as **NOT VERIFIED** until executed manually in a live browser or Electron window:

| Manual Check | Status | Exact Steps to Verify |
| :--- | :---: | :--- |
| Select face & create binding | **NOT VERIFIED** | Launch app (`npm run dev` or `npm run electron:dev`) → Developer Mode → Create Draft → **Mesh Assets** (import quad+tri OBJ & click **Preview Imported Mesh**) → **Regions** (create `right_hand` → `index_finger` → `nail`) → toolbar **Faces** → click quad face in 3D canvas → open **Bindings** (tab or toolbar **Bindings** button) → choose `nail` + `Face` → enter `bind_nail_faces` → click **Create Binding**. |
| Select vertices/edges & create bindings | **NOT VERIFIED** | Switch toolbar to **Vertices** / **Edges** → pick canonical vertices/edges (with Shift/Ctrl-Cmd/Alt modifiers) → create `bind_nail_verts` and `bind_nail_edges` in **Bindings** and verify bounded canonical ID chips. |
| Add / Remove / Replace membership | **NOT VERIFIED** | Select `bind_nail_faces` → pick another face → click **Add Selected**, then **Remove Selected** (verify removing final face is blocked with `Delete Binding` guidance), then **Replace With Selection** and confirm inline dialog. |
| Delete binding & verify region guard | **NOT VERIFIED** | Confirm `nail` shows `Bound (... region deletion blocked)` in **Bindings** and cannot be deleted in **Regions** → delete all `nail` bindings via inline **Delete Binding** confirmation → return to **Regions** and verify `nail` deletes cleanly. |
| Workspace switching & `409` recovery | **NOT VERIFIED** | Type a pending `bindingId` without submitting → switch between **Overview**, **Mesh Assets**, **Regions**, and **Bindings** → verify pending input & selection survive; trigger a concurrent revision update from a second tab → verify `409` banner preserves pending intent and requires **Reload Latest** before retry. |
| Camera / orbit / overlay preservation | **NOT VERIFIED** | Orbit and zoom the imported OBJ preview with an active selection overlay → create/update/delete a binding → verify camera pose, orbit controls, imported preview, and selection overlay stay untouched. |
| Keyboard, focus & responsive layout (`320px`–`1440px`) | **NOT VERIFIED** | Navigate all 8 workspace tabs with `Arrow`/`Home`/`End` and `Tab` through **Bindings** controls; resize viewport across narrow/wide widths and confirm no horizontal overflow or clipped buttons. |
| Electron desktop runtime | **NOT VERIFIED** | Run `npm run electron:dev` → repeat face-binding creation, cold app restart, and reopen draft → verify persisted bindings and intact Electron IPC/sandbox behavior. |

---

## 8. Remaining Risks & Phase 3 Readiness Recommendation

- **Remaining Risks / Limitations:**
  - Live interactive browser/Electron DOM, pointer picking, WebGL overlay, and keyboard focus behaviors remain **NOT VERIFIED** in headless runs (manual matrix above).
  - Unprivileged Windows symlink tests remain skipped by OS policy (verified cross-platform via mocked `Path.is_symlink` in `test_geometry_binding_schema.py::test_12b` and enforced at runtime by `_safe_child_file(..., reject_symlinks=True)`).
  - No viewport region-mesh highlighting, automatic binding proposals, bulk UI form (bulk API client, validator & live E2E are implemented), asset deletion/GC, or automatic topology remapping across modified OBJ assets (all intentionally out of scope for Phase 2.6).
  - No `.git` repository tracking in the workspace.
- **Phase 3 Readiness Recommendation:** **READY TO PROCEED TO PHASE 3 (Phase 3.1 Dynamic Parameters → Phase 3.2 Deformation Operators → Phase 3.3 Non-destructive Evaluation).** Phase 2.6 (**Geometry Bindings**) is formally closed with verified immutable `(modelId, regionId) ↔ (assetId, contentSha256, topologySchemaVersion: "1.0", elementKind, elementIds[])` persistence, atomic transactions, dependency guards, Developer Mode authoring integration, and zero regression to procedural geometry (`11/11` baseline cases / `112/112` meshes SHA-256 unchanged) or Sculpt Mode.
