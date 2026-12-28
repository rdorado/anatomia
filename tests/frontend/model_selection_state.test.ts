import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_SCULPT_MODEL_ID,
  MAX_SCULPT_HISTORY,
  type ModelCatalogState,
  areParamMapsEqual,
  createInitialCatalogState,
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
  mergeMissingExtraDefaults,
  pushSculptHistory,
  redoSculptHistory,
  selectDeveloperModel,
  selectSculptModel,
  undoSculptHistory,
  updateActiveSculptCustomization,
} from '../../src/workspaces/modelSelectionState';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import WorkspaceManager from '../../src/workspaces/WorkspaceManager';
import SculptWorkspace from '../../src/workspaces/sculpt/SculptWorkspace';
import type { ModelSummary } from '../../src/api/backendClient';

function makeSummary(
  modelId: string,
  overrides?: Partial<ModelSummary>
): ModelSummary {
  return {
    schemaVersion: '1.0',
    modelId,
    modelVersion: '1.0.0',
    family: modelId,
    name: modelId.charAt(0).toUpperCase() + modelId.slice(1),
    label: modelId.charAt(0).toUpperCase() + modelId.slice(1),
    description: `${modelId} model`,
    status: 'published',
    available: true,
    plugin: modelId,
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
    componentIds: ['head'],
    ...overrides,
  };
}

const SYNTHETIC_CATALOG: ModelCatalogState = {
  loaded: true,
  models: [
    makeSummary('human', { status: 'published', available: true }),
    makeSummary('alpha', { status: 'published', available: true }),
    makeSummary('beta_draft', { status: 'draft', available: true }),
    makeSummary('gamma_old', { status: 'deprecated', available: true }),
    makeSummary('offline_model', { status: 'published', available: false }),
  ],
  errors: [
    {
      modelId: 'broken_model',
      code: 'invalid_model',
      error: 'Manifest YAML failed validation.',
    },
  ],
};

describe('Workspace-specific model selection state (ANAT-202)', () => {
  it('defaults Sculpt to human and Developer to null with isolated initial state', () => {
    const sculpt = createInitialSculptSelectionState();
    const dev = createInitialDeveloperState();
    const catalog = createInitialCatalogState();

    assert.equal(DEFAULT_SCULPT_MODEL_ID, 'human');
    assert.equal(sculpt.selectedModelId, 'human');
    assert.equal(sculpt.error, null);
    assert.ok('human' in sculpt.byModelId);
    assert.equal(dev.selectedModelId, null);
    assert.equal(dev.selectionError, null);
    assert.deepEqual(catalog, { models: [], errors: [], loaded: false });
  });

  it('keeps Sculpt and Developer model selections strictly independent', () => {
    let sculpt = createInitialSculptSelectionState();
    let dev = createInitialDeveloperState();

    // Selecting a draft model in Developer succeeds and never alters Sculpt
    dev = selectDeveloperModel(dev, 'beta_draft', SYNTHETIC_CATALOG);
    assert.equal(dev.selectedModelId, 'beta_draft');
    assert.equal(dev.selectionError, null);
    assert.equal(sculpt.selectedModelId, 'human');

    // Selecting another model in Sculpt never alters Developer
    sculpt = selectSculptModel(sculpt, 'alpha', SYNTHETIC_CATALOG);
    assert.equal(sculpt.selectedModelId, 'alpha');
    assert.equal(dev.selectedModelId, 'beta_draft');

    // Selecting a deprecated model in Developer is allowed; clearing resets to null
    dev = selectDeveloperModel(dev, 'gamma_old', SYNTHETIC_CATALOG);
    assert.equal(dev.selectedModelId, 'gamma_old');
    assert.equal(sculpt.selectedModelId, 'alpha');

    dev = selectDeveloperModel(dev, null, SYNTHETIC_CATALOG);
    assert.equal(dev.selectedModelId, null);
    assert.equal(dev.selectionError, null);
    assert.equal(sculpt.selectedModelId, 'alpha');
  });

  it('preserves per-model Sculpt customizations across switching away and returning', () => {
    let sculpt = createInitialSculptSelectionState();

    // Customize human
    sculpt = updateActiveSculptCustomization(sculpt, (curr) => ({
      ...curr,
      face: { ...curr.face, gender: -0.58, age: 0.42 },
      body: { ...curr.body, height: 0.35 },
      extraValues: { ...curr.extraValues, browCurve: 0.25 },
      sculptMode: 'body',
      activeCategory: 'build',
      resolution: 'high',
      appearance: { ...curr.appearance, showBody: true, wireframe: true },
      meshStats: { vertices: 54589, triangles: 105076 },
    }));

    // Switch to alpha and customize differently
    sculpt = selectSculptModel(sculpt, 'alpha', SYNTHETIC_CATALOG);
    assert.equal(sculpt.selectedModelId, 'alpha');
    const alphaInitial = getActiveSculptCustomization(sculpt);
    assert.equal(alphaInitial.face.gender, 0);
    assert.equal(alphaInitial.resolution, 'medium');
    assert.equal(alphaInitial.sculptMode, 'face');
    assert.deepEqual(alphaInitial.extraValues, {});

    sculpt = updateActiveSculptCustomization(sculpt, (curr) => ({
      ...curr,
      face: { ...curr.face, gender: 0.77 },
      extraValues: { crestHeight: 0.9 },
      resolution: 'low',
      sculptMode: 'surface',
      activeCategory: 'surface',
      appearance: { ...curr.appearance, finish: 'plaster' },
    }));

    // Return to human — full customization restored
    sculpt = selectSculptModel(sculpt, 'human', SYNTHETIC_CATALOG);
    const humanRestored = getActiveSculptCustomization(sculpt);
    assert.equal(humanRestored.face.gender, -0.58);
    assert.equal(humanRestored.face.age, 0.42);
    assert.equal(humanRestored.body.height, 0.35);
    assert.deepEqual(humanRestored.extraValues, { browCurve: 0.25 });
    assert.equal(humanRestored.sculptMode, 'body');
    assert.equal(humanRestored.activeCategory, 'build');
    assert.equal(humanRestored.resolution, 'high');
    assert.equal(humanRestored.appearance.showBody, true);
    assert.equal(humanRestored.appearance.wireframe, true);
    assert.deepEqual(humanRestored.meshStats, { vertices: 54589, triangles: 105076 });

    // Switch back to alpha — alpha customization also preserved
    sculpt = selectSculptModel(sculpt, 'alpha', SYNTHETIC_CATALOG);
    const alphaRestored = getActiveSculptCustomization(sculpt);
    assert.equal(alphaRestored.face.gender, 0.77);
    assert.deepEqual(alphaRestored.extraValues, { crestHeight: 0.9 });
    assert.equal(alphaRestored.resolution, 'low');
    assert.equal(alphaRestored.appearance.finish, 'plaster');
  });

  it('preserves independent undo and redo history per model and enforces cap', () => {
    let sculpt = createInitialSculptSelectionState();

    // Record edits on human: gender 0 -> 0.2 -> 0.6
    const h0 = getActiveSculptCustomization(sculpt);
    sculpt = updateActiveSculptCustomization(sculpt, (curr) => {
      const withHist = pushSculptHistory(curr, {
        face: curr.face,
        body: curr.body,
        extra: curr.extraValues,
      });
      return { ...withHist, face: { ...withHist.face, gender: 0.2 } };
    });
    sculpt = updateActiveSculptCustomization(sculpt, (curr) => {
      const withHist = pushSculptHistory(curr, {
        face: curr.face,
        body: curr.body,
        extra: curr.extraValues,
      });
      return { ...withHist, face: { ...withHist.face, gender: 0.6 } };
    });

    // Undo once on human (0.6 -> 0.2, future=[0.6])
    sculpt = updateActiveSculptCustomization(sculpt, undoSculptHistory);
    assert.equal(getActiveSculptCustomization(sculpt).face.gender, 0.2);
    assert.equal(getActiveSculptCustomization(sculpt).history.length, 1);
    assert.equal(getActiveSculptCustomization(sculpt).future.length, 1);

    // Switch to alpha and push > MAX_SCULPT_HISTORY snapshots
    sculpt = selectSculptModel(sculpt, 'alpha', SYNTHETIC_CATALOG);
    for (let i = 1; i <= MAX_SCULPT_HISTORY + 5; i++) {
      sculpt = updateActiveSculptCustomization(sculpt, (curr) =>
        pushSculptHistory(curr, {
          face: { ...curr.face, age: i / 100 },
          body: curr.body,
          extra: curr.extraValues,
        })
      );
    }
    assert.equal(getActiveSculptCustomization(sculpt).history.length, MAX_SCULPT_HISTORY);

    // Return to human: undo & redo stacks completely preserved
    sculpt = selectSculptModel(sculpt, 'human', SYNTHETIC_CATALOG);
    assert.equal(getActiveSculptCustomization(sculpt).history.length, 1);
    assert.equal(getActiveSculptCustomization(sculpt).future.length, 1);

    // Redo restores 0.6; double undo restores initial 0
    sculpt = updateActiveSculptCustomization(sculpt, redoSculptHistory);
    assert.equal(getActiveSculptCustomization(sculpt).face.gender, 0.6);
    sculpt = updateActiveSculptCustomization(sculpt, undoSculptHistory);
    sculpt = updateActiveSculptCustomization(sculpt, undoSculptHistory);
    assert.equal(getActiveSculptCustomization(sculpt).face.gender, h0.face.gender);
    assert.equal(getActiveSculptCustomization(sculpt).future.length, 2);

    // Pushing a new change clears future (redo) stack
    sculpt = updateActiveSculptCustomization(sculpt, (curr) =>
      pushSculptHistory(curr, {
        face: curr.face,
        body: curr.body,
        extra: curr.extraValues,
      })
    );
    assert.equal(getActiveSculptCustomization(sculpt).future.length, 0);
  });

  it('safely rejects invalid, missing, unavailable, and unpublished model IDs', () => {
    let sculpt = createInitialSculptSelectionState();
    let dev = createInitialDeveloperState();

    // Malformed / empty ID
    sculpt = selectSculptModel(sculpt, '../evil', SYNTHETIC_CATALOG);
    assert.equal(sculpt.selectedModelId, 'human');
    assert.equal(sculpt.error?.reason, 'invalid');

    dev = selectDeveloperModel(dev, '   ', SYNTHETIC_CATALOG);
    assert.equal(dev.selectedModelId, null);
    assert.equal(dev.selectionError?.reason, 'invalid');

    // Missing model in loaded catalog
    sculpt = selectSculptModel(sculpt, 'nonexistent_model', SYNTHETIC_CATALOG);
    assert.equal(sculpt.selectedModelId, 'human');
    assert.equal(sculpt.error?.reason, 'missing');

    // Broken model in catalog errors list
    sculpt = selectSculptModel(sculpt, 'broken_model', SYNTHETIC_CATALOG);
    assert.equal(sculpt.selectedModelId, 'human');
    assert.equal(sculpt.error?.reason, 'unavailable');

    // Model with available: false
    dev = selectDeveloperModel(dev, 'offline_model', SYNTHETIC_CATALOG);
    assert.equal(dev.selectedModelId, null);
    assert.equal(dev.selectionError?.reason, 'unavailable');

    // Draft/deprecated rejected for Sculpt Mode (published-only)
    sculpt = selectSculptModel(sculpt, 'beta_draft', SYNTHETIC_CATALOG);
    assert.equal(sculpt.selectedModelId, 'human');
    assert.equal(sculpt.error?.reason, 'unavailable');

    sculpt = selectSculptModel(sculpt, 'gamma_old', SYNTHETIC_CATALOG);
    assert.equal(sculpt.selectedModelId, 'human');
    assert.equal(sculpt.error?.reason, 'unavailable');

    // Valid selection clears prior error
    sculpt = selectSculptModel(sculpt, 'human', SYNTHETIC_CATALOG);
    assert.equal(sculpt.selectedModelId, 'human');
    assert.equal(sculpt.error, null);
  });

  it('avoids unnecessary object churn and preserves references across no-op switches and workspace changes', () => {
    const sculpt = createInitialSculptSelectionState();
    const sameRef = selectSculptModel(sculpt, 'human', SYNTHETIC_CATALOG);
    assert.equal(sameRef, sculpt);

    const noOpUpdate = updateActiveSculptCustomization(sculpt, (curr) => curr);
    assert.equal(noOpUpdate, sculpt);

    const emptyDefaults = {};
    const extra = {};
    assert.equal(mergeMissingExtraDefaults(extra, emptyDefaults), extra);
    assert.equal(areParamMapsEqual({ a: 1, b: [1, 2] }, { a: 1, b: [1, 2] }), true);
    assert.equal(areParamMapsEqual({ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] }), false);

    // Ensure Developer selection state stays rendered cleanly in DeveloperWorkspace with no model selector UI
    const devState = selectDeveloperModel(
      createInitialDeveloperState(),
      'beta_draft',
      SYNTHETIC_CATALOG
    );
    const noop = () => {};
    const active = getActiveSculptCustomization(sculpt);
    const html = renderToStaticMarkup(
      React.createElement(WorkspaceManager, {
        activeWorkspace: 'developer',
        sculptWorkspace: React.createElement(SculptWorkspace, {
          dockOpen: true,
          onToggleDockOpen: noop,
          exportOpen: false,
          onCloseExport: noop,
          modelDetail: null,
          sculptMode: active.sculptMode,
          onSelectMode: noop,
          activeCategory: active.activeCategory,
          onSelectCategory: noop,
          face: active.face,
          body: active.body,
          extraValues: active.extraValues,
          onChangeFaceParam: noop,
          onChangeBodyParam: noop,
          onChangeExtraParam: noop,
          onCommitCharacter: noop,
          onResetCategory: noop,
          onResetAll: noop,
          onRandomize: noop,
          onUndo: noop,
          canUndo: false,
          appearance: active.appearance,
          onChangeAppearance: noop,
          resolution: active.resolution,
          onChangeResolution: noop,
          customPresets: active.customPresets,
          onSavePreset: noop,
          onDeletePreset: noop,
          meshStats: active.meshStats,
        }),
        developerWorkspace: React.createElement(DeveloperWorkspace, {
          state: devState,
          catalogModels: SYNTHETIC_CATALOG.models,
          catalogErrors: SYNTHETIC_CATALOG.errors,
          onSelectModel: noop,
        }),
      })
    );
    assert.match(html, /id="developer-model-selector"/);

    // App.tsx passes activeModelId (Sculpt) — never developerState.selectedModelId — to Viewport3D
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.match(appSrc, /fetchModelCatalog\(\)/);
    assert.match(appSrc, /modelId=\{activeModelId\}/);
    assert.doesNotMatch(appSrc, /modelId=\{developerState\.selectedModelId/);
  });
});
