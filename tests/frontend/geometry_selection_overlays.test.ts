import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as THREE from 'three';
import type {
  MeshAssetRecord,
  MeshTopologySummaryResponse,
  ModelSummary,
} from '../../src/api/backendClient';
import DraftMeshAssetsPanel from '../../src/workspaces/developer/DraftMeshAssetsPanel';
import {
  applyDeveloperGeometryPick,
  clearDeveloperGeometrySelection,
  clearDeveloperGeometrySelectionKind,
  createInitialDeveloperState,
  getDeveloperGeometrySelection,
  setDeveloperGeometryElementKind,
  setDeveloperGeometrySelectionScope,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  applyGeometryPickResult,
  createViewportPickPointerTracker,
  pickImportedMeshElement,
  resolveSelectionModifierMode,
  type GeometryPickViewport,
} from '../../src/workspaces/developer/geometryPicking';
import {
  GEOMETRY_SELECTION_IDENTITY_SCOPE,
  GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION,
  addGeometryElement,
  createEmptyGeometrySelection,
  createGeometrySelectionScopeFromTopologySummary,
  setGeometrySelectionScope,
  type GeometrySelectionScope,
} from '../../src/workspaces/developer/geometrySelection';
import {
  GEOMETRY_SELECTION_OVERLAY_COLORS,
  buildGeometrySelectionOverlayBundle,
  evaluateGeometrySelectionOverlayBudget,
} from '../../src/workspaces/developer/geometrySelectionOverlay';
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

const SHA_QUAD = 'a'.repeat(64);
const SHA_OTHER = 'b'.repeat(64);

function makeSummary(
  overrides: Partial<MeshTopologySummaryResponse> & {
    counts: MeshTopologySummaryResponse['counts'];
    metrics: MeshTopologySummaryResponse['metrics'];
  }
): MeshTopologySummaryResponse {
  return {
    modelId: 'draft_sel',
    draftId: 'draft_sel',
    modelRevision: 'sha256:' + '1'.repeat(64),
    integrityVerified: true,
    assetId: 'asset_sha256_aaaaaaaaaaaaaaaaaaaaaaaa',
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
      originalFilename: 'quad_ngon.obj',
      format: 'obj',
      byteLength: 160,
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
 * Quad f:0 (v:0..v:3, 2 fan triangles) + Pentagon f:1 (v:4..v:8, 3 fan triangles)
 * plus duplicate-position vertex v:9 at exact same coords as v:0 (-1, -1, 0).
 */
function buildQuadAndNgonFixture(): {
  preview: DecodedImportedMeshPreview;
  scope: GeometrySelectionScope;
  summary: MeshTopologySummaryResponse;
} {
  const obj = [
    'v -1 -1 0', // v:0
    'v  1 -1 0', // v:1
    'v  1  1 0', // v:2
    'v -1  1 0', // v:3
    'v  2 -1 0', // v:4
    'v  4 -1 0', // v:5
    'v  4.5 0.5 0', // v:6
    'v  3  1.5 0', // v:7
    'v  2  1 0', // v:8
    'v -1 -1 0', // v:9 (duplicate position of v:0, isolated)
    'f 1 2 3 4',
    'f 5 6 7 8 9',
  ].join('\n');
  const bytes = new TextEncoder().encode(obj);
  const summary = makeSummary({
    counts: { vertices: 10, faces: 2, edges: 9, triangles: 5, quads: 1, ngons: 1 },
    metrics: {
      boundaryEdges: 9,
      manifoldInteriorEdges: 0,
      nonManifoldEdges: 0,
      inconsistentWindingEdges: 0,
      isolatedVertices: 1,
      degeneratePolygons: 0,
      degenerateTriangles: 0,
      duplicateVertexPositions: 1,
      connectedComponents: 3,
      surfaceConnectedComponents: 2,
      eulerCharacteristic: 3,
      eulerApplicable: false,
      eulerAssumptions: 'V - E + F',
    },
  });
  const preview = decodeImportedObjForPreview(bytes, summary, {
    modelId: 'draft_sel',
    originalFilename: 'quad_ngon.obj',
  });
  const scope = createGeometrySelectionScopeFromTopologySummary(summary)!;
  return { preview, scope, summary };
}

function projectToVp(
  pt: THREE.Vector3,
  cam: THREE.Camera,
  width = 800,
  height = 600
): GeometryPickViewport {
  cam.updateMatrixWorld(true);
  const ndc = pt.clone().project(cam);
  return {
    pointerX: (ndc.x + 1) * 0.5 * width,
    pointerY: (1 - ndc.y) * 0.5 * height,
    width,
    height,
  };
}

function makeCam(): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(45, 800 / 600, 0.1, 100);
  cam.position.set(1.5, 0, 10);
  cam.lookAt(1.5, 0, 0);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();
  return cam;
}

describe('ANAT-303C: Modifier Semantics, Empty Canvas & Orbit Suppression', () => {
  it('1-2. resolves plain/Shift/Ctrl/Cmd/Alt modifiers deterministically and handles hits, misses, and orbit drags', () => {
    assert.equal(resolveSelectionModifierMode(undefined), 'replace');
    assert.equal(resolveSelectionModifierMode({}), 'replace');
    assert.equal(resolveSelectionModifierMode({ shiftKey: true }), 'add');
    assert.equal(resolveSelectionModifierMode({ ctrlKey: true }), 'toggle');
    assert.equal(resolveSelectionModifierMode({ metaKey: true }), 'toggle');
    assert.equal(resolveSelectionModifierMode({ altKey: true }), 'remove');
    // Precedence when multiple modifiers held: Ctrl/Cmd > Alt > Shift
    assert.equal(resolveSelectionModifierMode({ ctrlKey: true, shiftKey: true }), 'toggle');
    assert.equal(resolveSelectionModifierMode({ altKey: true, shiftKey: true }), 'remove');

    const { preview, scope } = buildQuadAndNgonFixture();
    try {
      const cam = makeCam();
      let sel = setGeometrySelectionScope(createEmptyGeometrySelection('vertex'), scope);

      // Plain click v:0 -> replace
      const hitV0 = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_sel',
        preview,
        scope,
        kind: 'vertex',
        camera: cam,
        viewport: projectToVp(new THREE.Vector3(-1, -1, 0), cam),
      });
      sel = applyGeometryPickResult(sel, hitV0, 'replace');
      assert.deepEqual(sel.selectedVertexIds, ['v:0']);

      // Shift+click v:1 -> add
      const hitV1 = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_sel',
        preview,
        scope,
        kind: 'vertex',
        camera: cam,
        viewport: projectToVp(new THREE.Vector3(1, -1, 0), cam),
      });
      sel = applyGeometryPickResult(sel, hitV1, 'add');
      assert.deepEqual(sel.selectedVertexIds, ['v:0', 'v:1']);

      // Ctrl/Cmd+click v:2 -> toggle on, then Ctrl/Cmd+click v:0 -> toggle off
      const hitV2 = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_sel',
        preview,
        scope,
        kind: 'vertex',
        camera: cam,
        viewport: projectToVp(new THREE.Vector3(1, 1, 0), cam),
      });
      sel = applyGeometryPickResult(sel, hitV2, 'toggle');
      assert.deepEqual(sel.selectedVertexIds, ['v:0', 'v:1', 'v:2']);
      sel = applyGeometryPickResult(sel, hitV0, 'toggle');
      assert.deepEqual(sel.selectedVertexIds, ['v:1', 'v:2']);

      // Alt+click v:1 -> remove
      sel = applyGeometryPickResult(sel, hitV1, 'remove');
      assert.deepEqual(sel.selectedVertexIds, ['v:2']);

      // Modified empty-canvas clicks (Shift / Ctrl / Alt) PRESERVE selection
      const miss = pickImportedMeshElement({
        workspace: 'developer',
        previewSource: 'imported',
        selectedModelId: 'draft_sel',
        preview,
        scope,
        kind: 'vertex',
        camera: cam,
        viewport: { pointerX: 2, pointerY: 2, width: 800, height: 600 },
      });
      assert.equal(miss.status, 'miss');
      assert.deepEqual(applyGeometryPickResult(sel, miss, 'add').selectedVertexIds, ['v:2']);
      assert.deepEqual(applyGeometryPickResult(sel, miss, 'toggle').selectedVertexIds, ['v:2']);
      assert.deepEqual(applyGeometryPickResult(sel, miss, 'remove').selectedVertexIds, ['v:2']);

      // Also add a face selection, then plain empty-canvas click in vertex mode clears ONLY vertices
      sel = addGeometryElement(sel, {
        assetId: scope.assetId,
        contentSha256: scope.contentSha256,
        topologySchemaVersion: scope.topologySchemaVersion,
        elementKind: 'face',
        elementId: 'f:0',
      });
      const afterPlainMiss = applyGeometryPickResult(sel, miss, 'replace');
      assert.deepEqual(afterPlainMiss.selectedVertexIds, []);
      assert.deepEqual(afterPlainMiss.selectedFaceIds, ['f:0']);

      // Pointer tracker captures modifierMode on completed click and suppresses Shift+drag orbit
      const tracker = createViewportPickPointerTracker(4);
      const canvas = { tag: 'canvas' };
      const rect = { left: 0, top: 0, width: 800, height: 600 };
      const ctx = 'draft_sel::asset::sha::vertex::imported';
      tracker.handlePointerDown(
        { pointerId: 1, button: 0, isPrimary: true, clientX: 100, clientY: 100, target: canvas, shiftKey: true },
        canvas,
        rect,
        ctx
      );
      const shiftClick = tracker.handlePointerUp(
        { pointerId: 1, button: 0, isPrimary: true, clientX: 101, clientY: 100, target: canvas, shiftKey: true },
        canvas,
        rect,
        ctx
      );
      assert.equal(shiftClick?.modifierMode, 'add');

      // Shift+drag (OrbitControls pan) must NOT trigger selection
      tracker.handlePointerDown(
        { pointerId: 2, button: 0, isPrimary: true, clientX: 100, clientY: 100, target: canvas, shiftKey: true },
        canvas,
        rect,
        ctx
      );
      tracker.handlePointerMove({
        pointerId: 2,
        button: 0,
        isPrimary: true,
        clientX: 130,
        clientY: 100,
        target: canvas,
        shiftKey: true,
      });
      assert.equal(
        tracker.handlePointerUp(
          { pointerId: 2, button: 0, isPrimary: true, clientX: 130, clientY: 100, target: canvas, shiftKey: true },
          canvas,
          rect,
          ctx
        ),
        null
      );
    } finally {
      preview.dispose();
    }
  });
});

describe('ANAT-303C: Selection Overlay Geometry, Budgets & GPU Disposal Safety', () => {
  it('3-4. builds exact v:/e:/f: overlay geometries (both triangles for quad, 3 for pentagon, perimeter-only edges, duplicate-position vertex)', () => {
    const { preview, scope } = buildQuadAndNgonFixture();
    try {
      let sel = setGeometrySelectionScope(createEmptyGeometrySelection('face'), scope);
      // Select quad f:0 (2 triangles) and pentagon f:1 (3 triangles), perimeter edge e:0=(0,1), and duplicate vertices v:0 & v:9
      sel = addGeometryElement(sel, {
        assetId: scope.assetId,
        contentSha256: scope.contentSha256,
        topologySchemaVersion: scope.topologySchemaVersion,
        elementKind: 'face',
        elementId: 'f:0',
      });
      sel = addGeometryElement(sel, {
        assetId: scope.assetId,
        contentSha256: scope.contentSha256,
        topologySchemaVersion: scope.topologySchemaVersion,
        elementKind: 'edge',
        elementId: 'e:0',
      });
      sel = addGeometryElement(sel, {
        assetId: scope.assetId,
        contentSha256: scope.contentSha256,
        topologySchemaVersion: scope.topologySchemaVersion,
        elementKind: 'vertex',
        elementId: 'v:0',
      });
      sel = addGeometryElement(sel, {
        assetId: scope.assetId,
        contentSha256: scope.contentSha256,
        topologySchemaVersion: scope.topologySchemaVersion,
        elementKind: 'vertex',
        elementId: 'v:9',
      });

      const bundle = buildGeometrySelectionOverlayBundle(preview, sel);
      try {
        assert.equal(bundle.status, 'ready');
        assert.equal(bundle.truncated, false);
        assert.equal(bundle.counts.vertices, 2);
        assert.equal(bundle.counts.edges, 1);
        assert.equal(bundle.counts.faces, 1);
        // Quad f:0 MUST expand to BOTH derived render triangles (2 triangles = 6 GPU vertices)
        assert.equal(bundle.counts.faceTriangles, 2);
        assert.equal(bundle.geometries.faces?.getAttribute('position').count, 6);

        // Edge e:0 = (0,1) -> endpoints (-1,-1,0) and (1,-1,0); NO diagonal (0,2)
        const ePos = bundle.geometries.edges?.getAttribute('position');
        assert.equal(ePos?.count, 2);
        assert.deepEqual(Array.from(ePos!.array as Float32Array), [-1, -1, 0, 1, -1, 0]);

        // Both duplicate-position source vertices v:0 and v:9 preserved at (-1,-1,0)
        const vPos = bundle.geometries.vertices?.getAttribute('position');
        assert.equal(vPos?.count, 2);
        assert.deepEqual(Array.from(vPos!.array as Float32Array), [-1, -1, 0, -1, -1, 0]);

        // Overlay BufferAttributes are strictly owned (NOT shared references with base preview)
        assert.notEqual(
          bundle.geometries.vertices?.getAttribute('position'),
          preview.geometries.sourceVerticesGeometry.getAttribute('position')
        );
        assert.notEqual(
          bundle.geometries.faces?.getAttribute('position'),
          preview.geometries.shadedGeometry.getAttribute('position')
        );

        // Adding pentagon f:1 expands total face overlay triangles to 2 + 3 = 5 triangles (15 verts)
        const selWithPent = addGeometryElement(sel, {
          assetId: scope.assetId,
          contentSha256: scope.contentSha256,
          topologySchemaVersion: scope.topologySchemaVersion,
          elementKind: 'face',
          elementId: 'f:1',
        });
        const bundle2 = buildGeometrySelectionOverlayBundle(preview, selWithPent);
        try {
          assert.equal(bundle2.counts.faceTriangles, 5);
          assert.equal(bundle2.geometries.faces?.getAttribute('position').count, 15);
        } finally {
          bundle2.dispose();
        }
      } finally {
        // Idempotent GPU disposal must NOT affect base preview geometries
        const baseShadedCountBefore = preview.geometries.shadedGeometry.getAttribute('position').count;
        bundle.dispose();
        bundle.dispose();
        assert.equal(bundle.isDisposed(), true);
        assert.equal(preview.isDisposed(), false);
        assert.equal(
          preview.geometries.shadedGeometry.getAttribute('position').count,
          baseShadedCountBefore
        );
      }
    } finally {
      preview.dispose();
    }
  });

  it('5-7. enforces budgets without silent truncation, rejects partial/stale/disposed previews, and verifies Viewport3D disposal', () => {
    const { preview, scope, summary } = buildQuadAndNgonFixture();
    try {
      let sel = setGeometrySelectionScope(createEmptyGeometrySelection('face'), scope);
      sel = addGeometryElement(sel, {
        assetId: scope.assetId,
        contentSha256: scope.contentSha256,
        topologySchemaVersion: scope.topologySchemaVersion,
        elementKind: 'face',
        elementId: 'f:0',
      });
      sel = addGeometryElement(sel, {
        assetId: scope.assetId,
        contentSha256: scope.contentSha256,
        topologySchemaVersion: scope.topologySchemaVersion,
        elementKind: 'face',
        elementId: 'f:1',
      });

      // Exceeding maxOverlayFaceTriangles (5 > 3) returns explicit budget_exceeded with ZERO silent truncation
      const evalOver = evaluateGeometrySelectionOverlayBudget(preview, sel, {
        maxOverlayFaceTriangles: 3,
      });
      assert.equal(evalOver.status, 'budget_exceeded');
      assert.equal(evalOver.truncated, false);
      assert.match(evalOver.limitNotice ?? '', /Selection highlight paused/i);

      const bundleOver = buildGeometrySelectionOverlayBundle(preview, sel, {
        maxOverlayFaceTriangles: 3,
      });
      assert.equal(bundleOver.status, 'budget_exceeded');
      assert.equal(bundleOver.truncated, false);
      assert.equal(bundleOver.geometries.faces, null);
      assert.equal(bundleOver.geometries.edges, null);
      assert.equal(bundleOver.geometries.vertices, null);
      bundleOver.dispose();

      // Stale content hash rejected
      const staleSel = {
        ...sel,
        scope: { ...scope, contentSha256: SHA_OTHER },
      };
      const staleBundle = buildGeometrySelectionOverlayBundle(preview, staleSel);
      assert.equal(staleBundle.status, 'invalid');
      assert.equal(staleBundle.geometries.faces, null);

      // Partial Inspection Mode rejected
      const partialObj = 'v -1 -1 0\nv 1 -1 0\nv 1 1 0\nv -1 1 0\nf 1 2 3 4';
      const partialSummary = makeSummary({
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
      const partialPreview = decodeImportedObjForPreview(
        new TextEncoder().encode(partialObj),
        partialSummary,
        { modelId: 'draft_sel', budgets: { maxFullRenderVertices: 2 } }
      );
      try {
        const partialScope = createGeometrySelectionScopeFromTopologySummary(partialSummary)!;
        const partialSel = addGeometryElement(
          setGeometrySelectionScope(createEmptyGeometrySelection('face'), partialScope),
          {
            assetId: partialScope.assetId,
            contentSha256: partialScope.contentSha256,
            topologySchemaVersion: partialScope.topologySchemaVersion,
            elementKind: 'face',
            elementId: 'f:0',
          }
        );
        const partialBundle = buildGeometrySelectionOverlayBundle(partialPreview, partialSel);
        assert.equal(partialBundle.status, 'disabled');
        assert.equal(partialBundle.geometries.faces, null);
      } finally {
        partialPreview.dispose();
      }

      // Disposed preview rejected cleanly
      preview.dispose();
      const disposedBundle = buildGeometrySelectionOverlayBundle(preview, sel);
      assert.equal(disposedBundle.status, 'inactive');
      assert.equal(disposedBundle.geometries.faces, null);

      // Verify Viewport3D disposes all 6 selection materials and clears overlay on context loss & unmount
      const viewportSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/Viewport3D.tsx'),
        'utf8'
      );
      assert.match(viewportSrc, /DeveloperImportedSelectionOverlay/);
      assert.match(viewportSrc, /selFaceActiveMat\.dispose\(\)/);
      assert.match(viewportSrc, /selFaceSubtleMat\.dispose\(\)/);
      assert.match(viewportSrc, /selEdgeActiveMat\.dispose\(\)/);
      assert.match(viewportSrc, /selEdgeSubtleMat\.dispose\(\)/);
      assert.match(viewportSrc, /selVertexActiveMat\.dispose\(\)/);
      assert.match(viewportSrc, /selVertexSubtleMat\.dispose\(\)/);
      assert.match(viewportSrc, /clearImportedSelectionOverlay\(\)/);
      assert.equal(summary.counts.faces, 2);
    } finally {
      if (!preview.isDisposed()) preview.dispose();
    }
  });
});

describe('ANAT-303C: Clear Controls, Accessible UI, Legend & Workspace Isolation', () => {
  it('8-10. clears active kind or all selections without dirtying draft, renders accessible controls/legend, and isolates Sculpt Mode', () => {
    const { preview, scope, summary } = buildQuadAndNgonFixture();
    const draftSummary: ModelSummary = {
      schemaVersion: '1.0',
      modelId: 'draft_sel',
      modelVersion: '1.0.0',
      family: 'human',
      name: 'Draft Sel',
      label: 'Draft Sel',
      description: 'Editable draft',
      status: 'draft',
      available: true,
      origin: 'user-defined',
      draftId: 'draft_sel',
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
    const asset: MeshAssetRecord = {
      assetId: scope.assetId,
      contentSha256: scope.contentSha256,
      storagePath: `assets/blobs/sha256/aa/${scope.contentSha256}.blob`,
      originalFilename: 'quad_ngon.obj',
      format: 'obj',
      byteLength: 160,
      importedAt: '2026-12-30T12:00:00Z',
      validationStatus: 'valid',
      metadataSchemaVersion: '1.0',
      bindingStatus: 'unbound',
      metadata: {
        vertexCount: 10,
        texcoordCount: 0,
        normalCount: 0,
        faceCount: 2,
        triangleCount: 5,
        quadCount: 1,
        ngonCount: 1,
        degenerateFaceCount: 0,
        duplicateVertexCount: 1,
        triangulationPolicy: 'fan_ordered',
      },
    };

    try {
      let dev = selectDeveloperModel(createInitialDeveloperState(), 'draft_sel', catalog);
      dev = setDeveloperGeometrySelectionScope(dev, scope);
      dev = applyDeveloperGeometryPick(
        dev,
        {
          status: 'hit',
          kind: 'vertex',
          hit: {
            reference: {
              assetId: scope.assetId,
              contentSha256: scope.contentSha256,
              topologySchemaVersion: scope.topologySchemaVersion,
              elementKind: 'vertex',
              elementId: 'v:0',
            },
            sourceIndex: 0,
            hitDistance: 5,
            worldPoint: [-1, -1, 0],
          },
        },
        'replace'
      );
      dev = setDeveloperGeometryElementKind(dev, 'edge');
      dev = applyDeveloperGeometryPick(
        dev,
        {
          status: 'hit',
          kind: 'edge',
          hit: {
            reference: {
              assetId: scope.assetId,
              contentSha256: scope.contentSha256,
              topologySchemaVersion: scope.topologySchemaVersion,
              elementKind: 'edge',
              elementId: 'e:0',
            },
            sourceIndex: 0,
            hitDistance: 5,
            worldPoint: [0, -1, 0],
          },
        },
        'replace'
      );
      assert.equal(dev.isDirty, false);

      // Clear active kind ('edge') preserves vertices!
      const afterClearActive = clearDeveloperGeometrySelectionKind(dev);
      assert.deepEqual(getDeveloperGeometrySelection(afterClearActive).selectedEdgeIds, []);
      assert.deepEqual(getDeveloperGeometrySelection(afterClearActive).selectedVertexIds, ['v:0']);
      assert.equal(afterClearActive.isDirty, false);

      // Clear all clears vertices, edges, and faces while preserving scope and non-dirty state
      const afterClearAll = clearDeveloperGeometrySelection(dev);
      assert.deepEqual(getDeveloperGeometrySelection(afterClearAll).selectedVertexIds, []);
      assert.deepEqual(getDeveloperGeometrySelection(afterClearAll).selectedEdgeIds, []);
      assert.equal(getDeveloperGeometrySelection(afterClearAll).scope?.assetId, scope.assetId);
      assert.equal(afterClearAll.isDirty, false);

      // Render DraftMeshAssetsPanel with active selection -> accessible Clear buttons, modifier guide, matching legend, NO Save button
      const html = renderToStaticMarkup(
        React.createElement(DraftMeshAssetsPanel, {
          selectedModelId: 'draft_sel',
          summary: draftSummary,
          initialAssets: [asset],
          initialSelectedAssetId: asset.assetId,
          initialTopologySummary: summary,
          previewSource: 'imported',
          activeImportedPreview: preview,
          geometrySelection: getDeveloperGeometrySelection(dev),
          geometryPickingEnabled: true,
          onClearActiveGeometrySelection: () => {},
          onClearAllGeometrySelection: () => {},
        })
      );
      assert.match(html, /data-clear-active-selection-btn="true" aria-label="Clear selected edges" aria-disabled="false"/);
      assert.match(html, /data-clear-all-selection-btn="true" aria-label="Clear all geometry selections" aria-disabled="false"/);
      assert.match(html, /data-geometry-selection-modifier-guide="true"/);
      assert.match(html, /Shift\+click: add/);
      assert.match(html, /Ctrl\/Cmd\+click: toggle/);
      assert.match(html, /Alt\+click: remove/);
      assert.match(html, /data-geometry-selection-legend="true"/);
      assert.match(html, new RegExp(GEOMETRY_SELECTION_OVERLAY_COLORS.activeVertex, 'i'));
      assert.match(html, new RegExp(GEOMETRY_SELECTION_OVERLAY_COLORS.activeEdge, 'i'));
      assert.match(html, /data-geometry-selection-last-id="e:0"/);
      assert.doesNotMatch(html, /Save Selection/i);

      // Empty selection disables both Clear buttons
      const emptyHtml = renderToStaticMarkup(
        React.createElement(DraftMeshAssetsPanel, {
          selectedModelId: 'draft_sel',
          summary: draftSummary,
          initialAssets: [asset],
          initialSelectedAssetId: asset.assetId,
          initialTopologySummary: summary,
          geometrySelection: getDeveloperGeometrySelection(afterClearAll),
          onClearActiveGeometrySelection: () => {},
          onClearAllGeometrySelection: () => {},
        })
      );
      assert.match(emptyHtml, /data-clear-active-selection-btn="true"[^>]*disabled=""/);
      assert.match(emptyHtml, /data-clear-all-selection-btn="true"[^>]*disabled=""/);

      // Static guard: geometrySelectionOverlay.ts has zero fetch/persistence calls
      const rawSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/workspaces/developer/geometrySelectionOverlay.ts'),
        'utf8'
      );
      const codeOnly = rawSrc
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(/\bfetch\s*\(/.test(codeOnly), false);
      assert.equal(/localStorage|sessionStorage|indexedDB/i.test(codeOnly), false);

      // Sculpt Mode remains isolated
      const sculpt = createInitialSculptSelectionState('human');
      assert.deepEqual(selectSculptModel(sculpt, 'human', createInitialCatalogState()), sculpt);
    } finally {
      preview.dispose();
    }
  });
});
