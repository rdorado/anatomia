import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DraftParameterApiError,
  deleteDraftParameter,
  fetchParameterDependencies,
  type CategorySchema,
  type ComponentDescriptorSchema,
  type ModelDetail,
  type ModelSummary,
  type ParameterDependencyReport,
  type ParameterSchema,
} from '../../src/api/backendClient';
import {
  createInitialDeveloperState,
  setDeveloperShowVertices,
  setDeveloperVisualizationMode,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  reconcileDeveloperComponentsForModel,
  setDeveloperActiveComponent,
  toggleDeveloperComponentVisibility,
} from '../../src/workspaces/developer/developerComponents';
import DraftParameterEditor from '../../src/workspaces/developer/DraftParameterEditor';
import {
  buildDeleteDraftParameterPayload,
  createDraftParameterDeleteConflict,
  createDraftParameterSubmissionGuard,
  doesParameterSchemaChangeAffectPreview,
  evaluateParameterDeletionUiState,
  isParameterDeletionBlockedError,
  isParameterRevisionConflictError,
  reconcileSelectionAfterParameterDeletion,
  type ParameterDependencyLoadState,
} from '../../src/workspaces/developer/draftParameters';
import {
  createInitialCatalogState,
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
  pushSculptHistory,
  selectDeveloperModel,
  undoSculptHistory,
  updateActiveSculptCustomization,
} from '../../src/workspaces/modelSelectionState';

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

const BOUND_PARAM: ParameterSchema = {
  id: 'thrusterOutput',
  label: 'Thruster Output',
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
};

const UNBOUND_PARAM: ParameterSchema = {
  id: 'customFinTrim',
  label: 'Custom Fin Trim',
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
};

const SECOND_UNBOUND_PARAM: ParameterSchema = {
  id: 'customHullNote',
  label: 'Custom Hull Note',
  type: 'string',
  scope: 'global',
  group: 'structure',
  category: 'hull',
  component: '',
  affectsComponents: [],
  default: 'mark-1',
  order: 1,
  bindingStatus: 'unbound',
};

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
    description: 'Editable draft.',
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
    capabilities: {},
    resolutions: ['low', 'medium'],
    modes: [],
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
    parameters: [BOUND_PARAM, UNBOUND_PARAM, SECOND_UNBOUND_PARAM],
    components: COMPONENTS,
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

function makeReport(
  param: ParameterSchema,
  overrides: Partial<ParameterDependencyReport> = {}
): ParameterDependencyReport {
  return {
    readOnlyAnalysis: true,
    analysisComplete: true,
    analyzedSources: [
      'parameter_definitions',
      'migrations',
      'derived_expressions',
      'visibility_rules',
      'builtin_presets',
      'components',
      'bindings',
      'user_presets',
    ],
    incompleteSources: [],
    model: {
      modelId: 'mecha_draft',
      modelVersion: '1.0.0',
      origin: 'user-defined',
      status: 'draft',
      isDraft: true,
      plugin: 'mecha',
      manifestRevision: 'sha256:' + 'a'.repeat(64),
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
    counts: {
      referencingDefinitions: 0,
      parameterDependencies: 0,
      migrationReferences: 0,
      referencingExpressions: 0,
      directExpressions: 0,
      transitiveExpressions: 0,
      visibilityDependencies: 0,
      presetReferences: 0,
      builtInPresets: 0,
      userPresets: 0,
      otherModelPresetsIgnored: 0,
      componentDependencies: 0,
      bindingReferences: 0,
      incompleteSources: 0,
      totalReferences: 0,
      blockingReasons: 0,
      warnings: 0,
    },
    deletionSafety: {
      potentiallySafeToDelete: true,
      deletable: true,
      safetyStatus: 'potentially_safe',
      blockingReasons: [],
      warnings: [],
    },
    ...overrides,
  };
}

// 1. Delete availability: only shown for editable drafts, enabled only for potentially_safe
test('Delete is shown only for editable drafts and enabled only when potentially_safe', () => {
  const safeState: ParameterDependencyLoadState = {
    status: 'loaded',
    report: makeReport(UNBOUND_PARAM),
    error: null,
  };
  const uiSafe = evaluateParameterDeletionUiState(true, UNBOUND_PARAM, safeState, false, REV_1);
  assert.equal(uiSafe.visible, true);
  assert.equal(uiSafe.enabled, true);
  assert.equal(uiSafe.safetyStatus, 'potentially_safe');
  assert.equal(uiSafe.reason, null);

  // Packaged model hides Delete completely
  const uiPackaged = evaluateParameterDeletionUiState(false, UNBOUND_PARAM, safeState, false, REV_1);
  assert.equal(uiPackaged.visible, false);
  assert.equal(uiPackaged.enabled, false);

  const draftDetail = makeDetail();
  const safeHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      initialParameterId: UNBOUND_PARAM.id,
      initialDependencyState: safeState,
      onDeleteParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(safeHtml, /Delete Parameter/);
  assert.match(safeHtml, /Potentially Safe/);
  assert.doesNotMatch(safeHtml, /data-delete-unavailable-reason/);

  const packagedDetail = makeDetail({
    modelId: 'mecha_packaged',
    origin: 'packaged',
    status: 'published',
  });
  const packagedHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: packagedDetail.modelId,
      summary: packagedDetail,
      detail: packagedDetail,
      initialParameterId: UNBOUND_PARAM.id,
      initialDependencyState: safeState,
      onDeleteParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.doesNotMatch(packagedHtml, /Delete Parameter/);
  assert.match(packagedHtml, /Packaged models are read-only/);
});

// 2. Disabled states & clear explanations for caution, blocked, bound, incomplete, loading, error
test('Delete stays disabled with clear explanations for caution, blocked, bound, incomplete, loading, and error states', () => {
  const cautionReport = makeReport(UNBOUND_PARAM, {
    counts: {
      ...makeReport(UNBOUND_PARAM).counts,
      presetReferences: 1,
      userPresets: 1,
      totalReferences: 1,
      warnings: 1,
    },
    deletionSafety: {
      potentiallySafeToDelete: true,
      deletable: false,
      safetyStatus: 'caution',
      blockingReasons: [],
      warnings: [
        {
          code: 'referenced_by_user_preset',
          category: 'presets',
          message: 'Stored in 1 user-saved preset(s).',
          count: 1,
        },
      ],
    },
  });
  const uiCaution = evaluateParameterDeletionUiState(
    true,
    UNBOUND_PARAM,
    { status: 'loaded', report: cautionReport, error: null },
    false,
    REV_1
  );
  assert.equal(uiCaution.visible, true);
  assert.equal(uiCaution.enabled, false);
  assert.equal(uiCaution.safetyStatus, 'caution');
  assert.match(uiCaution.reason ?? '', /user-saved preset/);

  const blockedReport = makeReport(BOUND_PARAM, {
    bindingStatus: 'bound',
    deletionSafety: {
      potentiallySafeToDelete: false,
      deletable: false,
      safetyStatus: 'blocked',
      blockingReasons: [
        {
          code: 'bound_parameter',
          category: 'binding',
          message: "Parameter 'thrusterOutput' is bound to procedural plugin 'mecha'.",
          count: 1,
        },
      ],
      warnings: [],
    },
  });
  const uiBlocked = evaluateParameterDeletionUiState(
    true,
    BOUND_PARAM,
    { status: 'loaded', report: blockedReport, error: null },
    false,
    REV_1
  );
  assert.equal(uiBlocked.enabled, false);
  assert.equal(uiBlocked.safetyStatus, 'blocked');
  assert.match(uiBlocked.reason ?? '', /bound to procedural plugin/);

  const incompleteReport = makeReport(UNBOUND_PARAM, {
    analysisComplete: false,
    incompleteSources: [
      {
        code: 'corrupt_user_presets',
        source: 'user_presets',
        message: 'User presets storage contains malformed JSON.',
      },
    ],
    deletionSafety: {
      potentiallySafeToDelete: false,
      deletable: false,
      safetyStatus: 'blocked',
      blockingReasons: [
        {
          code: 'incomplete_dependency_analysis',
          category: 'analysis',
          message: 'Dependency analysis is incomplete: User presets storage contains malformed JSON.',
          count: 1,
        },
      ],
      warnings: [],
    },
  });
  const uiIncomplete = evaluateParameterDeletionUiState(
    true,
    UNBOUND_PARAM,
    { status: 'loaded', report: incompleteReport, error: null },
    false,
    REV_1
  );
  assert.equal(uiIncomplete.enabled, false);
  assert.match(uiIncomplete.reason ?? '', /incomplete/i);

  const uiLoading = evaluateParameterDeletionUiState(
    true,
    UNBOUND_PARAM,
    { status: 'loading', report: null, error: null },
    false,
    REV_1
  );
  assert.equal(uiLoading.enabled, false);
  assert.equal(uiLoading.safetyStatus, 'loading');
  assert.match(uiLoading.reason ?? '', /Analyzing/);

  const uiError = evaluateParameterDeletionUiState(
    true,
    UNBOUND_PARAM,
    { status: 'error', report: null, error: 'Network timeout while checking dependencies.' },
    false,
    REV_1
  );
  assert.equal(uiError.enabled, false);
  assert.equal(uiError.safetyStatus, 'error');
  assert.match(uiError.reason ?? '', /Network timeout/);

  // Verify SSR renders disabled state + explanation for caution
  const detail = makeDetail();
  const cautionHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      summary: detail,
      detail,
      initialParameterId: UNBOUND_PARAM.id,
      initialDependencyState: { status: 'loaded', report: cautionReport, error: null },
      onDeleteParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(cautionHtml, /data-deletion-safety="caution"/);
  assert.match(cautionHtml, /data-delete-unavailable-reason="true"/);
  assert.match(cautionHtml, /Stored in 1 user-saved preset/);
});

// 3 & 4. Confirmation dialog shows parameter ID and Name + Cancel button
test('Confirmation dialog displays parameter ID, parameter name, Cancel, and Confirm Delete', () => {
  const detail = makeDetail();
  const safeState: ParameterDependencyLoadState = {
    status: 'loaded',
    report: makeReport(UNBOUND_PARAM),
    error: null,
  };

  const confirmHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      summary: detail,
      detail,
      initialParameterId: UNBOUND_PARAM.id,
      initialDependencyState: safeState,
      initialDeleteConfirmOpen: true,
      onDeleteParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(confirmHtml, /role="alertdialog"/);
  assert.match(confirmHtml, /Confirm parameter deletion/);
  assert.match(confirmHtml, /Custom Fin Trim/);
  assert.match(confirmHtml, /customFinTrim/);
  assert.match(confirmHtml, /Cancel/);
  assert.match(confirmHtml, /Confirm Delete/);

  // When not confirmed (or after Cancel), dialog is closed and Delete Parameter button is shown
  const closedHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      summary: detail,
      detail,
      initialParameterId: UNBOUND_PARAM.id,
      initialDependencyState: safeState,
      initialDeleteConfirmOpen: false,
      onDeleteParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.doesNotMatch(closedHtml, /role="alertdialog"/);
  assert.match(closedHtml, /Delete Parameter/);
});

// 5. Loading progress, actionable error states, and deleteDraftParameter / fetchParameterDependencies client transport
test('Loading progress, error states, and API client transport handle 200 and structured 409 errors', async () => {
  const detail = makeDetail();
  const safeState: ParameterDependencyLoadState = {
    status: 'loaded',
    report: makeReport(UNBOUND_PARAM),
    error: null,
  };

  // Deleting progress indicator
  const deletingHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      summary: detail,
      detail,
      initialParameterId: UNBOUND_PARAM.id,
      initialDependencyState: safeState,
      initialDeleteConfirmOpen: true,
      initialDeleting: true,
      onDeleteParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(deletingHtml, /Deleting…/);

  // Actionable deletion error banner
  const errorHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      summary: detail,
      detail,
      initialParameterId: UNBOUND_PARAM.id,
      initialDependencyState: safeState,
      initialDeleteError: 'Cannot delete parameter: referenced by a user preset.',
      onDeleteParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(errorHtml, /role="alert"/);
  assert.match(errorHtml, /referenced by a user preset/);

  // Payload builder requires modelRevision
  assert.deepEqual(buildDeleteDraftParameterPayload(REV_1), {
    expectedModelRevision: REV_1,
  });
  assert.throws(() => buildDeleteDraftParameterPayload(''), /revision token is missing/i);

  // Mock fetch for fetchParameterDependencies & deleteDraftParameter (200 & 409 blocked)
  const originalFetch = globalThis.fetch;
  try {
    let seenMethod = '';
    let seenBody = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seenMethod = init?.method ?? 'GET';
      seenBody = typeof init?.body === 'string' ? init.body : '';

      if (url.endsWith('/dependencies')) {
        return new Response(JSON.stringify(makeReport(UNBOUND_PARAM)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/parameters/blockedParam')) {
        return new Response(
          JSON.stringify({
            error: 'Cannot delete parameter: referenced by expression.',
            code: 'parameter_has_dependencies',
            parameterId: 'blockedParam',
            safetyStatus: 'blocked',
            blockingReasons: [
              {
                code: 'referenced_by_expression',
                category: 'expressions',
                message: 'Referenced by 1 derived-metric expression(s).',
                count: 1,
              },
            ],
            warnings: [],
            dependencyReport: makeReport(BOUND_PARAM, {
              deletionSafety: {
                potentiallySafeToDelete: false,
                deletable: false,
                safetyStatus: 'blocked',
                blockingReasons: [],
                warnings: [],
              },
            }),
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          modelId: 'mecha_draft',
          modelVersion: '1.0.0',
          parameterId: 'customFinTrim',
          deleted: true,
          modelRevision: REV_2,
          model: makeDetail({
            modelRevision: REV_2,
            parameters: [BOUND_PARAM, SECOND_UNBOUND_PARAM],
          }),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const dep = await fetchParameterDependencies('mecha_draft', 'customFinTrim');
    assert.equal(dep.deletionSafety.safetyStatus, 'potentially_safe');

    const ok = await deleteDraftParameter('mecha_draft', 'customFinTrim', {
      expectedModelRevision: REV_1,
    });
    assert.equal(seenMethod, 'DELETE');
    assert.deepEqual(JSON.parse(seenBody), { expectedModelRevision: REV_1 });
    assert.equal(ok.deleted, true);
    assert.equal(ok.modelRevision, REV_2);

    await assert.rejects(
      () =>
        deleteDraftParameter('mecha_draft', 'blockedParam', {
          expectedModelRevision: REV_1,
        }),
      (err: unknown) => {
        assert.ok(err instanceof DraftParameterApiError);
        assert.equal(err.status, 409);
        assert.equal(err.code, 'parameter_has_dependencies');
        assert.equal(isParameterDeletionBlockedError(err), true);
        assert.equal(isParameterRevisionConflictError(err), false);
        assert.ok(err.dependencyReport);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 6. Duplicate submission prevention
test('Submission guard prevents duplicate deletion requests while one is in flight', () => {
  const guard = createDraftParameterSubmissionGuard();
  const token1 = guard.tryAcquire('delete:mecha_draft:customFinTrim');
  assert.notEqual(token1, null);
  assert.equal(guard.isSubmitting(), true);
  assert.equal(guard.tryAcquire('delete:mecha_draft:customFinTrim'), null);
  assert.equal(guard.isCurrent(token1!, 'delete:mecha_draft:customFinTrim'), true);

  guard.release(token1!);
  assert.equal(guard.isSubmitting(), false);
  const token2 = guard.tryAcquire('delete:mecha_draft:customFinTrim');
  assert.notEqual(token2, null);
});

// 7 & 8. Revision conflict recovery offers Reload latest only (no auto-retry) & refreshes dependency state
test('Revision conflict recovery offers Reload latest without auto-retry and requires re-confirmation', () => {
  const conflictErr = new DraftParameterApiError(
    'Draft was modified since you loaded it.',
    409,
    {
      code: 'revision_conflict',
      currentModelRevision: REV_2,
      currentMetadata: makeSummary({ modelRevision: REV_2 }),
      currentParameter: UNBOUND_PARAM,
    }
  );
  assert.equal(isParameterRevisionConflictError(conflictErr), true);
  assert.equal(isParameterDeletionBlockedError(conflictErr), false);

  const conflict = createDraftParameterDeleteConflict(conflictErr, UNBOUND_PARAM.id);
  assert.equal(conflict.currentModelRevision, REV_2);
  assert.equal(conflict.parameterId, UNBOUND_PARAM.id);

  const detail = makeDetail();
  const conflictHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: detail.modelId,
      summary: detail,
      detail,
      initialParameterId: UNBOUND_PARAM.id,
      initialDependencyState: { status: 'loaded', report: makeReport(UNBOUND_PARAM), error: null },
      initialDeleteConflict: conflict,
      onDeleteParameter: async () => {
        throw new Error('must not auto-retry');
      },
      onReloadDraft: async () => detail,
    })
  );
  assert.match(conflictHtml, /Draft parameter deletion conflict/);
  assert.match(conflictHtml, /Nothing was deleted/);
  assert.match(conflictHtml, /confirmation is required again/i);
  assert.match(conflictHtml, /Reload latest/);
  // Must NOT expose a one-click Confirm Delete or Overwrite button while conflict is unresolved
  assert.doesNotMatch(conflictHtml, /Confirm Delete/);
  assert.doesNotMatch(conflictHtml, /Overwrite/);
});

// 9 & 10. Parameter selection reconciliation & zero-parameter model handling
test('Selection reconciliation picks next parameter cleanly and handles zero-parameter models', () => {
  // Sibling in same category ('hull') selected first
  const afterFirst = makeDetail({
    modelRevision: REV_2,
    parameters: [BOUND_PARAM, SECOND_UNBOUND_PARAM],
  });
  const sel1 = reconcileSelectionAfterParameterDeletion(afterFirst, UNBOUND_PARAM.id, 'hull');
  assert.deepEqual(sel1, { categoryId: 'hull', parameterId: SECOND_UNBOUND_PARAM.id });

  // Category 'hull' now empty -> falls back to parameter in 'propulsion'
  const afterSecond = makeDetail({
    modelRevision: REV_2,
    parameters: [BOUND_PARAM],
  });
  const sel2 = reconcileSelectionAfterParameterDeletion(
    afterSecond,
    SECOND_UNBOUND_PARAM.id,
    'hull'
  );
  assert.deepEqual(sel2, { categoryId: 'propulsion', parameterId: BOUND_PARAM.id });

  // Zero-parameter model -> parameterId: null, preserves valid category
  const zeroParamDetail = makeDetail({
    modelRevision: REV_2,
    parameters: [],
  });
  const selZero = reconcileSelectionAfterParameterDeletion(
    zeroParamDetail,
    BOUND_PARAM.id,
    'propulsion'
  );
  assert.deepEqual(selZero, { categoryId: 'propulsion', parameterId: null });

  const zeroHtml = renderToStaticMarkup(
    React.createElement(DraftParameterEditor, {
      selectedModelId: zeroParamDetail.modelId,
      summary: zeroParamDetail,
      detail: zeroParamDetail,
      onCreateParameter: async () => {
        throw new Error('not called');
      },
    })
  );
  assert.match(zeroHtml, /does not define any parameters yet/i);
  assert.match(zeroHtml, /Add Parameter/);
});

// 11 & 12. Developer viewport preservation & Sculpt Mode isolation
test('Deleting an unbound parameter avoids unnecessary 3D regeneration and preserves Developer & Sculpt state', () => {
  const beforeDetail = makeDetail();
  const afterDetail = makeDetail({
    modelRevision: REV_2,
    parameters: [BOUND_PARAM, SECOND_UNBOUND_PARAM],
  });

  // Unbound removal must NOT trigger 3D preview regeneration
  assert.equal(
    doesParameterSchemaChangeAffectPreview(beforeDetail, afterDetail, ['chassis', 'thruster']),
    false
  );

  // Removing a bound parameter WOULD be flagged (safety check)
  const missingBound = makeDetail({
    modelRevision: REV_2,
    parameters: [UNBOUND_PARAM, SECOND_UNBOUND_PARAM],
  });
  assert.equal(
    doesParameterSchemaChangeAffectPreview(beforeDetail, missingBound, ['chassis', 'thruster']),
    true
  );

  // Developer Mode component visibility, active component, topology mode & vertex toggle stay intact
  const catalog = {
    ...createInitialCatalogState(),
    loaded: true,
    models: [beforeDetail],
  };
  let devState = createInitialDeveloperState();
  devState = selectDeveloperModel(devState, beforeDetail.modelId, catalog);
  devState = reconcileDeveloperComponentsForModel(devState, beforeDetail);
  devState = toggleDeveloperComponentVisibility(devState, 'thruster', COMPONENTS);
  devState = setDeveloperActiveComponent(devState, 'chassis', COMPONENTS);
  devState = setDeveloperVisualizationMode(devState, 'solid-wireframe');
  devState = setDeveloperShowVertices(devState, false);

  const afterReconcile = reconcileDeveloperComponentsForModel(devState, afterDetail);
  assert.deepEqual(afterReconcile.visibleComponentIds, ['chassis']);
  assert.equal(afterReconcile.activeComponentId, 'chassis');
  assert.equal(afterReconcile.visualizationMode, 'solid-wireframe');
  assert.equal(afterReconcile.showVertices, false);
  assert.equal(afterReconcile.selectedModelId, beforeDetail.modelId);

  // Sculpt Mode selection, values, and undo history stay completely isolated
  let sculpt = createInitialSculptSelectionState('human');
  const beforeActive = getActiveSculptCustomization(sculpt);
  sculpt = updateActiveSculptCustomization(sculpt, (curr) =>
    pushSculptHistory(curr, {
      face: curr.face,
      body: curr.body,
      extra: curr.extraValues,
      values: curr.values,
    })
  );
  sculpt = updateActiveSculptCustomization(sculpt, (curr) => ({
    ...curr,
    face: { ...curr.face, jawWidth: 0.42 },
    values: { ...curr.values, jawWidth: 0.42 },
  }));
  assert.equal(sculpt.selectedModelId, 'human');
  assert.equal(getActiveSculptCustomization(sculpt).face.jawWidth, 0.42);

  const undone = updateActiveSculptCustomization(sculpt, undoSculptHistory);
  assert.equal(getActiveSculptCustomization(undone).face.jawWidth, beforeActive.face.jawWidth);
});
