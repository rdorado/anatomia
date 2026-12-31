import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  MeshAssetRecord,
  MeshTopologyPageResponse,
  MeshTopologySummaryResponse,
  ModelDetail,
  ModelSummary,
} from '../../src/api/backendClient';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import DraftMeshAssetsPanel from '../../src/workspaces/developer/DraftMeshAssetsPanel';
import {
  DEFAULT_IMPORTED_MESH_VIS_OPTIONS,
  ImportedMeshDecodeError,
  createImportedMeshPreviewGuard,
  decodeImportedObjForPreview,
  fetchBoundedTopologyElements,
  formatSourceEdgeId,
  formatSourceFaceId,
  formatSourceVertexId,
  loadImportedMeshPreview,
} from '../../src/workspaces/developer/importedMeshPreview';

const QUAD_OBJ_POS =
  'v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf 1 2 3 4\n';
const QUAD_OBJ_NEG =
  'v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf -4 -3 -2 -1\n';

const NON_MANIFOLD_OBJ =
  'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 -1 0\nv 0 0 1\nv 9 9 9\nf 1 2 3\nf 1 2 4\nf 1 2 5\n';

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function makeSummary(
  text: string,
  counts: { vertices: number; faces: number; edges: number; triangles: number; quads?: number; ngons?: number },
  metrics: { boundaryEdges: number; nonManifoldEdges: number; isolatedVertices: number }
): MeshTopologySummaryResponse {
  const digest = sha256Hex(text);
  const assetId = `asset_sha256_${digest.slice(0, 24)}`;
  return {
    modelId: 'draft_viz',
    draftId: 'draft_viz',
    modelRevision: 'sha256:' + 'a'.repeat(64),
    integrityVerified: true,
    assetId,
    contentSha256: digest,
    topologySchemaVersion: '1.0',
    identityScope: 'immutable_asset_content',
    identityContract: {
      vertexPrefix: 'v:',
      edgePrefix: 'e:',
      facePrefix: 'f:',
      indexBase: 0,
      stableAcrossModifications: false,
      usesGpuBufferIndices: false,
    },
    assetSummary: {
      originalFilename: 'quad_panel.obj',
      format: 'obj',
      byteLength: Buffer.byteLength(text, 'utf8'),
      bindingStatus: 'unbound',
    },
    summaryOnly: true,
    includeAdjacency: false,
    includeTriangles: false,
    counts: {
      vertices: counts.vertices,
      faces: counts.faces,
      edges: counts.edges,
      triangles: counts.triangles,
      quads: counts.quads ?? 0,
      ngons: counts.ngons ?? 0,
    },
    metrics: {
      boundaryEdges: metrics.boundaryEdges,
      manifoldInteriorEdges: counts.edges - metrics.boundaryEdges - metrics.nonManifoldEdges,
      nonManifoldEdges: metrics.nonManifoldEdges,
      inconsistentWindingEdges: 0,
      isolatedVertices: metrics.isolatedVertices,
      degeneratePolygons: 0,
      degenerateTriangles: 0,
      duplicateVertexPositions: 0,
      connectedComponents: 1,
      surfaceConnectedComponents: 1,
      eulerCharacteristic: counts.vertices - counts.edges + counts.faces,
      eulerApplicable: metrics.nonManifoldEdges === 0 && metrics.isolatedVertices === 0,
      eulerAssumptions: 'V - E + F',
    },
    diagnostics: [],
    diagnosticSummary: { errorCount: 0, warningCount: 0, infoCount: 0 },
    triangulation: {
      policy: 'fan_ordered',
      totalTriangles: counts.triangles,
      identityNote: 'fan_ordered does not guarantee concave polygon rendering.',
      triangles: [],
    },
    pagination: {
      offset: 0,
      limit: 0,
      maxLimit: 5000,
      elementKind: 'all',
      truncated: false,
    },
  };
}

const DRAFT_SUMMARY: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'draft_viz',
  modelVersion: '1.0.0',
  family: 'human',
  name: 'Viz Draft',
  label: 'Viz Draft',
  description: 'Editable draft',
  status: 'draft',
  available: true,
  origin: 'user-defined',
  draftId: 'draft_viz',
  revision: 'sha256:' + 'a'.repeat(64),
  manifestRevision: 'sha256:' + 'a'.repeat(64),
  modelRevision: 'sha256:' + 'b'.repeat(64),
  geometryConfigRevision: 'sha256:' + 'c'.repeat(64),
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
  components: [
    {
      id: 'head',
      label: 'Head',
      plugin: 'human.head',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['head'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['face'],
    },
  ],
};

const DRAFT_DETAIL: ModelDetail = {
  ...DRAFT_SUMMARY,
  categories: [],
  parameters: [],
  components: DRAFT_SUMMARY.components ?? [],
  materials: {
    finishes: [],
    skinTones: [],
    irisColors: [],
    hairColors: [],
    lipColors: [],
  },
  presets: [],
};

describe('ANAT-302C: OBJ decoding, provenance, canonical topology, budgets & GPU disposal', () => {
  it('preserves source polygon/triangle provenance, negative OBJ indices, and canonical sorted edges without fake fan diagonals', () => {
    const posSummary = makeSummary(
      QUAD_OBJ_POS,
      { vertices: 4, faces: 1, edges: 4, triangles: 2, quads: 1 },
      { boundaryEdges: 4, nonManifoldEdges: 0, isolatedVertices: 0 }
    );
    const negSummary = makeSummary(
      QUAD_OBJ_NEG,
      { vertices: 4, faces: 1, edges: 4, triangles: 2, quads: 1 },
      { boundaryEdges: 4, nonManifoldEdges: 0, isolatedVertices: 0 }
    );

    const posPreview = decodeImportedObjForPreview(
      new TextEncoder().encode(QUAD_OBJ_POS),
      posSummary
    );
    const negPreview = decodeImportedObjForPreview(
      new TextEncoder().encode(QUAD_OBJ_NEG),
      negSummary
    );

    try {
      // Exact source identity & negative index equivalence
      assert.equal(formatSourceVertexId(0), 'v:0');
      assert.equal(formatSourceEdgeId(1), 'e:1');
      assert.equal(formatSourceFaceId(0), 'f:0');
      assert.deepEqual(
        Array.from(posPreview.canonicalTopology.edgeEndpoints),
        [0, 1, 0, 3, 1, 2, 2, 3]
      );
      assert.deepEqual(
        Array.from(negPreview.canonicalTopology.edgeEndpoints),
        Array.from(posPreview.canonicalTopology.edgeEndpoints)
      );

      // 1 source quad -> 2 derived fan_ordered triangles, both referencing f:0
      assert.equal(posPreview.sourceCounts.faces, 1);
      assert.equal(posPreview.sourceCounts.triangles, 2);
      assert.deepEqual(Array.from(posPreview.provenance.triangleToSourceFace), [0, 0]);
      assert.deepEqual(Array.from(posPreview.provenance.triangleLocalIndex), [0, 1]);
      assert.equal(posPreview.provenance.policy, 'fan_ordered');
      assert.match(posPreview.provenance.concaveLimitationNote, /concave/i);

      // Canonical source edges geometry contains ONLY the 4 polygon perimeter edges (8 indices), NOT the diagonal!
      assert.ok(posPreview.geometries.sourceEdgesGeometry);
      assert.equal(posPreview.geometries.sourceEdgesGeometry.getIndex()?.count, 8);
      assert.equal(posPreview.geometries.boundaryEdgesGeometry?.getIndex()?.count, 8);
      assert.equal(posPreview.geometries.nonManifoldEdgesGeometry, null);
      assert.equal(posPreview.geometries.sourceVerticesGeometry.getAttribute('position').count, 4);
      assert.equal(posPreview.geometries.shadedGeometry.getAttribute('position').count, 6);
      assert.equal(posPreview.isPartial, false);
    } finally {
      posPreview.dispose();
      negPreview.dispose();
    }
  });

  it('classifies canonical boundary edges, non-manifold edges, and isolated vertices and disposes owned GPU resources cleanly', () => {
    const nmSummary = makeSummary(
      NON_MANIFOLD_OBJ,
      { vertices: 6, faces: 3, edges: 7, triangles: 3 },
      { boundaryEdges: 6, nonManifoldEdges: 1, isolatedVertices: 1 }
    );
    const preview = decodeImportedObjForPreview(
      new TextEncoder().encode(NON_MANIFOLD_OBJ),
      nmSummary
    );

    assert.deepEqual(Array.from(preview.canonicalTopology.nonManifoldEdgeIndices), [0]); // (0,1)
    assert.deepEqual(Array.from(preview.canonicalTopology.isolatedVertexIndices), [5]); // v:5
    assert.equal(preview.canonicalTopology.boundaryEdgeIndices.length, 6);
    assert.equal(preview.geometries.nonManifoldEdgesGeometry?.getIndex()?.count, 2);
    assert.equal(preview.geometries.boundaryEdgesGeometry?.getIndex()?.count, 12);

    // Verify safe idempotent disposal detaches shared position attribute on line overlays
    assert.equal(preview.isDisposed(), false);
    preview.dispose();
    assert.equal(preview.isDisposed(), true);
    assert.equal(preview.geometries.sourceEdgesGeometry?.getAttribute('position'), undefined);
    assert.equal(preview.geometries.boundaryEdgesGeometry?.getAttribute('position'), undefined);
    assert.equal(preview.geometries.nonManifoldEdgesGeometry?.getAttribute('position'), undefined);
    // Calling dispose twice is safe
    assert.doesNotThrow(() => preview.dispose());
  });

  it('rejects malformed OBJ, schema mismatch, summary mismatch, and SHA-256 content mismatch', async () => {
    const goodSummary = makeSummary(
      QUAD_OBJ_POS,
      { vertices: 4, faces: 1, edges: 4, triangles: 2, quads: 1 },
      { boundaryEdges: 4, nonManifoldEdges: 0, isolatedVertices: 0 }
    );

    // Summary count mismatch rejected
    const wrongSummary: MeshTopologySummaryResponse = {
      ...goodSummary,
      counts: { ...goodSummary.counts, faces: 99 },
    };
    assert.throws(
      () => decodeImportedObjForPreview(new TextEncoder().encode(QUAD_OBJ_POS), wrongSummary),
      (err: unknown) =>
        err instanceof ImportedMeshDecodeError && err.code === 'topology_summary_mismatch'
    );

    // Unsupported topology schema rejected
    const badSchema: MeshTopologySummaryResponse = {
      ...goodSummary,
      topologySchemaVersion: '9.9',
    };
    assert.throws(
      () => decodeImportedObjForPreview(new TextEncoder().encode(QUAD_OBJ_POS), badSchema),
      (err: unknown) =>
        err instanceof ImportedMeshDecodeError && err.code === 'unsupported_topology_schema'
    );

    // Malformed NaN OBJ rejected
    assert.throws(
      () =>
        decodeImportedObjForPreview(
          new TextEncoder().encode('v NaN 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'),
          goodSummary
        ),
      (err: unknown) =>
        err instanceof ImportedMeshDecodeError && err.code === 'non_finite_coordinate'
    );

    // Client-side SHA-256 mismatch rejected in loadImportedMeshPreview
    await assert.rejects(
      () =>
        loadImportedMeshPreview('draft_viz', goodSummary.assetId, {
          existingSummary: goodSummary,
          fetchContentFn: async () => new TextEncoder().encode(QUAD_OBJ_POS + '# tampered\n'),
        }),
      (err: unknown) =>
        err instanceof ImportedMeshDecodeError && err.code === 'content_hash_mismatch'
    );
  });

  it('enforces explicit Partial Inspection Mode budgets and bounded topology pagination without silent truncation', async () => {
    // 4x4 grid => 25 verts, 16 quads, 40 edges, 32 triangles
    const lines: string[] = [];
    for (let r = 0; r <= 4; r += 1) {
      for (let c = 0; c <= 4; c += 1) {
        lines.push(`v ${c} ${r} 0`);
      }
    }
    for (let r = 0; r < 4; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        const v0 = r * 5 + c + 1;
        lines.push(`f ${v0} ${v0 + 1} ${v0 + 6} ${v0 + 5}`);
      }
    }
    const gridObj = lines.join('\n') + '\n';
    const gridSummary = makeSummary(
      gridObj,
      { vertices: 25, faces: 16, edges: 40, triangles: 32, quads: 16 },
      { boundaryEdges: 16, nonManifoldEdges: 0, isolatedVertices: 0 }
    );

    const partial = decodeImportedObjForPreview(
      new TextEncoder().encode(gridObj),
      gridSummary,
      {
        budgets: {
          maxFullRenderFaces: 6,
          maxFullRenderTriangles: 12,
          maxFullRenderEdges: 20,
        },
      }
    );

    try {
      assert.equal(partial.isPartial, true);
      assert.ok(partial.partialReason);
      assert.match(partial.partialReason, /Partial Inspection Mode/i);
      assert.equal(partial.sourceCounts.faces, 16);
      assert.equal(partial.renderedCounts.faces, 6);
      assert.equal(partial.renderedCounts.triangles, 12);
      assert.equal(partial.renderedCounts.edges, 20);
    } finally {
      partial.dispose();
    }

    // Bounded pagination stops at maxPages/maxItems and labels result partial
    let requestedOffsets: number[] = [];
    const paged = await fetchBoundedTopologyElements('draft_viz', gridSummary.assetId, 'faces', {
      pageSize: 5,
      maxPages: 2,
      maxItems: 100,
      fetchPageFn: async (_mid, _aid, opts) => {
        const offset = opts?.offset ?? 0;
        const limit = opts?.limit ?? 5;
        requestedOffsets.push(offset);
        const returned = Math.min(limit, 16 - offset);
        const hasMore = offset + returned < 16;
        return {
          ...gridSummary,
          summaryOnly: false,
          elements: { vertices: [], edges: [], faces: [] },
          pagination: {
            offset,
            limit,
            maxLimit: 5000,
            elementKind: 'faces',
            faces: {
              total: 16,
              returned,
              hasMore,
              nextOffset: hasMore ? offset + returned : null,
            },
            truncated: hasMore,
          },
        } as MeshTopologyPageResponse;
      },
    });
    assert.deepEqual(requestedOffsets, [0, 5]);
    assert.equal(paged.pagesFetched, 2);
    assert.equal(paged.fetchedCount, 10);
    assert.equal(paged.totalCount, 16);
    assert.equal(paged.isPartial, true);
    assert.match(paged.partialReason ?? '', /10 of 16/);
  });

  it('aborts superseded preview requests and ignores stale responses via monotonic guard', async () => {
    const guard = createImportedMeshPreviewGuard();
    const h1 = guard.begin('draft_viz', 'asset_a');
    assert.equal(guard.isCurrent(h1.seq, 'draft_viz', 'asset_a'), true);
    assert.equal(h1.signal.aborted, false);

    const h2 = guard.begin('draft_viz', 'asset_b');
    assert.equal(h1.signal.aborted, true);
    assert.equal(guard.isCurrent(h1.seq, 'draft_viz', 'asset_a'), false);
    assert.equal(guard.isCurrent(h2.seq, 'draft_viz', 'asset_b'), true);

    const goodSummary = makeSummary(
      QUAD_OBJ_POS,
      { vertices: 4, faces: 1, edges: 4, triangles: 2, quads: 1 },
      { boundaryEdges: 4, nonManifoldEdges: 0, isolatedVertices: 0 }
    );
    await assert.rejects(
      () =>
        loadImportedMeshPreview('draft_viz', goodSummary.assetId, {
          existingSummary: goodSummary,
          signal: h1.signal,
          fetchContentFn: async () => new TextEncoder().encode(QUAD_OBJ_POS),
        }),
      (err: unknown) => (err as Error).name === 'AbortError'
    );

    guard.invalidate();
    assert.equal(h2.signal.aborted, true);
  });
});

describe('ANAT-302C: UI controls, legend, partial banner, camera preservation, and Sculpt isolation', () => {
  it('renders Preview Imported Mesh, Return to Procedural, Fit Imported Mesh, overlay toggles, legend, and Partial Inspection banner', () => {
    const summary = makeSummary(
      QUAD_OBJ_POS,
      { vertices: 4, faces: 1, edges: 4, triangles: 2, quads: 1 },
      { boundaryEdges: 4, nonManifoldEdges: 0, isolatedVertices: 0 }
    );
    const preview = decodeImportedObjForPreview(
      new TextEncoder().encode(QUAD_OBJ_POS),
      summary,
      { budgets: { maxFullRenderFaces: 0 } }
    );

    const assetRecord: MeshAssetRecord = {
      assetId: summary.assetId,
      contentSha256: summary.contentSha256,
      storagePath: `assets/blobs/sha256/${summary.contentSha256.slice(0, 2)}/${summary.contentSha256}.blob`,
      originalFilename: 'quad_panel.obj',
      format: 'obj',
      byteLength: Buffer.byteLength(QUAD_OBJ_POS, 'utf8'),
      importedAt: '2026-12-30T12:00:00Z',
      validationStatus: 'valid',
      metadataSchemaVersion: '1.0',
      bindingStatus: 'unbound',
      metadata: {
        vertexCount: 4,
        texcoordCount: 0,
        normalCount: 0,
        faceCount: 1,
        triangleCount: 2,
        quadCount: 1,
        ngonCount: 0,
        degenerateFaceCount: 0,
        duplicateVertexCount: 0,
        triangulationPolicy: 'fan_ordered',
      },
    };

    try {
      const panelHtml = renderToStaticMarkup(
        React.createElement(DraftMeshAssetsPanel, {
          selectedModelId: 'draft_viz',
          summary: DRAFT_SUMMARY,
          detail: DRAFT_DETAIL,
          initialAssets: [assetRecord],
          initialSelectedAssetId: assetRecord.assetId,
          initialTopologySummary: summary,
          previewSource: 'imported',
          activeImportedPreview: preview,
          importedVisualizationOptions: DEFAULT_IMPORTED_MESH_VIS_OPTIONS,
          onPreviewImportedAsset: () => {},
          onSwitchPreviewSource: () => {},
          onFitImportedMesh: () => {},
          onChangeImportedVisualizationOptions: () => {},
        })
      );
      assert.match(panelHtml, /data-preview-imported-mesh-btn="true"/);
      assert.match(panelHtml, /data-return-procedural-preview-btn="true"/);
      assert.match(panelHtml, /data-fit-imported-mesh-btn="true"/);
      assert.match(panelHtml, /data-imported-preview-partial="true"/);
      assert.match(panelHtml, /Partial Inspection Mode/);
      assert.match(panelHtml, /data-imported-visualization-controls="true"/);
      assert.match(panelHtml, /Distinguish source polygon faces/);
      assert.match(panelHtml, /Highlight canonical boundary edges/);
      assert.match(panelHtml, /Highlight non-manifold edges/);
      assert.match(panelHtml, /data-imported-topology-legend="true"/);

      const wsHtml = renderToStaticMarkup(
        React.createElement(DeveloperWorkspace, {
          state: {
            ...createInitialDeveloperState(),
            selectedModelId: 'draft_viz',
            visibleComponentIds: ['head'],
            activeComponentId: 'head',
          },
          catalogModels: [DRAFT_SUMMARY],
          selectedModelDetail: DRAFT_DETAIL,
          previewSource: 'imported',
          activeImportedPreview: preview,
        })
      );
      assert.match(wsHtml, /data-imported-viewport-banner="true"/);
      assert.match(wsHtml, /Imported OBJ Preview: quad_panel\.obj/);
      assert.match(wsHtml, /Return to Procedural Preview/);
      assert.match(wsHtml, /Fit Imported Mesh/);
    } finally {
      preview.dispose();
    }
  });

  it('verifies Viewport3D isolates importedAssetPreviewGroup from procedural & Sculpt layers, preserves camera on switch, and disposes owned materials', () => {
    const viewportSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/Viewport3D.tsx'),
      'utf8'
    );
    // Dedicated Three.js group separate from characterGroup and developerPreviewGroup
    assert.match(viewportSrc, /importedAssetPreviewGroup\.name = 'DeveloperImportedAssetPreview'/);
    assert.match(viewportSrc, /developerPreviewGroup\.visible = isDev && !showImported/);
    assert.match(viewportSrc, /importedAssetPreviewGroup\.visible = showImported/);
    // Camera only reframed on deliberate importedFrameTrigger
    assert.match(viewportSrc, /if \(importedFrameTrigger === 0\) return;/);
    assert.match(viewportSrc, /apiRef\.current\?\.reframeImportedAssetPreview\(\);/);
    // All 7 dedicated imported-asset materials disposed on unmount
    for (const mat of [
      'importedSolidMat',
      'importedPolyFaceMat',
      'importedEdgeMat',
      'importedSolidEdgeMat',
      'importedBoundaryEdgeMat',
      'importedNonManifoldEdgeMat',
      'importedPointsMat',
    ]) {
      assert.match(viewportSrc, new RegExp(`${mat}\\.dispose\\(\\)`));
    }
  });
});
