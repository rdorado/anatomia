"""Core mesh container, lofting primitives, validation, and binary serialization.

Contains no model-specific anatomical logic.
"""

from __future__ import annotations

import base64
import math
from array import array
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from .math_utils import catmull_rom, clamp, lerp, sign, smoothstep

_PI = math.pi


class MeshValidationError(ValueError):
    """Raised when a generated mesh violates structural or numeric invariants."""


@dataclass
class MeshData:
    positions: array  # float32
    uvs: array  # float32
    indices: array  # uint32
    normals: Optional[array] = None  # float32
    colors: Optional[array] = None  # float32
    bbox_min: Tuple[float, float, float] = (0.0, 0.0, 0.0)
    bbox_max: Tuple[float, float, float] = (0.0, 0.0, 0.0)

    @property
    def vertex_count(self) -> int:
        return len(self.positions) // 3

    @property
    def triangle_count(self) -> int:
        return len(self.indices) // 3

    def compute_vertex_normals(self) -> None:
        pos = self.positions
        idx = self.indices
        n_floats = len(pos)
        norm = [0.0] * n_floats
        n_idx = len(idx)

        for i in range(0, n_idx, 3):
            ia = idx[i] * 3
            ib = idx[i + 1] * 3
            ic = idx[i + 2] * 3

            ax = pos[ia]
            ay = pos[ia + 1]
            az = pos[ia + 2]

            bx = pos[ib]
            by = pos[ib + 1]
            bz = pos[ib + 2]

            cx = pos[ic]
            cy = pos[ic + 1]
            cz = pos[ic + 2]

            cbx = cx - bx
            cby = cy - by
            cbz = cz - bz
            abx = ax - bx
            aby = ay - by
            abz = az - bz

            nx = cby * abz - cbz * aby
            ny = cbz * abx - cbx * abz
            nz = cbx * aby - cby * abx

            norm[ia] += nx
            norm[ia + 1] += ny
            norm[ia + 2] += nz
            norm[ib] += nx
            norm[ib + 1] += ny
            norm[ib + 2] += nz
            norm[ic] += nx
            norm[ic + 1] += ny
            norm[ic + 2] += nz

        sqrt = math.sqrt
        for i in range(0, n_floats, 3):
            nx = norm[i]
            ny = norm[i + 1]
            nz = norm[i + 2]
            length = sqrt(nx * nx + ny * ny + nz * nz)
            if length > 1e-12:
                inv = 1.0 / length
                norm[i] = nx * inv
                norm[i + 1] = ny * inv
                norm[i + 2] = nz * inv

        self.normals = array("f", norm)

    def compute_bounding_box(self) -> None:
        pos = self.positions
        if not pos:
            self.bbox_min = (0.0, 0.0, 0.0)
            self.bbox_max = (0.0, 0.0, 0.0)
            return
        min_x = max_x = pos[0]
        min_y = max_y = pos[1]
        min_z = max_z = pos[2]
        for i in range(3, len(pos), 3):
            x = pos[i]
            y = pos[i + 1]
            z = pos[i + 2]
            if x < min_x:
                min_x = x
            elif x > max_x:
                max_x = x
            if y < min_y:
                min_y = y
            elif y > max_y:
                max_y = y
            if z < min_z:
                min_z = z
            elif z > max_z:
                max_z = z
        self.bbox_min = (min_x, min_y, min_z)
        self.bbox_max = (max_x, max_y, max_z)

    def finalize(self) -> "MeshData":
        self.compute_vertex_normals()
        self.compute_bounding_box()
        return self

    def validate(self, name: str = "mesh") -> None:
        if len(self.positions) % 3 != 0:
            raise MeshValidationError(f"{name}: positions length must be divisible by 3.")
        if len(self.indices) % 3 != 0:
            raise MeshValidationError(f"{name}: indices length must be divisible by 3.")
        v_count = self.vertex_count
        if len(self.uvs) != v_count * 2:
            raise MeshValidationError(f"{name}: uvs length ({len(self.uvs)}) does not match {v_count * 2}.")
        if self.normals is not None and len(self.normals) != v_count * 3:
            raise MeshValidationError(f"{name}: normals length mismatch.")
        if self.colors is not None and len(self.colors) != v_count * 3:
            raise MeshValidationError(f"{name}: colors length mismatch.")
        if self.indices and max(self.indices) >= v_count:
            raise MeshValidationError(f"{name}: index out of bounds (max={max(self.indices)}, verts={v_count}).")
        for c in (*self.bbox_min, *self.bbox_max):
            if not math.isfinite(c):
                raise MeshValidationError(f"{name}: non-finite bounding box coordinate.")

    def to_payload(self) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "vertexCount": self.vertex_count,
            "triangleCount": self.triangle_count,
            "positions": base64.b64encode(self.positions.tobytes()).decode("ascii"),
            "uvs": base64.b64encode(self.uvs.tobytes()).decode("ascii"),
            "indices": base64.b64encode(self.indices.tobytes()).decode("ascii"),
            "bboxMin": [self.bbox_min[0], self.bbox_min[1], self.bbox_min[2]],
            "bboxMax": [self.bbox_max[0], self.bbox_max[1], self.bbox_max[2]],
        }
        if self.normals is not None:
            payload["normals"] = base64.b64encode(self.normals.tobytes()).decode("ascii")
        if self.colors is not None:
            payload["colors"] = base64.b64encode(self.colors.tobytes()).decode("ascii")
        return payload


def merge_meshes(meshes: Sequence[MeshData]) -> MeshData:
    positions = array("f")
    uvs = array("f")
    colors = array("f")
    indices = array("I")
    v_off = 0

    for g in meshes:
        v_count = g.vertex_count
        positions.extend(g.positions)
        if len(g.uvs) == v_count * 2:
            uvs.extend(g.uvs)
        else:
            uvs.extend([0.0] * (v_count * 2))
        if g.colors is not None and len(g.colors) == v_count * 3:
            colors.extend(g.colors)
        else:
            colors.extend([1.0, 0.96, 0.93] * v_count)
        if v_off == 0:
            indices.extend(g.indices)
        else:
            indices.extend(i + v_off for i in g.indices)
        v_off += v_count

    return MeshData(positions=positions, uvs=uvs, colors=colors, indices=indices).finalize()


def build_uv_sphere(
    radius: float,
    width_segments: int,
    height_segments: int,
    center: Tuple[float, float, float],
    rotate_y: float = -math.pi * 0.5,
) -> MeshData:
    """Three.js-compatible SphereGeometry rotated around Y and translated."""
    ws = max(3, int(width_segments))
    hs = max(2, int(height_segments))
    cos_r = math.cos(rotate_y)
    sin_r = math.sin(rotate_y)
    cx, cy, cz = center

    positions = array("f")
    uvs = array("f")
    indices = array("I")
    grid: List[List[int]] = []
    index = 0

    for iy in range(hs + 1):
        row: List[int] = []
        v = iy / hs
        theta = v * math.pi
        sin_theta = math.sin(theta)
        cos_theta = math.cos(theta)
        v_offset = 0.0
        if iy == 0:
            v_offset = 0.5 / ws
        elif iy == hs:
            v_offset = -0.5 / ws

        for ix in range(ws + 1):
            u = ix / ws
            phi = u * math.pi * 2.0
            lx = -radius * math.cos(phi) * sin_theta
            ly = radius * cos_theta
            lz = radius * math.sin(phi) * sin_theta

            rx = lx * cos_r + lz * sin_r + cx
            ry = ly + cy
            rz = -lx * sin_r + lz * cos_r + cz
            positions.extend((rx, ry, rz))
            uvs.extend((u + v_offset, 1.0 - v))
            row.append(index)
            index += 1
        grid.append(row)

    for iy in range(hs):
        for ix in range(ws):
            a = grid[iy][ix + 1]
            b = grid[iy][ix]
            c = grid[iy + 1][ix]
            d = grid[iy + 1][ix + 1]
            if iy != 0:
                indices.extend((a, b, d))
            if iy != hs - 1:
                indices.extend((b, c, d))

    return MeshData(positions=positions, uvs=uvs, indices=indices).finalize()


@dataclass
class LoftStation:
    s: float
    x: float
    y: float
    z: float
    rx: float
    rzFront: float
    rzBack: float
    flat: float


def sample_loft(stations: List[LoftStation], s: float, min_radius: float = 0.01) -> LoftStation:
    sc = clamp(s, 0.0, 1.0)
    n = len(stations)
    idx = 0
    for i in range(n - 1):
        if stations[i].s <= sc <= stations[i + 1].s:
            idx = i
            break
    i0 = max(0, idx - 1)
    i1 = idx
    i2 = min(n - 1, idx + 1)
    i3 = min(n - 1, idx + 2)

    span = stations[i2].s - stations[i1].s
    t = clamp((sc - stations[i1].s) / span, 0.0, 1.0) if span > 1e-6 else 0.0
    s0, s1, s2, s3 = stations[i0], stations[i1], stations[i2], stations[i3]
    return LoftStation(
        s=sc,
        x=catmull_rom(s0.x, s1.x, s2.x, s3.x, t),
        y=catmull_rom(s0.y, s1.y, s2.y, s3.y, t),
        z=catmull_rom(s0.z, s1.z, s2.z, s3.z, t),
        rx=max(min_radius, catmull_rom(s0.rx, s1.rx, s2.rx, s3.rx, t)),
        rzFront=max(min_radius, catmull_rom(s0.rzFront, s1.rzFront, s2.rzFront, s3.rzFront, t)),
        rzBack=max(min_radius, catmull_rom(s0.rzBack, s1.rzBack, s2.rzBack, s3.rzBack, t)),
        flat=clamp(catmull_rom(s0.flat, s1.flat, s2.flat, s3.flat, t), 0.0, 0.5),
    )


DeformerFn = Callable[[float, float, float, float, float, float], Tuple[float, float, float]]


def loft_tube_geometry(
    stations: List[LoftStation],
    radial_segs: int,
    vertical_segs: int,
    capped: bool = True,
    deformer: Optional[DeformerFn] = None,
) -> MeshData:
    vert_count = (vertical_segs + 1) * (radial_segs + 1) + (2 if capped else 0)
    positions = [0.0] * (vert_count * 3)
    uvs = [0.0] * (vert_count * 2)
    colors = [0.0] * (vert_count * 3)

    u_table = []
    for iu in range(radial_segs + 1):
        u = iu / radial_segs
        theta = (u * 2.0 - 1.0) * _PI
        u_table.append((u, math.sin(theta), math.cos(theta)))

    stride = radial_segs + 1
    for iv in range(vertical_segs + 1):
        t = iv / vertical_segs
        st = sample_loft(stations, t)
        p = 1.0 - st.flat * 0.24
        end_shade = smoothstep(0.0, 0.12, t) * smoothstep(1.0, 0.92, t)
        shade = lerp(0.92, 1.0, end_shade)
        cr = shade
        cg = 0.96 * shade
        cb = 0.93 * shade
        row_off = iv * stride

        for iu, (u, sin_t, cos_t) in enumerate(u_table):
            x = st.x + st.rx * (max(0.0, abs(sin_t)) ** p) * sign(sin_t)
            y = st.y
            z = st.z + st.rzFront * (max(0.0, cos_t) ** p) if cos_t >= 0.0 else st.z - st.rzBack * (max(0.0, -cos_t) ** p)
            if deformer is not None:
                x, y, z = deformer(x, y, z, t, cos_t, sin_t)

            idx = row_off + iu
            p3 = idx * 3
            p2 = idx * 2
            positions[p3] = x
            positions[p3 + 1] = y
            positions[p3 + 2] = z
            uvs[p2] = u
            uvs[p2 + 1] = 1.0 - t
            colors[p3] = cr
            colors[p3 + 1] = cg
            colors[p3 + 2] = cb

    indices = array("I")
    for iv in range(vertical_segs):
        row = iv * stride
        for iu in range(radial_segs):
            a = row + iu
            b = a + stride
            c = b + 1
            d = a + 1
            indices.extend((a, b, d, b, c, d))

    if capped:
        top_cap = (vertical_segs + 1) * stride
        bot_cap = top_cap + 1
        first = stations[0]
        last = stations[-1]

        tp3 = top_cap * 3
        positions[tp3] = first.x
        positions[tp3 + 1] = first.y
        positions[tp3 + 2] = first.z
        uvs[top_cap * 2] = 0.5
        uvs[top_cap * 2 + 1] = 1.0
        colors[tp3] = 0.94
        colors[tp3 + 1] = 0.90
        colors[tp3 + 2] = 0.88

        bp3 = bot_cap * 3
        positions[bp3] = last.x
        positions[bp3 + 1] = last.y
        positions[bp3 + 2] = last.z
        uvs[bot_cap * 2] = 0.5
        uvs[bot_cap * 2 + 1] = 0.0
        colors[bp3] = 0.90
        colors[bp3 + 1] = 0.86
        colors[bp3 + 2] = 0.84

        for iu in range(radial_segs):
            indices.extend((top_cap, iu, iu + 1))
        last_row = vertical_segs * stride
        for iu in range(radial_segs):
            indices.extend((bot_cap, last_row + iu + 1, last_row + iu))

    return MeshData(
        positions=array("f", positions),
        uvs=array("f", uvs),
        colors=array("f", colors),
        indices=indices,
    ).finalize()


def build_tapered_tube(
    points: List[Tuple[float, float, float]],
    radii: List[float],
    radial_segs: int,
    vertical_segs: int = 10,
    flatten_z: float = 1.0,
    flatten_x: float = 1.0,
    flat: float = 0.08,
) -> MeshData:
    n_pts = len(points)
    stations = [
        LoftStation(
            s=i / (n_pts - 1),
            x=points[i][0],
            y=points[i][1],
            z=points[i][2],
            rx=radii[i] * flatten_x,
            rzFront=radii[i] * flatten_z,
            rzBack=radii[i] * flatten_z,
            flat=flat,
        )
        for i in range(n_pts)
    ]
    return loft_tube_geometry(stations, radial_segs, vertical_segs, True)
