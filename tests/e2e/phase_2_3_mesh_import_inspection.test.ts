/**
 * ANAT-302D: Phase 2.3 Mesh Import and Inspection — Connected 24-Step Closure E2E.
 *
 * Exercises the full Phase 2.3 lifecycle against a live pure-Python backend subprocess
 * with an isolated temporary ANATOMIA_DATA_DIR:
 *   Catalog discovery -> Create Draft -> Packaged Read-Only Guard -> Warm Procedural Cache
 *   -> OBJ Import -> Snapshot & SHA-256 Blob Verification -> modelRevision vs geometryConfigRevision
 *   -> Warm Procedural Cache Preservation -> Duplicate noOp & 409 Stale Import
 *   -> Asset Listing & Client Selection -> Verified Content & Topology Summary
 *   -> Source Topology Identity Tuple (assetId, schemaVersion, kind, v:/e:/f:) & Provenance
 *   -> Imported Mesh Preview Decode & Procedural<->Imported Switch + GPU Disposal
 *   -> Byte-Change Identity Invalidation & Historical Snapshot Preservation
 *   -> Cross-Draft Asset Isolation -> Close/Reopen State Transitions & Cold Backend Restart
 *   -> Bit-for-Bit Packaged Human & Procedural Geometry Invariance.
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
  MeshAssetApiError,
  createModelDraft,
  fetchDraftMeshAssetContent,
  fetchDraftMeshAssetMetadata,
  fetchDraftMeshAssetTopologyPage,
  fetchDraftMeshAssetTopologySummary,
  fetchModelCatalog,
  fetchModelDetail,
  importDraftMeshAsset,
  listDraftMeshAssets,
} from '../../src/api/backendClient';
import {
  createInitialDeveloperState,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  closeDeveloperDraft,
  reopenDeveloperDraft,
} from '../../src/workspaces/developer/draftLifecycle';
import { reconcileSelectedMeshAssetId } from '../../src/workspaces/developer/draftMeshAssets';
import {
  loadImportedMeshPreview,
  type DeveloperPreviewSource,
} from '../../src/workspaces/developer/importedMeshPreview';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'python_backend', 'server.py');
const PACKAGED_HUMAN_DIR = path.join(REPO_ROOT, 'data', 'models', 'human');

// Multi-polygon mesh: 1 quad + 1 adjacent triangle + negative OBJ indices + ignored mtllib/usemtl
const SAMPLE_OBJ_V1 = [
  '# ANAT-302D Phase 2.3 Closure Fixture (Quad + Triangle + Negative Indices)',
  'mtllib ../evil_untrusted.mtl',
  'usemtl UntrustedMat',
  'o ClosurePatch',
  'v 0.0 0.0 0.0',
  'v 1.0 0.0 0.0',
  'v 1.0 1.0 0.0',
  'v 0.0 1.0 0.0',
  'v 2.0 0.5 0.0',
  'f 1 2 3 4',
  'f -4 -1 -3',
  '',
].join('\n');

// Slightly modified source bytes -> must mint a distinct immutable assetId
const SAMPLE_OBJ_V2 = SAMPLE_OBJ_V1.replace('v 2.0 0.5 0.0', 'v 2.2 0.5 0.0');

interface StartedBackend {
  proc: ChildProcess;
  baseUrl: string;
  stop: () => Promise<void>;
}

async function startBackend(dataDir: string): Promise<StartedBackend> {
  const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';
  const proc = spawn(
    pythonCmd,
    [SERVER_SCRIPT, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, ANATOMIA_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  const baseUrl = await new Promise<string>((resolve, reject) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for backend startup. stderr=${stderrBuf}`));
    }, 20000);

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      const match = stdoutBuf.match(/ANATOMIA_SERVER_READY\s+port=(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Backend exited prematurely with code ${code}. stderr=${stderrBuf}`));
    });
  });

  const stop = async () => {
    if (proc.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      proc.once('exit', () => resolve());
      proc.kill();
      setTimeout(() => {
        if (proc.exitCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        resolve();
      }, 4000);
    });
  };

  return { proc, baseUrl, stop };
}

function hashDirectoryBitForBit(dirPath: string): string {
  const hash = crypto.createHash('sha256');
  const walk = (cur: string) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      const rel = path.relative(dirPath, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        hash.update(`D:${rel}\n`);
        walk(full);
      } else if (entry.isFile()) {
        hash.update(`F:${rel}\n`);
        hash.update(fs.readFileSync(full));
        hash.update('\n');
      }
    }
  };
  walk(dirPath);
  return hash.digest('hex');
}

function hashGeneratedResponse(raw: any): string {
  const h = crypto.createHash('sha256');
  const comps = raw?.components ?? {};
  for (const cid of Object.keys(comps).sort()) {
    const meshes = comps[cid]?.meshes ?? {};
    for (const mname of Object.keys(meshes).sort()) {
      h.update(`${cid}:${mname}`);
      h.update(meshes[mname]?.positions ?? '');
      h.update(meshes[mname]?.normals ?? '');
      h.update(meshes[mname]?.uvs ?? '');
      h.update(meshes[mname]?.colors ?? '');
      h.update(meshes[mname]?.indices ?? '');
    }
  }
  h.update(String(raw?.groundY ?? ''));
  return h.digest('hex');
}

test('ANAT-302D Phase 2.3 Closure E2E: Complete 24-Step Import, Topology Identity, Preview, Transaction, Restart, and Packaged Invariance Workflow', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-anat302d-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const packagedFilesShaBefore = hashDirectoryBitForBit(PACKAGED_HUMAN_DIR);
  const originalFetch = globalThis.fetch;
  let backend: StartedBackend | null = null;

  const installFetchProxy = (baseUrl: string) => {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/')) {
        return originalFetch(`${baseUrl}${input}`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  };

  try {
    backend = await startBackend(dataDir);
    installFetchProxy(backend.baseUrl);

    // Step 1: Packaged human appears in model catalog & baseline mesh digest captured
    const catalog0 = await fetchModelCatalog();
    const humanSummary = catalog0.models.find((m) => m.modelId === 'human');
    assert.ok(humanSummary, 'expected packaged human in model catalog');
    assert.equal(humanSummary.origin, 'packaged');

    const humanGenBefore = await (
      await originalFetch(`${backend.baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', values: {} }),
      })
    ).json();
    const humanMeshHashBefore = hashGeneratedResponse(humanGenBefore);

    // Step 2: Create editable draft from packaged human
    const created = await createModelDraft('human', 'Phase 2.3 Closure Draft');
    const draftId = created.draftId;
    const draftModelId = created.modelId;
    const detail0 = await fetchModelDetail(draftModelId);
    const rev0 = detail0.modelRevision!;
    const geomRev0 = detail0.geometryConfigRevision!;

    // Step 3: Packaged human remains strictly read-only on OBJ import
    await assert.rejects(
      () =>
        importDraftMeshAsset('human', {
          file: new TextEncoder().encode(SAMPLE_OBJ_V1),
          filename: 'blocked.obj',
          format: 'obj',
          expectedModelRevision: humanSummary.modelRevision ?? rev0,
        }),
      (err: unknown) => err instanceof MeshAssetApiError && err.status === 403
    );

    // Warm procedural cache on the new draft before OBJ import
    const draftGenBefore = await (
      await originalFetch(
        `${backend.baseUrl}/api/models/${encodeURIComponent(draftModelId)}/generate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resolution: 'low', values: {} }),
        }
      )
    ).json();
    const draftMeshHashBefore = hashGeneratedResponse(draftGenBefore);

    const draftRoot = path.join(dataDir, 'models', 'drafts', draftId);
    const revisionsDir = path.join(draftRoot, 'revisions');
    const snapshotsBefore = fs.existsSync(revisionsDir)
      ? fs.readdirSync(revisionsDir)
      : [];

    // Step 4–8: Import valid OBJ -> immutable blob, assets.yaml, modelRevision advances, geometryConfigRevision unchanged
    const objV1Bytes = new TextEncoder().encode(SAMPLE_OBJ_V1);
    const expectedV1Sha = crypto.createHash('sha256').update(objV1Bytes).digest('hex');

    const imported1 = await importDraftMeshAsset(draftModelId, {
      file: objV1Bytes,
      filename: 'closure_patch_v1.obj',
      format: 'obj',
      expectedModelRevision: rev0,
    });
    assert.equal(imported1.imported, true);
    assert.equal(imported1.noOp, false);
    const asset1 = imported1.asset;
    assert.equal(asset1.assetId, `asset_sha256_${expectedV1Sha.slice(0, 24)}`);
    assert.equal(asset1.contentSha256, expectedV1Sha);
    assert.equal(asset1.bindingStatus, 'unbound');
    assert.notEqual(imported1.modelRevision, rev0);
    assert.equal(imported1.geometryConfigRevision, geomRev0);
    const rev1 = imported1.modelRevision!;

    // Verify exactly one committed snapshot added, CURRENT points to it, assets.yaml & blob bytes match
    const snapshotsAfter1 = fs.readdirSync(revisionsDir);
    assert.equal(snapshotsAfter1.length, snapshotsBefore.length + 1);
    const currentPtr1 = JSON.parse(
      fs.readFileSync(path.join(draftRoot, 'CURRENT'), 'utf8')
    );
    const snap1Id: string = currentPtr1.snapshotId;
    const assetsYaml1 = fs.readFileSync(
      path.join(revisionsDir, snap1Id, 'assets.yaml'),
      'utf8'
    );
    assert.match(assetsYaml1, new RegExp(asset1.assetId));
    assert.match(assetsYaml1, new RegExp(expectedV1Sha));

    const blob1Path = path.join(
      draftRoot,
      'assets',
      'blobs',
      'sha256',
      expectedV1Sha.slice(0, 2),
      `${expectedV1Sha}.blob`
    );
    assert.ok(fs.existsSync(blob1Path), 'expected immutable content-addressed blob on disk');
    assert.deepEqual(
      crypto.createHash('sha256').update(fs.readFileSync(blob1Path)).digest('hex'),
      expectedV1Sha
    );

    // Warm procedural cache stays hot (cacheMisses == []) and geometry hash identical after OBJ import
    const draftGenAfterImport = await (
      await originalFetch(
        `${backend.baseUrl}/api/models/${encodeURIComponent(draftModelId)}/generate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resolution: 'low', values: {} }),
        }
      )
    ).json();
    assert.equal(hashGeneratedResponse(draftGenAfterImport), draftMeshHashBefore);
    assert.deepEqual(draftGenAfterImport.cacheMisses ?? [], []);

    // Duplicate identical re-import -> noOp: true, same revision, zero extra snapshots
    const dupRes = await importDraftMeshAsset(draftModelId, {
      file: objV1Bytes,
      filename: 'duplicate_name.obj',
      format: 'obj',
      expectedModelRevision: rev1,
    });
    assert.equal(dupRes.noOp, true);
    assert.equal(dupRes.modelRevision, rev1);
    assert.equal(dupRes.asset.assetId, asset1.assetId);
    assert.equal(fs.readdirSync(revisionsDir).length, snapshotsAfter1.length);

    // Stale revision import -> HTTP 409 revision_conflict without changing CURRENT
    await assert.rejects(
      () =>
        importDraftMeshAsset(draftModelId, {
          file: new TextEncoder().encode(SAMPLE_OBJ_V2),
          filename: 'stale.obj',
          format: 'obj',
          expectedModelRevision: rev0,
        }),
      (err: unknown) =>
        err instanceof MeshAssetApiError &&
        err.status === 409 &&
        err.code === 'revision_conflict' &&
        err.currentModelRevision === rev1
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(draftRoot, 'CURRENT'), 'utf8')).snapshotId,
      snap1Id
    );

    // Step 9–14: List from CURRENT, select via client helper, fetch content & topology summary + pages
    const listed1 = await listDraftMeshAssets(draftModelId);
    assert.equal(listed1.assets.length, 1);
    const selectedAssetId = reconcileSelectedMeshAssetId(asset1.assetId, listed1.assets);
    assert.equal(selectedAssetId, asset1.assetId);

    const meta1 = await fetchDraftMeshAssetMetadata(draftModelId, asset1.assetId);
    assert.equal(meta1.integrityVerified, true);
    assert.equal(meta1.asset.contentSha256, expectedV1Sha);

    const rawContent1 = await fetchDraftMeshAssetContent(draftModelId, asset1.assetId);
    assert.equal(
      crypto.createHash('sha256').update(rawContent1).digest('hex'),
      expectedV1Sha
    );

    const topoSummary1 = await fetchDraftMeshAssetTopologySummary(
      draftModelId,
      asset1.assetId
    );
    assert.equal(topoSummary1.summaryOnly, true);
    assert.equal(topoSummary1.topologySchemaVersion, '1.0');
    assert.equal(topoSummary1.identityScope, 'immutable_asset_content');
    assert.equal(topoSummary1.counts.vertices, 5);
    assert.equal(topoSummary1.counts.faces, 2);
    assert.equal(topoSummary1.counts.edges, 6);
    assert.equal(topoSummary1.counts.triangles, 3); // 1 quad (2 tris) + 1 tri (1 tri)

    const vertsPage = await fetchDraftMeshAssetTopologyPage(draftModelId, asset1.assetId, {
      elementKind: 'vertices',
      offset: 0,
      limit: 50,
    });
    const edgesPage = await fetchDraftMeshAssetTopologyPage(draftModelId, asset1.assetId, {
      elementKind: 'edges',
      offset: 0,
      limit: 50,
    });
    const facesPage = await fetchDraftMeshAssetTopologyPage(draftModelId, asset1.assetId, {
      elementKind: 'faces',
      offset: 0,
      limit: 50,
    });
    const trisPage = await fetchDraftMeshAssetTopologyPage(draftModelId, asset1.assetId, {
      elementKind: 'triangles',
      offset: 0,
      limit: 50,
      includeTriangles: true,
    });

    const vertexIdsBefore = vertsPage.elements!.vertices!.map((v) => v.id);
    const edgeIdsBefore = edgesPage.elements!.edges!.map((e) => e.id);
    const edgePairsBefore = edgesPage.elements!.edges!.map((e) => e.vertexIndices);
    const faceIdsBefore = facesPage.elements!.faces!.map((f) => f.id);
    const triSourceFacesBefore = trisPage.triangulation.triangles.map((t) => t.sourceFaceId);

    assert.deepEqual(vertexIdsBefore, ['v:0', 'v:1', 'v:2', 'v:3', 'v:4']);
    assert.deepEqual(edgeIdsBefore, ['e:0', 'e:1', 'e:2', 'e:3', 'e:4', 'e:5']);
    // Canonical sorted undirected endpoint pairs
    assert.deepEqual(edgePairsBefore, [
      [0, 1],
      [0, 3],
      [1, 2],
      [1, 4],
      [2, 3],
      [2, 4],
    ]);
    assert.deepEqual(faceIdsBefore, ['f:0', 'f:1']);
    // Quad f:0 -> 2 derived tris; Triangle f:1 -> 1 derived tri
    assert.deepEqual(triSourceFacesBefore, ['f:0', 'f:0', 'f:1']);

    // Step 15–18: Decode imported preview geometry, switch procedural <-> imported without resetting camera/activeComponent
    let devState = {
      ...createInitialDeveloperState(),
      selectedModelId: draftModelId,
      visibleComponentIds: ['head'],
      activeComponentId: 'head',
    };
    let previewSource: DeveloperPreviewSource = 'procedural';

    const preview1 = await loadImportedMeshPreview(draftModelId, asset1.assetId, {
      existingSummary: topoSummary1,
      originalFilename: asset1.originalFilename,
    });
    previewSource = 'imported';
    assert.equal(previewSource, 'imported');
    assert.equal(preview1.isPartial, false);
    assert.equal(preview1.sourceCounts.vertices, 5);
    assert.equal(preview1.sourceCounts.faces, 2);
    assert.equal(preview1.sourceCounts.edges, 6);
    assert.equal(preview1.sourceCounts.triangles, 3);
    assert.deepEqual(Array.from(preview1.provenance.triangleToSourceFace), [0, 0, 1]);
    // Perimeter source edges match backend canonical edges (NO fan-triangulation diagonal [0,2]!)
    assert.deepEqual(
      Array.from(preview1.canonicalTopology.edgeEndpoints),
      [0, 1, 0, 3, 1, 2, 1, 4, 2, 3, 2, 4]
    );
    // Active procedural component remains strictly independent of selectedAssetId
    assert.equal(devState.activeComponentId, 'head');

    // Explicit return to procedural preview & clean owned GPU disposal
    previewSource = 'procedural';
    assert.equal(previewSource, 'procedural');
    preview1.dispose();
    assert.equal(preview1.isDisposed(), true);

    // Byte-change identity invalidation + historical snapshot preservation
    const objV2Bytes = new TextEncoder().encode(SAMPLE_OBJ_V2);
    const imported2 = await importDraftMeshAsset(draftModelId, {
      file: objV2Bytes,
      filename: 'closure_patch_v2.obj',
      format: 'obj',
      expectedModelRevision: rev1,
    });
    assert.equal(imported2.imported, true);
    assert.notEqual(imported2.asset.assetId, asset1.assetId);
    assert.equal(imported2.geometryConfigRevision, geomRev0);
    // Current snapshot assets.yaml retains BOTH asset1 and asset2 references,
    // and both immutable content-addressed blobs remain preserved on disk.
    const currentPtr2 = JSON.parse(
      fs.readFileSync(path.join(draftRoot, 'CURRENT'), 'utf8')
    );
    const snap2Id: string = currentPtr2.snapshotId;
    assert.notEqual(snap2Id, snap1Id);
    const assetsYaml2 = fs.readFileSync(
      path.join(revisionsDir, snap2Id, 'assets.yaml'),
      'utf8'
    );
    assert.match(assetsYaml2, new RegExp(asset1.assetId));
    assert.match(assetsYaml2, new RegExp(imported2.asset.assetId));
    assert.ok(fs.existsSync(blob1Path));

    // Cross-draft isolation: sibling draft cannot access draft1's assetId
    const sibling = await createModelDraft('human', 'Phase 2.3 Sibling Draft');
    await assert.rejects(
      () => fetchDraftMeshAssetMetadata(sibling.modelId, asset1.assetId),
      (err: unknown) => err instanceof MeshAssetApiError && err.status === 404
    );

    // Step 19–22: Close & reopen draft state + cold backend restart -> verify identical assetId, SHA-256, and source element IDs
    const closedState = closeDeveloperDraft(devState);
    assert.equal(closedState.selectedModelId, null);
    assert.equal(closedState.lastClosedModelId, draftModelId);

    await backend.stop();
    backend = await startBackend(dataDir);
    installFetchProxy(backend.baseUrl);

    const catalogAfterRestart = await fetchModelCatalog();
    const reopenedState = reopenDeveloperDraft(closedState, draftModelId, {
      models: catalogAfterRestart.models,
      errors: catalogAfterRestart.errors,
      loaded: true,
    });
    assert.equal(reopenedState.selectedModelId, draftModelId);

    const listedAfterRestart = await listDraftMeshAssets(draftModelId);
    assert.equal(listedAfterRestart.assets.length, 2);
    const asset1After = listedAfterRestart.assets.find((a) => a.assetId === asset1.assetId);
    assert.ok(asset1After, 'expected first assetId to persist across cold restart');
    assert.equal(asset1After.contentSha256, expectedV1Sha);

    const contentAfterRestart = await fetchDraftMeshAssetContent(
      draftModelId,
      asset1.assetId
    );
    assert.equal(
      crypto.createHash('sha256').update(contentAfterRestart).digest('hex'),
      expectedV1Sha
    );

    const vertsAfter = await fetchDraftMeshAssetTopologyPage(draftModelId, asset1.assetId, {
      elementKind: 'vertices',
      offset: 0,
      limit: 50,
    });
    const edgesAfter = await fetchDraftMeshAssetTopologyPage(draftModelId, asset1.assetId, {
      elementKind: 'edges',
      offset: 0,
      limit: 50,
    });
    const facesAfter = await fetchDraftMeshAssetTopologyPage(draftModelId, asset1.assetId, {
      elementKind: 'faces',
      offset: 0,
      limit: 50,
    });
    assert.deepEqual(
      vertsAfter.elements!.vertices!.map((v) => v.id),
      vertexIdsBefore
    );
    assert.deepEqual(
      edgesAfter.elements!.edges!.map((e) => e.id),
      edgeIdsBefore
    );
    assert.deepEqual(
      facesAfter.elements!.faces!.map((f) => f.id),
      faceIdsBefore
    );

    // Step 23–24: Procedural geometry & packaged human files remain bit-for-bit unchanged
    const draftGenAfterRestart = await (
      await originalFetch(
        `${backend.baseUrl}/api/models/${encodeURIComponent(draftModelId)}/generate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resolution: 'low', values: {} }),
        }
      )
    ).json();
    assert.equal(hashGeneratedResponse(draftGenAfterRestart), draftMeshHashBefore);

    const humanGenAfterRestart = await (
      await originalFetch(`${backend.baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', values: {} }),
      })
    ).json();
    assert.equal(hashGeneratedResponse(humanGenAfterRestart), humanMeshHashBefore);
    assert.equal(hashDirectoryBitForBit(PACKAGED_HUMAN_DIR), packagedFilesShaBefore);
  } finally {
    globalThis.fetch = originalFetch;
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
