"""Pure-Python standard-library safe Wavefront OBJ parser and validator (ANAT-301B).

Strictly validates uploaded Wavefront OBJ bytes without executing file content,
reading external files (`mtllib`/`usemtl` are recorded as ignored untrusted metadata),
or mutating source bytes.

Documented Parser Policies:
- Encoding: Strict UTF-8 (optional leading UTF-8 BOM stripped). Embedded NUL bytes
  and invalid UTF-8 sequences are rejected.
- Line continuations (`\\` at end of line): Rejected to avoid ambiguous line-folding.
- Supported records: `v` (3 or 4 finite floats; 4th homogeneous w != 0), `vt` (1..3
  finite floats), `vn` (3 finite floats), `f` (positive 1-based or negative relative
  indices in `v`, `v/vt`, `v//vn`, `v/vt/vn`), `o`, `g`, `s`, comments (`#`), and
  ignored untrusted `mtllib` / `usemtl` declarations.
- Forbidden directives: `call` and `csh` are explicitly rejected (`forbidden_obj_directive`).
- Unsupported records: Free-form curves/surfaces (`vp`, `cstype`, `curv`, `surf`, etc.),
  lines (`l`), points (`p`), and unknown keywords are rejected (`unsupported_obj_record`).
- Triangulation policy (`fan_ordered`): Triangles produce 1 triangle; quads and N-gons
  (up to `max_face_vertices`) are fan-triangulated from vertex 0 `(0, i, i+1)` for
  complexity accounting and degeneracy checks without modifying source bytes.
- Duplicate geometry & degenerate faces: Exact duplicate vertex positions are counted
  informational-only; zero-area triangles (area < 1e-12) produce a non-blocking warning,
  except when ALL triangles are degenerate (`all_faces_degenerate` blocking error).
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_MAX_OBJ_BYTES = 10 * 1024 * 1024  # 10 MiB
DEFAULT_MAX_OBJ_LINES = 2_000_000
DEFAULT_MAX_OBJ_VERTICES = 250_000
DEFAULT_MAX_OBJ_FACES = 500_000
DEFAULT_MAX_OBJ_TRIANGLES = 500_000
DEFAULT_MAX_FACE_VERTICES = 64
DEFAULT_MAX_COORDINATE_ABS = 1_000_000.0
_DEGENERATE_AREA_SQ_EPS = 1e-24  # (2 * area)^2 < 4e-24 => area < 1e-12
_MAX_DIAGNOSTICS = 64
_MAX_IGNORED_MAT_REFS = 32
_MAX_MAT_REF_LEN = 128

_FORBIDDEN_DIRECTIVES = frozenset({"call", "csh"})
_UNSUPPORTED_KNOWN_RECORDS = frozenset(
    {
        "vp",
        "cstype",
        "deg",
        "bmat",
        "step",
        "curv",
        "curv2",
        "surf",
        "parm",
        "trim",
        "hole",
        "scrv",
        "sp",
        "end",
        "con",
        "l",
        "p",
        "mg",
        "bevel",
        "c_interp",
        "d_interp",
        "lod",
        "shadow_obj",
        "trace_obj",
        "ctech",
        "stech",
    }
)


@dataclass(frozen=True)
class ObjParserLimits:
    """Configurable resource budgets for safe Wavefront OBJ validation."""

    max_bytes: int = DEFAULT_MAX_OBJ_BYTES
    max_lines: int = DEFAULT_MAX_OBJ_LINES
    max_vertices: int = DEFAULT_MAX_OBJ_VERTICES
    max_faces: int = DEFAULT_MAX_OBJ_FACES
    max_triangles: int = DEFAULT_MAX_OBJ_TRIANGLES
    max_face_vertices: int = DEFAULT_MAX_FACE_VERTICES
    max_coordinate_abs: float = DEFAULT_MAX_COORDINATE_ABS


@dataclass
class ObjValidationResult:
    """Structured outcome of validating a raw Wavefront OBJ payload."""

    valid: bool
    metadata: Dict[str, Any] = field(default_factory=dict)
    errors: List[Dict[str, Any]] = field(default_factory=list)
    warnings: List[Dict[str, Any]] = field(default_factory=list)
    info: List[Dict[str, Any]] = field(default_factory=list)
    source_vertices: List[Tuple[float, float, float]] = field(default_factory=list)
    source_faces: List[Tuple[int, ...]] = field(default_factory=list)

    def to_diagnostics_json(self) -> Dict[str, Any]:
        return {
            "valid": self.valid,
            "errors": list(self.errors),
            "warnings": list(self.warnings),
            "info": list(self.info),
            "summary": {
                "errorCount": len(self.errors),
                "warningCount": len(self.warnings),
                "infoCount": len(self.info),
            },
        }


def _diag(
    severity: str,
    code: str,
    message: str,
    *,
    line: Optional[int] = None,
) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "severity": severity,
        "code": code,
        "message": message,
    }
    if line is not None:
        out["line"] = line
    return out


def _sanitize_untrusted_token(raw: str) -> str:
    cleaned = "".join(
        ch for ch in raw.strip() if ord(ch) >= 0x20 and ord(ch) != 0x7F
    )
    if len(cleaned) > _MAX_MAT_REF_LEN:
        cleaned = cleaned[:_MAX_MAT_REF_LEN]
    return cleaned


def _parse_finite_float(
    token: str,
    *,
    max_abs: float,
    line_no: int,
    errors: List[Dict[str, Any]],
    record_label: str,
) -> Optional[float]:
    try:
        val = float(token)
    except ValueError:
        errors.append(
            _diag(
                "error",
                "malformed_vertex_record" if record_label == "vertex" else f"malformed_{record_label}_record",
                f"Line {line_no}: non-numeric value in {record_label} record.",
                line=line_no,
            )
        )
        return None
    if not math.isfinite(val):
        errors.append(
            _diag(
                "error",
                "non_finite_coordinate",
                f"Line {line_no}: non-finite coordinate (NaN/Infinity) in {record_label} record.",
                line=line_no,
            )
        )
        return None
    if abs(val) > max_abs:
        errors.append(
            _diag(
                "error",
                "coordinate_out_of_bounds",
                f"Line {line_no}: coordinate magnitude exceeds safety limit ({max_abs}).",
                line=line_no,
            )
        )
        return None
    return val


def _resolve_obj_index(
    raw_token: str,
    current_count: int,
    *,
    kind: str,
    line_no: int,
    errors: List[Dict[str, Any]],
) -> Optional[int]:
    try:
        idx = int(raw_token)
    except ValueError:
        errors.append(
            _diag(
                "error",
                "malformed_face_record",
                f"Line {line_no}: non-integer {kind} index in face record.",
                line=line_no,
            )
        )
        return None

    if idx == 0:
        errors.append(
            _diag(
                "error",
                "zero_face_index",
                f"Line {line_no}: OBJ {kind} index 0 is invalid (indices are 1-based or negative).",
                line=line_no,
            )
        )
        return None

    if idx > 0:
        zero_based = idx - 1
    else:
        zero_based = current_count + idx

    if zero_based < 0 or zero_based >= current_count:
        errors.append(
            _diag(
                "error",
                "face_index_out_of_range",
                f"Line {line_no}: OBJ {kind} index {idx} is out of range for {current_count} defined {kind}(s).",
                line=line_no,
            )
        )
        return None
    return zero_based


def _triangle_double_area_sq(
    p0: Tuple[float, float, float],
    p1: Tuple[float, float, float],
    p2: Tuple[float, float, float],
) -> float:
    ax = p1[0] - p0[0]
    ay = p1[1] - p0[1]
    az = p1[2] - p0[2]
    bx = p2[0] - p0[0]
    by = p2[1] - p0[1]
    bz = p2[2] - p0[2]
    cx = ay * bz - az * by
    cy = az * bx - ax * bz
    cz = ax * by - ay * bx
    return cx * cx + cy * cy + cz * cz


def parse_and_validate_obj(
    raw_bytes: bytes,
    *,
    limits: Optional[ObjParserLimits] = None,
    collect_topology: bool = False,
) -> ObjValidationResult:
    """Parse and strictly validate raw Wavefront OBJ bytes under bounded budgets.

    When ``collect_topology`` is True and the payload is valid, ``source_vertices``
    and ``source_faces`` preserve exact original-order source vertices and polygon
    vertex index tuples without welding or reordering.
    """
    cfg = limits or ObjParserLimits()
    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []
    info: List[Dict[str, Any]] = []

    if not isinstance(raw_bytes, (bytes, bytearray)) or len(raw_bytes) == 0:
        errors.append(
            _diag("error", "empty_asset_payload", "Uploaded OBJ payload is empty.")
        )
        return ObjValidationResult(valid=False, errors=errors)

    byte_len = len(raw_bytes)
    if byte_len > cfg.max_bytes:
        errors.append(
            _diag(
                "error",
                "asset_size_exceeded",
                f"Uploaded OBJ payload ({byte_len} bytes) exceeds maximum allowed size ({cfg.max_bytes} bytes).",
            )
        )
        return ObjValidationResult(valid=False, errors=errors)

    if b"\x00" in raw_bytes:
        errors.append(
            _diag(
                "error",
                "binary_nul_byte_rejected",
                "Uploaded OBJ payload contains binary NUL bytes and is not valid UTF-8 Wavefront OBJ text.",
            )
        )
        return ObjValidationResult(valid=False, errors=errors)

    try:
        text = bytes(raw_bytes).decode("utf-8")
    except UnicodeDecodeError:
        errors.append(
            _diag(
                "error",
                "invalid_utf8_encoding",
                "Uploaded OBJ payload is not valid UTF-8 text.",
            )
        )
        return ObjValidationResult(valid=False, errors=errors)

    if text.startswith("\ufeff"):
        text = text[1:]

    vertices: List[Tuple[float, float, float]] = []
    source_faces: List[Tuple[int, ...]] = []
    seen_vertices: set[Tuple[float, float, float]] = set()
    duplicate_vertex_count = 0
    texcoord_count = 0
    normal_count = 0
    face_count = 0
    triangle_count = 0
    quad_count = 0
    ngon_count = 0
    degenerate_face_count = 0
    object_names: List[str] = []
    group_names: List[str] = []
    ignored_mat_refs: List[str] = []
    ignored_mat_set: set[str] = set()

    min_x = math.inf
    min_y = math.inf
    min_z = math.inf
    max_x = -math.inf
    max_y = -math.inf
    max_z = -math.inf

    line_no = 0
    for raw_line in text.splitlines():
        line_no += 1
        if line_no > cfg.max_lines:
            errors.append(
                _diag(
                    "error",
                    "line_budget_exceeded",
                    f"OBJ exceeds maximum allowed line budget ({cfg.max_lines}).",
                    line=line_no,
                )
            )
            break

        # Strip inline comment first, then inspect for disallowed line continuation
        stripped_comment = raw_line.split("#", 1)[0]
        rstripped = stripped_comment.rstrip()
        if not rstripped:
            continue

        if rstripped.endswith("\\"):
            errors.append(
                _diag(
                    "error",
                    "unsupported_line_continuation",
                    f"Line {line_no}: backslash line continuations are not supported.",
                    line=line_no,
                )
            )
            if len(errors) >= _MAX_DIAGNOSTICS:
                break
            continue

        tokens = rstripped.split()
        if not tokens:
            continue
        keyword = tokens[0]

        if keyword == "v":
            if len(vertices) >= cfg.max_vertices:
                errors.append(
                    _diag(
                        "error",
                        "vertex_budget_exceeded",
                        f"Line {line_no}: vertex count exceeds maximum allowed budget ({cfg.max_vertices}).",
                        line=line_no,
                    )
                )
                break
            if len(tokens) not in (4, 5):
                errors.append(
                    _diag(
                        "error",
                        "malformed_vertex_record",
                        f"Line {line_no}: vertex record 'v' requires 3 coordinates (or 4 with homogeneous w).",
                        line=line_no,
                    )
                )
                if len(errors) >= _MAX_DIAGNOSTICS:
                    break
                continue
            x = _parse_finite_float(tokens[1], max_abs=cfg.max_coordinate_abs, line_no=line_no, errors=errors, record_label="vertex")
            y = _parse_finite_float(tokens[2], max_abs=cfg.max_coordinate_abs, line_no=line_no, errors=errors, record_label="vertex")
            z = _parse_finite_float(tokens[3], max_abs=cfg.max_coordinate_abs, line_no=line_no, errors=errors, record_label="vertex")
            w_ok = True
            if len(tokens) == 5:
                w = _parse_finite_float(tokens[4], max_abs=cfg.max_coordinate_abs, line_no=line_no, errors=errors, record_label="vertex")
                if w is None:
                    w_ok = False
                elif w == 0.0:
                    w_ok = False
                    errors.append(
                        _diag(
                            "error",
                            "malformed_vertex_record",
                            f"Line {line_no}: homogeneous vertex weight w cannot be zero.",
                            line=line_no,
                        )
                    )
                elif x is not None and y is not None and z is not None:
                    x, y, z = x / w, y / w, z / w
                    if not (math.isfinite(x) and math.isfinite(y) and math.isfinite(z)):
                        w_ok = False
                        errors.append(
                            _diag(
                                "error",
                                "non_finite_coordinate",
                                f"Line {line_no}: normalized vertex coordinate is non-finite.",
                                line=line_no,
                            )
                        )
            if x is None or y is None or z is None or not w_ok:
                if len(errors) >= _MAX_DIAGNOSTICS:
                    break
                continue
            coord = (x, y, z)
            if coord in seen_vertices:
                duplicate_vertex_count += 1
            else:
                seen_vertices.add(coord)
            vertices.append(coord)
            if x < min_x:
                min_x = x
            if x > max_x:
                max_x = x
            if y < min_y:
                min_y = y
            if y > max_y:
                max_y = y
            if z < min_z:
                min_z = z
            if z > max_z:
                max_z = z
            continue

        if keyword == "vt":
            if len(tokens) not in (2, 3, 4):
                errors.append(
                    _diag(
                        "error",
                        "malformed_texcoord_record",
                        f"Line {line_no}: texture coordinate 'vt' requires 1 to 3 numeric values.",
                        line=line_no,
                    )
                )
                if len(errors) >= _MAX_DIAGNOSTICS:
                    break
                continue
            ok_vt = True
            for tok in tokens[1:]:
                if _parse_finite_float(tok, max_abs=cfg.max_coordinate_abs, line_no=line_no, errors=errors, record_label="texcoord") is None:
                    ok_vt = False
            if ok_vt:
                texcoord_count += 1
            elif len(errors) >= _MAX_DIAGNOSTICS:
                break
            continue

        if keyword == "vn":
            if len(tokens) != 4:
                errors.append(
                    _diag(
                        "error",
                        "malformed_normal_record",
                        f"Line {line_no}: vertex normal 'vn' requires exactly 3 numeric values.",
                        line=line_no,
                    )
                )
                if len(errors) >= _MAX_DIAGNOSTICS:
                    break
                continue
            ok_vn = True
            for tok in tokens[1:]:
                if _parse_finite_float(tok, max_abs=cfg.max_coordinate_abs, line_no=line_no, errors=errors, record_label="normal") is None:
                    ok_vn = False
            if ok_vn:
                normal_count += 1
            elif len(errors) >= _MAX_DIAGNOSTICS:
                break
            continue

        if keyword == "f":
            if face_count >= cfg.max_faces:
                errors.append(
                    _diag(
                        "error",
                        "face_budget_exceeded",
                        f"Line {line_no}: face count exceeds maximum allowed budget ({cfg.max_faces}).",
                        line=line_no,
                    )
                )
                break
            face_verts_raw = tokens[1:]
            poly_len = len(face_verts_raw)
            if poly_len < 3:
                errors.append(
                    _diag(
                        "error",
                        "insufficient_face_vertices",
                        f"Line {line_no}: face record requires at least 3 vertices (found {poly_len}).",
                        line=line_no,
                    )
                )
                if len(errors) >= _MAX_DIAGNOSTICS:
                    break
                continue
            if poly_len > cfg.max_face_vertices:
                errors.append(
                    _diag(
                        "error",
                        "polygon_complexity_exceeded",
                        f"Line {line_no}: face has {poly_len} vertices, exceeding maximum polygon complexity ({cfg.max_face_vertices}).",
                        line=line_no,
                    )
                )
                if len(errors) >= _MAX_DIAGNOSTICS:
                    break
                continue

            tri_addition = poly_len - 2
            if triangle_count + tri_addition > cfg.max_triangles:
                errors.append(
                    _diag(
                        "error",
                        "triangle_budget_exceeded",
                        f"Line {line_no}: triangulated face count exceeds maximum triangle budget ({cfg.max_triangles}).",
                        line=line_no,
                    )
                )
                break

            face_v_indices: List[int] = []
            face_ok = True
            seen_face_verts: set[int] = set()
            for corner in face_verts_raw:
                parts = corner.split("/")
                if len(parts) > 3 or not parts[0]:
                    errors.append(
                        _diag(
                            "error",
                            "malformed_face_record",
                            f"Line {line_no}: invalid face vertex reference '{corner[:32]}'.",
                            line=line_no,
                        )
                    )
                    face_ok = False
                    break
                v_idx = _resolve_obj_index(
                    parts[0], len(vertices), kind="vertex", line_no=line_no, errors=errors
                )
                if v_idx is None:
                    face_ok = False
                    break
                if v_idx in seen_face_verts:
                    errors.append(
                        _diag(
                            "error",
                            "duplicate_face_vertex_index",
                            f"Line {line_no}: face references the same vertex index more than once.",
                            line=line_no,
                        )
                    )
                    face_ok = False
                    break
                seen_face_verts.add(v_idx)

                if len(parts) >= 2 and parts[1]:
                    if _resolve_obj_index(
                        parts[1], texcoord_count, kind="texcoord", line_no=line_no, errors=errors
                    ) is None:
                        face_ok = False
                        break
                if len(parts) == 3 and parts[2]:
                    if _resolve_obj_index(
                        parts[2], normal_count, kind="normal", line_no=line_no, errors=errors
                    ) is None:
                        face_ok = False
                        break

                face_v_indices.append(v_idx)

            if not face_ok:
                if len(errors) >= _MAX_DIAGNOSTICS:
                    break
                continue

            face_count += 1
            if collect_topology:
                source_faces.append(tuple(face_v_indices))
            triangle_count += tri_addition
            if poly_len == 4:
                quad_count += 1
            elif poly_len > 4:
                ngon_count += 1

            # Deterministic fan triangulation `(0, i, i+1)` degeneracy check
            p0 = vertices[face_v_indices[0]]
            for i in range(1, poly_len - 1):
                p1 = vertices[face_v_indices[i]]
                p2 = vertices[face_v_indices[i + 1]]
                if _triangle_double_area_sq(p0, p1, p2) < _DEGENERATE_AREA_SQ_EPS:
                    degenerate_face_count += 1
            continue

        if keyword in ("mtllib", "usemtl"):
            # Untrusted external material/library reference: NEVER open, read, or execute!
            ref_value = _sanitize_untrusted_token(" ".join(tokens[1:]))
            entry = f"{keyword}:{ref_value}" if ref_value else keyword
            if entry not in ignored_mat_set and len(ignored_mat_refs) < _MAX_IGNORED_MAT_REFS:
                ignored_mat_set.add(entry)
                ignored_mat_refs.append(entry)
            continue

        if keyword == "o":
            name = _sanitize_untrusted_token(" ".join(tokens[1:]))
            if name and len(object_names) < 32 and name not in object_names:
                object_names.append(name)
            continue

        if keyword == "g":
            name = _sanitize_untrusted_token(" ".join(tokens[1:]))
            if name and len(group_names) < 32 and name not in group_names:
                group_names.append(name)
            continue

        if keyword == "s":
            # Smoothing group declaration (non-geometric metadata)
            continue

        if keyword in _FORBIDDEN_DIRECTIVES:
            errors.append(
                _diag(
                    "error",
                    "forbidden_obj_directive",
                    f"Line {line_no}: OBJ directive '{keyword}' is forbidden for security reasons.",
                    line=line_no,
                )
            )
            if len(errors) >= _MAX_DIAGNOSTICS:
                break
            continue

        if keyword in _UNSUPPORTED_KNOWN_RECORDS or not keyword.isalpha():
            errors.append(
                _diag(
                    "error",
                    "unsupported_obj_record",
                    f"Line {line_no}: unsupported OBJ record '{_sanitize_untrusted_token(keyword)[:32]}'.",
                    line=line_no,
                )
            )
            if len(errors) >= _MAX_DIAGNOSTICS:
                break
            continue

        errors.append(
            _diag(
                "error",
                "unsupported_obj_record",
                f"Line {line_no}: unrecognized OBJ directive '{_sanitize_untrusted_token(keyword)[:32]}'.",
                line=line_no,
            )
        )
        if len(errors) >= _MAX_DIAGNOSTICS:
            break

    if not errors:
        if len(vertices) == 0:
            errors.append(
                _diag("error", "empty_mesh_vertices", "OBJ file contains no vertex ('v') records.")
            )
        if face_count == 0:
            errors.append(
                _diag("error", "empty_mesh_faces", "OBJ file contains no face ('f') records.")
            )
        elif triangle_count > 0 and degenerate_face_count >= triangle_count:
            errors.append(
                _diag(
                    "error",
                    "all_faces_degenerate",
                    "All triangulated faces in the OBJ mesh have zero area.",
                )
            )

    if ignored_mat_refs:
        warnings.append(
            _diag(
                "warning",
                "external_material_reference_ignored",
                f"Ignored {len(ignored_mat_refs)} external material declaration(s) (mtllib/usemtl); external files are never loaded.",
            )
        )
    if 0 < degenerate_face_count < triangle_count:
        warnings.append(
            _diag(
                "warning",
                "degenerate_faces_detected",
                f"Detected {degenerate_face_count} degenerate zero-area triangulated face(s).",
            )
        )
    if ngon_count > 0:
        info.append(
            _diag(
                "info",
                "ngon_faces_triangulated",
                f"Mesh contains {ngon_count} N-gon face(s) (>4 vertices) evaluated with deterministic fan triangulation.",
            )
        )
    if duplicate_vertex_count > 0:
        info.append(
            _diag(
                "info",
                "duplicate_vertices_present",
                f"Detected {duplicate_vertex_count} duplicate vertex position(s); source bytes preserved verbatim.",
            )
        )

    valid = len(errors) == 0
    metadata: Dict[str, Any] = {}
    if valid:
        metadata = {
            "vertexCount": len(vertices),
            "texcoordCount": texcoord_count,
            "normalCount": normal_count,
            "faceCount": face_count,
            "triangleCount": triangle_count,
            "quadCount": quad_count,
            "ngonCount": ngon_count,
            "degenerateFaceCount": degenerate_face_count,
            "duplicateVertexCount": duplicate_vertex_count,
            "triangulationPolicy": "fan_ordered",
            "bboxMin": [round(min_x, 6), round(min_y, 6), round(min_z, 6)],
            "bboxMax": [round(max_x, 6), round(max_y, 6), round(max_z, 6)],
            "objectNames": object_names,
            "groupNames": group_names,
            "ignoredMaterialReferences": ignored_mat_refs,
            "warningCodes": [w["code"] for w in warnings],
        }

    return ObjValidationResult(
        valid=valid,
        metadata=metadata,
        errors=errors,
        warnings=warnings,
        info=info,
        source_vertices=vertices if (valid and collect_topology) else [],
        source_faces=source_faces if (valid and collect_topology) else [],
    )
