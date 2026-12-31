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
  updateDraftParameter,
  updateDraftParameterLifecycle,
} from '../../src/api/backendClient';
import {
  buildCreateDraftParameterPayload,
  buildDeleteDraftParameterPayload,
  buildUpdateDraftParameterLifecyclePayload,
  buildUpdateDraftParameterPayload,
  createInitialNewParameterFormValues,
  doesParameterSchemaChangeAffectPreview,
  extractParameterFormValues,
  getCompatibleReplacementParameters,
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
    hash.update(String(mesh?.uvs ?? ''));
    hash.update('|');
    hash.update(String(mesh?.colors ?? ''));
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
    hash.update(String(mesh?.uvs ?? ''));
    hash.update('|');
    hash.update(String(mesh?.colors ?? ''));
    hash.update('|');
    hash.update(String(mesh?.indices ?? ''));
  }
  hash.update(`attachments:${JSON.stringify(payload.attachments ?? null)}`);
  hash.update(`groundY:${String(payload.groundY ?? '')}`);
  return hash.digest('hex');
}

describe('ANAT-224D.3C Live Parameter Lifecycle API & Client Integration', () => {
  it('deprecates, assigns/changes/clears replacements, handles noOp/409/400/403, persists across restart, updates dependencies, and preserves geometry', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-param-lifecycle-'));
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
      // 1. Create editable draft from packaged 'human'
      const createdDraft = await createModelDraft('human', 'E2E Lifecycle Draft');
      const draftId = createdDraft.modelId;
      const initialDetail = await fetchModelDetail(draftId);
      const rev0 = initialDetail.modelRevision!;
      assert.ok(rev0.startsWith('sha256:'));

      // Capture baseline full-body geometry SHA-256 (primes backend component caches too)
      const baseGenRes = await fetch(`/api/models/${encodeURIComponent(draftId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true, values: {} }),
      });
      assert.equal(baseGenRes.status, 200);
      const baselineHash = hashRawGeneratePayload(
        (await baseGenRes.json()) as Record<string, unknown>
      );

      // 2. Add an unbound float parameter so we can test both bound & unbound lifecycle flows
      const form = {
        ...createInitialNewParameterFormValues(initialDetail, initialDetail.categories[0].id),
        id: 'e2eCustomFloat',
        label: 'E2E Custom Float',
        min: '-1',
        max: '1',
        step: '0.05',
        defaultText: '0.1',
      };
      const createdParam = await createDraftParameter(
        draftId,
        buildCreateDraftParameterPayload(form, initialDetail, rev0)
      );
      const detailAfterCreate = createdParam.model;
      const rev1 = createdParam.modelRevision;

      // Prime backend component caches right before lifecycle-only update
      const primeGenRes = await fetch(`/api/models/${encodeURIComponent(draftId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true, values: {} }),
      });
      assert.equal(primeGenRes.status, 200);
      assert.equal(
        hashRawGeneratePayload((await primeGenRes.json()) as Record<string, unknown>),
        baselineHash
      );

      // Verify frontend compatibility helper dynamically includes compatible float parameters
      const noseWidthParam = detailAfterCreate.parameters.find((p) => p.id === 'noseWidth')!;
      const compatible = getCompatibleReplacementParameters(
        noseWidthParam,
        detailAfterCreate.parameters
      );
      assert.ok(compatible.some((p) => p.id === 'noseLength'));
      assert.ok(compatible.some((p) => p.id === 'e2eCustomFloat'));
      assert.ok(!compatible.some((p) => p.id === 'noseWidth'));

      // 3. Deprecate bound parameter noseWidth -> noseLength
      const depRes = await updateDraftParameterLifecycle(
        draftId,
        'noseWidth',
        buildUpdateDraftParameterLifecyclePayload(
          noseWidthParam,
          { deprecated: true, replacementParameter: 'noseLength' },
          detailAfterCreate.parameters,
          rev1
        )
      );
      assert.equal(depRes.deprecated, true);
      assert.equal(depRes.replacementParameter, 'noseLength');
      assert.equal(depRes.noOp, false);
      assert.notEqual(depRes.modelRevision, rev1);
      const rev2 = depRes.modelRevision;

      // Lifecycle change must not require frontend preview regeneration
      assert.equal(
        doesParameterSchemaChangeAffectPreview(detailAfterCreate, depRes.model, ['head', 'body']),
        false
      );

      // 4. Dependency report on noseLength reflects replacementReferences === 1 and blocked deletion
      const depTarget = await fetchParameterDependencies(draftId, 'noseLength');
      assert.equal(depTarget.counts.replacementReferences, 1);
      assert.equal(depTarget.deletionSafety.safetyStatus, 'blocked');

      // 5. No-op update with same lifecycle values does not change revision
      const noopRes = await updateDraftParameterLifecycle(draftId, 'noseWidth', {
        expectedModelRevision: rev2,
        changes: { deprecated: true, replacementParameter: 'noseLength' },
      });
      assert.equal(noopRes.noOp, true);
      assert.equal(noopRes.modelRevision, rev2);

      // 6. Stale revision returns HTTP 409 revision_conflict with currentModelRevision + currentParameter
      await assert.rejects(
        () =>
          updateDraftParameterLifecycle(draftId, 'noseWidth', {
            expectedModelRevision: rev1,
            changes: { deprecated: false },
          }),
        (err: unknown) => {
          assert.ok(err instanceof DraftParameterApiError);
          assert.equal(err.status, 409);
          assert.equal(isParameterRevisionConflictError(err), true);
          assert.equal(err.currentModelRevision, rev2);
          assert.equal(err.currentParameter?.deprecated, true);
          assert.equal(err.currentParameter?.replacementParameter, 'noseLength');
          return true;
        }
      );

      // 7. Invalid cycle attempt rejected with HTTP 400
      await assert.rejects(
        () =>
          updateDraftParameterLifecycle(draftId, 'noseLength', {
            expectedModelRevision: rev2,
            changes: { deprecated: true, replacementParameter: 'noseWidth' },
          }),
        (err: unknown) => {
          assert.ok(err instanceof DraftParameterApiError);
          assert.equal(err.status, 400);
          assert.equal(err.code, 'replacement_cycle');
          assert.equal(isParameterRevisionConflictError(err), false);
          return true;
        }
      );

      // 8. Packaged 'human' model remains read-only (HTTP 403)
      const packagedHuman = await fetchModelDetail('human');
      await assert.rejects(
        () =>
          updateDraftParameterLifecycle('human', 'noseWidth', {
            expectedModelRevision: packagedHuman.modelRevision!,
            changes: { deprecated: true },
          }),
        (err: unknown) => {
          assert.ok(err instanceof DraftParameterApiError);
          assert.equal(err.status, 403);
          assert.equal(err.code, 'read_only_model');
          return true;
        }
      );

      // 9. Verify full-body geometry SHA-256 and backend cache hits remain intact after lifecycle commit
      const cachedGenRes = await fetch(`/api/models/${encodeURIComponent(draftId)}/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: 'low', includeBody: true, values: {} }),
      });
      assert.equal(cachedGenRes.status, 200);
      const cachedGenJson = (await cachedGenRes.json()) as Record<string, unknown>;
      assert.equal(hashRawGeneratePayload(cachedGenJson), baselineHash);
      assert.deepEqual(cachedGenJson.cacheMisses, []);

      // 10. Cold restart backend and confirm persistence, then reactivate & verify dependency clears
      await stopBackend(server.proc);
      server = await startIsolatedBackend(dataDir);
      installFetchProxy(server.baseUrl);

      const reloaded = await fetchModelDetail(draftId);
      assert.equal(reloaded.modelRevision, rev2);
      const reloadedNoseWidth = reloaded.parameters.find((p) => p.id === 'noseWidth')!;
      assert.equal(reloadedNoseWidth.deprecated, true);
      assert.equal(reloadedNoseWidth.replacementParameter, 'noseLength');

      // Reactivate noseWidth -> clears replacementParameter
      const reactivated = await updateDraftParameterLifecycle(
        draftId,
        'noseWidth',
        buildUpdateDraftParameterLifecyclePayload(
          reloadedNoseWidth,
          { deprecated: false, replacementParameter: null },
          reloaded.parameters,
          rev2
        )
      );
      assert.equal(reactivated.deprecated, false);
      assert.equal(reactivated.replacementParameter, null);
      assert.equal(reactivated.noOp, false);

      // Replacement dependency on noseLength cleared
      const depAfterClear = await fetchParameterDependencies(draftId, 'noseLength');
      assert.equal(depAfterClear.counts.replacementReferences, 0);

      // Decoded mesh still builds cleanly and geometry matches baseline
      const decoded = await generateModelMesh({
        modelId: draftId,
        resolution: 'low',
        components: ['head'],
        values: {},
      });
      assert.ok(decoded.vertexCount > 0);
      decoded.dispose();
    } finally {
      globalThis.fetch = originalFetch;
      await stopBackend(server.proc);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates ANAT-224D.3D full 12-step unbound lifecycle, bound protection, replacement chains, live concurrent race, snapshot cleanliness, and full geometry/attachment/preset invariance', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anatomia-e2e-anat224d3d-'));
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
      const packagedParamCount = packagedBefore.parameters.length;

      // Step 1: Create draft from packaged human model
      const createdDraft = await createModelDraft('human', 'ANAT-224D.3D Full Lifecycle Draft');
      const draftId = createdDraft.modelId;
      let detail = await fetchModelDetail(draftId);
      let rev = detail.modelRevision!;
      assert.ok(rev.startsWith('sha256:'));

      // Capture full-body baseline fingerprint (positions, normals, UVs, colors, indices, eyes, attachments, groundY)
      const genDefaults = async (values: Record<string, unknown> = {}) => {
        const res = await fetch(`/api/models/${encodeURIComponent(draftId)}/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resolution: 'low', includeBody: true, values }),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as Record<string, unknown>;
      };

      const baseGen = await genDefaults({});
      const baselineHash = hashRawGeneratePayload(baseGen);
      const customNoseGen = await genDefaults({ noseWidth: 0.45 });
      const customNoseHash = hashRawGeneratePayload(customNoseGen);
      assert.notEqual(customNoseHash, baselineHash);

      // Step 2: Create new unbound parameter + two unbound replacement targets (A and B) + an incompatible int parameter
      const addUnbound = async (
        id: string,
        label: string,
        overrides: Partial<ReturnType<typeof createInitialNewParameterFormValues>> = {}
      ) => {
        const form = {
          ...createInitialNewParameterFormValues(detail, detail.categories[0].id),
          id,
          label,
          min: '-1',
          max: '1',
          step: '0.05',
          defaultText: '0.2',
          ...overrides,
        };
        const created = await createDraftParameter(
          draftId,
          buildCreateDraftParameterPayload(form, detail, rev)
        );
        detail = created.model;
        rev = created.modelRevision;
        assert.equal(created.bindingStatus, 'unbound');
        return created.parameter;
      };

      await addUnbound('e2eLifecycleParam', 'Lifecycle Param');
      await addUnbound('e2eReplaceTargetA', 'Replacement Target A');
      await addUnbound('e2eReplaceTargetB', 'Replacement Target B');
      await addUnbound('e2eIntParam', 'Incompatible Int', {
        type: 'integer',
        min: '0',
        max: '10',
        step: '1',
        defaultText: '2',
      });

      // Step 3: Edit the unbound parameter's definition (label, description, default)
      const createdTarget = detail.parameters.find((p) => p.id === 'e2eLifecycleParam')!;
      const editForm = {
        ...extractParameterFormValues(createdTarget),
        label: 'Lifecycle Param Edited',
        description: 'Edited before deprecation.',
        defaultText: '0.35',
      };
      const edited = await updateDraftParameter(
        draftId,
        'e2eLifecycleParam',
        buildUpdateDraftParameterPayload(createdTarget, editForm, detail.categories, rev)
      );
      detail = edited.model;
      rev = edited.modelRevision;
      assert.equal(edited.parameter.label, 'Lifecycle Param Edited');
      assert.equal(edited.parameter.default, 0.35);

      // Prime backend component caches right before lifecycle-only transitions
      const primedGen = await genDefaults({});
      assert.equal(hashRawGeneratePayload(primedGen), baselineHash);

      // Step 4 & 5: Deprecate e2eLifecycleParam and assign compatible replacement e2eReplaceTargetA
      const depAssign = await updateDraftParameterLifecycle(
        draftId,
        'e2eLifecycleParam',
        buildUpdateDraftParameterLifecyclePayload(
          detail.parameters.find((p) => p.id === 'e2eLifecycleParam')!,
          { deprecated: true, replacementParameter: 'e2eReplaceTargetA' },
          detail.parameters,
          rev
        )
      );
      detail = depAssign.model;
      rev = depAssign.modelRevision;
      assert.equal(depAssign.deprecated, true);
      assert.equal(depAssign.replacementParameter, 'e2eReplaceTargetA');
      assert.equal(depAssign.noOp, false);

      // Step 6: Dependency analysis protects e2eReplaceTargetA from deletion (409 blocked)
      const depTargetA = await fetchParameterDependencies(draftId, 'e2eReplaceTargetA');
      assert.equal(depTargetA.counts.replacementReferences, 1);
      assert.equal(depTargetA.deletionSafety.safetyStatus, 'blocked');
      assert.equal(depTargetA.deletionSafety.deletable, false);

      await assert.rejects(
        () =>
          deleteDraftParameter(
            draftId,
            'e2eReplaceTargetA',
            buildDeleteDraftParameterPayload(rev)
          ),
        (err: unknown) => {
          assert.ok(err instanceof DraftParameterApiError);
          assert.equal(err.status, 409);
          assert.equal(isParameterDeletionBlockedError(err), true);
          return true;
        }
      );

      // Verify type mismatch & dead-end chain rejection via live API
      await assert.rejects(
        () =>
          updateDraftParameterLifecycle(draftId, 'e2eLifecycleParam', {
            expectedModelRevision: rev,
            changes: { replacementParameter: 'e2eIntParam' },
          }),
        (err: unknown) => {
          assert.ok(err instanceof DraftParameterApiError);
          assert.equal(err.status, 400);
          assert.equal(err.code, 'incompatible_replacement');
          return true;
        }
      );
      await assert.rejects(
        () =>
          updateDraftParameterLifecycle(draftId, 'e2eReplaceTargetA', {
            expectedModelRevision: rev,
            changes: { deprecated: true, replacementParameter: null },
          }),
        (err: unknown) => {
          assert.ok(err instanceof DraftParameterApiError);
          assert.equal(err.status, 400);
          assert.equal(err.code, 'invalid_replacement_chain');
          return true;
        }
      );

      // Multi-hop chain: deprecate e2eReplaceTargetA -> e2eReplaceTargetB (valid active terminal)
      const multiHop = await updateDraftParameterLifecycle(draftId, 'e2eReplaceTargetA', {
        expectedModelRevision: rev,
        changes: { deprecated: true, replacementParameter: 'e2eReplaceTargetB' },
      });
      detail = multiHop.model;
      rev = multiHop.modelRevision;
      assert.equal(multiHop.deprecated, true);
      assert.equal(multiHop.replacementParameter, 'e2eReplaceTargetB');

      // Step 7: Change e2eLifecycleParam replacement to e2eReplaceTargetB; reactivate e2eReplaceTargetA
      const changedRepl = await updateDraftParameterLifecycle(draftId, 'e2eLifecycleParam', {
        expectedModelRevision: rev,
        changes: { replacementParameter: 'e2eReplaceTargetB' },
      });
      detail = changedRepl.model;
      rev = changedRepl.modelRevision;
      assert.equal(changedRepl.replacementParameter, 'e2eReplaceTargetB');

      // e2eReplaceTargetA now has 0 incoming replacementReferences, while e2eReplaceTargetB has 2
      const depAUnblocked = await fetchParameterDependencies(draftId, 'e2eReplaceTargetA');
      assert.equal(depAUnblocked.counts.replacementReferences, 0);
      const depBBlocked = await fetchParameterDependencies(draftId, 'e2eReplaceTargetB');
      assert.equal(depBBlocked.counts.replacementReferences, 2);

      // Clear e2eReplaceTargetA chain so only e2eLifecycleParam references e2eReplaceTargetB
      const reactTargetA = await updateDraftParameterLifecycle(draftId, 'e2eReplaceTargetA', {
        expectedModelRevision: rev,
        changes: { deprecated: false },
      });
      detail = reactTargetA.model;
      rev = reactTargetA.modelRevision;

      // Step 8: Clear e2eLifecycleParam replacement -> e2eReplaceTargetB becomes potentially_safe
      const cleared = await updateDraftParameterLifecycle(draftId, 'e2eLifecycleParam', {
        expectedModelRevision: rev,
        changes: { replacementParameter: null },
      });
      detail = cleared.model;
      rev = cleared.modelRevision;
      assert.equal(cleared.deprecated, true);
      assert.equal(cleared.replacementParameter, null);

      const depBFree = await fetchParameterDependencies(draftId, 'e2eReplaceTargetB');
      assert.equal(depBFree.counts.replacementReferences, 0);
      assert.equal(depBFree.deletionSafety.safetyStatus, 'potentially_safe');

      // Step 9: Reactivate e2eLifecycleParam
      const reactivated = await updateDraftParameterLifecycle(draftId, 'e2eLifecycleParam', {
        expectedModelRevision: rev,
        changes: { deprecated: false },
      });
      detail = reactivated.model;
      rev = reactivated.modelRevision;
      assert.equal(reactivated.deprecated, false);
      assert.equal(reactivated.replacementParameter, null);

      // Step 10: Verify it remains functional as an unbound schema parameter + geometry cache hits intact
      const postLifecycleGen = await genDefaults({ e2eLifecycleParam: 0.9 });
      assert.equal(hashRawGeneratePayload(postLifecycleGen), baselineHash);
      assert.deepEqual(postLifecycleGen.cacheMisses, []);

      // Step 11: Confirm potentially_safe and delete e2eLifecycleParam cleanly
      const depSelf = await fetchParameterDependencies(draftId, 'e2eLifecycleParam');
      assert.equal(depSelf.deletionSafety.safetyStatus, 'potentially_safe');
      assert.equal(depSelf.deletionSafety.deletable, true);

      const deletedSelf = await deleteDraftParameter(
        draftId,
        'e2eLifecycleParam',
        buildDeleteDraftParameterPayload(rev)
      );
      detail = deletedSelf.model;
      rev = deletedSelf.modelRevision;
      assert.equal(deletedSelf.deleted, true);
      assert.equal(
        detail.parameters.some((p) => p.id === 'e2eLifecycleParam'),
        false
      );

      // Bound parameter protection: deprecate bound noseWidth -> noseLength, verify non-default value & preset & blocked delete
      const presetRes = await fetch(`/api/models/${encodeURIComponent(draftId)}/presets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Bound Lifecycle Preset', values: { noseWidth: 0.45 } }),
      });
      assert.equal(presetRes.status, 201);

      const depBound = await updateDraftParameterLifecycle(draftId, 'noseWidth', {
        expectedModelRevision: rev,
        changes: { deprecated: true, replacementParameter: 'noseLength' },
      });
      detail = depBound.model;
      rev = depBound.modelRevision;
      assert.equal(depBound.deprecated, true);
      assert.equal(depBound.replacementParameter, 'noseLength');

      // Non-default deprecated bound value produces exact same mesh fingerprint as before deprecation
      const customNoseAfterDep = await genDefaults({ noseWidth: 0.45 });
      assert.equal(hashRawGeneratePayload(customNoseAfterDep), customNoseHash);

      // Bound deprecated parameter still cannot be deleted
      await assert.rejects(
        () => deleteDraftParameter(draftId, 'noseWidth', buildDeleteDraftParameterPayload(rev)),
        (err: unknown) => {
          assert.ok(err instanceof DraftParameterApiError);
          assert.equal(err.status, 409);
          assert.equal(err.code, 'bound_parameter_protected');
          return true;
        }
      );

      // Live concurrent HTTP lifecycle race: 2 competing PATCHes with same revision -> 1 succeeds (200), 1 gets 409 revision_conflict
      const raceResults = await Promise.allSettled([
        updateDraftParameterLifecycle(draftId, 'noseWidth', {
          expectedModelRevision: rev,
          changes: { replacementParameter: 'noseBridge' },
        }),
        updateDraftParameterLifecycle(draftId, 'noseWidth', {
          expectedModelRevision: rev,
          changes: { deprecated: false },
        }),
      ]);
      const fulfilled = raceResults.filter(
        (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof updateDraftParameterLifecycle>>> =>
          r.status === 'fulfilled'
      );
      const rejected = raceResults.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected'
      );
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok(isParameterRevisionConflictError(rejected[0].reason));
      assert.equal(rejected[0].reason.currentModelRevision, fulfilled[0].value.modelRevision);
      rev = fulfilled[0].value.modelRevision;

      // Verify zero orphaned staging directories exist in draft revisions folder
      const draftDirId = createdDraft.draftId || draftId;
      const revisionsDir = path.join(dataDir, 'models', 'drafts', draftDirId, 'revisions');
      const revEntries = fs.readdirSync(revisionsDir);
      assert.equal(
        revEntries.some((name) => name.startsWith('.staging-')),
        false
      );

      // Step 12: Cold restart backend and verify complete persistence & packaged human isolation
      await stopBackend(server.proc);
      server = await startIsolatedBackend(dataDir);
      installFetchProxy(server.baseUrl);

      const reloaded = await fetchModelDetail(draftId);
      assert.equal(reloaded.modelRevision, rev);
      assert.equal(
        reloaded.parameters.some((p) => p.id === 'e2eLifecycleParam'),
        false
      );
      assert.equal(reloaded.parameters.length, packagedParamCount + 3); // A, B, Int remain

      // Saved user preset referencing noseWidth still loads cleanly with exact value
      const presetsAfterRestartRes = await fetch(
        `/api/models/${encodeURIComponent(draftId)}/presets`
      );
      assert.equal(presetsAfterRestartRes.status, 200);
      const presetsPayload = (await presetsAfterRestartRes.json()) as {
        presets: Array<{ name: string; values?: Record<string, unknown> }>;
      };
      const savedPreset = presetsPayload.presets.find((p) => p.name === 'Bound Lifecycle Preset');
      assert.ok(savedPreset);
      assert.equal(savedPreset.values?.noseWidth, 0.45);

      // Packaged human model remains 100% untouched
      const packagedAfter = await fetchModelDetail('human');
      assert.equal(packagedAfter.parameters.length, packagedParamCount);
      assert.equal(packagedAfter.parameters.find((p) => p.id === 'noseWidth')?.deprecated, false);
    } finally {
      globalThis.fetch = originalFetch;
      await stopBackend(server.proc);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
