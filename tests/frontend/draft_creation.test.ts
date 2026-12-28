import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  CreateDraftResponse,
  ModelCatalogError,
  ModelCatalogResponse,
  ModelSummary,
} from '../../src/api/backendClient';
import { getModelSelectorEntries } from '../../src/components/ModelSelector';
import CreateDraftModal from '../../src/workspaces/developer/CreateDraftModal';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import ModelInspector from '../../src/workspaces/developer/ModelInspector';
import {
  canCreateDraftFromSelection,
  createSubmissionGuard,
  executeCreateDraftWorkflow,
  getSuggestedDraftName,
  validateDraftName,
} from '../../src/workspaces/developer/createDraftWorkflow';
import {
  createInitialSculptSelectionState,
  selectDeveloperModel,
  selectSculptModel,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';

const PACKAGED_HUMAN: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'human',
  modelVersion: '1.0.0',
  family: 'human',
  name: 'Human',
  label: 'Human',
  description: 'Packaged parametric human model.',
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
  capabilities: { exportObj: true, fullBody: true },
  resolutions: ['low', 'medium', 'high'],
  modes: [{ id: 'face', label: 'Face' }],
  componentIds: ['head', 'body'],
};

const CREATED_DRAFT_SUMMARY: ModelSummary = {
  ...PACKAGED_HUMAN,
  modelId: 'my_custom_human',
  modelVersion: '1.0.0-draft.1',
  name: 'My Custom Human',
  label: 'My Custom Human',
  status: 'draft',
  origin: 'user-defined',
  draftId: 'draft_my_custom_human',
  createdAt: '2026-12-28T15:00:00Z',
  updatedAt: '2026-12-28T15:00:00Z',
  sourceModelId: 'human',
  sourceModelVersion: '1.0.0',
  sourceOrigin: 'packaged',
};

const UNAVAILABLE_ERROR: ModelCatalogError = {
  modelId: 'broken_model',
  code: 'plugin_unavailable',
  error: "Plugin 'missing_family' is not registered.",
  origin: 'user-defined',
};

describe('ANAT-222: Developer Mode Create Draft from Existing Model', () => {
  it('enables Create Draft strictly for valid available models and disables it otherwise', () => {
    // Valid packaged model -> enabled
    assert.equal(
      canCreateDraftFromSelection({
        selectedModelId: 'human',
        summary: PACKAGED_HUMAN,
        catalogError: null,
        selectionError: null,
        catalogLoading: false,
      }),
      true
    );

    // Valid existing user-defined draft -> enabled
    assert.equal(
      canCreateDraftFromSelection({
        selectedModelId: 'my_custom_human',
        summary: CREATED_DRAFT_SUMMARY,
        catalogError: null,
        selectionError: null,
        catalogLoading: false,
      }),
      true
    );

    // No model selected -> disabled
    assert.equal(
      canCreateDraftFromSelection({
        selectedModelId: null,
        summary: null,
        catalogError: null,
        selectionError: null,
      }),
      false
    );

    // Catalog error / unavailable model / loading -> disabled
    assert.equal(
      canCreateDraftFromSelection({
        selectedModelId: 'broken_model',
        summary: null,
        catalogError: UNAVAILABLE_ERROR,
        selectionError: null,
      }),
      false
    );
    assert.equal(
      canCreateDraftFromSelection({
        selectedModelId: 'human',
        summary: { ...PACKAGED_HUMAN, available: false },
        catalogError: null,
        selectionError: null,
      }),
      false
    );
    assert.equal(
      canCreateDraftFromSelection({
        selectedModelId: 'human',
        summary: PACKAGED_HUMAN,
        catalogError: null,
        selectionError: null,
        catalogLoading: true,
      }),
      false
    );

    // Verify DeveloperWorkspace renders Create Draft button enabled vs disabled
    const disabledHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: createInitialDeveloperState(),
        catalogModels: [PACKAGED_HUMAN],
        catalogErrors: [UNAVAILABLE_ERROR],
      })
    );
    assert.match(disabledHtml, /Create Draft/);
    assert.match(disabledHtml, /disabled=""[^>]*aria-disabled="true"[^>]*title="Select a valid available model/);

    const enabledHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: { ...createInitialDeveloperState(), selectedModelId: 'human' },
        catalogModels: [PACKAGED_HUMAN],
        catalogErrors: [],
      })
    );
    assert.match(enabledHtml, /aria-disabled="false"/);
    assert.match(enabledHtml, /Create Draft/);
  });

  it('validates draft names and suggests clean default draft names', () => {
    assert.deepEqual(validateDraftName('  My Custom Human  '), {
      valid: true,
      trimmed: 'My Custom Human',
    });
    assert.equal(validateDraftName('').valid, false);
    assert.equal(validateDraftName('   ').valid, false);
    assert.equal(validateDraftName('Line\nBreak').valid, false);
    assert.equal(validateDraftName('a'.repeat(81)).valid, false);

    assert.equal(getSuggestedDraftName(PACKAGED_HUMAN, 'human'), 'Human Draft');
    assert.equal(
      getSuggestedDraftName({ ...CREATED_DRAFT_SUMMARY, label: 'Human Draft' }, 'human_draft'),
      'Human Draft Copy'
    );
  });

  it('prevents duplicate concurrent submissions via submission guard', async () => {
    const guard = createSubmissionGuard();
    let callCount = 0;
    let resolveFirst!: (val: string) => void;
    const firstPromise = new Promise<string>((resolve) => {
      resolveFirst = resolve;
    });

    const p1 = guard.run(async () => {
      callCount += 1;
      return firstPromise;
    });
    assert.equal(guard.isInFlight(), true);

    // Second submission while first is in flight must be skipped
    const p2 = await guard.run(async () => {
      callCount += 1;
      return 'duplicate';
    });
    assert.deepEqual(p2, { skipped: true });
    assert.equal(callCount, 1);

    resolveFirst('created');
    const r1 = await p1;
    assert.deepEqual(r1, { skipped: false, value: 'created' });
    assert.equal(guard.isInFlight(), false);

    // After completion, a new intentional submission is permitted
    const p3 = await guard.run(async () => {
      callCount += 1;
      return 'second';
    });
    assert.deepEqual(p3, { skipped: false, value: 'second' });
    assert.equal(callCount, 2);
  });

  it('creates a draft, refreshes catalog, selects it in Developer Mode, and keeps Sculpt Mode isolated', async () => {
    const initialCatalog: ModelCatalogState = {
      models: [PACKAGED_HUMAN],
      errors: [],
      loaded: true,
    };
    const sculptState = createInitialSculptSelectionState('human');
    const initialDevState = selectDeveloperModel(
      createInitialDeveloperState(),
      'human',
      initialCatalog
    );

    const createdResponse: CreateDraftResponse = {
      draftId: 'draft_my_custom_human',
      modelId: 'my_custom_human',
      modelVersion: '1.0.0-draft.1',
      schemaVersion: '1.0',
      name: 'My Custom Human',
      label: 'My Custom Human',
      status: 'draft',
      origin: 'user-defined',
      createdAt: '2026-12-28T15:00:00Z',
      updatedAt: '2026-12-28T15:00:00Z',
      sourceModelId: 'human',
      sourceModelVersion: '1.0.0',
      sourceOrigin: 'packaged',
    };

    const calls: Array<{ sourceModelId: string; name: string }> = [];
    const result = await executeCreateDraftWorkflow({
      sourceModelId: 'human',
      name: '  My Custom Human  ',
      developerState: initialDevState,
      createDraft: async (sourceModelId, name) => {
        calls.push({ sourceModelId, name });
        return createdResponse;
      },
      fetchCatalog: async (): Promise<ModelCatalogResponse> => ({
        models: [PACKAGED_HUMAN, CREATED_DRAFT_SUMMARY],
        errors: [],
      }),
    });

    assert.deepEqual(calls, [{ sourceModelId: 'human', name: 'My Custom Human' }]);
    assert.equal(result.created.modelId, 'my_custom_human');
    assert.equal(result.nextDeveloperState.selectedModelId, 'my_custom_human');
    assert.equal(result.nextDeveloperState.selectionError, null);

    // Sculpt selection remains completely unchanged on human and rejects the new draft
    assert.equal(sculptState.selectedModelId, 'human');
    const sculptEntries = getModelSelectorEntries(
      'sculpt',
      result.nextCatalogState.models,
      result.nextCatalogState.errors
    );
    assert.deepEqual(
      sculptEntries.map((e) => e.modelId),
      ['human']
    );
    const sculptAttempt = selectSculptModel(
      sculptState,
      'my_custom_human',
      result.nextCatalogState
    );
    assert.equal(sculptAttempt.selectedModelId, 'human');
    assert.equal(sculptAttempt.error?.reason, 'unavailable');

    // Developer selector lists both packaged human and the newly created draft
    const devEntries = getModelSelectorEntries(
      'developer',
      result.nextCatalogState.models,
      result.nextCatalogState.errors
    );
    assert.deepEqual(
      devEntries.map((e) => e.modelId),
      ['human', 'my_custom_human']
    );
  });

  it('renders CreateDraftModal accessibly and shows read-only provenance in ModelInspector', () => {
    const modalHtml = renderToStaticMarkup(
      React.createElement(CreateDraftModal, {
        open: true,
        sourceModelId: 'human',
        sourceSummary: PACKAGED_HUMAN,
        onClose: () => {},
        onCreateDraft: async (): Promise<CreateDraftResponse> => ({
          draftId: 'draft_my_custom_human',
          modelId: 'my_custom_human',
          status: 'draft',
          origin: 'user-defined',
        }),
      })
    );
    assert.match(modalHtml, /role="dialog"/);
    assert.match(modalHtml, /aria-modal="true"/);
    assert.match(modalHtml, /Create Model Draft/);
    assert.match(modalHtml, /Based on Human · v1\.0\.0/);
    assert.match(modalHtml, /id="create-draft-name-input"/);
    assert.match(modalHtml, /Create Draft/);

    // ModelInspector displays read-only provenance ("Based on") while staying strictly read-only
    const inspectorHtml = renderToStaticMarkup(
      React.createElement(ModelInspector, {
        selectedModelId: 'my_custom_human',
        summary: CREATED_DRAFT_SUMMARY,
      })
    );
    assert.doesNotMatch(inspectorHtml, /<(input|textarea|select|button|form)\b/i);
    assert.match(inspectorHtml, /User-defined/);
    assert.match(inspectorHtml, /Based on/);
    assert.match(inspectorHtml, /human · v1\.0\.0/);
  });
});
