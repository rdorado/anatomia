import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT_DIR = process.cwd();

function startTestBackend(dataDir: string): Promise<{ proc: ChildProcess; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(ROOT_DIR, 'python_backend', 'server.py');
    const modelsDir = path.join(ROOT_DIR, 'data', 'models');
    const pythonCmd = process.env.ANATOMIA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

    const proc = spawn(
      pythonCmd,
      ['-u', scriptPath, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir, '--models-dir', modelsDir],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
      }
    );

    let buf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill('SIGTERM');
        reject(new Error('Timed out waiting for Python backend startup.'));
      }
    }, 15000);

    proc.stdout?.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const match = /^ANATOMIA_SERVER_READY\s+port=(\d+)\s*$/.exec(line.trim());
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ proc, baseUrl: `http://127.0.0.1:${match[1]}` });
        }
      }
    });

    proc.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    proc.on('exit', (code, signal) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Python backend exited early (code=${code}, signal=${signal}).`));
      }
    });
  });
}

describe('End-to-end backend lifecycle smoke test', () => {
  it('starts backend, loads model, generates mesh, saves/reloads preset, exports OBJ, and cleans up', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-'));
    let proc: ChildProcess | null = null;

    try {
      const started = await startTestBackend(tmpDir);
      proc = started.proc;
      const { baseUrl } = started;

      // 1. Health & model discovery
      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as { status: string; models: string[] };
      assert.equal(health.status, 'ok');
      assert.ok(health.models.includes('human'));

      const detailRes = await fetch(`${baseUrl}/api/models/human`);
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as { modelId: string; parameters: unknown[]; presets: unknown[] };
      assert.equal(detail.modelId, 'human');
      assert.equal(detail.parameters.length, 78);
      assert.ok(detail.presets.length >= 6);

      // 2. Modify params & generate full character mesh
      const values = { gender: 0.55, noseBridge: 0.45, earPoint: 0.6, waistWidth: -0.2 };
      const genRes = await fetch(`${baseUrl}/api/models/human/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ values, resolution: 'low', includeBody: true }),
      });
      assert.equal(genRes.status, 200);
      const gen = (await genRes.json()) as {
        vertexCount: number;
        triangleCount: number;
        head: { bust: { positions: string; indices: string; vertexCount: number } };
        body?: { torso: { positions: string } };
      };
      assert.ok(gen.vertexCount > 0);
      assert.ok(gen.triangleCount > 0);
      assert.ok(gen.body?.torso.positions.length);
      const posBytes = Buffer.from(gen.head.bust.positions, 'base64');
      assert.equal(posBytes.byteLength, gen.head.bust.vertexCount * 3 * 4);

      // 3. Save custom preset & verify reload
      const createRes = await fetch(`${baseUrl}/api/models/human/presets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Smoke E2E Hero', values }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { preset: { id: string; values: Record<string, number> } };
      const presetId = created.preset.id;
      assert.equal(created.preset.values.earPoint, 0.6);

      const listRes = await fetch(`${baseUrl}/api/models/human/presets`);
      assert.equal(listRes.status, 200);
      const list = (await listRes.json()) as { presets: Array<{ id: string }> };
      assert.ok(list.presets.some((p) => p.id === presetId));

      // 4. Export OBJ + MTL
      const exportRes = await fetch(`${baseUrl}/api/models/human/export/obj`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          values,
          resolution: 'low',
          includeBody: true,
          includeEars: true,
          includeEyes: true,
          includeBrows: true,
          includeLashes: true,
          includeMtl: true,
          filename: 'smoke-e2e.obj',
        }),
      });
      assert.equal(exportRes.status, 200);
      const exported = (await exportRes.json()) as {
        filename: string;
        mtlFilename: string;
        objContent: string;
        mtlContent: string;
        vertexCount: number;
      };
      assert.equal(exported.filename, 'smoke-e2e.obj');
      assert.equal(exported.mtlFilename, 'smoke-e2e.mtl');
      assert.match(exported.objContent, /^o Head_Neck$/m);
      assert.match(exported.objContent, /^o Torso$/m);
      assert.match(exported.mtlContent, /^newmtl Skin_Sculpt$/m);
      assert.ok(exported.vertexCount > 0);

      // 5. Delete preset
      const delRes = await fetch(`${baseUrl}/api/models/human/presets/${presetId}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      const del = (await delRes.json()) as { deleted: boolean };
      assert.equal(del.deleted, true);

      // 6. Verify preset file written cleanly without leftover temp file
      assert.equal(fs.existsSync(path.join(tmpDir, 'presets.tmp')), false);
      assert.equal(fs.existsSync(path.join(tmpDir, 'presets.json')), true);
    } finally {
      if (proc && !proc.killed) {
        proc.kill('SIGTERM');
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
