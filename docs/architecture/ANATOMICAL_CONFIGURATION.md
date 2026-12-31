# Anatomical Configuration Architecture & Editing Contracts

**Milestones:** ANAT-224E.1 (Inventory & Contracts — Complete), ANAT-224E.2A (Plugin Contracts, Tier C Geometry Validator, `geometryConfigRevision`, & Isolated Preview Foundation — Complete), ANAT-224E.2B (Transactional Numeric Anatomical Coefficient Editing API & Developer Mode Editor — Complete), ANAT-224E.3A (Derived Metric Expression Validation & Dependency Analysis Hardening — Complete), ANAT-224E.3B (Derived Metric Expression Editing — Complete), ANAT-224E.4A (Profile Schema, Station Invariants, & Attachment Validation — Complete), ANAT-224E.4B (Profile Station Editing, Isolated Preview, & Transactional Save — Complete), ANAT-224E.5 (Full Cross-File Integration Validation — Complete; see [ANAT_224E_VALIDATION.md](../project/ANAT_224E_VALIDATION.md))  
**Phase:** Phase 2.2 — Model Draft Management  
**Status:** Complete & Accepted (`ANAT-224E.1`–`E.5`; Phase 2.2 closed through `ANAT-226`, see [ANAT_226_PHASE_2_2_VALIDATION.md](../project/ANAT_226_PHASE_2_2_VALIDATION.md)): Bounded Numeric Coefficients, Derived Metric Expressions, and Profile Station Numeric Shaping Validated End-to-End Across Combined Cross-File Transactions; Structural Profile Topology, Materials, Resolutions, and Components Remain Read-Only  
**Last Verified Against Codebase:** `2026-12-29`

This document provides a complete, source-verified inventory of model configuration files in Anatomia, classifies every configuration field family by geometric impact and risk, maps direct and transitive dependencies, identifies caching and validation gaps, specifies 3-tier validation and preview/commit contracts, and defines a model-independent extension strategy for future ANAT-224E editing milestones.

> **Important:** All findings below are grounded in the active codebase (`data/models/human/`, `python_backend/models/`, `python_backend/schemas/`, `python_backend/plugins/human/`, `python_backend/services/`, and `src/`). This specification intentionally avoids assuming all future model families use human anatomy, head/body components, or fixed parameter groups.

---

## 1. Model Configuration Inventory

Anatomia loads each model directory (`data/models/<id>/` for packaged models; `ANATOMIA_DATA_DIR/models/drafts/<draft_id>/` for user-defined drafts) through `python_backend/models/loader.py:load_model_definition()`. For the bundled `human` model, model configuration spans 6 YAML domains:

| File | Entries / Structure | Primary Python Consumers | Current Load-Time Validation (`loader.py`) |
| :--- | :--- | :--- | :--- |
| `data/models/human/anatomy.yaml` | `schema_version`, `derivedHeadMetrics` (**60** AST expressions), `derivedBodyMetrics` (**24** AST expressions), `eyebrows` (**17**), `eyelashes` (**10**), `ears` (**14**), `headSculpt` (**26**), `bodySculpt` (**19**) | `plugins/human/metrics.py`, `plugins/human/head.py`, `plugins/human/body.py`, `plugins/human/plugin.py` (`estimate_export_stats`), `services/parameter_dependencies.py`, `services/expression_validator.py`, `services/config_preview.py` | **Hardened & Editable (`ANAT-224E.2B`/`3A`/`3B`/`5`):** `validate_model_expressions()` enforces iterative AST allow-list, bound numeric inputs, required metric outputs (`60`/`24`), and bounded representative boundary sampling on load/preview/save; bounded numeric sculpt/feature coefficients and existing expression formulas are previewable and transactionally editable alongside `profiles.yaml` in combined atomic commits. |
| `data/models/human/profiles.yaml` | `schema_version`, `head` (**10** scalars + **15** stations), `body.torso` (**7** scalars + **9** stations), `body.arm` (**15** scalars/digit arrays + **9** stations), `body.leg` (**8** scalars/toe arrays + **11** stations) | `plugins/human/head.py` (`_build_profile_stations`, `generate`), `plugins/human/body.py` (`_build_torso`, `_build_arm`, `_build_leg`), `plugins/human/plugin.py` (`estimate_export_stats`, `get_profile_schema`, `validate_profiles`), `services/profile_validator.py`, `services/config_preview.py` | **Hardened & Numeric-Editable (`ANAT-224E.4A`/`4B`):** Plugin-declared schema & invariant validation (`validate_model_profiles()` in `load_model_definition()`, `ModelService`, and `HumanFamilyPlugin.validate_configuration()`): enforces fixed station counts (15/9/9/11), strictly monotonic `s ∈ [0, 1]` (`s[0]==0`, `s[-1]==1`), positive radii/divisors, flatness `[0, 0.5]`, monotonic torso ratios, immutable `neckJointStationIndex`/`s`/landmarks/`mult` tags/`digitSegsRatio`/digit tuple shapes, and exact symbolic metric availability. Bounded existing numeric scalars & indexed station fields are previewable and transactionally editable via `POST .../configuration/preview` & `PATCH .../configuration`. |
| `data/models/human/materials.yaml` | `schema_version`, `finishes` (**6**), `skinTones` (**6**), `irisColors` (**6**), `hairColors` (**6**), `lipColors` (**8**), `defaults` (**6**), `mtl` (**3** blocks: `Skin_Sculpt`, `Eye_Surface`, `Hair_Sculpt`) | `services/generation_service.py` (`_build_options`, `_format_mtl`), `src/components/ControlDock.tsx`, `src/three/materials.ts` | Mapping check **only**. Zero validation on hex colors, `lipIntensity` range, or `.mtl` `[r, g, b]` / `Ns` / `d` / `illum` types. |
| `data/models/human/manifest.yaml` | Identity/metadata (`schema_version`, `model_id`, `model_version`, `family`, `label`, `description`, `tags`, draft provenance), `plugin`, `coordinateSystem` (**5**), `capabilities` (**11**), `modes` (**3**), `resolutions` (**3** tiers × **9** ints), `components` (**2** paths), `migrations` (**1**) | `models/loader.py`, `schemas/model_schema.py`, `models/composition.py`, `services/generation_service.py`, `plugins/human/head.py`, `plugins/human/body.py`, `plugins/human/plugin.py`, `src/components/ControlDock.tsx`, `ExportModal.tsx` | Validates required identity strings, semver, status/origin, component paths, `resolutions` non-empty dict with `int()` cast (no positivity or upper-bound checks), `modes` list, `coordinateSystem` dict. |
| `data/models/human/components/head.yaml` & `body.yaml` | `id`, `label`, `plugin`, `description`, `optional`, `defaultEnabled`, `toggleKey`, `dependencies`, `parameterGroups`, `meshes`, `capabilities`, `attachments` (`neck_base`) | `schemas/model_schema.py` (`parse_component_descriptor`, `validate_component_graph`), `models/composition.py`, `services/generation_service.py`, `services/parameter_dependencies.py`, `src/workspaces/developer/developerComponents.ts` | Validates `id`/`label`/`plugin`, dependency existence & acyclicity, and `provides`/`requires` attachment `name`, `kind`, and `space` compatibility. |
| `data/models/human/parameters.yaml` | 12 categories, 78 `float` parameters (already editable via ANAT-224B/C/D) | `schemas/parameter_schema.py`, `services/parameter_*.py`, `models/composition.py`, `plugins/human/metrics.py` | Strictly validated (bounds, types, categories, `affectsComponents`, `bindingStatus`, replacement graph). |

---

## 2. Field Classification Matrix

Classification taxonomy:
- **A. SAFE METADATA:** Does not affect generated geometry or rendering appearance.
- **B. GEOMETRY-AFFECTING:** Changes vertex positions, topology, vertex/triangle counts, UVs, normals, vertex colors, eye transforms, or component attachments.
- **C. APPEARANCE-AFFECTING:** Changes UI swatches, material finishes, default shader colors, or `.mtl` export coefficients (note: `materials.defaults.{skinTone, lipColor, lipIntensity}` also feeds `head` vertex-color lip tint when the request omits appearance overrides).
- **D. STRUCTURAL:** Changes plugin bindings, component DAG/attachments, coordinate system, parameter scopes/migrations, or generation structure.
- **E. UNKNOWN:** Custom or plugin-private fields whose runtime effects cannot be established statically — **must never be treated as safe or auto-editable**.

### 2.1 `anatomy.yaml`

| YAML Path | Type | Current / Default Scope | Consuming Module / Function | Dependencies | Expected Effects | Class | Risk | Proposed Editability |
| :--- | :--- | :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| `anatomy.schema_version` | `string` | `"1.0"` | Loader / future migrations | None | Format identification | **A** | Low | Read-only (system-managed) |
| `anatomy.derivedHeadMetrics.<key>` | `string` (AST expr) or `number` | **60** formulas (`head_sx` … `ear_lobe_scale`) | `plugins/human/metrics.py:compute_head_metrics()`, `head.py:generate()`, `loader.py:_validate_derived_metrics()` | **50** numeric bound parameters + sibling head metrics | Alters proportions, landmark Y/X/Z coordinates, eye transforms, and `neck_base` attachment | **B** | **High** | **Editable (ANAT-224E.3)** — formula values editable; **metric keys immutable** because `metrics.py` hard-indexes all 60 keys |
| `anatomy.derivedBodyMetrics.<key>` | `string` (AST expr) or `number` | **24** formulas (`hScale` … `footScale`) | `plugins/human/metrics.py:compute_body_metrics()`, `body.py:generate()`, `loader.py:_validate_derived_metrics()` | **22** numeric bound parameters (`gender`, `shoulderWidth` shared with head) + sibling body metrics | Alters height scale, torso/limb dimensions, bust/glute amplitudes, grounding `soleY` | **B** | **High** | **Editable (ANAT-224E.3)** — formula values editable; **metric keys immutable** because `body.py` hard-indexes keys |
| `anatomy.headSculpt.<key>` | `float` | **26** coefficients (`eyeHalfWRatio: 1.13` … `notchGain: 0.046`) | `plugins/human/head.py:HumanHeadPlugin.generate()` | Consumes `derivedHeadMetrics` and `head.stations` | Changes local facial sculpting reliefs, eye depth/lid ratios, lip dome, clavicle/notch depth, and vertex AO | **B** | **Medium** | **Editable (ANAT-224E.2)** — bounded finite numeric coefficients (first safe editing target) |
| `anatomy.bodySculpt.<key>` | `float` | **19** coefficients (`clavRidgeBase: 0.055` … `calfSplitGain: 0.038`) | `plugins/human/body.py:_build_torso()`, `_build_arm()`, `_build_leg()` | Consumes `derivedBodyMetrics` and direct params (`muscleTone`, `collarbone`, `chestSize`) | Changes torso/limb anatomical reliefs (pectorals, bust projection/drop, glutes, deltoids, biceps, patella, calves) | **B** | **Medium** | **Editable (ANAT-224E.2)** — bounded finite numeric coefficients |
| `anatomy.ears.<key>` | `float` | **14** coefficients (`thickBase: 0.036` … `lobeGain: 0.022`) | `plugins/human/head.py:_build_ear_geometry()` | Consumes `ear*` derived metrics and direct param `earPoint` | Changes ear thickness, attachment inset/rake, helix/concha/tragus/lobe relief | **B** | **Medium** | **Editable (ANAT-224E.2)** — bounded finite numeric coefficients (`thickBase > 0`, `thickRefHalfHeight > 0`) |
| `anatomy.eyebrows.{strandCount, segLen}` | `int` | `strandCount: 46`, `segLen: 3` | `head.py:_build_eyebrow_geometry()`, `plugin.py:estimate_export_stats()` | None | Changes eyebrow **topology**, vertex/triangle counts, and export stats | **B** | **High** | **Restricted / Bounded (ANAT-224E.2+)** — strict integer bounds (`strandCount ∈ [4, 200]`, `segLen ∈ [1, 16]`) to prevent OOM/topology blowup |
| `anatomy.eyebrows.<other 15 keys>` | `float` | `baseHalfLen: 0.195` … `tuftWidthGain: 0.0075` | `head.py:_build_eyebrow_geometry()` | Consumes `brow*` direct params + `eyeX`/`browY` | Changes brow ribbon placement, arch, thickness, and tuft width | **B** | **Medium** | **Editable (ANAT-224E.2)** — bounded finite numeric coefficients |
| `anatomy.eyelashes.{upperCount, lowerCount, segLen}` | `int` | `upperCount: 28`, `lowerCount: 16`, `segLen: 3` | `head.py:_build_eyelash_geometry()`, `plugin.py:estimate_export_stats()` | None | Changes eyelash **topology**, vertex/triangle counts, and export stats | **B** | **High** | **Restricted / Bounded (ANAT-224E.2+)** — strict integer bounds (`upperCount/lowerCount ∈ [2, 120]`, `segLen ∈ [1, 16]`) |
| `anatomy.eyelashes.<other 7 keys>` | `float` | `eyeHalfWRatio: 1.09` … `curlGain: 0.032` | `head.py:_build_eyelash_geometry()` | Consumes `lash*` direct params + `eye*` metrics | Changes lash span, length, thickness, and curl | **B** | **Medium** | **Editable (ANAT-224E.2)** — bounded finite numeric coefficients |
| `anatomy.<unrecognized_key>` | `any` | None in `human` | Future plugins / `bindings`/`deformers` | Unknown | Unverified effect | **E** | **High** | **Read-only / Preserved verbatim** until declared by plugin schema |

### 2.2 `profiles.yaml`

| YAML Path | Type | Current / Default Scope | Consuming Module / Function | Dependencies | Expected Effects | Class | Risk | Proposed Editability |
| :--- | :--- | :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| `profiles.head.{yOffset, fullBodyTrimS, radialWarpK, focusTFullBody, focusTBust, bustDropHeight, chinToNeckTopOffset, jawBaseRefWidth, chinBaseRefWidth}` | `float` | 9 scalars (`yOffset: 0.20`, `fullBodyTrimS: 0.83`, `jawBaseRefWidth: 0.57`, …) | `head.py:_build_profile_stations()`, `head.py:generate()` | `jawBaseRefWidth`/`chinBaseRefWidth` are divisors (`> 0` required); `fullBodyTrimS` trims bust at neck | Changes head vertical placement, radial warp, bust trim boundary, and **`neck_base` attachment geometry** | **B** | **High** | **Carefully Editable (ANAT-224E.4)** — strict positivity/range validation + geometry-output preview required |
| `profiles.head.neckJointStationIndex` | `int` | `12` (index into `head.stations`) | `head.py:generate()` (lines 589, 684) | Must be valid index into `head.stations` (`0 <= idx < len(stations)`) | Directly selects the station emitted as `neck_base` `AttachmentPoint` and larynx interpolation endpoint | **B + D** | **Critical** | **Read-only** (structural attachment index) |
| `profiles.head.stations[]` | `list<mapping>` | **15** stations (`s: 0.00 … 1.00`), symbolic `y` keys (`crownY`…`bustBottomY`), `rx`/`zFront`/`zBack`/`zCenter`/`faceFlat`/`backFullness` | `head.py:_build_profile_stations()`, `_sample_station()` | Hard-indexes `stations[10]` & `stations[neck_idx]`; symbolic `y` keys reference `derivedHeadMetrics`; Catmull-Rom assumes monotonic `s` | Changes primary cranial/facial/neck loft cross-sections and **`neck_base`** ring | **B** | **Critical** | **Editable Numeric Weights Only (ANAT-224E.4)** — preserve station count/order/symbolic `y` mode; enforce monotonic `s`, positive radii, clamped flatness |
| `profiles.body.torso.{neckAttachYOffset, shoulderDropBase, chestRatio, ribsRatio, waistRatio, hipRatio, pelvisRatio}` | `float` | 7 scalars (`0.08`, `0.56`, `0.24`…`1.00`) | `body.py:_build_torso()` | Consumes `neck_base` attachment and `torsoLen`/`hScale`; ratios must be strictly ascending (`0 < chest < ribs < waist < hip < pelvis`) | Changes vertical torso landmarks and neck-to-shoulder attachment seam | **B** | **High** | **Editable (ANAT-224E.4)** with monotonic ratio validation + preview |
| `profiles.body.torso.stations[]` | `list<mapping>` | **9** stations (`st_cfgs[0..8]`) | `body.py:_build_torso()` (hard-indexed `0..8`) | Station 0 scales `neck_base`; exact length `9` and per-index keys required | Changes torso loft cross-sections and neck seam continuity | **B** | **Critical** | **Editable Numeric Scales Only (ANAT-224E.4)** — exact station count (`9`) and key structure locked |
| `profiles.body.arm` & `profiles.body.leg` scalars, stations, `fingers`, `toes`, `radiiScale`, `flatten`, `digitSegsRatio` | `float` / `list` | Arm: 15 config fields + 9 stations; Leg: 8 config fields + 11 stations | `body.py:_build_arm()`, `_build_leg()`, `plugin.py:estimate_export_stats()` | `digitSegsRatio` affects topology/stats; `fingers`/`toes` length alters merged digit count; `stations[].mult` references `bicep`/`forearm`/`hand`/`thigh`/`calf`/`foot`/`thick`/`none` | Changes limb trajectory, hand/foot proportions, digit topology, and `soleY` grounding | **B** | **High** | **Deferred / Restricted (ANAT-224E.4+)** — numeric scales editable with strict positive bounds; digit tuple schemas & `mult` enum locked |

### 2.3 `materials.yaml`

| YAML Path | Type | Current / Default Scope | Consuming Module / Function | Dependencies | Expected Effects | Class | Risk | Proposed Editability |
| :--- | :--- | :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| `materials.finishes[]` | `list<{id, label, swatch}>` | 6 finishes (`clay`…`normals`) | `ControlDock.tsx`, `src/three/materials.ts` (hardcodes finish IDs in switch) | Finish `id` must match frontend `MaterialFinish` union | Changes material finish labels/swatches in Sculpt UI | **C** | **Low** | **Labels/Swatches Editable (Post-224E)** — finish `id`s structural to `materials.ts` |
| `materials.{skinTones, irisColors, hairColors, lipColors}[]` | `list<{id, label, hex}>` | 6 / 6 / 6 / 8 swatches | `ControlDock.tsx` | None | Changes Sculpt UI color palettes only (zero backend geometry effect) | **C** | **Low** | **Editable (Post-224E / Material Editor)** — valid `#RRGGBB` hex |
| `materials.defaults.{finish, irisColor, hairColor}` | `string` | `clay`, `#6e5b36`, `#38271f` | `ControlDock.tsx` / frontend defaults | Must reference valid finish/hex | Changes initial studio appearance defaults | **C** | **Low** | **Editable (Post-224E)** |
| `materials.defaults.{skinTone, lipColor, lipIntensity}` | `string` / `float` | `#dfae8e`, `#b66c65`, `0.72` | `services/generation_service.py:_build_options()`, `head.py` (lip vertex-color tint when request omits overrides) | Flows into `GenerationOptions` and `CompositionEngine._cache_key()` when `head.capabilities.lipTint` is true | Changes default head **vertex colors** (`colors` buffer) when callers omit explicit hex/intensity | **B / C** | **Medium** | **Editable (Post-224E)** — valid `#RRGGBB` and `lipIntensity ∈ [0, 1]` |
| `materials.mtl.<matName>` | `mapping` (`Ka/Kd/Ks` 3-float, `Ns`, `d`, `illum`) | `Skin_Sculpt`, `Eye_Surface`, `Hair_Sculpt` | `services/generation_service.py:_format_mtl()` | Material names referenced by `export_obj()` | Changes exported `.mtl` file only (zero runtime mesh/viewport impact) | **C** | **Low** | **Editable (Post-224E)** — numeric bounds (`[0, 1]` RGB, `Ns >= 0`, `d ∈ [0, 1]`, `illum ∈ [0, 10]`) |

### 2.4 `manifest.yaml` & `components/*.yaml`

| YAML Path | Type | Current / Default Scope | Consuming Module / Function | Dependencies | Expected Effects | Class | Risk | Proposed Editability |
| :--- | :--- | :--- | :--- | :--- | :--- | :---: | :---: | :--- |
| `manifest.{label, description, tags}` | `string` / `list<string>` | `"Human"`, description, `[]` | `ModelInspector`, `ModelSelector`, `DraftMetadataEditor` | None | Display metadata only | **A** | **Low** | **Already Editable (ANAT-223)** |
| `manifest.{schema_version, model_id, model_version, family, plugin, status, origin, draft_id, created_at, updated_at, derived_from}` | `string` / `mapping` | Identity & provenance | `models/loader.py`, `draft_storage.py`, `draft_transaction.py` | Plugin lookup, storage confinement, catalog identity | Structural identity/plugin routing | **D** | **Critical** | **Read-only / Immutable** (except `updated_at` auto-bumped on commit) |
| `manifest.coordinateSystem.*` | `string` (5 fields) | `studio_meters`, `Y`, `+Z`, `+X`, `right` | `models/attachments.py:make_neck_base_attachment()`, `ModelSummary` | Embedded into emitted `AttachmentPoint` metadata | Alters attachment coordinate metadata & downstream interpretation | **D** | **High** | **Read-only** |
| `manifest.capabilities.*` | `bool` (11 flags) | `exportObj`, `lipTint`, `presets`, etc. | `ControlDock.tsx`, `ExportModal.tsx`, `generation_service.py`, `developerPreview.ts` | Gates UI features, export, and `lipTint` request fields | Changes UI capabilities & export availability | **D** | **Medium** | **Read-only in ANAT-224E** |
| `manifest.modes[]` | `list<mapping>` | `face`, `body`, `surface` | `ControlDock.tsx`, `modelParameters.ts` | `defaultCategory` references `parameters.yaml` categories | Changes Sculpt UI mode tabs & default category | **A / D** | **Medium** | **Read-only in ANAT-224E** |
| `manifest.resolutions.<tier>.<segKey>` | `int` | 3 tiers × 9 ints (`radial`…`limbVertical`) | `head.py`, `body.py`, `plugin.py:estimate_export_stats()`, `CompositionEngine._data_fingerprint()` | All 9 keys hard-indexed by `HumanHeadPlugin` / `HumanBodyPlugin` | Directly changes **mesh topology**, vertex/triangle counts, memory footprint, and generation latency | **B** | **Critical** | **Deferred / Strict Budget Guarded (ANAT-224E.5+)** — must cap vertex/triangle budget and require positive integers |
| `manifest.components[]` & `components/*.yaml` | `list<path>` & component schema | `head` (`provides neck_base`), `body` (`requires neck_base`, `dependencies: [head]`) | `validate_component_graph()`, `CompositionEngine`, `GenerationService`, `ComponentSelectorPanel` | Plugin IDs, attachment contracts, `parameterGroups`, `toggleKey` | Changes component DAG, plugin dispatch, attachments, and dependency analysis | **D** | **Critical** | **Read-only in ANAT-224E** (deferred to Phase 3 component/region authoring) |
| `manifest.migrations[]` | `list<MigrationSpec>` | `0.9.0 -> 1.0.0` placeholder | `PresetService.migrate_preset_values()`, `ParameterDependencyService` | References parameter IDs (`renames`, `removed`, `defaults`) | Changes legacy preset migration & deletion blocking | **D** | **High** | **Read-only in ANAT-224E** |

---

## 3. Dependency Map

### 3.1 Cross-File & Runtime Dependency Graph

```mermaid
flowchart TD
  Params["parameters.yaml<br/>(78 bound float params)"]
  HeadExpr["anatomy.yaml :: derivedHeadMetrics<br/>(60 AST exprs, 50 params)"]
  BodyExpr["anatomy.yaml :: derivedBodyMetrics<br/>(24 AST exprs, 22 params)"]
  DirectHead["Direct Python Reads (metrics.py)<br/>8 params: brow*, lash*, earPoint"]
  DirectBody["Direct Python Reads (body.py)<br/>4 params: gender, muscleTone, collarbone, chestSize"]
  AnatomyCoeff["anatomy.yaml :: headSculpt, bodySculpt,<br/>ears, eyebrows, eyelashes"]
  Profiles["profiles.yaml<br/>head (15 st), body.{torso(9), arm(9), leg(11)}"]
  Resolutions["manifest.yaml :: resolutions<br/>(low / medium / high × 9 seg counts)"]
  Components["components/{head,body}.yaml<br/>(DAG + neck_base attachment contract)"]
  Materials["materials.yaml<br/>(swatches, defaults, mtl)"]
  Presets["presets/*.yaml & presets.json"]

  Params -->|"AST refs (50)"| HeadExpr
  Params -->|"AST refs (22, 2 overlap)"| BodyExpr
  Params -->|"direct numeric_inputs"| DirectHead
  Params -->|"direct params[...]"| DirectBody
  Params -->|"values validated"| Presets

  HeadExpr -->|"60 metrics + y_lookup"| HeadPlugin["HumanHeadPlugin.generate()"]
  DirectHead --> HeadPlugin
  AnatomyCoeff --> HeadPlugin
  Profiles -->|"head stations + neckJointStationIndex=12"| HeadPlugin
  Resolutions --> HeadPlugin
  Materials -->|"defaults.skinTone/lipColor/lipIntensity"| HeadPlugin

  HeadPlugin -->|"emits neck_base AttachmentPoint"| BodyPlugin["HumanBodyPlugin.generate()"]
  BodyExpr -->|"24 metrics"| BodyPlugin
  DirectBody --> BodyPlugin
  AnatomyCoeff -->|"bodySculpt"| BodyPlugin
  Profiles -->|"torso/arm/leg stations + digits"| BodyPlugin
  Resolutions --> BodyPlugin

  Components -->|"DAG & attachment validation"| CompEngine["CompositionEngine"]
  HeadPlugin --> CompEngine
  BodyPlugin --> CompEngine
  Materials -->|"mtl blocks"| ObjExport["GenerationService.export_obj()"]
  Materials -->|"finishes & swatches"| SculptUI["ControlDock / Viewport3D"]
```

### 3.2 Verified AST Dependency Audit (`data/models/human/`)

Using `python_backend/services/parameter_dependencies.py:_extract_safe_expression_refs()` (pure AST walk, zero substring matching):
- **Total `human` parameters:** `78`
- **Referenced in `derivedHeadMetrics` (`60` expressions):** `50` unique parameters (direct + transitive chains such as `foreheadHeight -> crown_y`, `eyeHeight -> eye_y -> nose_top_y -> nose_base_y -> mouth_y -> chin_y`, `browHeight -> brow_y -> ear_top_y -> ear_center_y / ear_height -> ear_width`).
- **Referenced in `derivedBodyMetrics` (`24` expressions):** `22` unique parameters (transitive chains such as `height -> hScale -> torsoLen / armLen / legLen / handScale / footScale`, `armThickness -> armThickBase -> bicepMult / forearmMult`).
- **Shared across both head and body expressions:** `2` parameters (`gender`, `shoulderWidth`).
- **Not referenced in `derivedHeadMetrics` or `derivedBodyMetrics` (`8` parameters):** `browAngle`, `browArch`, `browLength`, `browThickness`, `earPoint`, `lashCurl`, `lashDensity`, `lashLength` — all 8 are read directly by `plugins/human/metrics.py:compute_head_metrics()` and passed into `HumanHeadPlugin` (protected from deletion by `bindingStatus == "bound"`).

### 3.3 Dependency-Analysis & Validation Hardening (`ANAT-224E.3A` Resolutions)

1. **RESOLVED IN ANAT-224E.3A — Load-Time vs. Runtime Symbol Alignment (`expression_validator.py`, `loader.py`, `metrics.py`):**
   - `get_allowed_expression_parameters()` in `python_backend/services/expression_validator.py` is now the single source of truth shared by load-time validation (`load_model_definition()`) and runtime evaluation (`plugins/human/metrics.py`).
   - Allowed expression inputs are strictly **bound numeric parameters** (`type in ("float", "integer") and binding_status != "unbound"`). Expressions referencing unbound parameters, `boolean`/`enum`/`color`/`vector`/`string` parameters, or unknown identifiers are rejected with actionable error messages without modifying `bindingStatus`.
2. **RESOLVED IN ANAT-224E.3A — Plugin-Declared Expression Sections & Required Outputs (`base.py`, `plugin.py`, `loader.py`, `parameter_dependencies.py`):**
   - `ModelLoader`, `load_model_definition()`, and `ParameterDependencyService` resolve expression sections dynamically via `ModelFamilyPlugin.get_expression_sections(model)` and validate mandatory output metric keys via `ModelFamilyPlugin.get_required_metric_outputs(model)` (for `human`: 60 `REQUIRED_HEAD_METRICS` and 24 `REQUIRED_BODY_METRICS`) without hardcoding human names in generic services. Plugins without expression sections (`()`) continue working unchanged.
   - `ParameterDependencyService` parses declared expression sections using `core/expressions.py:extract_expression_references()` (iterative AST allow-list) and records unanalyzable/corrupt expression sections in `incompleteSources`, blocking deletion (`incomplete_dependency_analysis`) rather than classifying parameters as safe.
3. **RESOLVED IN ANAT-224E.3A — Iterative Complexity/Depth Limits & Bounded Numerical Sampling (`core/expressions.py`, `expression_validator.py`):**
   - `CompiledMetricGraph` uses strictly iterative AST validation, evaluation, and 3-color cycle detection with hard ceilings (`MAX_EXPRESSION_LENGTH = 2048`, `MAX_AST_NODES = 256`, `MAX_AST_DEPTH = 32`, `MAX_DEPENDENCY_DEPTH = 32`, `MAX_EXPONENT_ABS = 32.0`), guarding against division by zero, overflow, negative `sqrt`, complex fractional powers, and non-finite intermediate/output values.
   - `validate_expression_section()` evaluates every graph across bounded representative input samples (`defaults`, `all_min`, `all_max`, and per-referenced-parameter `param_min:<id>` / `param_max:<id>` — scaling linearly as `<= 3 + 2 * N_ref`), reporting section, metric key, referenced parameters, failing input configuration, and failure reason without silently clamping outputs.
4. **Remaining Future Scope:**
   - `profiles.yaml` currently references derived metric names (`crownY`, `browY`, `chinZFront`) rather than parameter IDs. If any future model family allows parameter references or expressions inside `profiles.yaml` or additional plugin YAML files, `ParameterDependencyService` will extend to inspect plugin-declared configuration sources via AST so deletion safety remains complete.

---

## 4. Geometry Cache Analysis

### 4.1 Current Cache Inventory

| Cache Layer | Location | Key Composition | Explicit Eviction Hook |
| :--- | :--- | :--- | :--- |
| **ModelLoader cache** | `python_backend/models/loader.py` | `(origin, identifier)` + directory `(rel_path, st_mtime_ns, st_size)` signature for all `*.yaml` | `ModelLoader.invalidate_model(model_id)` |
| **CompiledMetricGraph LRU (64)** | `python_backend/plugins/human/metrics.py` | `(f"{model_id}:head\|body", sha256({exprs, sorted(allowed_inputs)}))` | `invalidate_model_graphs(model_id)` |
| **CompositionEngine LRU (32)** | `python_backend/models/composition.py` | `sha256({m: data_fp, c: cid, p: relevant_params, o: opt_payload, a: upstream_attachments})` where `data_fp` hashes `{id, ver, anatomy, profiles, res, components.{plugin, capabilities, dependencies, attachments}}` | `CompositionEngine.invalidate_model(model_id)` |
| **Frontend Sculpt Generation Dedupe** | `src/workspaces/sculpt/modelGeneration.ts` + `Viewport3D.tsx` | `buildGenerationCacheKey`: `{modelId, resolution, components, includeBody, values, lipColor, lipIntensity, skinTone}` | Model switch or key mismatch |
| **Frontend Developer Preview Dedupe** | `src/workspaces/developer/developerPreview.ts` + `Viewport3D.tsx` | `buildDeveloperPreviewCacheKey(request)` (delegates to `buildGenerationCacheKey`) + `doesParameterSchemaChangeAffectPreview(lastDevDetail, matchingDetail, ...)` | Model switch, visible components change, or bound parameter default change |

### 4.2 Cache Risks & ANAT-224E.2A Resolution

1. **RESOLVED IN ANAT-224E.2A — Frontend Developer Preview Stale-Mesh Risk (`model_schema.py`, `loader.py`, `composition.py`, `modelGeneration.ts`, `developerPreview.ts`, `draftParameters.ts`):**
   - `compute_geometry_config_revision()` in `python_backend/schemas/model_schema.py` now computes a deterministic `sha256:<64-hex>` fingerprint across strictly geometry-relevant model inputs (`id`, `ver`, `coordinateSystem`, `anatomy`, `profiles`, `res`, and component geometry/plugin/attachment metadata) and is reused directly by `CompositionEngine._data_fingerprint()`.
   - `ModelSummary` and `ModelDetail` expose `geometryConfigRevision` without conflating it with `modelRevision`.
   - Frontend `buildGenerationCacheKey()`, `buildDeveloperPreviewCacheKey()`, and `doesParameterSchemaChangeAffectPreview()` incorporate `geometryConfigRevision` (preserving pre-hydration → post-hydration cache-key continuity for packaged `human` in Sculpt Mode), ensuring geometry-affecting edits trigger preview refresh while metadata-only (`ANAT-223`) and lifecycle-only (`ANAT-224D.3B/C`) edits preserve `100%` component cache hits.
2. **RESOLVED IN ANAT-224E.2A — `coordinateSystem` Included in Geometry Fingerprint:**
   - `compute_geometry_config_revision()` includes `coordinateSystem`, closing the attachment-metadata gap in `CompositionEngine._data_fingerprint()`.
3. **Maintained Change-Category Distinction for Cache Invalidation:**
   - **Geometry-affecting changes** (`anatomy.yaml`, `profiles.yaml`, `resolutions`, `coordinateSystem`, bound parameter defaults, component topology/capabilities): advance `geometryConfigRevision`, evict `ModelLoader`, `CompositionEngine`, and `CompiledMetricGraph`, and trigger Developer preview regeneration.
   - **Appearance-only changes** (`materials.yaml` `finishes`, palettes, `mtl` blocks): do **not** advance `geometryConfigRevision`, evict `ModelLoader` only (`invalidate_geometry_caches=False`), and skip backend geometry regeneration (exception: `materials.defaults.{skinTone, lipColor, lipIntensity}` affects head vertex colors when caller omits overrides, which already enters `_cache_key()` via `GenerationOptions`).
   - **Metadata-only / lifecycle-only changes** (`label`, `description`, `tags`, `deprecated`, `replacementParameter`): do **not** advance `geometryConfigRevision`, evict `ModelLoader` only, and achieve `100%` component cache hits (enforced by ANAT-224D.3B and verified in ANAT-224E.2A).

---

## 5. Three-Tier Validation Contracts

Schema-valid YAML does **not** guarantee valid 3D geometry (for example, valid finite coefficients can still invert a cross-section, collapse a radius to zero, explode a bounding box, or detach `body` from `neck_base`). Future ANAT-224E editing must enforce three distinct validation layers:

### Tier A — Schema Validation (Syntactic & Structural)
- Strict YAML loading via `python_backend/core/serialization/yaml_loader.py` (no tags, anchors, aliases, tabs, duplicate keys, `.inf`/`.nan`).
- Strict field allow-lists per target section (unknown keys rejected on edit; untouched unrelated YAML keys preserved verbatim).
- Exact type checks (`bool` never accepted as `int`/`float`; `int` required for counts/indices; finite `math.isfinite()` required for all numbers).
- Required key completeness: all keys consumed by the target plugin (e.g., all 60 `derivedHeadMetrics` keys, all 24 `derivedBodyMetrics` keys, all 26 `headSculpt` keys, all 19 `bodySculpt` keys, all 9 `torso.stations` indices, all 9 resolution keys per tier) must remain present.

### Tier B — Semantic Validation (Domain & Cross-Reference)
- **Derived Metric Expressions (`anatomy.yaml`):**
  - Parsed strictly via `CompiledMetricGraph` AST allow-list (`core/expressions.py`), never `eval`/`exec`.
  - Allowed input symbols restricted strictly to **bound numeric parameters** (`type in ("float", "integer") and binding_status != "unbound"`) plus sibling metrics in the same graph.
  - Zero circular dependencies (topological sort); zero name collisions with parameter IDs; must evaluate finitely at model defaults AND at representative bound extremes without division-by-zero, domain errors (`sqrt(<0)`), or overflow.
- **Anatomical Coefficients (`headSculpt`, `bodySculpt`, `ears`, `eyebrows`, `eyelashes`):**
  - Conservative per-field numeric bounds (e.g., positive divisors `thickRefHalfHeight > 0`, `eyeHalfWRatio > 0`, `lidRadiusRatio > 0`; bounded topology counts `strandCount ∈ [4, 200]`, `upperCount/lowerCount ∈ [2, 120]`, `segLen ∈ [1, 16]`; clamped proportions/ratios).
- **Profile Stations (`profiles.yaml` — Enforced in `ANAT-224E.4A` via `services/profile_validator.py` & `plugins/human/profile_schema.py`):**
  - Model-independent optional hooks on `ModelFamilyPlugin`: `get_profile_schema(model)` (default `None`) and `validate_profiles(model)` (default delegates to `validate_profile_schema_contract()` when a schema is declared, else `[]`). Zero human station counts or bounds are hardcoded in generic services; non-human plugins with or without profile schemas remain fully compatible.
  - Fixed human station counts locked to procedural plugin expectations: `head` (`15`), `body.torso` (`9`), `body.arm` (`9`), `body.leg` (`11`).
  - Normalized station ordering with documented tolerance `PROFILE_S_TOLERANCE = 1e-9`: finite strict numbers in `[0.0, 1.0]`, first station `s == 0.0`, last station `s == 1.0`, strictly increasing (`duplicate_station_s` vs `non_monotonic_station_s`); never silently sorted or repaired.
  - Numeric bounds & strict typing: rejects `NaN`/`±Inf`, booleans, zero/negative radii (`non_positive_value`), zero/negative divisors (`jawBaseRefWidth`, `chinBaseRefWidth` → `invalid_divisor`), `faceFlat`/`backFullness`/`flat` outside `[0.0, 0.5]`, and invalid `rxMin >= rxMax`.
  - Monotonic torso ratios: enforces `0 < chestRatio < ribsRatio < waistRatio < hipRatio < pelvisRatio <= 1.0` without clamping or reordering.
  - Structural & digit invariants: rejects unknown top-level/container/section/station keys and missing required fields; locks `head.neckJointStationIndex == 12`, `scaleAbs: true`, per-station symbolic landmarks (`y`, `zFront`), limb `mult` enum tags (`bicep`/`thick`/`forearm`/`hand`, `thigh`/`calf`/`foot`/`none`), and exact digit/toe tuple and array shapes (`4` fingers × 5-tuples, `5` toes × 3-tuples, 4-element `thumbRadii`/`fingerRadiiScale`/`toeRadiiScale`, 2-element flatten pairs).
  - Exact symbolic metric references (no substring matching): verifies every symbolic `y`/`zFront` landmark and `mult` tag belongs to the plugin's declared expression section (`derivedHeadMetrics` / `derivedBodyMetrics`) and that every required underlying metric key exists in `model.anatomy` at runtime.
  - **Editable Numeric Shaping & Read-Only Structural Guard (`ANAT-224E.4B`):** `build_profile_configuration_sections()` exposes plugin-declared editable profile sections (`profiles.head`, `profiles.body.torso`, `profiles.body.arm`, `profiles.body.leg` for `human`; any custom editable plugin schema automatically) with canonical indexed station patches (`{ profiles: { head: { stations: { "4": { rx: 0.78 } } } } }`), rejecting station list replacement, invalid indices (`invalid_station_index`), and read-only structural/topology fields (`s`, `neckJointStationIndex`, symbolic `y`/`zFront`, `mult`, `scaleAbs`, `digitSegsRatio`, `fingers`, `toes`, flatten/radii arrays → `400 read_only_field`), and persisting atomically to `profiles.yaml` via `DraftService.update_draft_files()` after full Tier A/B/C validation.
- **Materials & Resolutions (`materials.yaml`, `manifest.yaml`):**
  - Valid `#RRGGBB` hex colors, `lipIntensity ∈ [0.0, 1.0]`, `.mtl` RGB channels in `[0.0, 1.0]`, `Ns >= 0`, `d ∈ [0.0, 1.0]`.
  - Positive integer resolution segment counts with conservative upper bounds and total estimated vertex/triangle ceiling (e.g., preventing `radial * vertical` OOM).
- **Component & Attachment References:**
  - `validate_component_graph()` confirms every dependency exists, DAG is acyclic, and every `requires` attachment matches a single `provides` attachment with identical `name`, `kind`, and `space`.

### Tier C — Geometry-Output Validation (Post-Generation Verification)
Even if Tiers A and B pass, the candidate model must generate temporary geometry (at `low` resolution covering all model components, e.g., `includeBody: true`) and pass the geometry-output checks defined in Section 7 before preview display or commit.

---

## 6. Safe Preview and Commit Workflow Contract

`ANAT-224E.2A`, `ANAT-224E.2B`, and `ANAT-224E.3B` implement the complete non-destructive preview and atomic commit pipeline for both plugin-declared bounded numeric anatomical coefficients AND existing derived-metric expression formulas (strictly preserving metric keys and required outputs):
- **Isolated Preview (`ANAT-224E.2A` / `2B` / `3B`):** `POST /api/models/{model_id}/configuration/preview` (`python_backend/services/config_preview.py`), `previewDraftConfiguration()`, `createConfigurationPreviewGuard()` (`AbortController` + automatic stale `mesh.dispose()`), `isolated_metric_graph_evaluation()` (preventing `_GRAPH_CACHE` pollution alongside `CompositionEngine(max_cache_entries=0)`), and `Viewport3D`'s `previewOverrideMesh` (rendering low-res candidate geometry in Developer Mode while keeping `savedDevDecoded` intact for instant Discard restoration with zero camera jump).
- **Transactional Save (`ANAT-224E.2B` / `3B`):** `PATCH /api/models/{model_id}/configuration` (`DraftService.update_draft_configuration()` committing strictly via `DraftService.update_draft_files()`), re-verifying `expectedModelRevision` and re-running Tier A/B validation (including ANAT-224E.3A AST, cycle, complexity/depth, bound-numeric input, required-output, and representative boundary sampling checks) + isolated non-cached low-resolution Tier C geometry validation inside the unified draft transaction lock before staging `anatomy.yaml` (preserving unrelated YAML fields, topology counts, and plugin-private keys), committing atomically via immutable snapshots + `CURRENT`, advancing `modelRevision` and `geometryConfigRevision` (or returning `noOp: true` when values are unchanged), and surgically invalidating only the affected model's caches (`ModelLoader` + `CompositionEngine` + `CompiledMetricGraph`). On `409 revision_conflict`, the response includes `currentConfigurationSchema` so Developer Mode displays the latest server formula alongside preserved local edits.
- **Developer Mode Editor (`ANAT-224E.2B` / `3B`):** Schema-driven `DraftConfigurationEditor.tsx` & `draftConfiguration.ts` driven strictly by `ModelDetail.configurationSchema` (zero hardcoded human names), offering both numeric coefficient controls and a separate **Derived Metrics** formula editor (displaying read-only metric IDs, referenced parameters, referenced metrics, allowed functions, inline AST/boundary diagnostics, explicit **Preview Changes**, **Save**, **Discard**, unsaved-changes model-switch protection, read-only packaged/published display, unsupported-family notice, and HTTP `409 revision_conflict` recovery).

```mermaid
sequenceDiagram
  autonumber
  participant UI as Developer Editor UI
  participant API as Preview / Commit Endpoints
  participant Draft as DraftService (update_draft_files)
  participant Val as Schema + Semantic + Geometry Validator
  participant Comp as CompositionEngine (isolated)

  UI->>API: Load draft detail & capture expectedModelRevision
  Note over UI: User edits candidate coefficients / expressions
  UI->>API: POST /api/models/{id}/preview-config (expectedModelRevision, patch, requestSeq)
  API->>Val: Clone live ModelDefinition in memory (no disk write) & apply candidate patch
  API->>Val: Run Tier A (Schema) + Tier B (Semantic) validation
  API->>Comp: Generate temporary preview with use_cache=false (isolated, never mutates LRU)
  Comp-->>Val: Generated AssemblyResult
  Val->>Val: Run Tier C (Geometry-Output validation: errors, warnings, info)
  API-->>UI: Return preview meshes (or diagnostics) + validation report + echoed requestSeq
  Note over UI: Discard response if requestSeq / selectedModelId / draftRevision is stale
  UI->>API: PATCH /api/models/{id}/anatomy (or config endpoint) with expectedModelRevision
  API->>Draft: Acquire unified draft lock -> verify expectedModelRevision
  Draft->>Val: Revalidate Tier A + B + C inside lock against live snapshot
  Draft->>Draft: Stage YAML -> load_model_definition() -> commit immutable snapshot -> flip CURRENT
  Draft->>Draft: Invalidate ModelLoader + CompositionEngine + CompiledMetricGraph for model_id only
  Draft-->>UI: Return 200 + new modelRevision + new geometryConfigRevision + refreshed ModelDetail
  UI->>UI: Refresh Developer Mode schema, preview, and catalog without affecting Sculpt Mode
```

### Key Isolation & Concurrency Guarantees
1. **Zero Disk Mutation on Preview:** Candidate edits are applied strictly to a deep-copied in-memory `ModelDefinition` (never written to `ANATOMIA_DATA_DIR/models/drafts/` or packaged `data/models/`). Preview generation passes `use_cache=False` so temporary candidate geometry never pollutes `CompositionEngine`'s shared LRU cache.
2. **Stale Preview Prevention (Frontend):** Every preview request uses `AbortController` + a monotonic sequence guard (`createAsyncRequestGuard()` keyed by `modelId` + `editSessionSeq`). Any response arriving after the user switches models, switches drafts, discards edits, or submits a newer preview is ignored and its Three.js geometries are immediately disposed.
3. **TOCTOU Prevention on Commit:** Commit does **not** trust an earlier preview result. Inside `DraftService.update_draft_files()`'s unified per-draft lock (`service_lock` → `draft_storage.draft_lock`), the backend verifies `expectedModelRevision`, re-applies the patch to the live snapshot, re-runs Tier A, Tier B, and Tier C validation, commits atomically via immutable snapshots + `CURRENT`, and rolls back completely on any failure.
4. **Conflict Recovery:** Stale commits return HTTP `409 Conflict` (`code: "revision_conflict"`, `currentModelRevision`, current config snapshot) preserving local unsaved edits in Developer Mode with explicit **Reload latest** / **Retry with my edits** controls.
5. **Sculpt Mode Isolation:** Developer Mode previews and draft commits never touch Sculpt `selectedModelId`, Sculpt parameter values, Sculpt undo/redo history, or packaged models.

---

## 7. Geometry-Output Validation Requirements (Tier C — Implemented in ANAT-224E.2A)

`python_backend/core/mesh.py:MeshData.validate()` only verifies array length divisibility, matching UV/normal/color counts, `max(indices) < v_count`, and finite `bbox_min`/`bbox_max` — it can miss `NaN` vertex positions when `positions[0]` is finite (because `NaN < min_x` and `NaN > max_x` are both `False` in `compute_bounding_box()`).

`ANAT-224E.2A` implemented `python_backend/services/geometry_validator.py` (`validate_mesh()`, `validate_assembly_geometry()`, `GeometryValidationReport`) to inspect every generated `ComponentOutput` and classify findings into `error` (blocking), `warning`, and `info` (using baseline-aware polar-cap degeneracy thresholds: `<= 7%` info, `> 7%` warning, `> 25%` blocking error, accommodating normal `6.25%` low-res human ear polar caps with zero false warnings):

| Check | Failure Condition | Severity | Notes |
| :--- | :--- | :---: | :--- |
| **Non-finite vertex coordinates** | Any `NaN` or `±Inf` in `mesh.positions` | **Blocking Error** | Must scan all `positions`, not only `bbox_min`/`bbox_max`. |
| **Invalid triangle indices** | `len(indices) % 3 != 0`, empty required mesh, or any index `< 0` or `>= vertex_count` | **Blocking Error** | Prevents WebGL out-of-bounds buffer crashes. |
| **Non-finite normals or UVs or vertex colors** | Any `NaN`/`±Inf` in `normals`, `uvs`, or `colors` | **Blocking Error** | Corrupts shading, lighting, and OBJ export. |
| **Excessive vertex / triangle counts** | Exceeds configured safety budget (e.g., `> 250,000` verts or `> 500,000` tris at `high`, or `> 60,000` verts at `low`) | **Blocking Error** | Protects pure-Python memory & WebGL stability. |
| **Invalid component attachments** | Missing required `AttachmentPoint`, non-finite `position`/`rotation`/`scale`/`dimensions`, non-positive `scale` (`<= 0`), extreme position offset (`|coord| > 100.0`), mismatched `coordinateSystem` (`units`/`upAxis`/`forwardAxis`/`handedness`), or non-positive attachment radii (`rx <= 0`, `rzFront <= 0`, `rzBack <= 0`) | **Blocking Error** | Enforced in `geometry_validator.py:_validate_attachment()` (`ANAT-224E.4A`) to prevent broken cross-component assembly and coordinate mismatches. |
| **Broken head/body alignment** | Torso top ring (`iv = 0`) inspected against `neck_base`: blocking errors (`broken_neck_alignment`, `detached_head_body_seam`, `neck_seam_radius_mismatch`) when vertical delta `> 0.45`, raw attachment gap `> 0.60`, horizontal X/Z offset `> 0.35`, bust detachment `> 0.15`, or `rx`/`rz` span ratios outside `[0.50, 1.60]`; warnings (`neck_alignment_drift`, `neck_seam_radius_drift`) for vertical delta in `(0.22, 0.45]`, horizontal drift in `(0.12, 0.35]`, or ratios outside `[0.80, 1.25]`; informational (`neck_seam_alignment_info`) when aligned within tolerance (packaged baseline: vertical delta `0.0000`, horizontal offset `0.0001`, `rx`/`rz` ratio `0.990`) | **Blocking Error** (severed) / **Warning** (mild drift) / **Info** (aligned) | Enforced in `HumanFamilyPlugin.validate_assembly_geometry()` (`ANAT-224E.4A`); thresholds calibrated against packaged `human` baseline (`neck_rx ≈ 0.45`, `neckScale = 0.99`). |
| **Extreme bounding boxes** | Overall bbox extent `< 1e-4` (collapsed) or `> 100.0` studio meters (exploded) | **Blocking Error** (collapsed/extreme) / **Warning** (unusual scale) | Catches runaway formulas/coefficients before commit. |
| **Zero-length normals** | Normals with length `< 1e-6` outside pole caps | **Warning** | Indicates collapsed quads or inverted smooth shading. |
| **Degenerate triangles** | Repeated vertex index `(a == b)` or near-zero triangle area (`area < 1e-10`) exceeding baseline pole-cap tolerance | **Warning** (above baseline) / **Informational** (expected polar caps) | Note: lofted poles/caps naturally contain small/fan triangles; compare against baseline tolerance rather than failing valid pole fans. |
| **Unexpected topology changes** | Vertex or triangle count differs from prior revision when editing a non-topology field (e.g., `headSculpt` or `derivedHeadMetrics`) | **Warning** (or **Informational** when editing `resolutions`, `strandCount`, `upperCount`, `lowerCount`, `segLen`) | Flags unintended topology side effects immediately. |
| **Summary metrics** | Delta in vertex/triangle counts, bounding box extents, `groundY`, and generation latency | **Informational** | Surfaced in Developer preview panel to guide authoring. |

---

## 8. Model-Independent Extensibility Strategy (Plugin Hooks Implemented in ANAT-224E.2A)

To avoid coupling ANAT-224E to human-specific anatomy while reusing the existing `PluginRegistry` (`python_backend/models/registry.py`) and `ModelFamilyPlugin` (`python_backend/models/base.py`) without inventing a new plugin framework:

1. **Optional Plugin Configuration Schema Hooks on `ModelFamilyPlugin` (Implemented in `ANAT-224E.2A`):**
   - Optional backward-compatible methods on `ModelFamilyPlugin` (`python_backend/models/base.py`) default to safe read-only / empty implementations so existing and minimal synthetic plugins like `OrbFamilyPlugin` keep working with zero changes:
     - `get_configuration_schema(model: ModelDefinition) -> Dict[str, Any]`: Declares editable configuration sections (`anatomy.headSculpt`, `anatomy.bodySculpt`, `anatomy.ears`, non-topology `anatomy.eyebrows` & `anatomy.eyelashes` floats for `HumanFamilyPlugin`), field types, conservative bounds, UI labels, effects, and read-only structural/topology/expression/profile/material/resolution/component sections.
     - `validate_configuration(model: ModelDefinition) -> List[Dict[str, Any]]`: Runs family-specific Tier B semantic rules (bounded finite numeric checks, required key checks, topology/expression/profile/material read-only guards) on top of core Tier A checks.
     - `validate_assembly_geometry(model: ModelDefinition, assembly: AssemblyResult) -> List[Dict[str, Any]]`: Family-specific Tier C checks (`HumanFamilyPlugin` verifies `neck_base` seam alignment, torso vertical attachment, eye transforms, and body `soleY`/`topY` grounding) layered on top of generic mesh checks in `geometry_validator.py`.
     - `get_expression_sections(model: ModelDefinition) -> List[str]`: Declares which config sections contain AST expressions referencing parameters (`["derivedHeadMetrics", "derivedBodyMetrics"]` for `HumanFamilyPlugin`) so loaders and dependency analyzers stay model-independent.
2. **Metadata-Driven Frontend Editor (Implemented in `ANAT-224E.2B`):**
   - `ModelService.get_model_detail()` and `DraftService._build_model_detail_json()` attach `configurationSchema` from `ModelFamilyPlugin.get_configuration_schema(model)` directly onto `ModelDetail`. Developer Mode renders `DraftConfigurationEditor` strictly from this metadata with **zero** hardcoded human section names, field labels, or head/body assumptions. Models whose plugin does not declare editable configuration sections display a clean unsupported notice.
3. **Strict Preservation of Unknown Fields:**
   - Any YAML section or key not declared by the plugin's configuration schema is classified as **E (UNKNOWN)**, never exposed as editable, rejected on patch attempts, and preserved verbatim during YAML serialization.
