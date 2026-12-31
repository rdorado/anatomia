import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createInitialDeveloperState,
  setDeveloperDirty,
  setDeveloperShowVertices,
  setDeveloperVisualizationMode,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  setDeveloperActiveComponent,
  toggleDeveloperComponentVisibility,
} from '../../src/workspaces/developer/developerComponents';
import {
  closeDeveloperDraft,
  createDraftAsyncOperationGuard,
  reopenDeveloperDraft,
} from '../../src/workspaces/developer/draftLifecycle';
import {
  buildUpdateDraftConfigurationPayload,
  buildUpdateDraftExpressionsPayload,
  buildUpdateDraftProfilesPayload,
  createConfigurationConflictState,
  extractServerExpressionValue,
  extractServerNumericValue,
} from '../../src/workspaces/developer/draftConfiguration';
import {
  createInitialSculptSelectionState,
  selectDeveloperModel,
  selectSculptModel,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';
import {
  ConfigurationPreviewApiError,
  type ModelConfigurationSchema,
  type ModelSummary,
} from '../../src/api/backendClient';

function makeSummary(id: string, status: 'published' | 'draft'): ModelSummary {
  return {
    schemaVersion: '1.0',
    modelId: id,
    modelVersion: '1.0.0',
    family: 'human',
    label: id,
    name: id,
    description: `${id} desc`,
    status,
    available: true,
    origin: status === 'draft' ? 'user-defined' : 'packaged',
    draftId: status === 'draft' ? `draft_${id}` : null,
    modelRevision: `sha256:${'a'.repeat(64)}`,
    geometryConfigRevision: `sha256:${'b'.repeat(64)}`,
    plugin: 'human',
    coordinateSystem: {
      units: 'studio_meters',
      upAxis: 'Y',
      forwardAxis: '+Z',
      rightAxis: '+X',
      handedness: 'right',
    },
    capabilities: {},
    resolutions: ['low', 'medium', 'high'],
    modes: [],
    componentIds: ['head', 'body'],
  };
}

test('ANAT-226A (A2): Developer workspace component, visualization, dirty-state, close/reopen, stale async & Sculpt isolation', () => {
  const catalog: ModelCatalogState = {
    loaded: true,
    models: [
      makeSummary('human', 'published'),
      makeSummary('draft_one', 'draft'),
      makeSummary('draft_two', 'draft'),
    ],
    errors: [],
  };

  const components = [
    {
      id: 'head',
      label: 'Head',
      plugin: 'human.head',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['bust'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['face'],
    },
    {
      id: 'body',
      label: 'Body',
      plugin: 'human.body',
      optional: true,
      defaultEnabled: true,
      dependencies: ['head'],
      meshes: ['torso'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['body'],
    },
  ];

  // Sculpt state stays locked to published 'human'
  let sculpt = createInitialSculptSelectionState();
  sculpt = selectSculptModel(sculpt, 'draft_one', catalog); // drafts rejected in Sculpt
  assert.equal(sculpt.selectedModelId, 'human');
  assert.ok(sculpt.error);

  // Developer session state transitions
  let dev = createInitialDeveloperState();
  dev = selectDeveloperModel(dev, 'draft_one', catalog);
  dev = {
    ...dev,
    visibleComponentIds: ['head', 'body'],
    activeComponentId: 'head',
    componentsByModelId: {
      draft_one: { visibleComponentIds: ['head', 'body'], activeComponentId: 'head', componentError: null },
    },
  };
  dev = toggleDeveloperComponentVisibility(dev, 'body', components);
  dev = setDeveloperActiveComponent(dev, 'head', components);
  dev = setDeveloperVisualizationMode(dev, 'wireframe');
  dev = setDeveloperShowVertices(dev, false);
  dev = setDeveloperDirty(dev, true);

  assert.deepEqual(dev.visibleComponentIds, ['head']);
  assert.equal(dev.activeComponentId, 'head');
  assert.equal(dev.visualizationMode, 'wireframe');
  assert.equal(dev.showVertices, false);
  assert.equal(dev.isDirty, true);

  // Async guard rejects stale responses across model switch & close
  const asyncGuard = createDraftAsyncOperationGuard();
  const hDraftOne = asyncGuard.begin('draft_one');
  const hDraftTwo = asyncGuard.begin('draft_two');
  assert.equal(hDraftOne.signal.aborted, true);
  assert.equal(asyncGuard.isCurrent(hDraftOne.seq, 'draft_one'), false);
  assert.equal(asyncGuard.isCurrent(hDraftTwo.seq, 'draft_two'), true);

  // Close preserves session-only UI preferences while clearing active selection & dirty flag
  const closed = closeDeveloperDraft(dev);
  asyncGuard.invalidate();
  assert.equal(hDraftTwo.signal.aborted, true);
  assert.equal(closed.selectedModelId, null);
  assert.equal(closed.lastClosedModelId, 'draft_one');
  assert.equal(closed.isDirty, false);
  assert.equal(closed.visualizationMode, 'wireframe');
  assert.equal(closed.showVertices, false);

  // Reopen restores session component selection & view preferences for draft_one
  const reopened = reopenDeveloperDraft(closed, 'draft_one', catalog);
  assert.equal(reopened.selectedModelId, 'draft_one');
  assert.deepEqual(reopened.visibleComponentIds, ['head']);
  assert.equal(reopened.activeComponentId, 'head');
  assert.equal(reopened.visualizationMode, 'wireframe');
  assert.equal(reopened.showVertices, false);
  assert.equal(sculpt.selectedModelId, 'human');
});

test('ANAT-226A (A3): Coefficient, expression, and profile editors share expectedModelRevision and 409 server-schema conflict recovery', () => {
  const rev = `sha256:${'1'.repeat(64)}`;
  const serverRev = `sha256:${'2'.repeat(64)}`;

  const schema: ModelConfigurationSchema = {
    schemaVersion: '1.0',
    family: 'human',
    modelId: 'draft_one',
    editable: true,
    unknownFieldsPolicy: 'read_only_preserve',
    sections: [
      {
        id: 'anatomy.headSculpt',
        targetFile: 'anatomy.yaml',
        sectionKey: 'headSculpt',
        label: 'Head Sculpt',
        effect: 'geometry',
        editable: true,
        fields: [
          {
            key: 'eyeHalfWRatio',
            path: 'anatomy.headSculpt.eyeHalfWRatio',
            label: 'Eye Half Width Ratio',
            type: 'float',
            default: 1.13,
            value: 1.13,
            min: 0.5,
            max: 2.0,
            step: 0.01,
            effect: 'geometry',
            editable: true,
          },
        ],
      },
      {
        id: 'anatomy.derivedHeadMetrics',
        targetFile: 'anatomy.yaml',
        sectionKey: 'derivedHeadMetrics',
        kind: 'expressions',
        label: 'Derived Head Metrics',
        effect: 'geometry',
        editable: true,
        allowAddRemoveKeys: false,
        fields: [
          {
            key: 'nose_width',
            path: 'anatomy.derivedHeadMetrics.nose_width',
            label: 'Nose Width',
            type: 'expression',
            default: '0.060 + noseWidth * 0.020',
            value: '0.060 + noseWidth * 0.020',
            effect: 'geometry',
            editable: true,
            requiredOutput: true,
          },
        ],
      },
      {
        id: 'profiles.head',
        targetFile: 'profiles.yaml',
        sectionKey: 'head',
        profilePath: 'head',
        kind: 'profiles',
        label: 'Head Profile',
        effect: 'geometry',
        editable: true,
        stationCount: 15,
        fields: [
          {
            key: 'rx',
            path: 'profiles.head.stations.4.rx',
            label: 'Lateral Radius (rx)',
            type: 'float',
            default: 0.76,
            value: 0.76,
            min: 0.0005,
            max: 3.0,
            step: 0.005,
            effect: 'geometry',
            editable: true,
            stationIndex: 4,
          },
        ],
      },
    ],
  };

  // All 3 editors construct patches against the identical expectedModelRevision token
  const numPayload = buildUpdateDraftConfigurationPayload(
    schema,
    { 'anatomy.headSculpt.eyeHalfWRatio': '1.21' },
    rev
  );
  const exprPayload = buildUpdateDraftExpressionsPayload(
    schema,
    { 'anatomy.derivedHeadMetrics.nose_width': '0.062 + noseWidth * 0.025' },
    rev
  );
  const profPayload = buildUpdateDraftProfilesPayload(
    schema,
    { 'profiles.head.stations.4.rx': '0.81' },
    rev
  );

  assert.equal(numPayload.expectedModelRevision, rev);
  assert.equal(exprPayload.expectedModelRevision, rev);
  assert.equal(profPayload.expectedModelRevision, rev);
  assert.deepEqual(numPayload.changes, { anatomy: { headSculpt: { eyeHalfWRatio: 1.21 } } });
  assert.deepEqual(exprPayload.changes, {
    anatomy: { derivedHeadMetrics: { nose_width: '0.062 + noseWidth * 0.025' } },
  });
  assert.deepEqual(profPayload.changes, {
    profiles: { head: { stations: { '4': { rx: 0.81 } } } },
  });

  // 409 conflict captures updated server values without clobbering local pending edits
  const serverSchema: ModelConfigurationSchema = {
    ...schema,
    sections: [
      {
        ...schema.sections[0],
        fields: [{ ...schema.sections[0].fields[0], value: 1.18 }],
      },
      {
        ...schema.sections[1],
        fields: [{ ...schema.sections[1].fields[0], value: '0.061 + noseWidth * 0.021' }],
      },
      schema.sections[2],
    ],
  };

  const err = new ConfigurationPreviewApiError('Revision conflict', 409, {
    code: 'revision_conflict',
    currentModelRevision: serverRev,
    currentConfigurationSchema: serverSchema,
  });
  const conflict = createConfigurationConflictState(err);
  assert.equal(conflict.currentModelRevision, serverRev);
  assert.equal(
    extractServerNumericValue(conflict.currentConfigurationSchema, 'anatomy.headSculpt.eyeHalfWRatio'),
    '1.18'
  );
  assert.equal(
    extractServerExpressionValue(
      conflict.currentConfigurationSchema,
      'anatomy.derivedHeadMetrics.nose_width'
    ),
    '0.061 + noseWidth * 0.021'
  );
});
