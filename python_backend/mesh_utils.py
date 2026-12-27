"""Shared pure-Python mesh container, math helpers, normal computation, and packing."""

from __future__ import annotations

import base64
import math
from array import array
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence, Tuple


def clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else hi if v > hi else v


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def smoothstep(edge0: float, edge1: float, x: float) -> float:
    t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def gauss(d: float, sigma: float) -> float:
    r = d / sigma
    return math.exp(-0.5 * r * r)


def gauss2(dx: float, dy: float, sx: float, sy: float) -> float:
    rx = dx / sx
    ry = dy / sy
    return math.exp(-0.5 * (rx * rx + ry * ry))


def sign(x: float) -> float:
    if x > 0.0:
        return 1.0
    if x < 0.0:
        return -1.0
    return 0.0


def hash01(n: float) -> float:
    x = math.sin(n * 127.1 + 311.7) * 43758.5453123
    return x - math.floor(x)


def catmull_rom(p0: float, p1: float, p2: float, p3: float, t: float) -> float:
    t2 = t * t
    t3 = t2 * t
    return 0.5 * (
        2.0 * p1
        + (-p0 + p2) * t
        + (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2
        + (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3
    )


def _srgb_to_linear(c: float) -> float:
    return c * 0.0773993808 if c < 0.04045 else (c * 0.9478672986 + 0.0521327014) ** 2.4


def hex_to_linear_rgb(hex_color: str) -> Tuple[float, float, float]:
    h = hex_color.lstrip("#")
    if len(h) != 6:
        return (1.0, 1.0, 1.0)
    try:
        r = int(h[0:2], 16) / 255.0
        g = int(h[2:4], 16) / 255.0
        b = int(h[4:6], 16) / 255.0
    except ValueError:
        return (1.0, 1.0, 1.0)
    return (_srgb_to_linear(r), _srgb_to_linear(g), _srgb_to_linear(b))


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
