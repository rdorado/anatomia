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

function hashAssembly(raw: any): string {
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

test('ANAT-226A: Complete 20-step Developer Mode authoring lifecycle, cross-editor revision safety, validation, reopen & cold restart E2E', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-anat226a-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  let backend: StartedBackend | null = null;
  try {
    backend = await startBackend(dataDir);
    const { baseUrl } = backend;

    // Step 1: Discover packaged human in model catalog & record baseline
    const cat0 = await (await fetch(`${baseUrl}/api/models`)).json();
    const humanSummary0 = cat0.models.find((m: any) => m.modelId === 'human');
    assert.ok(humanSummary0, 'Packaged human must be discoverable in catalog');
    assert.equal(humanSummary0.origin, 'packaged');

    const humanGen0 = await (
      await fetch(`${baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    const humanHash0 = hashAssembly(humanGen0);

    // Step 2: Create an editable draft
    const createRes = await fetch(`${baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ANAT 226A Full Lifecycle' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const modelId: string = created.modelId;
    const draftId: string = created.draftId;

    // Step 3 & 4: Select draft, inspect component structure and preview geometry
    const det0 = await (await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}`)).json();
    assert.equal(det0.origin, 'user-defined');
    assert.equal(det0.status, 'draft');
    const compInfo = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/components`)
    ).json();
    assert.deepEqual(
      compInfo.components.map((c: any) => c.id),
      ['head', 'body']
    );

    const headOnlyGen = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', components: ['head'] }),
      })
    ).json();
    assert.deepEqual(Object.keys(headOnlyGen.components), ['head']);

    const fullGen0 = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    const baseGeometryHash = hashAssembly(fullGen0);

    // Step 5: Edit draft metadata (geometryConfigRevision & warm geometry cache preserved)
    const metaRes = await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/metadata`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: det0.manifestRevision,
        name: 'ANAT 226A Lifecycle Edited',
        description: 'Connected Phase 2.2 integration draft',
        tags: ['phase22', 'integration'],
      }),
    });
    assert.equal(metaRes.status, 200);
    const afterMeta = await metaRes.json();
    assert.equal(afterMeta.geometryConfigRevision, det0.geometryConfigRevision);

    // Step 6: Create and edit an unbound parameter
    const createParamRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/parameters`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: afterMeta.modelRevision,
          parameter: {
            id: 'anat226CustomFloat',
            type: 'float',
            label: 'ANAT 226 Custom Float',
            description: 'Initial unbound custom parameter',
            category: 'identity',
            group: 'face',
            order: 120,
            default: 0.25,
            min: 0.0,
            max: 1.0,
            step: 0.05,
          },
        }),
      }
    );
    assert.equal(createParamRes.status, 201);
    const afterCreateParam = await createParamRes.json();
    assert.equal(afterCreateParam.bindingStatus, 'unbound');

    const editParamRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/parameters/anat226CustomFloat`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: afterCreateParam.modelRevision,
          changes: {
            label: 'ANAT 226 Updated Float',
            default: 0.45,
          },
        }),
      }
    );
    assert.equal(editParamRes.status, 200);
    const afterEditParam = await editParamRes.json();
    assert.equal(afterEditParam.parameter.default, 0.45);

    // Steps 7, 8, 9, 10 & 11: Combined coefficient + expression + profile preview differs from committed geometry
    const combinedPatch = {
      anatomy: {
        headSculpt: { eyeHalfWRatio: 1.19 },
        derivedHeadMetrics: {
          nose_width: '0.063 + noseWidth * 0.024 + eyeSize * 0.004',
        },
      },
      profiles: {
        head: { stations: { '4': { rx: 0.80 } } },
      },
    };
    const previewRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/configuration/preview`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: afterEditParam.modelRevision,
          changes: combinedPatch,
          requestSeq: 42,
        }),
      }
    );
    assert.equal(previewRes.status, 200);
    const previewData = await previewRes.json();
    assert.equal(previewData.valid, true);
    assert.equal(previewData.requestSeq, 42);
    assert.notEqual(hashAssembly(previewData.preview), baseGeometryHash);

    // Step 12: Discard preview -> committed geometry restored bit-for-bit without disk writes
    const genAfterDiscard = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    assert.equal(hashAssembly(genAfterDiscard), baseGeometryHash);

    // Cross-editor safety (A3): structural/topology edits rejected without modifying committed state
    const badStructRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/configuration`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: afterEditParam.modelRevision,
          changes: {
            anatomy: { eyebrows: { strandCount: 99 } },
          },
        }),
      }
    );
    assert.equal(badStructRes.status, 400);
    const badStructBody = await badStructRes.json();
    assert.equal(badStructBody.code, 'read_only_field');

    // Step 13: Reapply valid combined edits and save atomically
    const saveCfgRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/configuration`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: afterEditParam.modelRevision,
          changes: combinedPatch,
        }),
      }
    );
    assert.equal(saveCfgRes.status, 200);
    const savedCfg = await saveCfgRes.json();
    assert.equal(savedCfg.noOp, false);
    assert.notEqual(savedCfg.modelRevision, afterEditParam.modelRevision);
    assert.notEqual(savedCfg.geometryConfigRevision, det0.geometryConfigRevision);

    // Cross-editor 409 check (A3): stale expression editor save against old revision returns 409 + latest schema
    const staleCrossEditorRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/configuration`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: afterEditParam.modelRevision,
          changes: {
            anatomy: { derivedHeadMetrics: { nose_width: '0.060 + noseWidth * 0.020' } },
          },
        }),
      }
    );
    assert.equal(staleCrossEditorRes.status, 409);
    const staleBody = await staleCrossEditorRes.json();
    assert.equal(staleBody.code, 'revision_conflict');
    assert.equal(staleBody.currentModelRevision, savedCfg.modelRevision);
    assert.ok(staleBody.currentConfigurationSchema);

    // Step 14 & 15: Validate complete draft (valid + deterministic + non-publishing readiness)
    const val1 = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/validate`)
    ).json();
    const val2 = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/validate`)
    ).json();
    assert.deepEqual(val1, val2);
    assert.equal(val1.status, 'valid');
    assert.equal(val1.readiness.readyToSave, true);
    assert.equal(val1.readiness.publishingEvaluated, false);

    // Also confirm valid_with_warnings on mild neckScale drift without breaking other committed edits
    const warnSaveRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/configuration`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: savedCfg.modelRevision,
          changes: {
            profiles: { body: { torso: { stations: { '0': { neckScale: 0.72 } } } } },
          },
        }),
      }
    );
    assert.equal(warnSaveRes.status, 200);
    const warnSaved = await warnSaveRes.json();
    assert.equal(warnSaved.validation.status, 'valid_with_warnings');
    assert.equal(warnSaved.validation.readiness.saveStatus, 'ready_with_warnings');

    const valWarn = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/validate`)
    ).json();
    assert.equal(valWarn.status, 'valid_with_warnings');
    assert.ok(valWarn.warnings.some((w: any) => w.code === 'neck_seam_radius_drift'));

    const committedGenBeforeRestart = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    const committedHash = hashAssembly(committedGenBeforeRestart);
    assert.notEqual(committedHash, baseGeometryHash);

    // Steps 16, 17, 18: Close & reopen from authoritative CURRENT (live catalog + detail)
    const reopenDet1 = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}`)
    ).json();
    assert.equal(reopenDet1.modelRevision, warnSaved.modelRevision);
    assert.equal(reopenDet1.name, 'ANAT 226A Lifecycle Edited');
    assert.deepEqual(reopenDet1.tags, ['phase22', 'integration']);

    // Step 19: Restart backend and reopen again
    await backend.stop();
    backend = await startBackend(dataDir);
    const baseUrl2 = backend.baseUrl;

    const reopenDet2 = await (
      await fetch(`${baseUrl2}/api/models/${encodeURIComponent(modelId)}`)
    ).json();
    assert.equal(reopenDet2.modelRevision, warnSaved.modelRevision);
    assert.equal(reopenDet2.geometryConfigRevision, warnSaved.geometryConfigRevision);
    assert.equal(reopenDet2.name, 'ANAT 226A Lifecycle Edited');
    assert.equal(reopenDet2.description, 'Connected Phase 2.2 integration draft');
    assert.deepEqual(reopenDet2.tags, ['phase22', 'integration']);
    const customParam = reopenDet2.parameters.find((p: any) => p.id === 'anat226CustomFloat');
    assert.equal(customParam?.label, 'ANAT 226 Updated Float');
    assert.equal(customParam?.default, 0.45);
    assert.equal(customParam?.bindingStatus, 'unbound');

    const secMap = Object.fromEntries(
      reopenDet2.configurationSchema.sections.map((s: any) => [s.id, s])
    );
    assert.equal(
      secMap['anatomy.headSculpt'].fields.find((f: any) => f.key === 'eyeHalfWRatio')?.value,
      1.19
    );
    assert.equal(
      secMap['anatomy.derivedHeadMetrics'].fields.find((f: any) => f.key === 'nose_width')?.value,
      '0.063 + noseWidth * 0.024 + eyeSize * 0.004'
    );
    assert.equal(
      secMap['profiles.head'].fields.find((f: any) => f.stationIndex === 4 && f.key === 'rx')?.value,
      0.8
    );
    assert.equal(
      secMap['profiles.body.torso'].fields.find(
        (f: any) => f.stationIndex === 0 && f.key === 'neckScale'
      )?.value,
      0.72
    );

    const reopenGen2 = await (
      await fetch(`${baseUrl2}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    assert.equal(hashAssembly(reopenGen2), committedHash);

    // Step 20: Confirm packaged human remains bit-for-bit unchanged
    const humanDetAfter = await (await fetch(`${baseUrl2}/api/models/human`)).json();
    assert.equal(humanDetAfter.modelRevision, humanSummary0.modelRevision);
    assert.equal(humanDetAfter.geometryConfigRevision, humanSummary0.geometryConfigRevision);
    const humanGenAfter = await (
      await fetch(`${baseUrl2}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    assert.equal(hashAssembly(humanGenAfter), humanHash0);

    // Confirm exactly one active snapshot directory exists for this draft (no orphaned staging)
    const revDir = path.join(dataDir, 'models', 'drafts', draftId, 'revisions');
    const entries = fs.readdirSync(revDir);
    assert.equal(entries.length, 1);
    assert.ok(!entries[0].startsWith('.staging'));
  } finally {
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
