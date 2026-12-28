import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ModelSelector, {
  formatModelOptionLabel,
  getModelSelectorEntries,
} from '../../src/components/ModelSelector';
import type { ModelCatalogError, ModelSummary } from '../../src/api/backendClient';
import WorkspaceManager from '../../src/workspaces/WorkspaceManager';
import SculptWorkspace from '../../src/workspaces/sculpt/SculptWorkspace';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
} from '../../src/workspaces/modelSelectionState';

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
    description: `${modelId} description`,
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

const CATALOG_MODELS: ModelSummary[] = [
  makeSummary('synthetic_one', {
    name: 'Synthetic One',
    modelVersion: '1.2.0',
    status: 'published',
    available: true,
  }),
  makeSummary('synthetic_two', {
    name: 'Synthetic Two',
    modelVersion: '2.0.1',
    status: 'published',
    available: true,
  }),
  makeSummary('draft_biped', {
    name: 'Draft Biped',
    modelVersion: '0.3.0',
    status: 'draft',
    available: true,
  }),
  makeSummary('legacy_rig', {
    name: 'Legacy Rig',
    modelVersion: '0.9.0',
    status: 'deprecated',
    available: true,
  }),
  makeSummary('offline_creature', {
    name: 'Offline Creature',
    modelVersion: '1.0.0',
    status: 'published',
    available: false,
  }),
];

const CATALOG_ERRORS: ModelCatalogError[] = [
  {
    modelId: 'missing_plugin_model',
    code: 'plugin_unavailable',
    error: "Plugin 'missing.family' is not registered.",
  },
  {
    modelId: 'corrupt_yaml_model',
    code: 'invalid_model',
    error: 'Failed to parse manifest.yaml.',
  },
];

describe('Shared ModelSelector component (ANAT-203)', () => {
  it('renders catalog names and versions with no hardcoded model identifiers', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ModelSelector.tsx'),
      'utf8'
    );
    assert.doesNotMatch(src, /['"]human['"]/i);
    assert.doesNotMatch(src, /['"]Human['"]/);

    const html = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'catalog-render-test',
        workspace: 'sculpt',
        models: CATALOG_MODELS,
        catalogErrors: CATALOG_ERRORS,
        selectedModelId: 'synthetic_one',
        onSelectModel: () => {},
      })
    );
    assert.match(html, /Synthetic One · v1\.2\.0/);
    assert.match(html, /Synthetic Two · v2\.0\.1/);
  });

  it('filters Sculpt Mode strictly to published and available models', () => {
    const entries = getModelSelectorEntries('sculpt', CATALOG_MODELS, CATALOG_ERRORS);
    assert.deepEqual(
      entries.map((e) => e.modelId),
      ['synthetic_one', 'synthetic_two']
    );
    assert.ok(entries.every((e) => e.selectable));

    const html = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'sculpt-filter-test',
        workspace: 'sculpt',
        models: CATALOG_MODELS,
        catalogErrors: CATALOG_ERRORS,
        selectedModelId: 'synthetic_one',
        onSelectModel: () => {},
      })
    );
    assert.match(html, /value="synthetic_one"/);
    assert.match(html, /value="synthetic_two"/);
    assert.doesNotMatch(html, /draft_biped/);
    assert.doesNotMatch(html, /legacy_rig/);
    assert.doesNotMatch(html, /offline_creature/);
    assert.doesNotMatch(html, /missing_plugin_model/);
    assert.doesNotMatch(html, /corrupt_yaml_model/);
  });

  it('lists all statuses and controlled unavailable/error entries in Developer Mode', () => {
    const entries = getModelSelectorEntries('developer', CATALOG_MODELS, CATALOG_ERRORS);
    assert.deepEqual(
      entries.map((e) => ({ id: e.modelId, selectable: e.selectable, status: e.status })),
      [
        { id: 'synthetic_one', selectable: true, status: 'published' },
        { id: 'synthetic_two', selectable: true, status: 'published' },
        { id: 'draft_biped', selectable: true, status: 'draft' },
        { id: 'legacy_rig', selectable: true, status: 'deprecated' },
        { id: 'offline_creature', selectable: false, status: 'published' },
        { id: 'missing_plugin_model', selectable: false, status: null },
        { id: 'corrupt_yaml_model', selectable: false, status: null },
      ]
    );

    assert.equal(
      formatModelOptionLabel(entries[2], 'developer'),
      'Draft Biped · v0.3.0 · draft'
    );
    assert.equal(
      formatModelOptionLabel(entries[5], 'developer'),
      'missing_plugin_model · plugin unavailable'
    );

    const html = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'dev-list-test',
        workspace: 'developer',
        models: CATALOG_MODELS,
        catalogErrors: CATALOG_ERRORS,
        selectedModelId: 'draft_biped',
        onSelectModel: () => {},
      })
    );
    assert.match(html, /Draft Biped · v0\.3\.0 · draft/);
    assert.match(html, /Legacy Rig · v0\.9\.0 · deprecated/);
    assert.match(html, /value="offline_creature"[^>]*disabled=""/);
    assert.match(html, /value="missing_plugin_model"[^>]*disabled=""/);
    assert.match(html, /value="corrupt_yaml_model"[^>]*disabled=""/);
    assert.match(html, /2 catalog entries unavailable\./);
  });

  it('renders independent selected values for Sculpt and Developer inside WorkspaceManager', () => {
    const noop = () => {};
    const sculptState = createInitialSculptSelectionState('synthetic_one');
    const active = getActiveSculptCustomization(sculptState);
    const devState = {
      ...createInitialDeveloperState(),
      selectedModelId: 'draft_biped',
    };

    const html = renderToStaticMarkup(
      React.createElement(WorkspaceManager, {
        activeWorkspace: 'developer',
        sculptWorkspace: React.createElement(SculptWorkspace, {
          dockOpen: true,
          onToggleDockOpen: noop,
          exportOpen: false,
          onCloseExport: noop,
          modelDetail: null,
          catalogModels: CATALOG_MODELS,
          catalogErrors: CATALOG_ERRORS,
          selectedModelId: sculptState.selectedModelId,
          onSelectModel: noop,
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
          catalogModels: CATALOG_MODELS,
          catalogErrors: CATALOG_ERRORS,
          onSelectModel: noop,
        }),
      })
    );

    // Sculpt keeps its own selector selected on synthetic_one (published)
    assert.match(html, /id="sculpt-model-selector"/);
    assert.match(html, /value="synthetic_one"[^>]*selected=""/);
    // Developer keeps its own selector selected on draft_biped
    assert.match(html, /id="developer-model-selector"/);
    assert.match(html, /value="draft_biped"[^>]*selected=""/);
  });

  it('handles loading, empty catalog, and API error states cleanly', () => {
    const loadingHtml = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'loading-test',
        workspace: 'sculpt',
        models: [],
        selectedModelId: null,
        loading: true,
        onSelectModel: () => {},
      })
    );
    assert.match(loadingHtml, /aria-busy="true"/);
    assert.match(loadingHtml, /disabled=""/);
    assert.match(loadingHtml, /role="status"[^>]*>Loading models…</);

    const emptySculptHtml = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'empty-sculpt-test',
        workspace: 'sculpt',
        models: [makeSummary('only_draft', { status: 'draft' })],
        selectedModelId: null,
        onSelectModel: () => {},
      })
    );
    assert.match(emptySculptHtml, /disabled=""/);
    assert.match(emptySculptHtml, /No published models available\./);

    const emptyDevHtml = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'empty-dev-test',
        workspace: 'developer',
        models: [],
        selectedModelId: null,
        onSelectModel: () => {},
      })
    );
    assert.match(emptyDevHtml, /disabled=""/);
    assert.match(emptyDevHtml, /No models available in catalog\./);

    const errorHtml = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'error-test',
        workspace: 'sculpt',
        models: [],
        selectedModelId: null,
        error: 'Backend unreachable.',
        onSelectModel: () => {},
      })
    );
    assert.match(errorHtml, /disabled=""/);
    assert.match(errorHtml, /role="alert"[^>]*>Backend unreachable\.</);
  });

  it('flags invalid and unavailable selected models without silently hiding them', () => {
    const missingHtml = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'invalid-test',
        workspace: 'sculpt',
        models: CATALOG_MODELS,
        catalogErrors: CATALOG_ERRORS,
        selectedModelId: 'deleted_model',
        onSelectModel: () => {},
      })
    );
    assert.match(missingHtml, /aria-invalid="true"/);
    assert.match(missingHtml, /value="deleted_model"[^>]*disabled=""[^>]*selected=""/);
    assert.match(missingHtml, /role="alert"[^>]*>Selected model &#x27;deleted_model&#x27; is missing or unavailable\.</);

    const pluginErrHtml = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'plugin-err-test',
        workspace: 'developer',
        models: CATALOG_MODELS,
        catalogErrors: CATALOG_ERRORS,
        selectedModelId: 'missing_plugin_model',
        onSelectModel: () => {},
      })
    );
    assert.match(pluginErrHtml, /aria-invalid="true"/);
    assert.match(pluginErrHtml, /role="alert"[^>]*>Plugin &#x27;missing\.family&#x27; is not registered\.</);

    const selErrHtml = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'sel-err-test',
        workspace: 'sculpt',
        models: CATALOG_MODELS,
        selectedModelId: 'synthetic_one',
        selectionError: {
          modelId: 'draft_biped',
          reason: 'unavailable',
          message: "Model 'draft_biped' is 'draft' and not published for Sculpt Mode.",
        },
        onSelectModel: () => {},
      })
    );
    assert.match(selErrHtml, /aria-invalid="true"/);
    assert.match(selErrHtml, /role="alert"[^>]*>Model &#x27;draft_biped&#x27; is &#x27;draft&#x27;/);
  });

  it('meets accessibility and keyboard navigation requirements', () => {
    const html = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        id: 'a11y-model-selector',
        label: 'Character model',
        workspace: 'developer',
        models: CATALOG_MODELS,
        catalogErrors: CATALOG_ERRORS,
        selectedModelId: 'synthetic_one',
        onSelectModel: () => {},
      })
    );
    assert.match(html, /<label for="a11y-model-selector"[^>]*>Character model<\/label>/);
    assert.match(html, /<select id="a11y-model-selector"/);
    assert.match(html, /aria-describedby="a11y-model-selector-status"/);
    assert.match(html, /focus-visible:ring-2/);
    assert.match(html, /focus-visible:ring-\[#d98a5c\]/);

    // App.tsx ignores Sculpt global shortcuts while focus is inside a SELECT element
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.match(appSrc, /target\.tagName === 'SELECT'/);
    assert.match(appSrc, /onSelectModel=\{handleSelectSculptModel\}/);
    assert.match(appSrc, /onSelectModel=\{handleSelectDeveloperModel\}/);
  });
});
