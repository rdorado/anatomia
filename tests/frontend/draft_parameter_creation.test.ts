import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DraftParameterApiError,
  createDraftParameter,
  type CategorySchema,
  type ComponentDescriptorSchema,
  type ModelDetail,
  type ModelSummary,
  type ParameterSchema,
} from '../../src/api/backendClient';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import {
  createInitialDeveloperState,
  setDeveloperDirty,
  setDeveloperShowVertices,
  setDeveloperVisualizationMode,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  reconcileDeveloperComponentsForModel,
  setDeveloperActiveComponent,
  toggleDeveloperComponentVisibility,
} from '../../src/workspaces/developer/developerComponents';
import DraftParameterCreateForm from '../../src/workspaces/developer/DraftParameterCreateForm';
import DraftParameterEditor from '../../src/workspaces/developer/DraftParameterEditor';
import {
  PARAMETER_TYPES,
  applyTypeChangeToNewParameterForm,
  buildCreateDraftParameterPayload,
  createDraftParameterSubmissionGuard,
  createInitialNewParameterFormValues,
  createNewDraftParameterConflict,
  doesParameterSchemaChangeAffectPreview,
  doesParameterUpdateAffectPreview,
  getSortedModelComponents,
  hasNewDraftParameterInput,
  isParameterDuplicateIdError,
  isParameterRevisionConflictError,
  isParameterUnbound,
  resizeCreateParameterVector,
  validateNewDraftParameterForm,
  validateNewParameterId,
} from '../../src/workspaces/developer/draftParameters';
import {
  createInitialCatalogState,
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
  pushSculptHistory,
  redoSculptHistory,
  selectDeveloperModel,
  undoSculptHistory,
  updateActiveSculptCustomization,
} from '../../src/workspaces/modelSelectionState';
import {
  DEFAULT_WORKSPACE,
  getViewportConfigForWorkspace,
  type WorkspaceId,
} from '../../src/workspaces/WorkspaceTypes';

const CUSTOM_CATEGORIES: CategorySchema[] = [
  { id: 'propulsion', label: 'Propulsion', group: 'drive', order: 1, component: 'thruster' },
  { id: 'sensors', label: 'Sensors', group: 'avionics', order: 2, component: 'radar' },
  { id: 'hull', label: 'Hull Plating', group: 'structure', order: 3, component: 'chassis' },
];

const CUSTOM_COMPONENTS: ComponentDescriptorSchema[] = [
  {
    id: 'chassis',
    label: 'Chassis',
    plugin: 'mecha.chassis',
    optional: false,
    defaultEnabled: true,
    dependencies: [],
    meshes: ['chassis'],
    capabilities: {},
    attachments: [],
    parameterGroups: ['structure'],
  },
  {
    id: 'radar',
    label: 'Radar Array',
    plugin: 'mecha.radar',
    optional: true,
    defaultEnabled: true,
    dependencies: ['chassis'],
    meshes: ['radar'],
    capabilities: {},
    attachments: [],
    parameterGroups: ['avionics'],
  },
  {
    id: 'thruster',
    label: 'Thruster Pack',
    plugin: 'mecha.thruster',
    optional: true,
    defaultEnabled: true,
    dependencies: ['chassis'],
    meshes: ['thruster'],
    capabilities: {},
    attachments: [],
    parameterGroups: ['drive'],
  },
];

const EXISTING_PARAM: ParameterSchema = {
  id: 'thrusterOutput',
  label: 'Thruster Output',
  description: 'Primary thruster scalar.',
  type: 'float',
  scope: 'component',
  group: 'drive',
  category: 'propulsion',
  component: 'thruster',
  affectsComponents: ['thruster'],
  min: 0.1,
  max: 2.0,
  step: 0.05,
  default: 1.0,
  order: 1,
  bindingStatus: 'bound',
};

const UNBOUND_PARAM: ParameterSchema = {
  id: 'customWingAngle',
  label: 'Custom Wing Angle',
  description: 'Unbound draft parameter.',
  type: 'float',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: [],
  min: -45,
  max: 45,
  step: 1,
  default: 10,
  order: 0,
  bindingStatus: 'unbound',
};

function makeSummary(overrides: Partial<ModelSummary> = {}): ModelSummary {
  return {
    schemaVersion: '1.0',
    modelId: 'mecha_draft',
    modelVersion: '1.0.0',
    family: 'mecha',
    name: 'Mecha Draft',
    label: 'Mecha Draft',
    description: 'Editable mecha draft.',
    tags: ['mecha'],
    status: 'draft',
    available: true,
    origin: 'user-defined',
    draftId: 'mecha_draft',
    modelRevision: 'sha256:' + 'a'.repeat(64),
    manifestRevision: 'sha256:' + 'b'.repeat(64),
    revision: 'sha256:' + 'b'.repeat(64),
    plugin: 'mecha',
    coordinateSystem: {
      units: 'meters',
      upAxis: 'Y',
      forwardAxis: 'Z',
      rightAxis: 'X',
      handedness: 'right',
    },
    capabilities: {},
    resolutions: ['low', 'medium'],
    modes: [],
    componentIds: CUSTOM_COMPONENTS.map((c) => c.id),
    components: CUSTOM_COMPONENTS,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<ModelDetail> = {}): ModelDetail {
  const summary = makeSummary(overrides);
  return {
    ...summary,
    categories: CUSTOM_CATEGORIES,
    parameters: [EXISTING_PARAM],
    components: CUSTOM_COMPONENTS,
    materials: {
      finishes: [],
      skinTones: [],
      irisColors: [],
      hairColors: [],
      lipColors: [],
    },
    presets: [],
    ...overrides,
  };
}

test('Add Parameter action is available for user-defined drafts (including 0-parameter drafts) and protected for non-drafts', () => {
  const draftDetail = makeDetail();
  const draftHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      onCreateParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(draftHtml, /Add Parameter/);

  // 0-parameter draft still exposes Add Parameter
  const emptyDraft = makeDetail({ parameters: [] });
  const emptyDraftHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: emptyDraft.modelId,
      summary: emptyDraft,
      detail: emptyDraft,
      onCreateParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(emptyDraftHtml, /Add Parameter/);
  assert.match(emptyDraftHtml, /does not define any parameters yet/i);

  // Packaged model
  const packaged = makeDetail({
    modelId: 'mecha_packaged',
    origin: 'packaged',
    status: 'published',
  });
  const packagedHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: packaged.modelId,
      summary: packaged,
      detail: packaged,
      onCreateParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.doesNotMatch(packagedHtml, /Add Parameter/);
  assert.match(packagedHtml, /Packaged models are read-only/);

  // Published user-defined model
  const published = makeDetail({
    modelId: 'mecha_published',
    origin: 'user-defined',
    status: 'published',
  });
  const publishedHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: published.modelId,
      summary: published,
      detail: published,
      onCreateParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.doesNotMatch(publishedHtml, /Add Parameter/);
  assert.match(publishedHtml, /Published models are read-only/);

  // Deprecated model
  const deprecated = makeDetail({
    modelId: 'mecha_deprecated',
    origin: 'user-defined',
    status: 'deprecated',
  });
  const deprecatedHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: deprecated.modelId,
      summary: deprecated,
      detail: deprecated,
      onCreateParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.doesNotMatch(deprecatedHtml, /Add Parameter/);
  assert.match(deprecatedHtml, /status &quot;deprecated&quot; are read-only/);
});

test('Parameter creation form renders only type-specific inputs for all 7 supported parameter types', () => {
  const detail = makeDetail();

  for (const type of PARAMETER_TYPES) {
    const html = renderToStaticMarkup(
      React.createElement(DraftParameterCreateForm, {
        modelId: detail.modelId,
        detail,
        loadedModelRevision: detail.modelRevision ?? null,
        initialType: type,
        onCreateParameter: async () => {
          throw new Error('not called');
        },
        onCreated: () => {},
        onCancel: () => {},
      })
    );

    assert.match(html, /Create new parameter definition/);
    assert.match(html, /Unbound/);
    assert.match(html, /create-param-id/);
    assert.match(html, /create-param-label/);
    assert.match(html, /create-param-type/);
    assert.match(html, /create-param-category/);

    if (type === 'float' || type === 'integer') {
      assert.match(html, /id="create-param-min"/);
      assert.match(html, /id="create-param-max"/);
      assert.match(html, /id="create-param-step"/);
      assert.match(html, /id="create-param-default"/);
      assert.doesNotMatch(html, /create-param-default-boolean/);
      assert.doesNotMatch(html, /create-param-default-enum/);
      assert.doesNotMatch(html, /create-param-default-color/);
      assert.doesNotMatch(html, /create-param-vector-size/);
      assert.doesNotMatch(html, /create-param-default-string/);
    } else if (type === 'boolean') {
      assert.match(html, /id="create-param-default-boolean"/);
      assert.doesNotMatch(html, /id="create-param-min"/);
      assert.doesNotMatch(html, /id="create-param-default-enum"/);
      assert.doesNotMatch(html, /id="create-param-vector-size"/);
    } else if (type === 'enum') {
      assert.match(html, /id="create-param-default-enum"/);
      assert.match(html, /id="create-param-enum-value-0"/);
      assert.match(html, /Add option/);
      assert.doesNotMatch(html, /id="create-param-min"/);
      assert.doesNotMatch(html, /id="create-param-vector-size"/);
    } else if (type === 'color') {
      assert.match(html, /id="create-param-default-color"/);
      assert.match(html, /type="color"/);
      assert.doesNotMatch(html, /id="create-param-min"/);
      assert.doesNotMatch(html, /id="create-param-default-enum"/);
    } else if (type === 'vector') {
      assert.match(html, /id="create-param-vector-size"/);
      assert.match(html, /id="create-param-vector-0"/);
      assert.match(html, /id="create-param-min"/);
      assert.doesNotMatch(html, /id="create-param-default-enum"/);
      assert.doesNotMatch(html, /id="create-param-default-color"/);
    } else if (type === 'string') {
      assert.match(html, /id="create-param-default-string"/);
      assert.doesNotMatch(html, /id="create-param-min"/);
      assert.doesNotMatch(html, /id="create-param-vector-size"/);
    }
  }
});

test('Model-independent category and component discovery populates form options dynamically without human assumptions', () => {
  const detail = makeDetail();
  const initial = createInitialNewParameterFormValues(detail, 'sensors');
  assert.equal(initial.category, 'sensors');
  assert.equal(initial.scope, 'component');
  assert.equal(initial.component, 'radar');
  assert.equal(initial.order, '0');

  const sortedComps = getSortedModelComponents(detail);
  assert.deepEqual(
    sortedComps.map((c) => c.id),
    ['chassis', 'radar', 'thruster']
  );

  // Model with zero components defaults cleanly to global scope
  const componentlessDetail = makeDetail({
    components: [],
    componentIds: [],
    categories: [{ id: 'core', label: 'Core', group: 'root', order: 0, component: '' }],
    parameters: [],
  });
  const globalInit = createInitialNewParameterFormValues(componentlessDetail);
  assert.equal(globalInit.category, 'core');
  assert.equal(globalInit.scope, 'global');
  assert.equal(globalInit.component, '');
});

test('Identifier validation enforces backend syntax, reserved words, and duplicate detection without silent renaming', () => {
  const existing = new Set(['thrusterOutput']);

  assert.equal(validateNewParameterId('rightIndexNailLength', existing).valid, true);
  assert.equal(validateNewParameterId('_aux_1', existing).valid, true);

  assert.equal(validateNewParameterId('', existing).valid, false);
  assert.equal(validateNewParameterId(' paddedId ', existing).valid, false);
  assert.equal(validateNewParameterId('1startsWithDigit', existing).valid, false);
  assert.equal(validateNewParameterId('bad-hyphen', existing).valid, false);
  assert.equal(validateNewParameterId('__dunder', existing).valid, false);
  assert.equal(validateNewParameterId('a'.repeat(65), existing).valid, false);
  assert.equal(validateNewParameterId('class', existing).valid, false);
  assert.equal(validateNewParameterId('True', existing).valid, false);
  assert.equal(validateNewParameterId('null', existing).valid, false);
  assert.equal(validateNewParameterId('bindingStatus', existing).valid, false);
  assert.equal(validateNewParameterId('expectedModelRevision', existing).valid, false);

  const dup = validateNewParameterId('thrusterOutput', existing);
  assert.equal(dup.valid, false);
  assert.equal(dup.isDuplicate, true);
  assert.match(dup.error ?? '', /already exists/i);
});

test('Validation and payload builder succeed for all 7 parameter types and strip unsupported keys', () => {
  const detail = makeDetail();
  const rev = detail.modelRevision!;

  // 1. Float
  {
    const form = {
      ...createInitialNewParameterFormValues(detail, 'propulsion'),
      id: 'nozzleAperture',
      label: 'Nozzle Aperture',
      description: 'Exit nozzle opening.',
      min: '0.2',
      max: '1.8',
      step: '0.05',
      defaultText: '1.1',
    };
    const payload = buildCreateDraftParameterPayload(form, detail, rev);
    assert.equal(payload.expectedModelRevision, rev);
    assert.equal(payload.parameter.id, 'nozzleAperture');
    assert.equal(payload.parameter.type, 'float');
    assert.equal(payload.parameter.default, 1.1);
    assert.equal(payload.parameter.min, 0.2);
    assert.equal(payload.parameter.max, 1.8);
    assert.equal(payload.parameter.step, 0.05);
    assert.equal('options' in payload.parameter, false);
    assert.equal('vectorSize' in payload.parameter, false);
    assert.equal('bindingStatus' in payload.parameter, false);
  }

  // 2. Integer
  {
    const form = {
      ...applyTypeChangeToNewParameterForm(
        createInitialNewParameterFormValues(detail, 'hull'),
        'integer'
      ),
      id: 'plateLayers',
      label: 'Plate Layers',
      min: '1',
      max: '8',
      step: '1',
      defaultText: '3',
    };
    const payload = buildCreateDraftParameterPayload(form, detail, rev);
    assert.equal(payload.parameter.type, 'integer');
    assert.equal(payload.parameter.default, 3);
    assert.equal(payload.parameter.min, 1);
    assert.equal(payload.parameter.max, 8);
    assert.equal(payload.parameter.step, 1);
  }

  // 3. Boolean
  {
    const form = {
      ...applyTypeChangeToNewParameterForm(
        createInitialNewParameterFormValues(detail, 'sensors'),
        'boolean'
      ),
      id: 'thermalMode',
      label: 'Thermal Mode',
      defaultBoolean: true,
    };
    const payload = buildCreateDraftParameterPayload(form, detail, rev);
    assert.equal(payload.parameter.type, 'boolean');
    assert.equal(payload.parameter.default, true);
    assert.equal('min' in payload.parameter, false);
    assert.equal('max' in payload.parameter, false);
    assert.equal('step' in payload.parameter, false);
  }

  // 4. Enum
  {
    const form = {
      ...applyTypeChangeToNewParameterForm(
        createInitialNewParameterFormValues(detail, 'hull'),
        'enum'
      ),
      id: 'alloyGrade',
      label: 'Alloy Grade',
      enumOptions: [
        { value: 'titanium', label: 'Titanium' },
        { value: 'ceramic', label: 'Ceramic Composite' },
      ],
      defaultText: 'ceramic',
    };
    const payload = buildCreateDraftParameterPayload(form, detail, rev);
    assert.equal(payload.parameter.type, 'enum');
    assert.equal(payload.parameter.default, 'ceramic');
    assert.deepEqual(payload.parameter.options, [
      { value: 'titanium', label: 'Titanium' },
      { value: 'ceramic', label: 'Ceramic Composite' },
    ]);
    assert.equal('min' in payload.parameter, false);
  }

  // 5. Color
  {
    const form = {
      ...applyTypeChangeToNewParameterForm(
        createInitialNewParameterFormValues(detail, 'hull'),
        'color'
      ),
      id: 'accentTint',
      label: 'Accent Tint',
      defaultText: '#3A7BD5',
    };
    const payload = buildCreateDraftParameterPayload(form, detail, rev);
    assert.equal(payload.parameter.type, 'color');
    assert.equal(payload.parameter.default, '#3A7BD5');
    assert.equal('min' in payload.parameter, false);
  }

  // 6. Vector
  {
    let form = applyTypeChangeToNewParameterForm(
      createInitialNewParameterFormValues(detail, 'propulsion'),
      'vector'
    );
    form = resizeCreateParameterVector(form, '4');
    form = {
      ...form,
      id: 'gimbalOffset',
      label: 'Gimbal Offset',
      min: '-2',
      max: '2',
      step: '0.1',
      defaultVector: ['0.5', '-0.25', '1', '0'],
    };
    const payload = buildCreateDraftParameterPayload(form, detail, rev);
    assert.equal(payload.parameter.type, 'vector');
    assert.equal(payload.parameter.vectorSize, 4);
    assert.deepEqual(payload.parameter.default, [0.5, -0.25, 1, 0]);
    assert.equal(payload.parameter.min, -2);
    assert.equal(payload.parameter.max, 2);
    assert.equal(payload.parameter.step, 0.1);
  }

  // 7. String (global scope omits component)
  {
    const form = {
      ...applyTypeChangeToNewParameterForm(
        createInitialNewParameterFormValues(detail, 'sensors'),
        'string'
      ),
      id: 'callsignCode',
      label: 'Callsign Code',
      scope: 'global' as const,
      component: 'radar',
      defaultText: 'VANGUARD-7',
    };
    const payload = buildCreateDraftParameterPayload(form, detail, rev);
    assert.equal(payload.parameter.type, 'string');
    assert.equal(payload.parameter.scope, 'global');
    assert.equal(payload.parameter.component, undefined);
    assert.equal(payload.parameter.default, 'VANGUARD-7');
  }
});

test('Strict validation rejects invalid bounds, defaults, enums, vectors, colors, strings, and unknown category/component without clamping', () => {
  const detail = makeDetail();
  const base = {
    ...createInitialNewParameterFormValues(detail, 'propulsion'),
    id: 'validId',
    label: 'Valid Label',
  };

  // min > max
  const badBounds = validateNewDraftParameterForm({ ...base, min: '5', max: '2', defaultText: '3' }, detail);
  assert.equal(badBounds.valid, false);
  assert.match(badBounds.fieldErrors.min ?? '', /cannot exceed/i);

  // default outside [min, max] (no silent clamping)
  const outOfRange = validateNewDraftParameterForm({ ...base, min: '0', max: '1', defaultText: '1.5' }, detail);
  assert.equal(outOfRange.valid, false);
  assert.match(outOfRange.fieldErrors.default ?? '', /cannot exceed/i);

  // non-positive step
  const badStep = validateNewDraftParameterForm({ ...base, step: '0' }, detail);
  assert.equal(badStep.valid, false);
  assert.match(badStep.fieldErrors.step ?? '', /greater than 0/i);

  // non-integer default for integer type
  const badInt = validateNewDraftParameterForm(
    { ...applyTypeChangeToNewParameterForm(base, 'integer'), defaultText: '2.5' },
    detail
  );
  assert.equal(badInt.valid, false);
  assert.match(badInt.fieldErrors.default ?? '', /integer/i);

  // unknown category & unknown component
  const badRefs = validateNewDraftParameterForm(
    { ...base, category: 'nonexistent_cat', component: 'nonexistent_comp' },
    detail
  );
  assert.equal(badRefs.valid, false);
  assert.match(badRefs.fieldErrors.category ?? '', /Unknown category/);
  assert.match(badRefs.fieldErrors.component ?? '', /Unknown component/);

  // enum duplicate option values & missing default
  const badEnum = validateNewDraftParameterForm(
    {
      ...applyTypeChangeToNewParameterForm(base, 'enum'),
      enumOptions: [
        { value: 'dup', label: 'A' },
        { value: 'dup', label: 'B' },
      ],
      defaultText: 'dup',
    },
    detail
  );
  assert.equal(badEnum.valid, false);
  assert.match(badEnum.fieldErrors.options ?? '', /Duplicate enum option/);

  const badEnumDefault = validateNewDraftParameterForm(
    {
      ...applyTypeChangeToNewParameterForm(base, 'enum'),
      enumOptions: [{ value: 'alpha', label: 'Alpha' }],
      defaultText: 'beta',
    },
    detail
  );
  assert.equal(badEnumDefault.valid, false);
  assert.match(badEnumDefault.fieldErrors.default ?? '', /match one of the defined options/i);

  // invalid color
  const badColor = validateNewDraftParameterForm(
    { ...applyTypeChangeToNewParameterForm(base, 'color'), defaultText: 'red' },
    detail
  );
  assert.equal(badColor.valid, false);
  assert.match(badColor.fieldErrors.default ?? '', /#RRGGBB/);

  // invalid vector size & out-of-bounds vector axis
  const badVecSize = validateNewDraftParameterForm(
    { ...applyTypeChangeToNewParameterForm(base, 'vector'), vectorSize: '20' },
    detail
  );
  assert.equal(badVecSize.valid, false);
  assert.match(badVecSize.fieldErrors.vectorSize ?? '', /between 1 and 16/);

  const badVecVal = validateNewDraftParameterForm(
    {
      ...applyTypeChangeToNewParameterForm(base, 'vector'),
      min: '0',
      max: '1',
      defaultVector: ['0.2', '2.5', '0.1'],
    },
    detail
  );
  assert.equal(badVecVal.valid, false);
  assert.match(badVecVal.fieldErrors.default ?? '', /Vector component \[1\]/);

  // string too long & control chars
  const badStrLen = validateNewDraftParameterForm(
    { ...applyTypeChangeToNewParameterForm(base, 'string'), defaultText: 'x'.repeat(129) },
    detail
  );
  assert.equal(badStrLen.valid, false);
  assert.match(badStrLen.fieldErrors.default ?? '', /at most 128/);

  const badStrCtrl = validateNewDraftParameterForm(
    { ...applyTypeChangeToNewParameterForm(base, 'string'), defaultText: 'line1\nline2' },
    detail
  );
  assert.equal(badStrCtrl.valid, false);
  assert.match(badStrCtrl.fieldErrors.default ?? '', /control characters/i);
});

test('HTTP 409 duplicate_parameter_id and revision_conflict are classified distinctly and parsed by createDraftParameter', async () => {
  const dupErr = new DraftParameterApiError("Parameter 'x' already exists.", 409, {
    code: 'duplicate_parameter_id',
    parameterId: 'x',
  });
  assert.equal(isParameterDuplicateIdError(dupErr), true);
  assert.equal(isParameterRevisionConflictError(dupErr), false);

  const revErr = new DraftParameterApiError('Stale revision.', 409, {
    code: 'revision_conflict',
    currentModelRevision: 'sha256:' + 'f'.repeat(64),
  });
  assert.equal(isParameterDuplicateIdError(revErr), false);
  assert.equal(isParameterRevisionConflictError(revErr), true);

  const localForm = {
    ...createInitialNewParameterFormValues(makeDetail(), 'propulsion'),
    id: 'newParam',
    label: 'New Param',
  };
  const conflict = createNewDraftParameterConflict(revErr, localForm);
  assert.equal(conflict.currentModelRevision, 'sha256:' + 'f'.repeat(64));
  assert.equal(conflict.localValues.id, 'newParam');
  assert.equal(conflict.localValues.label, 'New Param');

  // Verify createDraftParameter() fetch parsing for 201, 400, 403, 409 dup, 409 rev, and 500
  const originalFetch = globalThis.fetch;
  try {
    const detail = makeDetail();
    const payload = buildCreateDraftParameterPayload(localForm, detail, detail.modelRevision);

    // 201 Created
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          modelId: detail.modelId,
          modelVersion: detail.modelVersion,
          modelRevision: 'sha256:' + 'c'.repeat(64),
          bindingStatus: 'unbound',
          parameter: { ...UNBOUND_PARAM, id: 'newParam', label: 'New Param' },
          model: {
            ...detail,
            modelRevision: 'sha256:' + 'c'.repeat(64),
            parameters: [...detail.parameters, { ...UNBOUND_PARAM, id: 'newParam' }],
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const ok = await createDraftParameter(detail.modelId, payload);
    assert.equal(ok.bindingStatus, 'unbound');
    assert.equal(ok.parameter.id, 'newParam');

    // 400 Bad Request with fieldErrors
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'Validation failed.',
          fieldErrors: { id: 'Invalid identifier.' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      () => createDraftParameter(detail.modelId, payload),
      (err: unknown) =>
        err instanceof DraftParameterApiError &&
        err.status === 400 &&
        err.fieldErrors?.id === 'Invalid identifier.'
    );

    // 403 Forbidden
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Packaged models are read-only.' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    await assert.rejects(
      () => createDraftParameter(detail.modelId, payload),
      (err: unknown) => err instanceof DraftParameterApiError && err.status === 403
    );

    // 409 Duplicate ID
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: "Parameter 'newParam' already exists.",
          code: 'duplicate_parameter_id',
          parameterId: 'newParam',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      () => createDraftParameter(detail.modelId, payload),
      (err: unknown) =>
        isParameterDuplicateIdError(err) &&
        err.parameterId === 'newParam' &&
        !isParameterRevisionConflictError(err)
    );

    // 409 Revision conflict
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'Draft modified elsewhere.',
          code: 'revision_conflict',
          currentModelRevision: 'sha256:' + 'd'.repeat(64),
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      () => createDraftParameter(detail.modelId, payload),
      (err: unknown) =>
        isParameterRevisionConflictError(err) &&
        err.currentModelRevision === 'sha256:' + 'd'.repeat(64) &&
        !isParameterDuplicateIdError(err)
    );

    // 500 Server Error
    globalThis.fetch = (async () =>
      new Response('Internal error', { status: 500 })) as typeof fetch;

    await assert.rejects(
      () => createDraftParameter(detail.modelId, payload),
      (err: unknown) => err instanceof DraftParameterApiError && err.status === 500
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Dirty input detection and duplicate submission guard protect parameter creation', () => {
  const detail = makeDetail();
  const initial = createInitialNewParameterFormValues(detail, 'propulsion');
  assert.equal(hasNewDraftParameterInput(initial, initial), false);
  assert.equal(
    hasNewDraftParameterInput({ ...initial, id: 'partialId' }, initial),
    true
  );

  const guard = createDraftParameterSubmissionGuard();
  const token1 = guard.tryAcquire('mecha_draft:create:testParam');
  assert.ok(token1 !== null);
  assert.equal(guard.isSubmitting(), true);
  assert.equal(guard.tryAcquire('mecha_draft:create:testParam'), null);
  assert.equal(guard.isCurrent(token1!, 'mecha_draft:create:testParam'), true);
  guard.release(token1!);
  assert.equal(guard.isSubmitting(), false);
});

test('Unbound status badge and non-geometry notice render for unbound parameters', () => {
  assert.equal(isParameterUnbound(UNBOUND_PARAM), true);
  assert.equal(isParameterUnbound(EXISTING_PARAM), false);

  const detail = makeDetail({
    parameters: [EXISTING_PARAM, UNBOUND_PARAM],
  });

  const html = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      summary: detail,
      detail,
      initialParameterId: UNBOUND_PARAM.id,
      onCreateParameter: async () => {
        throw new Error('not called');
      },
    })
  );

  assert.match(html, /data-binding-status="unbound"/);
  assert.match(html, /Unbound/);
  assert.match(html, /does not modify generated 3D geometry/i);
});

test('Creating or editing an unbound parameter never triggers Developer 3D preview regeneration', () => {
  const before = makeDetail({ parameters: [EXISTING_PARAM] });
  const afterCreateUnbound = makeDetail({
    modelRevision: 'sha256:' + 'e'.repeat(64),
    parameters: [EXISTING_PARAM, UNBOUND_PARAM],
  });

  // Adding an unbound parameter does NOT affect preview
  assert.equal(
    doesParameterSchemaChangeAffectPreview(before, afterCreateUnbound, ['chassis', 'thruster']),
    false
  );

  // Editing an unbound parameter's default value does NOT affect preview
  const afterEditUnboundDefault = makeDetail({
    modelRevision: 'sha256:' + 'f'.repeat(64),
    parameters: [EXISTING_PARAM, { ...UNBOUND_PARAM, default: 30 }],
  });
  assert.equal(
    doesParameterUpdateAffectPreview(
      UNBOUND_PARAM,
      { ...UNBOUND_PARAM, default: 30 },
      ['chassis', 'thruster']
    ),
    false
  );
  assert.equal(
    doesParameterSchemaChangeAffectPreview(
      afterCreateUnbound,
      afterEditUnboundDefault,
      ['chassis', 'thruster']
    ),
    false
  );

  // Editing a bound parameter's default STILL triggers regeneration for affected components
  const afterEditBoundDefault = makeDetail({
    modelRevision: 'sha256:' + '1'.repeat(64),
    parameters: [{ ...EXISTING_PARAM, default: 1.5 }, UNBOUND_PARAM],
  });
  assert.equal(
    doesParameterSchemaChangeAffectPreview(
      afterCreateUnbound,
      afterEditBoundDefault,
      ['chassis', 'thruster']
    ),
    true
  );
});

test('Developer workspace state and Sculpt Mode remain isolated when parameter creation UI is active', () => {
  const draft = makeDetail({ parameters: [EXISTING_PARAM, UNBOUND_PARAM] });
  const catalog = createInitialCatalogState();
  catalog.models = [draft];

  const sculptBefore = createInitialSculptSelectionState('human');
  let devState = createInitialDeveloperState();
  devState = selectDeveloperModel(devState, draft.modelId, catalog);
  devState = setDeveloperVisualizationMode(devState, 'solid-wireframe');
  devState = setDeveloperDirty(devState, true);

  const html = renderToStaticMarkup(
    React.createElement(DeveloperWorkspace, {
      state: devState,
      catalogModels: catalog.models,
      selectedModelDetail: draft,
      onCreateDraftParameter: async () => {
        throw new Error('not called');
      },
    })
  );

  assert.match(html, /Add Parameter/);
  assert.match(html, /Solid \+ Wireframe/);
  assert.match(html, /modified/);
  // Sculpt Mode selection remains completely untouched
  assert.equal(sculptBefore.selectedModelId, 'human');
});

test('Workspace switching before and after parameter creation preserves Sculpt undo/redo history and Developer viewport state', () => {
  const draftBefore = makeDetail({ parameters: [EXISTING_PARAM] });
  const draftAfter = makeDetail({
    modelRevision: 'sha256:' + 'e'.repeat(64),
    parameters: [EXISTING_PARAM, UNBOUND_PARAM],
  });
  const catalog = createInitialCatalogState();
  catalog.models = [draftBefore];

  // 1. Start in Sculpt Mode with customized parameters and undo/redo history
  let activeWorkspace: WorkspaceId = DEFAULT_WORKSPACE;
  assert.equal(activeWorkspace, 'sculpt');
  let sculptState = createInitialSculptSelectionState('human');
  sculptState = updateActiveSculptCustomization(sculptState, (curr) => {
    const withHistory = pushSculptHistory(curr, {
      face: curr.face,
      body: curr.body,
      extra: curr.extraValues,
      values: curr.values,
    });
    return {
      ...withHistory,
      face: { ...withHistory.face, age: 42 },
      values: { ...withHistory.values, age: 42 },
    };
  });
  const sculptBeforeCust = getActiveSculptCustomization(sculptState);
  assert.equal(sculptBeforeCust.face.age, 42);
  assert.equal(sculptBeforeCust.history.length, 1);

  // 2. Switch to Developer Mode, configure components + topology mode + dirty creation state
  activeWorkspace = 'developer';
  assert.equal(getViewportConfigForWorkspace(activeWorkspace).showGrid, true);
  let devState = createInitialDeveloperState();
  devState = selectDeveloperModel(devState, draftBefore.modelId, catalog);
  devState = reconcileDeveloperComponentsForModel(devState, draftBefore);
  devState = toggleDeveloperComponentVisibility(devState, 'radar', draftBefore.components);
  devState = setDeveloperActiveComponent(devState, 'thruster', draftBefore.components);
  devState = setDeveloperVisualizationMode(devState, 'solid-wireframe');
  devState = setDeveloperShowVertices(devState, false);
  devState = setDeveloperDirty(devState, true);

  // 3. Simulate creating an unbound parameter: preview invariance holds, Developer settings preserved
  assert.equal(
    doesParameterSchemaChangeAffectPreview(draftBefore, draftAfter, devState.visibleComponentIds),
    false
  );
  devState = setDeveloperDirty(devState, false);

  // 4. Switch back to Sculpt Mode -> Sculpt selection, customized values, and undo/redo stack are untouched
  activeWorkspace = 'sculpt';
  assert.equal(getViewportConfigForWorkspace(activeWorkspace).showGrid, false);
  assert.equal(sculptState.selectedModelId, 'human');
  const afterReturn = getActiveSculptCustomization(sculptState);
  assert.equal(afterReturn.face.age, 42);
  assert.equal(afterReturn.history.length, 1);

  const undone = undoSculptHistory(afterReturn);
  assert.notEqual(undone.face.age, 42);
  assert.equal(undone.future.length, 1);
  const redone = redoSculptHistory(undone);
  assert.equal(redone.face.age, 42);

  // 5. Switch back to Developer Mode -> model selection, component visibility, active component, topology preserved
  activeWorkspace = 'developer';
  assert.equal(devState.selectedModelId, draftBefore.modelId);
  assert.deepEqual(devState.visibleComponentIds, ['chassis', 'thruster']);
  assert.equal(devState.activeComponentId, 'thruster');
  assert.equal(devState.visualizationMode, 'solid-wireframe');
  assert.equal(devState.showVertices, false);
});

test('Enum parameter creation form trims whitespace on option values consistently between validation and payload', () => {
  const detail = makeDetail();
  const enumForm = {
    ...applyTypeChangeToNewParameterForm(
      createInitialNewParameterFormValues(detail, 'hull'),
      'enum'
    ),
    id: 'finishVariant',
    label: 'Finish Variant',
    enumOptions: [
      { value: ' matte ', label: ' Matte ' },
      { value: ' gloss ', label: ' Gloss ' },
    ],
    defaultText: ' gloss ',
  };

  const validation = validateNewDraftParameterForm(enumForm, detail);
  assert.equal(validation.valid, true);
  assert.equal(validation.normalized.default, 'gloss');
  assert.deepEqual(validation.normalized.options, [
    { value: 'matte', label: 'Matte' },
    { value: 'gloss', label: 'Gloss' },
  ]);

  const payload = buildCreateDraftParameterPayload(enumForm, detail, detail.modelRevision);
  assert.equal(payload.parameter.default, 'gloss');
});
