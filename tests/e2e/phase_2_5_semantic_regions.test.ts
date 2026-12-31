/**
 * ANAT-304D: Phase 2.5 Semantic Region Hierarchy — Connected 35-Step Closure E2E.
 *
 * Exercises the complete Phase 2.5 lifecycle against a live pure-Python backend
 * subprocess using an isolated temporary ANATOMIA_DATA_DIR and real ANAT-304A/B/C
 * APIs, backendClient helpers, DeveloperWorkspaceState, and pure semanticRegions.ts:
 *   1-4.   Discover packaged human -> create editable draft -> confirm packaged 403 ->
 *          GET semantic-regions returns empty schemaVersion "1.0" document
 *   5-11.  Create right_hand -> index_finger -> index_finger_nail -> verify depth/links ->
 *          rename & edit description -> verify immutable regionId unchanged
 *   12-16. Create sibling middle_finger -> reorder sibling group -> verify deterministic order ->
 *          reparent subtree -> verify subtree & regionIds preserved
 *   17-23. Reject self-parent (422), descendant cycle (422), depth overflow (422),
 *          duplicate sibling order (400), non-leaf deletion (409 region_has_children) ->
 *          delete leaf safely & verify unrelated regions preserved
 *   24-27. Verify no-op update creates zero snapshots, stale rev returns 409,
 *          concurrent competing edits yield exactly 1 commit + 1 conflict, and snapshot
 *          directory remains clean with zero orphaned staging artifacts
 *   28-30. Verify modelRevision advances only on actual changes, geometryConfigRevision
 *          stays unchanged, warm procedural cache hits 100%, imported OBJ asset/topology
 *          and session-local GeometrySelectionState remain completely untouched
 *   31-35. Close & reopen draft -> cold restart backend -> verify hierarchy & IDs persist ->
 *          verify packaged human bit-for-bit unchanged -> verify zero geometry bindings
 *          exist in semantic_regions.yaml or draft storage.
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
  fetchDraftMeshAssetTopologySummary,
  fetchModelCatalog,
  fetchModelDetail,
  fetchSemanticRegions,
  importDraftMeshAsset,
  reorderSemanticRegions,
  reparentSemanticRegion,
  updateSemanticRegion,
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
  createGeometrySelectionScopeFromTopologySummary,
  getGeometrySelectionCounts,
  selectGeometryElement,
} from '../../src/workspaces/developer/geometrySelection';
import {
  MAX_SEMANTIC_REGION_DEPTH,
  buildSemanticRegionTree,
  buildSiblingReorderPayload,
  computeRegionDepth,
  evaluateSemanticRegionDeletion,
  isSemanticRegionRevisionConflict,
  reconcileSelectedRegionId,
} from '../../src/workspaces/developer/semanticRegions';
import {
  createInitialCatalogState,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'python_backend', 'server.py');
const PACKAGED_HUMAN_DIR = path.join(REPO_ROOT, 'data', 'models', 'human');

const SAMPLE_QUAD_OBJ = [
  '# ANAT-304D asset isolation fixture',
  'o IsolationQuad',
  'v 0.0 0.0 0.0',
  'v 1.0 0.0 0.0',
  'v 1.0 1.0 0.0',
  'v 0.0 1.0 0.0',
  'f 1 2 3 4',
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

function countCommittedSnapshots(dataDir: string, draftId: string): number {
  const revsDir = path.join(dataDir, 'models', 'drafts', draftId, 'revisions');
  if (!fs.existsSync(revsDir)) return 0;
  return fs
    .readdirSync(revsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.')).length;
}

function readCurrentSemanticRegionsYaml(dataDir: string, draftId: string): string {
  const draftRoot = path.join(dataDir, 'models', 'drafts', draftId);
  const currentPtr = path.join(draftRoot, 'CURRENT');
  let snapDir = draftRoot;
  if (fs.existsSync(currentPtr)) {
    const rawPtr = fs.readFileSync(currentPtr, 'utf8').trim();
    try {
      const parsed = JSON.parse(rawPtr) as { snapshotId?: string };
      snapDir = path.join(draftRoot, 'revisions', parsed.snapshotId || rawPtr);
    } catch {
      snapDir = path.join(draftRoot, 'revisions', rawPtr);
    }
  }
  return fs.readFileSync(path.join(snapDir, 'semantic_regions.yaml'), 'utf8');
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

test('ANAT-304D Phase 2.5 Closure E2E: Connected 35-Step Semantic Region Lifecycle, Concurrency, Selection Isolation & Cold Restart', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-304d-'));
  const packagedHumanBefore = hashDirectoryTree(PACKAGED_HUMAN_DIR);
  let server = await startBackend(tempDataDir);
  let restoreFetch = installFetchProxy(server.baseUrl);

  try {
    // 1. Discover packaged human model
    const catalog0 = await fetchModelCatalog();
    const humanSummary = catalog0.models.find((m) => m.modelId === 'human');
    assert.ok(humanSummary && humanSummary.origin === 'packaged');

    // 2. Create an editable draft
    const created = await createModelDraft('human', 'Phase 2.5 Closure Draft');
    const modelId = created.modelId;
    const draftId = created.draftId;
    const detail0 = await fetchModelDetail(modelId);
    const geomRev0 = detail0.geometryConfigRevision!;
    assert.match(geomRev0, /^sha256:[0-9a-f]{64}$/);

    // Warm procedural head cache & record generated mesh digest
    const warm0Res = await originalFetch(`${server.baseUrl}/api/models/${modelId}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'] }),
    });
    assert.equal(warm0Res.status, 200);
    const warm0Json = await warm0Res.json();
    const headMeshHashBefore = hashJson(warm0Json.components.head.meshes.bust);

    // Import an OBJ asset and establish session-local GeometrySelectionState (v:0) for isolation proof
    assert.ok(created.modelRevision);
    const objBytes = new TextEncoder().encode(SAMPLE_QUAD_OBJ);
    const objFile = new File([objBytes], 'quad_isolation.obj', { type: 'text/plain' });
    const imported = await importDraftMeshAsset(modelId, {
      file: objFile,
      expectedModelRevision: created.modelRevision,
      format: 'obj',
    });
    const assetId = imported.asset.assetId;
    const topoSummaryBefore = await fetchDraftMeshAssetTopologySummary(modelId, assetId);
    const selectionScope = createGeometrySelectionScopeFromTopologySummary(
      topoSummaryBefore,
      { modelId, assetId },
    );
    assert.ok(selectionScope);
    let devState = setDeveloperActiveSection(
      {
        ...createInitialDeveloperState(),
        selectedModelId: modelId,
        visibleComponentIds: ['head'],
        activeComponentId: 'head',
      },
      'regions',
    );
    devState = setDeveloperGeometrySelectionScope(devState, selectionScope);
    const selAfterPick = selectGeometryElement(
      getDeveloperGeometrySelection(devState),
      {
        assetId,
        contentSha256: topoSummaryBefore.contentSha256,
        topologySchemaVersion: '1.0',
        elementKind: 'vertex',
        elementId: 'v:0',
      },
    );
    assert.equal(getGeometrySelectionCounts(selAfterPick).vertices, 1);

    // 3. Confirm packaged human is strictly read-only (403 model_not_editable)
    const humanRegions = await fetchSemanticRegions('human');
    assert.equal(humanRegions.count, 0);
    await assert.rejects(
      () =>
        createSemanticRegion('human', {
          expectedModelRevision: humanRegions.modelRevision!,
          regionId: 'right_hand',
          name: 'Right Hand',
          parentRegionId: null,
          order: 0,
        }),
      (err: unknown) =>
        err instanceof SemanticRegionApiError &&
        err.status === 403 &&
        err.code === 'model_not_editable',
    );

    // 4. GET semantic-regions on draft returns empty schemaVersion "1.0" document
    const doc0 = await fetchSemanticRegions(modelId);
    assert.equal(doc0.schemaVersion, '1.0');
    assert.equal(doc0.count, 0);
    assert.deepEqual(doc0.regions, []);
    let rev = doc0.modelRevision!;
    const staleRev = rev;

    // 5-7. Create right_hand -> index_finger -> index_finger_nail
    const c1 = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'right_hand',
      name: 'Right Hand',
      parentRegionId: null,
      description: 'Right hand root region',
      order: 0,
    });
    assert.notEqual(c1.modelRevision, rev);
    rev = c1.modelRevision;

    const c2 = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'index_finger',
      name: 'Index Finger',
      parentRegionId: 'right_hand',
      description: 'Right index finger',
      order: 0,
    });
    rev = c2.modelRevision;

    const c3 = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'index_finger_nail',
      name: 'Nail',
      parentRegionId: 'index_finger',
      description: 'Index fingernail',
      order: 0,
    });
    rev = c3.modelRevision;

    // 8. Verify hierarchy depth and parent links
    assert.equal(computeRegionDepth(c3.regions, 'right_hand'), 0);
    assert.equal(computeRegionDepth(c3.regions, 'index_finger'), 1);
    assert.equal(computeRegionDepth(c3.regions, 'index_finger_nail'), 2);
    const tree0 = buildSemanticRegionTree(c3.regions);
    assert.equal(tree0.length, 1);
    assert.equal(tree0[0].descendantCount, 2);

    // 9-11. Rename nail & edit description; verify immutable regionId unchanged
    const u1 = await updateSemanticRegion(modelId, 'index_finger_nail', {
      expectedModelRevision: rev,
      name: 'Right Index Nail',
      description: 'Primary pointer fingernail',
    });
    assert.equal(u1.noOp, false);
    assert.equal(u1.region?.regionId, 'index_finger_nail');
    assert.equal(u1.region?.name, 'Right Index Nail');
    assert.equal(u1.region?.description, 'Primary pointer fingernail');
    rev = u1.modelRevision;

    // 12-14. Create additional sibling middle_finger & reorder sibling group
    const c4 = await createSemanticRegion(modelId, {
      expectedModelRevision: rev,
      regionId: 'middle_finger',
      name: 'Middle Finger',
      parentRegionId: 'right_hand',
      description: 'Middle digit',
      order: 1,
    });
    rev = c4.modelRevision;

    const reorderPayload = buildSiblingReorderPayload(
      c4.regions,
      'middle_finger',
      'up',
      rev,
    );
    assert.deepEqual(reorderPayload, {
      expectedModelRevision: rev,
      parentRegionId: 'right_hand',
      regionIds: ['middle_finger', 'index_finger'],
    });
    const ro1 = await reorderSemanticRegions(modelId, reorderPayload!);
    assert.deepEqual(
      ro1.regions.map((r) => r.regionId),
      ['right_hand', 'middle_finger', 'index_finger', 'index_finger_nail'],
    );
    rev = ro1.modelRevision;

    // 15-16. Reparent index_finger (with attached child index_finger_nail) under middle_finger -> subtree intact
    const rp1 = await reparentSemanticRegion(modelId, 'index_finger', {
      expectedModelRevision: rev,
      parentRegionId: 'middle_finger',
    });
    const byIdAfterReparent = new Map(rp1.regions.map((r) => [r.regionId, r]));
    assert.equal(byIdAfterReparent.get('index_finger')?.parentRegionId, 'middle_finger');
    assert.equal(byIdAfterReparent.get('index_finger_nail')?.parentRegionId, 'index_finger');
    rev = rp1.modelRevision;

    // Move index_finger back under right_hand to keep clean hierarchy for subsequent checks
    const rp2 = await reparentSemanticRegion(modelId, 'index_finger', {
      expectedModelRevision: rev,
      parentRegionId: 'right_hand',
    });
    assert.equal(
      rp2.regions.find((r) => r.regionId === 'index_finger_nail')?.parentRegionId,
      'index_finger',
    );
    rev = rp2.modelRevision;

    // 17. Reject self-parenting (422 hierarchy_cycle)
    await assert.rejects(
      () =>
        reparentSemanticRegion(modelId, 'right_hand', {
          expectedModelRevision: rev,
          parentRegionId: 'right_hand',
        }),
      (err: unknown) =>
        err instanceof SemanticRegionApiError &&
        err.status === 422 &&
        err.code === 'hierarchy_cycle',
    );

    // 18. Reject descendant-parent cycle (422 hierarchy_cycle)
    await assert.rejects(
      () =>
        reparentSemanticRegion(modelId, 'right_hand', {
          expectedModelRevision: rev,
          parentRegionId: 'index_finger_nail',
        }),
      (err: unknown) =>
        err instanceof SemanticRegionApiError &&
        err.status === 422 &&
        err.code === 'hierarchy_cycle',
    );

    // 19. Reject depth overflow (17th level on an isolated depth draft -> 422 hierarchy_depth_exceeded)
    const depthDraft = await createModelDraft('human', 'Phase 2.5 Depth Limit Draft');
    assert.ok(depthDraft.modelRevision);
    let dRev: string = depthDraft.modelRevision;
    for (let level = 0; level < MAX_SEMANTIC_REGION_DEPTH; level += 1) {
      const res = await createSemanticRegion(depthDraft.modelId, {
        expectedModelRevision: dRev,
        regionId: `depth_${level}`,
        name: `Depth ${level}`,
        parentRegionId: level === 0 ? null : `depth_${level - 1}`,
        order: 0,
      });
      dRev = res.modelRevision;
    }
    await assert.rejects(
      () =>
        createSemanticRegion(depthDraft.modelId, {
          expectedModelRevision: dRev,
          regionId: 'depth_overflow',
          name: 'Depth Overflow',
          parentRegionId: `depth_${MAX_SEMANTIC_REGION_DEPTH - 1}`,
          order: 0,
        }),
      (err: unknown) =>
        err instanceof SemanticRegionApiError &&
        err.status === 422 &&
        err.code === 'hierarchy_depth_exceeded',
    );

    // 20. Reject duplicate sibling order (400 duplicate_sibling_order)
    await assert.rejects(
      () =>
        createSemanticRegion(modelId, {
          expectedModelRevision: rev,
          regionId: 'ring_finger',
          name: 'Ring Finger',
          parentRegionId: 'right_hand',
          order: 0,
        }),
      (err: unknown) =>
        err instanceof SemanticRegionApiError &&
        err.status === 400 &&
        err.code === 'duplicate_sibling_order',
    );

    // 21. Reject non-leaf deletion (409 region_has_children)
    assert.equal(evaluateSemanticRegionDeletion(rp2.regions, 'index_finger').deletable, false);
    await assert.rejects(
      () =>
        deleteSemanticRegion(modelId, 'index_finger', {
          expectedModelRevision: rev,
        }),
      (err: unknown) =>
        err instanceof SemanticRegionApiError &&
        err.status === 409 &&
        err.code === 'region_has_children',
    );

    // 22-23. Delete leaf safely & verify unrelated regions preserved
    assert.equal(evaluateSemanticRegionDeletion(rp2.regions, 'index_finger_nail').deletable, true);
    const dl1 = await deleteSemanticRegion(modelId, 'index_finger_nail', {
      expectedModelRevision: rev,
    });
    assert.equal(dl1.deleted, true);
    assert.equal(reconcileSelectedRegionId('index_finger_nail', dl1.regions), null);
    assert.deepEqual(
      dl1.regions.map((r) => r.regionId),
      ['right_hand', 'middle_finger', 'index_finger'],
    );
    rev = dl1.modelRevision;

    // 24. No-op update creates zero snapshots & preserves modelRevision
    const snapsBeforeNoop = countCommittedSnapshots(tempDataDir, draftId);
    const noopRes = await updateSemanticRegion(modelId, 'index_finger', {
      expectedModelRevision: rev,
      name: 'Index Finger',
      description: 'Right index finger',
    });
    assert.equal(noopRes.noOp, true);
    assert.equal(noopRes.modelRevision, rev);
    assert.equal(countCommittedSnapshots(tempDataDir, draftId), snapsBeforeNoop);

    // 25. Stale expectedModelRevision returns 409 revision_conflict
    await assert.rejects(
      () =>
        updateSemanticRegion(modelId, 'right_hand', {
          expectedModelRevision: staleRev,
          name: 'Stale Right Hand',
        }),
      (err: unknown) =>
        isSemanticRegionRevisionConflict(err) &&
        err instanceof SemanticRegionApiError &&
        err.currentModelRevision === rev,
    );

    // 26. Concurrent competing edits with same expectedModelRevision -> 1 commit, 1 409 conflict
    const [raceA, raceB] = await Promise.allSettled([
      createSemanticRegion(modelId, {
        expectedModelRevision: rev,
        regionId: 'ring_finger',
        name: 'Ring Finger',
        parentRegionId: 'right_hand',
        order: 5,
      }),
      createSemanticRegion(modelId, {
        expectedModelRevision: rev,
        regionId: 'pinky_finger',
        name: 'Pinky Finger',
        parentRegionId: 'right_hand',
        order: 6,
      }),
    ]);
    const fulfilled = [raceA, raceB].filter((r) => r.status === 'fulfilled');
    const rejected = [raceA, raceB].filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(
      isSemanticRegionRevisionConflict((rejected[0] as PromiseRejectedResult).reason),
      true,
    );
    const winnerResp = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof createSemanticRegion>>>).value;
    rev = winnerResp.modelRevision;

    // 27. Verify clean snapshot directory (zero orphaned .staging-* artifacts)
    const revsDir = path.join(tempDataDir, 'models', 'drafts', draftId, 'revisions');
    const stagingLeftovers = fs
      .readdirSync(revsDir)
      .filter((name) => name.startsWith('.staging'));
    assert.deepEqual(stagingLeftovers, []);

    // 28-30. Verify modelRevision advanced, geometryConfigRevision unchanged, warm procedural cache 100% hit,
    // imported asset/topology unchanged, and session GeometrySelectionState untouched
    assert.notEqual(rev, staleRev);
    const detailAfter = await fetchModelDetail(modelId);
    assert.equal(detailAfter.geometryConfigRevision, geomRev0);

    const warmAfterRes = await originalFetch(`${server.baseUrl}/api/models/${modelId}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'] }),
    });
    assert.equal(warmAfterRes.status, 200);
    const warmAfterJson = await warmAfterRes.json();
    assert.deepEqual(warmAfterJson.cacheMisses ?? [], []);
    assert.equal(hashJson(warmAfterJson.components.head.meshes.bust), headMeshHashBefore);

    const topoSummaryAfter = await fetchDraftMeshAssetTopologySummary(modelId, assetId);
    assert.equal(topoSummaryAfter.contentSha256, topoSummaryBefore.contentSha256);
    assert.deepEqual(topoSummaryAfter.counts, topoSummaryBefore.counts);
    assert.equal(getGeometrySelectionCounts(selAfterPick).vertices, 1);

    // 31-33. Close & reopen draft, cold restart backend, verify persistence & GET /validate
    const closedState = closeDeveloperDraft(devState);
    assert.equal(closedState.selectedModelId, null);

    restoreFetch();
    await stopBackend(server.proc);
    server = await startBackend(tempDataDir);
    restoreFetch = installFetchProxy(server.baseUrl);

    const catAfter = await fetchModelCatalog();
    const catStateAfter: ModelCatalogState = {
      ...createInitialCatalogState(),
      loaded: true,
      models: catAfter.models,
      errors: catAfter.errors,
    };
    const reopenedState = reopenDeveloperDraft(closedState, modelId, catStateAfter);
    assert.equal(reopenedState.selectedModelId, modelId);

    const persistedDoc = await fetchSemanticRegions(modelId);
    assert.equal(persistedDoc.modelRevision, rev);
    assert.equal(persistedDoc.count, 4);
    assert.equal(persistedDoc.regions[0].regionId, 'right_hand');
    assert.equal(
      persistedDoc.regions.some((r) => r.regionId === 'ring_finger' || r.regionId === 'pinky_finger'),
      true,
    );

    const valReport = await validateModelDraft(modelId, { includeGeometry: false });
    assert.equal(valReport.status, 'valid');

    // 34. Packaged human bit-for-bit unchanged
    assert.deepEqual(hashDirectoryTree(PACKAGED_HUMAN_DIR), packagedHumanBefore);

    // 35. Verify zero geometry bindings or mesh element IDs exist in semantic_regions.yaml
    const yamlText = readCurrentSemanticRegionsYaml(tempDataDir, draftId);
    assert.doesNotMatch(yamlText, /\b(vertices|edges|faces|bindings|assetId|selection)\s*:/);
    assert.doesNotMatch(yamlText, /\b[vef]:\d+\b/);
  } finally {
    restoreFetch();
    await stopBackend(server.proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});
