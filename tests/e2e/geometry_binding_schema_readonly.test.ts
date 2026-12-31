/**
 * ANAT-305A: Live HTTP E2E test for geometry binding schema, validation,
 * dependency reporting, catalog isolation, cold restart, and packaged invariance.
 *
 * Uses an isolated temporary ANATOMIA_DATA_DIR and stages `geometry_bindings.yaml`
 * strictly as a test-controlled snapshot fixture (zero public mutation APIs).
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

// 5 vertices (v:0..4), 6 canonical edges (e:0..5), 2 source faces (f:0 quad, f:1 tri)
const QUAD_AND_TRI_OBJ = [
  '# Quad + triangle for ANAT-305A E2E',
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

async function startBackend(dataDir: string): Promise<{ proc: ChildProcess; baseUrl: string }> {
  const pythonExe = process.platform === 'win32' ? 'python' : 'python3';
  const proc = spawn(
    pythonExe,
    [SERVER_SCRIPT, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ANATOMIA_DATA_DIR: dataDir,
        PYTHONUNBUFFERED: '1',
      },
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

function resolveCurrentSnapshotDir(dataDir: string, draftId: string): string {
  const draftRoot = path.join(dataDir, 'models', 'drafts', draftId);
  const currentFile = path.join(draftRoot, 'CURRENT');
  if (fs.existsSync(currentFile)) {
    const raw = fs.readFileSync(currentFile, 'utf8').trim();
    const snapId = raw.startsWith('{') ? (JSON.parse(raw) as { snapshotId: string }).snapshotId : raw;
    return path.join(draftRoot, 'revisions', snapId);
  }
  return draftRoot;
}

test('ANAT-305A live HTTP E2E: geometry bindings read-only inspection, validation, isolation, and cold restart', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-305a-'));
  const packagedHumanBefore = hashDirectoryTree(PACKAGED_HUMAN_DIR);
  let backend = await startBackend(tempDataDir);

  try {
    const baseUrl = backend.baseUrl;

    // 1. Packaged human returns empty bindings without creating geometry_bindings.yaml
    const humanRes = await fetch(`${baseUrl}/api/models/human/geometry-bindings`);
    assert.equal(humanRes.status, 200);
    const humanBody = (await humanRes.json()) as {
      modelId: string;
      schemaVersion: string;
      hasDocument: boolean;
      bindings: unknown[];
      count: number;
      modelRevision: string;
    };
    assert.equal(humanBody.modelId, 'human');
    assert.equal(humanBody.schemaVersion, '1.0');
    assert.equal(humanBody.hasDocument, false);
    assert.deepEqual(humanBody.bindings, []);
    assert.equal(humanBody.count, 0);
    assert.equal(fs.existsSync(path.join(PACKAGED_HUMAN_DIR, 'geometry_bindings.yaml')), false);

    // Packaged human is strictly read-only on POST (403 model_not_editable); collection PATCH/DELETE return 404
    const postMut = await fetch(`${baseUrl}/api/models/human/geometry-bindings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(postMut.status, 403);
    const patchCol = await fetch(`${baseUrl}/api/models/human/geometry-bindings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(patchCol.status, 404);

    // 2. Clone human into editable draft
    const createRes = await fetch(`${baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Geometry Bindings E2E Draft' }),
    });
    assert.equal(createRes.status, 201);
    const draft = (await createRes.json()) as {
      modelId: string;
      draftId: string;
      modelRevision: string;
    };
    const modelId = draft.modelId;
    const draftId = draft.draftId;
    let rev = draft.modelRevision;

    const initialDetailRes = await fetch(`${baseUrl}/api/models/${modelId}`);
    assert.equal(initialDetailRes.status, 200);
    const initialDetail = (await initialDetailRes.json()) as {
      geometryConfigRevision: string;
    };
    const initialGeomRev = initialDetail.geometryConfigRevision;
    assert.match(initialGeomRev, /^sha256:[0-9a-f]{64}$/);

    // 3. Import valid OBJ asset
    const impRes = await fetch(`${baseUrl}/api/models/${modelId}/assets/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Expected-Model-Revision': rev,
        'X-Asset-Format': 'obj',
        'X-Original-Filename': 'hand_patch.obj',
      },
      body: Buffer.from(QUAD_AND_TRI_OBJ, 'utf8'),
    });
    assert.equal(impRes.status, 201);
    const impBody = (await impRes.json()) as {
      modelRevision: string;
      asset: { assetId: string; contentSha256: string };
    };
    rev = impBody.modelRevision;
    const assetId = impBody.asset.assetId;
    const contentSha256 = impBody.asset.contentSha256;

    // 4. Create semantic regions
    const reg1Res = await fetch(`${baseUrl}/api/models/${modelId}/semantic-regions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        regionId: 'region_right_hand',
        name: 'Right Hand',
        parentRegionId: null,
        description: 'Hand region',
        order: 0,
      }),
    });
    assert.equal(reg1Res.status, 201);
    rev = ((await reg1Res.json()) as { modelRevision: string }).modelRevision;

    const reg2Res = await fetch(`${baseUrl}/api/models/${modelId}/semantic-regions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedModelRevision: rev,
        regionId: 'region_index_finger',
        name: 'Index Finger',
        parentRegionId: 'region_right_hand',
        description: 'Finger region',
        order: 0,
      }),
    });
    assert.equal(reg2Res.status, 201);
    const preBindingRev = ((await reg2Res.json()) as { modelRevision: string }).modelRevision;

    // Warm procedural head mesh cache prior to staging geometry_bindings.yaml
    const gen1Res = await fetch(`${baseUrl}/api/models/${modelId}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
    });
    assert.equal(gen1Res.status, 200);

    // 5. Stage valid geometry_bindings.yaml directly into the test draft snapshot
    const snapDir = resolveCurrentSnapshotDir(tempDataDir, draftId);
    const validBindingsYaml = [
      'schemaVersion: "1.0"',
      'bindings:',
      '  - bindingId: bind_hand_vertices',
      '    regionId: region_right_hand',
      `    assetId: ${assetId}`,
      `    contentSha256: ${contentSha256}`,
      '    topologySchemaVersion: "1.0"',
      '    elementKind: vertex',
      '    elementIds:',
      '      - v:4',
      '      - v:0',
      '      - v:2',
      '  - bindingId: bind_hand_edges',
      '    regionId: region_right_hand',
      `    assetId: ${assetId}`,
      `    contentSha256: ${contentSha256}`,
      '    topologySchemaVersion: "1.0"',
      '    elementKind: edge',
      '    elementIds:',
      '      - e:0',
      '      - e:5',
      '  - bindingId: bind_finger_faces',
      '    regionId: region_index_finger',
      `    assetId: ${assetId}`,
      `    contentSha256: ${contentSha256}`,
      '    topologySchemaVersion: "1.0"',
      '    elementKind: face',
      '    elementIds:',
      '      - f:0',
      '      - f:1',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(snapDir, 'geometry_bindings.yaml'), validBindingsYaml, 'utf8');

    // 6. Inspect bindings & dependencies via GET /api/models/{id}/geometry-bindings
    const getRes = await fetch(`${baseUrl}/api/models/${modelId}/geometry-bindings`);
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as {
      modelId: string;
      modelRevision: string;
      geometryConfigRevision: string;
      schemaVersion: string;
      hasDocument: boolean;
      count: number;
      totalCount: number;
      bindings: Array<{
        bindingId: string;
        regionId: string;
        assetId: string;
        contentSha256: string;
        topologySchemaVersion: string;
        elementKind: string;
        elementIds: string[];
        elementCount: number;
      }>;
      dependencies: {
        summary: {
          totalBindings: number;
          totalElementReferences: number;
          boundRegionCount: number;
          boundAssetCount: number;
        };
        byRegion: Record<string, { bindingIds: string[]; deletable: boolean }>;
        byAsset: Record<string, { bindingIds: string[]; regionIds: string[]; deletable: boolean }>;
      };
    };

    assert.equal(getBody.schemaVersion, '1.0');
    assert.equal(getBody.hasDocument, true);
    assert.equal(getBody.count, 3);
    assert.equal(getBody.totalCount, 3);
    assert.notEqual(getBody.modelRevision, preBindingRev);
    assert.equal(getBody.geometryConfigRevision, initialGeomRev);

    const byBindingId = new Map(getBody.bindings.map((b) => [b.bindingId, b]));
    assert.deepEqual(byBindingId.get('bind_hand_vertices')?.elementIds, ['v:0', 'v:2', 'v:4']);
    assert.deepEqual(byBindingId.get('bind_hand_edges')?.elementIds, ['e:0', 'e:5']);
    assert.deepEqual(byBindingId.get('bind_finger_faces')?.elementIds, ['f:0', 'f:1']);

    assert.equal(getBody.dependencies.summary.totalBindings, 3);
    assert.equal(getBody.dependencies.summary.totalElementReferences, 7);
    assert.equal(getBody.dependencies.summary.boundRegionCount, 2);
    assert.equal(getBody.dependencies.summary.boundAssetCount, 1);
    assert.equal(getBody.dependencies.byRegion.region_index_finger.deletable, false);
    assert.equal(getBody.dependencies.byAsset[assetId].deletable, false);

    // Summary-only & filtered query
    const sumRes = await fetch(
      `${baseUrl}/api/models/${modelId}/geometry-bindings?summaryOnly=true&regionId=region_right_hand`,
    );
    assert.equal(sumRes.status, 200);
    const sumBody = (await sumRes.json()) as { count: number; bindings: Array<Record<string, unknown>> };
    assert.equal(sumBody.count, 2);
    assert.equal('elementIds' in sumBody.bindings[0], false);

    // Bound region deletion blocked with 409 region_referenced_by_bindings
    const delBoundRes = await fetch(
      `${baseUrl}/api/models/${modelId}/semantic-regions/region_index_finger`,
      {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedModelRevision: getBody.modelRevision }),
      },
    );
    assert.equal(delBoundRes.status, 409);
    const delBoundBody = (await delBoundRes.json()) as { code: string; bindingIds: string[] };
    assert.equal(delBoundBody.code, 'region_referenced_by_bindings');
    assert.deepEqual(delBoundBody.bindingIds, ['bind_finger_faces']);

    // Procedural generation remains 100% cache-hit
    const gen2Res = await fetch(`${baseUrl}/api/models/${modelId}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolution: 'low', components: ['head'], values: {} }),
    });
    assert.equal(gen2Res.status, 200);
    const gen2Body = (await gen2Res.json()) as { cacheHits?: string[]; cacheMisses?: string[] };
    assert.deepEqual(gen2Body.cacheMisses ?? [], []);

    // Complete validation passes
    const valRes = await fetch(`${baseUrl}/api/models/${modelId}/validate?includeGeometry=false`);
    assert.equal(valRes.status, 200);
    const valBody = (await valRes.json()) as { status: string };
    assert.equal(valBody.status, 'valid');

    // 7. Create a second draft with invalid binding reference -> 422 & catalog isolation
    const badCreateRes = await fetch(`${baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Broken Binding Draft' }),
    });
    assert.equal(badCreateRes.status, 201);
    const badDraft = (await badCreateRes.json()) as { modelId: string; draftId: string };
    const badSnapDir = resolveCurrentSnapshotDir(tempDataDir, badDraft.draftId);
    fs.writeFileSync(
      path.join(badSnapDir, 'geometry_bindings.yaml'),
      [
        'schemaVersion: "1.0"',
        'bindings:',
        '  - bindingId: bind_dangling',
        '    regionId: region_missing',
        `    assetId: ${assetId}`,
        `    contentSha256: ${contentSha256}`,
        '    topologySchemaVersion: "1.0"',
        '    elementKind: face',
        '    elementIds:',
        '      - f:99',
        '',
      ].join('\n'),
      'utf8',
    );

    const badGetRes = await fetch(`${baseUrl}/api/models/${badDraft.modelId}/geometry-bindings`);
    assert.equal(badGetRes.status, 422);
    const badGetText = await badGetRes.text();
    assert.equal(badGetText.includes(tempDataDir), false);
    const badGetBody = JSON.parse(badGetText) as {
      code: string;
      diagnostics: Array<{ code: string }>;
    };
    assert.equal(badGetBody.code, 'invalid_geometry_bindings');
    assert.ok(badGetBody.diagnostics.some((d) => d.code === 'missing_region_reference'));
    assert.ok(badGetBody.diagnostics.some((d) => d.code === 'missing_asset_reference'));

    // Catalog isolates broken draft while keeping healthy bound draft & human
    const catRes = await fetch(`${baseUrl}/api/models`);
    assert.equal(catRes.status, 200);
    const catBody = (await catRes.json()) as {
      models: Array<{ modelId: string }>;
      errors: Array<{ modelId: string; recoveryCode?: string }>;
    };
    assert.ok(catBody.models.some((m) => m.modelId === 'human'));
    assert.ok(catBody.models.some((m) => m.modelId === modelId));
    assert.ok(
      catBody.errors.some(
        (e) => e.modelId === badDraft.draftId && e.recoveryCode === 'invalid_geometry_bindings',
      ),
    );

    // 8. Cold restart backend and verify stable binding identities & revision persist
    const savedRevision = getBody.modelRevision;
    await stopBackend(backend.proc);
    backend = await startBackend(tempDataDir);

    const afterRestartRes = await fetch(`${backend.baseUrl}/api/models/${modelId}/geometry-bindings`);
    assert.equal(afterRestartRes.status, 200);
    const afterRestartBody = (await afterRestartRes.json()) as {
      modelRevision: string;
      geometryConfigRevision: string;
      bindings: typeof getBody.bindings;
      dependencies: typeof getBody.dependencies;
    };
    assert.equal(afterRestartBody.modelRevision, savedRevision);
    assert.equal(afterRestartBody.geometryConfigRevision, initialGeomRev);
    assert.deepEqual(afterRestartBody.bindings, getBody.bindings);
    assert.deepEqual(afterRestartBody.dependencies, getBody.dependencies);

    // 9. Packaged data/models/human/ unchanged bit-for-bit
    const packagedHumanAfter = hashDirectoryTree(PACKAGED_HUMAN_DIR);
    assert.deepEqual(packagedHumanAfter, packagedHumanBefore);
  } finally {
    await stopBackend(backend.proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});
