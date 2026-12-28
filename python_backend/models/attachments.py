"""Neutral shared attachment contract decoupling generator components.

Replaces the body generator's direct import of the face generator's
`NeckJointInfo` dataclass with a model-agnostic `AttachmentPoint` contract
carrying coordinate-system conventions, transform, and cross-section dimensions.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, Tuple


class AttachmentError(ValueError):
    """Raised when component attachment contracts are missing or incompatible."""


@dataclass(frozen=True)
class AttachmentPoint:
    name: str
    kind: str  # e.g. "elliptic_ring", "socket", "point"
    position: Tuple[float, float, float]
    rotation: Tuple[float, float, float] = (0.0, 0.0, 0.0)  # Euler XYZ radians
    scale: Tuple[float, float, float] = (1.0, 1.0, 1.0)
    dimensions: Dict[str, float] = field(default_factory=dict)
    space: str = "world"  # "local" | "world"
    units: str = "studio_meters"
    up_axis: str = "Y"
    forward_axis: str = "+Z"
    handedness: str = "right"

    def to_json(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "kind": self.kind,
            "position": list(self.position),
            "rotation": list(self.rotation),
            "scale": list(self.scale),
            "dimensions": dict(self.dimensions),
            "space": self.space,
            "units": self.units,
            "upAxis": self.up_axis,
            "forwardAxis": self.forward_axis,
            "handedness": self.handedness,
        }

    def to_legacy_neck_joint_dict(self) -> Dict[str, float]:
        """Compatibility adapter for existing API consumers expecting `neckJoint`."""
        return {
            "y": self.position[1],
            "rx": float(self.dimensions.get("rx", 0.0)),
            "rzFront": float(self.dimensions.get("rzFront", 0.0)),
            "rzBack": float(self.dimensions.get("rzBack", 0.0)),
            "zCenter": self.position[2],
        }


def make_neck_base_attachment(
    y: float,
    rx: float,
    rz_front: float,
    rz_back: float,
    z_center: float,
    space: str = "world",
) -> AttachmentPoint:
    return AttachmentPoint(
        name="neck_base",
        kind="elliptic_ring",
        position=(0.0, y, z_center),
        rotation=(0.0, 0.0, 0.0),
        scale=(1.0, 1.0, 1.0),
        dimensions={"rx": rx, "rzFront": rz_front, "rzBack": rz_back},
        space=space,
    )


def validate_attachment_compatibility(
    provided: AttachmentPoint,
    required_name: str,
    required_kind: str,
    required_space: str,
) -> None:
    if provided.name != required_name:
        raise AttachmentError(f"Attachment name mismatch: expected '{required_name}', got '{provided.name}'.")
    if provided.kind != required_kind:
        raise AttachmentError(
            f"Attachment '{required_name}' kind mismatch: expected '{required_kind}', got '{provided.kind}'."
        )
    if provided.space != required_space:
        raise AttachmentError(
            f"Attachment '{required_name}' space mismatch: expected '{required_space}', got '{provided.space}'."
        )
