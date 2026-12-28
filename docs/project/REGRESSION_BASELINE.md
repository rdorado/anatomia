# Regression Baseline

**Milestone:** Phase 1 — Milestone 1.1 (Stabilize the Foundation)  
**Fixture File:** `python_backend/tests/fixtures/baseline.json` (version `1`, **687,281 bytes**, **never regenerated** during Milestone 1.1)  
**Capture Script:** `python_backend/tests/capture_baseline.py` (pre-refactor generators: `face_generator.py`, `body_generator.py`, `params.py`, `mesh_utils.py`)

---

## Coverage Matrix

### 1. Deterministic Fixture Cases (`fixtures/baseline.json` — 11 cases, 112 meshes)

| Case ID | Resolution | Components | Parameters | Verified Attributes |
| --- | --- | --- | --- | --- |
| `defaults_low_head` | `low` | `head` | Defaults | Positions, UVs, indices, normals, colors SHA-256; bbox; eye transforms; `neckJoint`; `bustBottomY` |
| `defaults_low_full` | `low` | `head` + `body` | Defaults | Above + torso/arms/legs SHA-256; `soleY`; `topY` |
| `defaults_medium_head` | `medium` | `head` | Defaults | Same as `defaults_low_head` |
| `defaults_medium_full` | `medium` | `head` + `body` | Defaults | Same as `defaults_low_full` |
| `defaults_high_head` | `high` | `head` | Defaults | Same as `defaults_low_head` |
| `defaults_high_full` | `high` | `head` + `body` | Defaults | Same as `defaults_low_full` |
| `extreme_min_low_full` | `low` | `head` + `body` | Min bounds (`headScaleX/Y=-0.8`, `height=-0.8`) | Full geometry & attachment match |
| `extreme_max_low_full` | `low` | `head` + `body` | Max bounds (`headScaleX/Y=0.8`, `height=0.8`) | Full geometry & attachment match |
| `feminine_medium_full` | `medium` | `head` + `body` | Built-in `feminine` preset | Full geometry & attachment match |
| `masculine_medium_full` | `medium` | `head` + `body` | Built-in `masculine` preset | Full geometry & attachment match |
| `sylvan_low_head` | `low` | `head` | Built-in `sylvan` preset | Full geometry & attachment match |

### 2. Supplemental Legacy-Equivalence & Component Coverage (`test_components_and_export.py`)

- **Extra presets & non-default tinting:** `balanced`, `athletic`, and `editorial` presets compared directly against legacy `build_head_bust()` and `build_character_body()` with varied `skinTone`, `lipColor`, and `lipIntensity` values (SHA-256 positions, vertex colors, torso positions).
- **Body-only behavior:** `components/body.yaml` declares `dependencies: [head]` and requires `neck_base`. `CompositionEngine` automatically resolves `head` when only `body` is requested. Direct `HumanBodyPlugin.generate()` invocation with a synthetic `AttachmentPoint` matches full-assembly output identically; omitting `neck_base` raises `KeyError`.
- **Attachment alignment:** Verifies `body.metadata["topY"]` aligns within `0.25` studio meters of `neck_base.position[1]`.
- **OBJ/MTL export validation:** Custom OBJ/MTL parser checks object headers (`Head_Neck`, `Head_Bust`, `Ear_*`, `Eye_*`, `Eyebrow_*`, `Eyelash_*`, `Torso`, `Arm_*`, `Leg_*`), finite coordinates, 1-based vertex/UV/normal index bounds, triangle counts, `mtllib`/`usemtl` references, optional part toggles, and `sanitize_filename()`.
- **Preset storage & migration:** Sparse serialization, legacy `{face, body}` flattening + `migrate_all_legacy_records()`, `MigrationSpec` renames/removed/defaults, corrupt JSON handling, atomic `.tmp` replacement, and cross-model isolation.

---

## Performance & Memory Baselines

Measured cleanly on Python `3.11.2` (Linux x86_64, pure stdlib) with `tracemalloc` **isolated** from timing runs:

### Generation Timing (Cache Miss, No `tracemalloc`)

| Configuration | Vertices | Triangles | Clean Miss Time (`ms`) | `baseline.json` Legacy Time (`ms`) |
| --- | ---: | ---: | ---: | ---: |
| `low_head` | 7,286 | 12,284 | `269.4` | `311.69` |
| `low_full` | 12,805 | 22,468 | `343.8` | `32,542.54`* |
| `medium_head` | 19,176 | 35,768 | `648.0` | `77,665.12`* |
| `medium_full` | 34,361 | 65,036 | `870.7` | `929.45` |
| `high_head` | 31,654 | 60,448 | `1,217.5` | `1,403.85` |
| `high_full` | 54,589 | 105,076 | `1,540.4` | `1,926.91` |

\* **`baseline.json` outlier note:** `defaults_low_full` (`32,542.54 ms`, `peakKB: 1746.4`) and `defaults_medium_head` (`77,665.12 ms`, `peakKB: 5748.8`) were recorded with `tracemalloc` active during capture and are severely distorted by tracing overhead. Do not use those two entries as timing targets. `baseline.json` itself was intentionally left unmodified.

### Cache Hit vs Miss (`low_full`)

- **Cache miss (`head` + `body`):** `357.9 ms`
- **Cache hit (`head` + `body`):** `0.82 ms` (~436× faster)

### Isolated Peak Python Allocations (`tracemalloc`)

Measured separately from timing in `test_performance_baseline.py` (routine suite profiles `low_full` only to keep test duration fast; `medium_full` and `high_full` measured during Milestone 1.1 baseline run):

| Configuration | Peak Traced Memory |
| --- | ---: |
| `low_full` | `1.71 MiB` |
| `medium_full` | `5.60 MiB` |
| `high_full` | `9.23 MiB` |

---

## Re-Running Checks

```bash
npm run test:backend   # Includes all 11 baseline fixture comparisons + performance/memory run
npm run test           # Runs backend, frontend, and E2E suites
```

Do **not** run `python3 -m python_backend.tests.capture_baseline` to overwrite `fixtures/baseline.json` merely to make failing tests pass.
