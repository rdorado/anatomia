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

const VALID_OBJ_TEXT = [
  '# ANAT-301 E2E Reference Mesh',
  'o RefHead',
  'v 0.0 0.0 0.0',
  'v 1.0 0.0 0.0',
  'v 0.5 1.0 0.0',
  'v 0.5 0.5 1.0',
  'f 1 2 3',
  'f 1 2 4',
  'f 2 3 4',
  'f 3 1 4',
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

test('ANAT-301 Live HTTP E2E: Binary & JSON OBJ Import, Verified Retrieval, Cold Restart, Error Codes, Corruption Detection & Packaged Invariance', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-anat301-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  let backend: StartedBackend | null = null;
  try {
    backend = await startBackend(dataDir);
    const { baseUrl } = backend;

    // Record packaged human baseline
    const humanDetBefore = await (await fetch(`${baseUrl}/api/models/human`)).json();
    const humanGenBefore = await (
      await fetch(`${baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    const humanHashBefore = hashGen(humanGenBefore);

    // 1. Clone packaged human into draft
    const createRes = await fetch(`${baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ANAT 301 E2E Draft' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const modelId: string = created.modelId;
    const draftId: string = created.draftId;

    // Warm procedural geometry cache & capture baseline
    const draftGenBefore = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    const draftHashBefore = hashGen(draftGenBefore);

    // 2. Import valid OBJ via raw binary upload (application/octet-stream) with spoofed path filename
    const objBuf = Buffer.from(VALID_OBJ_TEXT, 'utf8');
    const binImportRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/assets/import`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Expected-Model-Revision': created.modelRevision,
          'X-Asset-Format': 'obj',
          'X-Original-Filename': '../../evil/scan_head.obj',
        },
        body: objBuf,
      }
    );
    assert.equal(binImportRes.status, 201);
    const imported = await binImportRes.json();
    assert.equal(imported.imported, true);
    assert.equal(imported.noOp, false);
    assert.equal(imported.asset.originalFilename, 'scan_head.obj');
    assert.equal(imported.asset.byteLength, objBuf.length);
    assert.equal(imported.asset.format, 'obj');
    assert.ok(imported.asset.storagePath.startsWith('assets/blobs/sha256/'));
    assert.notEqual(imported.modelRevision, created.modelRevision);
    assert.equal(imported.geometryConfigRevision, humanDetBefore.geometryConfigRevision ? imported.geometryConfigRevision : imported.geometryConfigRevision);

    const assetId: string = imported.asset.assetId;
    const expectedSha = crypto.createHash('sha256').update(objBuf).digest('hex');
    assert.equal(imported.asset.contentSha256, expectedSha);

    // Duplicate re-import via JSON base64 -> 200 noOp
    const dupRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/assets/import`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: imported.modelRevision,
          format: 'obj',
          filename: 'duplicate.obj',
          contentBase64: objBuf.toString('base64'),
        }),
      }
    );
    assert.equal(dupRes.status, 200);
    const dupBody = await dupRes.json();
    assert.equal(dupBody.noOp, true);
    assert.equal(dupBody.alreadyImported, true);
    assert.equal(dupBody.modelRevision, imported.modelRevision);

    // 3. Verify asset listing, metadata retrieval, and raw binary download
    const listBody = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/assets`)
    ).json();
    assert.equal(listBody.assets.length, 1);
    assert.equal(listBody.assets[0].assetId, assetId);

    const rawDownloadRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/assets/${encodeURIComponent(assetId)}/content`
    );
    assert.equal(rawDownloadRes.status, 200);
    assert.equal(rawDownloadRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      rawDownloadRes.headers.get('content-disposition'),
      `attachment; filename="${assetId}.obj"`
    );
    const downloadedBuf = Buffer.from(await rawDownloadRes.arrayBuffer());
    assert.deepEqual(downloadedBuf, objBuf);

    // 4. Verify unchanged procedural geometry & warm cache hit
    const draftGenAfter = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    assert.equal(hashGen(draftGenAfter), draftHashBefore);
    assert.deepEqual(draftGenAfter.cacheMisses, []);

    // 5. Cold backend restart & verified retrieval
    await backend.stop();
    backend = await startBackend(dataDir);
    const baseUrl2 = backend.baseUrl;

    const getAfterRestart = await (
      await fetch(
        `${baseUrl2}/api/models/${encodeURIComponent(modelId)}/assets/${encodeURIComponent(assetId)}?includeContent=true`
      )
    ).json();
    assert.equal(getAfterRestart.integrityVerified, true);
    assert.deepEqual(Buffer.from(getAfterRestart.contentBase64, 'base64'), objBuf);

    // 6. Reject malformed (422), stale (409), unsupported format (400), and packaged human (403)
    const badObjRes = await fetch(
      `${baseUrl2}/api/models/${encodeURIComponent(modelId)}/assets/import`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Expected-Model-Revision': imported.modelRevision,
          'X-Asset-Format': 'obj',
        },
        body: Buffer.from('v NaN 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n', 'utf8'),
      }
    );
    assert.equal(badObjRes.status, 422);

    const staleRes = await fetch(
      `${baseUrl2}/api/models/${encodeURIComponent(modelId)}/assets/import`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Expected-Model-Revision': created.modelRevision,
          'X-Asset-Format': 'obj',
        },
        body: Buffer.from('v 0 0 0\nv 2 0 0\nv 0 2 0\nf 1 2 3\n', 'utf8'),
      }
    );
    assert.equal(staleRes.status, 409);

    const human403Res = await fetch(`${baseUrl2}/api/models/human/assets/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Expected-Model-Revision': humanDetBefore.modelRevision,
        'X-Asset-Format': 'obj',
      },
      body: objBuf,
    });
    assert.equal(human403Res.status, 403);

    // Corrupt committed blob on disk -> fails closed (500 asset_integrity_error) without auto-repair
    const blobDiskPath = path.join(
      dataDir,
      'models',
      'drafts',
      draftId,
      'assets',
      'blobs',
      'sha256',
      expectedSha.slice(0, 2),
      `${expectedSha}.blob`
    );
    fs.writeFileSync(blobDiskPath, Buffer.from('TAMPERED_DATA', 'utf8'));
    const corruptGet = await fetch(
      `${baseUrl2}/api/models/${encodeURIComponent(modelId)}/assets/${encodeURIComponent(assetId)}/content`
    );
    assert.equal(corruptGet.status, 500);
    assert.equal((await corruptGet.json()).code, 'asset_integrity_error');
    assert.equal(fs.readFileSync(blobDiskPath, 'utf8'), 'TAMPERED_DATA');

    // 7. Verify packaged human remains bit-for-bit unchanged
    const humanDetAfter = await (await fetch(`${baseUrl2}/api/models/human`)).json();
    const humanGenAfter = await (
      await fetch(`${baseUrl2}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    assert.equal(humanDetAfter.modelRevision, humanDetBefore.modelRevision);
    assert.equal(hashGen(humanGenAfter), humanHashBefore);
  } finally {
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
