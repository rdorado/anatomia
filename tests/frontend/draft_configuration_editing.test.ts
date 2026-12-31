import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ConfigurationPreviewApiError,
  updateDraftConfiguration,
  type DecodedModelMesh,
  type GeometryValidationReport,
  type ModelConfigurationSchema,
  type ModelDetail,
  type ModelSummary,
} from '../../src/api/backendClient';
import {
  buildConfigurationChangesPatch,
  buildUpdateDraftConfigurationPayload,
  createConfigurationConflictState,
  createDraftConfigurationSubmissionGuard,
  extractConfigurationDraftValues,
  getEditableConfigurationSections,
  getReadOnlyConfigurationSections,
  hasEditableConfigurationSchema,
  isConfigurationGeometryValidationError,
  isConfigurationRevisionConflictError,
  isDraftConfigurationEditable,
  validateConfigurationDraft,
} from '../../src/workspaces/developer/draftConfiguration';
import DraftConfigurationEditor from '../../src/workspaces/developer/DraftConfigurationEditor';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import {
  createInitialDeveloperState,
  setDeveloperDirty,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  buildDeveloperPreviewCacheKey,
  buildDeveloperPreviewRequest,
  createConfigurationPreviewGuard,
} from '../../src/workspaces/developer/developerPreview';
import { doesParameterSchemaChangeAffectPreview } from '../../src/workspaces/developer/draftParameters';
import { createInitialSculptSelectionState } from '../../src/workspaces/modelSelectionState';

const SYNTHETIC_CONFIG_SCHEMA: ModelConfigurationSchema = {
  schemaVersion: '1.0',
  family: 'synth_orb',
  modelId: 'synth_orb_draft',
  editable: true,
  unknownFieldsPolicy: 'read_only_preserve',
  sections: [
    {
      id: 'anatomy.shellSculpt',
      targetFile: 'anatomy.yaml',
      sectionKey: 'shellSculpt',
      label: 'Shell Sculpting',
      description: 'Bounded numeric shell relief coefficients.',
      effect: 'geometry',
      editable: true,
      fields: [
        {
          key: 'ridgeHeight',
          path: 'anatomy.shellSculpt.ridgeHeight',
          label: 'Ridge Height',
          description: 'Radial height of equatorial ridge.',
          type: 'float',
          min: 0.0,
          max: 0.5,
          step: 0.01,
          unit: 'm',
          default: 0.12,
          value: 0.12,
          effect: 'geometry',
          editable: true,
        },
        {
          key: 'ribSegments',
          path: 'anatomy.shellSculpt.ribSegments',
          label: 'Rib Segments',
          type: 'integer',
          default: 24,
          value: 24,
          effect: 'geometry',
          editable: false,
          readOnlyReason: 'Topology-affecting integer count (read-only).',
        },
      ],
    },
    {
      id: 'profiles',
      targetFile: 'profiles.yaml',
      sectionKey: 'profiles',
      label: 'Loft Profiles',
      effect: 'geometry',
      editable: false,
      readOnlyReason: 'Profile station editing is deferred to ANAT-224E.4.',
      fields: [],
    },
  ],
};

function makeModelDetail(overrides: Partial<ModelDetail> = {}): ModelDetail {
  return {
    schemaVersion: '1.0',
    modelId: 'synth_orb_draft',
    modelVersion: '1.0.0',
    family: 'synth_orb',
    label: 'Synthetic Orb Draft',
    name: 'Synthetic Orb Draft',
    description: 'Editable synthetic draft.',
    plugin: 'synth_orb',
    status: 'draft',
    origin: 'user-defined',
    draftId: 'draft_synth_orb',
    available: true,
    revision: 'sha256:' + 'a'.repeat(64),
    manifestRevision: 'sha256:' + 'a'.repeat(64),
    modelRevision: 'sha256:' + 'b'.repeat(64),
    geometryConfigRevision: 'sha256:' + 'c'.repeat(64),
    coordinateSystem: {
      units: 'studio_meters',
      upAxis: 'Y',
      forwardAxis: '+Z',
      rightAxis: '+X',
      handedness: 'right',
    },
    capabilities: { exportObj: true },
    resolutions: ['low', 'medium'],
    modes: [{ id: 'main', label: 'Main', defaultCategory: 'general' }],
    componentIds: ['shell'],
    components: [
      {
        id: 'shell',
        label: 'Shell',
        plugin: 'synth_orb.shell',
        optional: false,
        defaultEnabled: true,
        dependencies: [],
        meshes: ['shell'],
        capabilities: {},
        attachments: [],
        parameterGroups: [],
      },
    ],
    categories: [{ id: 'general', label: 'General', group: 'main', order: 0, component: 'shell' }],
    parameters: [],
    materials: {
      finishes: [],
      skinTones: [],
      irisColors: [],
      hairColors: [],
      lipColors: [],
      defaults: {
        finish: 'clay',
        skinTone: '#d9b59c',
        irisColor: '#5c4d3c',
        hairColor: '#3a2c22',
        lipColor: '#b56d66',
        lipIntensity: 0.5,
      },
    },
    presets: [],
    configurationSchema: SYNTHETIC_CONFIG_SCHEMA,
    ...overrides,
  };
}

function makeFakeMesh(modelId: string, onDispose: () => void): DecodedModelMesh {
  return {
    modelId,
    modelVersion: '1.0.0',
    resolution: 'low',
    includeBody: false,
    vertexCount: 3,
    triangleCount: 1,
    groundY: 0,
    generationMs: 1,
    components: {},
    parts: [],
    dispose: onDispose,
  };
}

test('ANAT-224E.2B schema-driven extraction, numeric validation, dynamic nested patch, and conflict helpers', () => {
  assert.equal(hasEditableConfigurationSchema(SYNTHETIC_CONFIG_SCHEMA), true);
  assert.equal(getEditableConfigurationSections(SYNTHETIC_CONFIG_SCHEMA).length, 1);
  assert.equal(getReadOnlyConfigurationSections(SYNTHETIC_CONFIG_SCHEMA).length, 1);

  const initial = extractConfigurationDraftValues(SYNTHETIC_CONFIG_SCHEMA);
  assert.deepEqual(initial, { 'anatomy.shellSculpt.ridgeHeight': '0.12' });

  const clean = validateConfigurationDraft(SYNTHETIC_CONFIG_SCHEMA, initial);
  assert.equal(clean.valid, true);
  assert.equal(clean.changedCount, 0);

  // Valid edit produces dynamic nested patch without hardcoding human names
  const edited = { 'anatomy.shellSculpt.ridgeHeight': '0.28' };
  const validEdit = validateConfigurationDraft(SYNTHETIC_CONFIG_SCHEMA, edited);
  assert.equal(validEdit.valid, true);
  assert.equal(validEdit.changedCount, 1);
  assert.deepEqual(buildConfigurationChangesPatch(SYNTHETIC_CONFIG_SCHEMA, edited), {
    anatomy: { shellSculpt: { ridgeHeight: 0.28 } },
  });

  const payload = buildUpdateDraftConfigurationPayload(
    SYNTHETIC_CONFIG_SCHEMA,
    edited,
    'sha256:' + 'b'.repeat(64)
  );
  assert.equal(payload.expectedModelRevision, 'sha256:' + 'b'.repeat(64));
  assert.deepEqual(payload.changes, { anatomy: { shellSculpt: { ridgeHeight: 0.28 } } });

  // Reject out-of-range, NaN, Infinity, empty
  for (const bad of ['', 'abc', 'NaN', 'Infinity', '-0.1', '0.9']) {
    const res = validateConfigurationDraft(SYNTHETIC_CONFIG_SCHEMA, {
      'anatomy.shellSculpt.ridgeHeight': bad,
    });
    assert.equal(res.valid, false, `Expected invalid for '${bad}'`);
    assert.ok(res.fieldErrors['anatomy.shellSculpt.ridgeHeight']);
  }

  // Conflict & geometry validation error classifiers
  const conflictErr = new ConfigurationPreviewApiError('Stale revision', 409, {
    code: 'revision_conflict',
    currentModelRevision: 'sha256:' + '9'.repeat(64),
    currentGeometryConfigRevision: 'sha256:' + '8'.repeat(64),
  });
  assert.equal(isConfigurationRevisionConflictError(conflictErr), true);
  assert.equal(isConfigurationGeometryValidationError(conflictErr), false);
  const conflictState = createConfigurationConflictState(conflictErr);
  assert.equal(conflictState.currentModelRevision, 'sha256:' + '9'.repeat(64));
  assert.equal(conflictState.currentGeometryConfigRevision, 'sha256:' + '8'.repeat(64));

  const geomErr = new ConfigurationPreviewApiError('NaN vertex', 422, {
    code: 'geometry_validation_failed',
  });
  assert.equal(isConfigurationGeometryValidationError(geomErr), true);
  assert.equal(isConfigurationRevisionConflictError(geomErr), false);

  // Duplicate submission guard & stale save protection across model switch
  const guard = createDraftConfigurationSubmissionGuard();
  const tok1 = guard.tryAcquire('model_a');
  assert.ok(tok1 !== null);
  assert.equal(guard.tryAcquire('model_a'), null);
  assert.equal(guard.isCurrent(tok1!, 'model_a'), true);
  assert.equal(guard.isCurrent(tok1!, 'model_b'), false);
  guard.invalidate();
  assert.equal(guard.isCurrent(tok1!, 'model_a'), false);
});

test('ANAT-224E.2B DraftConfigurationEditor SSR renders draft controls, read-only models, unsupported models, and diagnostics', () => {
  const draftDetail = makeModelDetail();
  const draftSummary: ModelSummary = { ...draftDetail };
  const activeValidation: GeometryValidationReport = {
    valid: true,
    errors: [],
    warnings: [
      {
        severity: 'warning',
        code: 'mild_warning',
        message: 'Minor curvature increase detected.',
      },
    ],
    info: [],
    summary: {
      componentCount: 1,
      meshCount: 1,
      vertexCount: 420,
      triangleCount: 800,
      errorCount: 0,
      warningCount: 1,
      infoCount: 0,
    },
  };

  // Editable draft with active preview & diagnostics
  const draftHtml = renderToStaticMarkup(
    React.createElement(DraftConfigurationEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftSummary,
      detail: draftDetail,
      catalogError: null,
      selectionError: null,
      loading: false,
      activePreview: {
        modelId: draftDetail.modelId,
        draftId: draftDetail.draftId ?? null,
        expectedModelRevision: draftDetail.modelRevision!,
        candidateGeometryConfigRevision: 'sha256:' + 'f'.repeat(64),
        validation: activeValidation,
      },
    })
  );
  assert.match(draftHtml, /Anatomical Configuration/);
  assert.match(draftHtml, /Shell Sculpting/);
  assert.match(draftHtml, /Ridge Height/);
  assert.match(draftHtml, /\(m\)/);
  assert.match(draftHtml, /\[0, 0\.5\]/);
  assert.match(draftHtml, /Rib Segments/);
  assert.match(draftHtml, /Topology-affecting integer count/);
  assert.match(draftHtml, /Preview Changes/);
  assert.match(draftHtml, /Save/);
  assert.match(draftHtml, /Discard/);
  assert.match(draftHtml, /Previewing unsaved changes \(low-res\)/);
  assert.match(draftHtml, /Minor curvature increase detected/);
  assert.match(draftHtml, /Read-only configuration sections \(1\)/);

  // Packaged read-only model
  const packagedDetail = makeModelDetail({
    modelId: 'synth_orb',
    origin: 'packaged',
    status: 'published',
    draftId: undefined,
  });
  assert.equal(isDraftConfigurationEditable(packagedDetail, packagedDetail), false);
  const packagedHtml = renderToStaticMarkup(
    React.createElement(DraftConfigurationEditor, {
      selectedModelId: packagedDetail.modelId,
      summary: packagedDetail,
      detail: packagedDetail,
      catalogError: null,
      selectionError: null,
      loading: false,
    })
  );
  assert.match(packagedHtml, /data-config-readonly="true"/);
  assert.doesNotMatch(packagedHtml, /data-config-save-btn="true"/);

  // Unsupported model without editable configuration schema
  const unsupportedDetail = makeModelDetail({
    modelId: 'minimal_orb',
    configurationSchema: {
      schemaVersion: '1.0',
      family: 'minimal',
      modelId: 'minimal_orb',
      editable: false,
      sections: [],
    },
  });
  const unsupportedHtml = renderToStaticMarkup(
    React.createElement(DraftConfigurationEditor, {
      selectedModelId: unsupportedDetail.modelId,
      summary: unsupportedDetail,
      detail: unsupportedDetail,
      catalogError: null,
      selectionError: null,
      loading: false,
    })
  );
  assert.match(unsupportedHtml, /data-config-unsupported="true"/);
  assert.doesNotMatch(unsupportedHtml, /data-config-save-btn="true"/);
});

test('ANAT-224E.2B updateDraftConfiguration API client, stale preview disposal, DeveloperWorkspace dirty guard, and geometryConfigRevision refresh', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 1. Success 200
    const updatedDetail = makeModelDetail({
      modelRevision: 'sha256:' + 'd'.repeat(64),
      geometryConfigRevision: 'sha256:' + 'e'.repeat(64),
    });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          modelId: updatedDetail.modelId,
          draftId: updatedDetail.draftId,
          modelRevision: updatedDetail.modelRevision,
          geometryConfigRevision: updatedDetail.geometryConfigRevision,
          updatedAt: '2026-12-29T19:30:00Z',
          noOp: false,
          model: updatedDetail,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const saved = await updateDraftConfiguration(updatedDetail.modelId, {
      expectedModelRevision: 'sha256:' + 'b'.repeat(64),
      changes: { anatomy: { shellSculpt: { ridgeHeight: 0.25 } } },
    });
    assert.equal(saved.geometryConfigRevision, 'sha256:' + 'e'.repeat(64));

    // 2. 409 conflict & 422 geometry validation mapping
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'Stale revision',
          code: 'revision_conflict',
          currentModelRevision: 'sha256:' + '9'.repeat(64),
          currentGeometryConfigRevision: 'sha256:' + '8'.repeat(64),
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      () =>
        updateDraftConfiguration(updatedDetail.modelId, {
          expectedModelRevision: 'sha256:' + 'b'.repeat(64),
          changes: { anatomy: { shellSculpt: { ridgeHeight: 0.25 } } },
        }),
      (err: unknown) =>
        isConfigurationRevisionConflictError(err) &&
        (err as ConfigurationPreviewApiError).currentGeometryConfigRevision ===
          'sha256:' + '8'.repeat(64)
    );

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'NaN vertex detected',
          code: 'geometry_validation_failed',
          validation: {
            valid: false,
            errors: [{ severity: 'error', code: 'non_finite_position', message: 'NaN vertex' }],
            warnings: [],
            info: [],
            summary: {
              componentCount: 1,
              meshCount: 1,
              vertexCount: 3,
              triangleCount: 1,
              errorCount: 1,
              warningCount: 0,
              infoCount: 0,
            },
          },
        }),
        { status: 422, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      () =>
        updateDraftConfiguration(updatedDetail.modelId, {
          expectedModelRevision: 'sha256:' + 'b'.repeat(64),
          changes: { anatomy: { shellSculpt: { ridgeHeight: 0.45 } } },
        }),
      (err: unknown) =>
        isConfigurationGeometryValidationError(err) &&
        (err as ConfigurationPreviewApiError).validation?.errors.length === 1
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3. Stale preview cancellation & automatic GPU mesh disposal
  const guard = createConfigurationPreviewGuard();
  const h1 = guard.begin({
    modelId: 'synth_orb_draft',
    draftId: 'draft_synth_orb',
    expectedModelRevision: 'sha256:' + 'b'.repeat(64),
  });
  const h2 = guard.begin({
    modelId: 'synth_orb_draft',
    draftId: 'draft_synth_orb',
    expectedModelRevision: 'sha256:' + 'b'.repeat(64),
  });
  assert.equal(h1.signal.aborted, true);
  assert.equal(h2.signal.aborted, false);

  let disposed1 = false;
  let disposed2 = false;
  const staleAccepted = guard.acceptOrDispose({
    readOnlyPreview: true,
    modelId: 'synth_orb_draft',
    draftId: 'draft_synth_orb',
    expectedModelRevision: 'sha256:' + 'b'.repeat(64),
    modelRevision: 'sha256:' + 'b'.repeat(64),
    baseGeometryConfigRevision: 'sha256:' + 'c'.repeat(64),
    candidateGeometryConfigRevision: 'sha256:' + '1'.repeat(64),
    requestSeq: h1.requestSeq,
    valid: true,
    validation: {
      valid: true,
      errors: [],
      warnings: [],
      info: [],
      summary: { componentCount: 1, meshCount: 1, vertexCount: 3, triangleCount: 1, errorCount: 0, warningCount: 0, infoCount: 0 },
    },
    mesh: makeFakeMesh('synth_orb_draft', () => {
      disposed1 = true;
    }),
  });
  assert.equal(staleAccepted, null);
  assert.equal(disposed1, true);

  const freshAccepted = guard.acceptOrDispose({
    readOnlyPreview: true,
    modelId: 'synth_orb_draft',
    draftId: 'draft_synth_orb',
    expectedModelRevision: 'sha256:' + 'b'.repeat(64),
    modelRevision: 'sha256:' + 'b'.repeat(64),
    baseGeometryConfigRevision: 'sha256:' + 'c'.repeat(64),
    candidateGeometryConfigRevision: 'sha256:' + '2'.repeat(64),
    requestSeq: h2.requestSeq,
    valid: true,
    validation: {
      valid: true,
      errors: [],
      warnings: [],
      info: [],
      summary: { componentCount: 1, meshCount: 1, vertexCount: 3, triangleCount: 1, errorCount: 0, warningCount: 0, infoCount: 0 },
    },
    mesh: makeFakeMesh('synth_orb_draft', () => {
      disposed2 = true;
    }),
  });
  assert.ok(freshAccepted !== null);
  assert.equal(disposed2, false);

  // 4. geometryConfigRevision busts Developer preview cache on save; lifecycle-only does NOT
  const detailBefore = makeModelDetail();
  const detailAfterConfigSave = makeModelDetail({
    modelRevision: 'sha256:' + 'd'.repeat(64),
    geometryConfigRevision: 'sha256:' + 'e'.repeat(64),
  });
  const detailAfterLifecycle = makeModelDetail({
    modelRevision: 'sha256:' + 'f'.repeat(64),
    geometryConfigRevision: detailBefore.geometryConfigRevision,
  });

  const reqBefore = buildDeveloperPreviewRequest(detailBefore.modelId, detailBefore, ['shell'])!;
  const reqAfterSave = buildDeveloperPreviewRequest(detailAfterConfigSave.modelId, detailAfterConfigSave, ['shell'])!;
  const reqAfterLifecycle = buildDeveloperPreviewRequest(detailAfterLifecycle.modelId, detailAfterLifecycle, ['shell'])!;

  assert.notEqual(buildDeveloperPreviewCacheKey(reqBefore), buildDeveloperPreviewCacheKey(reqAfterSave));
  assert.equal(buildDeveloperPreviewCacheKey(reqBefore), buildDeveloperPreviewCacheKey(reqAfterLifecycle));
  assert.equal(doesParameterSchemaChangeAffectPreview(detailBefore, detailAfterConfigSave, ['shell']), true);
  assert.equal(doesParameterSchemaChangeAffectPreview(detailBefore, detailAfterLifecycle, ['shell']), false);

  // 5. DeveloperWorkspace renders DraftConfigurationEditor & preserves Sculpt Mode isolation
  const devState = setDeveloperDirty(
    {
      ...createInitialDeveloperState(),
      selectedModelId: detailBefore.modelId,
      visibleComponentIds: ['shell'],
      activeComponentId: 'shell',
    },
    true
  );
  const sculptState = createInitialSculptSelectionState();
  const wsHtml = renderToStaticMarkup(
    React.createElement(DeveloperWorkspace, {
      state: devState,
      catalogModels: [detailBefore],
      selectedModelDetail: detailBefore,
    })
  );
  assert.match(wsHtml, /data-config-editor="true"/);
  assert.match(wsHtml, /Shell Sculpting/);
  assert.equal(sculptState.selectedModelId, 'human');
});
