import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_MESH_ASSET_UPLOAD_BYTES,
  MeshAssetApiError,
  createModelDraft,
  fetchDraftMeshAssetMetadata,
  fetchDraftMeshAssetTopologySummary,
  fetchModelDetail,
  importDraftMeshAsset,
  listDraftMeshAssets,
  updateDraftMetadata,
} from '../../src/api/backendClient';
import { reconcileSelectedMeshAssetId } from '../../src/workspaces/developer/draftMeshAssets';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'python_backend', 'server.py');

const VALID_QUAD_OBJ = [
  '# ANAT-302B E2E Quad Reference',
  'o ReferenceQuad',
  'v 0.0 0.0 0.0',
  'v 1.0 0.0 0.0',
  'v 1.0 1.0 0.0',
  'v 0.0 1.0 0.0',
  'f 1 2 3 4',
  '',
].join('\n');

const SECOND_TRI_OBJ = [
  '# ANAT-302B Second Triangle',
  'v 0.0 0.0 0.0',
  'v 2.0 0.0 0.0',
  'v 0.0 2.0 0.0',
  'f 1 2 3',
  '',
].join('\n');

const INVALID_OBJ = 'v NaN 0.0 0.0\nv 1.0 0.0 0.0\nv 0.0 1.0 0.0\nf 1 2 3\n';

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

function hashGen(raw: any): string {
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

test('ANAT-302B Live HTTP E2E: Frontend Client OBJ Import, Asset Listing/Selection, Summary Topology, Revision Invariance, Error & 409 Handling, and Packaged Invariance', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-anat302b-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const originalFetch = globalThis.fetch;
  let backend: StartedBackend | null = null;

  try {
    backend = await startBackend(dataDir);
    const { baseUrl } = backend;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/')) {
        return originalFetch(`${baseUrl}${input}`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    // 1. Capture packaged human geometry baseline
    const humanGenBefore = await (
      await originalFetch(`${baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', values: {} }),
      })
    ).json();
    const humanHashBefore = hashGen(humanGenBefore);

    // 2. Create temporary editable draft from packaged human
    const created = await createModelDraft('human', 'ANAT-302B E2E Draft');
    const draftModelId = created.modelId;
    const detailBefore = await fetchModelDetail(draftModelId);
    assert.ok(detailBefore.modelRevision);
    assert.ok(detailBefore.geometryConfigRevision);

    // 3. Import valid small quad OBJ through backendClient raw binary upload
    const quadBytes = new TextEncoder().encode(VALID_QUAD_OBJ);
    const imported = await importDraftMeshAsset(draftModelId, {
      file: quadBytes,
      filename: 'reference_quad.obj',
      format: 'obj',
      expectedModelRevision: detailBefore.modelRevision,
    });
    assert.equal(imported.imported, true);
    assert.equal(imported.noOp, false);
    assert.notEqual(imported.modelRevision, detailBefore.modelRevision);
    assert.equal(imported.geometryConfigRevision, detailBefore.geometryConfigRevision);

    // 4. Verify authoritative detail reflects updated modelRevision & unchanged geometryConfigRevision
    const detailAfter = await fetchModelDetail(draftModelId);
    assert.equal(detailAfter.modelRevision, imported.modelRevision);
    assert.equal(detailAfter.geometryConfigRevision, detailBefore.geometryConfigRevision);

    // 5. Verify asset listing, selection reconciliation, metadata, and summaryOnly=true topology
    const listed = await listDraftMeshAssets(draftModelId);
    assert.equal(listed.assets.length, 1);
    const assetId = listed.assets[0].assetId;
    assert.equal(reconcileSelectedMeshAssetId(assetId, listed.assets), assetId);

    const metadata = await fetchDraftMeshAssetMetadata(draftModelId, assetId);
    assert.equal(metadata.integrityVerified, true);
    assert.equal(metadata.asset.originalFilename, 'reference_quad.obj');

    const topoSummary = await fetchDraftMeshAssetTopologySummary(draftModelId, assetId);
    assert.equal(topoSummary.summaryOnly, true);
    assert.equal(topoSummary.integrityVerified, true);
    assert.equal(topoSummary.counts.vertices, 4);
    assert.equal(topoSummary.counts.faces, 1);
    assert.equal(topoSummary.counts.edges, 4);
    assert.equal(topoSummary.counts.triangles, 2);
    assert.equal(topoSummary.metrics.boundaryEdges, 4);
    assert.equal(topoSummary.metrics.eulerCharacteristic, 1);
    assert.equal(topoSummary.triangulation.triangles.length, 0);

    // 6. Invalid OBJ rejected with 422 + structured validation diagnostics
    await assert.rejects(
      () =>
        importDraftMeshAsset(draftModelId, {
          file: new TextEncoder().encode(INVALID_OBJ),
          filename: 'bad_nan.obj',
          expectedModelRevision: detailAfter.modelRevision!,
        }),
      (err: unknown) =>
        err instanceof MeshAssetApiError &&
        err.status === 422 &&
        err.code === 'non_finite_coordinate' &&
        (err.validation?.errors.length ?? 0) > 0
    );

    // 7. Oversized >10 MiB upload rejected with 413 before network transmission
    const oversized = new Uint8Array(MAX_MESH_ASSET_UPLOAD_BYTES + 16);
    await assert.rejects(
      () =>
        importDraftMeshAsset(draftModelId, {
          file: oversized,
          filename: 'oversized.obj',
          expectedModelRevision: detailAfter.modelRevision!,
        }),
      (err: unknown) =>
        err instanceof MeshAssetApiError &&
        err.status === 413 &&
        err.code === 'asset_size_exceeded'
    );

    // 8. Packaged human model protected against import (403 read_only_model)
    const humanDetail = await fetchModelDetail('human');
    await assert.rejects(
      () =>
        importDraftMeshAsset('human', {
          file: quadBytes,
          filename: 'packaged_attempt.obj',
          expectedModelRevision: humanDetail.modelRevision!,
        }),
      (err: unknown) =>
        err instanceof MeshAssetApiError &&
        err.status === 403 &&
        err.code === 'read_only_model'
    );

    // 9. Advance draft revision via metadata edit, then verify stale import returns 409 revision_conflict
    const metaUpdated = await updateDraftMetadata(draftModelId, {
      expectedRevision: detailAfter.manifestRevision!,
      name: 'ANAT-302B E2E Draft Updated',
      description: detailAfter.description ?? '',
      tags: detailAfter.tags ?? [],
    });
    assert.ok(metaUpdated.modelRevision);
    assert.notEqual(metaUpdated.modelRevision, detailAfter.modelRevision);

    await assert.rejects(
      () =>
        importDraftMeshAsset(draftModelId, {
          file: new TextEncoder().encode(SECOND_TRI_OBJ),
          filename: 'second_tri.obj',
          expectedModelRevision: detailAfter.modelRevision!,
        }),
      (err: unknown) =>
        err instanceof MeshAssetApiError &&
        err.status === 409 &&
        err.code === 'revision_conflict' &&
        err.currentModelRevision === metaUpdated.modelRevision
    );

    // 10. Packaged human geometry unchanged
    const humanGenAfter = await (
      await originalFetch(`${baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', values: {} }),
      })
    ).json();
    assert.equal(hashGen(humanGenAfter), humanHashBefore);
  } finally {
    globalThis.fetch = originalFetch;
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
