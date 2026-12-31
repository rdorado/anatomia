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
  const proc = spawn(pythonCmd, [SERVER_SCRIPT, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir], {
    cwd: REPO_ROOT,
    env: { ...process.env, ANATOMIA_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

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

test('ANAT-225 End-to-End Integration: Validate, Preview, Discard, Save, Close/Reopen, Restart, Presets/Export, Errors & Recovery Diagnostics', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-anat225-e2e-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  let backend: StartedBackend | null = null;
  try {
    backend = await startBackend(dataDir);
    const { baseUrl } = backend;

    // Record packaged human baseline fingerprint & revision
    const humanDetBefore = await (await fetch(`${baseUrl}/api/models/human`)).json();
    const humanGenBefore = await (
      await fetch(`${baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    const humanHashBefore = hashGen(humanGenBefore);

    // 1. Clone packaged human into primary draft + healthy sibling draft
    const createPrimaryRes = await fetch(`${baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ANAT 225 Primary' }),
    });
    assert.equal(createPrimaryRes.status, 201);
    const primary = await createPrimaryRes.json();
    const modelId: string = primary.modelId;
    const draftId: string = primary.draftId;

    const createSiblingRes = await fetch(`${baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ANAT 225 Sibling' }),
    });
    assert.equal(createSiblingRes.status, 201);
    const sibling = await createSiblingRes.json();

    // Baseline saved geometry
    const savedGenBefore = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    const savedHashBefore = hashGen(savedGenBefore);

    // 2 & 3. Validate clean draft + combined coefficient/expression/profile preview
    const valBeforeRes = await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/validate`);
    assert.equal(valBeforeRes.status, 200);
    const valBefore = await valBeforeRes.json();
    assert.equal(valBefore.status, 'valid');
    assert.equal(valBefore.readiness.readyToSave, true);
    assert.equal(valBefore.readiness.publishingEvaluated, false);

    const combinedChanges = {
      anatomy: {
        headSculpt: { eyeHalfWRatio: 1.18 },
        derivedHeadMetrics: { nose_width: '0.064 + noseWidth * 0.024 + eyeSize * 0.005' },
      },
      profiles: {
        head: { stations: { '4': { rx: 0.79 } } },
      },
    };

    const prevRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/configuration/preview`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: primary.modelRevision,
          changes: combinedChanges,
          requestSeq: 1,
        }),
      }
    );
    assert.equal(prevRes.status, 200);
    const prevBody = await prevRes.json();
    assert.equal(prevBody.valid, true);
    assert.notEqual(hashGen(prevBody.preview), savedHashBefore);

    // 4. Discard: saved geometry remains identical & warm-cached
    const afterDiscardGen = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    assert.equal(hashGen(afterDiscardGen), savedHashBefore);
    assert.deepEqual(afterDiscardGen.cacheMisses, []);

    // 5. Reapply and save atomically
    const saveRes = await fetch(
      `${baseUrl}/api/models/${encodeURIComponent(modelId)}/configuration`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedModelRevision: primary.modelRevision,
          changes: combinedChanges,
        }),
      }
    );
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assert.equal(saved.noOp, false);
    assert.notEqual(saved.modelRevision, primary.modelRevision);
    assert.equal(saved.validation.status, 'valid');
    assert.equal(saved.validation.readiness.readyToSave, true);
    assert.equal(saved.validation.readiness.publishingEvaluated, false);

    // Save a user preset referencing the edited draft
    const presetRes = await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/presets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ANAT 225 Preset', values: { noseWidth: 0.25 } }),
    });
    assert.equal(presetRes.status, 201);

    // 6. Close & Reopen (catalog + fresh detail + geometry hash)
    const savedGenAfter = await (
      await fetch(`${baseUrl}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    const committedHash = hashGen(savedGenAfter);
    assert.notEqual(committedHash, savedHashBefore);

    // 7. Cold backend restart and reopen
    await backend.stop();
    backend = await startBackend(dataDir);
    const baseUrl2 = backend.baseUrl;

    // 8. Verify persisted values, geometry, revisions, dependency report, presets, and OBJ/MTL export
    const reopenedDet = await (
      await fetch(`${baseUrl2}/api/models/${encodeURIComponent(modelId)}`)
    ).json();
    assert.equal(reopenedDet.modelRevision, saved.modelRevision);
    assert.equal(reopenedDet.geometryConfigRevision, saved.geometryConfigRevision);

    const sectionsById = Object.fromEntries(
      reopenedDet.configurationSchema.sections.map((s: any) => [s.id, s])
    );
    const eyeHalfField = sectionsById['anatomy.headSculpt'].fields.find(
      (f: any) => f.key === 'eyeHalfWRatio'
    );
    const noseExprField = sectionsById['anatomy.derivedHeadMetrics'].fields.find(
      (f: any) => f.key === 'nose_width'
    );
    const headSt4Rx = sectionsById['profiles.head'].fields.find(
      (f: any) => f.stationIndex === 4 && f.key === 'rx'
    );
    assert.equal(eyeHalfField.value, 1.18);
    assert.equal(noseExprField.value, '0.064 + noseWidth * 0.024 + eyeSize * 0.005');
    assert.equal(headSt4Rx.value, 0.79);

    const reopenedGen = await (
      await fetch(`${baseUrl2}/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true }),
      })
    ).json();
    assert.equal(hashGen(reopenedGen), committedHash);

    const depEyeSize = await (
      await fetch(`${baseUrl2}/api/models/${encodeURIComponent(modelId)}/parameters/eyeSize/dependencies`)
    ).json();
    assert.ok(
      depEyeSize.referencingExpressions.some((m: any) => m.metric === 'nose_width'),
      'Expected eyeSize dependency in derivedHeadMetrics.nose_width after restart'
    );

    const presetsAfter = await (
      await fetch(`${baseUrl2}/api/models/${encodeURIComponent(modelId)}/presets`)
    ).json();
    assert.ok(presetsAfter.presets.some((p: any) => p.name === 'ANAT 225 Preset'));

    const exportRes = await fetch(`${baseUrl2}/api/models/${encodeURIComponent(modelId)}/export/obj`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', includeBody: true, includeMtl: true }),
    });
    assert.equal(exportRes.status, 200);
    const exported = await exportRes.json();
    assert.match(exported.objContent, /o Head_Neck/);
    assert.match(exported.mtlContent, /newmtl Skin_Sculpt/);

    // 9. Exercise 400, 409, 422, warning commit, missing CURRENT, malformed YAML, and missing plugin
    // 400: reversed torso ratios
    const r400 = await fetch(`${baseUrl2}/api/models/${encodeURIComponent(modelId)}/configuration`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: saved.modelRevision,
        changes: { profiles: { body: { torso: { chestRatio: 0.7, ribsRatio: 0.3 } } } },
      }),
    });
    assert.equal(r400.status, 400);

    // 409: stale revision
    const r409 = await fetch(`${baseUrl2}/api/models/${encodeURIComponent(modelId)}/configuration`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: primary.modelRevision,
        changes: { anatomy: { headSculpt: { eyeHalfWRatio: 1.19 } } },
      }),
    });
    assert.equal(r409.status, 409);

    // 422: blocking neck seam error
    const r422 = await fetch(`${baseUrl2}/api/models/${encodeURIComponent(modelId)}/configuration`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: saved.modelRevision,
        changes: { profiles: { body: { torso: { neckAttachYOffset: -0.45 } } } },
      }),
    });
    assert.equal(r422.status, 422);

    // Missing CURRENT on primary draft (non-destructive) -> catalog & validate report missing_current_pointer
    const primaryRoot = path.join(dataDir, 'models', 'drafts', draftId);
    const currentPath = path.join(primaryRoot, 'CURRENT');
    const savedCurrent = fs.readFileSync(currentPath, 'utf8');
    fs.unlinkSync(currentPath);

    const catBroken = await (await fetch(`${baseUrl2}/api/models`)).json();
    assert.ok(catBroken.models.some((m: any) => m.modelId === 'human'));
    assert.ok(catBroken.models.some((m: any) => m.modelId === sibling.modelId));
    const missingErr = catBroken.errors.find((e: any) => e.modelId === draftId);
    assert.equal(missingErr?.recoveryCode, 'missing_current_pointer');

    const valMissing = await (
      await fetch(`${baseUrl2}/api/models/${encodeURIComponent(draftId)}/validate`)
    ).json();
    assert.equal(valMissing.status, 'invalid');
    assert.equal(valMissing.recovery.autoRepaired, false);
    assert.equal(fs.existsSync(currentPath), false);

    // External repair restores primary cleanly
    fs.writeFileSync(currentPath, savedCurrent, 'utf8');
    const valRestored = await (
      await fetch(`${baseUrl2}/api/models/${encodeURIComponent(draftId)}/validate`)
    ).json();
    assert.equal(valRestored.status, 'valid');

    // Malformed YAML & missing plugin drafts isolated from healthy drafts
    const badYamlDir = path.join(dataDir, 'models', 'drafts', 'draft_bad_yaml_225');
    fs.mkdirSync(badYamlDir, { recursive: true });
    fs.writeFileSync(path.join(badYamlDir, 'manifest.yaml'), "schema_version: '1.0'\n\tbad: 1\n", 'utf8');

    const badPlugRes = await fetch(`${baseUrl2}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ANAT 225 Missing Plugin' }),
    });
    const badPlug = await badPlugRes.json();
    const badPlugManifestPath = path.join(dataDir, 'models', 'drafts', badPlug.draftId, 'manifest.yaml');
    fs.writeFileSync(
      badPlugManifestPath,
      fs.readFileSync(badPlugManifestPath, 'utf8').replace('plugin: human', 'plugin: nonexistent_family_225'),
      'utf8'
    );

    const catCorrupt = await (await fetch(`${baseUrl2}/api/models`)).json();
    assert.equal(
      catCorrupt.errors.find((e: any) => e.modelId === 'draft_bad_yaml_225')?.recoveryCode,
      'malformed_yaml'
    );
    assert.equal(
      catCorrupt.errors.find((e: any) => e.modelId === badPlug.draftId)?.code,
      'plugin_unavailable'
    );

    // 10. Packaged human and healthy sibling remain completely untouched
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

    const siblingDetAfter = await (
      await fetch(`${baseUrl2}/api/models/${encodeURIComponent(sibling.modelId)}`)
    ).json();
    assert.equal(siblingDetAfter.modelRevision, sibling.modelRevision);
  } finally {
    if (backend) {
      await backend.stop();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
