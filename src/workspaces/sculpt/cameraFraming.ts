import * as THREE from 'three';
import type {
  DecodedComponentMeshPart,
  DecodedModelMesh,
  MeshTransform,
} from '../../api/backendClient';
import type { CameraViewId } from '../../types/faceParams';

export interface ModelBoundsSummary {
  valid: boolean;
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  size: [number, number, number];
  radius: number;
  groundY: number;
}

export interface CameraPose {
  pos: [number, number, number];
  target: [number, number, number];
  distance: number;
}

export interface ViewportClipAndLightRange {
  near: number;
  far: number;
  minDistance: number;
  maxDistance: number;
  fogDensity: number;
  floorScale: number;
  shadowExtent: number;
  shadowNear: number;
  shadowFar: number;
  keyLightPos: [number, number, number];
  keyLightTarget: [number, number, number];
}

const INVALID_BOUNDS: ModelBoundsSummary = {
  valid: false,
  min: [0, 0, 0],
  max: [0, 0, 0],
  center: [0, 0, 0],
  size: [0, 0, 0],
  radius: 0,
  groundY: -1.78,
};

function normalizeDir(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

const VIEW_DIRECTIONS: Record<CameraViewId, [number, number, number]> = {
  threeQuarter: normalizeDir(0.52, 0.16, 0.84),
  front: normalizeDir(0, 0.06, 1.0),
  profile: normalizeDir(1.0, 0.05, 0.02),
  back: normalizeDir(-0.05, 0.07, -1.0),
  top: normalizeDir(0.02, 0.92, 0.39),
};

function isFiniteTuple3(v: readonly [number, number, number]): boolean {
  return Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);
}

function buildPartTransformMatrix(
  transform: MeshTransform | undefined,
  fallbackUniformScale: number
): THREE.Matrix4 | null {
  const px = transform?.position ? transform.position[0] : 0;
  const py = transform?.position ? transform.position[1] : 0;
  const pz = transform?.position ? transform.position[2] : 0;

  const rx = transform?.rotation ? transform.rotation[0] : 0;
  const ry = transform?.rotation ? transform.rotation[1] : 0;
  const rz = transform?.rotation ? transform.rotation[2] : 0;

  let sx = fallbackUniformScale;
  let sy = fallbackUniformScale;
  let sz = fallbackUniformScale;
  if (typeof transform?.scale === 'number') {
    sx = transform.scale;
    sy = transform.scale;
    sz = transform.scale;
  } else if (Array.isArray(transform?.scale)) {
    sx = transform.scale[0];
    sy = transform.scale[1];
    sz = transform.scale[2];
  }

  if (
    !Number.isFinite(px) ||
    !Number.isFinite(py) ||
    !Number.isFinite(pz) ||
    !Number.isFinite(rx) ||
    !Number.isFinite(ry) ||
    !Number.isFinite(rz) ||
    !Number.isFinite(sx) ||
    !Number.isFinite(sy) ||
    !Number.isFinite(sz)
  ) {
    return null;
  }

  const pos = new THREE.Vector3(px, py, pz);
  const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'XYZ'));
  const scale = new THREE.Vector3(sx, sy, sz);
  return new THREE.Matrix4().compose(pos, quat, scale);
}

function computePartLocalBox(
  part: DecodedComponentMeshPart
): { box: THREE.Box3; fallbackScale: number } | null {
  if (part.geometry) {
    const posAttr = part.geometry.getAttribute('position');
    if (!posAttr || posAttr.count === 0) {
      return null;
    }
    const box = new THREE.Box3();
    const point = new THREE.Vector3();
    for (let i = 0; i < posAttr.count; i++) {
      const x = posAttr.getX(i);
      const y = posAttr.getY(i);
      const z = posAttr.getZ(i);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        return null;
      }
      point.set(x, y, z);
      box.expandByPoint(point);
    }
    if (box.isEmpty()) {
      return null;
    }
    return { box, fallbackScale: 1 };
  }

  if (part.primitive?.kind === 'sphere') {
    const radius = part.primitive.radius;
    if (!Number.isFinite(radius) || radius <= 0) {
      return null;
    }
    const box = new THREE.Box3(
      new THREE.Vector3(-1, -1, -1),
      new THREE.Vector3(1, 1, 1)
    );
    const fallbackScale = part.transform?.scale === undefined ? radius : 1;
    return { box, fallbackScale };
  }

  return null;
}

/**
 * Computes world-space axis-aligned bounds across every renderable part of a
 * decoded model, incorporating each component's transform (position, rotation,
 * and scale). Safely rejects empty, degenerate, or non-finite geometry.
 */
export function computeDecodedModelBounds(decoded: DecodedModelMesh): ModelBoundsSummary {
  if (!decoded || !Array.isArray(decoded.parts) || decoded.parts.length === 0) {
    return { ...INVALID_BOUNDS };
  }

  const totalBox = new THREE.Box3();

  for (const part of decoded.parts) {
    const local = computePartLocalBox(part);
    if (!local) continue;

    const matrix = buildPartTransformMatrix(part.transform, local.fallbackScale);
    if (!matrix) continue;

    const worldBox = local.box.clone().applyMatrix4(matrix);
    if (
      worldBox.isEmpty() ||
      !isFiniteTuple3([worldBox.min.x, worldBox.min.y, worldBox.min.z]) ||
      !isFiniteTuple3([worldBox.max.x, worldBox.max.y, worldBox.max.z])
    ) {
      continue;
    }

    totalBox.union(worldBox);
  }

  if (totalBox.isEmpty()) {
    return { ...INVALID_BOUNDS };
  }

  const min: [number, number, number] = [totalBox.min.x, totalBox.min.y, totalBox.min.z];
  const max: [number, number, number] = [totalBox.max.x, totalBox.max.y, totalBox.max.z];
  if (!isFiniteTuple3(min) || !isFiniteTuple3(max)) {
    return { ...INVALID_BOUNDS };
  }

  const centerVec = totalBox.getCenter(new THREE.Vector3());
  const sizeVec = totalBox.getSize(new THREE.Vector3());
  const radius = 0.5 * sizeVec.length();

  if (
    !Number.isFinite(radius) ||
    radius <= 1e-6 ||
    !isFiniteTuple3([centerVec.x, centerVec.y, centerVec.z]) ||
    !isFiniteTuple3([sizeVec.x, sizeVec.y, sizeVec.z])
  ) {
    return { ...INVALID_BOUNDS };
  }

  return {
    valid: true,
    min,
    max,
    center: [centerVec.x, centerVec.y, centerVec.z],
    size: [sizeVec.x, sizeVec.y, sizeVec.z],
    radius,
    groundY: min[1],
  };
}

/**
 * Calculates a safe studio camera pose that frames any model cleanly in the
 * viewport based on its world-space bounds, camera FOV, viewport aspect ratio,
 * and bottom dock visibility. Falls back to safe studio defaults when bounds
 * are empty or invalid.
 */
export function computeBoundsCameraPose(
  bounds: ModelBoundsSummary | null | undefined,
  view: CameraViewId,
  fovDeg = 34,
  aspect = 16 / 9,
  dockOpen = true
): CameraPose {
  const dir = VIEW_DIRECTIONS[view] ?? VIEW_DIRECTIONS.threeQuarter;

  if (!bounds || !bounds.valid) {
    const fallbackDistance = 4.9;
    const dockShift = dockOpen ? -0.34 : 0.04;
    return {
      pos: [
        dir[0] * fallbackDistance,
        dir[1] * fallbackDistance + 0.15,
        dir[2] * fallbackDistance,
      ],
      target: [0, -0.25 + dockShift, 0],
      distance: fallbackDistance,
    };
  }

  const safeFov = Number.isFinite(fovDeg) ? Math.min(90, Math.max(15, fovDeg)) : 34;
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? Math.min(3.5, Math.max(0.4, aspect)) : 16 / 9;

  const vHalfFov = (safeFov * Math.PI) / 360;
  const hHalfFov = Math.atan(Math.tan(vHalfFov) * safeAspect);
  const fitHalfFov = Math.min(vHalfFov, hHalfFov);

  const effectiveRadius = Math.max(bounds.radius, 0.05);
  const rawDistance = (effectiveRadius / Math.sin(fitHalfFov)) * 1.28;
  const distance = Math.min(320, Math.max(0.35, rawDistance));

  const verticalSpan = Math.max(bounds.size[1], effectiveRadius);
  const dockShiftY = dockOpen ? -verticalSpan * 0.14 : verticalSpan * 0.02;

  const [cx, cy, cz] = bounds.center;
  const target: [number, number, number] = [cx, cy + dockShiftY, cz];
  const pos: [number, number, number] = [
    cx + dir[0] * distance,
    cy + dir[1] * distance,
    cz + dir[2] * distance,
  ];

  return { pos, target, distance };
}

/**
 * Derives camera clipping planes, orbit distance limits, fog density, floor
 * scale, and shadow frustum bounds scaled safely for non-human models.
 */
export function computeViewportClipAndLightRange(
  bounds: ModelBoundsSummary | null | undefined
): ViewportClipAndLightRange {
  if (!bounds || !bounds.valid) {
    return {
      near: 0.1,
      far: 160,
      minDistance: 2.0,
      maxDistance: 56,
      fogDensity: 0.055,
      floorScale: 1,
      shadowExtent: 2.6,
      shadowNear: 1,
      shadowFar: 20,
      keyLightPos: [3.4, 4.2, 4.0],
      keyLightTarget: [0, 0, 0],
    };
  }

  const r = Math.max(bounds.radius, 0.05);
  const [cx, cy, cz] = bounds.center;

  const near = Math.min(1.0, Math.max(0.005, r * 0.02));
  const far = Math.max(160, r * 60);
  const minDistance = Math.max(0.12, r * 0.65);
  const maxDistance = Math.max(24, r * 18);
  const fogDensity = Math.min(0.055, Math.max(0.0025, 0.08 / Math.max(r, 1.45)));

  const footprint = Math.max(bounds.size[0], bounds.size[2], r);
  const floorScale = Math.min(12, Math.max(0.25, footprint / 1.8));

  const shadowExtent = Math.max(1.2, r * 1.85);
  const lightDist = Math.max(3.5, r * 3.4);
  const keyLightPos: [number, number, number] = [
    cx + lightDist * 0.62,
    cy + lightDist * 0.78,
    cz + lightDist * 0.72,
  ];
  const shadowNear = Math.max(0.1, lightDist * 0.15);
  const shadowFar = Math.max(20, lightDist * 3.2);

  return {
    near,
    far,
    minDistance,
    maxDistance,
    fogDensity,
    floorScale,
    shadowExtent,
    shadowNear,
    shadowFar,
    keyLightPos,
    keyLightTarget: [cx, cy, cz],
  };
}
