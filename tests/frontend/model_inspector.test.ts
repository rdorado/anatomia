import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ModelInspector, {
  extractCapabilityEntries,
  formatCapabilityLabel,
  formatOriginLabel,
} from '../../src/workspaces/developer/ModelInspector';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import WorkspaceManager from '../../src/workspaces/WorkspaceManager';
import SculptWorkspace from '../../src/workspaces/sculpt/SculptWorkspace';
import {
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
} from '../../src/workspaces/modelSelectionState';
import type {
  ModelCatalogError,
  ModelDetail,
  ModelSummary,
} from '../../src/api/backendClient';

const FULL_DETAIL_ALPHA: ModelDetail = {
  schemaVersion: '1.0',
  modelId: 'alpha_figure',
  modelVersion: '2.1.0',
  family: 'alpha',
  name: 'Alpha Figure',
  label: 'Alpha Figure',
  description: 'Synthetic packaged character model for inspector tests.',
  status: 'published',
  available: true,
  origin: 'packaged',
  plugin: 'alpha.family',
  coordinateSystem: {
    units: 'studio_meters',
    upAxis: 'Y',
    forwardAxis: '+Z',
    rightAxis: '+X',
    handedness: 'right',
  },
  capabilities: {
    exportObj: true,
    exportMtl: true,
    symmetry: false,
    lipTint: true,
  },
  resolutions: ['low', 'medium', 'high'],
  modes: [],
  componentIds: ['head', 'body'],
  components: [
    {
      id: 'head',
      label: 'Head & Bust',
      plugin: 'alpha.head',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['bust'],
      capabilities: { eyes: true, ears: true, lashes: false },
      attachments: [],
      parameterGroups: ['face'],
    },
    {
      id: 'body',
      label: 'Full Body',
      plugin: 'alpha.body',
      optional: true,
      defaultEnabled: false,
      dependencies: ['head'],
      meshes: ['torso'],
      capabilities: { digits: true, grounding: true },
      attachments: [],
      parameterGroups: ['body'],
    },
  ],
  categories: [
    { id: 'identity', label: 'Identity', group: 'face', order: 1, component: 'head' },
    { id: 'build', label: 'Build', group: 'body', order: 1, component: 'body' },
  ],
  parameters: [
    {
      id: 'p1',
      type: 'float',
      scope: 'component',
      group: 'face',
      component: 'head',
      affectsComponents: ['head'],
      category: 'identity',
      order: 1,
      label: 'Param 1',
      default: 0,
    },
    {
      id: 'p2',
      type: 'float',
      scope: 'component',
      group: 'face',
      component: 'head',
      affectsComponents: ['head'],
      category: 'identity',
      order: 2,
      label: 'Param 2',
      default: 0,
    },
    {
      id: 'p3',
      type: 'float',
      scope: 'component',
      group: 'body',
      component: 'body',
      affectsComponents: ['body'],
      category: 'build',
      order: 1,
      label: 'Param 3',
      default: 0,
    },
  ],
  materials: {
    finishes: [],
    skinTones: [],
    irisColors: [],
    hairColors: [],
    lipColors: [],
  },
  presets: [],
};

const DRAFT_DETAIL_BETA: ModelDetail = {
  ...FULL_DETAIL_ALPHA,
  modelId: 'beta_draft',
  modelVersion: '0.4.0',
  family: 'beta',
  name: 'Beta Draft',
  label: 'Beta Draft',
  description: 'User-authored draft model under inspection.',
  status: 'draft',
  origin: 'user-defined',
  plugin: 'beta.family',
  capabilities: { exportObj: true },
  componentIds: ['core'],
  components: [
    {
      id: 'core',
      label: 'Core Shell',
      plugin: 'beta.core',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['core'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['core'],
    },
  ],
  categories: [
    { id: 'proportions', label: 'Proportions', group: 'core', order: 1, component: 'core' },
  ],
  parameters: [],
};

describe('Developer Mode ModelInspector (ANAT-204)', () => {
  it('renders strictly read-only metadata, components, categories, and capabilities', () => {
    const html = renderToStaticMarkup(
      React.createElement(ModelInspector, {
        selectedModelId: FULL_DETAIL_ALPHA.modelId,
        detail: FULL_DETAIL_ALPHA,
      })
    );

    // Strictly read-only: no editable inputs, textareas, selects, forms, or buttons
    assert.doesNotMatch(html, /<(input|textarea|select|button|form)\b/i);
    assert.match(html, /aria-label="Model inspector"/);
    assert.match(html, /Read-only/);

    // Model metadata
    assert.match(html, /Alpha Figure/);
    assert.match(html, /alpha_figure/);
    assert.match(html, /2\.1\.0/);
    assert.match(html, /Synthetic packaged character model for inspector tests\./);
    assert.match(html, /published/);
    assert.match(html, /alpha\.family/);
    assert.match(html, /Packaged/);

    // Component details
    assert.match(html, /Head &amp; Bust/);
    assert.match(html, /alpha\.head/);
    assert.match(html, /Full Body/);
    assert.match(html, /alpha\.body/);
    assert.match(html, /Dependencies<\/dt><dd[^>]*>None</);
    assert.match(html, /Dependencies<\/dt><dd[^>]*>head</);
    assert.match(html, /Ears · Eyes/);
    assert.match(html, /Digits · Grounding/);

    // Parameter categories & counts
    assert.match(html, /Identity/);
    assert.match(html, /Build/);
    assert.match(html, />2<\/span>/);
    assert.match(html, />1<\/span>/);

    // Model capabilities (only enabled rendered in summary, total count 3/4)
    assert.match(html, /3\/4/);
    assert.match(html, /Export Mtl · Export Obj · Lip Tint/);
    assert.doesNotMatch(html, /Symmetry/);

    // Helper checks
    assert.equal(formatCapabilityLabel('exportMtl'), 'Export Mtl');
    assert.equal(formatOriginLabel('packaged'), 'Packaged');
    assert.equal(formatOriginLabel('user-defined'), 'User-defined');
    assert.equal(formatOriginLabel(undefined), null);
    assert.equal(extractCapabilityEntries(null).length, 0);
  });

  it('renders clean empty state when no model is selected', () => {
    const html = renderToStaticMarkup(
      React.createElement(ModelInspector, {
        selectedModelId: null,
      })
    );
    assert.match(html, /No model selected/);
    assert.doesNotMatch(html, /role="alert"/);
  });

  it('handles loading, missing metadata, invalid model, unavailable plugin, and API errors', () => {
    // Loading state
    const loadingHtml = renderToStaticMarkup(
      React.createElement(ModelInspector, {
        selectedModelId: 'alpha_figure',
        loading: true,
      })
    );
    assert.match(loadingHtml, /aria-busy="true"/);
    assert.match(loadingHtml, /Loading metadata for/);
    assert.match(loadingHtml, /alpha_figure/);

    // Missing optional metadata fallback
    const sparseSummary: ModelSummary = {
      schemaVersion: '1.0',
      modelId: 'sparse_model',
      modelVersion: '',
      family: 'sparse',
      label: 'Sparse Model',
      description: '',
      plugin: 'sparse.plugin',
      coordinateSystem: FULL_DETAIL_ALPHA.coordinateSystem,
      capabilities: {},
      resolutions: [],
      modes: [],
      componentIds: [],
    };
    const sparseHtml = renderToStaticMarkup(
      React.createElement(ModelInspector, {
        selectedModelId: 'sparse_model',
        summary: sparseSummary,
      })
    );
    assert.match(sparseHtml, /Sparse Model/);
    assert.match(sparseHtml, /No description provided\./);
    assert.match(sparseHtml, /No component metadata available\./);
    assert.match(sparseHtml, /No parameter categories declared\./);
    assert.match(sparseHtml, /No capabilities declared\./);
    assert.doesNotMatch(sparseHtml, /<dt[^>]*>Origin<\/dt>/);

    // Invalid model catalog error
    const invalidErr: ModelCatalogError = {
      modelId: 'corrupt_model',
      code: 'invalid_model',
      error: 'YAML syntax error in manifest.yaml.',
    };
    const invalidHtml = renderToStaticMarkup(
      React.createElement(ModelInspector, {
        selectedModelId: 'corrupt_model',
        catalogError: invalidErr,
      })
    );
    assert.match(invalidHtml, /role="alert"/);
    assert.match(invalidHtml, /Invalid or missing model/);
    assert.match(invalidHtml, /YAML syntax error in manifest\.yaml\./);

    // Unavailable plugin
    const pluginErr: ModelCatalogError = {
      modelId: 'missing_plugin_model',
      code: 'plugin_unavailable',
      error: "Plugin 'custom.missing' is not registered.",
    };
    const pluginHtml = renderToStaticMarkup(
      React.createElement(ModelInspector, {
        selectedModelId: 'missing_plugin_model',
        catalogError: pluginErr,
      })
    );
    assert.match(pluginHtml, /role="alert"/);
    assert.match(pluginHtml, /Unavailable plugin/);
    assert.match(pluginHtml, /custom\.missing/);

    // API error from fetchModelDetail
    const apiErrHtml = renderToStaticMarkup(
      React.createElement(ModelInspector, {
        selectedModelId: 'alpha_figure',
        error: 'Backend request failed (500)',
      })
    );
    assert.match(apiErrHtml, /role="alert"/);
    assert.match(apiErrHtml, /Unable to load model metadata/);
    assert.match(apiErrHtml, /Backend request failed \(500\)/);
  });

  it('updates DeveloperWorkspace inspector on model switching while preserving Sculpt isolation', () => {
    const noop = () => {};
    const sculptState = createInitialSculptSelectionState('alpha_figure');
    const activeSculpt = getActiveSculptCustomization(sculptState);

    const renderBoth = (devModelId: string | null, devDetail: ModelDetail | null) =>
      renderToStaticMarkup(
        React.createElement(WorkspaceManager, {
          activeWorkspace: 'developer',
          sculptWorkspace: React.createElement(SculptWorkspace, {
            dockOpen: true,
            onToggleDockOpen: noop,
            exportOpen: false,
            onCloseExport: noop,
            modelDetail: FULL_DETAIL_ALPHA,
            catalogModels: [FULL_DETAIL_ALPHA, DRAFT_DETAIL_BETA],
            selectedModelId: sculptState.selectedModelId,
            onSelectModel: noop,
            sculptMode: activeSculpt.sculptMode,
            onSelectMode: noop,
            activeCategory: activeSculpt.activeCategory,
            onSelectCategory: noop,
            face: activeSculpt.face,
            body: activeSculpt.body,
            extraValues: activeSculpt.extraValues,
            onChangeFaceParam: noop,
            onChangeBodyParam: noop,
            onChangeExtraParam: noop,
            onCommitCharacter: noop,
            onResetCategory: noop,
            onResetAll: noop,
            onRandomize: noop,
            onUndo: noop,
            canUndo: false,
            appearance: activeSculpt.appearance,
            onChangeAppearance: noop,
            resolution: activeSculpt.resolution,
            onChangeResolution: noop,
            customPresets: activeSculpt.customPresets,
            onSavePreset: noop,
            onDeletePreset: noop,
            meshStats: activeSculpt.meshStats,
          }),
          developerWorkspace: React.createElement(DeveloperWorkspace, {
            state: {
              ...createInitialDeveloperState(),
              selectedModelId: devModelId,
            },
            catalogModels: [FULL_DETAIL_ALPHA, DRAFT_DETAIL_BETA],
            selectedModelDetail: devDetail,
            onSelectModel: noop,
          }),
        })
      );

    // Switch Developer to alpha_figure
    const htmlAlpha = renderBoth('alpha_figure', FULL_DETAIL_ALPHA);
    assert.match(htmlAlpha, /Alpha Figure/);
    assert.match(htmlAlpha, /Packaged/);

    // Switch Developer to beta_draft; Sculpt selector remains on alpha_figure
    const htmlBeta = renderBoth('beta_draft', DRAFT_DETAIL_BETA);
    assert.match(htmlBeta, /Beta Draft/);
    assert.match(htmlBeta, /User-defined/);
    assert.match(htmlBeta, /Core Shell/);
    assert.match(htmlBeta, /beta\.core/);
    assert.match(htmlBeta, /Proportions/);
    assert.match(htmlBeta, /id="sculpt-model-selector"/);
    assert.match(htmlBeta, /value="alpha_figure"[^>]*selected=""/);

    // App.tsx loads Developer model details into isolated developerDetailsById cache
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.match(appSrc, /developerDetailsById/);
    assert.match(appSrc, /selectedModelDetail=\{developerModelDetail\}/);
    assert.doesNotMatch(appSrc, /modelId=\{developerModelId/);
  });
});
