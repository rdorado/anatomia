/**
 * ANAT-305C: Live HTTP E2E test for Developer Mode Geometry Binding Editor
 * client, selection-to-binding validation, and persistence workflows against
 * a live pure-Python backend subprocess.
 *
 * Uses an isolated temporary ANATOMIA_DATA_DIR and real:
 * - src/api/backendClient.ts (draft, asset import/topology, semantic regions, geometry bindings)
 * - src/workspaces/developer/importedMeshPreview.ts (OBJ preview decoder)
 * - src/workspaces/developer/geometrySelection.ts (session-local canonical selection)
 * - src/workspaces/developer/geometryBindings.ts (validation, payload builders, dependency helpers)
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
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
  fetchDraftMeshAssetTopologySummary,
  fetchGeometryBindings,
  fetchModelDetail,
  importDraftMeshAsset,
  updateGeometryBinding,
} from '../../src/api/backendClient';
import {
  addGeometryElement,
  createEmptyGeometrySelection,
  createGeometrySelectionScopeFromTopologySummary,
  selectGeometryElement,
  setGeometrySelectionScope,
  type GeometryElementKind,
  type GeometryElementReference,
} from '../../src/workspaces/developer/geometrySelection';
import { decodeImportedObjForPreview } from '../../src/workspaces/developer/importedMeshPreview';
import {
  buildCreateGeometryBindingPayload,
  buildDeleteGeometryBindingPayload,
  buildMembershipUpdatePayload,
  getRegionBindingDependencyStatus,
  isGeometryBindingRevisionConflict,
  validateSelectionForBindingAssignment,
} from '../../src/workspaces/developer/geometryBindings';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'python_backend', 'server.py');
const PACKAGED_HUMAN_DIR = path.join(REPO_ROOT, 'data', 'models', 'human');

const SAMPLE_OBJ_TEXT = [
  '# ANAT-305C E2E quad+tri mesh',
  'v 0.0 0.0 0.0',
  'v 1.0 0.0 0.0',
  'v 1.0 1.0 0.0',
  'v 0.0 1.0 0.0',
  'v 2.0 0.5 0.0',
  'f 1 2 3 4',
  'f 2 5 3',
  '',
].join('\n');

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

test('ANAT-305C live HTTP E2E: selection-to-binding workflow, conflict recovery, region guard, cold restart & invariance', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-305c-'));
  const packagedHumanBefore = hashDirectoryTree(PACKAGED_HUMAN_DIR);
  let server = await startBackend(tempDataDir);
  let restoreFetch = installFetchProxy(server.baseUrl);

  try {
    // 1. Create editable draft from packaged human
    const draft = await createModelDraft('human', 'Geometry Binding Editor E2E');
    const modelId = draft.modelId;
    const detail0 = await fetchModelDetail(modelId);
    const geomRev0 = detail0.geometryConfigRevision;
    assert.ok(geomRev0);
    let rev = detail0.modelRevision!;

    // Warm procedural mesh generation before binding mutations (for cache & mesh invariance check)
    const meshWarm1 = await originalFetch(
      `${server.baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
      },
    );
    assert.equal(meshWarm1.status, 200);
    const meshJson1 = (await meshWarm1.json()) as { meshes?: unknown; cacheMisses?: string[] };
    const meshHash1 = crypto
      .createHash('sha256')
      .update(JSON.stringify(meshJson1.meshes ?? {}))
      .digest('hex');

    // 2. Import OBJ asset and inspect authoritative topology summary
    const objFile = new File([SAMPLE_OBJ_TEXT], 'hand_quad.obj', { type: 'text/plain' });
    const imported = await importDraftMeshAsset(modelId, {
      file: objFile,
      expectedModelRevision: rev,
      format: 'obj',
    });
    assert.ok(imported.asset);
    const asset = imported.asset;
    rev = imported.modelRevision!;

    const topoSummary = await fetchDraftMeshAssetTopologySummary(modelId, asset.assetId);
    assert.equal(topoSummary.topologySchemaVersion, '1.0');
    assert.equal(topoSummary.counts.vertices, 5);
    assert.equal(topoSummary.counts.faces, 2);

    const decodedPreview = decodeImportedObjForPreview(
      new TextEncoder().encode(SAMPLE_OBJ_TEXT),
      topoSummary,
      { modelId, originalFilename: 'hand_quad.obj' },
    );

    // 3. Create two semantic regions: region_hand and child region_finger
    const r1 = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'region_hand',
      name: 'Hand',
      parentRegionId: null,
      order: 0,
    });
    rev = r1.modelRevision!;
    const r2 = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'region_finger',
      name: 'Finger',
      parentRegionId: 'region_hand',
      order: 0,
    });
    rev = r2.modelRevision!;
    const regions = r2.regions;

    // 4. Select canonical source vertices using geometrySelection.ts
    const scope = createGeometrySelectionScopeFromTopologySummary(topoSummary, {
      modelId,
      assetId: asset.assetId,
      contentSha256: asset.contentSha256,
    });
    assert.ok(scope);
    const ref = (kind: GeometryElementKind, elementId: string): GeometryElementReference => ({
      assetId: asset.assetId,
      contentSha256: asset.contentSha256,
      topologySchemaVersion: topoSummary.topologySchemaVersion,
      elementKind: kind,
      elementId,
    });
    let selection = setGeometrySelectionScope(createEmptyGeometrySelection(), scope);
    selection = selectGeometryElement(selection, ref('vertex', 'v:0'));
    selection = addGeometryElement(selection, ref('vertex', 'v:2'));

    // 5. Validate selection scope and submit Create Binding payload
    const eligibleCreate = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: modelId,
      targetRegionId: 'region_hand',
      targetAssetId: asset.assetId,
      elementKind: 'vertex',
      regions,
      assets: [asset],
      previewSource: 'imported',
      activeImportedPreview: decodedPreview,
      geometrySelection: selection,
    });
    assert.equal(eligibleCreate.eligible, true);
    if (!eligibleCreate.eligible) return;

    const createBuilt = buildCreateGeometryBindingPayload({
      expectedModelRevision: rev,
      bindingId: 'bind_hand_verts',
      selection: eligibleCreate,
      existingBindings: [],
    });
    assert.equal(createBuilt.ok, true);
    if (!createBuilt.ok) return;

    const created = await createGeometryBinding(modelId, createBuilt.payload);
    assert.equal(created.noOp, false);
    assert.equal(created.binding?.bindingId, 'bind_hand_verts');
    assert.deepEqual(created.binding?.elementIds, ['v:0', 'v:2']);
    assert.equal(created.geometryConfigRevision, geomRev0);
    const staleRev = rev;
    rev = created.modelRevision!;

    // 6a. Add element v:4 via updateGeometryBinding('add')
    const selAdd = selectGeometryElement(selection, ref('vertex', 'v:4'));
    const eligibleAdd = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: modelId,
      targetRegionId: 'region_hand',
      targetAssetId: asset.assetId,
      elementKind: 'vertex',
      regions,
      assets: [asset],
      previewSource: 'imported',
      activeImportedPreview: decodedPreview,
      geometrySelection: selAdd,
    });
    assert.equal(eligibleAdd.eligible, true);
    if (!eligibleAdd.eligible) return;

    const addBuilt = buildMembershipUpdatePayload({
      expectedModelRevision: rev,
      binding: created.binding!,
      operation: 'add',
      selection: eligibleAdd,
      existingBindings: created.bindings,
    });
    assert.equal(addBuilt.ok, true);
    if (!addBuilt.ok) return;

    const afterAdd = await updateGeometryBinding(modelId, 'bind_hand_verts', addBuilt.payload);
    assert.equal(afterAdd.noOp, false);
    assert.deepEqual(afterAdd.binding?.elementIds, ['v:0', 'v:2', 'v:4']);
    rev = afterAdd.modelRevision!;

    // 6b. Idempotent no-op add (v:4 already present) preserves modelRevision
    const addNoOp = await updateGeometryBinding(modelId, 'bind_hand_verts', {
      expectedModelRevision: rev,
      operation: 'add',
      elementIds: ['v:4'],
    });
    assert.equal(addNoOp.noOp, true);
    assert.equal(addNoOp.modelRevision, rev);

    // 6c. Remove subset (v:2)
    const afterRemove = await updateGeometryBinding(modelId, 'bind_hand_verts', {
      expectedModelRevision: rev,
      operation: 'remove',
      elementIds: ['v:2'],
    });
    assert.equal(afterRemove.noOp, false);
    assert.deepEqual(afterRemove.binding?.elementIds, ['v:0', 'v:4']);
    rev = afterRemove.modelRevision!;

    // 6d. Backend rejects removing the final remaining elements (400 empty_binding_not_allowed)
    await assert.rejects(
      () =>
        updateGeometryBinding(modelId, 'bind_hand_verts', {
          expectedModelRevision: rev,
          operation: 'remove',
          elementIds: ['v:0', 'v:4'],
        }),
      (err: unknown) => {
        assert.ok(err instanceof GeometryBindingApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, 'empty_binding_not_allowed');
        return true;
      },
    );

    // 6e. Replace membership cleanly
    const afterReplace = await updateGeometryBinding(modelId, 'bind_hand_verts', {
      expectedModelRevision: rev,
      operation: 'replace',
      elementIds: ['v:1', 'v:3'],
    });
    assert.equal(afterReplace.noOp, false);
    assert.deepEqual(afterReplace.binding?.elementIds, ['v:1', 'v:3']);
    rev = afterReplace.modelRevision!;

    // 7. Bounded atomic bulk assignment creating a second binding on region_finger
    const bulkRes = await bulkUpdateGeometryBindings(modelId, {
      expectedModelRevision: rev,
      operations: [
        {
          operation: 'create',
          bindingId: 'bind_finger_faces',
          regionId: 'region_finger',
          assetId: asset.assetId,
          contentSha256: asset.contentSha256,
          topologySchemaVersion: '1.0',
          elementKind: 'face',
          elementIds: ['f:0'],
        },
        {
          operation: 'add',
          bindingId: 'bind_hand_verts',
          elementIds: ['v:4'],
        },
      ],
    });
    assert.equal(bulkRes.noOp, false);
    assert.equal(bulkRes.operations?.length, 2);
    rev = bulkRes.modelRevision!;

    // 8. Live HTTP 409 revision_conflict detection
    await assert.rejects(
      () =>
        updateGeometryBinding(modelId, 'bind_hand_verts', {
          expectedModelRevision: staleRev,
          operation: 'add',
          elementIds: ['v:0'],
        }),
      (err: unknown) => {
        assert.equal(isGeometryBindingRevisionConflict(err), true);
        assert.ok(err instanceof GeometryBindingApiError);
        assert.equal(err.currentModelRevision, rev);
        return true;
      },
    );

    // 9. Verify live dependency index blocks deleting bound region_finger, then allows after deleting binding
    const docBeforeDel = await fetchGeometryBindings(modelId);
    const fingerStatus = getRegionBindingDependencyStatus(
      docBeforeDel.dependencies,
      'region_finger',
    );
    assert.equal(fingerStatus.bound, true);
    assert.equal(fingerStatus.deletable, false);
    assert.deepEqual(fingerStatus.bindingIds, ['bind_finger_faces']);

    await assert.rejects(
      () =>
        deleteSemanticRegion(modelId, 'region_finger', {
          expectedModelRevision: rev,
        }),
      (err: unknown) => {
        assert.ok(err instanceof SemanticRegionApiError);
        assert.equal(err.status, 409);
        assert.equal(err.code, 'region_referenced_by_bindings');
        return true;
      },
    );

    const delBuilt = buildDeleteGeometryBindingPayload(rev);
    assert.equal(delBuilt.ok, true);
    if (!delBuilt.ok) return;

    const deletedBinding = await deleteGeometryBinding(
      modelId,
      'bind_finger_faces',
      delBuilt.payload,
    );
    assert.equal(deletedBinding.noOp, false);
    rev = deletedBinding.modelRevision!;

    // Now region_finger has zero bindings and can be deleted cleanly
    const deletedRegion = await deleteSemanticRegion(modelId, 'region_finger', {
      expectedModelRevision: rev,
    });
    rev = deletedRegion.modelRevision!;

    // 10. Verify geometryConfigRevision, warm procedural cache hit & mesh byte invariance
    const detailAfter = await fetchModelDetail(modelId);
    assert.equal(detailAfter.geometryConfigRevision, geomRev0);
    const meshWarm2 = await originalFetch(
      `${server.baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
      },
    );
    assert.equal(meshWarm2.status, 200);
    const meshJson2 = (await meshWarm2.json()) as { meshes?: unknown; cacheMisses?: string[] };
    assert.deepEqual(meshJson2.cacheMisses ?? [], []);
    assert.equal(
      crypto.createHash('sha256').update(JSON.stringify(meshJson2.meshes ?? {})).digest('hex'),
      meshHash1,
    );

    // 11. Cold restart backend subprocess and verify persistence & immutable source identity
    restoreFetch();
    await stopBackend(server.proc);
    server = await startBackend(tempDataDir);
    restoreFetch = installFetchProxy(server.baseUrl);

    const reloaded = await fetchGeometryBindings(modelId);
    assert.equal(reloaded.validation.valid, true);
    assert.equal(reloaded.modelRevision, rev);
    assert.equal(reloaded.geometryConfigRevision, geomRev0);
    assert.equal(reloaded.count, 1);
    assert.equal(reloaded.bindings[0].bindingId, 'bind_hand_verts');
    assert.equal(reloaded.bindings[0].regionId, 'region_hand');
    assert.equal(reloaded.bindings[0].assetId, asset.assetId);
    assert.equal(reloaded.bindings[0].contentSha256, asset.contentSha256);
    assert.equal(reloaded.bindings[0].topologySchemaVersion, '1.0');
    assert.equal(reloaded.bindings[0].elementKind, 'vertex');
    assert.deepEqual(reloaded.bindings[0].elementIds, ['v:1', 'v:3', 'v:4']);

    // 12. Packaged human directory must remain bit-for-bit unchanged
    const packagedHumanAfter = hashDirectoryTree(PACKAGED_HUMAN_DIR);
    assert.deepEqual(packagedHumanAfter, packagedHumanBefore);
  } finally {
    restoreFetch();
    await stopBackend(server.proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});
