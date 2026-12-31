import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  ConfigurationPreviewApiError,
  createModelDraft,
  fetchModelDetail,
  previewDraftConfiguration,
  updateDraftConfiguration,
  type RawGenerateModelResponse,
} from '../../src/api/backendClient';

interface RunningBackend {
  proc: ChildProcess;
  baseUrl: string;
  stop: () => Promise<void>;
}

function resolvePythonExecutable(): string {
  if (process.env.ANATOMIA_PYTHON) return process.env.ANATOMIA_PYTHON;
  return process.platform === 'win32' ? 'python' : 'python3';
}

function startBackend(dataDir: string): Promise<RunningBackend> {
  return new Promise((resolve, reject) => {
    const serverScript = path.resolve(process.cwd(), 'python_backend', 'server.py');
    const proc = spawn(
      resolvePythonExecutable(),
      [serverScript, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    let stderr = '';
    let settled = false;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill();
        reject(new Error(`Timed out waiting for backend startup. stderr=${stderr}`));
      }
    }, 15000);

    proc.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf-8');
      const match = text.match(/ANATOMIA_SERVER_READY port=(\d+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timeout);
        const baseUrl = `http://127.0.0.1:${match[1]}`;
        resolve({
          proc,
          baseUrl,
          stop: () =>
            new Promise<void>((done) => {
              if (proc.exitCode !== null || proc.killed) {
                done();
                return;
              }
              proc.once('exit', () => done());
              proc.kill();
              setTimeout(() => {
                if (proc.exitCode === null) proc.kill('SIGKILL');
                done();
              }, 3000);
            }),
        });
      }
    });

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });

    proc.once('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        reject(new Error(`Backend exited early (code=${code}). stderr=${stderr}`));
      }
    });
  });
}

async function generateRaw(baseUrl: string, modelId: string): Promise<RawGenerateModelResponse> {
  const res = await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resolution: 'low', includeBody: true }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as RawGenerateModelResponse;
}

function hashRawModel(raw: RawGenerateModelResponse): string {
  const h = crypto.createHash('sha256');
  const comps = raw.components ?? {};
  for (const cid of Object.keys(comps).sort()) {
    const meshes = comps[cid].meshes ?? {};
    for (const mname of Object.keys(meshes).sort()) {
      h.update(`${cid}:${mname}`);
      h.update(meshes[mname].positions);
      h.update(meshes[mname].indices);
    }
  }
  return h.digest('hex');
}

function hashDecodedMesh(mesh: {
  components: Record<string, { meshes: Record<string, { getAttribute: (n: string) => { array: ArrayLike<number> } | undefined }> }>;
}): string {
  const h = crypto.createHash('sha256');
  for (const cid of Object.keys(mesh.components).sort()) {
    const meshes = mesh.components[cid].meshes;
    for (const mname of Object.keys(meshes).sort()) {
      h.update(`${cid}:${mname}`);
      const pos = meshes[mname].getAttribute('position');
      if (pos) {
        const f32 = new Float32Array(pos.array);
        h.update(Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength));
      }
    }
  }
  return h.digest('hex');
}

test('ANAT-224E.2B Live Configuration Preview, Discard, Transactional Save, Cold Restart, and Packaged Invariance E2E', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-cfg-'));
  let backend: RunningBackend | null = null;
  const originalFetch = globalThis.fetch;

  const installFetchProxy = (baseUrl: string) => {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/')) {
        return originalFetch(`${baseUrl}${input}`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;
  };

  try {
    backend = await startBackend(tmpDataDir);
    installFetchProxy(backend.baseUrl);

    // 1. Capture packaged human baseline geometry hash
    const humanBaselineHash = hashRawModel(await generateRaw(backend.baseUrl, 'human'));

    // 2. Create draft from human
    const created = await createModelDraft('human', 'E2E Config Draft');
    const draftModelId = created.modelId;

    const detail0 = await fetchModelDetail(draftModelId);
    assert.ok(detail0.configurationSchema?.editable);
    assert.ok(detail0.modelRevision);
    assert.ok(detail0.geometryConfigRevision);

    const savedHash0 = hashRawModel(await generateRaw(backend.baseUrl, draftModelId));
    assert.equal(savedHash0, humanBaselineHash);

    // 3. Preview headSculpt coefficient change without saving
    const preview1 = await previewDraftConfiguration(draftModelId, {
      expectedModelRevision: detail0.modelRevision!,
      changes: {
        anatomy: {
          headSculpt: {
            eyeHalfWRatio: 1.45,
            adamsAppleDepth: 0.18,
          },
        },
      },
      requestSeq: 1,
    });
    assert.equal(preview1.readOnlyPreview, true);
    assert.equal(preview1.valid, true);
    assert.notEqual(
      preview1.candidateGeometryConfigRevision,
      preview1.baseGeometryConfigRevision
    );

    // Confirm preview geometry differs from baseline saved geometry
    const baselinePreview = await previewDraftConfiguration(draftModelId, {
      expectedModelRevision: detail0.modelRevision!,
      changes: {},
      requestSeq: 2,
    });
    assert.notEqual(hashDecodedMesh(preview1.mesh), hashDecodedMesh(baselinePreview.mesh));
    preview1.mesh.dispose();
    baselinePreview.mesh.dispose();

    // 4. Discard: confirm saved model revisions and generated geometry are completely untouched
    const detailAfterDiscard = await fetchModelDetail(draftModelId);
    assert.equal(detailAfterDiscard.modelRevision, detail0.modelRevision);
    assert.equal(detailAfterDiscard.geometryConfigRevision, detail0.geometryConfigRevision);
    assert.equal(hashRawModel(await generateRaw(backend.baseUrl, draftModelId)), savedHash0);

    // 5. Reject topology count edit (400 read_only_field) & packaged edit (403 read_only_model)
    await assert.rejects(
      () =>
        updateDraftConfiguration(draftModelId, {
          expectedModelRevision: detail0.modelRevision!,
          changes: { anatomy: { eyebrows: { strandCount: 80 } } },
        }),
      (err: unknown) =>
        err instanceof ConfigurationPreviewApiError &&
        err.status === 400 &&
        err.code === 'read_only_field'
    );

    const humanDetail = await fetchModelDetail('human');
    await assert.rejects(
      () =>
        updateDraftConfiguration('human', {
          expectedModelRevision: humanDetail.modelRevision!,
          changes: { anatomy: { headSculpt: { eyeHalfWRatio: 1.3 } } },
        }),
      (err: unknown) =>
        err instanceof ConfigurationPreviewApiError &&
        err.status === 403 &&
        err.code === 'read_only_model'
    );

    // 6. Preview again and save transactionally
    const preview2 = await previewDraftConfiguration(draftModelId, {
      expectedModelRevision: detail0.modelRevision!,
      changes: {
        anatomy: {
          headSculpt: { eyeHalfWRatio: 1.45, adamsAppleDepth: 0.18 },
          bodySculpt: { deltoidGain: 0.16 },
        },
      },
      requestSeq: 3,
    });
    preview2.mesh.dispose();

    const saved = await updateDraftConfiguration(draftModelId, {
      expectedModelRevision: detail0.modelRevision!,
      changes: {
        anatomy: {
          headSculpt: { eyeHalfWRatio: 1.45, adamsAppleDepth: 0.18 },
          bodySculpt: { deltoidGain: 0.16 },
        },
      },
    });
    assert.equal(saved.noOp, false);
    assert.notEqual(saved.modelRevision, detail0.modelRevision);
    assert.notEqual(saved.geometryConfigRevision, detail0.geometryConfigRevision);

    // Stale revision fails with 409 revision_conflict
    await assert.rejects(
      () =>
        updateDraftConfiguration(draftModelId, {
          expectedModelRevision: detail0.modelRevision!,
          changes: { anatomy: { headSculpt: { eyeHalfWRatio: 1.1 } } },
        }),
      (err: unknown) =>
        err instanceof ConfigurationPreviewApiError &&
        err.status === 409 &&
        err.code === 'revision_conflict' &&
        err.currentModelRevision === saved.modelRevision &&
        err.currentGeometryConfigRevision === saved.geometryConfigRevision
    );

    const savedHash1 = hashRawModel(await generateRaw(backend.baseUrl, draftModelId));
    assert.notEqual(savedHash1, savedHash0);

    // 7. Cold backend restart: verify persisted values, revisions, and geometry survive restart
    await backend.stop();
    backend = await startBackend(tmpDataDir);
    installFetchProxy(backend.baseUrl);

    const coldDetail = await fetchModelDetail(draftModelId);
    assert.equal(coldDetail.modelRevision, saved.modelRevision);
    assert.equal(coldDetail.geometryConfigRevision, saved.geometryConfigRevision);
    const hsSec = coldDetail.configurationSchema?.sections.find(
      (s) => s.id === 'anatomy.headSculpt'
    );
    const eyeField = hsSec?.fields.find((f) => f.key === 'eyeHalfWRatio');
    assert.equal(eyeField?.value, 1.45);
    assert.equal(hashRawModel(await generateRaw(backend.baseUrl, draftModelId)), savedHash1);

    // 8. Verify packaged human model remains completely unchanged
    const humanAfterHash = hashRawModel(await generateRaw(backend.baseUrl, 'human'));
    assert.equal(humanAfterHash, humanBaselineHash);
  } finally {
    globalThis.fetch = originalFetch;
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});
