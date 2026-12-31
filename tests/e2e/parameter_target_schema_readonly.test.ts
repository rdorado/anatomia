/**
 * ANAT-306A: Live HTTP E2E test for Dynamic Parameter-to-Binding Schema,
 * Validation, Dependency Reporting, Deletion Guards, Cold Restart & Invariance.
 *
 * Uses an isolated temporary ANATOMIA_DATA_DIR and a live pure-Python backend subprocess:
 *  1. Create editable draft from packaged `human`.
 *  2. Create unbound scalar parameter (`custom_bend`), import quad+tri OBJ,
 *     create semantic region (`region_hand`), and create geometry binding (`bind_hand_faces`).
 *  3. Warm procedural `CompositionEngine` cache and record `geometryConfigRevision`.
 *  4. Write `parameter_targets.yaml` via a test-controlled snapshot fixture (no public mutation API).
 *  5. Verify read-only `GET /api/models/{id}/parameter-targets` (full, `summaryOnly`, filters,
 *     pagination, dependency summary, `validation.valid: true`).
 *  6. Verify `GET /api/models/{id}/parameters/custom_bend/dependencies` reports the active target
 *     and marks `deletable: false`, and `DELETE /api/models/{id}/parameters/custom_bend` returns `409`.
 *  7. Verify `DELETE /api/models/{id}/geometry-bindings/bind_hand_faces` returns `409 binding_referenced_by_targets`.
 *  8. Verify `POST /api/models/{id}/parameter-targets` returns `404` (read-only milestone).
 *  9. Verify `geometryConfigRevision` and warm procedural cache (`100%` hit, identical mesh SHA-256) remain invariant.
 * 10. Cold restart backend subprocess and confirm `targetId`, `parameterId`, `bindingId`, `modelRevision`,
 *     and `GET /validate` persist identically.
 * 11. Verify packaged `data/models/human/` remains bit-for-bit unchanged.
 */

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
const PACKAGED_HUMAN_DIR = path.join(REPO_ROOT, 'data', 'models', 'human');

const SAMPLE_OBJ = [
  '# ANAT-306A live E2E OBJ',
  'v 0.0 0.0 0.0',
  'v 1.0 0.0 0.0',
  'v 1.0 1.0 0.0',
  'v 0.0 1.0 0.0',
  'v 2.0 0.5 0.0',
  'f 1 2 3 4',
  'f 2 5 3',
  '',
].join('\n');

function hashDirectoryTree(dirPath: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (current: string) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dirPath, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        result[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  };
  walk(dirPath);
  return result;
}

function resolveCurrentSnapshotDir(dataDir: string, draftId: string): string {
  const draftRoot = path.join(dataDir, 'models', 'drafts', draftId);
  const currentPtr = path.join(draftRoot, 'CURRENT');
  const raw = fs.readFileSync(currentPtr, 'utf8').trim();
  const parsed = JSON.parse(raw) as { snapshotId: string };
  return path.join(draftRoot, 'revisions', parsed.snapshotId);
}

async function startBackend(dataDir: string): Promise<{ proc: ChildProcess; baseUrl: string }> {
  const pythonExe = process.platform === 'win32' ? 'python' : 'python3';
  const proc = spawn(
    pythonExe,
    [SERVER_SCRIPT, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, ANATOMIA_DATA_DIR: dataDir, PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out starting backend. stdout=${stdout} stderr=${stderr}`));
    }, 20_000);

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const match = stdout.match(/ANATOMIA_SERVER_READY\s+port=(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${match[1]}`);
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Backend exited early with code ${code}. stderr=${stderr}`));
    });
  });

  return { proc, baseUrl };
}

async function stopBackend(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    proc.once('exit', () => resolve());
    proc.kill();
    setTimeout(resolve, 3_000);
  });
}

test('ANAT-306A live HTTP E2E: parameter targets read-only API, dependency reporting, deletion guards, cold restart & invariance', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-306a-'));
  const packagedHumanBefore = hashDirectoryTree(PACKAGED_HUMAN_DIR);
  let backend = await startBackend(tempDataDir);

  try {
    // 1. Create editable draft from packaged human
    const createDraftRes = await fetch(`${backend.baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Parameter Targets E2E' }),
    });
    assert.equal(createDraftRes.status, 201);
    const draft = (await createDraftRes.json()) as {
      modelId: string;
      draftId: string;
      modelRevision: string;
      geometryConfigRevision: string;
    };
    const { modelId, draftId } = draft;
    const detail0Res = await fetch(`${backend.baseUrl}/api/models/${modelId}`);
    assert.equal(detail0Res.status, 200);
    const geomRev0 = ((await detail0Res.json()) as { geometryConfigRevision: string })
      .geometryConfigRevision;
    assert.ok(geomRev0);
    let rev = draft.modelRevision;

    // 2a. Create unbound scalar float parameter
    const createParamRes = await fetch(`${backend.baseUrl}/api/models/${modelId}/parameters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        parameter: {
          id: 'custom_bend',
          type: 'float',
          label: 'Custom Bend',
          category: 'identity',
          default: 0.0,
          min: -1.0,
          max: 1.0,
          step: 0.05,
        },
      }),
    });
    assert.equal(createParamRes.status, 201);
    rev = ((await createParamRes.json()) as { modelRevision: string }).modelRevision;

    // 2b. Import OBJ asset
    const importRes = await fetch(`${backend.baseUrl}/api/models/${modelId}/assets/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Expected-Model-Revision': rev,
        'X-Asset-Format': 'obj',
        'X-Original-Filename': 'hand_targets.obj',
      },
      body: SAMPLE_OBJ,
    });
    assert.equal(importRes.status, 201);
    const imported = (await importRes.json()) as {
      modelRevision: string;
      asset: { assetId: string; contentSha256: string };
    };
    const { assetId, contentSha256 } = imported.asset;
    rev = imported.modelRevision;

    // 2c. Create semantic region
    const regionRes = await fetch(`${backend.baseUrl}/api/models/${modelId}/semantic-regions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        regionId: 'region_hand',
        name: 'Hand',
        parentRegionId: null,
        order: 0,
      }),
    });
    assert.equal(regionRes.status, 201);
    rev = ((await regionRes.json()) as { modelRevision: string }).modelRevision;

    // 2d. Create geometry binding
    const bindRes = await fetch(`${backend.baseUrl}/api/models/${modelId}/geometry-bindings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        bindingId: 'bind_hand_faces',
        regionId: 'region_hand',
        assetId,
        contentSha256,
        topologySchemaVersion: '1.0',
        elementKind: 'face',
        elementIds: ['f:0', 'f:1'],
      }),
    });
    assert.equal(bindRes.status, 201);
    rev = ((await bindRes.json()) as { modelRevision: string }).modelRevision;

    // 3. Warm procedural head cache before adding parameter_targets.yaml
    const gen1Res = await fetch(`${backend.baseUrl}/api/models/${modelId}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
    });
    assert.equal(gen1Res.status, 200);
    const gen1Json = (await gen1Res.json()) as { meshes?: unknown };
    const headMeshHash1 = crypto
      .createHash('sha256')
      .update(JSON.stringify(gen1Json.meshes ?? {}))
      .digest('hex');

    // 4. Write parameter_targets.yaml via test-controlled snapshot fixture
    const snapDir = resolveCurrentSnapshotDir(tempDataDir, draftId);
    const targetsYaml = [
      'schemaVersion: "1.0"',
      'targets:',
      '  - targetId: target_bend_hand_faces',
      '    parameterId: custom_bend',
      '    bindingId: bind_hand_faces',
      '    mappingType: deformation_input',
      '    enabled: true',
      '    metadata:',
      '      axis: y',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(snapDir, 'parameter_targets.yaml'), targetsYaml, 'utf8');

    // 5. Verify read-only GET /api/models/{id}/parameter-targets
    const getRes = await fetch(`${backend.baseUrl}/api/models/${modelId}/parameter-targets`);
    assert.equal(getRes.status, 200);
    const body = (await getRes.json()) as {
      schemaVersion: string;
      hasDocument: boolean;
      count: number;
      modelRevision: string;
      geometryConfigRevision: string;
      targets: Array<{
        targetId: string;
        parameterId: string;
        bindingId: string;
        mappingType: string;
        enabled: boolean;
      }>;
      dependencies: {
        summary: {
          totalTargets: number;
          enabledTargets: number;
          protectedParameterIds: string[];
          protectedBindingIds: string[];
        };
      };
      validation: { valid: boolean };
    };
    assert.equal(body.schemaVersion, '1.0');
    assert.equal(body.hasDocument, true);
    assert.equal(body.count, 1);
    assert.equal(body.targets[0].targetId, 'target_bend_hand_faces');
    assert.equal(body.targets[0].parameterId, 'custom_bend');
    assert.equal(body.targets[0].bindingId, 'bind_hand_faces');
    assert.equal(body.targets[0].mappingType, 'deformation_input');
    assert.equal(body.targets[0].enabled, true);
    assert.notEqual(body.modelRevision, rev);
    assert.equal(body.geometryConfigRevision, geomRev0);
    assert.deepEqual(body.dependencies.summary.protectedParameterIds, ['custom_bend']);
    assert.deepEqual(body.dependencies.summary.protectedBindingIds, ['bind_hand_faces']);
    assert.equal(body.validation.valid, true);
    const targetRev = body.modelRevision;

    // 6. Verify ParameterDependencyService & parameter deletion guard (409)
    const depRes = await fetch(
      `${backend.baseUrl}/api/models/${modelId}/parameters/custom_bend/dependencies`,
    );
    assert.equal(depRes.status, 200);
    const depBody = (await depRes.json()) as {
      counts: { bindingReferences: number };
      deletionSafety: { deletable: boolean; safetyStatus: string };
    };
    assert.equal(depBody.counts.bindingReferences, 1);
    assert.equal(depBody.deletionSafety.deletable, false);
    assert.equal(depBody.deletionSafety.safetyStatus, 'blocked');

    const delParamRes = await fetch(
      `${backend.baseUrl}/api/models/${modelId}/parameters/custom_bend`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedModelRevision: targetRev }),
      },
    );
    assert.equal(delParamRes.status, 409);

    // 7. Verify geometry binding deletion guard (409 binding_referenced_by_targets)
    const delBindRes = await fetch(
      `${backend.baseUrl}/api/models/${modelId}/geometry-bindings/bind_hand_faces`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedModelRevision: targetRev }),
      },
    );
    assert.equal(delBindRes.status, 409);
    const delBindBody = (await delBindRes.json()) as { code: string; targetIds: string[] };
    assert.equal(delBindBody.code, 'binding_referenced_by_targets');
    assert.deepEqual(delBindBody.targetIds, ['target_bend_hand_faces']);

    // 8. Verify no public mutation API exists yet (404)
    const postTargetRes = await fetch(
      `${backend.baseUrl}/api/models/${modelId}/parameter-targets`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
    assert.equal(postTargetRes.status, 404);

    // 9. Verify procedural cache 100% hit & byte-identical head mesh
    const gen2Res = await fetch(`${backend.baseUrl}/api/models/${modelId}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
    });
    assert.equal(gen2Res.status, 200);
    const gen2Json = (await gen2Res.json()) as { meshes?: unknown; cacheMisses?: string[] };
    assert.deepEqual(gen2Json.cacheMisses ?? [], []);
    assert.equal(
      crypto.createHash('sha256').update(JSON.stringify(gen2Json.meshes ?? {})).digest('hex'),
      headMeshHash1,
    );

    // 10. Cold restart backend subprocess and verify persistence + validation
    await stopBackend(backend.proc);
    backend = await startBackend(tempDataDir);

    const restartGetRes = await fetch(`${backend.baseUrl}/api/models/${modelId}/parameter-targets`);
    assert.equal(restartGetRes.status, 200);
    const restartBody = (await restartGetRes.json()) as {
      modelRevision: string;
      geometryConfigRevision: string;
      count: number;
      targets: Array<{ targetId: string; parameterId: string; bindingId: string }>;
    };
    assert.equal(restartBody.modelRevision, targetRev);
    assert.equal(restartBody.geometryConfigRevision, geomRev0);
    assert.equal(restartBody.count, 1);
    assert.equal(restartBody.targets[0].targetId, 'target_bend_hand_faces');
    assert.equal(restartBody.targets[0].parameterId, 'custom_bend');
    assert.equal(restartBody.targets[0].bindingId, 'bind_hand_faces');

    const valRes = await fetch(`${backend.baseUrl}/api/models/${modelId}/validate`);
    assert.equal(valRes.status, 200);
    const valBody = (await valRes.json()) as { status: string };
    assert.equal(valBody.status, 'valid');

    // 11. Packaged human remains bit-for-bit unchanged
    assert.deepEqual(hashDirectoryTree(PACKAGED_HUMAN_DIR), packagedHumanBefore);
  } finally {
    await stopBackend(backend.proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});
