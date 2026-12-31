import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DraftParameterApiError,
  updateDraftParameterLifecycle,
  type CategorySchema,
  type ComponentDescriptorSchema,
  type ModelDetail,
  type ModelParameterValue,
  type ModelPresetDTO,
  type ModelSummary,
  type ParameterDependencyReport,
  type ParameterSchema,
  type UpdateDraftParameterLifecycleResponse,
} from '../../src/api/backendClient';
import ControlDock from '../../src/components/ControlDock';
import SchemaParameterControl, {
  getParameterDeprecationNotice,
  isParameterVisible,
} from '../../src/components/SchemaParameterControl';
import {
  DEFAULT_BODY_PARAMS,
  DEFAULT_FACE_PARAMS,
  type MaterialAppearance,
} from '../../src/types/faceParams';
import {
  createInitialDeveloperState,
  setDeveloperDirty,
  setDeveloperShowVertices,
  setDeveloperVisualizationMode,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import WorkspaceManager from '../../src/workspaces/WorkspaceManager';
import { createAsyncRequestGuard } from '../../src/workspaces/sculpt/modelParameters';
import {
  reconcileDeveloperComponentsForModel,
  setDeveloperActiveComponent,
  toggleDeveloperComponentVisibility,
} from '../../src/workspaces/developer/developerComponents';
import {
  buildDeveloperPreviewCacheKey,
  buildDeveloperPreviewRequest,
} from '../../src/workspaces/developer/developerPreview';
import DraftParameterEditor from '../../src/workspaces/developer/DraftParameterEditor';
import {
  applyDeprecatedToggle,
  buildUpdateDraftParameterLifecyclePayload,
  checkReplacementCompatibility,
  createDraftParameterLifecycleConflict,
  createDraftParameterSubmissionGuard,
  doesParameterSchemaChangeAffectPreview,
  extractParameterLifecycleValues,
  getCompatibleReplacementParameters,
  getReplacementParameterCandidates,
  hasDraftParameterLifecycleChanges,
  isParameterDeprecated,
  isParameterRevisionConflictError,
  validateDraftParameterLifecycleForm,
  type DraftParameterLifecycleConflict,
  type ParameterDependencyLoadState,
} from '../../src/workspaces/developer/draftParameters';
import {
  applySchemaToSculptCustomization,
  createDefaultAppearance,
  createInitialCatalogState,
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
  pushSculptHistory,
  redoSculptHistory,
  selectDeveloperModel,
  setSculptParameterValue,
  undoSculptHistory,
  updateActiveSculptCustomization,
} from '../../src/workspaces/modelSelectionState';
import {
  buildGenerationCacheKey,
  buildModelGenerationRequest,
} from '../../src/workspaces/sculpt/modelGeneration';

const CATEGORIES: CategorySchema[] = [
  { id: 'propulsion', label: 'Propulsion', group: 'drive', order: 1, component: 'thruster' },
  { id: 'hull', label: 'Hull Plating', group: 'structure', order: 2, component: 'chassis' },
];

const COMPONENTS: ComponentDescriptorSchema[] = [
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

const FLOAT_A: ParameterSchema = {
  id: 'legacyThrust',
  label: 'Legacy Thrust',
  description: 'Original thruster multiplier.',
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
  order: 0,
  bindingStatus: 'bound',
  deprecated: false,
  replacementParameter: null,
};

const FLOAT_B: ParameterSchema = {
  id: 'primaryThrust',
  label: 'Primary Thrust',
  type: 'float',
  scope: 'component',
  group: 'drive',
  category: 'propulsion',
  component: 'thruster',
  affectsComponents: ['thruster'],
  min: 0.1,
  max: 3.0,
  step: 0.05,
  default: 1.0,
  order: 1,
  bindingStatus: 'bound',
  deprecated: false,
  replacementParameter: null,
};

const FLOAT_UNBOUND: ParameterSchema = {
  id: 'customTrimGain',
  label: 'Custom Trim Gain',
  type: 'float',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: [],
  min: -1.0,
  max: 1.0,
  step: 0.05,
  default: 0.0,
  order: 0,
  bindingStatus: 'unbound',
  deprecated: true,
  replacementParameter: 'primaryThrust',
};

const INT_PARAM: ParameterSchema = {
  id: 'ventCount',
  label: 'Vent Count',
  type: 'integer',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: ['chassis'],
  min: 1,
  max: 8,
  step: 1,
  default: 4,
  order: 1,
  bindingStatus: 'bound',
};

const VEC3_A: ParameterSchema = {
  id: 'offsetVec3',
  label: 'Offset Vec3',
  type: 'vector',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: [],
  vectorSize: 3,
  default: [0, 0, 0],
  order: 2,
  bindingStatus: 'unbound',
};

const VEC3_B: ParameterSchema = {
  id: 'targetVec3',
  label: 'Target Vec3',
  type: 'vector',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: [],
  vectorSize: 3,
  default: [0, 1, 0],
  order: 3,
  bindingStatus: 'unbound',
};

const VEC2_PARAM: ParameterSchema = {
  id: 'planarVec2',
  label: 'Planar Vec2',
  type: 'vector',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: [],
  vectorSize: 2,
  default: [0, 0],
  order: 4,
  bindingStatus: 'unbound',
};

const ENUM_NARROW: ParameterSchema = {
  id: 'legacyArmorStyle',
  label: 'Legacy Armor Style',
  type: 'enum',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: [],
  default: 'light',
  options: [
    { value: 'light', label: 'Light' },
    { value: 'heavy', label: 'Heavy' },
  ],
  order: 5,
  bindingStatus: 'unbound',
};

const ENUM_SUPERSET: ParameterSchema = {
  id: 'armorStyleV2',
  label: 'Armor Style V2',
  type: 'enum',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: [],
  default: 'light',
  options: [
    { value: 'light', label: 'Light' },
    { value: 'medium', label: 'Medium' },
    { value: 'heavy', label: 'Heavy' },
  ],
  order: 6,
  bindingStatus: 'unbound',
};

const ENUM_INCOMPATIBLE: ParameterSchema = {
  id: 'paintFinish',
  label: 'Paint Finish',
  type: 'enum',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: [],
  default: 'light',
  options: [
    { value: 'light', label: 'Light' },
    { value: 'matte', label: 'Matte' },
  ],
  order: 7,
  bindingStatus: 'unbound',
};

const BOOL_PARAM: ParameterSchema = {
  id: 'legacyShield',
  label: 'Legacy Shield',
  type: 'boolean',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: [],
  default: true,
  order: 8,
  bindingStatus: 'unbound',
  deprecated: true,
  replacementParameter: null,
};

const COLOR_PARAM: ParameterSchema = {
  id: 'legacyAccentColor',
  label: 'Legacy Accent Color',
  type: 'color',
  scope: 'component',
  group: 'structure',
  category: 'hull',
  component: 'chassis',
  affectsComponents: [],
  default: '#d98a5c',
  order: 9,
  bindingStatus: 'unbound',
  deprecated: true,
  replacementParameter: null,
};

const STRING_PARAM: ParameterSchema = {
  id: 'legacyCallsign',
  label: 'Legacy Callsign',
  type: 'string',
  scope: 'global',
  group: 'structure',
  category: 'hull',
  component: '',
  affectsComponents: [],
  default: 'MK-1',
  order: 10,
  bindingStatus: 'unbound',
  deprecated: true,
  replacementParameter: null,
};

const ALL_PARAMS: ParameterSchema[] = [
  FLOAT_A,
  FLOAT_B,
  FLOAT_UNBOUND,
  INT_PARAM,
  VEC3_A,
  VEC3_B,
  VEC2_PARAM,
  ENUM_NARROW,
  ENUM_SUPERSET,
  ENUM_INCOMPATIBLE,
  BOOL_PARAM,
  COLOR_PARAM,
  STRING_PARAM,
];

const REV_1 = 'sha256:' + '1'.repeat(64);
const REV_2 = 'sha256:' + '2'.repeat(64);

function makeSummary(overrides: Partial<ModelSummary> = {}): ModelSummary {
  return {
    schemaVersion: '1.0',
    modelId: 'mecha_draft',
    modelVersion: '1.0.0',
    family: 'mecha',
    name: 'Mecha Draft',
    label: 'Mecha Draft',
    description: 'Editable mecha draft.',
    tags: [],
    status: 'draft',
    available: true,
    origin: 'user-defined',
    draftId: 'mecha_draft',
    modelRevision: REV_1,
    manifestRevision: 'sha256:' + 'a'.repeat(64),
    revision: 'sha256:' + 'a'.repeat(64),
    plugin: 'mecha',
    coordinateSystem: {
      units: 'meters',
      upAxis: 'Y',
      forwardAxis: 'Z',
      rightAxis: 'X',
      handedness: 'right',
    },
    capabilities: { presets: true, customPresets: true, randomization: false },
    resolutions: ['low', 'medium'],
    modes: [
      { id: 'drive', label: 'Drive', defaultCategory: 'propulsion' },
      { id: 'structure', label: 'Structure', defaultCategory: 'hull' },
    ],
    componentIds: COMPONENTS.map((c) => c.id),
    components: COMPONENTS,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<ModelDetail> = {}): ModelDetail {
  const summary = makeSummary(overrides);
  return {
    ...summary,
    categories: CATEGORIES,
    parameters: ALL_PARAMS,
    components: COMPONENTS,
    materials: {
      finishes: [],
      skinTones: [],
      irisColors: [],
      hairColors: [],
      lipColors: [],
    },
    presets: [
      {
        id: 'heavy-preset',
        name: 'Heavy Spec',
        subtitle: 'High thrust',
        face: { ...DEFAULT_FACE_PARAMS },
        body: { ...DEFAULT_BODY_PARAMS },
        values: {
          legacyThrust: 1.75,
          primaryThrust: 1.4,
          customTrimGain: 0.5,
        },
      },
    ],
    ...overrides,
  };
}

function makeDependencyState(
  param: ParameterSchema,
  overrides: Partial<ParameterDependencyReport> = {}
): ParameterDependencyLoadState {
  const report: ParameterDependencyReport = {
    readOnlyAnalysis: true,
    analysisComplete: true,
    analyzedSources: ['parameter_definitions', 'replacement_references'],
    incompleteSources: [],
    model: {
      modelId: 'mecha_draft',
      modelVersion: '1.0.0',
      origin: 'user-defined',
      status: 'draft',
      isDraft: true,
      plugin: 'mecha',
      modelRevision: REV_1,
    },
    parameter: {
      id: param.id,
      label: param.label,
      type: param.type,
      scope: param.scope,
      group: param.group,
      category: param.category,
      component: param.component ?? null,
      order: param.order,
      affectsComponents: [...param.affectsComponents],
    },
    bindingStatus: param.bindingStatus ?? 'bound',
    referencingDefinitions: [],
    referencingExpressions: [],
    visibilityDependencies: [],
    presetReferences: [],
    componentDependencies: [],
    bindingReferences: [],
    replacementReferences: [],
    counts: {
      referencingDefinitions: 0,
      parameterDependencies: 0,
      migrationReferences: 0,
      replacementReferences: 0,
      referencingExpressions: 0,
      directExpressions: 0,
      transitiveExpressions: 0,
      visibilityDependencies: 0,
      presetReferences: 0,
      builtInPresets: 0,
      userPresets: 0,
      componentDependencies: 0,
      bindingReferences: 0,
      incompleteSources: 0,
      totalReferences: 0,
      blockingReasons: 0,
      warnings: 0,
    },
    deletionSafety: {
      potentiallySafeToDelete: param.bindingStatus === 'unbound',
      deletable: param.bindingStatus === 'unbound',
      safetyStatus: param.bindingStatus === 'unbound' ? 'potentially_safe' : 'blocked',
      blockingReasons: [],
      warnings: [],
    },
    ...overrides,
  };
  return { status: 'loaded', report, error: null };
}

// 1 & 2. Deprecated toggle rendering + draft-only editing
test('Deprecated toggle and lifecycle editor render only for editable user-defined drafts', () => {
  const draftDetail = makeDetail();
  const html = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      initialParameterId: FLOAT_A.id,
      initialDependencyState: makeDependencyState(FLOAT_A),
      onUpdateParameterLifecycle: async () => {
        throw new Error('not called');
      },
    })
  );

  assert.match(html, /Parameter Lifecycle/);
  assert.match(html, /id="draft-param-lifecycle-deprecated"/);
  assert.match(html, /id="draft-param-lifecycle-replacement"/);
  assert.match(html, /Save Lifecycle/);
  assert.match(html, /Discard Lifecycle/);
  // Replacement dropdown is disabled when deprecated=false
  assert.match(html, /id="draft-param-lifecycle-replacement"[^>]*disabled/);

  // Turning Deprecated off clears replacementParameter in pending state
  const toggledOff = applyDeprecatedToggle(
    { deprecated: true, replacementParameter: 'primaryThrust' },
    false
  );
  assert.deepEqual(toggledOff, { deprecated: false, replacementParameter: null });

  const toggledOn = applyDeprecatedToggle(
    { deprecated: false, replacementParameter: null },
    true
  );
  assert.deepEqual(toggledOn, { deprecated: true, replacementParameter: null });
});

// 3. Read-only packaged, published, and deprecated models
test('Packaged, published, and deprecated models display lifecycle metadata read-only without edit controls', () => {
  for (const variant of [
    { modelId: 'mecha_pkg', origin: 'packaged', status: 'published' as const },
    { modelId: 'mecha_pub', origin: 'user-defined', status: 'published' as const },
    { modelId: 'mecha_dep', origin: 'user-defined', status: 'deprecated' as const },
  ]) {
    const detail = makeDetail({
      ...variant,
      parameters: [
        { ...FLOAT_A, deprecated: true, replacementParameter: 'primaryThrust' },
        FLOAT_B,
      ],
    });
    const html = renderToStaticMarkup(
      React.createElement(DraftParameterEditor, {
        selectedModelId: detail.modelId,
        summary: detail,
        detail,
        initialParameterId: FLOAT_A.id,
      })
    );

    assert.match(html, /data-lifecycle-readonly="true"/);
    assert.match(html, /Deprecated/);
    assert.match(html, /Primary Thrust \(primaryThrust\)/);
    assert.doesNotMatch(html, /id="draft-param-lifecycle-deprecated"/);
    assert.doesNotMatch(html, /id="draft-param-lifecycle-replacement"/);
    assert.doesNotMatch(html, /Save Lifecycle/);
    assert.doesNotMatch(html, /Discard Lifecycle/);
  }
});

// 4, 5, 6, 7, 8. Replacement dropdown generation, type/vector/enum compatibility, self-reference/cycles/chains
test('Replacement dropdown populates dynamically from model schema and enforces type, vector, enum, self-ref, cycle, and chain rules', () => {
  // Type filtering for float (includes float parameters, excludes integer/vector/enum/boolean/color/string)
  const floatCompatible = getCompatibleReplacementParameters(FLOAT_A, ALL_PARAMS);
  const floatCompatibleIds = floatCompatible.map((p) => p.id);
  assert.ok(floatCompatibleIds.includes('primaryThrust'));
  // customTrimGain is deprecated -> primaryThrust (active), so multi-hop chain legacyThrust -> customTrimGain -> primaryThrust is valid!
  assert.ok(floatCompatibleIds.includes('customTrimGain'));
  assert.ok(!floatCompatibleIds.includes('legacyThrust')); // no self-ref
  assert.ok(!floatCompatibleIds.includes('ventCount')); // integer incompatible with float
  assert.ok(!floatCompatibleIds.includes('offsetVec3')); // vector incompatible with float
  assert.ok(!floatCompatibleIds.includes('armorStyleV2')); // enum incompatible with float

  // Vector compatibility: 3D <-> 3D compatible, 3D <-> 2D incompatible
  const vec3Candidates = getReplacementParameterCandidates(VEC3_A, ALL_PARAMS);
  const vec3CompatIds = vec3Candidates.filter((c) => c.compatible).map((c) => c.parameter.id);
  assert.deepEqual(vec3CompatIds, ['targetVec3']);
  const vec2Entry = vec3Candidates.find((c) => c.parameter.id === 'planarVec2');
  assert.ok(vec2Entry && !vec2Entry.compatible);
  assert.match(vec2Entry.reason ?? '', /dimension mismatch/i);

  // Enum compatibility: superset options compatible, missing option rejected
  const enumCandidates = getReplacementParameterCandidates(ENUM_NARROW, ALL_PARAMS);
  const enumCompatIds = enumCandidates.filter((c) => c.compatible).map((c) => c.parameter.id);
  assert.deepEqual(enumCompatIds, ['armorStyleV2']);
  const incompatEnum = enumCandidates.find((c) => c.parameter.id === 'paintFinish');
  assert.ok(incompatEnum && !incompatEnum.compatible);
  assert.match(incompatEnum.reason ?? '', /heavy/);

  // Self-reference explicitly rejected
  assert.equal(checkReplacementCompatibility(FLOAT_A, FLOAT_A).compatible, false);
  const selfValidation = validateDraftParameterLifecycleForm(
    FLOAT_A,
    { deprecated: true, replacementParameter: FLOAT_A.id },
    ALL_PARAMS
  );
  assert.equal(selfValidation.valid, false);
  assert.match(selfValidation.summaryError ?? '', /itself/i);

  // Cycle detection (A -> B -> A and 3-node cycle A -> B -> C -> A)
  const pA: ParameterSchema = { ...FLOAT_A, id: 'pA', deprecated: false, replacementParameter: null };
  const pB: ParameterSchema = { ...FLOAT_B, id: 'pB', deprecated: true, replacementParameter: 'pA' };
  const pC: ParameterSchema = { ...FLOAT_B, id: 'pC', deprecated: true, replacementParameter: 'pB' };
  const cycle2 = validateDraftParameterLifecycleForm(
    pA,
    { deprecated: true, replacementParameter: 'pB' },
    [pA, pB]
  );
  assert.equal(cycle2.valid, false);
  assert.match(cycle2.summaryError ?? '', /circular/i);

  const cycle3 = validateDraftParameterLifecycleForm(
    pA,
    { deprecated: true, replacementParameter: 'pC' },
    [pA, pB, pC]
  );
  assert.equal(cycle3.valid, false);
  assert.match(cycle3.summaryError ?? '', /circular/i);
  // pB and pC must not appear as compatible candidates for pA
  assert.deepEqual(getCompatibleReplacementParameters(pA, [pA, pB, pC]), []);

  // Dead-end chain rejected: target deprecated without active replacement
  const deadEndTarget: ParameterSchema = {
    ...FLOAT_B,
    id: 'deadEnd',
    deprecated: true,
    replacementParameter: null,
  };
  const deadEndCheck = validateDraftParameterLifecycleForm(
    FLOAT_A,
    { deprecated: true, replacementParameter: 'deadEnd' },
    [FLOAT_A, deadEndTarget]
  );
  assert.equal(deadEndCheck.valid, false);
  assert.match(deadEndCheck.summaryError ?? '', /terminal target 'deadEnd'/i);

  // Deprecating a target that another deprecated param points to without giving it an active replacement is blocked
  const incomingBreak = validateDraftParameterLifecycleForm(
    FLOAT_B,
    { deprecated: true, replacementParameter: null },
    ALL_PARAMS // customTrimGain points to primaryThrust (FLOAT_B)
  );
  assert.equal(incomingBreak.valid, false);
  assert.match(incomingBreak.summaryError ?? '', /reference 'primaryThrust'/i);

  // Dropdown HTML for synthetic mecha draft lists compatible mecha params and zero human params
  const draftDetail = makeDetail();
  const html = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      initialParameterId: FLOAT_A.id,
      initialLifecycleValues: { deprecated: true, replacementParameter: null },
      initialDependencyState: makeDependencyState(FLOAT_A),
      onUpdateParameterLifecycle: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(html, /None \(no replacement\)/);
  assert.match(html, /Primary Thrust \(primaryThrust\)/);
  assert.match(html, /Custom Trim Gain \(customTrimGain\)/);
  assert.doesNotMatch(html, /noseWidth/);
  assert.doesNotMatch(html, /option value="ventCount"/);
  assert.doesNotMatch(html, /option value="legacyThrust"/);
});

// 9, 10, 11. Save, Discard, dirty-state tracking, and duplicate submission prevention
test('Save payload building, Discard state, dirty tracking, and duplicate submission guard work cleanly', () => {
  assert.equal(
    hasDraftParameterLifecycleChanges(FLOAT_A, extractParameterLifecycleValues(FLOAT_A)),
    false
  );
  assert.equal(
    hasDraftParameterLifecycleChanges(FLOAT_A, { deprecated: true, replacementParameter: null }),
    true
  );
  assert.equal(
    hasDraftParameterLifecycleChanges(FLOAT_UNBOUND, {
      deprecated: true,
      replacementParameter: null,
    }),
    true
  );

  // Unchanged throws if buildUpdateDraftParameterLifecyclePayload is called directly
  assert.throws(
    () =>
      buildUpdateDraftParameterLifecyclePayload(
        FLOAT_A,
        { deprecated: false, replacementParameter: null },
        ALL_PARAMS,
        REV_1
      ),
    /No parameter lifecycle changes/i
  );

  // Deprecate with replacement
  const deprecatePayload = buildUpdateDraftParameterLifecyclePayload(
    FLOAT_A,
    { deprecated: true, replacementParameter: 'primaryThrust' },
    ALL_PARAMS,
    REV_1
  );
  assert.deepEqual(deprecatePayload, {
    expectedModelRevision: REV_1,
    changes: { deprecated: true, replacementParameter: 'primaryThrust' },
  });

  // Reactivate clears replacement
  const reactivatePayload = buildUpdateDraftParameterLifecyclePayload(
    FLOAT_UNBOUND,
    { deprecated: false, replacementParameter: null },
    ALL_PARAMS,
    REV_1
  );
  assert.deepEqual(reactivatePayload, {
    expectedModelRevision: REV_1,
    changes: { deprecated: false, replacementParameter: null },
  });

  // Clean UI disables Save Lifecycle & Discard Lifecycle; dirty UI enables both
  const draftDetail = makeDetail();
  const cleanHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      initialParameterId: FLOAT_A.id,
      initialDependencyState: makeDependencyState(FLOAT_A),
      onUpdateParameterLifecycle: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(cleanHtml, /aria-disabled="true"[^>]*>.*Save Lifecycle/);
  assert.match(cleanHtml, /aria-disabled="true"[^>]*>.*Discard Lifecycle/);

  const dirtyHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      initialParameterId: FLOAT_A.id,
      initialLifecycleValues: { deprecated: true, replacementParameter: 'primaryThrust' },
      initialDependencyState: makeDependencyState(FLOAT_A),
      onUpdateParameterLifecycle: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(dirtyHtml, /Unsaved lifecycle changes/);
  assert.match(dirtyHtml, /aria-disabled="false"[^>]*>.*Save Lifecycle/);
  assert.match(dirtyHtml, /aria-disabled="false"[^>]*>.*Discard Lifecycle/);

  // Saving state disables buttons and shows Saving…
  const savingHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      initialParameterId: FLOAT_A.id,
      initialLifecycleValues: { deprecated: true, replacementParameter: 'primaryThrust' },
      initialLifecycleSaving: true,
      initialDependencyState: makeDependencyState(FLOAT_A),
      onUpdateParameterLifecycle: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(savingHtml, /Saving…/);
  assert.match(savingHtml, /aria-disabled="true"[^>]*>.*Saving…/);

  // Duplicate submission guard
  const guard = createDraftParameterSubmissionGuard();
  const t1 = guard.tryAcquire('lifecycle:mecha_draft:legacyThrust');
  assert.notEqual(t1, null);
  assert.equal(guard.tryAcquire('lifecycle:mecha_draft:legacyThrust'), null);
  assert.equal(guard.isCurrent(t1!, 'lifecycle:mecha_draft:legacyThrust'), true);
  assert.equal(guard.isCurrent(t1!, 'lifecycle:mecha_draft:primaryThrust'), false);
  guard.release(t1!);
  assert.equal(guard.isSubmitting(), false);
});

// 12, 13, 14. HTTP 400/403/404/409/500 API handling, conflict recovery, and noOp handling
test('updateDraftParameterLifecycle handles 200, noOp, and 400/403/404/409/500 errors and revision conflict UI', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // 200 success (noOp: false)
    const updatedParam: ParameterSchema = {
      ...FLOAT_A,
      deprecated: true,
      replacementParameter: 'primaryThrust',
    };
    const mockSuccess: UpdateDraftParameterLifecycleResponse = {
      draftId: 'mecha_draft',
      modelId: 'mecha_draft',
      modelVersion: '1.0.0',
      parameterId: 'legacyThrust',
      deprecated: true,
      replacementParameter: 'primaryThrust',
      noOp: false,
      modelRevision: REV_2,
      parameter: updatedParam,
      model: makeDetail({ modelRevision: REV_2 }),
    };

    let capturedUrl = '';
    let capturedMethod = '';
    let capturedBody = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedMethod = init?.method ?? '';
      capturedBody = String(init?.body ?? '');
      return new Response(JSON.stringify(mockSuccess), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const okRes = await updateDraftParameterLifecycle('mecha_draft', 'legacyThrust', {
      expectedModelRevision: REV_1,
      changes: { deprecated: true, replacementParameter: 'primaryThrust' },
    });
    assert.equal(capturedUrl, '/api/models/mecha_draft/parameters/legacyThrust/lifecycle');
    assert.equal(capturedMethod, 'PATCH');
    assert.deepEqual(JSON.parse(capturedBody), {
      expectedModelRevision: REV_1,
      changes: { deprecated: true, replacementParameter: 'primaryThrust' },
    });
    assert.equal(okRes.deprecated, true);
    assert.equal(okRes.replacementParameter, 'primaryThrust');
    assert.equal(okRes.noOp, false);

    // 200 noOp response preserves modelRevision
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ ...mockSuccess, noOp: true, modelRevision: REV_1 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;
    const noopRes = await updateDraftParameterLifecycle('mecha_draft', 'legacyThrust', {
      expectedModelRevision: REV_1,
      changes: { deprecated: true, replacementParameter: 'primaryThrust' },
    });
    assert.equal(noopRes.noOp, true);
    assert.equal(noopRes.modelRevision, REV_1);

    // 400 validation error
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'Incompatible replacement type.',
          code: 'incompatible_replacement',
          fieldErrors: { replacementParameter: 'Types must match.' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;
    await assert.rejects(
      () =>
        updateDraftParameterLifecycle('mecha_draft', 'legacyThrust', {
          expectedModelRevision: REV_1,
          changes: { deprecated: true, replacementParameter: 'ventCount' },
        }),
      (err: unknown) => {
        assert.ok(err instanceof DraftParameterApiError);
        assert.equal(err.status, 400);
        assert.equal(err.code, 'incompatible_replacement');
        assert.equal(err.fieldErrors?.replacementParameter, 'Types must match.');
        assert.equal(isParameterRevisionConflictError(err), false);
        return true;
      }
    );

    // 403 read-only model
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: 'Packaged models are read-only.', code: 'read_only_model' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;
    await assert.rejects(
      () =>
        updateDraftParameterLifecycle('human', 'noseWidth', {
          expectedModelRevision: REV_1,
          changes: { deprecated: true },
        }),
      (err: unknown) => {
        assert.ok(err instanceof DraftParameterApiError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'read_only_model');
        return true;
      }
    );

    // 404 unknown parameter
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: 'Unknown parameter.', code: 'parameter_not_found' }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;
    await assert.rejects(
      () =>
        updateDraftParameterLifecycle('mecha_draft', 'missingParam', {
          expectedModelRevision: REV_1,
          changes: { deprecated: true },
        }),
      (err: unknown) => {
        assert.ok(err instanceof DraftParameterApiError);
        assert.equal(err.status, 404);
        assert.equal(err.code, 'parameter_not_found');
        return true;
      }
    );

    // 409 non-revision conflict code must NOT be mistaken for revision_conflict
    const other409 = new DraftParameterApiError('Blocked', 409, {
      code: 'some_other_409_error',
    });
    assert.equal(isParameterRevisionConflictError(other409), false);

    // 409 revision_conflict with currentModelRevision + currentParameter
    const serverParam: ParameterSchema = {
      ...FLOAT_A,
      deprecated: true,
      replacementParameter: 'primaryThrust',
    };
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'Draft revision conflict.',
          code: 'revision_conflict',
          currentModelRevision: REV_2,
          currentParameter: serverParam,
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    let caughtConflict: DraftParameterLifecycleConflict | null = null;
    try {
      await updateDraftParameterLifecycle('mecha_draft', 'legacyThrust', {
        expectedModelRevision: REV_1,
        changes: { deprecated: true, replacementParameter: null },
      });
      assert.fail('Expected 409 rejection');
    } catch (err) {
      assert.ok(isParameterRevisionConflictError(err));
      caughtConflict = createDraftParameterLifecycleConflict(err, {
        deprecated: true,
        replacementParameter: null,
      });
    }

    assert.ok(caughtConflict);
    assert.equal(caughtConflict.currentModelRevision, REV_2);
    assert.equal(caughtConflict.currentParameter?.replacementParameter, 'primaryThrust');
    assert.deepEqual(caughtConflict.localValues, {
      deprecated: true,
      replacementParameter: null,
    });

    // Render conflict UI panel
    const draftDetail = makeDetail();
    const conflictHtml = renderToStaticMarkup(
      React.createElement(DraftParameterEditor, {
        selectedModelId: draftDetail.modelId,
        summary: draftDetail,
        detail: draftDetail,
        initialParameterId: FLOAT_A.id,
        initialLifecycleValues: caughtConflict.localValues,
        initialLifecycleConflict: caughtConflict,
        initialDependencyState: makeDependencyState(FLOAT_A),
        onUpdateParameterLifecycle: async () => {
          throw new Error('not called');
        },
      })
    );
    assert.match(conflictHtml, /Draft parameter lifecycle conflict/);
    assert.match(conflictHtml, /Latest saved lifecycle/);
    assert.match(conflictHtml, new RegExp(REV_2));
    assert.match(conflictHtml, /primaryThrust/);
    assert.match(conflictHtml, /Reload latest/);
    assert.match(conflictHtml, /Retry with my edits/);

    // 500 storage error
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: 'Storage failure.', code: 'storage_error' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;
    await assert.rejects(
      () =>
        updateDraftParameterLifecycle('mecha_draft', 'legacyThrust', {
          expectedModelRevision: REV_1,
          changes: { deprecated: true },
        }),
      (err: unknown) => {
        assert.ok(err instanceof DraftParameterApiError);
        assert.equal(err.status, 500);
        assert.equal(err.code, 'storage_error');
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 15 & 16. Developer Mode lifecycle presentation, binding separation, parameter/model switching, dependency refresh
test('Developer Mode displays lifecycle separately from bindingStatus and supports Deprecated+Bound and Deprecated+Unbound', () => {
  const depBoundParam: ParameterSchema = {
    ...FLOAT_A,
    deprecated: true,
    replacementParameter: 'primaryThrust',
  };
  const draftDetail = makeDetail({
    parameters: [depBoundParam, FLOAT_B, FLOAT_UNBOUND],
  });

  // Deprecated + Bound parameter
  const boundHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      initialParameterId: depBoundParam.id,
      initialDependencyState: makeDependencyState(depBoundParam),
    })
  );
  assert.match(boundHtml, /data-lifecycle-status="deprecated"/);
  assert.match(boundHtml, /data-binding-status="bound"/);
  assert.match(boundHtml, /Replacement:.*Primary Thrust \(primaryThrust\)/);
  assert.equal(isParameterDeprecated(depBoundParam), true);

  // Deprecated + Unbound parameter
  const unboundHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      initialParameterId: FLOAT_UNBOUND.id,
      initialDependencyState: makeDependencyState(FLOAT_UNBOUND),
    })
  );
  assert.match(unboundHtml, /data-lifecycle-status="deprecated"/);
  assert.match(unboundHtml, /data-binding-status="unbound"/);
  assert.match(unboundHtml, /Replacement:.*Primary Thrust \(primaryThrust\)/);

  // Replacement target dependency report shows replacementReferences blocking deletion
  const targetDep = makeDependencyState(FLOAT_B, {
    replacementReferences: [{ parameterId: 'customTrimGain', relation: 'replacement_target' }],
    counts: {
      referencingDefinitions: 1,
      parameterDependencies: 0,
      migrationReferences: 0,
      replacementReferences: 1,
      referencingExpressions: 0,
      directExpressions: 0,
      transitiveExpressions: 0,
      visibilityDependencies: 0,
      presetReferences: 0,
      builtInPresets: 0,
      userPresets: 0,
      componentDependencies: 0,
      bindingReferences: 0,
      incompleteSources: 0,
      totalReferences: 1,
      blockingReasons: 1,
      warnings: 0,
    },
    deletionSafety: {
      potentiallySafeToDelete: false,
      deletable: false,
      safetyStatus: 'blocked',
      blockingReasons: [
        {
          code: 'replacement_target',
          category: 'replacement',
          message: 'Referenced as replacement by deprecated parameter customTrimGain.',
          count: 1,
        },
      ],
      warnings: [],
    },
  });
  const targetHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      initialParameterId: FLOAT_B.id,
      initialDependencyState: targetDep,
    })
  );
  assert.match(targetHtml, /data-lifecycle-status="active"/);
  assert.match(targetHtml, /data-deletion-safety="blocked"/);
  assert.match(targetHtml, /Referenced as replacement/);
});

// 17 & 21. Developer camera/component preservation & zero geometry regeneration
test('Lifecycle-only updates preserve Developer workspace state and do not trigger geometry regeneration', () => {
  const beforeDetail = makeDetail();
  const afterDetail = makeDetail({
    modelRevision: REV_2,
    parameters: beforeDetail.parameters.map((p) =>
      p.id === 'legacyThrust'
        ? { ...p, deprecated: true, replacementParameter: 'primaryThrust' }
        : p
    ),
  });

  // Preview schema change check must return false (no geometry regeneration)
  assert.equal(
    doesParameterSchemaChangeAffectPreview(beforeDetail, afterDetail, ['chassis', 'thruster']),
    false
  );

  // Developer preview request cache key must be identical before & after lifecycle edit
  const prevReq = buildDeveloperPreviewRequest(beforeDetail.modelId, beforeDetail, [
    'chassis',
    'thruster',
  ]);
  const nextReq = buildDeveloperPreviewRequest(afterDetail.modelId, afterDetail, [
    'chassis',
    'thruster',
  ]);
  assert.ok(prevReq && nextReq);
  assert.equal(buildDeveloperPreviewCacheKey(prevReq), buildDeveloperPreviewCacheKey(nextReq));

  // Developer state (selection, visible components, active component, visualization mode) preserved
  const catalog = {
    ...createInitialCatalogState(),
    loaded: true,
    models: [afterDetail],
  };
  let devState = createInitialDeveloperState();
  devState = selectDeveloperModel(devState, beforeDetail.modelId, catalog);
  devState = reconcileDeveloperComponentsForModel(devState, beforeDetail);
  devState = toggleDeveloperComponentVisibility(devState, 'thruster', COMPONENTS);
  devState = setDeveloperActiveComponent(devState, 'chassis', COMPONENTS);
  devState = setDeveloperVisualizationMode(devState, 'wireframe-vertices');
  devState = setDeveloperShowVertices(devState, false);

  const reconciledAfter = reconcileDeveloperComponentsForModel(devState, afterDetail);
  assert.equal(reconciledAfter.selectedModelId, beforeDetail.modelId);
  assert.deepEqual(reconciledAfter.visibleComponentIds, ['chassis']);
  assert.equal(reconciledAfter.activeComponentId, 'chassis');
  assert.equal(reconciledAfter.visualizationMode, 'wireframe-vertices');
  assert.equal(reconciledAfter.showVertices, false);

  // Sculpt generation cache key is also invariant to lifecycle metadata changes
  const appearance: MaterialAppearance = createDefaultAppearance();
  const sculptBefore = buildModelGenerationRequest({
    modelId: beforeDetail.modelId,
    modelDetail: beforeDetail,
    parameterValues: { legacyThrust: 1.35, primaryThrust: 1.0 },
    face: DEFAULT_FACE_PARAMS,
    body: DEFAULT_BODY_PARAMS,
    extraValues: {},
    appearance,
    resolution: 'low',
  });
  const sculptAfter = buildModelGenerationRequest({
    modelId: afterDetail.modelId,
    modelDetail: afterDetail,
    parameterValues: { legacyThrust: 1.35, primaryThrust: 1.0 },
    face: DEFAULT_FACE_PARAMS,
    body: DEFAULT_BODY_PARAMS,
    extraValues: {},
    appearance,
    resolution: 'low',
  });
  assert.ok(sculptBefore && sculptAfter);
  assert.equal(buildGenerationCacheKey(sculptBefore), buildGenerationCacheKey(sculptAfter));
});

// 18 & 19. Sculpt Mode deprecation indicator across all control types while remaining fully functional
test('Sculpt Mode displays deprecation indicators and replacements without hiding or disabling controls', () => {
  const deprecatedFloat: ParameterSchema = {
    ...FLOAT_A,
    deprecated: true,
    replacementParameter: 'primaryThrust',
  };

  // Helper builds clear notice with replacement label + id
  const notice = getParameterDeprecationNotice(deprecatedFloat, 'Primary Thrust');
  assert.ok(notice);
  assert.equal(notice.badgeText, 'Deprecated');
  assert.equal(notice.replacementId, 'primaryThrust');
  assert.match(notice.shortText, /Primary Thrust \(primaryThrust\)/);
  assert.match(notice.helpText, /Primary Thrust \(primaryThrust\)/);
  assert.equal(getParameterDeprecationNotice(FLOAT_B), null);

  // Visibility is unaffected by deprecation
  assert.equal(isParameterVisible(deprecatedFloat, { legacyThrust: 1.2 }), true);

  // Render all 7 types when deprecated: badge + help present, NO disabled attribute
  const deprecatedControls: Array<{
    def: ParameterSchema;
    value: ModelParameterValue;
    replacementLabel?: string | null;
  }> = [
    { def: deprecatedFloat, value: 1.25, replacementLabel: 'Primary Thrust' },
    { def: { ...INT_PARAM, deprecated: true, replacementParameter: null }, value: 4 },
    { def: BOOL_PARAM, value: true },
    { def: { ...ENUM_NARROW, deprecated: true, replacementParameter: 'armorStyleV2' }, value: 'light', replacementLabel: 'Armor Style V2' },
    {
      def: {
        ...ENUM_SUPERSET,
        options: [
          { value: 'light', label: 'Light' },
          { value: 'medium', label: 'Medium' },
          { value: 'heavy', label: 'Heavy' },
          { value: 'ultra', label: 'Ultra' },
        ],
        deprecated: true,
        replacementParameter: null,
      },
      value: 'light',
    },
    { def: COLOR_PARAM, value: '#d98a5c' },
    { def: { ...VEC3_A, deprecated: true, replacementParameter: 'targetVec3' }, value: [0, 0, 0], replacementLabel: 'Target Vec3' },
    { def: STRING_PARAM, value: 'MK-1' },
  ];

  for (const item of deprecatedControls) {
    const html = renderToStaticMarkup(
      React.createElement(SchemaParameterControl, {
        def: item.def,
        value: item.value,
        replacementLabel: item.replacementLabel ?? null,
        onChange: () => {},
        onReset: () => {},
      })
    );
    assert.match(html, /data-deprecated-indicator="true"/);
    assert.match(html, /data-deprecated-help="true"/);
    assert.match(html, /Deprecated/);
    assert.doesNotMatch(html, /\bdisabled\b/);
    if (item.def.replacementParameter) {
      assert.match(html, new RegExp(item.def.replacementParameter));
    }
  }

  // Active (non-deprecated) control has NO deprecation indicator
  const activeHtml = renderToStaticMarkup(
    React.createElement(SchemaParameterControl, {
      def: FLOAT_B,
      value: 1.0,
      onChange: () => {},
      onReset: () => {},
    })
  );
  assert.doesNotMatch(activeHtml, /data-deprecated-indicator/);
  assert.doesNotMatch(activeHtml, /data-deprecated-help/);

  // ControlDock passes replacementLabel dynamically from schema (non-human model)
  const mechaDetail = makeDetail({
    parameters: [deprecatedFloat, FLOAT_B],
  });
  const dockHtml = renderToStaticMarkup(
    React.createElement(ControlDock, {
      open: true,
      onToggleOpen: () => {},
      modelDetail: mechaDetail,
      selectedModelId: mechaDetail.modelId,
      sculptMode: 'drive',
      onSelectMode: () => {},
      activeCategory: 'propulsion',
      onSelectCategory: () => {},
      face: DEFAULT_FACE_PARAMS,
      body: DEFAULT_BODY_PARAMS,
      extraValues: { legacyThrust: 1.5, primaryThrust: 1.0 },
      parameterValues: { legacyThrust: 1.5, primaryThrust: 1.0 },
      onChangeFaceParam: () => {},
      onChangeBodyParam: () => {},
      onChangeExtraParam: () => {},
      onCommitCharacter: () => {},
      onResetCategory: () => {},
      onResetAll: () => {},
      onRandomize: () => {},
      onUndo: () => {},
      canUndo: false,
      appearance: createDefaultAppearance(),
      onChangeAppearance: () => {},
      resolution: 'low',
      onChangeResolution: () => {},
      customPresets: [],
      onSavePreset: () => {},
      onDeletePreset: () => {},
      meshStats: null,
    })
  );
  assert.match(dockHtml, /Legacy Thrust/);
  assert.match(dockHtml, /data-deprecated-indicator="true"/);
  assert.match(dockHtml, /Use Primary Thrust \(primaryThrust\)/);
  assert.match(dockHtml, /Primary Thrust/);
});

// 20. Preset values and undo/redo history preserved for deprecated parameters
test('Sculpt Mode preserves deprecated parameter values, presets, and undo/redo without redirecting to replacements', () => {
  const deprecatedFloat: ParameterSchema = {
    ...FLOAT_A,
    deprecated: true,
    replacementParameter: 'primaryThrust',
  };
  const mechaDetail = makeDetail({
    parameters: [deprecatedFloat, FLOAT_B],
  });

  let selection = createInitialSculptSelectionState(mechaDetail.modelId);
  selection = updateActiveSculptCustomization(selection, (curr) =>
    applySchemaToSculptCustomization(curr, mechaDetail)
  );

  // Changing deprecated parameter updates ONLY legacyThrust, never redirects to primaryThrust
  selection = updateActiveSculptCustomization(selection, (curr) => {
    const withHist = pushSculptHistory(curr, {
      face: curr.face,
      body: curr.body,
      extra: curr.extraValues,
      values: curr.values,
    });
    return setSculptParameterValue(withHist, deprecatedFloat, 1.65, mechaDetail);
  });

  let active = getActiveSculptCustomization(selection);
  assert.equal(active.values.legacyThrust, 1.65);
  assert.equal(active.values.primaryThrust, 1.0); // untouched!

  // Applying a preset referencing the deprecated parameter preserves its exact value
  const preset: ModelPresetDTO = mechaDetail.presets[0];
  selection = updateActiveSculptCustomization(selection, (curr) => {
    const withHist = pushSculptHistory(curr, {
      face: curr.face,
      body: curr.body,
      extra: curr.extraValues,
      values: curr.values,
    });
    return {
      ...withHist,
      values: { ...withHist.values, ...(preset.values ?? {}) },
      extraValues: { ...withHist.extraValues, ...(preset.values ?? {}) },
    };
  });
  active = getActiveSculptCustomization(selection);
  assert.equal(active.values.legacyThrust, 1.75);
  assert.equal(active.values.primaryThrust, 1.4);

  // Undo & redo restore previous deprecated parameter values accurately
  selection = updateActiveSculptCustomization(selection, undoSculptHistory);
  active = getActiveSculptCustomization(selection);
  assert.equal(active.values.legacyThrust, 1.65);
  assert.equal(active.values.primaryThrust, 1.0);

  selection = updateActiveSculptCustomization(selection, redoSculptHistory);
  active = getActiveSculptCustomization(selection);
  assert.equal(active.values.legacyThrust, 1.75);
  assert.equal(active.values.primaryThrust, 1.4);
});

// 22. ANAT-224D.3D Cross-workspace isolation, dirty-state protection, and stale async guard
test('Cross-workspace lifecycle editing keeps Sculpt isolated, tracks dirty state for model switching, and rejects stale async responses', () => {
  const deprecatedFloat: ParameterSchema = {
    ...FLOAT_A,
    deprecated: true,
    replacementParameter: 'primaryThrust',
  };
  const draftDetail = makeDetail({
    parameters: [deprecatedFloat, FLOAT_B, FLOAT_UNBOUND],
  });
  const secondModel = makeSummary({
    modelId: 'mecha_published',
    name: 'Mecha Published',
    label: 'Mecha Published',
    origin: 'packaged',
    status: 'published',
  });
  const catalog = {
    ...createInitialCatalogState(),
    loaded: true,
    models: [draftDetail, secondModel],
  };

  // Developer workspace tracks dirty state from unsaved lifecycle edits
  let devState = createInitialDeveloperState();
  devState = selectDeveloperModel(devState, draftDetail.modelId, catalog);
  devState = reconcileDeveloperComponentsForModel(devState, draftDetail);
  devState = setDeveloperDirty(devState, true);

  const devHtml = renderToStaticMarkup(
    React.createElement(WorkspaceManager, {
      activeWorkspace: 'developer',
      sculptWorkspace: React.createElement(ControlDock, {
        open: true,
        onToggleOpen: () => {},
        modelDetail: draftDetail,
        selectedModelId: draftDetail.modelId,
        sculptMode: 'drive',
        onSelectMode: () => {},
        activeCategory: 'propulsion',
        onSelectCategory: () => {},
        face: DEFAULT_FACE_PARAMS,
        body: DEFAULT_BODY_PARAMS,
        extraValues: { legacyThrust: 1.5, primaryThrust: 1.0 },
        parameterValues: { legacyThrust: 1.5, primaryThrust: 1.0 },
        onChangeFaceParam: () => {},
        onChangeBodyParam: () => {},
        onChangeExtraParam: () => {},
        onCommitCharacter: () => {},
        onResetCategory: () => {},
        onResetAll: () => {},
        onRandomize: () => {},
        onUndo: () => {},
        canUndo: true,
        appearance: createDefaultAppearance(),
        onChangeAppearance: () => {},
        resolution: 'low',
        onChangeResolution: () => {},
        customPresets: [],
        onSavePreset: () => {},
        onDeletePreset: () => {},
        meshStats: null,
      }),
      developerWorkspace: React.createElement(DeveloperWorkspace, {
        state: devState,
        catalogModels: catalog.models,
        selectedModelDetail: draftDetail,
      }),
    })
  );

  // DeveloperWorkspace renders modified document state while SculptWorkspace remains mounted/hidden with deprecated control intact
  assert.match(devHtml, /Document state.*modified/);
  assert.match(devHtml, /aria-hidden="true"/);
  assert.match(devHtml, /data-deprecated-indicator="true"/);
  assert.match(devHtml, /Parameter Lifecycle/);

  // Stale async response guards reject out-of-order responses after rapid model/parameter switching
  const asyncGuard = createAsyncRequestGuard();
  const tokModelA = asyncGuard.begin('mecha_draft');
  const tokModelB = asyncGuard.begin('mecha_published');
  assert.equal(asyncGuard.isCurrent(tokModelA, 'mecha_draft'), false);
  assert.equal(asyncGuard.isCurrent(tokModelB, 'mecha_published'), true);

  const lifecycleGuard = createDraftParameterSubmissionGuard();
  const sub1 = lifecycleGuard.tryAcquire('lifecycle:mecha_draft:legacyThrust');
  assert.notEqual(sub1, null);
  assert.equal(lifecycleGuard.isCurrent(sub1!, 'lifecycle:mecha_draft:primaryThrust'), false);
  assert.equal(lifecycleGuard.isCurrent(sub1!, 'lifecycle:mecha_published:legacyThrust'), false);
  lifecycleGuard.release(sub1!);
});
