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
  fetchModelDetail,
  generateModelMesh,
} from '../../src/api/backendClient';
import {
  applyTypeChangeToNewParameterForm,
  buildCreateDraftParameterPayload,
  createInitialNewParameterFormValues,
  doesParameterSchemaChangeAffectPreview,
  isParameterDuplicateIdError,
  isParameterRevisionConflictError,
  resizeCreateParameterVector,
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
      [
        '-u',
        scriptPath,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--data-dir',
        dataDir,
      ],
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
  const headMeshes = ['bust', 'leftEar', 'rightEar', 'leftBrow', 'rightBrow', 'leftLash', 'rightLash'];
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
  hash.update(`eyes:${JSON.stringify(head?.leftEye ?? null)}|${JSON.stringify(head?.rightEye ?? null)}`);

  for (const key of bodyMeshes) {
    const mesh = body?.[key] as Record<string, unknown> | undefined;
    hash.update(`body.${key}:`);
    hash.update(String(mesh?.positions ?? ''));
    hash.update('|');
    hash.update(String(mesh?.normals ?? ''));
    hash.update('|');
    hash.update(String(mesh?.indices ?? ''));
  }
  hash.update(`groundY:${String(body?.groundY ?? '')}`);
  return hash.digest('hex');
}

describe('ANAT-224C Live Parameter Creation E2E Integration', () => {
  it('creates all 7 unbound parameter types on a live draft, enforces conflicts/protection, persists across reloads, and leaves 3D geometry identical', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-param-create-'));
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const { proc, baseUrl } = await startIsolatedBackend(dataDir);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/')) {
        return originalFetch(`${baseUrl}${input}`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const sourceBefore = await fetchModelDetail('human');
      const sourceParamCountBefore = sourceBefore.parameters.length;

      // 1. Create an independent user-defined draft from packaged 'human'
      const createdDraft = await createModelDraft('human', 'E2E Param Creation Draft');
      const draftId = createdDraft.modelId;
      let currentDetail = await fetchModelDetail(draftId);
      const initialRevision = currentDetail.modelRevision!;
      assert.ok(initialRevision.startsWith('sha256:'));

      // 2. Generate baseline 3D mesh before adding any unbound parameters
      const beforeMesh = await generateModelMesh({
        modelId: draftId,
        resolution: 'low',
        values: {},
        components: ['head'],
      });
      const beforeBustPositions = Buffer.from(
        beforeMesh.head!.bust.getAttribute('position').array.buffer
      ).toString('base64');
      const beforeVerts = beforeMesh.vertexCount;
      const beforeTris = beforeMesh.triangleCount;
      beforeMesh.dispose();

      // 3. Create one unbound parameter of each of the 7 supported types
      const categoryId = currentDetail.categories[0].id;
      const base = createInitialNewParameterFormValues(currentDetail, categoryId);

      const forms = [
        {
          ...base,
          id: 'uiFloatParam',
          label: 'UI Float Param',
          description: 'Float parameter created via client helper.',
          min: '0',
          max: '2',
          step: '0.1',
          defaultText: '0.75',
        },
        {
          ...applyTypeChangeToNewParameterForm(base, 'integer'),
          id: 'uiIntParam',
          label: 'UI Int Param',
          min: '0',
          max: '10',
          step: '1',
          defaultText: '4',
        },
        {
          ...applyTypeChangeToNewParameterForm(base, 'boolean'),
          id: 'uiBoolParam',
          label: 'UI Bool Param',
          defaultBoolean: true,
        },
        {
          ...applyTypeChangeToNewParameterForm(base, 'enum'),
          id: 'uiEnumParam',
          label: 'UI Enum Param',
          enumOptions: [
            { value: 'low', label: 'Low' },
            { value: 'high', label: 'High' },
          ],
          defaultText: 'high',
        },
        {
          ...applyTypeChangeToNewParameterForm(base, 'color'),
          id: 'uiColorParam',
          label: 'UI Color Param',
          defaultText: '#44AA88',
        },
        {
          ...resizeCreateParameterVector(
            applyTypeChangeToNewParameterForm(base, 'vector'),
            '3'
          ),
          id: 'uiVectorParam',
          label: 'UI Vector Param',
          min: '-1',
          max: '1',
          step: '0.05',
          defaultVector: ['0.1', '-0.2', '0.3'],
        },
        {
          ...applyTypeChangeToNewParameterForm(base, 'string'),
          id: 'uiStringParam',
          label: 'UI String Param',
          scope: 'global' as const,
          component: '',
          defaultText: 'unbound-note',
        },
      ];

      let prevDetail = currentDetail;
      for (const form of forms) {
        const payload = buildCreateDraftParameterPayload(
          form,
          currentDetail,
          currentDetail.modelRevision
        );
        const res = await createDraftParameter(draftId, payload);
        assert.equal(res.bindingStatus, 'unbound');
        assert.equal(res.parameter.id, form.id);
        assert.equal(res.parameter.bindingStatus, 'unbound');
        assert.notEqual(res.modelRevision, currentDetail.modelRevision);

        // Preview invariance: adding an unbound parameter must NOT trigger regeneration
        assert.equal(
          doesParameterSchemaChangeAffectPreview(prevDetail, res.model, ['head', 'body']),
          false
        );

        prevDetail = res.model;
        currentDetail = res.model;
      }

      // 4. Reload draft detail from backend and verify persistence of all 7 unbound parameters
      const reloaded = await fetchModelDetail(draftId);
      for (const form of forms) {
        const found = reloaded.parameters.find((p) => p.id === form.id);
        assert.ok(found, `Expected persisted parameter '${form.id}' after reload`);
        assert.equal(found.bindingStatus, 'unbound');
      }

      // 5. Duplicate ID returns HTTP 409 duplicate_parameter_id
      const dupPayload = {
        expectedModelRevision: reloaded.modelRevision!,
        parameter: {
          id: 'uiFloatParam',
          type: 'float' as const,
          label: 'Duplicate Attempt',
          category: categoryId,
          default: 0.5,
        },
      };
      await assert.rejects(
        () => createDraftParameter(draftId, dupPayload),
        (err: unknown) =>
          isParameterDuplicateIdError(err) && !isParameterRevisionConflictError(err)
      );

      // 6. Stale model revision returns HTTP 409 revision_conflict and retry succeeds
      const stalePayload = {
        expectedModelRevision: initialRevision,
        parameter: {
          id: 'uiRetryParam',
          type: 'boolean' as const,
          label: 'UI Retry Param',
          category: categoryId,
          default: false,
        },
      };
      let recoveredRevision: string | undefined;
      await assert.rejects(
        () => createDraftParameter(draftId, stalePayload),
        (err: unknown) => {
          if (isParameterRevisionConflictError(err)) {
            recoveredRevision = err.currentModelRevision;
            return true;
          }
          return false;
        }
      );
      assert.ok(recoveredRevision && recoveredRevision.startsWith('sha256:'));
      const retryRes = await createDraftParameter(draftId, {
        ...stalePayload,
        expectedModelRevision: recoveredRevision!,
      });
      assert.equal(retryRes.parameter.id, 'uiRetryParam');
      assert.equal(retryRes.bindingStatus, 'unbound');

      // 7. Packaged model rejects parameter creation with HTTP 403
      await assert.rejects(
        () =>
          createDraftParameter('human', {
            expectedModelRevision: sourceBefore.modelRevision ?? 'sha256:' + '0'.repeat(64),
            parameter: {
              id: 'blockedOnPackaged',
              type: 'float',
              label: 'Blocked',
              category: sourceBefore.categories[0].id,
              default: 0,
            },
          }),
        (err: unknown) => err instanceof DraftParameterApiError && err.status === 403
      );

      // 8. Regenerate 3D mesh after adding 8 unbound parameters — geometry must be byte-for-byte identical
      const afterMesh = await generateModelMesh({
        modelId: draftId,
        resolution: 'low',
        values: {},
        components: ['head'],
      });
      const afterBustPositions = Buffer.from(
        afterMesh.head!.bust.getAttribute('position').array.buffer
      ).toString('base64');
      assert.equal(afterMesh.vertexCount, beforeVerts);
      assert.equal(afterMesh.triangleCount, beforeTris);
      assert.equal(afterBustPositions, beforeBustPositions);
      afterMesh.dispose();

      // 9. Source packaged 'human' model remains untouched
      const sourceAfter = await fetchModelDetail('human');
      assert.equal(sourceAfter.parameters.length, sourceParamCountBefore);
    } finally {
      globalThis.fetch = originalFetch;
      await stopBackend(proc);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates ANAT-224C.4 full-body geometry invariance, cold backend restart persistence, existing 78-parameter preservation, live concurrent race, and Sculpt Mode isolation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-anat224c4-'));
    const dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    let activeBackend = await startIsolatedBackend(dataDir);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/')) {
        return originalFetch(`${activeBackend.baseUrl}${input}`, init);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const generateRaw = async (
      modelId: string,
      values: Record<string, unknown> = {}
    ): Promise<Record<string, unknown>> => {
      const res = await fetch(`/api/models/${encodeURIComponent(modelId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resolution: 'low',
          includeBody: true,
          components: ['head', 'body'],
          values,
        }),
      });
      assert.equal(res.status, 200);
      return (await res.json()) as Record<string, unknown>;
    };

    try {
      // 1. Capture baseline packaged 'human' full-character geometry (Sculpt Mode source)
      const humanDetailBefore = await fetchModelDetail('human');
      const humanFullBefore = await generateRaw('human');
      const humanHashBefore = hashRawGeneratePayload(humanFullBefore);
      const originalParamSnapshot = humanDetailBefore.parameters.map((p) => ({
        id: p.id,
        type: p.type,
        category: p.category,
        order: p.order,
        default: p.default,
        min: p.min,
        max: p.max,
        step: p.step,
        bindingStatus: p.bindingStatus,
      }));
      assert.ok(originalParamSnapshot.length >= 78);

      // 2. Create draft from packaged 'human' and capture full-character (all 12 meshes) baseline hash
      const createdDraft = await createModelDraft('human', 'ANAT-224C.4 Validation Draft');
      const draftId = createdDraft.modelId;
      let detail = await fetchModelDetail(draftId);
      const draftFullBefore = await generateRaw(draftId);
      const draftHashBefore = hashRawGeneratePayload(draftFullBefore);
      assert.equal(draftHashBefore, humanHashBefore);

      // 3. Create all 7 supported parameter types
      const catId = detail.categories[0].id;
      const base = createInitialNewParameterFormValues(detail, catId);
      const sevenForms = [
        {
          ...base,
          id: 'valFloatParam',
          label: 'Val Float',
          min: '0',
          max: '1',
          step: '0.05',
          defaultText: '0.25',
        },
        {
          ...applyTypeChangeToNewParameterForm(base, 'integer'),
          id: 'valIntParam',
          label: 'Val Int',
          min: '1',
          max: '12',
          step: '1',
          defaultText: '6',
        },
        {
          ...applyTypeChangeToNewParameterForm(base, 'boolean'),
          id: 'valBoolParam',
          label: 'Val Bool',
          defaultBoolean: true,
        },
        {
          ...applyTypeChangeToNewParameterForm(base, 'enum'),
          id: 'valEnumParam',
          label: 'Val Enum',
          enumOptions: [
            { value: 'alpha', label: 'Alpha' },
            { value: 'beta', label: 'Beta' },
          ],
          defaultText: 'beta',
        },
        {
          ...applyTypeChangeToNewParameterForm(base, 'color'),
          id: 'valColorParam',
          label: 'Val Color',
          defaultText: '#1A88CC',
        },
        {
          ...resizeCreateParameterVector(applyTypeChangeToNewParameterForm(base, 'vector'), '3'),
          id: 'valVectorParam',
          label: 'Val Vector',
          min: '-2',
          max: '2',
          step: '0.1',
          defaultVector: ['0.2', '-0.4', '0.6'],
        },
        {
          ...applyTypeChangeToNewParameterForm(base, 'string'),
          id: 'valStringParam',
          label: 'Val String',
          scope: 'global' as const,
          component: '',
          defaultText: 'validation-tag',
        },
      ];

      for (const form of sevenForms) {
        const payload = buildCreateDraftParameterPayload(form, detail, detail.modelRevision);
        const res = await createDraftParameter(draftId, payload);
        assert.equal(res.bindingStatus, 'unbound');
        detail = res.model;
      }

      // 4. Verify live concurrent HTTP creation race against the same modelRevision
      const sharedRev = detail.modelRevision!;
      const raceA = createDraftParameter(draftId, {
        expectedModelRevision: sharedRev,
        parameter: {
          id: 'raceParamAlpha',
          type: 'float',
          label: 'Race Param Alpha',
          category: catId,
          default: 0.5,
          min: 0,
          max: 1,
        },
      });
      const raceB = createDraftParameter(draftId, {
        expectedModelRevision: sharedRev,
        parameter: {
          id: 'raceParamBeta',
          type: 'integer',
          label: 'Race Param Beta',
          category: catId,
          default: 2,
          min: 0,
          max: 5,
        },
      });
      const settled = await Promise.allSettled([raceA, raceB]);
      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      const rejected = settled.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1, 'Exactly one concurrent creation should succeed');
      assert.equal(rejected.length, 1, 'Exactly one concurrent creation should conflict with 409');

      const loserErr = (rejected[0] as PromiseRejectedResult).reason;
      assert.equal(isParameterRevisionConflictError(loserErr), true);
      const recoveredRev = (loserErr as DraftParameterApiError).currentModelRevision;
      assert.ok(recoveredRev && recoveredRev.startsWith('sha256:'));

      // Retry the conflicting request with the fresh currentModelRevision -> succeeds cleanly
      const winnerId = (fulfilled[0] as PromiseFulfilledResult<{ parameter: { id: string } }>).value
        .parameter.id;
      const loserParam =
        winnerId === 'raceParamAlpha'
          ? {
              id: 'raceParamBeta',
              type: 'integer' as const,
              label: 'Race Param Beta',
              category: catId,
              default: 2,
              min: 0,
              max: 5,
            }
          : {
              id: 'raceParamAlpha',
              type: 'float' as const,
              label: 'Race Param Alpha',
              category: catId,
              default: 0.5,
              min: 0,
              max: 1,
            };
      const retried = await createDraftParameter(draftId, {
        expectedModelRevision: recoveredRev!,
        parameter: loserParam,
      });
      assert.equal(retried.bindingStatus, 'unbound');
      const finalCommittedRevision = retried.modelRevision;

      // 5. Full-character (all 12 meshes) invariance at defaults AND with radically non-default unbound values
      const draftFullAfterDefault = await generateRaw(draftId);
      assert.equal(hashRawGeneratePayload(draftFullAfterDefault), draftHashBefore);

      const draftFullAfterNonDefault = await generateRaw(draftId, {
        valFloatParam: 0.99,
        valIntParam: 11,
        valBoolParam: false,
        valEnumParam: 'alpha',
        valColorParam: '#FF0066',
        valVectorParam: [1.8, -1.9, 1.5],
        valStringParam: 'overridden-value',
        raceParamAlpha: 0.9,
        raceParamBeta: 5,
      });
      assert.equal(hashRawGeneratePayload(draftFullAfterNonDefault), draftHashBefore);
      assert.deepEqual(
        [...((draftFullAfterNonDefault.cacheHits as string[]) ?? [])].sort(),
        ['body', 'head']
      );
      assert.deepEqual(draftFullAfterNonDefault.cacheMisses ?? [], []);

      // 6. True cold backend restart: kill server process and boot a brand new backend process on same dataDir
      await stopBackend(activeBackend.proc);
      activeBackend = await startIsolatedBackend(dataDir);

      const coldReloaded = await fetchModelDetail(draftId);
      assert.equal(coldReloaded.modelRevision, finalCommittedRevision);

      // Verify all 9 created unbound parameters persisted across cold restart
      for (const expectedId of [
        ...sevenForms.map((f) => f.id),
        'raceParamAlpha',
        'raceParamBeta',
      ]) {
        const found = coldReloaded.parameters.find((p) => p.id === expectedId);
        assert.ok(found, `Expected '${expectedId}' to persist across cold backend restart`);
        assert.equal(found.bindingStatus, 'unbound');
      }

      // Verify every single original procedural parameter (78 human params) is bit-for-bit preserved
      const createdIds = new Set([
        ...sevenForms.map((f) => f.id),
        'raceParamAlpha',
        'raceParamBeta',
      ]);
      const preservedOriginals = coldReloaded.parameters
        .filter((p) => !createdIds.has(p.id))
        .map((p) => ({
          id: p.id,
          type: p.type,
          category: p.category,
          order: p.order,
          default: p.default,
          min: p.min,
          max: p.max,
          step: p.step,
          bindingStatus: p.bindingStatus,
        }));
      assert.deepEqual(preservedOriginals, originalParamSnapshot);

      // 7. Verify packaged 'human' (Sculpt Mode) schema and full-character geometry remain bit-for-bit identical
      const humanDetailAfter = await fetchModelDetail('human');
      assert.equal(humanDetailAfter.parameters.length, humanDetailBefore.parameters.length);
      const humanFullAfter = await generateRaw('human');
      assert.equal(hashRawGeneratePayload(humanFullAfter), humanHashBefore);
    } finally {
      globalThis.fetch = originalFetch;
      await stopBackend(activeBackend.proc);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
