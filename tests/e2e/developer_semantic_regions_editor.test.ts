/**
 * ANAT-304C: Live HTTP E2E test for Developer Mode Semantic Region Editor
 * client & state workflows against a live pure-Python backend subprocess.
 *
 * Uses an isolated temporary ANATOMIA_DATA_DIR and real src/api/backendClient.ts
 * semantic region API helpers + src/workspaces/developer/semanticRegions.ts:
 * 1. Create editable draft from packaged `human`.
 * 2. Fetch empty semantic regions via `fetchSemanticRegions()`.
 * 3. Create root (`region_right_hand`) and nested regions (`region_index_finger`, `region_thumb`, `region_index_nail`) via `createSemanticRegion()`.
 * 4. Rename child & update description via `updateSemanticRegion()` (verifying immutable `regionId`).
 * 5. Reparent & reorder siblings using `validateReparentDestination()`, `reparentSemanticRegion()`, `buildSiblingReorderPayload()`, and `reorderSemanticRegions()`.
 * 6. Reject invalid cycle (`422 hierarchy_cycle`) & non-leaf delete (`409 region_has_children`) & stale revision (`409 revision_conflict`).
 * 7. Delete leaf via `deleteSemanticRegion()` & reconcile selection.
 * 8. Cold restart backend subprocess and verify exact hierarchy & `modelRevision` persistence,
 *    invariant `geometryConfigRevision`, and bit-for-bit unchanged `data/models/human/`.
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
  SemanticRegionApiError,
  createModelDraft,
  createSemanticRegion,
  deleteSemanticRegion,
  fetchModelDetail,
  fetchSemanticRegions,
  reorderSemanticRegions,
  reparentSemanticRegion,
  updateSemanticRegion,
} from '../../src/api/backendClient';
import {
  buildSemanticRegionTree,
  buildSiblingReorderPayload,
  evaluateSemanticRegionDeletion,
  getValidReparentDestinations,
  isSemanticRegionRevisionConflict,
  reconcileSelectedRegionId,
} from '../../src/workspaces/developer/semanticRegions';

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

test('ANAT-304C live HTTP E2E: Developer semantic region client workflows, conflict handling, cold restart & invariance', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-304c-'));
  const packagedHumanBefore = hashDirectoryTree(PACKAGED_HUMAN_DIR);
  let server = await startBackend(tempDataDir);
  let restoreFetch = installFetchProxy(server.baseUrl);

  try {
    // 1. Create draft from packaged human
    const draft = await createModelDraft('human', 'Semantic Region Editor E2E');
    const modelId = draft.modelId;
    const detail0 = await fetchModelDetail(modelId);
    const geomRev0 = detail0.geometryConfigRevision;
    assert.ok(geomRev0);

    // 2. Fetch initial empty document via backendClient
    const doc0 = await fetchSemanticRegions(modelId);
    assert.equal(doc0.count, 0);
    assert.deepEqual(doc0.regions, []);
    let rev = doc0.modelRevision!;
    const staleRev = rev;

    // 3. Create root & nested regions via createSemanticRegion()
    const c1 = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'region_right_hand',
      name: 'Right Hand',
      parentRegionId: null,
      description: 'Right hand root',
      order: 0,
    });
    rev = c1.modelRevision;

    const c2 = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'region_index_finger',
      name: 'Index Finger',
      parentRegionId: 'region_right_hand',
      description: 'Pointer digit',
      order: 0,
    });
    rev = c2.modelRevision;

    const c3 = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'region_thumb',
      name: 'Thumb',
      parentRegionId: 'region_right_hand',
      description: 'Thumb digit',
      order: 1,
    });
    rev = c3.modelRevision;

    const c4 = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'region_index_nail',
      name: 'Nail',
      parentRegionId: 'region_index_finger',
      description: 'Index nail',
      order: 0,
    });
    rev = c4.modelRevision;

    // Verify iterative tree structure
    const tree = buildSemanticRegionTree(c4.regions);
    assert.equal(tree.length, 1);
    assert.equal(tree[0].childCount, 2);
    assert.equal(tree[0].descendantCount, 3);

    // 4. Rename child & edit description via updateSemanticRegion()
    const u1 = await updateSemanticRegion(modelId, 'region_index_finger', {
      expectedModelRevision: rev,
      name: 'Right Index Finger',
      description: 'Updated pointer digit',
    });
    assert.equal(u1.noOp, false);
    assert.equal(u1.region?.regionId, 'region_index_finger');
    assert.equal(u1.region?.name, 'Right Index Finger');
    rev = u1.modelRevision;

    // 5. Reparent & reorder using pure helpers + backendClient
    const dests = getValidReparentDestinations(u1.regions, 'region_index_nail');
    assert.equal(dests.options.some((o) => o.parentRegionId === 'region_thumb'), true);
    const rp1 = await reparentSemanticRegion(modelId, 'region_index_nail', {
      expectedModelRevision: rev,
      parentRegionId: 'region_thumb',
    });
    assert.equal(rp1.region?.parentRegionId, 'region_thumb');
    rev = rp1.modelRevision;

    const reorderPayload = buildSiblingReorderPayload(
      rp1.regions,
      'region_thumb',
      'up',
      rev,
    );
    assert.ok(reorderPayload);
    const ro1 = await reorderSemanticRegions(modelId, reorderPayload);
    assert.deepEqual(
      ro1.regions.map((r) => r.regionId),
      ['region_right_hand', 'region_thumb', 'region_index_nail', 'region_index_finger'],
    );
    rev = ro1.modelRevision;

    // 6. Reject invalid cycle, non-leaf delete & 409 revision conflict
    await assert.rejects(
      () =>
        reparentSemanticRegion(modelId, 'region_right_hand', {
          expectedModelRevision: rev,
          parentRegionId: 'region_index_nail',
        }),
      (err: unknown) =>
        err instanceof SemanticRegionApiError &&
        err.status === 422 &&
        err.code === 'hierarchy_cycle',
    );

    assert.equal(
      evaluateSemanticRegionDeletion(ro1.regions, 'region_right_hand').deletable,
      false,
    );
    await assert.rejects(
      () =>
        deleteSemanticRegion(modelId, 'region_right_hand', {
          expectedModelRevision: rev,
        }),
      (err: unknown) =>
        err instanceof SemanticRegionApiError &&
        err.status === 409 &&
        err.code === 'region_has_children',
    );

    await assert.rejects(
      () =>
        updateSemanticRegion(modelId, 'region_thumb', {
          expectedModelRevision: staleRev,
          name: 'Stale Thumb',
        }),
      (err: unknown) =>
        isSemanticRegionRevisionConflict(err) &&
        err instanceof SemanticRegionApiError &&
        err.currentModelRevision === rev,
    );

    // 7. Delete leaf & reconcile selected region ID
    const dl1 = await deleteSemanticRegion(modelId, 'region_index_nail', {
      expectedModelRevision: rev,
    });
    assert.equal(dl1.deleted, true);
    assert.equal(reconcileSelectedRegionId('region_index_nail', dl1.regions), null);
    assert.equal(dl1.geometryConfigRevision, geomRev0);
    rev = dl1.modelRevision;

    // 8. Cold restart backend and verify hierarchy persistence & packaged human invariance
    restoreFetch();
    await stopBackend(server.proc);
    server = await startBackend(tempDataDir);
    restoreFetch = installFetchProxy(server.baseUrl);

    const afterRestart = await fetchSemanticRegions(modelId);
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

    const afterDetail = await fetchModelDetail(modelId);
    assert.equal(afterDetail.geometryConfigRevision, geomRev0);

    assert.deepEqual(hashDirectoryTree(PACKAGED_HUMAN_DIR), packagedHumanBefore);
  } finally {
    restoreFetch();
    await stopBackend(server.proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});
