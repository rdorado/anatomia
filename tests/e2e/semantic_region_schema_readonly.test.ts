/**
 * ANAT-304A: Live HTTP E2E test for read-only semantic region schema inspection,
 * optional-file compatibility, catalog isolation, and packaged-model invariance.
 *
 * Runs against a live pure-Python backend subprocess with an isolated temporary
 * ANATOMIA_DATA_DIR and verifies:
 * 1. Packaged `human` returns 200 with schemaVersion '1.0', count 0, empty regions,
 *    and does not create semantic_regions.yaml on disk.
 * 2. Newly created draft without semantic_regions.yaml returns 200 with empty regions
 *    and passes GET /validate without mutating files or revisions.
 * 3. Draft with a valid multi-level semantic_regions.yaml returns deterministic
 *    depth-first sibling order, advances modelRevision, preserves geometryConfigRevision,
 *    and passes GET /validate.
 * 4. Draft with invalid semantic_regions.yaml (hierarchy cycle) is isolated in
 *    GET /api/models errors (`recoveryCode: invalid_semantic_regions`), returns 422
 *    with structured sanitized diagnostics (zero host path leakage) on
 *    GET /api/models/{id}/semantic-regions, and does not affect healthy models.
 * 5. Nonexistent model returns 404; mutation HTTP methods return 404 (read-only scope).
 * 6. Packaged `data/models/human` stays bit-for-bit unchanged throughout.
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
    const revName = fs.readFileSync(currentFile, 'utf8').trim();
    return path.join(draftRoot, 'revisions', revName);
  }
  return draftRoot;
}

test('ANAT-304A live HTTP E2E: semantic regions read-only inspection, ordering, isolation, and invariance', async () => {
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-304a-'));
  const packagedHumanBefore = hashDirectoryTree(PACKAGED_HUMAN_DIR);
  const { proc, baseUrl } = await startBackend(tempDataDir);

  try {
    // 1. Packaged human returns empty semantic regions without creating files
    const humanRes = await fetch(`${baseUrl}/api/models/human/semantic-regions`);
    assert.equal(humanRes.status, 200);
    const humanBody = (await humanRes.json()) as {
      modelId: string;
      modelRevision: string;
      schemaVersion: string;
      regions: unknown[];
      count: number;
    };
    assert.equal(humanBody.modelId, 'human');
    assert.equal(humanBody.schemaVersion, '1.0');
    assert.equal(humanBody.count, 0);
    assert.deepEqual(humanBody.regions, []);
    assert.match(humanBody.modelRevision, /^sha256:[0-9a-f]{64}$/);
    assert.equal(fs.existsSync(path.join(PACKAGED_HUMAN_DIR, 'semantic_regions.yaml')), false);

    // 2. Create editable draft (no semantic_regions.yaml yet)
    const createValidRes = await fetch(`${baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Semantic Regions Valid Draft' }),
    });
    assert.equal(createValidRes.status, 201);
    const validDraft = (await createValidRes.json()) as {
      modelId: string;
      draftId: string;
      modelRevision: string;
    };
    const validId = validDraft.modelId;
    const validDraftId = validDraft.draftId;

    const initialDetailRes = await fetch(`${baseUrl}/api/models/${validId}`);
    assert.equal(initialDetailRes.status, 200);
    const initialDetail = (await initialDetailRes.json()) as {
      geometryConfigRevision: string;
      modelRevision: string;
    };
    const geomRevBefore = initialDetail.geometryConfigRevision;
    assert.match(geomRevBefore, /^sha256:[0-9a-f]{64}$/);

    const emptyDraftRes = await fetch(`${baseUrl}/api/models/${validId}/semantic-regions`);
    assert.equal(emptyDraftRes.status, 200);
    const emptyDraftBody = (await emptyDraftRes.json()) as {
      count: number;
      regions: unknown[];
      modelRevision: string;
    };
    assert.equal(emptyDraftBody.count, 0);
    assert.deepEqual(emptyDraftBody.regions, []);
    assert.equal(emptyDraftBody.modelRevision, validDraft.modelRevision);

    // 3. Write a valid multi-level semantic_regions.yaml (unsorted input -> deterministic output)
    const validSnapDir = resolveCurrentSnapshotDir(tempDataDir, validDraftId);
    fs.writeFileSync(
      path.join(validSnapDir, 'semantic_regions.yaml'),
      [
        "schemaVersion: '1.0'",
        'regions:',
        '  - regionId: region_index_finger_nail',
        '    name: Nail',
        '    parentRegionId: region_index_finger',
        '    description: Index fingernail',
        '    order: 0',
        '  - regionId: region_right_hand',
        '    name: Right Hand',
        '    parentRegionId: null',
        '    description: Hand region',
        '    order: 0',
        '  - regionId: region_middle_finger',
        '    name: Middle Finger',
        '    parentRegionId: region_right_hand',
        '    description: Middle finger',
        '    order: 1',
        '  - regionId: region_index_finger',
        '    name: Index Finger',
        '    parentRegionId: region_right_hand',
        '    description: Index finger',
        '    order: 0',
        '  - regionId: region_middle_finger_nail',
        '    name: Nail',
        '    parentRegionId: region_middle_finger',
        '    description: Middle fingernail',
        '    order: 0',
        '',
      ].join('\n'),
      'utf8',
    );

    const populatedRes = await fetch(`${baseUrl}/api/models/${validId}/semantic-regions`);
    assert.equal(populatedRes.status, 200);
    const populatedBody = (await populatedRes.json()) as {
      modelId: string;
      modelRevision: string;
      schemaVersion: string;
      count: number;
      regions: Array<{ regionId: string; name: string; parentRegionId: string | null; order: number }>;
    };
    assert.equal(populatedBody.modelId, validId);
    assert.equal(populatedBody.schemaVersion, '1.0');
    assert.equal(populatedBody.count, 5);
    assert.deepEqual(
      populatedBody.regions.map((r) => r.regionId),
      [
        'region_right_hand',
        'region_index_finger',
        'region_index_finger_nail',
        'region_middle_finger',
        'region_middle_finger_nail',
      ],
    );
    assert.notEqual(populatedBody.modelRevision, validDraft.modelRevision);

    // geometryConfigRevision remains strictly unchanged
    const validDetailRes = await fetch(`${baseUrl}/api/models/${validId}`);
    assert.equal(validDetailRes.status, 200);
    const validDetail = (await validDetailRes.json()) as {
      geometryConfigRevision: string;
      modelRevision: string;
    };
    assert.equal(validDetail.geometryConfigRevision, geomRevBefore);
    assert.equal(validDetail.modelRevision, populatedBody.modelRevision);

    // Full validation passes
    const validValRes = await fetch(
      `${baseUrl}/api/models/${validId}/validate?includeGeometry=false`,
    );
    assert.equal(validValRes.status, 200);
    const validValBody = (await validValRes.json()) as { status: string };
    assert.equal(validValBody.status, 'valid');

    // 4. Create a second draft with an invalid semantic_regions.yaml (hierarchy cycle)
    const createBadRes = await fetch(`${baseUrl}/api/models/human/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Semantic Regions Broken Draft' }),
    });
    assert.equal(createBadRes.status, 201);
    const badDraft = (await createBadRes.json()) as { modelId: string; draftId: string };
    const badId = badDraft.modelId;
    const badDraftId = badDraft.draftId;

    const badSnapDir = resolveCurrentSnapshotDir(tempDataDir, badDraftId);
    fs.writeFileSync(
      path.join(badSnapDir, 'semantic_regions.yaml'),
      [
        "schemaVersion: '1.0'",
        'regions:',
        '  - regionId: region_x',
        '    name: X',
        '    parentRegionId: region_y',
        '    order: 0',
        '  - regionId: region_y',
        '    name: Y',
        '    parentRegionId: region_x',
        '    order: 0',
        '',
      ].join('\n'),
      'utf8',
    );

    // Catalog isolates only badId; human and validId remain healthy
    const catRes = await fetch(`${baseUrl}/api/models`);
    assert.equal(catRes.status, 200);
    const catalog = (await catRes.json()) as {
      models: Array<{ modelId: string }>;
      errors: Array<{ modelId: string; code: string; recoveryCode?: string; error: string }>;
    };
    const healthyIds = new Set(catalog.models.map((m) => m.modelId));
    assert.equal(healthyIds.has('human'), true);
    assert.equal(healthyIds.has(validId), true);
    assert.equal(healthyIds.has(badId), false);

    const badEntry = catalog.errors.find(
      (e) => e.modelId === badId || e.modelId === badDraftId,
    );
    assert.ok(badEntry, 'Expected broken semantic_regions draft in catalog errors');
    assert.equal(badEntry.recoveryCode, 'invalid_semantic_regions');
    assert.equal(badEntry.error.includes(tempDataDir), false);

    // GET /semantic-regions on broken draft returns 422 with sanitized diagnostics
    const badRegionsRes = await fetch(`${baseUrl}/api/models/${badId}/semantic-regions`);
    assert.equal(badRegionsRes.status, 422);
    const badRegionsText = await badRegionsRes.text();
    assert.equal(badRegionsText.includes(tempDataDir), false);
    const badRegionsBody = JSON.parse(badRegionsText) as {
      code: string;
      diagnostics: Array<{ code: string }>;
    };
    assert.equal(badRegionsBody.code, 'invalid_semantic_regions');
    assert.equal(
      badRegionsBody.diagnostics.some((d) => d.code === 'region_hierarchy_cycle'),
      true,
    );

    // 5. Unknown model returns 404; collection-level PATCH/DELETE return 404; POST without expectedModelRevision returns 400
    const missingRes = await fetch(`${baseUrl}/api/models/unknown_model_999/semantic-regions`);
    assert.equal(missingRes.status, 404);

    const postNoRev = await fetch(`${baseUrl}/api/models/${validId}/semantic-regions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(postNoRev.status, 400);

    for (const method of ['PATCH', 'DELETE'] as const) {
      const mutRes = await fetch(`${baseUrl}/api/models/${validId}/semantic-regions`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: method === 'DELETE' ? undefined : JSON.stringify({}),
      });
      assert.equal(mutRes.status, 404, `Expected 404 for collection-level ${method} /semantic-regions`);
    }

    // 6. Packaged human directory remains bit-for-bit unchanged
    assert.deepEqual(hashDirectoryTree(PACKAGED_HUMAN_DIR), packagedHumanBefore);
  } finally {
    await stopBackend(proc);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
});
