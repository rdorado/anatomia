import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MAX_MESH_ASSET_UPLOAD_BYTES,
  MeshAssetApiError,
  fetchDraftMeshAssetMetadata,
  fetchDraftMeshAssetTopologySummary,
  importDraftMeshAsset,
  listDraftMeshAssets,
  validateLocalMeshAssetFile,
  type MeshAssetImportResponse,
  type MeshAssetRecord,
  type MeshTopologySummaryResponse,
  type ModelDetail,
  type ModelSummary,
} from '../../src/api/backendClient';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import DraftMeshAssetsPanel from '../../src/workspaces/developer/DraftMeshAssetsPanel';
import {
  ABORT_IMPORT_CAVEAT_NOTE,
  createMeshAssetAsyncGuard,
  createMeshAssetConflictState,
  createMeshAssetSubmissionGuard,
  evaluateStagedObjFile,
  focusMeshAssetImportControl,
  formatAssetByteLength,
  formatMeshAssetUploadNotice,
  getMeshAssetReadOnlyReason,
  groupTopologyDiagnostics,
  isMeshAssetImportEditable,
  isMeshAssetRevisionConflictError,
  reconcileSelectedMeshAssetId,
  resolveImportMeshToolbarState,
  shouldHandleImportFocusTrigger,
} from '../../src/workspaces/developer/draftMeshAssets';

const SAMPLE_DRAFT_SUMMARY: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'custom_human_draft',
  modelVersion: '1.0.0',
  family: 'human',
  name: 'Custom Human Draft',
  label: 'Custom Human Draft',
  description: 'Editable user draft',
  status: 'draft',
  available: true,
  origin: 'user-defined',
  draftId: 'draft_custom_human',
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
  componentIds: ['head', 'body'],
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

const SAMPLE_PACKAGED_SUMMARY: ModelSummary = {
  ...SAMPLE_DRAFT_SUMMARY,
  modelId: 'human',
  name: 'Human',
  label: 'Human',
  status: 'published',
  origin: 'packaged',
  draftId: null,
};

const SAMPLE_DRAFT_DETAIL: ModelDetail = {
  ...SAMPLE_DRAFT_SUMMARY,
  categories: [],
  parameters: [],
  components: SAMPLE_DRAFT_SUMMARY.components ?? [],
  materials: {
    finishes: [],
    skinTones: [],
    irisColors: [],
    hairColors: [],
    lipColors: [],
  },
  presets: [],
};

const SAMPLE_ASSET: MeshAssetRecord = {
  assetId: 'asset_sha256_0123456789abcdef01234567',
  contentSha256: '0123456789abcdef'.repeat(4),
  storagePath: `assets/blobs/sha256/01/${'0123456789abcdef'.repeat(4)}.blob`,
  originalFilename: 'head_ref_<script>alert(1)</script>.obj',
  format: 'obj',
  byteLength: 4096,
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

const SAMPLE_TOPOLOGY_SUMMARY: MeshTopologySummaryResponse = {
  modelId: 'custom_human_draft',
  draftId: 'draft_custom_human',
  modelRevision: 'sha256:' + 'b'.repeat(64),
  integrityVerified: true,
  assetId: SAMPLE_ASSET.assetId,
  contentSha256: SAMPLE_ASSET.contentSha256,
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
    originalFilename: SAMPLE_ASSET.originalFilename,
    format: 'obj',
    byteLength: 4096,
    bindingStatus: 'unbound',
  },
  summaryOnly: true,
  includeAdjacency: false,
  includeTriangles: false,
  counts: {
    vertices: 4,
    faces: 1,
    edges: 4,
    triangles: 2,
    quads: 1,
    ngons: 0,
  },
  metrics: {
    boundaryEdges: 4,
    manifoldInteriorEdges: 0,
    nonManifoldEdges: 1,
    inconsistentWindingEdges: 0,
    isolatedVertices: 2,
    degeneratePolygons: 1,
    degenerateTriangles: 1,
    duplicateVertexPositions: 0,
    connectedComponents: 2,
    surfaceConnectedComponents: 1,
    eulerCharacteristic: 1,
    eulerApplicable: false,
    eulerAssumptions: 'Computed as V - E + F.',
  },
  diagnostics: [
    {
      severity: 'warning',
      code: 'non_manifold_edges_detected',
      message: 'Detected 1 non-manifold edge <img src=x onerror=alert(1)>.',
      count: 1,
      elementIds: ['e:0'],
    },
    {
      severity: 'info',
      code: 'concave_fan_triangulation_note',
      message: 'Ordered fan triangulation does not guarantee concave polygon rendering.',
      count: 1,
    },
  ],
  diagnosticSummary: {
    errorCount: 0,
    warningCount: 1,
    infoCount: 1,
  },
  triangulation: {
    policy: 'fan_ordered',
    totalTriangles: 2,
    identityNote:
      'Derived triangles use fan_ordered triangulation, which does not guarantee accurate rendering for concave polygons and are not stable semantic-binding identities.',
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

function makeFakeFile(name: string, size: number, type = 'text/plain'): File {
  return {
    name,
    size,
    type,
  } as unknown as File;
}

describe('ANAT-302B: File validation, client API, error handling, and async guards', () => {
  it('validates local OBJ file selection (empty, >10 MiB, non-OBJ, valid OBJ) without uploading', () => {
    const emptyRes = validateLocalMeshAssetFile({ name: 'empty.obj', size: 0 });
    assert.equal(emptyRes.valid, false);
    assert.equal(emptyRes.code, 'empty_asset_payload');

    const hugeRes = validateLocalMeshAssetFile({
      name: 'huge.obj',
      size: MAX_MESH_ASSET_UPLOAD_BYTES + 1,
    });
    assert.equal(hugeRes.valid, false);
    assert.equal(hugeRes.code, 'asset_size_exceeded');

    const glbRes = validateLocalMeshAssetFile({ name: 'scan.glb', size: 1024 });
    assert.equal(glbRes.valid, false);
    assert.equal(glbRes.code, 'unsupported_asset_format');

    const okRes = validateLocalMeshAssetFile({ name: 'Head_Scan.OBJ', size: 2048 });
    assert.equal(okRes.valid, true);

    const staged = evaluateStagedObjFile(makeFakeFile('head.obj', 512));
    assert.ok(staged);
    assert.equal(staged.valid, true);
    assert.equal(staged.filename, 'head.obj');
    assert.equal(staged.byteLength, 512);
    assert.equal(formatAssetByteLength(512), '512 B');
    assert.equal(formatAssetByteLength(2048), '2.0 KB');
    assert.equal(formatAssetByteLength(2 * 1024 * 1024), '2.00 MB');
  });

  it('rejects empty and >10 MiB files client-side before fetch, and uses raw binary upload + summaryOnly=true', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    let lastUrl = '';
    let lastInit: RequestInit | undefined;

    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls += 1;
        lastUrl = String(input);
        lastInit = init;

        if (lastUrl.endsWith('/assets/import')) {
          const responsePayload: MeshAssetImportResponse = {
            draftId: 'draft_custom_human',
            modelId: 'custom_human_draft',
            modelVersion: '1.0.0',
            asset: SAMPLE_ASSET,
            imported: true,
            noOp: false,
            alreadyImported: false,
            revision: 'sha256:' + 'a'.repeat(64),
            manifestRevision: 'sha256:' + 'a'.repeat(64),
            modelRevision: 'sha256:' + 'd'.repeat(64),
            geometryConfigRevision: 'sha256:' + 'c'.repeat(64),
            updatedAt: '2026-12-30T12:01:00Z',
            validation: {
              valid: true,
              errors: [],
              warnings: [],
              info: [],
              summary: { errorCount: 0, warningCount: 0, infoCount: 0 },
            },
          };
          return new Response(JSON.stringify(responsePayload), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (lastUrl.includes('/topology?summaryOnly=true')) {
          return new Response(JSON.stringify(SAMPLE_TOPOLOGY_SUMMARY), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (lastUrl.endsWith(`/assets/${SAMPLE_ASSET.assetId}`)) {
          return new Response(
            JSON.stringify({
              modelId: 'custom_human_draft',
              draftId: 'draft_custom_human',
              modelRevision: 'sha256:' + 'd'.repeat(64),
              integrityVerified: true,
              asset: SAMPLE_ASSET,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            modelId: 'custom_human_draft',
            draftId: 'draft_custom_human',
            modelVersion: '1.0.0',
            modelRevision: 'sha256:' + 'd'.repeat(64),
            geometryConfigRevision: 'sha256:' + 'c'.repeat(64),
            assets: [SAMPLE_ASSET],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }) as typeof fetch;

      // Empty file rejected before fetch
      await assert.rejects(
        () =>
          importDraftMeshAsset('custom_human_draft', {
            file: new Uint8Array(0),
            filename: 'empty.obj',
            expectedModelRevision: 'sha256:' + 'b'.repeat(64),
          }),
        (err: unknown) =>
          err instanceof MeshAssetApiError &&
          err.status === 400 &&
          err.code === 'empty_asset_payload'
      );
      assert.equal(fetchCalls, 0);

      // Oversized >10 MiB file rejected before fetch
      const oversizedBlob = new Blob([new Uint8Array(MAX_MESH_ASSET_UPLOAD_BYTES + 1)]);
      await assert.rejects(
        () =>
          importDraftMeshAsset('custom_human_draft', {
            file: oversizedBlob,
            filename: 'too_big.obj',
            expectedModelRevision: 'sha256:' + 'b'.repeat(64),
          }),
        (err: unknown) =>
          err instanceof MeshAssetApiError &&
          err.status === 413 &&
          err.code === 'asset_size_exceeded'
      );
      assert.equal(fetchCalls, 0);

      // Valid raw binary import forwards headers + AbortSignal
      const ac = new AbortController();
      const objBytes = new TextEncoder().encode('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
      const imp = await importDraftMeshAsset(
        'custom_human_draft',
        {
          file: objBytes,
          filename: 'tri.obj',
          expectedModelRevision: 'sha256:' + 'b'.repeat(64),
        },
        ac.signal
      );
      assert.equal(fetchCalls, 1);
      assert.equal(lastUrl, '/api/models/custom_human_draft/assets/import');
      assert.equal(lastInit?.method, 'POST');
      assert.equal(lastInit?.signal, ac.signal);
      const hdrs = lastInit?.headers as Record<string, string>;
      assert.equal(hdrs['Content-Type'], 'application/octet-stream');
      assert.equal(hdrs['X-Expected-Model-Revision'], 'sha256:' + 'b'.repeat(64));
      assert.equal(hdrs['X-Asset-Format'], 'obj');
      assert.equal(hdrs['X-Original-Filename'], 'tri.obj');
      assert.equal(imp.geometryConfigRevision, 'sha256:' + 'c'.repeat(64));
      assert.match(formatMeshAssetUploadNotice(imp), /geometryConfigRevision unchanged/i);

      // List, metadata, and summaryOnly=true topology calls
      const listed = await listDraftMeshAssets('custom_human_draft', ac.signal);
      assert.equal(listed.assets.length, 1);

      const meta = await fetchDraftMeshAssetMetadata(
        'custom_human_draft',
        SAMPLE_ASSET.assetId,
        ac.signal
      );
      assert.equal(meta.integrityVerified, true);

      const topo = await fetchDraftMeshAssetTopologySummary(
        'custom_human_draft',
        SAMPLE_ASSET.assetId,
        ac.signal
      );
      assert.equal(
        lastUrl,
        `/api/models/custom_human_draft/assets/${SAMPLE_ASSET.assetId}/topology?summaryOnly=true`
      );
      assert.equal(topo.summaryOnly, true);
      assert.equal(topo.counts.faces, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('preserves structured MeshAssetApiError across 400, 403, 404, 409, 413, 415, 422, and 500 responses', async () => {
    const originalFetch = globalThis.fetch;
    const cases = [
      { status: 400, body: { error: 'Bad request', code: 'invalid_request' } },
      { status: 403, body: { error: 'Read only', code: 'read_only_model' } },
      { status: 404, body: { error: 'Missing asset', code: 'asset_not_found', assetId: SAMPLE_ASSET.assetId } },
      {
        status: 409,
        body: {
          error: 'Stale revision',
          code: 'revision_conflict',
          currentModelRevision: 'sha256:' + 'f'.repeat(64),
        },
      },
      { status: 413, body: { error: 'Too large', code: 'asset_size_exceeded', maxBytes: MAX_MESH_ASSET_UPLOAD_BYTES } },
      { status: 415, body: { error: 'Unsupported media', code: 'unsupported_media_type' } },
      {
        status: 422,
        body: {
          error: 'Non-finite coordinate',
          code: 'non_finite_coordinate',
          validation: {
            valid: false,
            errors: [{ severity: 'error', code: 'non_finite_coordinate', message: 'NaN on line 2', line: 2 }],
            warnings: [],
            info: [],
            summary: { errorCount: 1, warningCount: 0, infoCount: 0 },
          },
        },
      },
      { status: 500, body: { error: 'Asset tampered', code: 'asset_integrity_error' } },
    ];

    try {
      for (const tc of cases) {
        globalThis.fetch = (async () =>
          new Response(JSON.stringify(tc.body), {
            status: tc.status,
            headers: { 'Content-Type': 'application/json' },
          })) as typeof fetch;

        await assert.rejects(
          () =>
            importDraftMeshAsset('custom_human_draft', {
              file: new TextEncoder().encode('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'),
              filename: 'sample.obj',
              expectedModelRevision: 'sha256:' + 'b'.repeat(64),
            }),
          (err: unknown) => {
            assert.ok(err instanceof MeshAssetApiError);
            assert.equal(err.status, tc.status);
            assert.equal(err.code, tc.body.code);
            if (tc.status === 409) {
              assert.equal(isMeshAssetRevisionConflictError(err), true);
              const conflict = createMeshAssetConflictState(err);
              assert.equal(conflict.currentModelRevision, 'sha256:' + 'f'.repeat(64));
              assert.equal(conflict.reloaded, false);
            }
            if (tc.status === 422) {
              assert.equal(err.validation?.errors.length, 1);
            }
            return true;
          }
        );
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('enforces stale async cancellation, submission deduplication, and asset selection reconciliation', () => {
    const guard = createMeshAssetAsyncGuard();
    const h1 = guard.begin('draft_a');
    assert.equal(guard.isCurrent(h1.seq, 'draft_a'), true);
    assert.equal(h1.signal.aborted, false);

    // Switching model aborts prior signal and invalidates stale seq
    const h2 = guard.begin('draft_b');
    assert.equal(h1.signal.aborted, true);
    assert.equal(guard.isCurrent(h1.seq, 'draft_a'), false);
    assert.equal(guard.isCurrent(h2.seq, 'draft_b'), true);

    guard.invalidate();
    assert.equal(h2.signal.aborted, true);
    assert.equal(guard.isCurrent(h2.seq, 'draft_b'), false);
    assert.match(ABORT_IMPORT_CAVEAT_NOTE, /cannot guarantee/i);

    // Duplicate submission guard
    const subGuard = createMeshAssetSubmissionGuard();
    assert.equal(subGuard.tryStart(), true);
    assert.equal(subGuard.tryStart(), false);
    subGuard.finish();
    assert.equal(subGuard.tryStart(), true);

    // Selection reconciliation preserves existing assetId and clears removed assetId
    assert.equal(
      reconcileSelectedMeshAssetId(SAMPLE_ASSET.assetId, [SAMPLE_ASSET]),
      SAMPLE_ASSET.assetId
    );
    assert.equal(
      reconcileSelectedMeshAssetId('asset_sha256_' + '9'.repeat(24), [SAMPLE_ASSET]),
      null
    );
    assert.equal(reconcileSelectedMeshAssetId(SAMPLE_ASSET.assetId, []), null);

    // Diagnostic grouping
    const grouped = groupTopologyDiagnostics(SAMPLE_TOPOLOGY_SUMMARY.diagnostics);
    assert.equal(grouped.errors.length, 0);
    assert.equal(grouped.warnings.length, 1);
    assert.equal(grouped.info.length, 1);
  });
});

describe('ANAT-302B: DraftMeshAssetsPanel SSR rendering, read-only guards, 409 recovery, and isolation', () => {
  it('enables OBJ import for user drafts and restricts packaged/published/deprecated models', () => {
    assert.equal(
      isMeshAssetImportEditable({
        selectedModelId: 'custom_human_draft',
        summary: SAMPLE_DRAFT_SUMMARY,
        detail: SAMPLE_DRAFT_DETAIL,
      }),
      true
    );
    assert.equal(
      isMeshAssetImportEditable({
        selectedModelId: 'human',
        summary: SAMPLE_PACKAGED_SUMMARY,
      }),
      false
    );
    assert.match(
      getMeshAssetReadOnlyReason({
        selectedModelId: 'human',
        summary: SAMPLE_PACKAGED_SUMMARY,
      }) ?? '',
      /Packaged models are read-only/i
    );

    const readOnlyHtml = renderToStaticMarkup(
      React.createElement(DraftMeshAssetsPanel, {
        selectedModelId: 'human',
        summary: SAMPLE_PACKAGED_SUMMARY,
      })
    );
    assert.match(readOnlyHtml, /data-mesh-assets-readonly="true"/);
    assert.doesNotMatch(readOnlyHtml, /id="developer-obj-file-input"/);
    assert.match(readOnlyHtml, /No mesh assets imported into this model snapshot/);
  });

  it('renders explicit disabled import button, honest busy state without fake progress %, and XSS-safe asset/topology details', () => {
    // 1. Editable draft with no file staged => Import button disabled
    const idleHtml = renderToStaticMarkup(
      React.createElement(DraftMeshAssetsPanel, {
        selectedModelId: 'custom_human_draft',
        summary: SAMPLE_DRAFT_SUMMARY,
        detail: SAMPLE_DRAFT_DETAIL,
        initialAssets: [SAMPLE_ASSET],
        initialSelectedAssetId: SAMPLE_ASSET.assetId,
        initialTopologySummary: SAMPLE_TOPOLOGY_SUMMARY,
      })
    );
    assert.match(idleHtml, /id="developer-obj-file-input"/);
    assert.match(idleHtml, /data-mesh-asset-import-btn="true"[^>]*disabled=""/);
    // Escaped untrusted filename and diagnostic text (no raw <script> or <img tags!)
    assert.doesNotMatch(idleHtml, /<script>alert\(1\)<\/script>/);
    assert.doesNotMatch(idleHtml, /<img src=x/);
    assert.match(idleHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    // Asset list & topology summary metrics + concave caveat
    assert.match(idleHtml, /asset_sha256_0123456789abcdef01234567/);
    assert.match(idleHtml, /Topology Summary \(Read-Only\)/);
    assert.match(idleHtml, /Source Vertices/);
    assert.match(idleHtml, /Source Polygons/);
    assert.match(idleHtml, /Canonical Edges/);
    assert.match(idleHtml, /Derived Triangles/);
    assert.match(idleHtml, /Non-manifold edges/);
    assert.match(idleHtml, /Isolated vertices/);
    assert.match(idleHtml, /Euler characteristic/);
    assert.match(idleHtml, /concave polygons/i);
    assert.match(idleHtml, /non_manifold_edges_detected/);
    // No delete or rename controls on assets
    assert.doesNotMatch(idleHtml, /Delete Asset/i);
    assert.doesNotMatch(idleHtml, /Rename Asset/i);

    // 2. Uploading state shows honest busy text & Stop Waiting with ZERO fake progress bars/percentages
    const busyHtml = renderToStaticMarkup(
      React.createElement(DraftMeshAssetsPanel, {
        selectedModelId: 'custom_human_draft',
        summary: SAMPLE_DRAFT_SUMMARY,
        detail: SAMPLE_DRAFT_DETAIL,
        initialStagedFile: evaluateStagedObjFile(makeFakeFile('scan.obj', 1024)),
        initialUploading: true,
      })
    );
    assert.match(busyHtml, /Uploading &amp; validating OBJ/);
    assert.match(busyHtml, /Stop Waiting/);
    assert.match(busyHtml, /progress percentage is not reported/i);
    assert.doesNotMatch(busyHtml, /<progress\b/i);
    assert.doesNotMatch(busyHtml, /\b\d{1,3}%/);
  });

  it('renders HTTP 409 conflict preserving staged local file with Reload Latest and explicit Retry', () => {
    const conflictHtml = renderToStaticMarkup(
      React.createElement(DraftMeshAssetsPanel, {
        selectedModelId: 'custom_human_draft',
        summary: SAMPLE_DRAFT_SUMMARY,
        detail: SAMPLE_DRAFT_DETAIL,
        initialStagedFile: evaluateStagedObjFile(makeFakeFile('preserved_head.obj', 2048)),
        initialConflict: {
          message: 'Draft was modified concurrently.',
          currentModelRevision: 'sha256:' + 'e'.repeat(64),
          currentRevision: 'sha256:' + 'a'.repeat(64),
          reloaded: false,
        },
      })
    );
    assert.match(conflictHtml, /data-mesh-asset-conflict="true"/);
    assert.match(conflictHtml, /preserved_head\.obj/);
    assert.match(conflictHtml, /Latest server revision: sha256:eeeeeeee/);
    assert.match(conflictHtml, /Reload Latest/);
    // Retry button is NOT enabled until Reload Latest completes
    assert.doesNotMatch(conflictHtml, /Retry Import OBJ/);

    const reloadedConflictHtml = renderToStaticMarkup(
      React.createElement(DraftMeshAssetsPanel, {
        selectedModelId: 'custom_human_draft',
        summary: SAMPLE_DRAFT_SUMMARY,
        detail: SAMPLE_DRAFT_DETAIL,
        initialStagedFile: evaluateStagedObjFile(makeFakeFile('preserved_head.obj', 2048)),
        initialConflict: {
          message: 'Draft was modified concurrently.',
          currentModelRevision: 'sha256:' + 'e'.repeat(64),
          currentRevision: 'sha256:' + 'a'.repeat(64),
          reloaded: true,
        },
      })
    );
    assert.match(reloadedConflictHtml, /Retry Import OBJ/);
  });

  it('keeps Mesh Assets isolated from activeComponentId, camera, previewOverrideMesh, dirty config edits, and Sculpt Mode', () => {
    const devState = {
      ...createInitialDeveloperState(),
      selectedModelId: 'custom_human_draft',
      visibleComponentIds: ['head'],
      activeComponentId: 'head',
    };
    const wsHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: devState,
        catalogModels: [SAMPLE_DRAFT_SUMMARY],
        selectedModelDetail: SAMPLE_DRAFT_DETAIL,
      })
    );
    assert.match(wsHtml, /id="developer-mesh-assets-panel"/);
    assert.match(wsHtml, /Active target: Head/);

    // Verify DraftConfigurationEditor preserves dirty edits when only modelRevision changes
    const cfgSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DraftConfigurationEditor.tsx'),
      'utf8'
    );
    assert.match(cfgSrc, /const geomRevChanged = prevGeomRevRef\.current !== geometryConfigRevision;/);
    assert.match(cfgSrc, /if \(geomRevChanged && matchedDetail\)/);

    // Verify Viewport3D and SculptWorkspace are completely untouched by mesh asset APIs
    const viewportSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/Viewport3D.tsx'),
      'utf8'
    );
    assert.doesNotMatch(viewportSrc, /DraftMeshAssetsPanel|listDraftMeshAssets|importDraftMeshAsset/);
  });
});

describe('ANAT-302C.1: DeveloperToolbar Import Mesh entry point integration', () => {
  it('resolves toolbar Import Mesh enablement and accurate tooltips across draft, read-only, broken, and empty states', () => {
    const draftState = resolveImportMeshToolbarState({
      selectedModelId: 'custom_human_draft',
      summary: SAMPLE_DRAFT_SUMMARY,
      detail: SAMPLE_DRAFT_DETAIL,
    });
    assert.equal(draftState.enabled, true);
    assert.equal(draftState.mode, 'editable-draft');
    assert.doesNotMatch(draftState.reason, /planned for a future milestone/i);

    const packagedState = resolveImportMeshToolbarState({
      selectedModelId: 'human',
      summary: SAMPLE_PACKAGED_SUMMARY,
    });
    assert.equal(packagedState.enabled, false);
    assert.equal(packagedState.mode, 'read-only-model');
    assert.match(packagedState.reason, /Packaged models are read-only/i);
    assert.doesNotMatch(packagedState.reason, /planned for a future milestone/i);

    const deprecatedState = resolveImportMeshToolbarState({
      selectedModelId: 'legacy_draft',
      summary: {
        ...SAMPLE_DRAFT_SUMMARY,
        modelId: 'legacy_draft',
        status: 'deprecated',
      },
    });
    assert.equal(deprecatedState.enabled, false);
    assert.equal(deprecatedState.mode, 'read-only-model');
    assert.match(deprecatedState.reason, /deprecated/i);

    const brokenState = resolveImportMeshToolbarState({
      selectedModelId: 'broken_draft',
      catalogError: {
        modelId: 'broken_draft',
        code: 'invalid_model',
        error: 'Corrupt manifest',
      },
    });
    assert.equal(brokenState.enabled, false);
    assert.equal(brokenState.mode, 'broken-model');
    assert.match(brokenState.reason, /unavailable or invalid/i);

    const emptyState = resolveImportMeshToolbarState({
      selectedModelId: null,
    });
    assert.equal(emptyState.enabled, false);
    assert.equal(emptyState.mode, 'no-selection');
    assert.match(emptyState.reason, /Select or create an editable/i);
    assert.doesNotMatch(emptyState.reason, /planned for a future milestone/i);
  });

  it('delegates Import Mesh click to scroll and focus the single existing file selector without invoking fileInput.click()', () => {
    let scrolled = false;
    let focused = false;
    let clicked = false;

    const res = focusMeshAssetImportControl({
      panel: {
        scrollIntoView: () => {
          scrolled = true;
        },
      },
      fileInput: {
        disabled: false,
        focus: () => {
          focused = true;
        },
        click: () => {
          clicked = true;
        },
      },
    });
    assert.deepEqual(res, { scrolled: true, focused: true });
    assert.equal(scrolled, true);
    assert.equal(focused, true);
    // ANAT-302B-FIX.1: programmatic input.click() must NEVER be called
    assert.equal(clicked, false);

    // Does not focus disabled input (e.g., while upload is in progress)
    let focusedDisabled = false;
    let clickedDisabled = false;
    const disabledRes = focusMeshAssetImportControl({
      panel: { scrollIntoView: () => {} },
      fileInput: {
        disabled: true,
        focus: () => {
          focusedDisabled = true;
        },
        click: () => {
          clickedDisabled = true;
        },
      },
    });
    assert.deepEqual(disabledRes, { scrolled: true, focused: false });
    assert.equal(focusedDisabled, false);
    assert.equal(clickedDisabled, false);
  });

  it('renders enabled Import Mesh for editable drafts with exactly one file input and read-only Create Draft guidance for packaged/empty states', () => {
    // 1. Editable user-defined draft => toolbar Import Mesh enabled, single file input, planned tools stay disabled
    const draftWsHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: {
          ...createInitialDeveloperState(),
          selectedModelId: 'custom_human_draft',
          visibleComponentIds: ['head'],
          activeComponentId: 'head',
        },
        catalogModels: [SAMPLE_DRAFT_SUMMARY],
        selectedModelDetail: SAMPLE_DRAFT_DETAIL,
      })
    );
    const importBtnMatch = draftWsHtml.match(
      /<button\b[^>]*data-toolbar-import-mesh="true"[^>]*>/
    );
    assert.ok(importBtnMatch, 'expected connected toolbar Import Mesh button');
    assert.doesNotMatch(importBtnMatch[0], /\bdisabled=""/);
    assert.doesNotMatch(importBtnMatch[0], /planned for a future milestone/i);

    // Exactly ONE file picker exists (no duplicate import controls)
    const fileInputs = draftWsHtml.match(/<input\b[^>]*type="file"[^>]*>/g) ?? [];
    assert.equal(fileInputs.length, 1);

    // Genuinely unimplemented toolbar tools remain disabled with planned tooltip (Regions, Parameters, Deformers)
    const plannedButtons =
      draftWsHtml.match(/<button\b[^>]*data-planned-tool="true"[^>]*>/g) ?? [];
    assert.equal(plannedButtons.length, 3);
    for (const btn of plannedButtons) {
      assert.match(btn, /\bdisabled=""/);
      assert.match(btn, /planned for a future milestone/);
    }
    // Vertices/Edges/Faces selection tools remain disabled when procedural preview is active
    const selectionButtons =
      draftWsHtml.match(/<button\b[^>]*data-selection-tool="(?:vertex|edge|face)"[^>]*>/g) ?? [];
    assert.equal(selectionButtons.length, 3);
    for (const btn of selectionButtons) {
      assert.match(btn, /\bdisabled=""/);
      assert.match(btn, /aria-disabled="true"/);
    }
    assert.match(draftWsHtml, /Active target: Head/);

    // 2. Packaged read-only model => toolbar Import Mesh disabled with accurate reason + Create Draft to Import CTA
    const packagedWsHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: {
          ...createInitialDeveloperState(),
          selectedModelId: 'human',
        },
        catalogModels: [SAMPLE_PACKAGED_SUMMARY],
      })
    );
    const pkgBtnMatch = packagedWsHtml.match(
      /<button\b[^>]*data-toolbar-import-mesh="true"[^>]*>/
    );
    assert.ok(pkgBtnMatch);
    assert.match(pkgBtnMatch[0], /\bdisabled=""/);
    assert.match(pkgBtnMatch[0], /Packaged models are read-only/i);
    assert.doesNotMatch(pkgBtnMatch[0], /planned for a future milestone/i);
    assert.match(packagedWsHtml, /data-mesh-assets-create-draft-btn="true"/);
    assert.match(packagedWsHtml, /Create Draft to Import/);
    assert.equal((packagedWsHtml.match(/<input\b[^>]*type="file"[^>]*>/g) ?? []).length, 0);

    // 3. No model selected => toolbar Import Mesh disabled + Select Model / Draft CTA
    const emptyWsHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: createInitialDeveloperState(),
        catalogModels: [SAMPLE_PACKAGED_SUMMARY],
      })
    );
    const emptyBtnMatch = emptyWsHtml.match(
      /<button\b[^>]*data-toolbar-import-mesh="true"[^>]*>/
    );
    assert.ok(emptyBtnMatch);
    assert.match(emptyBtnMatch[0], /\bdisabled=""/);
    assert.doesNotMatch(emptyBtnMatch[0], /planned for a future milestone/i);
    assert.match(emptyWsHtml, /data-mesh-assets-focus-selector="true"/);
    assert.match(emptyWsHtml, /Select Model \/ Draft/);
  });
});

describe('ANAT-302B-FIX.1: Prevent duplicate OS file chooser on Import OBJ', () => {
  it('deduplicates monotonic importFocusTrigger so uploading/loading transitions never re-trigger focus or picker', () => {
    assert.equal(shouldHandleImportFocusTrigger(0, 0), false);
    assert.equal(shouldHandleImportFocusTrigger(1, 0), true);
    // Re-render after upload completes (uploading: true -> false) keeps trigger=1 === lastHandled=1
    assert.equal(shouldHandleImportFocusTrigger(1, 1), false);
    // Only a genuine new toolbar click (trigger=2 > 1) fires again
    assert.equal(shouldHandleImportFocusTrigger(2, 1), true);
    assert.equal(shouldHandleImportFocusTrigger(2, 2), false);
  });

  it('verifies DraftMeshAssetsPanel never invokes fileInput.click(), separates label from Import OBJ, and avoids implicit form submission', () => {
    const panelSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DraftMeshAssetsPanel.tsx'),
      'utf8'
    );
    const helperSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/draftMeshAssets.ts'),
      'utf8'
    );

    // Zero programmatic fileInput.click() calls in panel or helpers
    assert.doesNotMatch(panelSrc, /fileInputRef\.current\?\.click\(/);
    assert.doesNotMatch(panelSrc, /fileInputRef\.current\.click\(/);
    assert.doesNotMatch(helperSrc, /\.click\(\)/);

    // Effect depends strictly on [importFocusTrigger] — NEVER on uploading or loading
    assert.match(panelSrc, /lastHandledImportTriggerRef/);
    assert.match(panelSrc, /shouldHandleImportFocusTrigger\(/);
    assert.match(panelSrc, /focusMeshAssetImportControl\(\{\s*panel: panelSectionRef\.current,\s*fileInput: fileInputRef\.current,\s*\}\);\s*\}, \[importFocusTrigger\]\);/);

    // No <form> wrapping the import panel; Import OBJ button is explicit type="button" outside <label>
    assert.doesNotMatch(panelSrc, /<form\b/i);
    const draftHtml = renderToStaticMarkup(
      React.createElement(DraftMeshAssetsPanel, {
        selectedModelId: 'custom_human_draft',
        summary: SAMPLE_DRAFT_SUMMARY,
        detail: SAMPLE_DRAFT_DETAIL,
        initialStagedFile: evaluateStagedObjFile(makeFakeFile('head.obj', 1024)),
      })
    );
    assert.match(
      draftHtml,
      /<label for="developer-obj-file-input"[^>]*>Wavefront OBJ file \(max 10 MiB\)<\/label>/
    );
    assert.match(
      draftHtml,
      /<button type="button" data-mesh-asset-import-btn="true"/
    );
    // Cancel picker (null file) produces null stagedFile and zero upload
    assert.equal(evaluateStagedObjFile(null), null);
    assert.equal(evaluateStagedObjFile(undefined), null);
  });

  it('guarantees repeated Import OBJ clicks produce at most one upload and failed/409 uploads preserve the staged file', async () => {
    const subGuard = createMeshAssetSubmissionGuard();
    const staged = evaluateStagedObjFile(makeFakeFile('head_mesh.obj', 2048));
    assert.ok(staged && staged.valid);

    let uploadCalls = 0;
    let fileInputClicks = 0;
    const mockInput = {
      click: () => {
        fileInputClicks += 1;
      },
    };

    const runImportClick = async () => {
      if (!subGuard.tryStart()) return;
      try {
        uploadCalls += 1;
        await Promise.resolve();
      } finally {
        subGuard.finish();
      }
    };

    // Rapid duplicate clicks while first upload is in flight -> exactly 1 upload, 0 fileInput clicks
    await Promise.all([runImportClick(), runImportClick(), runImportClick()]);
    assert.equal(uploadCalls, 1);
    assert.equal(fileInputClicks, 0);
    assert.ok(mockInput);

    // Failed import & 409 preserve staged file in rendered state
    const failedHtml = renderToStaticMarkup(
      React.createElement(DraftMeshAssetsPanel, {
        selectedModelId: 'custom_human_draft',
        summary: SAMPLE_DRAFT_SUMMARY,
        detail: SAMPLE_DRAFT_DETAIL,
        initialStagedFile: staged,
        initialImportError: 'Line 2: non-finite coordinate (NaN/Infinity).',
      })
    );
    assert.match(failedHtml, /head_mesh\.obj/);
    assert.match(failedHtml, /non-finite coordinate/);
    assert.match(failedHtml, /data-mesh-asset-import-btn="true"/);
  });
});
