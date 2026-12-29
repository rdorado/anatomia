# Draft Model Storage, Lifecycle & Creation Architecture (ANAT-221 / ANAT-222 / ANAT-222B)

This document describes the **implemented** user-writable model draft storage, identity contract, lifecycle boundaries, catalog integration, filesystem security model (ANAT-221), and draft creation from existing models (ANAT-222 / ANAT-222B).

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
| `label` (or `name`) | `name` / `label` | Required non-empty display name |
| `description` | `description` | Optional human-readable description (defaults to `""`) |
| `family` | `family` | Optional family grouping (defaults to `model_id`) |
| `plugin` | `plugin` | Required trusted family plugin identifier |
| `created_at` | `createdAt` | Required timezone-aware ISO-8601 timestamp (e.g. `"2026-12-28T10:00:00Z"`) |
| `updated_at` | `updatedAt` | Required timezone-aware ISO-8601 timestamp |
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

## 8. Future Extension Points (Phase 2.2+)

- **ANAT-223 / ANAT-224 / ANAT-225 (Metadata, Parameter Editing & Saving):** Reuse `DraftStorage.write_text_atomic()`, `dump_yaml()`, and `load_model_definition()` for pre-save validation, timestamp updates (`updated_at`), and safe reopening.
- **Future Publishing Workflow:** Validate draft completeness and promote explicitly through a dedicated service rather than mutating `status` implicitly during load.
