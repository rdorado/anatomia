# Draft Model Storage, Lifecycle, Creation, Metadata, Transactions & Parameter Authoring (ANAT-221 / ANAT-222 / ANAT-222B / ANAT-223 / ANAT-224A / ANAT-224B / ANAT-224C / ANAT-224D.1 / ANAT-224D.2 / ANAT-224D.3A / ANAT-224D.3B)

This document describes the **implemented** user-writable model draft storage, identity contract, lifecycle boundaries, catalog integration, filesystem security model (ANAT-221), draft creation from existing models (ANAT-222 / ANAT-222B), draft metadata editing (ANAT-223), model-wide revision tracking & transactional multi-file updates (ANAT-224A), existing parameter definition editing (ANAT-224B), backend & UI parameter creation with unbound parameter semantics (ANAT-224C.1 / ANAT-224C.3 / ANAT-224C.4), read-only parameter dependency analysis (ANAT-224D.1), safe deletion of unbound parameters (ANAT-224D.2), parameter deprecation schema & lifecycle validation (ANAT-224D.3A), and backend parameter lifecycle API (ANAT-224D.3B).

> **Architectural Rule:** Packaged models under `data/models/` (such as `data/models/human/`) are strictly read-only. Editing workflows always clone into an independent user draft inside `ANATOMIA_DATA_DIR/models/drafts/` rather than mutating packaged or source definitions.

---

## 1. Draft Storage Structure

User-created model drafts are stored strictly inside `ANATOMIA_DATA_DIR` alongside user presets, completely isolated from packaged application assets:

```text
ANATOMIA_DATA_DIR/
  presets.json
  models/
    drafts/
      <draft_id>/
        manifest.yaml          # Required: standard manifest + draft metadata
        parameters.yaml        # Required: categories and typed parameter definitions
        anatomy.yaml           # Optional per model family (validated derived metrics)
        profiles.yaml          # Optional per model family
        materials.yaml         # Optional per model family
        components/            # Required: component descriptors referenced by manifest.yaml
          *.yaml
        presets/               # Optional: sparse model presets
          *.yaml
```

- Managed by `DraftStorage` in `python_backend/models/draft_storage.py`.
- `build_default_router(data_dir, models_dir)` initializes `<ANATOMIA_DATA_DIR>/models/drafts/` on startup and binds `DraftStorage` into `ModelLoader`.
- No database is used; drafts reuse the exact YAML 1.2 subset format and schema validators already used by packaged models.
- No assumptions are hardcoded about human anatomy: any registered `ModelFamilyPlugin` and its `ComponentPlugin`s can back a user-defined draft.

---

## 2. Draft Identity & Metadata

Every user-defined draft must declare the following validated metadata inside `manifest.yaml`:

| YAML Field | JSON Field | Requirement |
| :--- | :--- | :--- |
| `draft_id` | `draftId` | Required safe identifier matching the draft directory name (`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`) |
| `model_id` | `modelId` | Required safe model identifier (must not collide with packaged models or other drafts) |
| `model_version` | `modelVersion` | Required semantic version (`<major>.<minor>.<patch>` with optional pre-release/build suffix) |
| `schema_version` | `schemaVersion` | Required non-empty schema version string (e.g. `"1.0"`) |
| `status` | `status` | Must explicitly be `"draft"` |
| `label` (or `name`) | `name` / `label` | Required non-empty display name (`1–80` characters, no control chars or line breaks) |
| `description` | `description` | Optional human-readable description (`0–500` characters, multiline allowed, no unsupported control chars; defaults to `""`) |
| `tags` | `tags` | Optional list of unique tag strings (up to `12` tags, `1–32` chars each, `^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$`, case-insensitive uniqueness; defaults to `[]`) |
| `family` | `family` | Optional family grouping (defaults to `model_id`) |
| `plugin` | `plugin` | Required trusted family plugin identifier |
| `created_at` | `createdAt` | Required timezone-aware ISO-8601 timestamp (e.g. `"2026-12-28T10:00:00Z"`) |
| `updated_at` | `updatedAt` | Required timezone-aware ISO-8601 timestamp (updated automatically on successful metadata save) |
| `origin` | `origin` | Optional in YAML; if present must be `"user-defined"` (always emitted as `"user-defined"` in JSON) |
| `derived_from` | `derivedFrom` | Optional informational provenance mapping (`model_id`, `model_version`, `origin`, optional `draft_id`); zero runtime dependency on the source model |
| `source_model_id` / `source_*` | `sourceModelId` / `source*` | Backwards-compatible flat provenance fields emitted alongside `derivedFrom` (loader accepts either `derived_from` or flat `source_*`) |

Packaged models under `data/models/` are not required to declare `draft_id`, `created_at`, `updated_at`, `origin`, or `derived_from` provenance fields; they automatically carry `origin: "packaged"` and default to `status: "published"` when `status` is omitted.

---

## 3. Model Lifecycle

ANAT-221 reuses the existing lifecycle statuses without introducing new ones:

- **`published`**: Eligible for Sculpt Mode (when `available: true` and Sculpt-supported) and inspectable in Developer Mode. Packaged models remain unchanged.
- **`draft`**: Discoverable and inspectable in Developer Mode; **strictly excluded from Sculpt Mode** (`?publishedOnly=true` and `ModelSelector` / `selectSculptModel()`). Drafts stored under `models/drafts/` must explicitly declare `status: draft` and can never become `published` automatically.
- **`deprecated`**: Remains inspectable in Developer Mode and excluded from Sculpt Mode.

Publishing transitions are **not implemented** in ANAT-221.

---

## 4. Discovery & Catalog Integration

Single unified discovery flow through `ModelLoader` → `ModelService` → `/api/models`:

1. `ModelLoader.discover_entries()` scans **packaged models first** (`data/models/`), followed by **user-defined drafts** (`ANATOMIA_DATA_DIR/models/drafts/`).
2. `ModelService.list_catalog(status, published_only)` validates each candidate entry with `ModelLoader.load_entry()` and `PluginRegistry`, emitting:
   - `models[]`: valid `ModelSummary` entries including `origin` (`"packaged"` or `"user-defined"`), `status`, `available: true`, `components`, `capabilities`, plus `draftId`, `createdAt`, `updatedAt` for drafts.
   - `errors[]`: isolated `ModelCatalogError` entries with `origin` and structured `code` (`invalid_model`, `plugin_unavailable`, `duplicate_model_id`, `storage_error`).
3. **Precedence & Duplicate Handling:** Because packaged models are discovered and resolved first, a user draft declaring `model_id: human` cannot shadow or replace packaged `human`—packaged `human` remains intact and the colliding draft is isolated as `duplicate_model_id`. Duplicate `model_id` values across multiple drafts isolate the later duplicate similarly.
4. **Developer Inspection:** `GET /api/models/{id}` resolves packaged models first, then drafts by `draft_id` or declared `model_id`. The existing read-only `ModelInspector` in Developer Mode displays `origin: "user-defined"` (`User-defined`), `status: "draft"`, components, parameter categories, and capabilities without UI changes.

---

## 5. Draft Validation

Drafts reuse the existing validation stack (`yaml_loader.py`, `parameter_schema.py`, `model_schema.py`, `expressions.py`, `PluginRegistry`) with zero duplicated schema rules:

- Required files: `manifest.yaml`, `parameters.yaml`, and all component files declared in `components`.
- Manifest fields: `schema_version`, `model_id`, `model_version`, `plugin`, `draft_id` (matching directory name), `status: "draft"`, `label`, `created_at`, `updated_at`, `origin` (cannot spoof `"packaged"`), `resolutions`, `modes`.
- Component dependency graph, attachment compatibility, `affectsComponents` references, and AST-safe derived metric expressions (`derivedHeadMetrics`, `derivedBodyMetrics`).
- Family and component plugin registration checks via `PluginRegistry`.

Invalid, corrupt, or incomplete drafts are **never silently repaired** and never crash discovery; each produces an actionable error entry in `errors[]` (or HTTP `422` on direct detail fetch).

---

## 6. Filesystem Security & Safe Primitives

`python_backend/models/draft_storage.py` and `python_backend/models/loader.py` enforce:

- **Strict identifier validation:** `validate_safe_identifier()` enforces `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$` and blocks path separators, `..`, NUL bytes, leading dots/hyphens, whitespace, and Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`).
- **Path confinement:** `assert_path_within_root()` resolves paths and enforces strict child containment inside `drafts_dir` (for draft directories) and `model_dir` (for all manifest/component/parameter/preset files), rejecting `..` traversal and absolute paths.
- **Symlink rejection:** Any symbolic link at `models/`, `models/drafts/`, a draft directory, `manifest.yaml`, `parameters.yaml`, component files, optional YAML files, or `presets/` is rejected immediately without following the target. `_dir_signature()` walks with `followlinks=False` and skips symlinks.
- **Packaged model write protection:** `DraftStorage` refuses initialization if `drafts_dir` overlaps `packaged_models_dir`, and `write_text_atomic()` / `stage_draft_directory()` refuse any path outside `drafts_dir`.
- **Atomic writes & hidden staging:** `write_text_atomic()` writes to a sibling hidden `.tmp` file, calls `fsync()`, and atomically `os.replace()`s. `stage_draft_directory()` builds new drafts inside hidden `.staging-<id>-<uuid>.tmp` folders (ignored by discovery) and cleans up on failure so partial drafts never appear as valid models.
- **Permission resilience:** `PermissionError` and `OSError` on individual drafts or the drafts root are isolated as catalog errors (`invalid_model` / `storage_error`) or HTTP `403` on direct access, keeping packaged models accessible.

---

## 7. Creating a Draft from an Existing Model (ANAT-222 / ANAT-222B)

`DraftService` (`python_backend/services/draft_service.py`) implements cloning from either a packaged model or an existing user-defined draft via `POST /api/models/{model_id}/drafts`:

1. **Source Validation:** Loads the source model fresh through `ModelLoader`, verifies family and component plugin availability through `PluginRegistry`, and verifies strict path/symlink confinement of the source directory.
2. **Unique Identity Allocation:** Sanitizes the user-supplied display name (`1–80` characters, no control characters) into a safe base slug and allocates globally unique `draft_id` and `model_id` values checked case-insensitively against all packaged directories, existing draft directories (including unreadable/invalid entries), and declared model IDs. Explicit colliding identifiers return HTTP `409 Conflict`.
3. **Adaptive Selective Copy:** Copies only required model definition files for the source model family (`manifest.yaml`, `parameters.yaml`, declared component `.yaml` files at any relative path, optional `anatomy.yaml`/`profiles.yaml`/`materials.yaml` when present, and valid `presets/*.yaml` when present). Temporary, hidden, symlinked, or unrelated files are never copied, and geometry plugins/algorithms are never duplicated.
4. **Metadata, Provenance & Reference Updates:** Rewrites `manifest.yaml` (using pure-Python `dump_yaml`) with `status: draft`, `origin: user-defined`, new `draft_id`/`model_id`, preserved source semantic version (`model_version`), user display name (`label`), `created_at`/`updated_at`, and structured informational `derived_from` (`model_id`, `model_version`, `origin`, plus `draft_id` when cloned from another draft) with zero runtime dependency so removing the source draft later leaves the derived draft usable. Updates copied preset files' `model_id` and `model_version` to reference the new draft.
5. **Pre-Commit Validation, Atomic Staging & Sanitized Errors:** Stages all files inside `DraftStorage.stage_draft_directory()` (hidden `.staging-<draft_id>-<uuid>.tmp`), validates the complete staged draft via `load_model_definition()` + `PluginRegistry`, and atomically renames into `models/drafts/<draft_id>/`. Any failure rolls back the staging folder automatically without affecting source models or existing drafts, and `APIRouter` strips internal filesystem paths and stack traces from all API error responses.
6. **Developer Mode Workflow & Viewport Continuity:** `DeveloperWorkspace` enables **Create Draft** strictly for valid, available source models, opens the accessible `CreateDraftModal` name dialog with duplicate-submission protection, refreshes the model catalog after creation, selects the new draft via `selectCreatedDraftInDeveloper()` preserving compatible component visibility, `activeComponentId`, visualization mode, and Developer camera pose (reconciling safely if component structure or bounds differ), and keeps Sculpt Mode selection and customizations untouched.

---

## 8. Editing Draft Metadata & Optimistic Concurrency (ANAT-223)

`DraftService.update_draft_metadata()` (`python_backend/services/draft_service.py`) exposes `PATCH /api/models/{model_id}/metadata` for editing descriptive metadata on user-defined drafts with optimistic concurrency protection:

1. **Read-Only Protection:** Packaged, published, and deprecated models are rejected server-side with HTTP `403 Forbidden`; only drafts under `ANATOMIA_DATA_DIR/models/drafts/` with `origin: "user-defined"` and `status: "draft"` can be modified.
2. **Strict Immutable Field Enforcement:** Only `name` (`label`), `description`, `tags`, and the concurrency token `expectedRevision` are allow-listed. Any attempt to modify immutable fields (`draft_id`, `model_id`, `model_version`, `schema_version`, `plugin`, `status`, `origin`, `derived_from`, `created_at`, `updated_at`, `components`, `parameters`, `anatomy`, `capabilities`, etc.) or unknown keys is rejected with HTTP `400 Bad Request`. Only `updated_at` advances automatically on a successful save.
3. **Revision Tokens & Required `expectedRevision`:** `load_model_definition()` computes a deterministic content revision token (`"sha256:<64-hex>"` via `compute_manifest_revision()`) from `manifest.yaml` bytes and exposes it as `revision` across `GET /api/models`, `GET /api/models/{id}`, `POST /api/models/{id}/drafts`, and `PATCH /api/models/{id}/metadata`. Every `PATCH` save requires a valid `expectedRevision` (`400 Bad Request` with `fieldErrors.expectedRevision` if missing or malformed).
4. **Atomic Verification, Per-Draft Locking & HTTP `409 Conflict`:** `DraftService.update_draft_metadata()` serializes revision verification and writing inside both an in-process thread lock and an exclusive per-draft advisory file lock (`DraftStorage.draft_lock()`, stored at `ANATOMIA_DATA_DIR/models/.locks/<draft_id>.lock` strictly outside `models/drafts/`). Inside the lock it reads live `manifest.yaml` bytes, compares `expectedRevision` in constant time (`hmac.compare_digest`), and rejects stale or concurrent competing writes with HTTP `409 Conflict` (`{ error, code: "revision_conflict", currentRevision, currentMetadata }`) without overwriting the winning save. Same-second identical saves advance `updated_at` by 1 microsecond so every successful write yields a fresh `revision`.
5. **Consistent Frontend & Backend Validation:** `python_backend/models/draft_storage.py` and `src/workspaces/developer/draftMetadata.ts` share identical rules for display name (`1–80` chars), description (`0–500` chars), and tags (up to `12` unique tags, `1–32` chars each, safe character set), returning structured `fieldErrors` on invalid input.
6. **Atomic Persistence & Rollback:** Confines `manifest.yaml` strictly inside `drafts_dir/<draft_id>/` (rejecting symlinks), round-trip verifies serialized YAML before writing, persists via `DraftStorage.write_text_atomic()`, re-validates the complete reloaded draft via `load_model_definition()` + `PluginRegistry`, and rolls back `manifest.yaml` atomically while holding the lock if validation fails. Non-manifest files (parameters, anatomy, components, presets) are never modified.
7. **Developer Mode UI & Conflict Recovery:** `DraftMetadataEditor` (`src/workspaces/developer/DraftMetadataEditor.tsx`) renders editable Display Name, Description, and Tags fields with inline validation errors, Save/Discard controls, `expectedRevision` tracking, unsaved change tracking (`DeveloperWorkspaceState.isDirty`), duplicate-submission prevention, and success/error feedback strictly for user-defined drafts, while packaged/published models show a read-only protection notice and `ModelInspector` remains strictly read-only. On HTTP `409` (`revision_conflict`), the editor preserves the user's unsaved local edits, displays the latest saved server metadata, and offers explicit **Reload latest** and **Overwrite with my edits** (retrying against `currentRevision`) recovery actions without triggering 3D regeneration, moving the Developer camera, or affecting Sculpt Mode.

---

## 9. Model-Wide Revision Tracking & Transactional Multi-File Updates (ANAT-224A)

ANAT-224A extends ANAT-223's single-file manifest protection to the entire model definition without exposing generic arbitrary-file-write HTTP endpoints:

### 9.1 `manifestRevision` vs `modelRevision`

- **`manifestRevision`** (`revision` kept as backwards-compatible alias): `"sha256:<64-hex>"` over the raw bytes of `manifest.yaml` (used by ANAT-223 `PATCH /api/models/{id}/metadata`).
- **`modelRevision`**: deterministic `"sha256:<64-hex>"` computed by `compute_model_revision()` (`python_backend/models/draft_storage.py`) across all tracked model-definition files sorted by normalized POSIX relative path, using length-prefixed path and raw-byte framing (`path_len + path + byte_len + raw_bytes`) so path/content boundaries are unambiguous across platforms.
- **Included files (`collect_tracked_model_files()`):** `manifest.yaml`, `parameters.yaml`, `anatomy.yaml`, `profiles.yaml`, `materials.yaml`, all component `.yaml` files and extra manifest-declared definition files (`components`, `files`, `definition_files`, `extra_files`, `data_files`), plus `presets/*.yaml`.
- **Excluded files:** temporary/staging files (`*.tmp`, `*.bak`, `*.swp`, `.staging-*`), hidden files/directories, lock files (`.locks/`, `*.lock`), cache directories (`__pycache__`), generated geometry, unrelated files, and external user presets (`ANATOMIA_DATA_DIR/presets.json`). Symlinks anywhere inside the tracked tree are rejected immediately without following targets.

### 9.2 Immutable Versioned Snapshots & `CURRENT` Pointer

To achieve cross-platform atomic multi-file commits (POSIX and Windows) without partial-update visibility gaps, `DraftStorage` supports both legacy flat draft layouts (`<draft_id>/manifest.yaml`, used by freshly created drafts for ANAT-221–223 compatibility) and versioned snapshot layouts (`commit_draft_snapshot()`):

```text
ANATOMIA_DATA_DIR/models/drafts/<draft_id>/
  CURRENT                       # Atomic JSON pointer: {"schemaVersion": "1.0", "snapshotId": "<snap_id>", "committedAt": "..."}
  revisions/
    <snap_id>/                  # Immutable validated snapshot of all tracked YAML files
      manifest.yaml
      parameters.yaml
      ...
```

- `resolve_draft_content_dir(draft_root)` transparently resolves `revisions/<snapshotId>/` when `CURRENT` is present, or `draft_root` for legacy flat drafts.
- **Commit protocol:** build a complete candidate snapshot in `revisions/.staging-<snap_id>-<uuid>.tmp` → reject symlinks → validate the full candidate via `load_model_definition()` + `PluginRegistry` → atomically promote into `revisions/<snap_id>/` via `os.replace()` → atomically flip `CURRENT` via `write_text_atomic()` + best-effort directory `fsync()` → best-effort cleanup of superseded snapshots and legacy flat root files. Once a draft becomes versioned, `update_draft_metadata()` also commits via `commit_draft_snapshot()` so snapshots stay strictly immutable.
- **Rollback & crash recovery:** any validation or I/O failure prior to flipping `CURRENT` deletes only the staging directory, leaving `CURRENT` and the prior snapshot untouched. `DraftStorage.recover_draft(draft_id)` cleans up orphaned `.staging-*` directories and unreferenced `revisions/*` directories under the per-draft lock.
- **Lock-free reader consistency:** `ModelLoader.load()` and `ModelLoader.load_entry()` perform a bounded 3-attempt optimistic retry when `CURRENT` advances mid-read so concurrent readers never observe torn multi-file state or transient `ModelNotFoundError` during post-commit cleanup.

### 9.3 Transactional Service API (`DraftService.update_draft_files()`)

Implemented in `python_backend/services/draft_transaction.py` and exposed on `DraftService`:

- **Unified lock ordering:** acquires `DraftService._lock` followed by `DraftStorage.draft_lock(draft_id)` (POSIX `fcntl.flock` / Windows `msvcrt.locking` on `ANATOMIA_DATA_DIR/models/.locks/<draft_id>.lock`) across both `update_draft_metadata()` and `update_draft_files()`.
- **Optimistic concurrency:** verifies `expected_revision` (constant-time `hmac.compare_digest`) against the live on-disk `modelRevision` inside the lock. Stale or competing commits raise `RevisionConflictError` carrying `current_revision`, `current_manifest_revision`, `current_model_revision`, and `current_metadata` (mapped to HTTP `409 Conflict` by `APIRouter`).
- **Path allow-list & manifest guards:** `validate_draft_relative_path()` permits only `.yaml` model-definition files inside the draft (blocking traversal, absolute paths, backslashes, NUL/control chars, hidden/staging/lock paths, `CURRENT`, `revisions/`, Windows reserved names, and non-`.yaml` files). Immutable manifest identity/lifecycle fields (`draft_id`, `model_id`, `origin`, `status`, `created_at`, `derived_from`) cannot be altered; `updated_at` advances automatically (with a `+1µs` fallback when committing within the same wall-clock second) so every committed transaction advances both `modelRevision` and `manifestRevision`.
- **Surgical per-model cache invalidation:** only after `CURRENT` commits, `invalidate_model_caches()` evicts entries strictly for the updated model across `ModelLoader.invalidate_model()`, `CompositionEngine.invalidate_model()`, and `plugins.human.metrics.invalidate_model_graphs()`, leaving unrelated cached models warm.

---

## 10. Editing Existing Parameter Definitions (ANAT-224B)

`DraftService.update_draft_parameter()` (`python_backend/services/draft_service.py`) and `python_backend/services/parameter_editor.py` expose `PATCH /api/models/{model_id}/parameters/{parameter_id}` to edit existing parameter definitions in user-defined drafts strictly on top of ANAT-224A's transactional engine:

1. **Read-Only Protection:** Packaged, published, and deprecated models are rejected with HTTP `403 Forbidden`; only user-defined drafts under `ANATOMIA_DATA_DIR/models/drafts/` can be modified.
2. **Type-Aware Editable Allow-List:** Editable fields are strictly limited to `label`, `description`, `category`, `order`, `default`, and (for `float`, `integer`, and `vector` parameters only) `min`, `max`, `step`. Immutable or structural fields (`id`, `key`, `type`, `scope`, `group`, `component`, `affectsComponents`, `vectorSize`, `options`, `dependencies`, `visibleWhen`, `randomize`, `unit`, `advanced`, `leftLabel`, `rightLabel`, and unknown keys) are rejected with HTTP `400 Bad Request`. Creating, deleting, renaming, changing parameter types, altering vector dimensions, or mutating enum option lists is not permitted.
3. **Strict Non-Clamping Validation:** `validate_parameter_changes()` (mirrored in `src/workspaces/developer/draftParameters.ts`) rejects empty/control-char/overlong labels (`1–80` chars), overlong descriptions (`0–500` chars), unknown `category` IDs, negative/non-integer `order` (`0–10000`), `min > max`, `step <= 0`, non-finite numbers, non-integers for `integer` parameters, defaults outside `[min, max]` (without silent clamping), wrong-dimension or out-of-bounds `vector` defaults, invalid `#RRGGBB` `color` values, unknown `enum` options, non-boolean `boolean` defaults, and overlong (`>128`) or control-character `string` defaults, returning structured `fieldErrors`.
4. **YAML Preservation & Transactional Persistence:** `apply_parameter_changes_to_yaml()` deep-copies the active `parameters.yaml` (supporting both mapping and sequence `parameters` layouts), updates only the edited keys while preserving unrelated top-level keys, `categories`, other parameters, and untouched attributes on the edited parameter, round-trip verifies YAML serialization, and commits exclusively through `DraftService.update_draft_files()` using `expectedModelRevision`. Stale or competing saves return HTTP `409 Conflict` with `{ code: "revision_conflict", currentModelRevision, currentManifestRevision, currentMetadata, currentParameter }`, and any validation or I/O failure rolls back cleanly without affecting `CURRENT` or caches.
5. **Developer Mode UI & Smart Preview Refresh:** `DraftParameterEditor` (`src/workspaces/developer/DraftParameterEditor.tsx`) allows browsing categories and editing existing parameters for drafts (rendering read-only disabled controls for packaged/published models), with inline validation, Save/Discard, dirty-state tracking, duplicate-submission protection, and `409` conflict recovery (**Reload latest** / **Retry with my edits**). `Viewport3D` compares previous and updated schemas via `doesParameterSchemaChangeAffectPreview()` so metadata/bounds edits or defaults affecting hidden components skip unnecessary mesh regeneration, while output-affecting default changes regenerate Developer geometry in place and preserve the Developer camera pose, visualization mode, component selection, and Sculpt Mode isolation.

---

## 11. Creating New Model Parameters, Unbound Semantics, Developer UI & Integration Validation (ANAT-224C.1 / ANAT-224C.3 / ANAT-224C.4)

`DraftService.create_draft_parameter()` (`python_backend/services/draft_service.py`) and `python_backend/services/parameter_creator.py` expose `POST /api/models/{model_id}/parameters` to append new parameter definitions to user-defined drafts strictly on top of ANAT-224A's transactional engine:

1. **Read-Only Protection:** Packaged, published, and deprecated models are rejected immediately with HTTP `403 Forbidden`; only user-defined drafts under `ANATOMIA_DATA_DIR/models/drafts/` can accept new parameters.
2. **Strict Creation Validation (All 7 Types):** Validates unique parameter identifiers (`^[A-Za-z_][A-Za-z0-9_]{0,63}$`, valid Python identifier, rejecting leading `__`, keywords, and reserved schema/API identifiers — never silently renaming), rejects duplicate IDs explicitly with HTTP `409 Conflict` (`code: "duplicate_parameter_id"`), checks `category` against `model.categories` and optional `component` / `affectsComponents` against `model.components` without hardcoding human names, enforces type-specific field allow-lists, and validates defaults/bounds/options/vector dimensions across `float`, `integer`, `boolean`, `enum`, `color`, `vector`, and `string` without silent clamping.
3. **Explicit Unbound Parameter Representation:** Every newly created parameter is persisted with `bindingStatus: unbound` in `parameters.yaml` (forging `bindingStatus: "bound"` on creation or via `PATCH` is rejected with HTTP `400`). Existing procedural parameters that omit `bindingStatus` default cleanly to `"bound"` for backwards compatibility. `affectsComponents` defaults to `[]` (never auto-populated to imply generator dependency).
4. **Zero Geometry Effect & Cache Invariance:** `CompositionEngine` (`python_backend/models/composition.py`) excludes parameters with `binding_status == "unbound"` from component cache keys (`_component_param_subset()`) and locks unbound runtime values to their defaults when invoking plugins; `plugins/human/metrics.py` likewise excludes unbound parameters from compiled derived metric graphs. On the frontend, `doesParameterSchemaChangeAffectPreview()` and `doesParameterUpdateAffectPreview()` (`src/workspaces/developer/draftParameters.ts`) treat `bindingStatus === "unbound"` as non-output-affecting so `Viewport3D.tsx` skips unnecessary 3D regeneration whenever unbound parameters are created or edited.
5. **YAML Preservation & Transactional Persistence:** `append_parameter_to_yaml()` deep-copies the active `parameters.yaml`, appends the new parameter at the end of `parameters` (preserving existing parameter definitions, ordering, `categories`, and unrelated top-level keys), reuses `parse_parameter_definitions()` for full-document validation and round-trip YAML verification, and commits strictly via `DraftService.update_draft_files()` using `expectedModelRevision`. Stale or competing concurrent creates return HTTP `409 Conflict` (`code: "revision_conflict"`), and commit failures (`OSError` → `500`, `PermissionError` → `403`) roll back cleanly without affecting `CURRENT`, files, or unrelated model caches.
6. **Developer Mode Parameter Creation UI (ANAT-224C.3):** `DraftParameterEditor` (`src/workspaces/developer/DraftParameterEditor.tsx`) and `DraftParameterCreateForm` (`src/workspaces/developer/DraftParameterCreateForm.tsx`) expose **Add Parameter** strictly for user-defined drafts (including 0-parameter drafts) via `createDraftParameter()` (`src/api/backendClient.ts`). Category and component dropdowns are populated dynamically from `detail.categories` and `detail.components`; only type-relevant inputs are rendered for the chosen type across all 7 types; validation mirrors backend rules without clamping; duplicate IDs (`409 duplicate_parameter_id`) and revision conflicts (`409 revision_conflict`, with **Reload latest** and **Retry create** while preserving local input) are handled cleanly; newly created parameters are automatically selected with clear **Unbound** badges; and unsaved form input triggers an inline model-switch confirmation warning in `DeveloperWorkspace.tsx` without touching Sculpt Mode.
7. **Integration Validation (ANAT-224C.4):** Verified end-to-end across all 7 types, full-character (`head` + `body`, all 12 meshes) SHA-256 geometry & derived-metric invariance, 100% cache hit on non-default unbound values, cold backend process restart persistence, preservation of all 78 existing human procedural parameters, live concurrent HTTP creation race + recovery, and Sculpt Mode isolation. See [ANAT_224C_VALIDATION.md](../project/ANAT_224C_VALIDATION.md).

---

## 12. Safe Deletion of Unbound Parameters (ANAT-224D.2)

`DraftService.delete_draft_parameter()` (`python_backend/services/draft_service.py`) and `python_backend/services/parameter_deleter.py` expose `DELETE /api/models/{model_id}/parameters/{parameter_id}` to safely and transactionally delete unused, **unbound** parameter definitions from user-defined drafts strictly on top of ANAT-224A's transactional snapshot engine and ANAT-224D.1's dependency analysis service:

1. **Strict Deletion Eligibility:** A parameter may be deleted **only** when every condition holds:
   - The target model is an editable user-defined draft (`origin == "user-defined"`, `status == "draft"`). Packaged, published, and deprecated models return HTTP `403 Forbidden` (`code: "read_only_model"`).
   - The parameter exists in the current draft (otherwise HTTP `404 Not Found`, `code: "parameter_not_found"`).
   - `bindingStatus == "unbound"`. Bound procedural parameters (`bindingStatus == "bound"`) are **never** deletable (`409 Conflict`, `code: "bound_parameter_protected"`), even when no YAML expression reference exists.
   - Dependency analysis is complete (`analysisComplete == True`, zero `incompleteSources`). Corrupt, malformed, symlinked, or unreadable user preset storage or unavailable preset inspection blocks deletion (`409 Conflict`, `code: "incomplete_dependency_analysis"`).
   - Dependency safety is strictly `"potentially_safe"` (`deletable == True`, zero `blockingReasons`, zero `warnings`, `totalReferences == 0`). Both `"caution"` (`code: "deletion_blocked_caution"`) and `"blocked"` (`code: "parameter_has_dependencies"` / `"deletion_blocked"`) are strictly non-deletable and cannot be overridden by the frontend.
   - `expectedModelRevision` matches the live on-disk `modelRevision` inside the transaction lock.
   - The resulting model passes full schema, YAML round-trip, and plugin validation before commit.
2. **In-Lock Dependency Revalidation (Zero TOCTOU):** `DraftService.delete_draft_parameter()` passes a locked `changes_builder` callback into `DraftService.update_draft_files()` (`draft_transaction.py`) without creating a separate lock. Inside the single unified lock (`service_lock` -> `draft_storage.draft_lock`), the backend verifies `expectedModelRevision`, loads the live snapshot, recomputes dependencies via `analyze_parameter_dependencies(..., require_complete=True)`, verifies deletion eligibility, removes only the target entry from `parameters.yaml`, validates the complete staged model, and commits atomically via immutable snapshots + `CURRENT` pointer replacement.
3. **Preset, Migration & Future Binding Safety:** Inspects built-in YAML presets (current & older versions, direct & migrated), user presets (`presets.json`, current/older/newer versions, legacy `{face, body}` formats, ignoring unrelated other-model presets cleanly while blocking on corrupt/unreadable preset files), manifest `migrations`, AST-parsed derived metrics, canonical & map-style `visibleWhen` rules, component `toggleKey` / `affectsComponents`, and future `bindings`/`deformers` definitions when present. Never silently removes parameter values from presets or migrations and never modifies user presets.
4. **YAML Preservation, Rollback & Cache Isolation:** `remove_parameter_from_yaml()` removes only the target key while preserving categories, all remaining parameters, exact insertion order, and unrelated top-level YAML keys (including cleanly supporting zero-parameter drafts). Storage failures roll back atomically leaving `CURRENT`, files, and caches unchanged; successful commits surgically invalidate only the affected draft's caches and leave geometry byte-for-byte invariant.
5. **Developer Mode UI & Conflict Recovery:** `DraftParameterEditor` shows **Delete Parameter** strictly for editable drafts, fetches dependency reports via `fetchParameterDependencies()`, enables Delete only for `potentially_safe`, displays explicit explanations when disabled, requires explicit confirmation showing the parameter **ID** and **name**, shows deletion progress while blocking duplicate submissions, reconciles selection cleanly after deletion (including zero-parameter models), avoids unnecessary 3D regeneration, and on HTTP `409 revision_conflict` preserves UI state and offers **Reload latest** only (re-running dependency analysis and requiring explicit confirmation again; never auto-retrying deletion).

---

## 13. Parameter Deprecation Schema & Lifecycle Validation (ANAT-224D.3A)

`ParameterDefinition` (`python_backend/schemas/parameter_schema.py`) now supports reversible, informational parameter deprecation metadata without changing existing packaged YAML files or geometry behavior:

- **Lifecycle Fields & Defaults:** `deprecated` (strict boolean, default `false`) and `replacementParameter` (optional identifier string or `null`, default `null`, allowed only when `deprecated: true`). Independent of `bindingStatus` (both `bound` and `unbound` parameters can be deprecated) and serialized in parameter schema JSON responses.
- **Model-Wide Replacement Graph & Compatibility Validation (`validate_parameter_replacements()`):** Enforced in `parse_parameter_definitions()` and `load_model_definition()` using iterative 3-color directed-graph traversal (no unguarded recursion). Rejects invalid identifiers, `replacementParameter` without `deprecated: true`, missing targets, self-references, cycles, dead-end deprecated chains (chains terminating at a deprecated parameter without an active replacement), cross-type replacements, mismatched vector dimensions, and incompatible enum replacements (replacement enum must support every option value of the deprecated enum). No silent repair, automatic value conversion, or migration is performed.
- **Geometry Invariance & Preset Compatibility:** Deprecation metadata has zero effect on derived metric evaluation, procedural plugin inputs, `CompositionEngine` cache keys, generated geometry, defaults, bounds, or built-in/user preset loading and serialization.
- **Dependency Analysis Recognition:** `parameter_dependencies.py` reports incoming `replacementParameter` references (`kind: "replacement_target"`, `counts.replacementReferences`, blocking reason `code: "referenced_by_replacement"`) so a parameter referenced as a replacement cannot be classified as safely deletable.
- **Backend Parameter Lifecycle API (`ANAT-224D.3B`):** `DraftService.update_draft_parameter_lifecycle()` (`python_backend/services/draft_service.py`) and `python_backend/services/parameter_lifecycle.py` expose `PATCH /api/models/{id}/parameters/{parameterId}/lifecycle` strictly on top of `DraftService.update_draft_files()`:
  - **Supported Operations & PATCH Semantics:** Deprecate (`deprecated: true`, optional `replacementParameter`), reactivate (`deprecated: false`, omitting `replacementParameter` auto-clears any existing replacement while an explicit non-null replacement is rejected with `400`), change replacement (`replacementParameter: "<id>"` on an already-deprecated parameter), clear replacement (`replacementParameter: null` while keeping `deprecated: true`), and detect no-ops (`noOp: true`: zero snapshot creation, zero revision bump, zero cache invalidation).
  - **Immutability, Validation & Concurrency:** Only `deprecated` and `replacementParameter` are allow-listed; all non-lifecycle fields return `400 immutable_field`. Packaged/published/deprecated models return `403 read_only_model`, while deprecated parameters inside editable drafts remain editable and reactivatable. Enforces `expectedModelRevision` inside the unified draft lock (`409 revision_conflict` with `currentModelRevision` and `currentParameter`), validates the complete resulting replacement graph via `validate_parameter_replacements()` and `load_model_definition()`, rolls back completely on failure, preserves unrelated YAML keys/categories/order, and updates `ModelLoader` only (`invalidate_geometry_caches=False`) so cached component geometry does not regenerate unnecessarily.
  - **Dependency Integration:** Assigning a replacement immediately blocks deletion of the target parameter (`kind: "replacement_target"`, `code: "referenced_by_replacement"`), and clearing the replacement removes that incoming reference cleanly after commit.
- **Developer Mode Lifecycle Controls & Sculpt Mode Warnings (`ANAT-224D.3C`):**
  - `updateDraftParameterLifecycle()` (`src/api/backendClient.ts`) targets `PATCH /api/models/{id}/parameters/{parameterId}/lifecycle` and maps `400`/`403`/`404`/`409`/`500` errors into `DraftParameterApiError`.
  - `DraftParameterEditor.tsx` and `draftParameters.ts` display lifecycle status (`Active` / `Deprecated` + `Replacement`) separately from `bindingStatus` (`Bound` / `Unbound`) across the parameter list and detail header, keep deprecated parameters selectable, and provide a separate **Parameter Lifecycle** editor for editable drafts (read-only metadata for packaged/published/deprecated models) featuring a **Deprecated** toggle (clearing `replacementParameter` when turned off), a schema-driven compatible **Replacement Parameter** dropdown (filtering by exact type, vector dimension, enum option coverage, no self-reference, no cycles, and valid active-terminating chains; backend validation remains authoritative), **Save Lifecycle** / **Discard Lifecycle**, dirty-state integration with model-switch safeguards, duplicate-submission prevention, `noOp` skip-refresh behavior, dependency report refresh on commit, and HTTP `409 revision_conflict` recovery (preserving local edits, showing server lifecycle values + `currentModelRevision`, offering **Reload latest** and **Retry with my edits**).
  - `SchemaParameterControl.tsx` + `ControlDock.tsx` render informational-only deprecation warnings in Sculpt Mode (subtle `Deprecated` badge, explanatory tooltip, and recommended replacement label/ID when present) across all 7 parameter types while keeping controls enabled, values/defaults/presets/undo-redo intact, and geometry/cache behavior completely unchanged.
  - **Integration Validation (`ANAT-224D.3D`):** Full 12-step unbound parameter lifecycle, bound procedural parameter protection, replacement-graph validation, live concurrent HTTP lifecycle races, cold backend restart persistence, full deterministic geometry/UV/normal/color/attachment/cache-hit invariance, preset preservation, and cross-workspace isolation are documented in [ANAT_224D_VALIDATION.md](../project/ANAT_224D_VALIDATION.md).
  - **Remaining limitations:** No automatic preset migration or runtime value redirection to `replacementParameter`, no inline YAML comment preservation across mutations, no bound parameter deletion or parameter renaming/type changes, and no browser-runtime WebGL/DOM automation in the headless test environment.

---

## 14. Future Extension Points (Phase 2.2+)

- **Future Semantic Regions, Bindings & Deformation Operators:** Transition unbound draft parameters (`bindingStatus: "unbound"`) to bound parameters once declarative geometry bindings are introduced.
- **ANAT-225 (Draft Validation, Saving & Reopening UI):** Surface multi-file conflict recovery and draft reopening using `modelRevision` and `DraftStorage.recover_draft()`.
- **Future Publishing Workflow:** Validate draft completeness and promote explicitly through a dedicated service rather than mutating `status` implicitly during load.
