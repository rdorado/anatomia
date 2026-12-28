"""Compatibility re-exports from `python_backend.core.math_utils` and `python_backend.core.mesh`."""

from __future__ import annotations

from .core.math_utils import (
    catmull_rom,
    clamp,
    gauss,
    gauss2,
    hash01,
    hex_to_linear_rgb,
    lerp,
    sign,
    smoothstep,
)
from .core.mesh import MeshData, build_uv_sphere, merge_meshes

__all__ = [
    "MeshData",
    "build_uv_sphere",
    "catmull_rom",
    "clamp",
    "gauss",
    "gauss2",
    "hash01",
    "hex_to_linear_rgb",
    "lerp",
    "merge_meshes",
    "sign",
    "smoothstep",
]
