import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ModelCatalogError,
  ModelDetail,
  ModelSummary,
} from '../../src/api/backendClient';
import ModelSelector, {
  getModelSelectorEntries,
} from '../../src/components/ModelSelector';
import ModelInspector from '../../src/workspaces/developer/ModelInspector';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  createInitialSculptSelectionState,
  selectDeveloperModel,
  selectSculptModel,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';

const PACKAGED_HUMAN_SUMMARY: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'human',
  modelVersion: '1.0.0',
  family: 'human',
  name: 'Human',
  label: 'Human',
  description: 'Packaged anatomical human model.',
  status: 'published',
  available: true,
  origin: 'packaged',
  plugin: 'human',
  coordinateSystem: {
    units: 'studio_meters',
    upAxis: 'Y',
    forwardAxis: '+Z',
    rightAxis: '+X',
    handedness: 'right',
  },
  capabilities: { fullBody: true, exportObj: true, exportMtl: true },
  resolutions: ['low', 'medium', 'high'],
  modes: [{ id: 'face', label: 'Face' }],
  componentIds: ['head', 'body'],
};

const USER_DRAFT_SUMMARY: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'human_study_draft',
  modelVersion: '1.1.0-draft.1',
  family: 'human',
  name: 'Human Study Draft',
  label: 'Human Study Draft',
  description: 'User-defined draft stored under ANATOMIA_DATA_DIR/models/drafts.',
  status: 'draft',
  available: true,
  origin: 'user-defined',
  draftId: 'draft_human_study',
  createdAt: '2026-12-28T10:00:00Z',
  updatedAt: '2026-12-28T12:00:00Z',
  plugin: 'human',
  coordinateSystem: {
    units: 'studio_meters',
    upAxis: 'Y',
    forwardAxis: '+Z',
    rightAxis: '+X',
    handedness: 'right',
  },
  capabilities: { fullBody: false, exportObj: true },
  resolutions: ['low', 'medium'],
  modes: [{ id: 'face', label: 'Face' }],
  componentIds: ['head'],
  components: [
    {
      id: 'head',
      label: 'Head & Bust',
      plugin: 'human.head',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['bust'],
      capabilities: { ears: true },
      attachments: [],
      parameterGroups: ['face'],
    },
  ],
};

const USER_DRAFT_DETAIL: ModelDetail = {
  ...USER_DRAFT_SUMMARY,
  categories: [
    { id: 'identity', label: 'Identity', group: 'face', order: 0, component: 'head' },
  ],
  parameters: [
    {
      id: 'gender',
      type: 'float',
      scope: 'family',
      group: 'face',
      component: 'head',
      affectsComponents: ['head'],
      category: 'identity',
      order: 0,
      label: 'Gender Expression',
      default: 0,
      min: -1,
      max: 1,
      step: 0.01,
    },
  ],
  components: USER_DRAFT_SUMMARY.components!,
  materials: {
    finishes: [],
    skinTones: [],
    irisColors: [],
    hairColors: [],
    lipColors: [],
  },
  presets: [],
};

const DRAFT_ERRORS: ModelCatalogError[] = [
  {
    modelId: 'corrupt_user_draft',
    code: 'invalid_model',
    error: "Incomplete draft 'corrupt_user_draft': missing manifest.yaml.",
    origin: 'user-defined',
  },
  {
    modelId: 'missing_plugin_draft',
    code: 'plugin_unavailable',
    error: "Trusted family plugin 'alien' is not registered.",
    origin: 'user-defined',
  },
];

describe('ANAT-221: Draft Model Catalog and Inspector Compatibility', () => {
  it('excludes user-defined drafts from Sculpt Mode while exposing them in Developer Mode', () => {
    const catalogState: ModelCatalogState = {
      models: [PACKAGED_HUMAN_SUMMARY, USER_DRAFT_SUMMARY],
      errors: DRAFT_ERRORS,
      loaded: true,
    };

    const sculptEntries = getModelSelectorEntries('sculpt', catalogState.models, catalogState.errors);
    assert.deepEqual(
      sculptEntries.map((e) => e.modelId),
      ['human']
    );

    const devEntries = getModelSelectorEntries('developer', catalogState.models, catalogState.errors);
    assert.deepEqual(
      devEntries.map((e) => e.modelId),
      ['human', 'human_study_draft', 'corrupt_user_draft', 'missing_plugin_draft']
    );
    assert.equal(devEntries.find((e) => e.modelId === 'human_study_draft')?.selectable, true);
    assert.equal(devEntries.find((e) => e.modelId === 'corrupt_user_draft')?.selectable, false);
    assert.equal(devEntries.find((e) => e.modelId === 'missing_plugin_draft')?.selectable, false);

    // Sculpt selection rejects user-defined draft and retains packaged human
    const sculptInitial = createInitialSculptSelectionState('human');
    const sculptAttempt = selectSculptModel(sculptInitial, 'human_study_draft', catalogState);
    assert.equal(sculptAttempt.selectedModelId, 'human');
    assert.equal(sculptAttempt.error?.reason, 'unavailable');

    // Developer selection accepts user-defined draft cleanly
    const devInitial = createInitialDeveloperState();
    const devSelected = selectDeveloperModel(devInitial, 'human_study_draft', catalogState);
    assert.equal(devSelected.selectedModelId, 'human_study_draft');
    assert.equal(devSelected.selectionError, null);

    const sculptHtml = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        workspace: 'sculpt',
        models: catalogState.models,
        catalogErrors: catalogState.errors,
        selectedModelId: 'human',
        onSelectModel: () => {},
      })
    );
    assert.match(sculptHtml, /Human/);
    assert.doesNotMatch(sculptHtml, /Human Study Draft/);

    const devHtml = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        workspace: 'developer',
        models: catalogState.models,
        catalogErrors: catalogState.errors,
        selectedModelId: 'human_study_draft',
        onSelectModel: () => {},
      })
    );
    assert.match(devHtml, /Human Study Draft/);
    assert.match(devHtml, /draft/);
  });

  it('renders user-defined draft origin, status, version, and components in ModelInspector without modification', () => {
    const html = renderToStaticMarkup(
      React.createElement(ModelInspector, {
        selectedModelId: 'human_study_draft',
        summary: USER_DRAFT_SUMMARY,
        detail: USER_DRAFT_DETAIL,
      })
    );

    assert.match(html, /Human Study Draft/);
    assert.match(html, /human_study_draft/);
    assert.match(html, /1\.1\.0-draft\.1/);
    assert.match(html, /draft/i);
    assert.match(html, /User-defined/);
    assert.match(html, /Head &amp; Bust/);
    assert.match(html, /human\.head/);
  });
});
