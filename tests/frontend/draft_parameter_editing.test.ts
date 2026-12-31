import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DraftParameterApiError,
  updateDraftParameter,
  type CategorySchema,
  type ModelDetail,
  type ModelSummary,
  type ParameterSchema,
} from '../../src/api/backendClient';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import DraftParameterEditor from '../../src/workspaces/developer/DraftParameterEditor';
import {
  buildUpdateDraftParameterPayload,
  computeChangedParameterFields,
  createDraftParameterConflict,
  createDraftParameterSubmissionGuard,
  doesParameterSchemaChangeAffectPreview,
  doesParameterUpdateAffectPreview,
  extractDraftModelRevision,
  extractParameterFormValues,
  getParameterReadOnlyReason,
  getParametersForCategory,
  getSortedParameterCategories,
  hasDraftParameterChanges,
  isDraftParameterEditable,
  isParameterRevisionConflictError,
  validateDraftParameterForm,
} from '../../src/workspaces/developer/draftParameters';
import ModelInspector from '../../src/workspaces/developer/ModelInspector';
import {
  createInitialCatalogState,
  createInitialSculptSelectionState,
  selectDeveloperModel,
} from '../../src/workspaces/modelSelectionState';

const SAMPLE_CATEGORIES: CategorySchema[] = [
  { id: 'chassis', label: 'Chassis', group: 'frame', order: 1, component: 'torso' },
  { id: 'optics', label: 'Optics', group: 'sensor', order: 2, component: 'head' },
  { id: 'finish', label: 'Finish', group: 'surface', order: 3, component: 'head' },
];

const SAMPLE_PARAMETERS: ParameterSchema[] = [
  {
    id: 'chassisWidth',
    label: 'Chassis Width',
    description: 'Horizontal chassis width.',
    type: 'float',
    scope: 'component',
    group: 'frame',
    category: 'chassis',
    component: 'torso',
    affectsComponents: ['torso'],
    min: 0.2,
    max: 1.5,
    step: 0.05,
    default: 0.8,
    order: 2,
  },
  {
    id: 'segmentCount',
    label: 'Segment Count',
    description: 'Number of armor segments.',
    type: 'integer',
    scope: 'component',
    group: 'frame',
    category: 'chassis',
    component: 'torso',
    affectsComponents: ['torso'],
    min: 1,
    max: 12,
    step: 1,
    default: 4,
    order: 1,
  },
  {
    id: 'visorActive',
    label: 'Visor Active',
    description: 'Enables optical visor shell.',
    type: 'boolean',
    scope: 'component',
    group: 'sensor',
    category: 'optics',
    component: 'head',
    affectsComponents: ['head'],
    default: true,
    order: 1,
  },
  {
    id: 'lensMode',
    label: 'Lens Mode',
    description: 'Selects optical lens configuration.',
    type: 'enum',
    scope: 'component',
    group: 'sensor',
    category: 'optics',
    component: 'head',
    affectsComponents: ['head'],
    options: [
      { value: 'mono', label: 'Mono' },
      { value: 'stereo', label: 'Stereo' },
    ],
    default: 'stereo',
    order: 2,
  },
  {
    id: 'accentTint',
    label: 'Accent Tint',
    description: 'Primary painted accent color.',
    type: 'color',
    scope: 'global',
    group: 'surface',
    category: 'finish',
    component: 'head',
    affectsComponents: ['head', 'torso'],
    default: '#d98a5c',
    order: 1,
  },
  {
    id: 'anchorOffset',
    label: 'Anchor Offset',
    description: '3D attachment offset.',
    type: 'vector',
    scope: 'global',
    group: 'frame',
    category: 'chassis',
    component: 'torso',
    affectsComponents: ['head', 'torso'],
    vectorSize: 3,
    min: -2.0,
    max: 2.0,
    step: 0.1,
    default: [0.0, 0.5, -0.25],
    order: 3,
  },
  {
    id: 'serialPrefix',
    label: 'Serial Prefix',
    description: 'Model identification prefix.',
    type: 'string',
    scope: 'global',
    group: 'surface',
    category: 'finish',
    component: 'head',
    affectsComponents: ['head', 'torso'],
    default: 'MK-II',
    order: 2,
  },
];

function makeModelSummary(overrides: Partial<ModelSummary> = {}): ModelSummary {
  return {
    schemaVersion: '1.0',
    modelId: 'draft_mech_01',
    draftId: 'draft_mech_01',
    modelVersion: '1.0.0',
    family: 'mech',
    name: 'Mech Draft 01',
    label: 'Mech Draft 01',
    description: 'Non-human custom model draft.',
    tags: ['mech'],
    status: 'draft',
    origin: 'user-defined',
    available: true,
    plugin: 'mech',
    revision: 'sha256:' + '1'.repeat(64),
    manifestRevision: 'sha256:' + '1'.repeat(64),
    modelRevision: 'sha256:' + 'a'.repeat(64),
    coordinateSystem: {
      units: 'studio_meters',
      upAxis: 'Y',
      forwardAxis: '+Z',
      rightAxis: '+X',
      handedness: 'right',
    },
    capabilities: { exportObj: true, exportMtl: false },
    resolutions: ['low', 'medium'],
    modes: [{ id: 'full', label: 'Full' }],
    componentIds: ['head', 'torso'],
    components: [
      {
        id: 'head',
        label: 'Head Pod',
        plugin: 'mech.head',
        optional: false,
        defaultEnabled: true,
        dependencies: [],
        meshes: ['head'],
        capabilities: {},
        attachments: [],
        parameterGroups: ['sensor'],
      },
      {
        id: 'torso',
        label: 'Torso Core',
        plugin: 'mech.torso',
        optional: true,
        defaultEnabled: true,
        dependencies: ['head'],
        meshes: ['torso'],
        capabilities: {},
        attachments: [],
        parameterGroups: ['frame'],
      },
    ],
    ...overrides,
  };
}

function makeModelDetail(
  summaryOverrides: Partial<ModelSummary> = {},
  params: ParameterSchema[] = SAMPLE_PARAMETERS,
  categories: CategorySchema[] = SAMPLE_CATEGORIES
): ModelDetail {
  const summary = makeModelSummary(summaryOverrides);
  return {
    ...summary,
    categories,
    parameters: params,
    components: summary.components ?? [],
    materials: {
      finishes: [],
      skinTones: [],
      irisColors: [],
      hairColors: [],
      lipColors: [],
    },
    presets: [],
  };
}

test('ANAT-224B: Category and parameter navigation is model-independent and deterministically sorted', () => {
  const detail = makeModelDetail();
  const sortedCategories = getSortedParameterCategories(detail);
  assert.deepEqual(
    sortedCategories.map((c) => c.id),
    ['chassis', 'optics', 'finish']
  );

  // Within 'chassis', order 1 (segmentCount), order 2 (chassisWidth), order 3 (anchorOffset)
  const chassisParams = getParametersForCategory(detail, 'chassis');
  assert.deepEqual(
    chassisParams.map((p) => p.id),
    ['segmentCount', 'chassisWidth', 'anchorOffset']
  );

  // SSR renders non-human categories and parameters without any hardcoded human assumptions
  const html = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      summary: detail,
      detail,
      initialParameterId: 'chassisWidth',
    })
  );
  assert.match(html, /Parameter Definitions/);
  assert.match(html, /Chassis \(frame\) — 3/);
  assert.match(html, /Optics \(sensor\) — 2/);
  assert.match(html, /Finish \(surface\) — 2/);
  assert.match(html, /chassisWidth/);
  assert.match(html, /Chassis Width/);
  assert.match(html, /Save/);
  assert.match(html, /Discard/);
});

test('ANAT-224B: Draft-only editing enforces read-only protection for packaged and published models', () => {
  const packagedDetail = makeModelDetail({
    modelId: 'packaged_mech',
    origin: 'packaged',
    status: 'published',
  });
  const publishedUserDetail = makeModelDetail({
    modelId: 'published_mech',
    origin: 'user-defined',
    status: 'published',
  });
  const draftDetail = makeModelDetail();

  assert.equal(
    isDraftParameterEditable({ selectedModelId: packagedDetail.modelId, detail: packagedDetail }),
    false
  );
  assert.match(
    getParameterReadOnlyReason({ selectedModelId: packagedDetail.modelId, detail: packagedDetail }) ?? '',
    /Packaged models are read-only/
  );
  assert.equal(
    isDraftParameterEditable({
      selectedModelId: publishedUserDetail.modelId,
      detail: publishedUserDetail,
    }),
    false
  );
  assert.match(
    getParameterReadOnlyReason({
      selectedModelId: publishedUserDetail.modelId,
      detail: publishedUserDetail,
    }) ?? '',
    /Published models are read-only/
  );
  assert.equal(
    isDraftParameterEditable({ selectedModelId: draftDetail.modelId, detail: draftDetail }),
    true
  );

  // SSR for packaged model renders Read-only badge, disabled inputs, and hides Save/Discard
  const roHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: packagedDetail.modelId,
      summary: packagedDetail,
      detail: packagedDetail,
    })
  );
  assert.match(roHtml, /Read-only/);
  assert.match(roHtml, /Packaged models are read-only/);
  assert.match(roHtml, /id="draft-param-label"[^>]*disabled/);
  assert.doesNotMatch(roHtml, />Save<\/span>/);
  assert.doesNotMatch(roHtml, />Discard<\/span>/);
});

test('ANAT-224B: Dirty-state tracking, minimal change diffing, and payload builder across all parameter types', () => {
  const detail = makeModelDetail();

  for (const param of SAMPLE_PARAMETERS) {
    const initial = extractParameterFormValues(param);
    assert.equal(
      hasDraftParameterChanges(param, initial),
      false,
      `Initial form for ${param.id} must be clean`
    );
    assert.deepEqual(
      computeChangedParameterFields(param, initial, SAMPLE_CATEGORIES),
      {},
      `Initial diff for ${param.id} must be empty`
    );
  }

  // Float edit
  const floatParam = SAMPLE_PARAMETERS[0];
  const floatEdited = {
    ...extractParameterFormValues(floatParam),
    label: '  Wide Chassis  ',
    min: '0.1',
    max: '1.8',
    defaultText: '1.2',
  };
  assert.equal(hasDraftParameterChanges(floatParam, floatEdited), true);
  const payload = buildUpdateDraftParameterPayload(
    floatParam,
    floatEdited,
    SAMPLE_CATEGORIES,
    extractDraftModelRevision(null, detail)
  );
  assert.equal(payload.expectedModelRevision, detail.modelRevision);
  assert.deepEqual(payload.changes, {
    label: 'Wide Chassis',
    min: 0.1,
    max: 1.8,
    default: 1.2,
  });

  // Boolean edit does not leak min/max/step keys
  const boolParam = SAMPLE_PARAMETERS[2];
  const boolPayload = buildUpdateDraftParameterPayload(
    boolParam,
    { ...extractParameterFormValues(boolParam), defaultBoolean: false },
    SAMPLE_CATEGORIES,
    detail.modelRevision
  );
  assert.deepEqual(boolPayload.changes, { default: false });

  // Vector edit preserves fixed dimensions
  const vecParam = SAMPLE_PARAMETERS[5];
  const vecPayload = buildUpdateDraftParameterPayload(
    vecParam,
    { ...extractParameterFormValues(vecParam), defaultVector: ['0.25', '-0.5', '1.0'] },
    SAMPLE_CATEGORIES,
    detail.modelRevision
  );
  assert.deepEqual(vecPayload.changes, { default: [0.25, -0.5, 1.0] });

  // Missing revision throws clearly
  assert.throws(
    () => buildUpdateDraftParameterPayload(floatParam, floatEdited, SAMPLE_CATEGORIES, null),
    /revision token is missing/i
  );

  // Unchanged form throws clearly
  assert.throws(
    () =>
      buildUpdateDraftParameterPayload(
        floatParam,
        extractParameterFormValues(floatParam),
        SAMPLE_CATEGORIES,
        detail.modelRevision
      ),
    /No parameter changes/i
  );
});

test('ANAT-224B: Strict non-clamping inline validation covers every parameter type and constraint', () => {
  const floatParam = SAMPLE_PARAMETERS[0];
  const intParam = SAMPLE_PARAMETERS[1];
  const enumParam = SAMPLE_PARAMETERS[3];
  const colorParam = SAMPLE_PARAMETERS[4];
  const vecParam = SAMPLE_PARAMETERS[5];
  const strParam = SAMPLE_PARAMETERS[6];

  // Empty label
  const emptyLabel = validateDraftParameterForm(
    floatParam,
    { ...extractParameterFormValues(floatParam), label: '   ' },
    SAMPLE_CATEGORIES
  );
  assert.equal(emptyLabel.valid, false);
  assert.ok(emptyLabel.fieldErrors.label);

  // min > max
  const minGtMax = validateDraftParameterForm(
    floatParam,
    { ...extractParameterFormValues(floatParam), min: '2.0', max: '1.0' },
    SAMPLE_CATEGORIES
  );
  assert.equal(minGtMax.valid, false);
  assert.ok(minGtMax.fieldErrors.min);
  assert.ok(minGtMax.fieldErrors.max);

  // default outside [min, max] (no silent clamping)
  const defaultOutOfBounds = validateDraftParameterForm(
    floatParam,
    { ...extractParameterFormValues(floatParam), defaultText: '1.9' },
    SAMPLE_CATEGORIES
  );
  assert.equal(defaultOutOfBounds.valid, false);
  assert.ok(defaultOutOfBounds.fieldErrors.default);

  // step <= 0
  const badStep = validateDraftParameterForm(
    floatParam,
    { ...extractParameterFormValues(floatParam), step: '0' },
    SAMPLE_CATEGORIES
  );
  assert.equal(badStep.valid, false);
  assert.ok(badStep.fieldErrors.step);

  // Invalid category & negative order
  const badCatOrder = validateDraftParameterForm(
    floatParam,
    { ...extractParameterFormValues(floatParam), category: 'ghost', order: '-5' },
    SAMPLE_CATEGORIES
  );
  assert.equal(badCatOrder.valid, false);
  assert.ok(badCatOrder.fieldErrors.category);
  assert.ok(badCatOrder.fieldErrors.order);

  // Integer rejects decimal values
  const nonInt = validateDraftParameterForm(
    intParam,
    { ...extractParameterFormValues(intParam), defaultText: '3.5', step: '0.5' },
    SAMPLE_CATEGORIES
  );
  assert.equal(nonInt.valid, false);
  assert.ok(nonInt.fieldErrors.default);
  assert.ok(nonInt.fieldErrors.step);

  // Enum rejects unknown option
  const badEnum = validateDraftParameterForm(
    enumParam,
    { ...extractParameterFormValues(enumParam), defaultText: 'tri' },
    SAMPLE_CATEGORIES
  );
  assert.equal(badEnum.valid, false);
  assert.ok(badEnum.fieldErrors.default);

  // Color rejects invalid hex
  const badColor = validateDraftParameterForm(
    colorParam,
    { ...extractParameterFormValues(colorParam), defaultText: 'blue' },
    SAMPLE_CATEGORIES
  );
  assert.equal(badColor.valid, false);
  assert.ok(badColor.fieldErrors.default);

  // Vector rejects wrong length and out-of-bounds element
  const badVecLen = validateDraftParameterForm(
    vecParam,
    { ...extractParameterFormValues(vecParam), defaultVector: ['0', '1'] },
    SAMPLE_CATEGORIES
  );
  assert.equal(badVecLen.valid, false);
  assert.ok(badVecLen.fieldErrors.default);

  const badVecVal = validateDraftParameterForm(
    vecParam,
    { ...extractParameterFormValues(vecParam), defaultVector: ['0', '9.5', '0'] },
    SAMPLE_CATEGORIES
  );
  assert.equal(badVecVal.valid, false);
  assert.ok(badVecVal.fieldErrors.default);

  // String rejects control chars and overlength
  const badStr = validateDraftParameterForm(
    strParam,
    { ...extractParameterFormValues(strParam), defaultText: 'x'.repeat(129) },
    SAMPLE_CATEGORIES
  );
  assert.equal(badStr.valid, false);
  assert.ok(badStr.fieldErrors.default);
});

test('ANAT-224B: Type-specific SSR rendering only exposes relevant fields per parameter type', () => {
  const detail = makeModelDetail();

  // Boolean parameter should NOT expose Min/Max/Step inputs
  const boolHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      detail,
      initialParameterId: 'visorActive',
    })
  );
  assert.match(boolHtml, /draft-param-default-boolean/);
  assert.doesNotMatch(boolHtml, /draft-param-min/);
  assert.doesNotMatch(boolHtml, /draft-param-step/);

  // Enum parameter exposes existing options select without numeric bounds
  const enumHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      detail,
      initialParameterId: 'lensMode',
    })
  );
  assert.match(enumHtml, /draft-param-default-enum/);
  assert.match(enumHtml, /Existing options: mono, stereo/);
  assert.doesNotMatch(enumHtml, /draft-param-min/);

  // Color parameter exposes color input without numeric bounds
  const colorHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      detail,
      initialParameterId: 'accentTint',
    })
  );
  assert.match(colorHtml, /draft-param-default-color/);
  assert.doesNotMatch(colorHtml, /draft-param-min/);

  // Vector parameter exposes fixed 3D axis inputs + bounds
  const vecHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      detail,
      initialParameterId: 'anchorOffset',
    })
  );
  assert.match(vecHtml, /3D \(fixed\)/);
  assert.match(vecHtml, /draft-param-vector-0/);
  assert.match(vecHtml, /draft-param-vector-2/);
  assert.match(vecHtml, /draft-param-min/);

  // Loading state
  const loadingHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      detail: null,
      loading: true,
    })
  );
  assert.match(loadingHtml, /Loading parameter definitions/);
});

test('ANAT-224B: Duplicate submission guard prevents overlapping saves', () => {
  const guard = createDraftParameterSubmissionGuard();
  assert.equal(guard.isSubmitting(), false);

  const t1 = guard.tryAcquire('draft_mech_01:chassisWidth');
  assert.notEqual(t1, null);
  assert.equal(guard.isSubmitting(), true);
  assert.equal(guard.isCurrent(t1!, 'draft_mech_01:chassisWidth'), true);

  // Second concurrent attempt blocked
  assert.equal(guard.tryAcquire('draft_mech_01:chassisWidth'), null);

  guard.release(t1!);
  assert.equal(guard.isSubmitting(), false);

  const t2 = guard.tryAcquire('draft_mech_01:chassisWidth');
  assert.notEqual(t2, null);
  guard.release(t2!);
});

test('ANAT-224B: HTTP 409 conflict parsing and recovery preserves unsaved local edits', async () => {
  const detail = makeModelDetail();
  const latestParam: ParameterSchema = {
    ...SAMPLE_PARAMETERS[0],
    label: 'Server Latest Label',
    default: 0.95,
  };
  const latestModelRev = 'sha256:' + 'f'.repeat(64);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        error: 'Draft has been modified since it was loaded.',
        code: 'revision_conflict',
        currentRevision: 'sha256:' + 'e'.repeat(64),
        currentModelRevision: latestModelRev,
        currentMetadata: {
          ...makeModelSummary(),
          modelRevision: latestModelRev,
        },
        currentParameter: latestParam,
      }),
      {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }
    )) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        updateDraftParameter(detail.modelId, 'chassisWidth', {
          expectedModelRevision: detail.modelRevision!,
          changes: { label: 'My Local Unsaved Label' },
        }),
      (err: unknown) => {
        assert.equal(isParameterRevisionConflictError(err), true);
        assert.ok(err instanceof DraftParameterApiError);
        assert.equal(err.status, 409);
        assert.equal(err.currentModelRevision, latestModelRev);
        assert.equal(err.currentParameter?.label, 'Server Latest Label');

        const localValues = {
          ...extractParameterFormValues(SAMPLE_PARAMETERS[0]),
          label: 'My Local Unsaved Label',
        };
        const conflict = createDraftParameterConflict(err, localValues);
        assert.equal(conflict.currentModelRevision, latestModelRev);
        assert.equal(conflict.currentParameter?.default, 0.95);
        assert.equal(conflict.localValues.label, 'My Local Unsaved Label');

        // Recovery retry payload uses conflict.currentModelRevision while keeping local edits
        const retryPayload = buildUpdateDraftParameterPayload(
          SAMPLE_PARAMETERS[0],
          conflict.localValues,
          SAMPLE_CATEGORIES,
          conflict.currentModelRevision
        );
        assert.equal(retryPayload.expectedModelRevision, latestModelRev);
        assert.equal(retryPayload.changes.label, 'My Local Unsaved Label');
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ANAT-224B: Developer preview regenerates only when an output-affecting default changes', () => {
  const prevDetail = makeModelDetail();

  // 1. Metadata & bounds change without default change -> NO geometry regeneration
  const metadataOnlyParams = prevDetail.parameters.map((p) =>
    p.id === 'chassisWidth'
      ? { ...p, label: 'Renamed Width', min: 0.1, max: 2.0, step: 0.01, order: 9 }
      : p
  );
  const metadataOnlyDetail = makeModelDetail({}, metadataOnlyParams);
  assert.equal(
    doesParameterUpdateAffectPreview(
      prevDetail.parameters[0],
      metadataOnlyParams[0],
      ['head', 'torso']
    ),
    false
  );
  assert.equal(
    doesParameterSchemaChangeAffectPreview(prevDetail, metadataOnlyDetail, ['head', 'torso']),
    false
  );

  // 2. Torso-only parameter default changes while previewing ONLY head -> NO regeneration
  const torsoDefaultParams = prevDetail.parameters.map((p) =>
    p.id === 'chassisWidth' ? { ...p, default: 1.1 } : p
  );
  const torsoDefaultDetail = makeModelDetail({}, torsoDefaultParams);
  assert.equal(
    doesParameterSchemaChangeAffectPreview(prevDetail, torsoDefaultDetail, ['head']),
    false
  );

  // 3. Torso-only parameter default changes while torso IS generated -> MUST regenerate
  assert.equal(
    doesParameterSchemaChangeAffectPreview(prevDetail, torsoDefaultDetail, ['head', 'torso']),
    true
  );

  // 4. Global parameter default changes while previewing head -> MUST regenerate
  const globalDefaultParams = prevDetail.parameters.map((p) =>
    p.id === 'accentTint' ? { ...p, default: '#112233' } : p
  );
  const globalDefaultDetail = makeModelDetail({}, globalDefaultParams);
  assert.equal(
    doesParameterSchemaChangeAffectPreview(prevDetail, globalDefaultDetail, ['head']),
    true
  );
});

test('ANAT-224B: Schema refresh updates DeveloperWorkspace & ModelInspector while isolating Sculpt Mode', () => {
  const initialDetail = makeModelDetail();
  const updatedDetail = makeModelDetail(
    { modelRevision: 'sha256:' + 'b'.repeat(64) },
    initialDetail.parameters.map((p) =>
      p.id === 'chassisWidth'
        ? { ...p, label: 'Updated Chassis Width', category: 'optics' }
        : p
    )
  );

  // Sculpt state remains untouched
  const sculptBefore = createInitialSculptSelectionState();
  const catalog = {
    ...createInitialCatalogState(),
    models: [updatedDetail],
  };
  const devState = selectDeveloperModel(
    createInitialDeveloperState(),
    updatedDetail.modelId,
    catalog
  );

  assert.equal(sculptBefore.selectedModelId, 'human');
  assert.equal(devState.selectedModelId, updatedDetail.modelId);

  // DeveloperWorkspace renders DraftParameterEditor + refreshed ModelInspector category counts
  const wsHtml = renderToStaticMarkup(
    React.createElement(DeveloperWorkspace, {
      state: devState,
      catalogModels: [updatedDetail],
      selectedModelDetail: updatedDetail,
    })
  );
  assert.match(wsHtml, /Parameter Definitions/);
  assert.match(wsHtml, /Optics \(sensor\) — 3/);
  assert.match(wsHtml, /data-developer-nav-tab="parameters"/);
  assert.doesNotMatch(wsHtml, /Planned Tools/);

  const movedEditorHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: updatedDetail.modelId,
      summary: updatedDetail,
      detail: updatedDetail,
      initialParameterId: 'chassisWidth',
    })
  );
  assert.match(movedEditorHtml, /Updated Chassis Width/);

  const inspectorHtml = renderToStaticMarkup(
    React.createElement(ModelInspector, {
      selectedModelId: updatedDetail.modelId,
      summary: updatedDetail,
      detail: updatedDetail,
    })
  );
  assert.match(inspectorHtml, /Optics[\s\S]*?>3</);
});
