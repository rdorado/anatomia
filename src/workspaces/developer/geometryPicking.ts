/**
 * Pure, testable interactive vertex, edge, and face picking engine for Developer Mode
 * imported Wavefront OBJ previews (Phase 2.4 — ANAT-303B).
 *
 * Architectural Invariants:
 * - Maps all viewport hits strictly to canonical source element identities:
 *     vertex -> v:<source_index>
 *     edge   -> e:<canonical_edge_index> (source polygon perimeter edges ONLY; never fan diagonals)
 *     face   -> f:<source_polygon_index> (mapped via provenance.triangleToSourceFace; never GPU/triangle ID)
 * - Validates every hit through ANAT-303A `validateGeometryElementReference()` against
 *   the active `GeometrySelectionScope` (`modelId`, `assetId`, `contentSha256`,
 *   `topologySchemaVersion === "1.0"`, and authoritative source counts).
 * - Disables picking in Partial Inspection Mode (`preview.isPartial === true`), when
 *   geometry is disposed, when preview/scope identity mismatches, or outside Developer Mode
 *   imported previews.
 * - Strictly read-only: never mutates `BufferGeometry`, `modelRevision`,
 *   `geometryConfigRevision`, `isDirty`, procedural caches, or Sculpt Mode.
 * - Visibility & Occlusion Policy:
 *   - Face picking uses `THREE.DoubleSide` to match the displayed imported surface (`importedSolidMat`
 *     / `importedPolyFaceMat`), selecting the nearest hit (tie-broken by smallest `sourceFaceIndex`).
 *   - Vertex and edge picking default to `occlusionMode = 'surface'` when the shaded surface is
 *     visible (testing only the tiny screen-threshold candidate set against the shaded mesh to reject
 *     occluded back-side elements) and `occlusionMode = 'through'` when in wireframe-only modes
 *     where back-side wireframe geometry is visually exposed (tie-broken deterministically by
 *     `(screenDistancePx, hitDistance, sourceIndex)`).
 */

import * as THREE from 'three';
import type { WorkspaceId } from '../WorkspaceTypes';
import {
  addGeometryElement,
  areGeometrySelectionScopesEqual,
  clearGeometrySelectionKind,
  formatGeometryElementId,
  isGeometryElementKind,
  isValidGeometrySelectionScope,
  removeGeometryElement,
  selectGeometryElement,
  toggleGeometryElement,
  validateGeometryElementReference,
  type GeometryElementKind,
  type GeometryElementReference,
  type GeometrySelectionScope,
  type GeometrySelectionState,
} from './geometrySelection';
import {
  DEFAULT_IMPORTED_MESH_BUDGETS,
  EXPECTED_TOPOLOGY_IDENTITY_SCOPE,
  EXPECTED_TOPOLOGY_SCHEMA_VERSION,
  type DecodedImportedMeshPreview,
  type DeveloperPreviewSource,
} from './importedMeshPreview';

/** Screen-space hit radius in CSS pixels for source vertex picking (scale- and DPR-independent). */
export const DEFAULT_VERTEX_PICK_THRESHOLD_PX = 10;

/** Screen-space perpendicular hit threshold in CSS pixels for canonical edge picking. */
export const DEFAULT_EDGE_PICK_THRESHOLD_PX = 7;

/** Maximum pointer travel in CSS pixels from pointerdown to pointerup classified as a click (not orbit/drag). */
export const DEFAULT_CLICK_DRAG_THRESHOLD_PX = 4;

/** Interactive picking budget ceilings (matching full-render budgets; partial previews are disabled). */
export const MAX_INTERACTIVE_PICK_VERTICES = DEFAULT_IMPORTED_MESH_BUDGETS.maxFullRenderVertices;
export const MAX_INTERACTIVE_PICK_EDGES = DEFAULT_IMPORTED_MESH_BUDGETS.maxFullRenderEdges;
export const MAX_INTERACTIVE_PICK_TRIANGLES = DEFAULT_IMPORTED_MESH_BUDGETS.maxFullRenderTriangles;

/** Upper bound on screen-threshold candidates tested for surface occlusion per click. */
export const MAX_OCCLUSION_CANDIDATES = 64;

/** Tie-breaking tolerances for deterministic ordering. */
const SCREEN_DIST_TIE_EPS = 1e-4;
const DEPTH_TIE_EPS = 1e-5;
const MIN_OCCLUSION_DEPTH_EPS = 1e-4;
const RELATIVE_OCCLUSION_DEPTH_EPS = 0.015;

export type GeometryPickingOcclusionMode = 'surface' | 'through';

export interface GeometryPickViewport {
  /** Pointer X in CSS pixels relative to the canvas left edge (clientX - rect.left). */
  readonly pointerX: number;
  /** Pointer Y in CSS pixels relative to the canvas top edge (clientY - rect.top). */
  readonly pointerY: number;
  /** Canvas CSS width (rect.width). */
  readonly width: number;
  /** Canvas CSS height (rect.height). */
  readonly height: number;
}

export interface GeometryPickHit {
  readonly reference: GeometryElementReference;
  readonly sourceIndex: number;
  /** 3D Euclidean distance from the camera position to the hit point in world units. */
  readonly hitDistance: number;
  /** Screen-space distance in CSS pixels from cursor to projected element (undefined for surface face hits). */
  readonly screenDistancePx?: number;
  /** World-space hit position [x, y, z]. */
  readonly worldPoint: readonly [number, number, number];
}

export interface GeometryPickResult {
  readonly status: 'hit' | 'miss' | 'disabled' | 'invalid';
  readonly kind: GeometryElementKind;
  readonly hit: GeometryPickHit | null;
  readonly reason?: string;
}

export interface GeometryPickingEligibilityInput {
  readonly workspace: WorkspaceId;
  readonly previewSource: DeveloperPreviewSource;
  readonly selectedModelId: string | null;
  readonly importedAssetPreview: DecodedImportedMeshPreview | null | undefined;
  readonly selectionScope: GeometrySelectionScope | null | undefined;
}

export interface GeometryPickingEligibility {
  readonly enabled: boolean;
  readonly reason: string;
  readonly scope: GeometrySelectionScope | null;
}

export interface PickImportedMeshOptions {
  readonly vertexThresholdPx?: number;
  readonly edgeThresholdPx?: number;
  /** 'surface' tests candidates against the shaded surface; 'through' picks nearest visible wireframe element. */
  readonly occlusionMode?: GeometryPickingOcclusionMode;
  /** Optional mounted mesh wrapping preview.geometries.shadedGeometry (provides world transform). */
  readonly surfaceMesh?: THREE.Mesh | null;
  /** Optional explicit world matrix when no mounted surfaceMesh is passed (defaults to identity). */
  readonly meshWorldMatrix?: THREE.Matrix4 | null;
}

const DOUBLE_SIDE_RAYCAST_MAT = new THREE.MeshBasicMaterial({
  side: THREE.DoubleSide,
});

const IDENTITY_MATRIX = new THREE.Matrix4();

/**
 * Resolves whether interactive vertex/edge/face picking and DeveloperToolbar selection
 * tools may be enabled for the current Developer Mode context.
 *
 * Picking is enabled strictly when:
 * 1. Developer Mode is active.
 * 2. Imported asset preview is active (`previewSource === 'imported'`).
 * 3. A non-disposed, complete (non-partial) imported preview is loaded for the selected model.
 * 4. An authoritative ANAT-303A `GeometrySelectionScope` matches the preview identity and bounds.
 * 5. Geometry counts lie within bounded interactive picking budgets.
 */
export function resolveGeometryPickingEligibility(
  input: GeometryPickingEligibilityInput
): GeometryPickingEligibility {
  if (input.workspace !== 'developer') {
    return {
      enabled: false,
      reason: 'Geometry selection is available only in Developer Mode.',
      scope: null,
    };
  }
  if (!input.selectedModelId) {
    return {
      enabled: false,
      reason: 'Select a model draft and preview an imported OBJ asset to enable geometry picking.',
      scope: null,
    };
  }
  if (input.previewSource !== 'imported') {
    return {
      enabled: false,
      reason: 'Switch to Preview Imported Mesh in Mesh Assets to pick source vertices, edges, or faces.',
      scope: null,
    };
  }
  const preview = input.importedAssetPreview;
  if (!preview || preview.isDisposed()) {
    return {
      enabled: false,
      reason: 'Load a valid imported OBJ preview in Mesh Assets to enable geometry picking.',
      scope: null,
    };
  }
  if (preview.modelId !== input.selectedModelId) {
    return {
      enabled: false,
      reason: 'Imported preview does not match the active Developer Mode model.',
      scope: null,
    };
  }
  if (preview.isPartial) {
    return {
      enabled: false,
      reason:
        'Geometry picking is disabled in Partial Inspection Mode because the preview is bounded.',
      scope: null,
    };
  }
  if (
    preview.topologySchemaVersion !== EXPECTED_TOPOLOGY_SCHEMA_VERSION ||
    preview.identityScope !== EXPECTED_TOPOLOGY_IDENTITY_SCOPE
  ) {
    return {
      enabled: false,
      reason: 'Imported preview topology identity contract is unsupported for picking.',
      scope: null,
    };
  }
  if (
    preview.sourceCounts.vertices > MAX_INTERACTIVE_PICK_VERTICES ||
    preview.sourceCounts.edges > MAX_INTERACTIVE_PICK_EDGES ||
    preview.sourceCounts.triangles > MAX_INTERACTIVE_PICK_TRIANGLES
  ) {
    return {
      enabled: false,
      reason: 'Imported mesh exceeds interactive picking element budgets.',
      scope: null,
    };
  }

  const scope = input.selectionScope;
  if (!scope || !isValidGeometrySelectionScope(scope) || !scope.bounds) {
    return {
      enabled: false,
      reason: 'Waiting for verified source topology summary before enabling geometry picking.',
      scope: null,
    };
  }

  const expectedScope: GeometrySelectionScope = {
    modelId: preview.modelId,
    assetId: preview.assetId,
    contentSha256: preview.contentSha256,
    topologySchemaVersion: preview.topologySchemaVersion,
    bounds: {
      vertexCount: preview.sourceCounts.vertices,
      edgeCount: preview.sourceCounts.edges,
      faceCount: preview.sourceCounts.faces,
    },
  };

  if (!areGeometrySelectionScopesEqual(scope, expectedScope)) {
    return {
      enabled: false,
      reason: 'Selected asset and verified topology scope do not match the active imported preview.',
      scope: null,
    };
  }

  if (
    scope.bounds.vertexCount !== preview.sourceCounts.vertices ||
    scope.bounds.edgeCount !== preview.sourceCounts.edges ||
    scope.bounds.faceCount !== preview.sourceCounts.faces ||
    preview.renderedCounts.vertices !== preview.sourceCounts.vertices ||
    preview.renderedCounts.edges !== preview.sourceCounts.edges ||
    preview.renderedCounts.faces !== preview.sourceCounts.faces ||
    preview.renderedCounts.triangles !== preview.sourceCounts.triangles ||
    preview.provenance.triangleToSourceFace.length !== preview.sourceCounts.triangles
  ) {
    return {
      enabled: false,
      reason: 'Imported preview geometry counts do not match the verified topology summary.',
      scope: null,
    };
  }

  return {
    enabled: true,
    reason: 'Interactive source geometry picking enabled on active imported OBJ preview.',
    scope,
  };
}

/**
 * Converts canvas-relative CSS pixel coordinates into Three.js NDC `[-1, 1]`.
 * Returns null if the viewport dimensions are non-positive or the cursor lies outside the canvas.
 */
export function viewportPointToNdc(
  viewport: GeometryPickViewport
): { ndcX: number; ndcY: number } | null {
  if (
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    !Number.isFinite(viewport.pointerX) ||
    !Number.isFinite(viewport.pointerY)
  ) {
    return null;
  }
  if (
    viewport.pointerX < 0 ||
    viewport.pointerX > viewport.width ||
    viewport.pointerY < 0 ||
    viewport.pointerY > viewport.height
  ) {
    return null;
  }
  return {
    ndcX: (viewport.pointerX / viewport.width) * 2 - 1,
    ndcY: -(viewport.pointerY / viewport.height) * 2 + 1,
  };
}

function resolveSurfaceMeshAndMatrix(
  preview: DecodedImportedMeshPreview,
  options?: PickImportedMeshOptions
): { mesh: THREE.Mesh; worldMatrix: THREE.Matrix4 } {
  if (options?.surfaceMesh && options.surfaceMesh.geometry === preview.geometries.shadedGeometry) {
    options.surfaceMesh.updateMatrixWorld(true);
    return {
      mesh: options.surfaceMesh,
      worldMatrix: options.surfaceMesh.matrixWorld,
    };
  }
  const mesh = new THREE.Mesh(preview.geometries.shadedGeometry, DOUBLE_SIDE_RAYCAST_MAT);
  if (options?.meshWorldMatrix) {
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(options.meshWorldMatrix);
    mesh.matrixWorld.copy(options.meshWorldMatrix);
  } else {
    mesh.updateMatrixWorld(true);
  }
  return {
    mesh,
    worldMatrix: options?.meshWorldMatrix ?? IDENTITY_MATRIX,
  };
}

function isCandidateOccludedBySurface(
  camera: THREE.Camera,
  worldPoint: THREE.Vector3,
  candidateDistance: number,
  surfaceMesh: THREE.Mesh,
  raycaster: THREE.Raycaster,
  tmpOrigin: THREE.Vector3,
  tmpDir: THREE.Vector3
): boolean {
  camera.getWorldPosition(tmpOrigin);
  tmpDir.copy(worldPoint).sub(tmpOrigin);
  const len = tmpDir.length();
  if (!Number.isFinite(len) || len <= 1e-8) {
    return false;
  }
  tmpDir.divideScalar(len);

  const depthEps = Math.max(MIN_OCCLUSION_DEPTH_EPS, candidateDistance * RELATIVE_OCCLUSION_DEPTH_EPS);
  raycaster.near = 0;
  raycaster.far = Math.max(0, candidateDistance - depthEps);
  if (raycaster.far <= 0) {
    return false;
  }
  raycaster.ray.origin.copy(tmpOrigin);
  raycaster.ray.direction.copy(tmpDir);

  const hits = raycaster.intersectObject(surfaceMesh, false);
  for (let i = 0; i < hits.length; i += 1) {
    const d = hits[i].distance;
    if (Number.isFinite(d) && d > 1e-6 && d < candidateDistance - depthEps) {
      return true;
    }
  }
  return false;
}

function buildValidatedReference(
  scope: GeometrySelectionScope,
  kind: GeometryElementKind,
  sourceIndex: number
): GeometryElementReference | null {
  if (!Number.isInteger(sourceIndex) || sourceIndex < 0) return null;
  const ref: GeometryElementReference = {
    assetId: scope.assetId,
    contentSha256: scope.contentSha256,
    topologySchemaVersion: scope.topologySchemaVersion,
    elementKind: kind,
    elementId: formatGeometryElementId(kind, sourceIndex),
  };
  const check = validateGeometryElementReference(ref, scope);
  return check.valid ? ref : null;
}

/**
 * Picks a canonical source polygon face (`f:<source_polygon_index>`) via Three.js
 * raycasting against `preview.geometries.shadedGeometry` (`THREE.DoubleSide` matching
 * the displayed surface) and mapping `hit.faceIndex` through `preview.provenance.triangleToSourceFace`.
 */
function pickSourceFace(
  preview: DecodedImportedMeshPreview,
  scope: GeometrySelectionScope,
  camera: THREE.Camera,
  viewport: GeometryPickViewport,
  options?: PickImportedMeshOptions
): GeometryPickResult {
  const ndc = viewportPointToNdc(viewport);
  if (!ndc) {
    return { status: 'miss', kind: 'face', hit: null, reason: 'Pointer outside canvas viewport.' };
  }

  const triToFace = preview.provenance.triangleToSourceFace;
  if (!triToFace || triToFace.length === 0) {
    return { status: 'invalid', kind: 'face', hit: null, reason: 'Missing triangle-to-source-face provenance.' };
  }

  camera.updateMatrixWorld(true);
  const { mesh } = resolveSurfaceMeshAndMatrix(preview, options);
  const raycaster = new THREE.Raycaster();
  raycaster.setFromCamera(new THREE.Vector2(ndc.ndcX, ndc.ndcY), camera);

  const intersections = raycaster.intersectObject(mesh, false);
  if (intersections.length === 0) {
    return { status: 'miss', kind: 'face', hit: null };
  }

  let bestHit: GeometryPickHit | null = null;
  for (let i = 0; i < intersections.length; i += 1) {
    const hit = intersections[i];
    if (
      typeof hit.faceIndex !== 'number' ||
      !Number.isInteger(hit.faceIndex) ||
      hit.faceIndex < 0 ||
      hit.faceIndex >= triToFace.length ||
      !Number.isFinite(hit.distance) ||
      hit.distance < 0
    ) {
      continue;
    }

    const sourceFaceIndex = triToFace[hit.faceIndex];
    const ref = buildValidatedReference(scope, 'face', sourceFaceIndex);
    if (!ref) {
      continue;
    }

    if (
      !bestHit ||
      hit.distance < bestHit.hitDistance - DEPTH_TIE_EPS ||
      (Math.abs(hit.distance - bestHit.hitDistance) <= DEPTH_TIE_EPS &&
        sourceFaceIndex < bestHit.sourceIndex)
    ) {
      bestHit = {
        reference: ref,
        sourceIndex: sourceFaceIndex,
        hitDistance: hit.distance,
        worldPoint: [hit.point.x, hit.point.y, hit.point.z],
      };
    }
  }

  if (!bestHit) {
    return { status: 'miss', kind: 'face', hit: null };
  }

  return {
    status: 'hit',
    kind: 'face',
    hit: bestHit,
  };
}

interface ProjectedCandidate {
  sourceIndex: number;
  screenDistancePx: number;
  hitDistance: number;
  wx: number;
  wy: number;
  wz: number;
}

function compareProjectedCandidates(a: ProjectedCandidate, b: ProjectedCandidate): number {
  const screenDiff = a.screenDistancePx - b.screenDistancePx;
  if (Math.abs(screenDiff) > SCREEN_DIST_TIE_EPS) {
    return screenDiff;
  }
  const depthDiff = a.hitDistance - b.hitDistance;
  if (Math.abs(depthDiff) > DEPTH_TIE_EPS) {
    return depthDiff;
  }
  return a.sourceIndex - b.sourceIndex;
}

function getCameraNearFar(camera: THREE.Camera): { near: number; far: number } {
  const cam = camera as THREE.PerspectiveCamera | THREE.OrthographicCamera;
  const near = typeof cam.near === 'number' && Number.isFinite(cam.near) ? cam.near : 0.01;
  const far = typeof cam.far === 'number' && Number.isFinite(cam.far) ? cam.far : 10000;
  return { near, far };
}

/**
 * Picks a canonical source vertex (`v:<source_index>`) by projecting original source
 * vertices through the current camera and CSS viewport dimensions, selecting within a
 * scale-independent pixel radius with deterministic `(screenDist, depth, sourceIndex)`
 * tie-breaking and optional surface-depth occlusion.
 */
function pickSourceVertex(
  preview: DecodedImportedMeshPreview,
  scope: GeometrySelectionScope,
  camera: THREE.Camera,
  viewport: GeometryPickViewport,
  options?: PickImportedMeshOptions
): GeometryPickResult {
  if (!viewportPointToNdc(viewport)) {
    return { status: 'miss', kind: 'vertex', hit: null, reason: 'Pointer outside canvas viewport.' };
  }

  const posAttr = preview.geometries.sourceVerticesGeometry.getAttribute('position');
  if (!posAttr || posAttr.count !== preview.sourceCounts.vertices) {
    return {
      status: 'invalid',
      kind: 'vertex',
      hit: null,
      reason: 'Source vertex position buffer is missing or inconsistent.',
    };
  }

  const thresholdPx =
    typeof options?.vertexThresholdPx === 'number' &&
    Number.isFinite(options.vertexThresholdPx) &&
    options.vertexThresholdPx > 0
      ? options.vertexThresholdPx
      : DEFAULT_VERTEX_PICK_THRESHOLD_PX;
  const thresholdSq = thresholdPx * thresholdPx;

  camera.updateMatrixWorld(true);
  const { mesh: surfaceMesh, worldMatrix } = resolveSurfaceMeshAndMatrix(preview, options);
  const viewMatrix = camera.matrixWorldInverse;
  const projMatrix = camera.projectionMatrix;
  const { near, far } = getCameraNearFar(camera);
  const isOrtho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;

  const wm = worldMatrix.elements;
  const vm = viewMatrix.elements;
  const pm = projMatrix.elements;
  const halfW = viewport.width * 0.5;
  const halfH = viewport.height * 0.5;
  const px = viewport.pointerX;
  const py = viewport.pointerY;

  const arr = posAttr.array as ArrayLike<number>;
  const vCount = posAttr.count;
  const candidates: ProjectedCandidate[] = [];

  for (let i = 0; i < vCount; i += 1) {
    const base = i * 3;
    const lx = arr[base];
    const ly = arr[base + 1];
    const lz = arr[base + 2];

    // Local -> World
    const wx = wm[0] * lx + wm[4] * ly + wm[8] * lz + wm[12];
    const wy = wm[1] * lx + wm[5] * ly + wm[9] * lz + wm[13];
    const wz = wm[2] * lx + wm[6] * ly + wm[10] * lz + wm[14];

    // World -> Camera View Space (camera looks along -Z)
    const vx = vm[0] * wx + vm[4] * wy + vm[8] * wz + vm[12];
    const vy = vm[1] * wx + vm[5] * wy + vm[9] * wz + vm[13];
    const vz = vm[2] * wx + vm[6] * wy + vm[10] * wz + vm[14];

    // Reject vertices outside camera near/far clipping planes
    const depthAlongForward = -vz;
    if (depthAlongForward < near || depthAlongForward > far) {
      continue;
    }

    // View -> Clip -> NDC
    const cx = pm[0] * vx + pm[4] * vy + pm[8] * vz + pm[12];
    const cy = pm[1] * vx + pm[5] * vy + pm[9] * vz + pm[13];
    const cz = pm[2] * vx + pm[6] * vy + pm[10] * vz + pm[14];
    const cw = pm[3] * vx + pm[7] * vy + pm[11] * vz + pm[15];
    if (!Number.isFinite(cw) || Math.abs(cw) <= 1e-12) {
      continue;
    }
    const invW = 1 / cw;
    const ndcX = cx * invW;
    const ndcY = cy * invW;
    const ndcZ = cz * invW;

    if (ndcZ < -1.0001 || ndcZ > 1.0001) {
      continue;
    }

    const sx = (ndcX + 1) * halfW;
    const sy = (1 - ndcY) * halfH;

    // Reject vertices strictly outside viewport bounds
    if (sx < 0 || sx > viewport.width || sy < 0 || sy > viewport.height) {
      continue;
    }

    const dx = sx - px;
    const dy = sy - py;
    const distSq = dx * dx + dy * dy;
    if (distSq > thresholdSq) {
      continue;
    }

    const hitDistance = isOrtho ? depthAlongForward : Math.hypot(vx, vy, vz);
    candidates.push({
      sourceIndex: i,
      screenDistancePx: Math.sqrt(distSq),
      hitDistance,
      wx,
      wy,
      wz,
    });
  }

  if (candidates.length === 0) {
    return { status: 'miss', kind: 'vertex', hit: null };
  }

  candidates.sort(compareProjectedCandidates);

  const occlusionMode: GeometryPickingOcclusionMode = options?.occlusionMode ?? 'surface';
  const raycaster = occlusionMode === 'surface' ? new THREE.Raycaster() : null;
  const tmpOrigin = new THREE.Vector3();
  const tmpDir = new THREE.Vector3();
  const tmpPoint = new THREE.Vector3();

  const limit = Math.min(candidates.length, MAX_OCCLUSION_CANDIDATES);
  for (let c = 0; c < limit; c += 1) {
    const cand = candidates[c];
    const ref = buildValidatedReference(scope, 'vertex', cand.sourceIndex);
    if (!ref) continue;

    if (occlusionMode === 'surface' && raycaster) {
      tmpPoint.set(cand.wx, cand.wy, cand.wz);
      if (
        isCandidateOccludedBySurface(
          camera,
          tmpPoint,
          cand.hitDistance,
          surfaceMesh,
          raycaster,
          tmpOrigin,
          tmpDir
        )
      ) {
        continue;
      }
    }

    return {
      status: 'hit',
      kind: 'vertex',
      hit: {
        reference: ref,
        sourceIndex: cand.sourceIndex,
        hitDistance: cand.hitDistance,
        screenDistancePx: cand.screenDistancePx,
        worldPoint: [cand.wx, cand.wy, cand.wz],
      },
    };
  }

  return { status: 'miss', kind: 'vertex', hit: null };
}

/**
 * Clips a 3D view-space segment `[V0, V1]` against the camera near (`z = -near`) and
 * far (`z = -far`) planes so edges straddling the near plane project without distortion.
 */
function clipViewSegmentNearFar(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  near: number,
  far: number
): [number, number, number, number, number, number] | null {
  const zNear = -near;
  const zFar = -far;

  // Reject if both endpoints are in front of near plane (z > -near) or behind far plane (z < -far)
  if (z0 > zNear && z1 > zNear) return null;
  if (z0 < zFar && z1 < zFar) return null;

  let ax = x0;
  let ay = y0;
  let az = z0;
  let bx = x1;
  let by = y1;
  let bz = z1;

  // Clip against near plane z <= -near
  if (az > zNear && bz <= zNear) {
    const t = (zNear - az) / (bz - az);
    ax = ax + t * (bx - ax);
    ay = ay + t * (by - ay);
    az = zNear;
  } else if (bz > zNear && az <= zNear) {
    const t = (zNear - az) / (bz - az);
    bx = ax + t * (bx - ax);
    by = ay + t * (by - ay);
    bz = zNear;
  }

  // Clip against far plane z >= -far
  if (az < zFar && bz >= zFar) {
    const t = (zFar - az) / (bz - az);
    ax = ax + t * (bx - ax);
    ay = ay + t * (by - ay);
    az = zFar;
  } else if (bz < zFar && az >= zFar) {
    const t = (zFar - az) / (bz - az);
    bx = ax + t * (bx - ax);
    by = ay + t * (by - ay);
    bz = zFar;
  }

  if (az > zNear + 1e-6 || bz > zNear + 1e-6 || az < zFar - 1e-6 || bz < zFar - 1e-6) {
    return null;
  }

  return [ax, ay, az, bx, by, bz];
}

/**
 * Picks a canonical source polygon perimeter edge (`e:<canonical_edge_index>`) strictly
 * from `preview.canonicalTopology.edgeEndpoints` (NEVER fan triangulation diagonals).
 * Computes perspective-aware clipped screen-space point-to-segment distance, handles
 * zero-length projected segments safely, and applies deterministic tie-breaking and
 * optional surface-depth occlusion.
 */
function pickCanonicalEdge(
  preview: DecodedImportedMeshPreview,
  scope: GeometrySelectionScope,
  camera: THREE.Camera,
  viewport: GeometryPickViewport,
  options?: PickImportedMeshOptions
): GeometryPickResult {
  if (!viewportPointToNdc(viewport)) {
    return { status: 'miss', kind: 'edge', hit: null, reason: 'Pointer outside canvas viewport.' };
  }

  const posAttr = preview.geometries.sourceVerticesGeometry.getAttribute('position');
  const edgeEndpoints = preview.canonicalTopology.edgeEndpoints;
  const edgeCount = preview.sourceCounts.edges;
  if (
    !posAttr ||
    posAttr.count !== preview.sourceCounts.vertices ||
    !edgeEndpoints ||
    edgeEndpoints.length !== edgeCount * 2
  ) {
    return {
      status: 'invalid',
      kind: 'edge',
      hit: null,
      reason: 'Canonical edge topology or source vertex buffer is inconsistent.',
    };
  }

  const thresholdPx =
    typeof options?.edgeThresholdPx === 'number' &&
    Number.isFinite(options.edgeThresholdPx) &&
    options.edgeThresholdPx > 0
      ? options.edgeThresholdPx
      : DEFAULT_EDGE_PICK_THRESHOLD_PX;
  const thresholdSq = thresholdPx * thresholdPx;

  camera.updateMatrixWorld(true);
  const { mesh: surfaceMesh, worldMatrix } = resolveSurfaceMeshAndMatrix(preview, options);
  const viewMatrix = camera.matrixWorldInverse;
  const projMatrix = camera.projectionMatrix;
  const camWorldMatrix = camera.matrixWorld;
  const { near, far } = getCameraNearFar(camera);
  const isOrtho = (camera as THREE.OrthographicCamera).isOrthographicCamera === true;

  // Precompute combined local -> view matrix once (saves repeated matrix multiplies per edge)
  const modelView = new THREE.Matrix4().multiplyMatrices(viewMatrix, worldMatrix);
  const mvm = modelView.elements;
  const pm = projMatrix.elements;
  const cwm = camWorldMatrix.elements;

  const halfW = viewport.width * 0.5;
  const halfH = viewport.height * 0.5;
  const px = viewport.pointerX;
  const py = viewport.pointerY;
  const arr = posAttr.array as ArrayLike<number>;
  const vCount = posAttr.count;

  const candidates: ProjectedCandidate[] = [];

  for (let eIdx = 0; eIdx < edgeCount; eIdx += 1) {
    const va = edgeEndpoints[eIdx * 2];
    const vb = edgeEndpoints[eIdx * 2 + 1];
    if (va >= vCount || vb >= vCount) {
      continue;
    }

    const baseA = va * 3;
    const baseB = vb * 3;
    const axL = arr[baseA];
    const ayL = arr[baseA + 1];
    const azL = arr[baseA + 2];
    const bxL = arr[baseB];
    const byL = arr[baseB + 1];
    const bzL = arr[baseB + 2];

    // Transform endpoints into camera view space
    const vx0 = mvm[0] * axL + mvm[4] * ayL + mvm[8] * azL + mvm[12];
    const vy0 = mvm[1] * axL + mvm[5] * ayL + mvm[9] * azL + mvm[13];
    const vz0 = mvm[2] * axL + mvm[6] * ayL + mvm[10] * azL + mvm[14];

    const vx1 = mvm[0] * bxL + mvm[4] * byL + mvm[8] * bzL + mvm[12];
    const vy1 = mvm[1] * bxL + mvm[5] * byL + mvm[9] * bzL + mvm[13];
    const vz1 = mvm[2] * bxL + mvm[6] * byL + mvm[10] * bzL + mvm[14];

    // Perspective-aware clipping against camera near and far planes
    const clipped = clipViewSegmentNearFar(vx0, vy0, vz0, vx1, vy1, vz1, near, far);
    if (!clipped) {
      continue;
    }
    const [vax, vay, vaz, vbx, vby, vbz] = clipped;

    // Project clipped endpoints to NDC -> CSS viewport pixels
    const cax = pm[0] * vax + pm[4] * vay + pm[8] * vaz + pm[12];
    const cay = pm[1] * vax + pm[5] * vay + pm[9] * vaz + pm[13];
    const caw = pm[3] * vax + pm[7] * vay + pm[11] * vaz + pm[15];

    const cbx = pm[0] * vbx + pm[4] * vby + pm[8] * vbz + pm[12];
    const cby = pm[1] * vbx + pm[5] * vby + pm[9] * vbz + pm[13];
    const cbw = pm[3] * vbx + pm[7] * vby + pm[11] * vbz + pm[15];

    if (
      !Number.isFinite(caw) ||
      !Number.isFinite(cbw) ||
      Math.abs(caw) <= 1e-12 ||
      Math.abs(cbw) <= 1e-12
    ) {
      continue;
    }

    const sax = (cax / caw + 1) * halfW;
    const say = (1 - cay / caw) * halfH;
    const sbx = (cbx / cbw + 1) * halfW;
    const sby = (1 - cby / cbw) * halfH;

    // Fast 2D bounding-box rejection before distance math
    const minSx = sax < sbx ? sax : sbx;
    const maxSx = sax > sbx ? sax : sbx;
    const minSy = say < sby ? say : sby;
    const maxSy = say > sby ? say : sby;
    if (
      px < minSx - thresholdPx ||
      px > maxSx + thresholdPx ||
      py < minSy - thresholdPx ||
      py > maxSy + thresholdPx
    ) {
      continue;
    }

    // Closest point on 2D projected segment (safe for zero-length segments)
    const segDx = sbx - sax;
    const segDy = sby - say;
    const segLenSq = segDx * segDx + segDy * segDy;
    let tScreen = 0;
    if (segLenSq > 1e-12) {
      tScreen = ((px - sax) * segDx + (py - say) * segDy) / segLenSq;
      if (tScreen < 0) tScreen = 0;
      else if (tScreen > 1) tScreen = 1;
    }

    const closestSx = sax + tScreen * segDx;
    const closestSy = say + tScreen * segDy;
    if (
      closestSx < 0 ||
      closestSx > viewport.width ||
      closestSy < 0 ||
      closestSy > viewport.height
    ) {
      continue;
    }

    const dx = closestSx - px;
    const dy = closestSy - py;
    const distSq = dx * dx + dy * dy;
    if (distSq > thresholdSq) {
      continue;
    }

    // Perspective-correct interpolation parameter along the clipped 3D view-space segment
    let t3D = tScreen;
    if (!isOrtho) {
      const wa = Math.max(1e-8, -vaz);
      const wb = Math.max(1e-8, -vbz);
      const denom = (1 - tScreen) * wb + tScreen * wa;
      t3D = denom > 1e-12 ? (tScreen * wa) / denom : tScreen;
    }

    const hitVx = vax + t3D * (vbx - vax);
    const hitVy = vay + t3D * (vby - vay);
    const hitVz = vaz + t3D * (vbz - vaz);
    const depthAlongForward = -hitVz;
    if (depthAlongForward < near - 1e-6 || depthAlongForward > far + 1e-6) {
      continue;
    }

    // View space -> World space for occlusion test and hit metadata
    const wx = cwm[0] * hitVx + cwm[4] * hitVy + cwm[8] * hitVz + cwm[12];
    const wy = cwm[1] * hitVx + cwm[5] * hitVy + cwm[9] * hitVz + cwm[13];
    const wz = cwm[2] * hitVx + cwm[6] * hitVy + cwm[10] * hitVz + cwm[14];

    const hitDistance = isOrtho ? depthAlongForward : Math.hypot(hitVx, hitVy, hitVz);
    candidates.push({
      sourceIndex: eIdx,
      screenDistancePx: Math.sqrt(distSq),
      hitDistance,
      wx,
      wy,
      wz,
    });
  }

  if (candidates.length === 0) {
    return { status: 'miss', kind: 'edge', hit: null };
  }

  candidates.sort(compareProjectedCandidates);

  const occlusionMode: GeometryPickingOcclusionMode = options?.occlusionMode ?? 'surface';
  const raycaster = occlusionMode === 'surface' ? new THREE.Raycaster() : null;
  const tmpOrigin = new THREE.Vector3();
  const tmpDir = new THREE.Vector3();
  const tmpPoint = new THREE.Vector3();

  const limit = Math.min(candidates.length, MAX_OCCLUSION_CANDIDATES);
  for (let c = 0; c < limit; c += 1) {
    const cand = candidates[c];
    const ref = buildValidatedReference(scope, 'edge', cand.sourceIndex);
    if (!ref) continue;

    if (occlusionMode === 'surface' && raycaster) {
      tmpPoint.set(cand.wx, cand.wy, cand.wz);
      if (
        isCandidateOccludedBySurface(
          camera,
          tmpPoint,
          cand.hitDistance,
          surfaceMesh,
          raycaster,
          tmpOrigin,
          tmpDir
        )
      ) {
        continue;
      }
    }

    return {
      status: 'hit',
      kind: 'edge',
      hit: {
        reference: ref,
        sourceIndex: cand.sourceIndex,
        hitDistance: cand.hitDistance,
        screenDistancePx: cand.screenDistancePx,
        worldPoint: [cand.wx, cand.wy, cand.wz],
      },
    };
  }

  return { status: 'miss', kind: 'edge', hit: null };
}

/**
 * Authoritative read-only picking entry point for Developer Mode imported OBJ previews.
 * Validates workspace, preview completeness/disposal, scope consistency, and element kind
 * before dispatching to canonical vertex, edge, or face picking.
 */
export function pickImportedMeshElement(params: {
  readonly workspace: WorkspaceId;
  readonly previewSource: DeveloperPreviewSource;
  readonly selectedModelId: string | null;
  readonly preview: DecodedImportedMeshPreview | null | undefined;
  readonly scope: GeometrySelectionScope | null | undefined;
  readonly kind: GeometryElementKind;
  readonly camera: THREE.Camera;
  readonly viewport: GeometryPickViewport;
  readonly options?: PickImportedMeshOptions;
}): GeometryPickResult {
  const kind = isGeometryElementKind(params.kind) ? params.kind : 'vertex';
  const eligibility = resolveGeometryPickingEligibility({
    workspace: params.workspace,
    previewSource: params.previewSource,
    selectedModelId: params.selectedModelId,
    importedAssetPreview: params.preview,
    selectionScope: params.scope,
  });

  if (!eligibility.enabled || !eligibility.scope || !params.preview) {
    return {
      status: 'disabled',
      kind,
      hit: null,
      reason: eligibility.reason,
    };
  }

  switch (kind) {
    case 'face':
      return pickSourceFace(
        params.preview,
        eligibility.scope,
        params.camera,
        params.viewport,
        params.options
      );
    case 'vertex':
      return pickSourceVertex(
        params.preview,
        eligibility.scope,
        params.camera,
        params.viewport,
        params.options
      );
    case 'edge':
      return pickCanonicalEdge(
        params.preview,
        eligibility.scope,
        params.camera,
        params.viewport,
        params.options
      );
  }
}

export type GeometrySelectionModifierMode = 'replace' | 'add' | 'toggle' | 'remove';

export interface SelectionModifierKeys {
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
}

/**
 * Resolves deterministic pointer click modifier semantics for ANAT-303C:
 * - Ctrl+click / Cmd+click (macOS): `'toggle'`
 * - Alt+click (conflict-free with OrbitControls): `'remove'`
 * - Shift+click: `'add'`
 * - Plain primary click: `'replace'`
 */
export function resolveSelectionModifierMode(
  modifiers?: SelectionModifierKeys | null
): GeometrySelectionModifierMode {
  if (!modifiers) return 'replace';
  if (modifiers.ctrlKey || modifiers.metaKey) return 'toggle';
  if (modifiers.altKey) return 'remove';
  if (modifiers.shiftKey) return 'add';
  return 'replace';
}

/**
 * Routes a `GeometryPickResult` through ANAT-303A pure selection operations using
 * ANAT-303C deterministic modifier semantics:
 * - Valid hit (`status === 'hit'`):
 *   - `'replace'` (plain click): replaces active-kind selection with `[hit]`
 *   - `'add'` (Shift+click): adds hit idempotently to active-kind selection
 *   - `'toggle'` (Ctrl/Cmd+click): toggles hit in active-kind selection
 *   - `'remove'` (Alt+click): removes hit idempotently from active-kind selection
 * - Valid empty-canvas miss (`status === 'miss'`):
 *   - `'replace'` (plain click): clears ONLY the active element kind (`state.activeKind`),
 *     preserving selections stored in the other two element kinds.
 *   - `'add' | 'toggle' | 'remove'` (modified click): preserves existing selection unchanged.
 * - Disabled or invalid pick (`status === 'disabled' | 'invalid'`): returns `state` unchanged.
 */
export function applyGeometryPickResult(
  state: GeometrySelectionState,
  result: GeometryPickResult,
  modifierMode: GeometrySelectionModifierMode = 'replace'
): GeometrySelectionState {
  if (result.status === 'hit' && result.hit) {
    switch (modifierMode) {
      case 'add':
        return addGeometryElement(state, result.hit.reference);
      case 'toggle':
        return toggleGeometryElement(state, result.hit.reference);
      case 'remove':
        return removeGeometryElement(state, result.hit.reference);
      case 'replace':
      default:
        return selectGeometryElement(state, result.hit.reference);
    }
  }
  if (result.status === 'miss') {
    if (modifierMode === 'replace') {
      return clearGeometrySelectionKind(state, state.activeKind);
    }
    return state;
  }
  return state;
}

export interface PointerLikeEvent {
  readonly pointerId: number;
  readonly button: number;
  readonly isPrimary: boolean;
  readonly clientX: number;
  readonly clientY: number;
  readonly target: unknown;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
}

export interface CanvasRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface CompletedPickGesture {
  readonly viewport: GeometryPickViewport;
  readonly contextKey: string;
  readonly modifierMode: GeometrySelectionModifierMode;
}

export interface ViewportPickPointerTracker {
  handlePointerDown: (
    event: PointerLikeEvent,
    canvasTarget: unknown,
    rect: CanvasRectLike,
    contextKey: string | null
  ) => void;
  handlePointerMove: (event: PointerLikeEvent) => void;
  handlePointerUp: (
    event: PointerLikeEvent,
    canvasTarget: unknown,
    rect: CanvasRectLike,
    currentContextKey: string | null
  ) => CompletedPickGesture | null;
  handlePointerCancel: (pointerId?: number) => void;
  markOrbitInteraction: () => void;
  cancel: () => void;
  hasActivePointer: () => boolean;
}

/**
 * Pure, testable pointer gesture tracker guaranteeing orbit safety and click-only picking:
 * - Picks strictly on completed primary-button (`button === 0`, `isPrimary === true`) click.
 * - Suppresses picking whenever pointer movement exceeds `dragThresholdPx` (default `4` CSS px)
 *   or an orbit interaction occurs between `pointerdown` and `pointerup`.
 * - Ignores right/middle clicks, multi-touch gestures, clicks on UI overlays (`target !== canvas`),
 *   and coordinates outside the canvas bounding rectangle.
 * - Invalidates pending clicks if the picking context key (`modelId::assetId::hash::kind::source`)
 *   changes before `pointerup`, or on `pointercancel` / window `blur` / unmount.
 */
export function createViewportPickPointerTracker(
  dragThresholdPx: number = DEFAULT_CLICK_DRAG_THRESHOLD_PX
): ViewportPickPointerTracker {
  const threshold =
    Number.isFinite(dragThresholdPx) && dragThresholdPx >= 0
      ? dragThresholdPx
      : DEFAULT_CLICK_DRAG_THRESHOLD_PX;

  const activePointerIds = new Set<number>();
  let candidate: {
    pointerId: number;
    startX: number;
    startY: number;
    contextKey: string;
    dragged: boolean;
  } | null = null;
  let multiTouchObserved = false;

  const resetAll = () => {
    activePointerIds.clear();
    candidate = null;
    multiTouchObserved = false;
  };

  return {
    handlePointerDown(event, canvasTarget, rect, contextKey) {
      activePointerIds.add(event.pointerId);
      if (activePointerIds.size > 1) {
        // Multi-touch gesture (e.g. pinch/pan): cancel any pending single-click pick
        multiTouchObserved = true;
        candidate = null;
        return;
      }

      if (!contextKey) {
        candidate = null;
        return;
      }
      if (!event.isPrimary || event.button !== 0) {
        candidate = null;
        return;
      }
      if (event.target !== canvasTarget) {
        candidate = null;
        return;
      }
      if (rect.width <= 0 || rect.height <= 0) {
        candidate = null;
        return;
      }
      const vx = event.clientX - rect.left;
      const vy = event.clientY - rect.top;
      if (vx < 0 || vx > rect.width || vy < 0 || vy > rect.height) {
        candidate = null;
        return;
      }

      multiTouchObserved = false;
      candidate = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        contextKey,
        dragged: false,
      };
    },

    handlePointerMove(event) {
      if (!candidate || candidate.pointerId !== event.pointerId) {
        return;
      }
      const dist = Math.hypot(
        event.clientX - candidate.startX,
        event.clientY - candidate.startY
      );
      if (dist > threshold) {
        candidate.dragged = true;
      }
    },

    handlePointerUp(event, canvasTarget, rect, currentContextKey) {
      activePointerIds.delete(event.pointerId);
      const pending = candidate;
      const wasMultiTouch = multiTouchObserved;
      if (activePointerIds.size === 0) {
        candidate = null;
        multiTouchObserved = false;
      } else if (pending && pending.pointerId === event.pointerId) {
        candidate = null;
      }

      if (!pending || wasMultiTouch || pending.pointerId !== event.pointerId) {
        return null;
      }
      if (!event.isPrimary || event.button !== 0) {
        return null;
      }
      if (pending.dragged) {
        return null;
      }
      if (event.target !== canvasTarget) {
        return null;
      }
      if (!currentContextKey || currentContextKey !== pending.contextKey) {
        return null;
      }

      const endDist = Math.hypot(
        event.clientX - pending.startX,
        event.clientY - pending.startY
      );
      if (endDist > threshold) {
        return null;
      }

      if (rect.width <= 0 || rect.height <= 0) {
        return null;
      }
      const pointerX = event.clientX - rect.left;
      const pointerY = event.clientY - rect.top;
      if (
        pointerX < 0 ||
        pointerX > rect.width ||
        pointerY < 0 ||
        pointerY > rect.height
      ) {
        return null;
      }

      return {
        viewport: {
          pointerX,
          pointerY,
          width: rect.width,
          height: rect.height,
        },
        contextKey: currentContextKey,
        modifierMode: resolveSelectionModifierMode(event),
      };
    },

    handlePointerCancel(pointerId) {
      if (pointerId === undefined) {
        resetAll();
        return;
      }
      activePointerIds.delete(pointerId);
      if (candidate && candidate.pointerId === pointerId) {
        candidate = null;
      }
      if (activePointerIds.size === 0) {
        multiTouchObserved = false;
      }
    },

    markOrbitInteraction() {
      if (candidate) {
        candidate.dragged = true;
      }
    },

    cancel() {
      resetAll();
    },

    hasActivePointer() {
      return candidate !== null || activePointerIds.size > 0;
    },
  };
}
