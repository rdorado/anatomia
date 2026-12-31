/**
 * ANAT-304B: Live HTTP E2E test for Transactional Semantic Region Management.
 *
 * Uses an isolated temporary ANATOMIA_DATA_DIR and real python_backend/server.py:
 * 1. Clone packaged `human` into an editable draft.
 * 2. Create root region (`region_right_hand`).
 * 3. Create nested children (`region_index_finger`, `region_thumb`) & grandchild (`region_index_nail`).
 * 4. Rename child & edit description (verifying immutable `regionId` & no-op revision preservation).
 * 5. Reparent grandchild (`region_index_nail` -> `region_thumb`, verifying stale revision returns 409).
 * 6. Reorder siblings deterministically (`region_thumb`, `region_index_finger`).
 * 7. Reject invalid hierarchy cycle (`422 hierarchy_cycle`).
 * 8. Reject non-leaf deletion (`409 region_has_children`).
 * 9. Delete leaf (`region_index_nail` -> `200`).
 * 10. Reject packaged `human` mutation (`403 model_not_editable`).
 * 11. Cold restart backend subprocess and verify exact hierarchy & revision persistence,
 *     invariant `geometryConfigRevision`, passing `GET /validate`, and bit-for-bit
 *     unchanged `data/models/human/`.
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

test('ANAT-304B live HTTP E2E: transactional semantic region CRUD, reparent, reorder, delete & cold restart', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-304b-'));
  const packagedHumanBefore = hashDirectoryTree(PACKAGED_HUMAN_DIR);
  let server = await startBackend(tempDataDir);

  try {
    // 1. Clone human into an editable draft
    const cloneRes = await fetch(`${server.baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Semantic Region E2E Draft' }),
    });
    assert.equal(cloneRes.status, 201);
    const cloned = (await cloneRes.json()) as { modelId: string; modelRevision: string };
    const modelId = cloned.modelId;
    let rev = cloned.modelRevision;

    const initDetail = (await (await fetch(`${server.baseUrl}/api/models/${modelId}`)).json()) as {
      geometryConfigRevision: string;
    };
    const geomRevBefore = initDetail.geometryConfigRevision;

    // 2. Create root region
    const cRootRes = await fetch(`${server.baseUrl}/api/models/${modelId}/semantic-regions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        regionId: 'region_right_hand',
        name: 'Right Hand',
        parentRegionId: null,
        description: 'Right hand root',
        order: 0,
      }),
    });
    assert.equal(cRootRes.status, 201);
    const cRoot = (await cRootRes.json()) as { modelRevision: string; geometryConfigRevision: string; count: number };
    assert.equal(cRoot.count, 1);
    assert.equal(cRoot.geometryConfigRevision, geomRevBefore);
    const staleRev = rev;
    rev = cRoot.modelRevision;

    // 3. Create nested children & grandchild
    for (const item of [
      { regionId: 'region_index_finger', name: 'Index Finger', parentRegionId: 'region_right_hand', order: 0 },
      { regionId: 'region_thumb', name: 'Thumb', parentRegionId: 'region_right_hand', order: 1 },
      { regionId: 'region_index_nail', name: 'Nail', parentRegionId: 'region_index_finger', order: 0 },
    ]) {
      const res = await fetch(`${server.baseUrl}/api/models/${modelId}/semantic-regions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedModelRevision: rev, ...item }),
      });
      assert.equal(res.status, 201);
      const body = (await res.json()) as { modelRevision: string };
      rev = body.modelRevision;
    }

    // 4. Rename child & edit description
    const patchRes = await fetch(
      `${server.baseUrl}/api/models/${modelId}/semantic-regions/region_index_finger`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: rev,
          name: 'Right Index Finger',
          description: 'Primary pointer digit',
        }),
      },
    );
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as {
      modelRevision: string;
      noOp: boolean;
      region: { regionId: string; name: string; description: string };
    };
    assert.equal(patched.noOp, false);
    assert.equal(patched.region.regionId, 'region_index_finger');
    assert.equal(patched.region.name, 'Right Index Finger');
    assert.equal(patched.region.description, 'Primary pointer digit');
    rev = patched.modelRevision;

    // No-op update preserves revision
    const noopRes = await fetch(
      `${server.baseUrl}/api/models/${modelId}/semantic-regions/region_index_finger`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: rev,
          name: 'Right Index Finger',
          description: 'Primary pointer digit',
        }),
      },
    );
    assert.equal(noopRes.status, 200);
    const noopBody = (await noopRes.json()) as { noOp: boolean; modelRevision: string };
    assert.equal(noopBody.noOp, true);
    assert.equal(noopBody.modelRevision, rev);

    // 5. Reparent grandchild from index finger to thumb + verify 409 on stale rev
    const conflictRes = await fetch(
      `${server.baseUrl}/api/models/${modelId}/semantic-regions/region_index_nail/reparent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedModelRevision: staleRev, parentRegionId: 'region_thumb' }),
      },
    );
    assert.equal(conflictRes.status, 409);
    const conflictBody = (await conflictRes.json()) as { code: string; currentModelRevision: string };
    assert.equal(conflictBody.code, 'revision_conflict');
    assert.equal(conflictBody.currentModelRevision, rev);

    const reparentRes = await fetch(
      `${server.baseUrl}/api/models/${modelId}/semantic-regions/region_index_nail/reparent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedModelRevision: rev, parentRegionId: 'region_thumb' }),
      },
    );
    assert.equal(reparentRes.status, 200);
    const reparented = (await reparentRes.json()) as {
      modelRevision: string;
      region: { regionId: string; parentRegionId: string; order: number };
    };
    assert.equal(reparented.region.parentRegionId, 'region_thumb');
    assert.equal(reparented.region.order, 0);
    rev = reparented.modelRevision;

    // 6. Reorder siblings under region_right_hand
    const reorderRes = await fetch(
      `${server.baseUrl}/api/models/${modelId}/semantic-regions/reorder`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: rev,
          parentRegionId: 'region_right_hand',
          regionIds: ['region_thumb', 'region_index_finger'],
        }),
      },
    );
    assert.equal(reorderRes.status, 200);
    const reordered = (await reorderRes.json()) as {
      modelRevision: string;
      regions: Array<{ regionId: string }>;
    };
    assert.deepEqual(
      reordered.regions.map((r) => r.regionId),
      ['region_right_hand', 'region_thumb', 'region_index_nail', 'region_index_finger'],
    );
    rev = reordered.modelRevision;

    // 7. Reject invalid cycle (move root under its descendant)
    const cycleRes = await fetch(
      `${server.baseUrl}/api/models/${modelId}/semantic-regions/region_right_hand/reparent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: rev,
          parentRegionId: 'region_index_nail',
        }),
      },
    );
    assert.equal(cycleRes.status, 422);
    const cycleBody = (await cycleRes.json()) as { code: string };
    assert.equal(cycleBody.code, 'hierarchy_cycle');

    // 8. Reject non-leaf deletion
    const nonLeafRes = await fetch(
      `${server.baseUrl}/api/models/${modelId}/semantic-regions/region_right_hand`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedModelRevision: rev }),
      },
    );
    assert.equal(nonLeafRes.status, 409);
    const nonLeafBody = (await nonLeafRes.json()) as { code: string; childRegionIds: string[] };
    assert.equal(nonLeafBody.code, 'region_has_children');
    assert.deepEqual(nonLeafBody.childRegionIds, ['region_thumb', 'region_index_finger']);

    // 9. Delete leaf
    const delLeafRes = await fetch(
      `${server.baseUrl}/api/models/${modelId}/semantic-regions/region_index_nail`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedModelRevision: rev }),
      },
    );
    assert.equal(delLeafRes.status, 200);
    const delLeaf = (await delLeafRes.json()) as {
      deleted: boolean;
      deletedRegionId: string;
      modelRevision: string;
      geometryConfigRevision: string;
      regions: Array<{ regionId: string }>;
    };
    assert.equal(delLeaf.deleted, true);
    assert.equal(delLeaf.deletedRegionId, 'region_index_nail');
    assert.equal(delLeaf.geometryConfigRevision, geomRevBefore);
    assert.deepEqual(
      delLeaf.regions.map((r) => r.regionId),
      ['region_right_hand', 'region_thumb', 'region_index_finger'],
    );
    rev = delLeaf.modelRevision;

    // 10. Packaged human returns 403 model_not_editable
    const humanGet = (await (
      await fetch(`${server.baseUrl}/api/models/human/semantic-regions`)
    ).json()) as { modelRevision: string };
    const humanMutRes = await fetch(`${server.baseUrl}/api/models/human/semantic-regions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: humanGet.modelRevision,
        regionId: 'region_forbidden',
        name: 'Forbidden',
        parentRegionId: null,
        order: 0,
      }),
    });
    assert.equal(humanMutRes.status, 403);
    const humanMutBody = (await humanMutRes.json()) as { code: string };
    assert.equal(humanMutBody.code, 'model_not_editable');

    // 11. Cold restart backend and verify hierarchy & revisions persisted identically
    await stopBackend(server.proc);
    server = await startBackend(tempDataDir);

    const afterRestartRes = await fetch(`${server.baseUrl}/api/models/${modelId}/semantic-regions`);
    assert.equal(afterRestartRes.status, 200);
    const afterRestart = (await afterRestartRes.json()) as {
      modelRevision: string;
      count: number;
      regions: Array<{ regionId: string; name: string; parentRegionId: string | null; order: number }>;
    };
    assert.equal(afterRestart.modelRevision, rev);
    assert.equal(afterRestart.count, 3);
    assert.deepEqual(
      afterRestart.regions.map((r) => [r.regionId, r.name, r.parentRegionId, r.order]),
      [
        ['region_right_hand', 'Right Hand', null, 0],
        ['region_thumb', 'Thumb', 'region_right_hand', 0],
        ['region_index_finger', 'Right Index Finger', 'region_right_hand', 1],
      ],
    );

    const afterDetail = (await (
      await fetch(`${server.baseUrl}/api/models/${modelId}`)
    ).json()) as { geometryConfigRevision: string };
    assert.equal(afterDetail.geometryConfigRevision, geomRevBefore);

    const valRes = await fetch(
      `${server.baseUrl}/api/models/${modelId}/validate?includeGeometry=false`,
    );
    assert.equal(valRes.status, 200);
    const valBody = (await valRes.json()) as { status: string };
    assert.equal(valBody.status, 'valid');

    // Packaged human remains bit-for-bit unchanged
    assert.deepEqual(hashDirectoryTree(PACKAGED_HUMAN_DIR), packagedHumanBefore);
  } finally {
    await stopBackend(server.proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});
