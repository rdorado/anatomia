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
  fetchModelCatalog,
  fetchModelDetail,
  fetchParameterDependencies,
  previewDraftConfiguration,
  updateDraftConfiguration,
  updateDraftMetadata,
  updateDraftParameterLifecycle,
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
      h.update(meshes[mname].normals ?? '');
      h.update(meshes[mname].uvs ?? '');
      h.update(meshes[mname].colors ?? '');
      h.update(meshes[mname].indices);
    }
  }
  h.update(String(raw.groundY ?? ''));
  return h.digest('hex');
}

function hashDecodedMesh(mesh: {
  components: Record<
    string,
    { meshes: Record<string, { getAttribute: (n: string) => { array: ArrayLike<number> } | undefined }> }
  >;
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

test('ANAT-224E.5 Full Combined Coefficient + Expression + Profile Integration Workflow, Atomic Cross-File Commit, Cold Restart, Presets, Export, and Packaged Invariance E2E', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-224e5-'));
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

    // Capture packaged human baseline fingerprint
    const humanBaselineHash = hashRawModel(await generateRaw(backend.baseUrl, 'human'));

    // 1. Create a draft from packaged human
    const created = await createModelDraft('human', 'ANAT-224E.5 Combined Validation Draft');
    const draftId = created.modelId;
    const detail0 = await fetchModelDetail(draftId);
    assert.ok(detail0.modelRevision);
    assert.ok(detail0.geometryConfigRevision);

    const savedHash0 = hashRawModel(await generateRaw(backend.baseUrl, draftId));
    assert.equal(savedHash0, humanBaselineHash);

    // 2–4. Combined numeric coefficient + derived metric expression + profile station patch
    const combinedChanges = {
      anatomy: {
        headSculpt: {
          eyeHalfWRatio: 1.24,
          noseTipBulbBase: 0.072,
        },
        derivedHeadMetrics: {
          brow_y: '(0.425 + browHeight * 0.045 + browThickness * 0.018) * head_sy',
          nose_width: '0.068 + gender * 0.01 + noseWidth * 0.022',
        },
      },
      profiles: {
        head: {
          yOffset: 0.24,
          stations: {
            '4': { rx: 0.80, faceFlat: 0.20 },
          },
        },
        body: {
          torso: {
            chestRatio: 0.26,
            stations: {
              '3': { rxScale: 1.07 },
            },
          },
        },
      },
    };

    // 5–7. Preview combined candidate changes & verify geometry differs + Tier A/B/C diagnostics valid
    const previewCandidate = await previewDraftConfiguration(draftId, {
      expectedModelRevision: detail0.modelRevision!,
      changes: combinedChanges,
      requestSeq: 1,
    });
    const previewBaseline = await previewDraftConfiguration(draftId, {
      expectedModelRevision: detail0.modelRevision!,
      changes: {},
      requestSeq: 2,
    });
    assert.equal(previewCandidate.readOnlyPreview, true);
    assert.equal(previewCandidate.valid, true);
    assert.equal(previewCandidate.validation.valid, true);
    assert.equal(previewCandidate.validation.errors.length, 0);
    assert.notEqual(
      previewCandidate.baseGeometryConfigRevision,
      previewCandidate.candidateGeometryConfigRevision
    );
    assert.notEqual(
      hashDecodedMesh(previewCandidate.mesh),
      hashDecodedMesh(previewBaseline.mesh)
    );
    previewCandidate.mesh.dispose();
    previewBaseline.mesh.dispose();

    // 8. Discard: verify original saved revisions & geometry are completely untouched
    const detailAfterDiscard = await fetchModelDetail(draftId);
    assert.equal(detailAfterDiscard.modelRevision, detail0.modelRevision);
    assert.equal(detailAfterDiscard.geometryConfigRevision, detail0.geometryConfigRevision);
    assert.equal(hashRawModel(await generateRaw(backend.baseUrl, draftId)), savedHash0);

    // Verify invalid cross-file combination (valid anatomy + broken torso seam) rolls back atomically (422)
    await assert.rejects(
      () =>
        updateDraftConfiguration(draftId, {
          expectedModelRevision: detail0.modelRevision!,
          changes: {
            anatomy: { headSculpt: { eyeHalfWRatio: 1.24 } },
            profiles: { body: { torso: { stations: { '0': { neckScale: 0.42 } } } } },
          },
        }),
      (err: unknown) =>
        err instanceof ConfigurationPreviewApiError &&
        err.status === 422 &&
        err.code === 'geometry_validation_failed'
    );
    assert.equal((await fetchModelDetail(draftId)).modelRevision, detail0.modelRevision);

    // 9–11. Apply combined changes again & save transactionally
    const previewBeforeSave = await previewDraftConfiguration(draftId, {
      expectedModelRevision: detail0.modelRevision!,
      changes: combinedChanges,
      requestSeq: 3,
    });
    previewBeforeSave.mesh.dispose();

    const saved = await updateDraftConfiguration(draftId, {
      expectedModelRevision: detail0.modelRevision!,
      changes: combinedChanges,
    });
    assert.equal(saved.noOp, false);
    assert.notEqual(saved.modelRevision, detail0.modelRevision);
    assert.notEqual(saved.geometryConfigRevision, detail0.geometryConfigRevision);

    const savedHash1 = hashRawModel(await generateRaw(backend.baseUrl, draftId));
    assert.notEqual(savedHash1, savedHash0);

    // Verify ParameterDependencyService immediately reflects the new expression reference
    const dep = await fetchParameterDependencies(draftId, 'browThickness');
    assert.equal(dep.counts.directExpressions, 1);
    assert.ok(dep.counts.transitiveExpressions >= 4);
    assert.equal(dep.deletionSafety.safetyStatus, 'blocked');

    // Verify metadata-only & lifecycle-only edits preserve geometryConfigRevision
    const metaUpdated = await updateDraftMetadata(draftId, {
      name: 'ANAT-224E.5 Combined Validated',
      description: 'Post-config metadata update',
      tags: ['anat-224e5'],
      expectedRevision: saved.manifestRevision!,
    });
    assert.equal(metaUpdated.geometryConfigRevision, saved.geometryConfigRevision);

    const lifeUpdated = await updateDraftParameterLifecycle(draftId, 'noseWidth', {
      expectedModelRevision: metaUpdated.modelRevision!,
      changes: { deprecated: true, replacementParameter: 'noseLength' },
    });
    assert.equal(lifeUpdated.model.geometryConfigRevision, saved.geometryConfigRevision);

    // Live concurrent race on combined cross-file save -> 1x200 + 1x409 revision_conflict
    const [raceA, raceB] = await Promise.allSettled([
      updateDraftConfiguration(draftId, {
        expectedModelRevision: lifeUpdated.modelRevision,
        changes: {
          anatomy: { headSculpt: { eyeHalfWRatio: 1.25 } },
          profiles: { head: { stations: { '4': { rx: 0.81 } } } },
        },
      }),
      updateDraftConfiguration(draftId, {
        expectedModelRevision: lifeUpdated.modelRevision,
        changes: {
          anatomy: { headSculpt: { eyeHalfWRatio: 1.26 } },
          profiles: { head: { stations: { '4': { rx: 0.82 } } } },
        },
      }),
    ]);
    const fulfilled = [raceA, raceB].filter((r) => r.status === 'fulfilled');
    const rejected = [raceA, raceB].filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const raceErr = (rejected[0] as PromiseRejectedResult).reason;
    assert.ok(raceErr instanceof ConfigurationPreviewApiError);
    assert.equal(raceErr.status, 409);
    assert.equal(raceErr.code, 'revision_conflict');
    const winnerResp = (fulfilled[0] as PromiseFulfilledResult<typeof saved>).value;

    // Verify user preset & Wavefront OBJ/MTL export work cleanly on customized draft
    const presetRes = await fetch(`${backend.baseUrl}/api/models/${encodeURIComponent(draftId)}/presets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'E2E Combined Preset', subtitle: 'Valid', values: { gender: 0.2 } }),
    });
    assert.equal(presetRes.status, 201);

    const exportRes = await fetch(`${backend.baseUrl}/api/models/${encodeURIComponent(draftId)}/export/obj`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', includeBody: true, includeMtl: true }),
    });
    assert.equal(exportRes.status, 200);
    const exportJson = (await exportRes.json()) as { objContent: string; mtlContent: string };
    assert.match(exportJson.objContent, /o Head_Neck/);
    assert.match(exportJson.objContent, /o Torso/);
    assert.match(exportJson.mtlContent, /newmtl Skin_Sculpt/);

    const finalExpectedHash = hashRawModel(await generateRaw(backend.baseUrl, draftId));

    // Zero orphaned .staging-* directories left on disk
    const revsDir = path.join(tmpDataDir, 'models', 'drafts', created.draftId, 'revisions');
    if (fs.existsSync(revsDir)) {
      const orphaned = fs.readdirSync(revsDir).filter((n) => n.startsWith('.staging'));
      assert.deepEqual(orphaned, []);
    }

    // 12–14. Cold backend restart: reload draft and verify all combined changes persist
    await backend.stop();
    backend = await startBackend(tmpDataDir);
    installFetchProxy(backend.baseUrl);

    const catalog = await fetchModelCatalog();
    assert.ok(catalog.models.some((m) => m.modelId === draftId));
    assert.ok(catalog.models.some((m) => m.modelId === 'human'));

    const restarted = await fetchModelDetail(draftId);
    assert.equal(restarted.modelRevision, winnerResp.modelRevision);
    assert.equal(restarted.geometryConfigRevision, winnerResp.geometryConfigRevision);

    const headSculptSec = restarted.configurationSchema?.sections.find(
      (s) => s.id === 'anatomy.headSculpt'
    );
    const exprSec = restarted.configurationSchema?.sections.find(
      (s) => s.id === 'anatomy.derivedHeadMetrics'
    );
    const headProfSec = restarted.configurationSchema?.sections.find(
      (s) => s.id === 'profiles.head'
    );
    assert.ok(
      [1.25, 1.26].includes(
        Number(headSculptSec?.fields.find((f) => f.key === 'eyeHalfWRatio')?.value)
      )
    );
    assert.equal(
      exprSec?.fields.find((f) => f.key === 'brow_y')?.value,
      '(0.425 + browHeight * 0.045 + browThickness * 0.018) * head_sy'
    );
    assert.ok(
      [0.81, 0.82].includes(
        Number(headProfSec?.fields.find((f) => f.path === 'profiles.head.stations.4.rx')?.value)
      )
    );
    assert.equal(hashRawModel(await generateRaw(backend.baseUrl, draftId)), finalExpectedHash);

    // 15. Verify packaged human remains bit-for-bit unchanged
    assert.equal(hashRawModel(await generateRaw(backend.baseUrl, 'human')), humanBaselineHash);
  } finally {
    globalThis.fetch = originalFetch;
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});
