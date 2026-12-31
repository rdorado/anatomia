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
  fetchParameterDependencies,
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

test('ANAT-224E.3B Live Derived Metric Expression Preview, Discard, Save, Dependency Sync, Cold Restart, and Packaged Invariance E2E', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-expr-'));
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

    const humanBaselineHash = hashRawModel(await generateRaw(backend.baseUrl, 'human'));

    // 1. Clone human draft
    const created = await createModelDraft('human', 'E2E Expression Draft');
    const draftId = created.modelId;

    const detail0 = await fetchModelDetail(draftId);
    assert.ok(detail0.modelRevision);
    assert.ok(detail0.geometryConfigRevision);
    const exprSec = detail0.configurationSchema?.sections.find(
      (s) => s.id === 'anatomy.derivedHeadMetrics'
    );
    assert.ok(exprSec?.editable);
    assert.equal(exprSec?.kind, 'expressions');

    const savedHash0 = hashRawModel(await generateRaw(backend.baseUrl, draftId));
    assert.equal(savedHash0, humanBaselineHash);

    // Confirm `browThickness` has 0 expression references initially
    const depBefore = await fetchParameterDependencies(draftId, 'browThickness');
    assert.equal(depBefore.counts.referencingExpressions, 0);

    const editedFormula = '(0.425 + browHeight * 0.045 + browThickness * 0.020) * head_sy';
    const changes = {
      anatomy: {
        derivedHeadMetrics: {
          brow_y: editedFormula,
          nose_width: '0.075 + gender * 0.01 + noseWidth * 0.022',
        },
      },
    };

    // 2. Preview expression edit without saving
    const previewChanged = await previewDraftConfiguration(draftId, {
      expectedModelRevision: detail0.modelRevision!,
      changes,
      requestSeq: 1,
    });
    const previewBaseline = await previewDraftConfiguration(draftId, {
      expectedModelRevision: detail0.modelRevision!,
      changes: {},
      requestSeq: 2,
    });
    assert.equal(previewChanged.readOnlyPreview, true);
    assert.equal(previewChanged.valid, true);
    assert.notEqual(
      hashDecodedMesh(previewChanged.mesh),
      hashDecodedMesh(previewBaseline.mesh)
    );
    previewChanged.mesh.dispose();
    previewBaseline.mesh.dispose();

    // 3. Discard: saved model revisions & geometry completely unchanged
    const detailAfterDiscard = await fetchModelDetail(draftId);
    assert.equal(detailAfterDiscard.modelRevision, detail0.modelRevision);
    assert.equal(detailAfterDiscard.geometryConfigRevision, detail0.geometryConfigRevision);
    assert.equal(hashRawModel(await generateRaw(backend.baseUrl, draftId)), savedHash0);

    // 4. Reject invalid expression (boundary division by zero) -> 400
    await assert.rejects(
      () =>
        updateDraftConfiguration(draftId, {
          expectedModelRevision: detail0.modelRevision!,
          changes: {
            anatomy: {
              derivedHeadMetrics: { nose_width: '0.06 / (noseWidth + 1.0)' },
            },
          },
        }),
      (err: unknown) =>
        err instanceof ConfigurationPreviewApiError &&
        err.status === 400 &&
        err.code === 'expression_validation_failed'
    );

    // 5. Preview and save transactionally
    const previewBeforeSave = await previewDraftConfiguration(draftId, {
      expectedModelRevision: detail0.modelRevision!,
      changes,
      requestSeq: 3,
    });
    previewBeforeSave.mesh.dispose();

    const saved = await updateDraftConfiguration(draftId, {
      expectedModelRevision: detail0.modelRevision!,
      changes,
    });
    assert.equal(saved.noOp, false);
    assert.notEqual(saved.modelRevision, detail0.modelRevision);
    assert.notEqual(saved.geometryConfigRevision, detail0.geometryConfigRevision);

    const savedHash1 = hashRawModel(await generateRaw(backend.baseUrl, draftId));
    assert.notEqual(savedHash1, savedHash0);

    // 6. Verify dependency analysis immediately reflects the new direct & transitive expression references
    const depAfter = await fetchParameterDependencies(draftId, 'browThickness');
    assert.equal(depAfter.counts.directExpressions, 1);
    assert.ok(depAfter.counts.transitiveExpressions >= 4);
    assert.equal(depAfter.bindingStatus, 'bound');
    assert.equal(depAfter.deletionSafety.safetyStatus, 'blocked');

    // 7. Cold backend restart: confirm formula, revisions, dependencies, and geometry persist
    await backend.stop();
    backend = await startBackend(tmpDataDir);
    installFetchProxy(backend.baseUrl);

    const coldDetail = await fetchModelDetail(draftId);
    assert.equal(coldDetail.modelRevision, saved.modelRevision);
    assert.equal(coldDetail.geometryConfigRevision, saved.geometryConfigRevision);
    const coldHeadSec = coldDetail.configurationSchema?.sections.find(
      (s) => s.id === 'anatomy.derivedHeadMetrics'
    );
    const coldBrowY = coldHeadSec?.fields.find((f) => f.key === 'brow_y');
    assert.equal(coldBrowY?.value, editedFormula);
    assert.ok(coldBrowY?.referencedParameters?.includes('browThickness'));
    assert.equal(hashRawModel(await generateRaw(backend.baseUrl, draftId)), savedHash1);

    // 8. Confirm packaged human model remains unchanged
    assert.equal(hashRawModel(await generateRaw(backend.baseUrl, 'human')), humanBaselineHash);
  } finally {
    globalThis.fetch = originalFetch;
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});
