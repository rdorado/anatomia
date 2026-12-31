import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as THREE from 'three';
import type { MeshTopologySummaryResponse, ModelSummary } from '../../src/api/backendClient';
import DeveloperToolbar from '../../src/workspaces/developer/DeveloperToolbar';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import {
  applyDeveloperGeometryPick,
  createInitialDeveloperState,
  getDeveloperGeometrySelection,
  setDeveloperGeometryElementKind,
  setDeveloperGeometrySelectionScope,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  DEFAULT_CLICK_DRAG_THRESHOLD_PX,
  DEFAULT_EDGE_PICK_THRESHOLD_PX,
  DEFAULT_VERTEX_PICK_THRESHOLD_PX,
  applyGeometryPickResult,
  createViewportPickPointerTracker,
  pickImportedMeshElement,
  resolveGeometryPickingEligibility,
  type GeometryPickViewport,
} from '../../src/workspaces/developer/geometryPicking';
import {
  GEOMETRY_SELECTION_IDENTITY_SCOPE,
  GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION,
  createGeometrySelectionScopeFromTopologySummary,
  type GeometrySelectionScope,
} from '../../src/workspaces/developer/geometrySelection';
import {
  decodeImportedObjForPreview,
  type DecodedImportedMeshPreview,
} from '../../src/workspaces/developer/importedMeshPreview';
import {
  createInitialCatalogState,
  createInitialSculptSelectionState,
  selectDeveloperModel,
  selectSculptModel,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';

const SHA_QUAD = '1'.repeat(64);
const SHA_CUBE = '2'.repeat(64);

function projectWorldToViewport(
  worldPoint: THREE.Vector3,
  camera: THREE.Camera,
  width: number,
  height: number
): GeometryPickViewport {
  camera.updateMatrixWorld(true);
  const ndc = worldPoint.clone().project(camera);
  return {
    pointerX: ((ndc.x + 1) * 0.5) * width,
    pointerY: ((1 - ndc.y) * 0.5) * height,
    width,
    height,
  };
}

function makeSummary(
  overrides: Partial<MeshTopologySummaryResponse> & {
    counts: MeshTopologySummaryResponse['counts'];
    metrics: MeshTopologySummaryResponse['metrics'];
  }
): MeshTopologySummaryResponse {
  return {
    modelId: 'draft_pick',
    draftId: 'draft_pick',
    modelRevision: 'sha256:' + 'a'.repeat(64),
    integrityVerified: true,
    assetId: 'asset_sha256_111111111111111111111111',
    contentSha256: SHA_QUAD,
    topologySchemaVersion: GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION,
    identityScope: GEOMETRY_SELECTION_IDENTITY_SCOPE,
    identityContract: {
      vertexPrefix: 'v:',
      edgePrefix: 'e:',
      facePrefix: 'f:',
      indexBase: 0,
      stableAcrossModifications: false,
      usesGpuBufferIndices: false,
    },
    assetSummary: {
      originalFilename: 'test.obj',
      format: 'obj',
      byteLength: 128,
      bindingStatus: 'unbound',
    },
    summaryOnly: true,
    includeAdjacency: false,
    includeTriangles: false,
    triangulation: {
      policy: 'fan_ordered',
      totalTriangles: overrides.counts.triangles,
      identityNote: 'Derived triangles are render-only artifacts.',
      triangles: [],
    },
    diagnostics: [],
    diagnosticSummary: { errorCount: 0, warningCount: 0, infoCount: 0 },
    pagination: {
      offset: 0,
      limit: 5000,
      maxLimit: 5000,
      elementKind: 'all',
      truncated: false,
    },
    ...overrides,
  };
}

/**
 * Builds a single unit quad in the XY plane (z = 0) centered at origin:
 * v:0 (-1, -1, 0), v:1 (1, -1, 0), v:2 (1, 1, 0), v:3 (-1, 1, 0)
 * Canonical edges (sorted pairs):
 *   e:0 = (0,1) bottom, e:1 = (0,3) left, e:2 = (1,2) right, e:3 = (2,3) top
 * Fan triangulation creates 2 triangles: (0,1,2) and (0,2,3) with internal diagonal (0,2).
 */
function buildQuadFixture(useNegativeIndices = false): {
  preview: DecodedImportedMeshPreview;
  scope: GeometrySelectionScope;
  summary: MeshTopologySummaryResponse;
} {
  const obj = [
    'v -1 -1 0',
    'v  1 -1 0',
    'v  1  1 0',
    'v -1  1 0',
    useNegativeIndices ? 'f -4 -3 -2 -1' : 'f 1 2 3 4',
  ].join('\n');
  const bytes = new TextEncoder().encode(obj);
  const summary = makeSummary({
    counts: { vertices: 4, faces: 1, edges: 4, triangles: 2, quads: 1, ngons: 0 },
    metrics: {
      boundaryEdges: 4,
      manifoldInteriorEdges: 0,
      nonManifoldEdges: 0,
      inconsistentWindingEdges: 0,
      isolatedVertices: 0,
      degeneratePolygons: 0,
      degenerateTriangles: 0,
      duplicateVertexPositions: 0,
      connectedComponents: 1,
      surfaceConnectedComponents: 1,
      eulerCharacteristic: 1,
      eulerApplicable: true,
      eulerAssumptions: 'V - E + F',
    },
  });
  const preview = decodeImportedObjForPreview(bytes, summary, {
    modelId: 'draft_pick',
    originalFilename: 'quad.obj',
  });
  const scope = createGeometrySelectionScopeFromTopologySummary(summary)!;
  return { preview, scope, summary };
}

/**
 * Builds two parallel quads along Z:
 * Front quad f:0 at z = +1 (v:0..v:3), Back quad f:1 at z = -1 (v:4..v:7).
 */
function buildLayeredQuadsFixture(): {
  preview: DecodedImportedMeshPreview;
  scope: GeometrySelectionScope;
} {
  const obj = [
    'v -1 -1  1',
    'v  1 -1  1',
    'v  1  1  1',
    'v -1  1  1',
    'v -1 -1 -1',
    'v  1 -1 -1',
    'v  1  1 -1',
    'v -1  1 -1',
    'f 1 2 3 4',
    'f 5 6 7 8',
  ].join('\n');
  const bytes = new TextEncoder().encode(obj);
  const summary = makeSummary({
    assetId: 'asset_sha256_222222222222222222222222',
    contentSha256: SHA_CUBE,
    counts: { vertices: 8, faces: 2, edges: 8, triangles: 4, quads: 2, ngons: 0 },
    metrics: {
      boundaryEdges: 8,
      manifoldInteriorEdges: 0,
      nonManifoldEdges: 0,
      inconsistentWindingEdges: 0,
      isolatedVertices: 0,
      degeneratePolygons: 0,
      degenerateTriangles: 0,
      duplicateVertexPositions: 0,
      connectedComponents: 2,
      surfaceConnectedComponents: 2,
      eulerCharacteristic: 2,
      eulerApplicable: true,
      eulerAssumptions: 'V - E + F',
    },
  });
  const preview = decodeImportedObjForPreview(bytes, summary, {
    modelId: 'draft_pick',
    originalFilename: 'layered.obj',
  });
  const scope = createGeometrySelectionScopeFromTopologySummary(summary)!;
  return { preview, scope };
}

function makePerspectiveCamera(
  pos: [number, number, number] = [0, 0, 5],
  lookAt: [number, number, number] = [0, 0, 0],
  width = 800,
  height = 600
): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(45, width / height, 0.1, 100);
  cam.position.set(...pos);
  cam.lookAt(...lookAt);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}

describe('ANAT-303B: Face, Vertex, and Canonical Edge Picking', () => {
  it('1. maps both fan-triangulated halves of a source quad (and back-side views) to canonical f:0, never GPU triangle index', () => {
    const { preview, scope } = buildQuadFixture(false);
    try {
      const cam = makePerspectiveCamera([0, 0, 5]);
      // Triangle 0 interior (0,1,2) -> bottom-right of quad (0.4, -0.4, 0)
      const vpTri0 = projectWorldToViewport(new THREE.Vector3(0.4, -0.4, 0), cam, 800, 600);
      const res0 = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'face',
        camera: cam,
        viewport: vpTri0,
      });
      assert.equal(res0.status, 'hit');
      assert.equal(res0.hit?.reference.elementId, 'f:0');
      assert.equal(res0.hit?.sourceIndex, 0);

      // Triangle 1 interior (0,2,3) -> top-left of quad (-0.4, 0.4, 0) MUST ALSO map to f:0 (not f:1!)
      const vpTri1 = projectWorldToViewport(new THREE.Vector3(-0.4, 0.4, 0), cam, 800, 600);
      const res1 = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'face',
        camera: cam,
        viewport: vpTri1,
      });
      assert.equal(res1.status, 'hit');
      assert.equal(res1.hit?.reference.elementId, 'f:0');

      // DoubleSide policy: viewing from behind (z = -5) still hits visible surface consistently
      const backCam = makePerspectiveCamera([0, 0, -5], [0, 0, 0]);
      const vpBack = projectWorldToViewport(new THREE.Vector3(0, 0, 0), backCam, 800, 600);
      const resBack = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'face',
        camera: backCam,
        viewport: vpBack,
      });
      assert.equal(resBack.status, 'hit');
      assert.equal(resBack.hit?.reference.elementId, 'f:0');

      // Background miss
      const resMiss = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'face',
        camera: cam,
        viewport: { pointerX: 5, pointerY: 5, width: 800, height: 600 },
      });
      assert.equal(resMiss.status, 'miss');
      assert.equal(resMiss.hit, null);
    } finally {
      preview.dispose();
    }
  });

  it('2. picks canonical source perimeter edges (e:0..e:3) and NEVER hits internal fan triangulation diagonals', () => {
    const { preview, scope } = buildQuadFixture(false);
    try {
      const cam = makePerspectiveCamera([0, 0, 5]);

      // Midpoint of internal quad fan diagonal (0,2) is at origin (0, 0, 0): MUST be a miss!
      const vpDiag = projectWorldToViewport(new THREE.Vector3(0, 0, 0), cam, 800, 600);
      const diagRes = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'edge',
        camera: cam,
        viewport: vpDiag,
      });
      assert.equal(diagRes.status, 'miss', 'Internal fan diagonal must not be pickable as an edge');

      // Bottom edge e:0 = (0,1) midpoint (0, -1, 0)
      const vpBottom = projectWorldToViewport(new THREE.Vector3(0, -1, 0), cam, 800, 600);
      const r0 = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'edge',
        camera: cam,
        viewport: { ...vpBottom, pointerY: vpBottom.pointerY + 2 }, // within 7px threshold
      });
      assert.equal(r0.status, 'hit');
      assert.equal(r0.hit?.reference.elementId, 'e:0');
      assert.ok((r0.hit?.screenDistancePx ?? 99) <= DEFAULT_EDGE_PICK_THRESHOLD_PX);

      // Left edge e:1 = (0,3), Right edge e:2 = (1,2), Top edge e:3 = (2,3)
      const checks: Array<[THREE.Vector3, string]> = [
        [new THREE.Vector3(-1, 0, 0), 'e:1'],
        [new THREE.Vector3(1, 0, 0), 'e:2'],
        [new THREE.Vector3(0, 1, 0), 'e:3'],
      ];
      for (const [pt, expectedId] of checks) {
        const vp = projectWorldToViewport(pt, cam, 800, 600);
        const res = pickImportedMeshElement({
          workspace: 'developer',
          previewSource: 'imported',
          selectedModelId: 'draft_pick',
          preview,
          scope,
          kind: 'edge',
          camera: cam,
          viewport: vp,
        });
        assert.equal(res.status, 'hit');
        assert.equal(res.hit?.reference.elementId, expectedId);
      }
    } finally {
      preview.dispose();
    }
  });

  it('3. projects vertices with scale-independent pixel radius, rejects out-of-frustum vertices, and enforces surface occlusion vs through mode', () => {
    const { preview, scope } = buildLayeredQuadsFixture();
    try {
      // Camera looking straight at front quad (z=+1) with back quad (z=-1) directly behind it
      const cam = makePerspectiveCamera([0, 0, 5]);

      // Aim near front-top-right vertex v:2 (1, 1, 1)
      const vpV2 = projectWorldToViewport(new THREE.Vector3(1, 1, 1), cam, 800, 600);
      const resFront = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'vertex',
        camera: cam,
        viewport: { ...vpV2, pointerX: vpV2.pointerX + 4, pointerY: vpV2.pointerY - 3 },
      });
      assert.equal(resFront.status, 'hit');
      assert.equal(resFront.hit?.reference.elementId, 'v:2');
      assert.ok((resFront.hit?.screenDistancePx ?? 99) <= DEFAULT_VERTEX_PICK_THRESHOLD_PX);

      // Aim directly at projected position of occluded back vertex v:6 (1, 1, -1)
      // Because front quad at z=+1 covers x,y in [-1,1], v:6 projects inside the front quad's silhouette
      const vpBackV6 = projectWorldToViewport(new THREE.Vector3(1, 1, -1), cam, 800, 600);
      const resOccluded = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'vertex',
        camera: cam,
        viewport: vpBackV6,
        options: { occlusionMode: 'surface' },
      });
      assert.equal(resOccluded.status, 'miss', 'Back vertex occluded by front surface must be rejected in surface mode');

      // In wireframe-only through mode, back vertex v:6 IS pickable
      const resThrough = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'vertex',
        camera: cam,
        viewport: vpBackV6,
        options: { occlusionMode: 'through' },
      });
      assert.equal(resThrough.status, 'hit');
      assert.equal(resThrough.hit?.reference.elementId, 'v:6');

      // Camera behind all vertices (looking away along +Z from z=5 -> vertices behind camera)
      const awayCam = makePerspectiveCamera([0, 0, 5], [0, 0, 10]);
      const resBehind = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'vertex',
        camera: awayCam,
        viewport: { pointerX: 400, pointerY: 300, width: 800, height: 600 },
      });
      assert.equal(resBehind.status, 'miss');
    } finally {
      preview.dispose();
    }
  });

  it('4. breaks ties deterministically for duplicate-position vertices and zero-length projected edges', () => {
    // Two vertices at identical coordinates (0, 0, 0) -> v:0 and v:1, plus triangle vertices v:2, v:3
    // Edge (0,1) has zero 3D length -> zero-length projected segment safety test
    const obj = [
      'v 0 0 0',
      'v 0 0 0',
      'v 1 0 0',
      'v 0 1 0',
      'f 1 3 4',
      'f 2 3 4',
    ].join('\n');
    const bytes = new TextEncoder().encode(obj);
    const summary = makeSummary({
      counts: { vertices: 4, faces: 2, edges: 5, triangles: 2, quads: 0, ngons: 0 },
      metrics: {
        boundaryEdges: 4,
        manifoldInteriorEdges: 1,
        nonManifoldEdges: 0,
        inconsistentWindingEdges: 0,
        isolatedVertices: 0,
        degeneratePolygons: 0,
        degenerateTriangles: 0,
        duplicateVertexPositions: 1,
        connectedComponents: 1,
        surfaceConnectedComponents: 1,
        eulerCharacteristic: 1,
        eulerApplicable: true,
        eulerAssumptions: 'V - E + F',
      },
    });
    const preview = decodeImportedObjForPreview(bytes, summary, { modelId: 'draft_pick' });
    const scope = createGeometrySelectionScopeFromTopologySummary(summary)!;
    try {
      const cam = makePerspectiveCamera([0, 0, 5]);
      const vpOrigin = projectWorldToViewport(new THREE.Vector3(0, 0, 0), cam, 800, 600);
      const res = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'vertex',
        camera: cam,
        viewport: vpOrigin,
      });
      assert.equal(res.status, 'hit');
      // Deterministic tie-breaker: v:0 beats v:1 when screen distance & depth are identical
      assert.equal(res.hit?.reference.elementId, 'v:0');

      // Coincident faces f:0 and f:1 at exact same depth -> deterministic tie-breaker picks f:0
      const vpTri = projectWorldToViewport(new THREE.Vector3(0.25, 0.25, 0), cam, 800, 600);
      const faceRes = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'face',
        camera: cam,
        viewport: vpTri,
      });
      assert.equal(faceRes.status, 'hit');
      assert.equal(faceRes.hit?.reference.elementId, 'f:0');

      // Camera looking directly down edge e:0=(0,2) along X axis so edge projects to zero length on screen
      const endOnCam = makePerspectiveCamera([5, 0, 0], [0, 0, 0]);
      const vpEndOn = projectWorldToViewport(new THREE.Vector3(1, 0, 0), endOnCam, 800, 600);
      const edgeRes = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'edge',
        camera: endOnCam,
        viewport: vpEndOn,
        options: { occlusionMode: 'through' },
      });
      assert.equal(edgeRes.status, 'hit');
      assert.match(edgeRes.hit?.reference.elementId ?? '', /^e:\d+$/);
    } finally {
      preview.dispose();
    }
  });

  it('5-6. resolves negative OBJ indices accurately and handles camera orbit/zoom & viewport offsets', () => {
    const { preview, scope } = buildQuadFixture(true); // f -4 -3 -2 -1
    try {
      // Orbited and zoomed camera
      const orbitedCam = makePerspectiveCamera([3, 2, 4], [0, 0, 0], 1024, 768);
      const vpV3 = projectWorldToViewport(new THREE.Vector3(-1, 1, 0), orbitedCam, 1024, 768);
      const vRes = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'vertex',
        camera: orbitedCam,
        viewport: vpV3,
      });
      assert.equal(vRes.status, 'hit');
      assert.equal(vRes.hit?.reference.elementId, 'v:3');

      // Non-zero canvas rect offset verified via pointer tracker
      const tracker = createViewportPickPointerTracker(DEFAULT_CLICK_DRAG_THRESHOLD_PX);
      const canvas = { tag: 'canvas' };
      const offsetRect = { left: 120, top: 60, width: 1024, height: 768 };
      const clientX = offsetRect.left + vpV3.pointerX;
      const clientY = offsetRect.top + vpV3.pointerY;
      const ctx = 'draft_pick::asset::sha::vertex::imported';
      tracker.handlePointerDown(
        { pointerId: 1, button: 0, isPrimary: true, clientX, clientY, target: canvas },
        canvas,
        offsetRect,
        ctx
      );
      const completed = tracker.handlePointerUp(
        { pointerId: 1, button: 0, isPrimary: true, clientX, clientY, target: canvas },
        canvas,
        offsetRect,
        ctx
      );
      assert.ok(completed);
      assert.ok(Math.abs(completed.viewport.pointerX - vpV3.pointerX) < 1e-6);
      assert.ok(Math.abs(completed.viewport.pointerY - vpV3.pointerY) < 1e-6);
    } finally {
      preview.dispose();
    }
  });
});

describe('ANAT-303B: Pointer / Orbit Safety, Partial & Stale Rejection, and Isolation', () => {
  it('7-8. enforces primary click-only picking and suppresses drag/orbit, right/middle clicks, multi-touch, overlays, and context changes', () => {
    const tracker = createViewportPickPointerTracker(4);
    const canvas = { id: 'webgl-canvas' };
    const overlay = { id: 'ui-overlay' };
    const rect = { left: 10, top: 20, width: 800, height: 600 };
    const ctx = 'draft::asset::sha::vertex::imported';

    // Stationary primary click succeeds (<= 4px jitter)
    tracker.handlePointerDown(
      { pointerId: 1, button: 0, isPrimary: true, clientX: 210, clientY: 220, target: canvas },
      canvas,
      rect,
      ctx
    );
    tracker.handlePointerMove({
      pointerId: 1,
      button: 0,
      isPrimary: true,
      clientX: 212,
      clientY: 221,
      target: canvas,
    });
    const click = tracker.handlePointerUp(
      { pointerId: 1, button: 0, isPrimary: true, clientX: 212, clientY: 221, target: canvas },
      canvas,
      rect,
      ctx
    );
    assert.ok(click);
    assert.equal(click.viewport.pointerX, 202);
    assert.equal(click.viewport.pointerY, 201);

    // Orbit drag (> 4px move, even if returning to start point) is suppressed
    tracker.handlePointerDown(
      { pointerId: 2, button: 0, isPrimary: true, clientX: 210, clientY: 220, target: canvas },
      canvas,
      rect,
      ctx
    );
    tracker.handlePointerMove({
      pointerId: 2,
      button: 0,
      isPrimary: true,
      clientX: 240,
      clientY: 220,
      target: canvas,
    });
    const drag = tracker.handlePointerUp(
      { pointerId: 2, button: 0, isPrimary: true, clientX: 210, clientY: 220, target: canvas },
      canvas,
      rect,
      ctx
    );
    assert.equal(drag, null);

    // Right click (button 2) and middle click (button 1) ignored
    for (const btn of [1, 2]) {
      tracker.handlePointerDown(
        { pointerId: 3, button: btn, isPrimary: true, clientX: 210, clientY: 220, target: canvas },
        canvas,
        rect,
        ctx
      );
      const res = tracker.handlePointerUp(
        { pointerId: 3, button: btn, isPrimary: true, clientX: 210, clientY: 220, target: canvas },
        canvas,
        rect,
        ctx
      );
      assert.equal(res, null);
    }

    // Multi-touch cancels pending pick
    tracker.handlePointerDown(
      { pointerId: 10, button: 0, isPrimary: true, clientX: 210, clientY: 220, target: canvas },
      canvas,
      rect,
      ctx
    );
    tracker.handlePointerDown(
      { pointerId: 11, button: 0, isPrimary: false, clientX: 310, clientY: 220, target: canvas },
      canvas,
      rect,
      ctx
    );
    assert.equal(
      tracker.handlePointerUp(
        { pointerId: 10, button: 0, isPrimary: true, clientX: 210, clientY: 220, target: canvas },
        canvas,
        rect,
        ctx
      ),
      null
    );
    tracker.handlePointerUp(
      { pointerId: 11, button: 0, isPrimary: false, clientX: 310, clientY: 220, target: canvas },
      canvas,
      rect,
      ctx
    );

    // Click on UI overlay ignored
    tracker.handlePointerDown(
      { pointerId: 4, button: 0, isPrimary: true, clientX: 210, clientY: 220, target: overlay },
      canvas,
      rect,
      ctx
    );
    assert.equal(
      tracker.handlePointerUp(
        { pointerId: 4, button: 0, isPrimary: true, clientX: 210, clientY: 220, target: overlay },
        canvas,
        rect,
        ctx
      ),
      null
    );

    // Context change mid-click invalidates pending pick
    tracker.handlePointerDown(
      { pointerId: 5, button: 0, isPrimary: true, clientX: 210, clientY: 220, target: canvas },
      canvas,
      rect,
      ctx
    );
    assert.equal(
      tracker.handlePointerUp(
        { pointerId: 5, button: 0, isPrimary: true, clientX: 210, clientY: 220, target: canvas },
        canvas,
        rect,
        'draft::asset::sha::edge::imported'
      ),
      null
    );

    // Blur / cancel clears stale pointer state
    tracker.handlePointerDown(
      { pointerId: 6, button: 0, isPrimary: true, clientX: 210, clientY: 220, target: canvas },
      canvas,
      rect,
      ctx
    );
    assert.equal(tracker.hasActivePointer(), true);
    tracker.cancel();
    assert.equal(tracker.hasActivePointer(), false);
  });

  it('9-11. rejects Partial Inspection Mode, stale scope/asset mismatches, and disposed previews safely', () => {
    // 9. Partial Inspection Mode rejected
    const obj = 'v -1 -1 0\nv 1 -1 0\nv 1 1 0\nv -1 1 0\nf 1 2 3 4';
    const bytes = new TextEncoder().encode(obj);
    const summary = makeSummary({
      counts: { vertices: 4, faces: 1, edges: 4, triangles: 2, quads: 1, ngons: 0 },
      metrics: {
        boundaryEdges: 4,
        manifoldInteriorEdges: 0,
        nonManifoldEdges: 0,
        inconsistentWindingEdges: 0,
        isolatedVertices: 0,
        degeneratePolygons: 0,
        degenerateTriangles: 0,
        duplicateVertexPositions: 0,
        connectedComponents: 1,
        surfaceConnectedComponents: 1,
        eulerCharacteristic: 1,
        eulerApplicable: true,
        eulerAssumptions: 'V - E + F',
      },
    });
    const partialPreview = decodeImportedObjForPreview(bytes, summary, {
      modelId: 'draft_pick',
      budgets: { maxFullRenderVertices: 2 }, // forces Partial Inspection Mode
    });
    const scope = createGeometrySelectionScopeFromTopologySummary(summary)!;
    const cam = makePerspectiveCamera([0, 0, 5]);
    try {
      assert.equal(partialPreview.isPartial, true);
      const partialElig = resolveGeometryPickingEligibility({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        importedAssetPreview: partialPreview,
        selectionScope: scope,
      });
      assert.equal(partialElig.enabled, false);
      assert.match(partialElig.reason, /Partial Inspection Mode/i);

      const partialPick = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview: partialPreview,
        scope,
        kind: 'face',
        camera: cam,
        viewport: { pointerX: 400, pointerY: 300, width: 800, height: 600 },
      });
      assert.equal(partialPick.status, 'disabled');
    } finally {
      partialPreview.dispose();
    }

    // 10. Stale asset/scope rejected
    const { preview, scope: validScope } = buildQuadFixture(false);
    const staleScope: GeometrySelectionScope = {
      ...validScope,
      contentSha256: SHA_CUBE,
    };
    const staleRes = pickImportedMeshElement({
      workspace: 'developer',
      previewSource: 'imported',
      selectedModelId: 'draft_pick',
      preview,
      scope: staleScope,
      kind: 'face',
      camera: cam,
      viewport: { pointerX: 400, pointerY: 300, width: 800, height: 600 },
    });
    assert.equal(staleRes.status, 'disabled');

    // 11. Disposed preview rejected cleanly without throwing or mutating BufferGeometry
    preview.dispose();
    assert.equal(preview.isDisposed(), true);
    const disposedRes = pickImportedMeshElement({
      workspace: 'developer',
      previewSource: 'imported',
      selectedModelId: 'draft_pick',
      preview,
      scope: validScope,
      kind: 'vertex',
      camera: cam,
      viewport: { pointerX: 400, pointerY: 300, width: 800, height: 600 },
    });
    assert.equal(disposedRes.status, 'disabled');

    // Verify Viewport3D removes pointer/wheel/blur listeners on unmount
    const viewportSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/Viewport3D.tsx'),
      'utf8'
    );
    assert.match(viewportSrc, /canvas\.removeEventListener\('pointerdown', onCanvasPointerDown\)/);
    assert.match(viewportSrc, /canvas\.removeEventListener\('pointerup', onCanvasPointerUp\)/);
    assert.match(viewportSrc, /canvas\.removeEventListener\('pointercancel', onCanvasPointerCancel\)/);
    assert.match(viewportSrc, /window\.removeEventListener\('blur', onWindowBlur\)/);
  });

  it('12-14. integrates with ANAT-303A per-kind state, enables toolbar tools strictly in valid imported preview, leaves dirty/backend/Sculpt untouched', () => {
    const { preview, scope } = buildQuadFixture(false);
    const draftSummary: ModelSummary = {
      schemaVersion: '1.0',
      modelId: 'draft_pick',
      modelVersion: '1.0.0',
      family: 'human',
      name: 'Draft Pick',
      label: 'Draft Pick',
      description: 'Editable draft',
      status: 'draft',
      available: true,
      origin: 'user-defined',
      draftId: 'draft_pick',
      plugin: 'human',
      coordinateSystem: {
        units: 'studio_meters',
        upAxis: 'Y',
        forwardAxis: '+Z',
        rightAxis: '+X',
        handedness: 'right',
      },
      capabilities: {},
      resolutions: ['low', 'medium', 'high'],
      modes: [],
      componentIds: ['head'],
      components: [],
    };
    const catalog: ModelCatalogState = {
      ...createInitialCatalogState(),
      loaded: true,
      models: [draftSummary],
    };

    try {
      const cam = makePerspectiveCamera([0, 0, 5]);
      let dev = selectDeveloperModel(createInitialDeveloperState(), 'draft_pick', catalog);
      dev = setDeveloperGeometrySelectionScope(dev, scope);
      assert.equal(dev.isDirty, false);

      // Pick vertex v:0
      const vpV0 = projectWorldToViewport(new THREE.Vector3(-1, -1, 0), cam, 800, 600);
      const vPick = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'vertex',
        camera: cam,
        viewport: vpV0,
      });
      dev = applyDeveloperGeometryPick(dev, vPick);
      assert.deepEqual(getDeveloperGeometrySelection(dev).selectedVertexIds, ['v:0']);
      assert.equal(dev.isDirty, false);

      // Switch active kind to face, pick f:0 -> preserves v:0!
      dev = setDeveloperGeometryElementKind(dev, 'face');
      const vpCenter = projectWorldToViewport(new THREE.Vector3(0, 0, 0), cam, 800, 600);
      const fPick = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'face',
        camera: cam,
        viewport: vpCenter,
      });
      dev = applyDeveloperGeometryPick(dev, fPick);
      assert.deepEqual(getDeveloperGeometrySelection(dev).selectedVertexIds, ['v:0']);
      assert.deepEqual(getDeveloperGeometrySelection(dev).selectedFaceIds, ['f:0']);

      // Miss while active kind is 'face' clears ONLY faces, preserving vertices!
      const missPick = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'face',
        camera: cam,
        viewport: { pointerX: 2, pointerY: 2, width: 800, height: 600 },
      });
      assert.equal(missPick.status, 'miss');
      dev = applyDeveloperGeometryPick(dev, missPick);
      assert.deepEqual(getDeveloperGeometrySelection(dev).selectedFaceIds, []);
      assert.deepEqual(getDeveloperGeometrySelection(dev).selectedVertexIds, ['v:0']);
      assert.equal(dev.isDirty, false);

      // Disabled pick does NOT clear existing selection
      const unchanged = applyGeometryPickResult(getDeveloperGeometrySelection(dev), {
        status: 'disabled',
        kind: 'vertex',
        hit: null,
      });
      assert.deepEqual(unchanged.selectedVertexIds, ['v:0']);

      // Toolbar: disabled in procedural mode, enabled ONLY in valid Developer imported preview
      const disabledToolbar = renderToStaticMarkup(
        React.createElement(DeveloperWorkspace, {
          state: dev,
          catalogModels: [draftSummary],
          previewSource: 'procedural',
          activeImportedPreview: preview,
        })
      );
      assert.match(disabledToolbar, /data-selection-tool="vertex" disabled="" aria-disabled="true"/);

      const enabledToolbar = renderToStaticMarkup(
        React.createElement(DeveloperWorkspace, {
          state: dev,
          catalogModels: [draftSummary],
          previewSource: 'imported',
          activeImportedPreview: preview,
        })
      );
      assert.match(enabledToolbar, /data-selection-tool="vertex" aria-disabled="false"/);
      assert.match(enabledToolbar, /data-selection-tool="edge" aria-disabled="false"/);
      assert.match(enabledToolbar, /data-selection-tool="face" aria-disabled="false" aria-pressed="true"/);
      // Remaining 4 planned tools stay disabled
      assert.match(enabledToolbar, /data-planned-tool="true" disabled="" aria-disabled="true"/);

      // Sculpt Mode & procedural preview isolation
      const sculptPick = pickImportedMeshElement({
        workspace: 'sculpt',
        previewSource: 'imported',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'face',
        camera: cam,
        viewport: vpCenter,
      });
      assert.equal(sculptPick.status, 'disabled');

      const procPick = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'procedural',
        selectedModelId: 'draft_pick',
        preview,
        scope,
        kind: 'face',
        camera: cam,
        viewport: vpCenter,
      });
      assert.equal(procPick.status, 'disabled');

      // Static check: geometryPicking.ts has zero network or persistence calls
      const rawSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/workspaces/developer/geometryPicking.ts'),
        'utf8'
      );
      const codeOnly = rawSrc
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(/\bfetch\s*\(/.test(codeOnly), false);
      assert.equal(/localStorage|sessionStorage|indexedDB/i.test(codeOnly), false);

      // Sculpt state remains isolated
      const sculptState = createInitialSculptSelectionState('human');
      assert.deepEqual(selectSculptModel(sculptState, 'human', createInitialCatalogState()), sculptState);
      assert.equal(renderToStaticMarkup(React.createElement(DeveloperToolbar, {})).includes('data-selection-tool="vertex"'), true);
    } finally {
      preview.dispose();
    }
  });
});
