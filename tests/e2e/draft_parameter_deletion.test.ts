import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DraftParameterApiError,
  createDraftParameter,
  createModelDraft,
  deleteDraftParameter,
  fetchModelDetail,
  fetchParameterDependencies,
  generateModelMesh,
} from '../../src/api/backendClient';
import {
  buildCreateDraftParameterPayload,
  buildDeleteDraftParameterPayload,
  createInitialNewParameterFormValues,
  doesParameterSchemaChangeAffectPreview,
  isParameterDeletionBlockedError,
  isParameterRevisionConflictError,
} from '../../src/workspaces/developer/draftParameters';

const ROOT_DIR = process.cwd();

function startIsolatedBackend(
  dataDir: string
): Promise<{ proc: ChildProcess; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const scriptPath = path.join(ROOT_DIR, 'python_backend', 'server.py');
    const pythonCmd =
      process.env.ANATOMIA_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

    const proc = spawn(
      pythonCmd,
      ['-u', scriptPath, '--host', '127.0.0.1', '--port', '0', '--data-dir', dataDir],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1' },
      }
    );

    let stdoutBuf = '';
    let stderrBuf = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill('SIGTERM');
        reject(new Error(`Timed out waiting for Python backend startup. stderr:\n${stderrBuf}`));
      }
    }, 15000);

    proc.stdout?.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const match = /^ANATOMIA_SERVER_READY\s+port=(\d+)\s*$/.exec(line.trim());
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ proc, baseUrl: `http://127.0.0.1:${match[1]}` });
        }
      }
    });

    proc.stderr?.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    proc.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Backend exited prematurely (code=${code}). stderr:\n${stderrBuf}`));
      }
    });
  });
}

function stopBackend(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.killed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve();
    }, 4000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    proc.kill('SIGTERM');
  });
}

function hashRawGeneratePayload(payload: Record<string, unknown>): string {
  const hash = crypto.createHash('sha256');
  const head = payload.head as Record<string, unknown> | null | undefined;
  const body = payload.body as Record<string, unknown> | null | undefined;
  const headMeshes = [
    'bust',
    'leftEar',
    'rightEar',
    'leftBrow',
    'rightBrow',
    'leftLash',
    'rightLash',
  ];
  const bodyMeshes = ['torso', 'leftArm', 'rightArm', 'leftLeg', 'rightLeg'];

  for (const key of headMeshes) {
    const mesh = head?.[key] as Record<string, unknown> | undefined;
    hash.update(`head.${key}:`);
    hash.update(String(mesh?.positions ?? ''));
    hash.update('|');
    hash.update(String(mesh?.normals ?? ''));
    hash.update('|');
    hash.update(String(mesh?.indices ?? ''));
  }
  hash.update(
    `eyes:${JSON.stringify(head?.leftEye ?? null)}|${JSON.stringify(head?.rightEye ?? null)}`
  );

  for (const key of bodyMeshes) {
    const mesh = body?.[key] as Record<string, unknown> | undefined;
    hash.update(`body.${key}:`);
    hash.update(String(mesh?.positions ?? ''));
    hash.update('|');
    hash.update(String(mesh?.normals ?? ''));
    hash.update('|');
    hash.update(String(mesh?.indices ?? ''));
  }
  hash.update(`groundY:${String(payload.groundY ?? '')}`);
  return hash.digest('hex');
}

describe('ANAT-224D.2 Live Safe Parameter Deletion E2E Integration', () => {
  it('creates a draft, adds an unbound parameter, analyzes dependencies, deletes it cleanly, persists across restart, keeps geometry invariant, and blocks referenced/bound/stale deletions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-param-delete-'));
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    let server = await startIsolatedBackend(dataDir);
    const originalFetch = globalThis.fetch;

    const installFetchProxy = (baseUrl: string) => {
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof input === 'string' && input.startsWith('/')) {
          return originalFetch(`${baseUrl}${input}`, init);
        }
        return originalFetch(input, init);
      }) as typeof fetch;
    };
    installFetchProxy(server.baseUrl);

    try {
      const packagedBefore = await fetchModelDetail('human');
      const packagedCountBefore = packagedBefore.parameters.length;

      // 1. Create draft from packaged 'human'
      const createdDraft = await createModelDraft('human', 'E2E Safe Deletion Draft');
      const draftId = createdDraft.modelId;
      const initialDetail = await fetchModelDetail(draftId);
      const rev0 = initialDetail.modelRevision!;
      assert.ok(rev0.startsWith('sha256:'));

      // Capture baseline full-body (head + body, all 12 meshes) geometry SHA-256
      const baseGenRes = await fetch(`/api/models/${encodeURIComponent(draftId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true, values: {} }),
      });
      assert.equal(baseGenRes.status, 200);
      const baselineHash = hashRawGeneratePayload(
        (await baseGenRes.json()) as Record<string, unknown>
      );

      // 2. Add an unbound parameter
      const form = {
        ...createInitialNewParameterFormValues(initialDetail, initialDetail.categories[0].id),
        id: 'e2eTempUnbound',
        label: 'E2E Temp Unbound',
        min: '0',
        max: '1',
        step: '0.05',
        defaultText: '0.4',
      };
      const createdParam = await createDraftParameter(
        draftId,
        buildCreateDraftParameterPayload(form, initialDetail, rev0)
      );
      const revAfterCreate = createdParam.modelRevision;
      assert.equal(createdParam.bindingStatus, 'unbound');

      // 3. Analyze dependencies -> potentially_safe & deletable
      const depReport = await fetchParameterDependencies(draftId, 'e2eTempUnbound');
      assert.equal(depReport.analysisComplete, true);
      assert.equal(depReport.bindingStatus, 'unbound');
      assert.equal(depReport.deletionSafety.safetyStatus, 'potentially_safe');
      assert.equal(depReport.deletionSafety.deletable, true);
      assert.equal(depReport.counts.totalReferences, 0);

      // 4. Stale revision attempt -> 409 revision_conflict (does not delete)
      await assert.rejects(
        () =>
          deleteDraftParameter(draftId, 'e2eTempUnbound', buildDeleteDraftParameterPayload(rev0)),
        (err: unknown) => {
          assert.ok(err instanceof DraftParameterApiError);
          assert.equal(err.status, 409);
          assert.equal(isParameterRevisionConflictError(err), true);
          assert.equal(err.currentModelRevision, revAfterCreate);
          return true;
        }
      );

      // 5. Delete the unbound unused parameter with current revision -> 200 OK
      const deleted = await deleteDraftParameter(
        draftId,
        'e2eTempUnbound',
        buildDeleteDraftParameterPayload(revAfterCreate)
      );
      assert.equal(deleted.deleted, true);
      assert.equal(deleted.modelId, draftId);
      assert.equal(deleted.parameterId, 'e2eTempUnbound');
      assert.notEqual(deleted.modelRevision, revAfterCreate);
      assert.equal(
        deleted.model.parameters.some((p) => p.id === 'e2eTempUnbound'),
        false
      );
      assert.equal(deleted.model.parameters.length, packagedCountBefore);

      // Unbound deletion must not require 3D preview regeneration
      assert.equal(
        doesParameterSchemaChangeAffectPreview(createdParam.model, deleted.model, ['head', 'body']),
        false
      );

      // 6. Cold-restart backend on same ANATOMIA_DATA_DIR and verify deletion persists
      await stopBackend(server.proc);
      server = await startIsolatedBackend(dataDir);
      installFetchProxy(server.baseUrl);

      const reloaded = await fetchModelDetail(draftId);
      assert.equal(reloaded.modelRevision, deleted.modelRevision);
      assert.equal(
        reloaded.parameters.some((p) => p.id === 'e2eTempUnbound'),
        false
      );
      assert.equal(reloaded.parameters.length, packagedCountBefore);

      // 7. Verify full-body geometry SHA-256 is 100% invariant after deletion & restart
      const afterGenRes = await fetch(`/api/models/${encodeURIComponent(draftId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true, values: {} }),
      });
      assert.equal(afterGenRes.status, 200);
      const afterHash = hashRawGeneratePayload(
        (await afterGenRes.json()) as Record<string, unknown>
      );
      assert.equal(afterHash, baselineHash);

      // Also verify decoded Three.js mesh builds cleanly
      const decoded = await generateModelMesh({
        modelId: draftId,
        resolution: 'low',
        components: ['head'],
        values: {},
      });
      assert.ok(decoded.vertexCount > 0);
      decoded.dispose();

      // 8. Add another unbound parameter, save a user preset referencing it, and verify deletion is blocked
      const refForm = {
        ...createInitialNewParameterFormValues(reloaded, reloaded.categories[0].id),
        id: 'e2ePresetReferenced',
        label: 'E2E Preset Referenced',
        min: '0',
        max: '1',
        step: '0.05',
        defaultText: '0.2',
      };
      const createdRef = await createDraftParameter(
        draftId,
        buildCreateDraftParameterPayload(refForm, reloaded, reloaded.modelRevision!)
      );
      const presetRes = await fetch(`/api/models/${encodeURIComponent(draftId)}/presets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Preset Locking Param',
          values: { e2ePresetReferenced: 0.85 },
        }),
      });
      assert.equal(presetRes.status, 201);

      const refDep = await fetchParameterDependencies(draftId, 'e2ePresetReferenced');
      assert.equal(refDep.deletionSafety.safetyStatus, 'caution');
      assert.equal(refDep.deletionSafety.deletable, false);
      assert.equal(refDep.counts.userPresets, 1);

      await assert.rejects(
        () =>
          deleteDraftParameter(
            draftId,
            'e2ePresetReferenced',
            buildDeleteDraftParameterPayload(createdRef.modelRevision)
          ),
        (err: unknown) => {
          assert.ok(err instanceof DraftParameterApiError);
          assert.equal(err.status, 409);
          assert.equal(err.code, 'deletion_blocked_caution');
          assert.equal(isParameterDeletionBlockedError(err), true);
          assert.equal(isParameterRevisionConflictError(err), false);
          return true;
        }
      );

      // 9. Attempt deleting a bound procedural parameter -> 409 bound_parameter_protected
      await assert.rejects(
        () =>
          deleteDraftParameter(
            draftId,
            'headScaleX',
            buildDeleteDraftParameterPayload(createdRef.modelRevision)
          ),
        (err: unknown) => {
          assert.ok(err instanceof DraftParameterApiError);
          assert.equal(err.status, 409);
          assert.equal(err.code, 'bound_parameter_protected');
          assert.equal(isParameterDeletionBlockedError(err), true);
          return true;
        }
      );

      // Packaged human remains untouched
      const packagedAfter = await fetchModelDetail('human');
      assert.equal(packagedAfter.parameters.length, packagedCountBefore);
      assert.equal(packagedAfter.modelRevision, packagedBefore.modelRevision);
    } finally {
      globalThis.fetch = originalFetch;
      await stopBackend(server.proc);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
