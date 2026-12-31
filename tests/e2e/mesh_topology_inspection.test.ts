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

const QUAD_OBJ_TEXT = [
  '# ANAT-302A E2E Quad Mesh',
  'o QuadPanel',
  'v 0.0 0.0 0.0',
  'v 1.0 0.0 0.0',
  'v 1.0 1.0 0.0',
  'v 0.0 1.0 0.0',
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

test('ANAT-302A Live HTTP E2E: Quad Topology Inspection, Triangle Provenance, Summary Mode, Cold Restart Stability, Tamper Rejection & Packaged Invariance', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-anat302a-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  let backend: StartedBackend | null = null;
  try {
    backend = await startBackend(dataDir);
    let baseUrl = backend.baseUrl;

    // 1. Record packaged human geometry baseline
    const humanGenBefore = await (
      await fetch(`${baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', values: {} }),
      })
    ).json();
    const humanHashBefore = hashGen(humanGenBefore);

    // 2. Create draft from packaged human
    const createRes = await fetch(`${baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ANAT-302A E2E Topology Draft' }),
    });
    assert.equal(createRes.status, 201);
    const draft = (await createRes.json()) as any;
    const modelId: string = draft.modelId;
    const draftId: string = draft.draftId;
    const initialRev: string = draft.modelRevision;

    // 3. Import quad OBJ via raw binary upload
    const quadBytes = Buffer.from(QUAD_OBJ_TEXT, 'utf8');
    const importRes = await fetch(`${baseUrl}/api/models/${modelId}/assets/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(quadBytes.length),
        'X-Expected-Model-Revision': initialRev,
        'X-Asset-Format': 'obj',
        'X-Original-Filename': 'quad_panel.obj',
      },
      body: quadBytes,
    });
    assert.equal(importRes.status, 201);
    const imported = (await importRes.json()) as any;
    const assetId: string = imported.asset.assetId;
    const contentSha256: string = imported.asset.contentSha256;
    const storagePath: string = imported.asset.storagePath;
    const revAfterImport: string = imported.modelRevision;

    // 4. Inspect full source polygon topology with adjacency and triangulation provenance
    const topoRes = await fetch(
      `${baseUrl}/api/models/${modelId}/assets/${assetId}/topology?includeAdjacency=true&includeTriangles=true`
    );
    assert.equal(topoRes.status, 200);
    const topo = (await topoRes.json()) as any;

    assert.equal(topo.assetId, assetId);
    assert.equal(topo.contentSha256, contentSha256);
    assert.equal(topo.topologySchemaVersion, '1.0');
    assert.equal(topo.identityScope, 'immutable_asset_content');
    assert.equal(topo.integrityVerified, true);
    assert.deepEqual(topo.counts, {
      vertices: 4,
      faces: 1,
      edges: 4,
      triangles: 2,
      quads: 1,
      ngons: 0,
    });
    assert.equal(topo.metrics.boundaryEdges, 4);
    assert.equal(topo.metrics.nonManifoldEdges, 0);
    assert.equal(topo.metrics.isolatedVertices, 0);
    assert.equal(topo.metrics.connectedComponents, 1);
    assert.equal(topo.metrics.eulerCharacteristic, 1);
    assert.equal(topo.metrics.eulerApplicable, true);

    // Stable IDs for 4 vertices, 4 canonical edges, 1 source polygon
    assert.deepEqual(
      topo.elements.vertices.map((v: any) => v.id),
      ['v:0', 'v:1', 'v:2', 'v:3']
    );
    assert.deepEqual(
      topo.elements.edges.map((e: any) => e.id),
      ['e:0', 'e:1', 'e:2', 'e:3']
    );
    assert.deepEqual(
      topo.elements.faces.map((f: any) => f.id),
      ['f:0']
    );
    assert.deepEqual(topo.elements.faces[0].vertexIndices, [0, 1, 2, 3]);
    assert.deepEqual(topo.elements.faces[0].edgeIds, ['e:0', 'e:2', 'e:3', 'e:1']);

    // Two derived triangles map back to the single source polygon f:0
    assert.equal(topo.triangulation.policy, 'fan_ordered');
    assert.equal(topo.triangulation.triangles.length, 2);
    assert.equal(topo.triangulation.triangles[0].triangleIndex, 0);
    assert.equal(topo.triangulation.triangles[0].sourceFaceIndex, 0);
    assert.equal(topo.triangulation.triangles[0].sourceFaceId, 'f:0');
    assert.equal(topo.triangulation.triangles[0].faceTriangleIndex, 0);
    assert.deepEqual(topo.triangulation.triangles[0].vertexIds, ['v:0', 'v:1', 'v:2']);
    assert.equal(topo.triangulation.triangles[1].triangleIndex, 1);
    assert.equal(topo.triangulation.triangles[1].sourceFaceIndex, 0);
    assert.equal(topo.triangulation.triangles[1].sourceFaceId, 'f:0');
    assert.equal(topo.triangulation.triangles[1].faceTriangleIndex, 1);
    assert.deepEqual(topo.triangulation.triangles[1].vertexIds, ['v:0', 'v:2', 'v:3']);

    // 5. Verify summaryOnly=true response
    const sumRes = await fetch(
      `${baseUrl}/api/models/${modelId}/assets/${assetId}/topology?summaryOnly=true`
    );
    assert.equal(sumRes.status, 200);
    const summary = (await sumRes.json()) as any;
    assert.equal(summary.summaryOnly, true);
    assert.equal(summary.elements, undefined);
    assert.deepEqual(summary.triangulation.triangles, []);
    assert.equal(summary.counts.faces, 1);
    assert.equal(summary.counts.triangles, 2);

    // 6. Verify invalid query/assetId handling
    const badLimitRes = await fetch(
      `${baseUrl}/api/models/${modelId}/assets/${assetId}/topology?limit=99999`
    );
    assert.equal(badLimitRes.status, 400);
    const badAssetIdRes = await fetch(
      `${baseUrl}/api/models/${modelId}/assets/not-valid-id/topology`
    );
    assert.equal(badAssetIdRes.status, 400);

    // 7. Cold backend restart -> verify identical stable IDs and unchanged revision
    await backend.stop();
    backend = await startBackend(dataDir);
    baseUrl = backend.baseUrl;

    const topoAfterRestartRes = await fetch(
      `${baseUrl}/api/models/${modelId}/assets/${assetId}/topology?includeAdjacency=true&includeTriangles=true`
    );
    assert.equal(topoAfterRestartRes.status, 200);
    const topoAfterRestart = (await topoAfterRestartRes.json()) as any;
    assert.equal(topoAfterRestart.modelRevision, revAfterImport);
    assert.deepEqual(topoAfterRestart.elements, topo.elements);
    assert.deepEqual(topoAfterRestart.triangulation, topo.triangulation);

    // 8. Tamper with committed blob on disk -> topology inspection must fail closed (500 asset_integrity_error)
    const blobFullPath = path.join(dataDir, 'models', 'drafts', draftId, storagePath);
    fs.writeFileSync(blobFullPath, Buffer.concat([quadBytes, Buffer.from('\n# corrupted\n')]));
    const tamperRes = await fetch(
      `${baseUrl}/api/models/${modelId}/assets/${assetId}/topology`
    );
    assert.equal(tamperRes.status, 500);
    const tamperBody = (await tamperRes.json()) as any;
    assert.equal(tamperBody.code, 'asset_integrity_error');
    assert.ok(!JSON.stringify(tamperBody).includes(dataDir));

    // 9. Verify packaged human model remains completely unchanged
    const humanGenAfter = await (
      await fetch(`${baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', values: {} }),
      })
    ).json();
    assert.equal(hashGen(humanGenAfter), humanHashBefore);
  } finally {
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
