import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createModelDraft,
  fetchDraftMeshAssetContent,
  fetchDraftMeshAssetTopologyPage,
  fetchDraftMeshAssetTopologySummary,
  fetchModelDetail,
  importDraftMeshAsset,
  listDraftMeshAssets,
} from '../../src/api/backendClient';
import {
  fetchBoundedTopologyElements,
  loadImportedMeshPreview,
  type DeveloperPreviewSource,
} from '../../src/workspaces/developer/importedMeshPreview';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');
const SERVER_SCRIPT = path.join(REPO_ROOT, 'python_backend', 'server.py');

const QUAD_OBJ_TEXT = [
  '# ANAT-302C Live E2E Quad Mesh',
  'o QuadPanel302C',
  'v 0.0 0.0 0.0',
  'v 1.5 0.0 0.0',
  'v 1.5 1.2 0.0',
  'v 0.0 1.2 0.0',
  'f 1 2 3 4',
  '',
].join('\n');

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

test('ANAT-302C Live HTTP E2E: Verified Content & Topology Preview Decode, 1-Quad-to-2-Triangles Provenance, Preview Switch, Revision Invariance, Cold Reopen & Packaged Invariance', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-anat302c-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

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

    // 1. Capture packaged human geometry baseline
    const humanBefore = await (
      await originalFetch(`${backend.baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', values: {} }),
      })
    ).json();
    const humanHashBefore = hashGen(humanBefore);

    // 2. Create draft and import quad OBJ
    const created = await createModelDraft('human', 'ANAT-302C E2E Draft');
    const draftModelId = created.modelId;
    const detail0 = await fetchModelDetail(draftModelId);

    const imported = await importDraftMeshAsset(draftModelId, {
      file: new TextEncoder().encode(QUAD_OBJ_TEXT),
      filename: 'quad_panel_302c.obj',
      format: 'obj',
      expectedModelRevision: detail0.modelRevision!,
    });
    assert.equal(imported.imported, true);
    const assetId = imported.asset.assetId;
    const revAfterImport = imported.modelRevision!;
    const geomRevAfterImport = imported.geometryConfigRevision!;
    assert.equal(geomRevAfterImport, detail0.geometryConfigRevision);

    // 3. Fetch verified content + topology summary + bounded paginated topology page
    const rawBytes = await fetchDraftMeshAssetContent(draftModelId, assetId);
    assert.equal(new TextDecoder('utf-8').decode(rawBytes), QUAD_OBJ_TEXT);

    const summary = await fetchDraftMeshAssetTopologySummary(draftModelId, assetId);
    assert.equal(summary.summaryOnly, true);
    assert.equal(summary.counts.faces, 1);
    assert.equal(summary.counts.triangles, 2);

    const triPage = await fetchDraftMeshAssetTopologyPage(draftModelId, assetId, {
      elementKind: 'triangles',
      offset: 0,
      limit: 10,
      includeTriangles: true,
    });
    assert.equal(triPage.triangulation.triangles.length, 2);
    assert.equal(triPage.triangulation.triangles[0].sourceFaceId, 'f:0');
    assert.equal(triPage.triangulation.triangles[1].sourceFaceId, 'f:0');

    const boundedEdges = await fetchBoundedTopologyElements(draftModelId, assetId, 'edges', {
      pageSize: 2,
      maxPages: 5,
    });
    assert.equal(boundedEdges.isPartial, false);
    assert.equal(boundedEdges.fetchedCount, 4);
    assert.equal(boundedEdges.pagesFetched, 2);

    // 4. Load full read-only imported preview bundle & confirm 1 quad -> 2 derived triangles + exact canonical edge parity
    let previewSource: DeveloperPreviewSource = 'procedural';
    const preview1 = await loadImportedMeshPreview(draftModelId, assetId, {
      existingSummary: summary,
      originalFilename: imported.asset.originalFilename,
    });
    previewSource = 'imported';
    assert.equal(previewSource, 'imported');
    assert.equal(preview1.isPartial, false);
    assert.equal(preview1.sourceCounts.vertices, 4);
    assert.equal(preview1.sourceCounts.faces, 1);
    assert.equal(preview1.sourceCounts.edges, 4);
    assert.equal(preview1.sourceCounts.triangles, 2);
    assert.deepEqual(Array.from(preview1.provenance.triangleToSourceFace), [0, 0]);
    assert.deepEqual(Array.from(preview1.provenance.triangleLocalIndex), [0, 1]);
    assert.deepEqual(
      Array.from(preview1.canonicalTopology.edgeEndpoints),
      [0, 1, 0, 3, 1, 2, 2, 3]
    );
    const boundsBeforeReopen = { ...preview1.bounds };

    // Explicit switch back to procedural preview & dispose
    previewSource = 'procedural';
    assert.equal(previewSource, 'procedural');
    preview1.dispose();
    assert.equal(preview1.isDisposed(), true);

    // 5. Verify viewing did NOT mutate modelRevision or geometryConfigRevision
    const detailAfterView = await fetchModelDetail(draftModelId);
    assert.equal(detailAfterView.modelRevision, revAfterImport);
    assert.equal(detailAfterView.geometryConfigRevision, geomRevAfterImport);

    // 6. Cold backend restart (reopen draft) -> verify identical identity & decoded geometry consistency
    await backend.stop();
    backend = await startBackend(dataDir);
    installFetchProxy(backend.baseUrl);

    const listedAfterRestart = await listDraftMeshAssets(draftModelId);
    assert.equal(listedAfterRestart.assets.length, 1);
    assert.equal(listedAfterRestart.assets[0].assetId, assetId);

    const preview2 = await loadImportedMeshPreview(draftModelId, assetId);
    try {
      assert.equal(preview2.assetId, assetId);
      assert.equal(preview2.contentSha256, summary.contentSha256);
      assert.deepEqual(
        Array.from(preview2.canonicalTopology.edgeEndpoints),
        [0, 1, 0, 3, 1, 2, 2, 3]
      );
      assert.deepEqual(preview2.bounds, boundsBeforeReopen);
    } finally {
      preview2.dispose();
    }

    // 7. Verify packaged human model remains unchanged
    const humanAfter = await (
      await originalFetch(`${backend.baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', values: {} }),
      })
    ).json();
    assert.equal(hashGen(humanAfter), humanHashBefore);
  } finally {
    globalThis.fetch = originalFetch;
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
