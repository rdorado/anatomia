/**
 * ANAT-305D: Phase 2.6 Geometry Bindings — Connected 44-Step Closure E2E.
 *
 * Exercises the complete Phase 2.6 lifecycle against a live pure-Python backend
 * subprocess using an isolated temporary ANATOMIA_DATA_DIR and real ANAT-305A/B/C
 * APIs, backendClient helpers, importedMeshPreview decoder, geometrySelection,
 * geometrySelectionOverlay, geometryBindings, DeveloperWorkspaceState,
 * draftLifecycle, and Sculpt isolation contracts:
 *   1-9.   Discover packaged human -> create draft -> confirm packaged 403 ->
 *          import quad+tri OBJ -> verify immutable assetId/SHA-256 -> fetch topology ->
 *          decode imported preview -> establish GeometrySelectionScope -> select face f:0
 *   10-15. Create right_hand -> index_finger -> nail -> select nail -> build explicit
 *          binding payload -> create immutable bind_nail_faces -> verify persisted YAML
 *          and source-polygon (not derived render triangle) identity
 *   16-25. Add face f:1 -> verify canonical sorted order -> remove face -> replace ->
 *          verify zero-snapshot no-op -> reject remove-final (400 empty_binding_not_allowed) ->
 *          create vertex & edge bindings -> allow cross-region overlap -> reject exact duplicate
 *   26-32. Verify 409 region_referenced_by_bindings guard -> verify dependency index ->
 *          valid bounded atomic bulk -> invalid bulk atomic rollback -> stale 409 ->
 *          concurrent writer race (1 commit + 1 409) -> injected I/O failure rollback
 *   33-38. Verify geometryConfigRevision, warm procedural cache (100% hit), imported asset
 *          bytes, and GeometrySelectionState + overlays unchanged -> delete bindings ->
 *          confirm region deletion guard released and leaf region deletes cleanly
 *   39-44. Close & reopen draft -> cold restart backend -> verify persistent binding IDs
 *          and canonical topology identities -> verify validate valid -> verify zero
 *          geometry regeneration, packaged human invariance, and Sculpt Mode isolation.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GeometryBindingApiError,
  SemanticRegionApiError,
  bulkUpdateGeometryBindings,
  createGeometryBinding,
  createModelDraft,
  createSemanticRegion,
  deleteGeometryBinding,
  deleteSemanticRegion,
  fetchDraftMeshAssetContent,
  fetchDraftMeshAssetTopologySummary,
  fetchGeometryBindings,
  fetchModelCatalog,
  fetchModelDetail,
  importDraftMeshAsset,
  updateGeometryBinding,
  validateModelDraft,
} from '../../src/api/backendClient';
import {
  createInitialDeveloperState,
  getDeveloperGeometrySelection,
  setDeveloperActiveSection,
  setDeveloperGeometrySelectionScope,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  closeDeveloperDraft,
  reopenDeveloperDraft,
} from '../../src/workspaces/developer/draftLifecycle';
import {
  addGeometryElement,
  createGeometrySelectionScopeFromTopologySummary,
  getGeometrySelectionCounts,
  selectGeometryElement,
  type GeometryElementKind,
  type GeometryElementReference,
} from '../../src/workspaces/developer/geometrySelection';
import { buildGeometrySelectionOverlayBundle } from '../../src/workspaces/developer/geometrySelectionOverlay';
import { decodeImportedObjForPreview } from '../../src/workspaces/developer/importedMeshPreview';
import {
  buildCreateGeometryBindingPayload,
  buildDeleteGeometryBindingPayload,
  buildMembershipUpdatePayload,
  getRegionBindingDependencyStatus,
  isGeometryBindingRevisionConflict,
  validateSelectionForBindingAssignment,
} from '../../src/workspaces/developer/geometryBindings';
import {
  createInitialCatalogState,
  createInitialSculptSelectionState,
  reconcileSculptSelectionWithCatalog,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'python_backend', 'server.py');
const PACKAGED_HUMAN_DIR = path.join(REPO_ROOT, 'data', 'models', 'human');

// 5 vertices, 6 canonical edges, 2 source faces (1 quad f:0 -> 2 tris, 1 tri f:1 -> 1 tri) = 3 derived tris
const SAMPLE_QUAD_TRI_OBJ = [
  '# ANAT-305D Phase 2.6 closure fixture',
  'o ClosureHandPatch',
  'v 0.0 0.0 0.0',
  'v 1.0 0.0 0.0',
  'v 1.0 1.0 0.0',
  'v 0.0 1.0 0.0',
  'v 2.0 0.5 0.0',
  'f 1 2 3 4',
  'f 2 5 3',
  '',
].join('\n');

const originalFetch = globalThis.fetch;

function installFetchProxy(baseUrl: string): () => void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === 'string' && input.startsWith('/')) {
      return originalFetch(`${baseUrl}${input}`, init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

function hashDirectoryTree(dirPath: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (current: string) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dirPath, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        result[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  walk(dirPath);
  return result;
}

function hashJson(val: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(val)).digest('hex');
}

function readCurrentSnapshotId(dataDir: string, draftId: string): string {
  const draftRoot = path.join(dataDir, 'models', 'drafts', draftId);
  const currentPtr = path.join(draftRoot, 'CURRENT');
  assert.ok(fs.existsSync(currentPtr), 'expected CURRENT pointer to exist');
  const rawPtr = fs.readFileSync(currentPtr, 'utf8').trim();
  try {
    const parsed = JSON.parse(rawPtr) as { snapshotId?: string };
    return parsed.snapshotId || rawPtr;
  } catch {
    return rawPtr;
  }
}

function resolveCurrentSnapshotDir(dataDir: string, draftId: string): string {
  const draftRoot = path.join(dataDir, 'models', 'drafts', draftId);
  return path.join(draftRoot, 'revisions', readCurrentSnapshotId(dataDir, draftId));
}

function listStagingArtifacts(dataDir: string, draftId: string): string[] {
  const revsDir = path.join(dataDir, 'models', 'drafts', draftId, 'revisions');
  if (!fs.existsSync(revsDir)) return [];
  return fs
    .readdirSync(revsDir, { withFileTypes: true })
    .filter((d) => d.name.startsWith('.staging'))
    .map((d) => d.name);
}

async function startBackend(dataDir: string): Promise<{ proc: ChildProcess; baseUrl: string }> {
  const pythonExe = process.platform === 'win32' ? 'python' : 'python3';
  const proc = spawn(
    pythonExe,
    [SERVER_SCRIPT, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, ANATOMIA_DATA_DIR: dataDir, PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out starting backend. stdout=${stdout} stderr=${stderr}`));
    }, 20_000);

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const match = stdout.match(/ANATOMIA_SERVER_READY\s+port=(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Backend exited early with code ${code}. stderr=${stderr}`));
    });
  });

  return { proc, baseUrl };
}

async function stopBackend(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill();
    setTimeout(resolve, 3_000);
  });
}

test('ANAT-305D Phase 2.6 Closure E2E: Connected 44-Step Geometry Bindings Lifecycle, Concurrency, Rollback, Isolation & Cold Restart', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-305d-'));
  const packagedHumanBefore = hashDirectoryTree(PACKAGED_HUMAN_DIR);
  let server = await startBackend(tempDataDir);
  let restoreFetch = installFetchProxy(server.baseUrl);

  try {
    // 1. Discover packaged human
    const catalog0 = await fetchModelCatalog();
    const humanSummary = catalog0.models.find((m) => m.modelId === 'human');
    assert.ok(humanSummary, 'packaged human model must be discovered');
    assert.equal(humanSummary.origin, 'packaged');

    // Baseline packaged human procedural mesh for Sculpt isolation (Step 44)
    const humanGenBeforeRes = await originalFetch(`${server.baseUrl}/api/models/human/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
    });
    assert.equal(humanGenBeforeRes.status, 200);
    const humanGenBeforeJson = (await humanGenBeforeRes.json()) as { meshes?: unknown };
    const humanHeadHashBefore = hashJson(humanGenBeforeJson.meshes ?? {});

    // 2. Create editable draft
    const draft = await createModelDraft('human', 'Phase 2.6 Closure Draft');
    const modelId = draft.modelId;
    const draftId = draft.draftId;
    const detail0 = await fetchModelDetail(modelId);
    const geomRev0 = detail0.geometryConfigRevision;
    assert.ok(geomRev0);
    let rev = detail0.modelRevision!;

    // Warm procedural draft cache before any asset/region/binding mutations (Step 34)
    const draftGenBeforeRes = await originalFetch(
      `${server.baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
      },
    );
    assert.equal(draftGenBeforeRes.status, 200);
    const draftGenBeforeJson = (await draftGenBeforeRes.json()) as { meshes?: unknown };
    const draftHeadHashBefore = hashJson(draftGenBeforeJson.meshes ?? {});

    // 3. Confirm packaged human is read-only (403 model_not_editable)
    await assert.rejects(
      () =>
        createGeometryBinding('human', {
          expectedModelRevision: humanSummary.modelRevision!,
          bindingId: 'bind_packaged_blocked',
          regionId: 'right_hand',
          assetId: 'asset_sha256_' + '0'.repeat(24),
          contentSha256: '0'.repeat(64),
          topologySchemaVersion: '1.0',
          elementKind: 'face',
          elementIds: ['f:0'],
        }),
      (err: unknown) => {
        assert.ok(err instanceof GeometryBindingApiError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'model_not_editable');
        return true;
      },
    );

    // 4. Import OBJ with quad and triangle
    const objFile = new File([SAMPLE_QUAD_TRI_OBJ], 'closure_hand_patch.obj', {
      type: 'text/plain',
    });
    const imported = await importDraftMeshAsset(modelId, {
      file: objFile,
      expectedModelRevision: rev,
      format: 'obj',
    });
    assert.ok(imported.asset);
    const asset = imported.asset;
    rev = imported.modelRevision!;

    // 5. Verify immutable assetId and contentSha256
    const expectedSha = crypto
      .createHash('sha256')
      .update(Buffer.from(SAMPLE_QUAD_TRI_OBJ, 'utf8'))
      .digest('hex');
    assert.equal(asset.contentSha256, expectedSha);
    assert.equal(asset.assetId, `asset_sha256_${expectedSha.slice(0, 24)}`);

    // 6. Fetch authoritative source topology
    const topoSummary = await fetchDraftMeshAssetTopologySummary(modelId, asset.assetId);
    assert.equal(topoSummary.integrityVerified, true);
    assert.equal(topoSummary.topologySchemaVersion, '1.0');
    assert.equal(topoSummary.counts.vertices, 5);
    assert.equal(topoSummary.counts.edges, 6);
    assert.equal(topoSummary.counts.faces, 2); // 1 quad + 1 tri
    assert.equal(topoSummary.counts.quads, 1);
    assert.equal(topoSummary.counts.triangles, 3); // 2 derived tris from quad + 1 tri
    assert.equal(topoSummary.triangulation.policy, 'fan_ordered');
    assert.equal(topoSummary.triangulation.totalTriangles, 3); // quad fan -> 2 tris + 1 tri

    // 7. Load imported mesh preview from verified /content bytes
    const verifiedContentBytes = await fetchDraftMeshAssetContent(modelId, asset.assetId);
    const contentHashBefore = crypto
      .createHash('sha256')
      .update(verifiedContentBytes)
      .digest('hex');
    assert.equal(contentHashBefore, expectedSha);

    const decodedPreview = decodeImportedObjForPreview(verifiedContentBytes, topoSummary, {
      modelId,
      originalFilename: asset.originalFilename,
    });
    assert.equal(decodedPreview.isPartial, false);
    assert.equal(decodedPreview.sourceCounts.faces, 2);
    assert.equal(decodedPreview.provenance.triangleToSourceFace.length, 3);
    // Provenance maps derived triangles [0, 1] -> source quad 0, derived triangle [2] -> source tri 1
    assert.deepEqual(Array.from(decodedPreview.provenance.triangleToSourceFace), [0, 0, 1]);

    // 8. Establish GeometrySelectionScope inside DeveloperWorkspaceState
    const scope = createGeometrySelectionScopeFromTopologySummary(topoSummary, {
      modelId,
      assetId: asset.assetId,
      contentSha256: asset.contentSha256,
    });
    assert.ok(scope);

    let devState = setDeveloperActiveSection(
      { ...createInitialDeveloperState(), selectedModelId: modelId },
      'bindings',
    );
    devState = setDeveloperGeometrySelectionScope(devState, scope);

    const makeRef = (kind: GeometryElementKind, elementId: string): GeometryElementReference => ({
      assetId: asset.assetId,
      contentSha256: asset.contentSha256,
      topologySchemaVersion: '1.0',
      elementKind: kind,
      elementId,
    });

    // 9. Select source polygon face f:0 and confirm overlay bundle expands quad f:0 -> 2 tris (6 overlay verts)
    let selection = selectGeometryElement(
      getDeveloperGeometrySelection(devState),
      makeRef('face', 'f:0'),
    );
    assert.deepEqual(selection.selectedFaceIds, ['f:0']);
    const overlayBefore = buildGeometrySelectionOverlayBundle(decodedPreview, selection);
    assert.equal(overlayBefore.status, 'ready');
    assert.equal(overlayBefore.counts.faces, 1);
    assert.equal(overlayBefore.counts.faceTriangles, 2); // quad f:0 expands to 2 triangles!
    const selectionSnapshotBefore = JSON.stringify(selection);

    // 10. Create semantic region hierarchy: right_hand -> index_finger -> nail
    const rHand = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'right_hand',
      name: 'Right Hand',
      parentRegionId: null,
      order: 0,
    });
    rev = rHand.modelRevision!;
    const rFinger = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'index_finger',
      name: 'Index Finger',
      parentRegionId: 'right_hand',
      order: 0,
    });
    rev = rFinger.modelRevision!;
    const rNail = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'nail',
      name: 'Nail',
      parentRegionId: 'index_finger',
      order: 0,
    });
    rev = rNail.modelRevision!;
    const regions = rNail.regions;

    // 11 & 12. Select nested nail region and build explicit binding creation payload from canonical selection
    const targetRegionId = 'nail';
    const eligibleFaceCreate = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: modelId,
      targetRegionId,
      targetAssetId: asset.assetId,
      elementKind: 'face',
      regions,
      assets: [asset],
      previewSource: 'imported',
      activeImportedPreview: decodedPreview,
      geometrySelection: selection,
    });
    assert.equal(eligibleFaceCreate.eligible, true);
    if (!eligibleFaceCreate.eligible) return;

    const createFaceBuilt = buildCreateGeometryBindingPayload({
      expectedModelRevision: rev,
      bindingId: 'bind_nail_faces',
      selection: eligibleFaceCreate,
      existingBindings: [],
    });
    assert.equal(createFaceBuilt.ok, true);
    if (!createFaceBuilt.ok) return;

    // 13. Create binding with immutable bindingId
    const createdFace = await createGeometryBinding(modelId, createFaceBuilt.payload);
    assert.equal(createdFace.noOp, false);
    assert.equal(createdFace.binding?.bindingId, 'bind_nail_faces');
    assert.equal(createdFace.binding?.regionId, 'nail');
    assert.equal(createdFace.binding?.assetId, asset.assetId);
    assert.equal(createdFace.binding?.contentSha256, asset.contentSha256);
    assert.equal(createdFace.binding?.topologySchemaVersion, '1.0');
    assert.equal(createdFace.binding?.elementKind, 'face');
    assert.deepEqual(createdFace.binding?.elementIds, ['f:0']);
    const staleRev = rev;
    rev = createdFace.modelRevision!;

    // 14. Verify binding persisted in geometry_bindings.yaml (and zero mesh IDs in semantic_regions.yaml)
    const snapDir14 = resolveCurrentSnapshotDir(tempDataDir, draftId);
    const bindingsYaml14 = fs.readFileSync(path.join(snapDir14, 'geometry_bindings.yaml'), 'utf8');
    assert.match(bindingsYaml14, /bindingId:\s*bind_nail_faces/);
    assert.match(bindingsYaml14, /f:0/);
    const regionsYaml14 = fs.readFileSync(path.join(snapDir14, 'semantic_regions.yaml'), 'utf8');
    assert.doesNotMatch(regionsYaml14, /f:0|bind_nail_faces|asset_sha256_/);

    // 15. Verify f:0 refers to source polygon (not derived render triangle): f:2 (3rd derived tri) & t:0 rejected
    await assert.rejects(
      () =>
        updateGeometryBinding(modelId, 'bind_nail_faces', {
          expectedModelRevision: rev,
          operation: 'add',
          elementIds: ['f:2'],
        }),
      (err: unknown) => {
        assert.ok(err instanceof GeometryBindingApiError);
        assert.equal(err.status, 422);
        return true;
      },
    );
    await assert.rejects(
      () =>
        updateGeometryBinding(modelId, 'bind_nail_faces', {
          expectedModelRevision: rev,
          operation: 'add',
          elementIds: ['t:0'],
        }),
      (err: unknown) => {
        assert.ok(err instanceof GeometryBindingApiError);
        assert.equal(err.status, 400);
        return true;
      },
    );

    // 16 & 17. Add another valid face (f:1) & verify canonical sorted membership ['f:0', 'f:1']
    const afterAddFace = await updateGeometryBinding(modelId, 'bind_nail_faces', {
      expectedModelRevision: rev,
      operation: 'add',
      elementIds: ['f:1'],
    });
    assert.equal(afterAddFace.noOp, false);
    assert.deepEqual(afterAddFace.binding?.elementIds, ['f:0', 'f:1']);
    rev = afterAddFace.modelRevision!;

    // 18. Remove a face (f:0) -> ['f:1']
    const afterRemoveFace = await updateGeometryBinding(modelId, 'bind_nail_faces', {
      expectedModelRevision: rev,
      operation: 'remove',
      elementIds: ['f:0'],
    });
    assert.equal(afterRemoveFace.noOp, false);
    assert.deepEqual(afterRemoveFace.binding?.elementIds, ['f:1']);
    rev = afterRemoveFace.modelRevision!;

    // 19. Replace membership (['f:1', 'f:0'] -> canonically sorted ['f:0', 'f:1'])
    const afterReplaceFace = await updateGeometryBinding(modelId, 'bind_nail_faces', {
      expectedModelRevision: rev,
      operation: 'replace',
      elementIds: ['f:1', 'f:0'],
    });
    assert.equal(afterReplaceFace.noOp, false);
    assert.deepEqual(afterReplaceFace.binding?.elementIds, ['f:0', 'f:1']);
    rev = afterReplaceFace.modelRevision!;

    // 20. Verify zero-snapshot no-op updates (add existing & replace identical)
    const snapIdBeforeNoOp = readCurrentSnapshotId(tempDataDir, draftId);
    const noOpAdd = await updateGeometryBinding(modelId, 'bind_nail_faces', {
      expectedModelRevision: rev,
      operation: 'add',
      elementIds: ['f:0'],
    });
    assert.equal(noOpAdd.noOp, true);
    assert.equal(noOpAdd.modelRevision, rev);
    const noOpReplace = await updateGeometryBinding(modelId, 'bind_nail_faces', {
      expectedModelRevision: rev,
      operation: 'replace',
      elementIds: ['f:0', 'f:1'],
    });
    assert.equal(noOpReplace.noOp, true);
    assert.equal(noOpReplace.modelRevision, rev);
    assert.equal(readCurrentSnapshotId(tempDataDir, draftId), snapIdBeforeNoOp);

    // 21. Reject removing final elements (client helper & server 400 empty_binding_not_allowed)
    let selAllFaces = selectGeometryElement(selection, makeRef('face', 'f:0'));
    selAllFaces = addGeometryElement(selAllFaces, makeRef('face', 'f:1'));
    const eligibleAllFaces = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: modelId,
      targetRegionId: 'nail',
      targetAssetId: asset.assetId,
      elementKind: 'face',
      regions,
      assets: [asset],
      previewSource: 'imported',
      activeImportedPreview: decodedPreview,
      geometrySelection: selAllFaces,
    });
    assert.equal(eligibleAllFaces.eligible, true);
    if (eligibleAllFaces.eligible) {
      const clientRemoveAll = buildMembershipUpdatePayload({
        expectedModelRevision: rev,
        binding: afterReplaceFace.binding!,
        operation: 'remove',
        selection: eligibleAllFaces,
        existingBindings: afterReplaceFace.bindings,
      });
      assert.equal(clientRemoveAll.ok, false);
      if (!clientRemoveAll.ok) assert.equal(clientRemoveAll.code, 'empty_binding_not_allowed');
    }
    await assert.rejects(
      () =>
        updateGeometryBinding(modelId, 'bind_nail_faces', {
          expectedModelRevision: rev,
          operation: 'remove',
          elementIds: ['f:0', 'f:1'],
        }),
      (err: unknown) => {
        assert.ok(err instanceof GeometryBindingApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, 'empty_binding_not_allowed');
        return true;
      },
    );

    // 22. Create vertex binding
    const createdVerts = await createGeometryBinding(modelId, {
      expectedModelRevision: rev,
      bindingId: 'bind_nail_verts',
      regionId: 'nail',
      assetId: asset.assetId,
      contentSha256: asset.contentSha256,
      topologySchemaVersion: '1.0',
      elementKind: 'vertex',
      elementIds: ['v:2', 'v:0'],
    });
    assert.deepEqual(createdVerts.binding?.elementIds, ['v:0', 'v:2']);
    rev = createdVerts.modelRevision!;

    // 23. Create edge binding
    const createdEdges = await createGeometryBinding(modelId, {
      expectedModelRevision: rev,
      bindingId: 'bind_nail_edges',
      regionId: 'nail',
      assetId: asset.assetId,
      contentSha256: asset.contentSha256,
      topologySchemaVersion: '1.0',
      elementKind: 'edge',
      elementIds: ['e:3', 'e:0'],
    });
    assert.deepEqual(createdEdges.binding?.elementIds, ['e:0', 'e:3']);
    rev = createdEdges.modelRevision!;

    // 24. Verify overlapping bindings across different regions are allowed
    const createdOverlap = await createGeometryBinding(modelId, {
      expectedModelRevision: rev,
      bindingId: 'bind_finger_overlap_faces',
      regionId: 'index_finger',
      assetId: asset.assetId,
      contentSha256: asset.contentSha256,
      topologySchemaVersion: '1.0',
      elementKind: 'face',
      elementIds: ['f:0', 'f:1'],
    });
    assert.equal(createdOverlap.noOp, false);
    assert.equal(createdOverlap.binding?.regionId, 'index_finger');
    rev = createdOverlap.modelRevision!;

    // 25. Reject exact duplicate binding records
    await assert.rejects(
      () =>
        createGeometryBinding(modelId, {
          expectedModelRevision: rev,
          bindingId: 'bind_finger_overlap_faces_dup',
          regionId: 'index_finger',
          assetId: asset.assetId,
          contentSha256: asset.contentSha256,
          topologySchemaVersion: '1.0',
          elementKind: 'face',
          elementIds: ['f:0', 'f:1'],
        }),
      (err: unknown) => {
        assert.ok(err instanceof GeometryBindingApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, 'duplicate_binding_record');
        return true;
      },
    );

    // 26. Verify region deletion guard 409 region_referenced_by_bindings
    await assert.rejects(
      () =>
        deleteSemanticRegion(modelId, 'nail', {
          expectedModelRevision: rev,
        }),
      (err: unknown) => {
        assert.ok(err instanceof SemanticRegionApiError);
        assert.equal(err.status, 409);
        assert.equal(err.code, 'region_referenced_by_bindings');
        return true;
      },
    );

    // 27. Verify binding dependency index (byRegion, byAsset, byBinding, summary)
    const doc27 = await fetchGeometryBindings(modelId);
    assert.equal(doc27.count, 4);
    assert.equal(doc27.dependencies.summary.totalBindings, 4);
    assert.equal(doc27.dependencies.summary.boundRegionCount, 2);
    assert.equal(doc27.dependencies.summary.boundAssetCount, 1);
    const nailDepStatus = getRegionBindingDependencyStatus(doc27.dependencies, 'nail');
    assert.equal(nailDepStatus.bound, true);
    assert.equal(nailDepStatus.deletable, false);
    assert.equal(nailDepStatus.bindingCount, 3);
    assert.equal(doc27.dependencies.byAsset[asset.assetId].bindingCount, 4);
    assert.equal(doc27.dependencies.byAsset[asset.assetId].deletable, false);

    // 28. Perform valid bounded bulk update (single snapshot commit) + all-no-op bulk (zero snapshots)
    const snapIdBeforeBulk = readCurrentSnapshotId(tempDataDir, draftId);
    const bulkOk = await bulkUpdateGeometryBindings(modelId, {
      expectedModelRevision: rev,
      operations: [
        {
          operation: 'create',
          bindingId: 'bind_hand_root_verts',
          regionId: 'right_hand',
          assetId: asset.assetId,
          contentSha256: asset.contentSha256,
          topologySchemaVersion: '1.0',
          elementKind: 'vertex',
          elementIds: ['v:1', 'v:4'],
        },
        {
          operation: 'add',
          bindingId: 'bind_nail_verts',
          elementIds: ['v:3'],
        },
      ],
    });
    assert.equal(bulkOk.noOp, false);
    assert.equal(bulkOk.operations?.length, 2);
    const snapIdAfterBulk = readCurrentSnapshotId(tempDataDir, draftId);
    assert.notEqual(snapIdAfterBulk, snapIdBeforeBulk);
    rev = bulkOk.modelRevision!;

    const bulkNoOp = await bulkUpdateGeometryBindings(modelId, {
      expectedModelRevision: rev,
      operations: [
        { operation: 'add', bindingId: 'bind_hand_root_verts', elementIds: ['v:1'] },
        { operation: 'add', bindingId: 'bind_nail_verts', elementIds: ['v:3'] },
      ],
    });
    assert.equal(bulkNoOp.noOp, true);
    assert.equal(bulkNoOp.modelRevision, rev);
    assert.equal(readCurrentSnapshotId(tempDataDir, draftId), snapIdAfterBulk);

    // 29. Reject invalid bulk atomically (1st op valid, 2nd op OOB -> entire batch rolled back)
    const snapIdBeforeBadBulk = readCurrentSnapshotId(tempDataDir, draftId);
    await assert.rejects(
      () =>
        bulkUpdateGeometryBindings(modelId, {
          expectedModelRevision: rev,
          operations: [
            {
              operation: 'create',
              bindingId: 'bind_should_rollback',
              regionId: 'right_hand',
              assetId: asset.assetId,
              contentSha256: asset.contentSha256,
              topologySchemaVersion: '1.0',
              elementKind: 'vertex',
              elementIds: ['v:0'],
            },
            {
              operation: 'add',
              bindingId: 'bind_nail_verts',
              elementIds: ['v:999'],
            },
          ],
        }),
      (err: unknown) => {
        assert.ok(err instanceof GeometryBindingApiError);
        assert.equal(err.status, 422);
        return true;
      },
    );
    assert.equal(readCurrentSnapshotId(tempDataDir, draftId), snapIdBeforeBadBulk);
    const afterBadBulk = await fetchGeometryBindings(modelId);
    assert.equal(
      afterBadBulk.bindings.some((b) => b.bindingId === 'bind_should_rollback'),
      false,
    );

    // 30. Verify stale 409 revision conflict
    await assert.rejects(
      () =>
        updateGeometryBinding(modelId, 'bind_nail_verts', {
          expectedModelRevision: staleRev,
          operation: 'add',
          elementIds: ['v:1'],
        }),
      (err: unknown) => {
        assert.equal(isGeometryBindingRevisionConflict(err), true);
        assert.ok(err instanceof GeometryBindingApiError);
        assert.equal(err.currentModelRevision, rev);
        return true;
      },
    );

    // 31. Verify concurrent writer race (strictly 1 succeeds, 1 returns 409 revision_conflict)
    const raceResults = await Promise.allSettled([
      createGeometryBinding(modelId, {
        expectedModelRevision: rev,
        bindingId: 'bind_race_alpha',
        regionId: 'right_hand',
        assetId: asset.assetId,
        contentSha256: asset.contentSha256,
        topologySchemaVersion: '1.0',
        elementKind: 'edge',
        elementIds: ['e:1'],
      }),
      createGeometryBinding(modelId, {
        expectedModelRevision: rev,
        bindingId: 'bind_race_beta',
        regionId: 'right_hand',
        assetId: asset.assetId,
        contentSha256: asset.contentSha256,
        topologySchemaVersion: '1.0',
        elementKind: 'edge',
        elementIds: ['e:2'],
      }),
    ]);
    const fulfilledRace = raceResults.filter((r) => r.status === 'fulfilled');
    const rejectedRace = raceResults.filter((r) => r.status === 'rejected');
    assert.equal(fulfilledRace.length, 1);
    assert.equal(rejectedRace.length, 1);
    assert.equal(
      isGeometryBindingRevisionConflict((rejectedRace[0] as PromiseRejectedResult).reason),
      true,
    );
    const raceWinner = (
      fulfilledRace[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof createGeometryBinding>>>
    ).value;
    rev = raceWinner.modelRevision!;
    assert.deepEqual(listStagingArtifacts(tempDataDir, draftId), []);

    // 32. Verify injected I/O failure rollback against this exact draft snapshot (500, no host path leak, CURRENT intact)
    const snapIdBeforeIo = readCurrentSnapshotId(tempDataDir, draftId);
    const pythonExe = process.platform === 'win32' ? 'python' : 'python3';
    const ioProbe = spawnSync(
      pythonExe,
      [
        '-c',
        [
          'import json, sys',
          'from pathlib import Path',
          'from unittest import mock',
          'from python_backend.server import build_default_router',
          'data_dir, model_id, rev, asset_id, sha = sys.argv[1:6]',
          'router = build_default_router(data_dir=Path(data_dir))',
          'with mock.patch("python_backend.models.draft_storage._atomic_replace_path", side_effect=OSError(5, "Simulated disk error")):',
          '    st, body = router.handle_post(f"/api/models/{model_id}/geometry-bindings", {',
          '        "expectedModelRevision": rev,',
          '        "bindingId": "bind_io_rollback",',
          '        "regionId": "right_hand",',
          '        "assetId": asset_id,',
          '        "contentSha256": sha,',
          '        "topologySchemaVersion": "1.0",',
          '        "elementKind": "vertex",',
          '        "elementIds": ["v:0"],',
          '    })',
          'print(json.dumps({"status": st, "body": body}))',
        ].join('\n'),
        tempDataDir,
        modelId,
        rev,
        asset.assetId,
        asset.contentSha256,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(ioProbe.status, 0, `I/O rollback probe failed: ${ioProbe.stderr}`);
    const ioOutcome = JSON.parse(ioProbe.stdout.trim()) as {
      status: number;
      body: { code?: string; error?: string };
    };
    assert.equal(ioOutcome.status, 500);
    assert.equal(ioOutcome.body.code, 'internal_error');
    assert.equal(JSON.stringify(ioOutcome.body).includes(tempDataDir), false);
    assert.equal(readCurrentSnapshotId(tempDataDir, draftId), snapIdBeforeIo);
    assert.deepEqual(listStagingArtifacts(tempDataDir, draftId), []);

    // 33. Verify geometryConfigRevision unchanged
    const detail33 = await fetchModelDetail(modelId);
    assert.equal(detail33.geometryConfigRevision, geomRev0);
    assert.equal(detail33.modelRevision, rev);

    // 34. Verify procedural warm caches unchanged (100% cache hit & byte-identical head mesh)
    const draftGenAfterRes = await originalFetch(
      `${server.baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
      },
    );
    assert.equal(draftGenAfterRes.status, 200);
    const draftGenAfterJson = (await draftGenAfterRes.json()) as {
      meshes?: unknown;
      cacheMisses?: string[];
    };
    assert.deepEqual(draftGenAfterJson.cacheMisses ?? [], []);
    assert.equal(hashJson(draftGenAfterJson.meshes ?? {}), draftHeadHashBefore);

    // 35. Verify imported asset bytes unchanged
    const verifiedContentAfterBytes = await fetchDraftMeshAssetContent(modelId, asset.assetId);
    assert.equal(
      crypto.createHash('sha256').update(verifiedContentAfterBytes).digest('hex'),
      contentHashBefore,
    );

    // 36. Verify GeometrySelectionState & overlay bundle completely unchanged by binding commits
    assert.equal(JSON.stringify(selection), selectionSnapshotBefore);
    assert.deepEqual(getGeometrySelectionCounts(selection), {
      vertices: 0,
      edges: 0,
      faces: 1,
      total: 1,
      activeKindCount: 0,
    });
    const overlayAfter = buildGeometrySelectionOverlayBundle(decodedPreview, selection);
    assert.equal(overlayAfter.status, 'ready');
    assert.equal(overlayAfter.counts.faceTriangles, 2);

    // 37. Delete all 3 bindings referencing 'nail' explicitly (zero cascade)
    for (const nailBindingId of ['bind_nail_faces', 'bind_nail_verts', 'bind_nail_edges']) {
      const delBuilt = buildDeleteGeometryBindingPayload(rev);
      assert.equal(delBuilt.ok, true);
      if (!delBuilt.ok) return;
      const delRes = await deleteGeometryBinding(modelId, nailBindingId, delBuilt.payload);
      assert.equal(delRes.deleted, true);
      assert.equal(delRes.deletedBindingId, nailBindingId);
      rev = delRes.modelRevision!;
    }

    // 38. Verify region deletion guard released when last binding on 'nail' is removed
    const doc38 = await fetchGeometryBindings(modelId);
    assert.equal(getRegionBindingDependencyStatus(doc38.dependencies, 'nail').deletable, true);
    const delNailRegion = await deleteSemanticRegion(modelId, 'nail', {
      expectedModelRevision: rev,
    });
    assert.equal(delNailRegion.deletedRegionId, 'nail');
    rev = delNailRegion.modelRevision!;
    const expectedSurvivingIds = doc38.bindings.map((b) => b.bindingId);

    // 39. Close and reopen draft via Developer lifecycle transitions
    const closed = closeDeveloperDraft(devState);
    assert.equal(closed.selectedModelId, null);
    assert.equal(closed.lastClosedModelId, modelId);
    const catalogNow = await fetchModelCatalog();
    const catState: ModelCatalogState = {
      ...createInitialCatalogState(),
      models: catalogNow.models,
      errors: catalogNow.errors,
      loaded: true,
    };
    const reopened = reopenDeveloperDraft(closed, modelId, catState);
    assert.equal(reopened.selectedModelId, modelId);

    // 40. Cold restart backend subprocess
    restoreFetch();
    await stopBackend(server.proc);
    server = await startBackend(tempDataDir);
    restoreFetch = installFetchProxy(server.baseUrl);

    // 41. Verify binding IDs, canonical topology references, modelRevision & validation persist identically
    const persisted = await fetchGeometryBindings(modelId);
    assert.equal(persisted.validation.valid, true);
    assert.equal(persisted.modelRevision, rev);
    assert.equal(persisted.geometryConfigRevision, geomRev0);
    assert.deepEqual(
      persisted.bindings.map((b) => b.bindingId),
      expectedSurvivingIds,
    );
    const overlapPersisted = persisted.bindings.find(
      (b) => b.bindingId === 'bind_finger_overlap_faces',
    );
    assert.ok(overlapPersisted);
    assert.equal(overlapPersisted.regionId, 'index_finger');
    assert.equal(overlapPersisted.assetId, asset.assetId);
    assert.equal(overlapPersisted.contentSha256, expectedSha);
    assert.equal(overlapPersisted.topologySchemaVersion, '1.0');
    assert.equal(overlapPersisted.elementKind, 'face');
    assert.deepEqual(overlapPersisted.elementIds, ['f:0', 'f:1']);

    const validationReport = await validateModelDraft(modelId);
    assert.equal(validationReport.status, 'valid');
    assert.equal(validationReport.readiness.readyToSave, true);

    // 42. Verify zero geometry regeneration (geometryConfigRevision unchanged & draft mesh byte-identical)
    const detailAfterRestart = await fetchModelDetail(modelId);
    assert.equal(detailAfterRestart.geometryConfigRevision, geomRev0);
    const draftGenRestartRes = await originalFetch(
      `${server.baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
      },
    );
    assert.equal(draftGenRestartRes.status, 200);
    const draftGenRestartJson = (await draftGenRestartRes.json()) as { meshes?: unknown };
    assert.equal(hashJson(draftGenRestartJson.meshes ?? {}), draftHeadHashBefore);

    // 43. Verify packaged human directory bit-for-bit unchanged
    assert.deepEqual(hashDirectoryTree(PACKAGED_HUMAN_DIR), packagedHumanBefore);

    // 44. Verify Sculpt Mode unaffected (catalog reconciliation excludes draft; packaged human mesh identical)
    const catalogRestart = await fetchModelCatalog();
    const sculptState = reconcileSculptSelectionWithCatalog(
      createInitialSculptSelectionState('human'),
      {
        models: catalogRestart.models,
        errors: catalogRestart.errors,
        loaded: true,
      },
    );
    assert.equal(sculptState.selectedModelId, 'human');
    assert.equal(sculptState.error, null);
    const humanGenAfterRes = await originalFetch(`${server.baseUrl}/api/models/human/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
    });
    assert.equal(humanGenAfterRes.status, 200);
    const humanGenAfterJson = (await humanGenAfterRes.json()) as { meshes?: unknown };
    assert.equal(hashJson(humanGenAfterJson.meshes ?? {}), humanHeadHashBefore);

    // Clean up decoded preview & overlay GPU objects
    overlayBefore.dispose();
    overlayAfter.dispose();
    decodedPreview.dispose();
  } finally {
    restoreFetch();
    await stopBackend(server.proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});
