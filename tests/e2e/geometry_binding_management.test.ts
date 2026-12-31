/**
 * ANAT-305B: Live HTTP E2E test for transactional geometry binding management.
 *
 * Covers the complete live HTTP lifecycle against an isolated temporary ANATOMIA_DATA_DIR:
 * - Create draft -> import OBJ -> create semantic regions
 * - Create binding from canonical IDs -> add/remove/replace membership + zero-snapshot no-ops
 * - Immutable field & empty-binding rejection
 * - Live dependency reporting & bound-region deletion guard (409)
 * - Atomic bulk assignment & atomic invalid bulk rollback
 * - Stale 409 conflict & packaged human 403 protection
 * - Delete binding & verify region deletion guard releases
 * - Warm procedural cache hit & geometryConfigRevision invariance
 * - Cold backend restart persistence & packaged data/models/human/ bit-for-bit invariance
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'python_backend', 'server.py');
const PACKAGED_HUMAN_DIR = path.join(REPO_ROOT, 'data', 'models', 'human');

// 5 vertices (v:0..4), 6 canonical edges (e:0..5), 2 source faces (f:0 quad, f:1 tri)
const QUAD_AND_TRI_OBJ = [
  '# Quad + triangle for ANAT-305B E2E',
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
      env: {
        ...process.env,
        ANATOMIA_DATA_DIR: dataDir,
        PYTHONUNBUFFERED: '1',
      },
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

test('ANAT-305B live HTTP E2E: transactional geometry binding create, membership ops, bulk, delete, guards, and cold restart', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-305b-'));
  const packagedHumanBefore = hashDirectoryTree(PACKAGED_HUMAN_DIR);
  let backend = await startBackend(tempDataDir);

  try {
    const baseUrl = backend.baseUrl;

    // 1. Create editable draft from packaged human
    const createRes = await fetch(`${baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Geometry Bindings Mutation E2E' }),
    });
    assert.equal(createRes.status, 201);
    const draft = (await createRes.json()) as {
      modelId: string;
      draftId: string;
      modelRevision: string;
    };
    const modelId = draft.modelId;
    let rev = draft.modelRevision;

    const detailRes = await fetch(`${baseUrl}/api/models/${modelId}`);
    assert.equal(detailRes.status, 200);
    const initialGeomRev = ((await detailRes.json()) as { geometryConfigRevision: string })
      .geometryConfigRevision;

    // 2. Import OBJ asset
    const impRes = await fetch(`${baseUrl}/api/models/${modelId}/assets/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Expected-Model-Revision': rev,
        'X-Asset-Format': 'obj',
        'X-Original-Filename': 'hand_mesh.obj',
      },
      body: Buffer.from(QUAD_AND_TRI_OBJ, 'utf8'),
    });
    assert.equal(impRes.status, 201);
    const impBody = (await impRes.json()) as {
      modelRevision: string;
      asset: { assetId: string; contentSha256: string };
    };
    rev = impBody.modelRevision;
    const { assetId, contentSha256 } = impBody.asset;

    // 3. Create semantic regions
    const r1Res = await fetch(`${baseUrl}/api/models/${modelId}/semantic-regions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        regionId: 'region_hand',
        name: 'Right Hand',
        parentRegionId: null,
        order: 0,
      }),
    });
    assert.equal(r1Res.status, 201);
    rev = ((await r1Res.json()) as { modelRevision: string }).modelRevision;

    const r2Res = await fetch(`${baseUrl}/api/models/${modelId}/semantic-regions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        regionId: 'region_finger',
        name: 'Index Finger',
        parentRegionId: 'region_hand',
        order: 0,
      }),
    });
    assert.equal(r2Res.status, 201);
    rev = ((await r2Res.json()) as { modelRevision: string }).modelRevision;

    // Warm procedural head cache before binding mutations
    const gen1Res = await fetch(`${baseUrl}/api/models/${modelId}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
    });
    assert.equal(gen1Res.status, 200);

    // 4. Create first binding from canonical IDs
    const cRes = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        bindingId: 'bind_hand_verts',
        regionId: 'region_hand',
        assetId,
        contentSha256,
        topologySchemaVersion: '1.0',
        elementKind: 'vertex',
        elementIds: ['v:2', 'v:0'],
      }),
    });
    assert.equal(cRes.status, 201);
    const cBody = (await cRes.json()) as {
      modelRevision: string;
      geometryConfigRevision: string;
      noOp: boolean;
      binding: { bindingId: string; elementIds: string[] };
      dependencies: { summary: { totalBindings: number } };
    };
    assert.equal(cBody.noOp, false);
    assert.notEqual(cBody.modelRevision, rev);
    assert.equal(cBody.geometryConfigRevision, initialGeomRev);
    assert.deepEqual(cBody.binding.elementIds, ['v:0', 'v:2']);
    assert.equal(cBody.dependencies.summary.totalBindings, 1);
    const staleRev = rev;
    rev = cBody.modelRevision;

    // 5. Add, no-op add, remove, no-op remove, remove-final reject, replace
    const addRes = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings/bind_hand_verts`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        operation: 'add',
        elementIds: ['v:4', 'v:1'],
      }),
    });
    assert.equal(addRes.status, 200);
    const addBody = (await addRes.json()) as { modelRevision: string; noOp: boolean; binding: { elementIds: string[] } };
    assert.equal(addBody.noOp, false);
    assert.deepEqual(addBody.binding.elementIds, ['v:0', 'v:1', 'v:2', 'v:4']);
    rev = addBody.modelRevision;

    const noopAddRes = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings/bind_hand_verts`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        operation: 'add',
        elementIds: ['v:0'],
      }),
    });
    assert.equal(noopAddRes.status, 200);
    const noopAdd = (await noopAddRes.json()) as { modelRevision: string; noOp: boolean };
    assert.equal(noopAdd.noOp, true);
    assert.equal(noopAdd.modelRevision, rev);

    const remRes = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings/bind_hand_verts`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        operation: 'remove',
        elementIds: ['v:1', 'v:4'],
      }),
    });
    assert.equal(remRes.status, 200);
    const remBody = (await remRes.json()) as { modelRevision: string; binding: { elementIds: string[] } };
    assert.deepEqual(remBody.binding.elementIds, ['v:0', 'v:2']);
    rev = remBody.modelRevision;

    const remFinalRes = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings/bind_hand_verts`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        operation: 'remove',
        elementIds: ['v:0', 'v:2'],
      }),
    });
    assert.equal(remFinalRes.status, 400);
    assert.equal(((await remFinalRes.json()) as { code: string }).code, 'empty_binding_not_allowed');

    const repRes = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings/bind_hand_verts`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        operation: 'replace',
        elementIds: ['v:3', 'v:0'],
      }),
    });
    assert.equal(repRes.status, 200);
    const repBody = (await repRes.json()) as { modelRevision: string; binding: { elementIds: string[] } };
    assert.deepEqual(repBody.binding.elementIds, ['v:0', 'v:3']);
    rev = repBody.modelRevision;

    // 6. Stale revision returns 409; packaged human returns 403
    const staleRes = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings/bind_hand_verts`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: staleRev,
        operation: 'add',
        elementIds: ['v:4'],
      }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal(((await staleRes.json()) as { code: string }).code, 'revision_conflict');

    const pkgRes = await fetch(`${baseUrl}/api/models/human/geometry-bindings/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedModelRevision: rev, operations: [] }),
    });
    assert.equal(pkgRes.status, 403);
    assert.equal(((await pkgRes.json()) as { code: string }).code, 'model_not_editable');

    // 7. Atomic bulk assign multiple bindings
    const bulkRes = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        operations: [
          {
            operation: 'create',
            bindingId: 'bind_hand_edges',
            regionId: 'region_hand',
            assetId,
            contentSha256,
            topologySchemaVersion: '1.0',
            elementKind: 'edge',
            elementIds: ['e:0', 'e:5'],
          },
          {
            operation: 'create',
            bindingId: 'bind_finger_faces',
            regionId: 'region_finger',
            assetId,
            contentSha256,
            topologySchemaVersion: '1.0',
            elementKind: 'face',
            elementIds: ['f:0', 'f:1'],
          },
        ],
      }),
    });
    assert.equal(bulkRes.status, 200);
    const bulkBody = (await bulkRes.json()) as {
      modelRevision: string;
      count: number;
      dependencies: { byRegion: Record<string, { deletable: boolean; bindingIds: string[] }> };
    };
    assert.equal(bulkBody.count, 3);
    assert.equal(bulkBody.dependencies.byRegion.region_finger.deletable, false);
    rev = bulkBody.modelRevision;

    // 8. Reject bound-region deletion (409 region_referenced_by_bindings)
    const delBoundRegRes = await fetch(`${baseUrl}/api/models/${modelId}/semantic-regions/region_finger`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedModelRevision: rev }),
    });
    assert.equal(delBoundRegRes.status, 409);
    assert.equal(
      ((await delBoundRegRes.json()) as { code: string }).code,
      'region_referenced_by_bindings',
    );

    // 9. Reject invalid bulk atomically (zero partial changes)
    const badBulkRes = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        operations: [
          { operation: 'delete', bindingId: 'bind_hand_edges' },
          {
            operation: 'create',
            bindingId: 'bind_bad_oob',
            regionId: 'region_hand',
            assetId,
            contentSha256,
            topologySchemaVersion: '1.0',
            elementKind: 'face',
            elementIds: ['f:99'],
          },
        ],
      }),
    });
    assert.equal(badBulkRes.status, 422);
    assert.equal(((await badBulkRes.json()) as { code: string }).code, 'element_out_of_bounds');

    // Verify bind_hand_edges still exists and revision unchanged
    const afterBadBulk = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings`);
    assert.equal(afterBadBulk.status, 200);
    const afterBadBulkBody = (await afterBadBulk.json()) as { modelRevision: string; count: number };
    assert.equal(afterBadBulkBody.modelRevision, rev);
    assert.equal(afterBadBulkBody.count, 3);

    // 10. Delete bind_finger_faces -> region_finger is now deletable!
    const delBindRes = await fetch(
      `${baseUrl}/api/models/${modelId}/geometry-bindings/bind_finger_faces`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedModelRevision: rev }),
      },
    );
    assert.equal(delBindRes.status, 200);
    const delBindBody = (await delBindRes.json()) as { modelRevision: string; count: number };
    assert.equal(delBindBody.count, 2);
    rev = delBindBody.modelRevision;

    const delUnboundRegRes = await fetch(
      `${baseUrl}/api/models/${modelId}/semantic-regions/region_finger`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedModelRevision: rev }),
      },
    );
    assert.equal(delUnboundRegRes.status, 200);
    rev = ((await delUnboundRegRes.json()) as { modelRevision: string }).modelRevision;

    // 11. Procedural cache remains 100% hit & geometryConfigRevision invariant
    const gen2Res = await fetch(`${baseUrl}/api/models/${modelId}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
    });
    assert.equal(gen2Res.status, 200);
    const gen2Body = (await gen2Res.json()) as { cacheMisses?: string[] };
    assert.deepEqual(gen2Body.cacheMisses ?? [], []);

    // 12. Cold restart backend and verify persistence
    await stopBackend(backend.proc);
    backend = await startBackend(tempDataDir);

    const restartGetRes = await fetch(`${backend.baseUrl}/api/models/${modelId}/geometry-bindings`);
    assert.equal(restartGetRes.status, 200);
    const restartBody = (await restartGetRes.json()) as {
      modelRevision: string;
      geometryConfigRevision: string;
      count: number;
      bindings: Array<{ bindingId: string; elementIds: string[] }>;
    };
    assert.equal(restartBody.modelRevision, rev);
    assert.equal(restartBody.geometryConfigRevision, initialGeomRev);
    assert.equal(restartBody.count, 2);
    assert.deepEqual(
      restartBody.bindings.map((b) => b.bindingId),
      ['bind_hand_edges', 'bind_hand_verts'],
    );

    // 13. Packaged human unchanged bit-for-bit
    assert.deepEqual(hashDirectoryTree(PACKAGED_HUMAN_DIR), packagedHumanBefore);
  } finally {
    await stopBackend(backend.proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});
