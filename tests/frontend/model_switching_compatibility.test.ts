import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as THREE from 'three';

import {
  type DecodedModelMesh,
  ModelCompatibilityError,
  type ModelDetail,
  type ModelMaterialsSchema,
  type ModelSummary,
  decodeGeneratedModelResponse,
  exportObjOnBackend,
  generateModelMesh,
} from '../../src/api/backendClient';
import {
  type ModelCatalogState,
  applySchemaToSculptCustomization,
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
  getSelectableSculptModelIds,
  isModelSculptSupported,
  pushSculptHistory,
  reconcileDeveloperSelectionWithCatalog,
  reconcileSculptSelectionWithCatalog,
  redoSculptHistory,
  selectDeveloperModel,
  selectSculptModel,
  setSculptParameterValue,
  undoSculptHistory,
  updateActiveSculptCustomization,
} from '../../src/workspaces/modelSelectionState';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import { createAsyncRequestGuard } from '../../src/workspaces/sculpt/modelParameters';
import {
  buildGenerationCacheKey,
  buildModelExportRequest,
  buildModelGenerationRequest,
  resolveComponentsWithDependencies,
  validateDecodedModelCompatibility,
} from '../../src/workspaces/sculpt/modelGeneration';
import {
  computeBoundsCameraPose,
  computeDecodedModelBounds,
  computeViewportClipAndLightRange,
} from '../../src/workspaces/sculpt/cameraFraming';
import ModelSelector, { getModelSelectorEntries } from '../../src/components/ModelSelector';
import ExportModal from '../../src/components/ExportModal';
import {
  type CameraViewId,
  DEFAULT_BODY_PARAMS,
  DEFAULT_FACE_PARAMS,
} from '../../src/types/faceParams';

const BASE_MATERIALS: ModelMaterialsSchema = {
  finishes: [{ id: 'clay', label: 'Clay', swatch: '#d9c5b2' }],
  skinTones: [],
  irisColors: [],
  hairColors: [],
  lipColors: [],
  defaults: { finish: 'clay' },
};

function makeSummary(modelId: string, overrides?: Partial<ModelSummary>): ModelSummary {
  return {
    schemaVersion: '1.0',
    modelId,
    modelVersion: '1.0.0',
    family: modelId,
    name: modelId,
    label: modelId,
    description: `${modelId} synthetic test model`,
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
    modes: [{ id: 'shape', label: 'Shape', defaultCategory: 'form' }],
    componentIds: ['main'],
    ...overrides,
  };
}

function makeHumanDetail(): ModelDetail {
  return {
    ...makeSummary('human', {
      family: 'human',
      name: 'Human Character',
      label: 'Human Character',
      capabilities: { fullBody: true, exportObj: true, exportMtl: true, lipTint: true },
      modes: [
        { id: 'face', label: 'Face', component: 'head', defaultCategory: 'identity', showBody: false },
        { id: 'body', label: 'Body', component: 'body', defaultCategory: 'build', showBody: true },
      ],
      componentIds: ['head', 'body'],
    }),
    categories: [
      { id: 'identity', label: 'Identity', group: 'face', component: 'head', order: 1 },
      { id: 'build', label: 'Build', group: 'body', component: 'body', order: 2 },
    ],
    parameters: [
      {
        id: 'gender',
        label: 'Gender',
        scope: 'component',
        group: 'face',
        category: 'identity',
        component: 'head',
        affectsComponents: ['head'],
        order: 1,
        type: 'float',
        default: 0,
        min: -1,
        max: 1,
        step: 0.01,
      },
      {
        id: 'height',
        label: 'Height',
        scope: 'component',
        group: 'body',
        category: 'build',
        component: 'body',
        affectsComponents: ['body'],
        order: 2,
        type: 'float',
        default: 0,
        min: -1,
        max: 1,
        step: 0.01,
      },
    ],
    components: [
      {
        id: 'head',
        label: 'Head',
        plugin: 'human.head',
        optional: false,
        defaultEnabled: true,
        dependencies: [],
        meshes: ['bust'],
        attachments: [],
        parameterGroups: ['face'],
        capabilities: { ears: true, eyes: true, brows: true, lashes: true },
      },
      {
        id: 'body',
        label: 'Body',
        plugin: 'human.body',
        optional: true,
        defaultEnabled: false,
        dependencies: ['head'],
        meshes: ['torso'],
        attachments: [],
        parameterGroups: ['body'],
        capabilities: {},
      },
    ],
    materials: BASE_MATERIALS,
    presets: [],
  };
}

function makeHeadOnlyDetail(): ModelDetail {
  return {
    ...makeSummary('bust_only', {
      family: 'human',
      name: 'Portrait Bust Only',
      label: 'Portrait Bust Only',
      capabilities: { fullBody: false, exportObj: true, exportMtl: true, lipTint: true },
      modes: [{ id: 'face', label: 'Face', component: 'head', defaultCategory: 'identity', showBody: false }],
      componentIds: ['head'],
    }),
    categories: [{ id: 'identity', label: 'Identity', group: 'face', component: 'head', order: 1 }],
    parameters: [
      {
        id: 'gender',
        label: 'Gender',
        scope: 'component',
        group: 'face',
        category: 'identity',
        component: 'head',
        affectsComponents: ['head'],
        order: 1,
        type: 'float',
        default: 0,
        min: -1,
        max: 1,
        step: 0.01,
      },
      {
        id: 'browHeight',
        label: 'Brow Height',
        scope: 'component',
        group: 'face',
        category: 'identity',
        component: 'head',
        affectsComponents: ['head'],
        order: 2,
        type: 'float',
        default: 0,
        min: -1,
        max: 1,
        step: 0.01,
      },
    ],
    components: [
      {
        id: 'head',
        label: 'Head',
        plugin: 'human.head',
        optional: false,
        defaultEnabled: true,
        dependencies: [],
        meshes: ['bust'],
        attachments: [],
        parameterGroups: ['face'],
        capabilities: { ears: true, eyes: true, brows: false, lashes: false },
      },
    ],
    materials: BASE_MATERIALS,
    presets: [],
  };
}

function makeNonHumanVesselDetail(): ModelDetail {
  return {
    ...makeSummary('vessel_bot', {
      family: 'mechanical',
      name: 'Vessel Drone',
      label: 'Vessel Drone',
      modelVersion: '2.1.0',
      capabilities: { exportObj: true, exportMtl: true, fullBody: false, lipTint: false },
      resolutions: ['low', 'high'],
      modes: [{ id: 'frame', label: 'Frame', component: 'chassis', defaultCategory: 'hull' }],
      componentIds: ['chassis', 'thrusters', 'wings'],
    }),
    categories: [{ id: 'hull', label: 'Hull', group: 'frame', component: 'chassis', order: 1 }],
    parameters: [
      {
        id: 'hullRadius',
        label: 'Hull Radius',
        scope: 'component',
        group: 'frame',
        category: 'hull',
        component: 'chassis',
        affectsComponents: ['chassis'],
        order: 1,
        type: 'float',
        default: 2.5,
        min: 0.5,
        max: 10,
        step: 0.1,
      },
      {
        id: 'finCount',
        label: 'Fin Count',
        scope: 'component',
        group: 'frame',
        category: 'hull',
        component: 'wings',
        affectsComponents: ['wings'],
        order: 2,
        type: 'integer',
        default: 4,
        min: 2,
        max: 8,
        step: 1,
      },
      {
        id: 'armored',
        label: 'Armored Plating',
        scope: 'component',
        group: 'frame',
        category: 'hull',
        component: 'chassis',
        affectsComponents: ['chassis'],
        order: 3,
        type: 'boolean',
        default: false,
      },
      {
        id: 'finishStyle',
        label: 'Finish Style',
        scope: 'component',
        group: 'frame',
        category: 'hull',
        component: 'chassis',
        affectsComponents: ['chassis'],
        order: 4,
        type: 'enum',
        default: 'matte',
        options: [
          { value: 'matte', label: 'Matte' },
          { value: 'ceramic', label: 'Ceramic' },
          { value: 'brushed', label: 'Brushed' },
        ],
      },
    ],
    components: [
      {
        id: 'chassis',
        label: 'Chassis Core',
        plugin: 'vessel.chassis',
        optional: false,
        defaultEnabled: true,
        dependencies: [],
        meshes: ['chassis'],
        attachments: [],
        parameterGroups: ['frame'],
        capabilities: {},
      },
      {
        id: 'thrusters',
        label: 'Thruster Pod',
        plugin: 'vessel.thrusters',
        optional: true,
        defaultEnabled: false,
        dependencies: ['chassis'],
        meshes: ['thrusters'],
        attachments: [],
        parameterGroups: ['frame'],
        capabilities: {},
      },
      {
        id: 'wings',
        label: 'Aero Wings',
        plugin: 'vessel.wings',
        optional: true,
        defaultEnabled: false,
        dependencies: ['thrusters'],
        meshes: ['wings'],
        attachments: [],
        parameterGroups: ['frame'],
        capabilities: {},
      },
    ],
    materials: BASE_MATERIALS,
    presets: [],
  };
}

function createBoxDecodedModel(
  modelId: string,
  width: number,
  height: number,
  depth: number,
  transform?: {
    position?: [number, number, number];
    rotation?: [number, number, number];
    scale?: number | [number, number, number];
  },
  materialRef = 'default',
  metadata: Record<string, unknown> = {}
): DecodedModelMesh {
  const geo = new THREE.BoxGeometry(width, height, depth);
  const posAttr = geo.getAttribute('position');
  const triCount = geo.index ? geo.index.count / 3 : posAttr.count / 3;
  return {
    modelId,
    modelVersion: '1.0.0',
    resolution: 'medium',
    parts: [
      {
        id: `${modelId}.main`,
        componentId: 'main',
        meshKey: 'main',
        name: `${modelId}_Main`,
        geometry: geo,
        materialRef,
        transform,
        metadata,
      },
    ],
    components: {},
    vertexCount: posAttr.count,
    triangleCount: triCount,
    groundY: -height / 2,
    generationMs: 1.5,
    includeBody: false,
    dispose: () => geo.dispose(),
  };
}

function encodeFloat32Base64(values: number[]): string {
  const arr = new Float32Array(values);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

function encodeUint32Base64(values: number[]): string {
  const arr = new Uint32Array(values);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

describe('ANAT-207: Model Switching and Compatibility Handling', () => {
  it('completes Model A -> Model B -> Model A lifecycle with parameter and undo/redo isolation', () => {
    const humanDetail = makeHumanDetail();
    const vesselDetail = makeNonHumanVesselDetail();
    const catalog: ModelCatalogState = {
      loaded: true,
      models: [
        makeSummary('human', { family: 'human', status: 'published', available: true }),
        makeSummary('vessel_bot', { family: 'mechanical', status: 'published', available: true }),
      ],
      errors: [],
    };

    let state = createInitialSculptSelectionState('human');
    state = updateActiveSculptCustomization(state, (c) =>
      applySchemaToSculptCustomization(c, humanDetail)
    );

    // Edit Model A (human) with history
    const genderParam = humanDetail.parameters[0];
    state = updateActiveSculptCustomization(state, (c) => {
      const withHist = pushSculptHistory(c, {
        face: c.face,
        body: c.body,
        extra: c.extraValues,
        values: c.values,
      });
      return setSculptParameterValue(withHist, genderParam, -0.45, humanDetail);
    });
    state = updateActiveSculptCustomization(state, (c) => {
      const withHist = pushSculptHistory(c, {
        face: c.face,
        body: c.body,
        extra: c.extraValues,
        values: c.values,
      });
      return setSculptParameterValue(withHist, genderParam, 0.65, humanDetail);
    });
    // Undo once on human so both history and future are populated
    state = updateActiveSculptCustomization(state, undoSculptHistory);
    assert.equal(getActiveSculptCustomization(state).values.gender, -0.45);
    assert.equal(getActiveSculptCustomization(state).history.length, 1);
    assert.equal(getActiveSculptCustomization(state).future.length, 1);

    // Switch to Model B (vessel_bot)
    state = selectSculptModel(state, 'vessel_bot', catalog);
    assert.equal(state.selectedModelId, 'vessel_bot');
    state = updateActiveSculptCustomization(state, (c) =>
      applySchemaToSculptCustomization(c, vesselDetail)
    );

    // Verify no human parameters leaked into vessel_bot values
    const vesselInit = getActiveSculptCustomization(state);
    assert.equal('gender' in vesselInit.values, false);
    assert.equal(vesselInit.values.hullRadius, 2.5);
    assert.equal(vesselInit.values.finCount, 4);
    assert.equal(vesselInit.sculptMode, 'frame');
    assert.equal(vesselInit.activeCategory, 'hull');

    // Edit vessel_bot with its own undo stack
    const radiusParam = vesselDetail.parameters[0];
    const armoredParam = vesselDetail.parameters[2];
    state = updateActiveSculptCustomization(state, (c) => {
      const withHist = pushSculptHistory(c, {
        face: c.face,
        body: c.body,
        extra: c.extraValues,
        values: c.values,
      });
      const step1 = setSculptParameterValue(withHist, radiusParam, 6.2, vesselDetail);
      return setSculptParameterValue(step1, armoredParam, true, vesselDetail);
    });
    assert.equal(getActiveSculptCustomization(state).values.hullRadius, 6.2);
    assert.equal(getActiveSculptCustomization(state).values.armored, true);
    assert.equal(getActiveSculptCustomization(state).history.length, 1);

    // Return to Model A (human): parameters, undo, and redo fully restored
    state = selectSculptModel(state, 'human', catalog);
    const humanRestored = getActiveSculptCustomization(state);
    assert.equal(humanRestored.values.gender, -0.45);
    assert.equal(humanRestored.face.gender, -0.45);
    assert.equal('hullRadius' in humanRestored.values, false);
    assert.equal(humanRestored.history.length, 1);
    assert.equal(humanRestored.future.length, 1);

    // Redo on human restores 0.65 without touching vessel_bot
    state = updateActiveSculptCustomization(state, redoSculptHistory);
    assert.equal(getActiveSculptCustomization(state).values.gender, 0.65);

    // Return to Model B: edits & history intact; undo restores defaults
    state = selectSculptModel(state, 'vessel_bot', catalog);
    assert.equal(getActiveSculptCustomization(state).values.hullRadius, 6.2);
    assert.equal(getActiveSculptCustomization(state).values.armored, true);
    state = updateActiveSculptCustomization(state, undoSculptHistory);
    assert.equal(getActiveSculptCustomization(state).values.hullRadius, 2.5);
    assert.equal(getActiveSculptCustomization(state).values.armored, false);

    // No-op switch returns identical state reference (no unnecessary regeneration)
    const sameRef = selectSculptModel(state, 'vessel_bot', catalog);
    assert.equal(sameRef, state);
  });

  it('rejects stale async responses during rapid A -> B -> C -> A switching', () => {
    const detailGuard = createAsyncRequestGuard();
    const generationGuard = createAsyncRequestGuard();
    const exportGuard = createAsyncRequestGuard();

    const tA1 = detailGuard.begin('human');
    const gA1 = generationGuard.begin('human');
    const eA1 = exportGuard.begin('human');

    const tB = detailGuard.begin('vessel_bot');
    const gB = generationGuard.begin('vessel_bot');
    const eB = exportGuard.begin('vessel_bot');

    const tC = detailGuard.begin('bust_only');
    const gC = generationGuard.begin('bust_only');

    const tA2 = detailGuard.begin('human');
    const gA2 = generationGuard.begin('human');
    const eA2 = exportGuard.begin('human');

    // Earlier human request (tA1) and intermediate B/C requests must all be rejected
    assert.equal(detailGuard.isCurrent(tA1, 'human'), false);
    assert.equal(detailGuard.isCurrent(tB, 'vessel_bot'), false);
    assert.equal(detailGuard.isCurrent(tC, 'bust_only'), false);
    assert.equal(detailGuard.isCurrent(tA2, 'human'), true);

    assert.equal(generationGuard.isCurrent(gA1, 'human'), false);
    assert.equal(generationGuard.isCurrent(gB, 'vessel_bot'), false);
    assert.equal(generationGuard.isCurrent(gC, 'bust_only'), false);
    assert.equal(generationGuard.isCurrent(gA2, 'human'), true);

    assert.equal(exportGuard.isCurrent(eA1, 'human'), false);
    assert.equal(exportGuard.isCurrent(eB, 'vessel_bot'), false);
    assert.equal(exportGuard.isCurrent(eA2, 'human'), true);
    assert.equal(exportGuard.isCurrent(eA2, 'vessel_bot'), false);
  });

  it('enforces availability rules and recovers when a selected model is removed from the catalog', () => {
    const initialCatalog: ModelCatalogState = {
      loaded: true,
      models: [
        makeSummary('human', { status: 'published', available: true }),
        makeSummary('vessel_bot', { status: 'published', available: true }),
        makeSummary('draft_proto', { status: 'draft', available: true }),
        makeSummary('legacy_v0', { status: 'deprecated', available: true }),
        makeSummary('dev_only', {
          status: 'published',
          available: true,
          capabilities: { sculpt: false },
        }),
        makeSummary('unsupported_rig', {
          status: 'published',
          available: true,
          capabilities: { supported: false },
        }),
        makeSummary('offline_model', { status: 'published', available: false }),
      ],
      errors: [
        {
          modelId: 'bad_yaml',
          code: 'invalid_model',
          error: 'Invalid YAML manifest schema.',
        },
        {
          modelId: 'missing_plugin_model',
          code: 'plugin_unavailable',
          error: 'Plugin missing.plugin is not registered.',
        },
      ],
    };

    // Sculpt Mode only lists published, available, supported models
    const sculptEntries = getModelSelectorEntries('sculpt', initialCatalog.models, initialCatalog.errors);
    assert.deepEqual(
      sculptEntries.map((e) => e.modelId),
      ['human', 'vessel_bot']
    );
    assert.deepEqual(getSelectableSculptModelIds(initialCatalog), ['human', 'vessel_bot']);
    assert.equal(isModelSculptSupported(initialCatalog.models[4]), false);
    assert.equal(isModelSculptSupported(initialCatalog.models[5]), false);

    // Developer Mode can still see draft, deprecated, unsupported-for-sculpt, and error entries
    const devEntries = getModelSelectorEntries('developer', initialCatalog.models, initialCatalog.errors);
    assert.ok(devEntries.some((e) => e.modelId === 'draft_proto' && e.selectable));
    assert.ok(devEntries.some((e) => e.modelId === 'legacy_v0' && e.selectable));
    assert.ok(devEntries.some((e) => e.modelId === 'dev_only' && e.selectable));
    assert.ok(devEntries.some((e) => e.modelId === 'bad_yaml' && !e.selectable));
    assert.ok(devEntries.some((e) => e.modelId === 'missing_plugin_model' && !e.selectable));

    // Sculpt rejects draft, deprecated, unsupported, missing, invalid definition, unavailable plugin
    let sculpt = createInitialSculptSelectionState('human');
    for (const rejectedId of [
      'draft_proto',
      'legacy_v0',
      'dev_only',
      'unsupported_rig',
      'offline_model',
      'bad_yaml',
      'missing_plugin_model',
      'unknown_model',
    ]) {
      sculpt = selectSculptModel(sculpt, rejectedId, initialCatalog);
      assert.equal(sculpt.selectedModelId, 'human');
      assert.ok(sculpt.error !== null, `Expected error for ${rejectedId}`);
      assert.equal(sculpt.error?.modelId, rejectedId);
    }

    // Select vessel_bot and customize it
    sculpt = selectSculptModel(sculpt, 'vessel_bot', initialCatalog);
    assert.equal(sculpt.selectedModelId, 'vessel_bot');
    assert.equal(sculpt.error, null);
    sculpt = updateActiveSculptCustomization(sculpt, (c) => ({
      ...c,
      values: { hullRadius: 7.5 },
    }));

    // Also select draft_proto in Developer Mode independently
    const dev = selectDeveloperModel(createInitialDeveloperState(), 'draft_proto', initialCatalog);
    assert.equal(dev.selectedModelId, 'draft_proto');
    assert.equal(dev.selectionError, null);

    // Simulate catalog update where vessel_bot and draft_proto are removed while selected!
    const catalogAfterRemoval: ModelCatalogState = {
      loaded: true,
      models: [makeSummary('human', { status: 'published', available: true })],
      errors: [],
    };

    const reconciledSculpt = reconcileSculptSelectionWithCatalog(sculpt, catalogAfterRemoval);
    assert.equal(reconciledSculpt.selectedModelId, 'vessel_bot');
    assert.equal(reconciledSculpt.error?.reason, 'missing');
    assert.match(reconciledSculpt.error?.message || '', /removed or is no longer available/i);
    // In-memory customization preserved safely
    assert.equal(reconciledSculpt.byModelId.vessel_bot.values.hullRadius, 7.5);
    // Idempotent reconciliation returns same reference
    assert.equal(
      reconcileSculptSelectionWithCatalog(reconciledSculpt, catalogAfterRemoval),
      reconciledSculpt
    );

    // Developer selection reconciliation flags removal independently without touching Sculpt
    const reconciledDev = reconcileDeveloperSelectionWithCatalog(dev, catalogAfterRemoval);
    assert.equal(reconciledDev.selectedModelId, 'draft_proto');
    assert.equal(reconciledDev.selectionError?.reason, 'missing');
    assert.match(reconciledDev.selectionError?.message || '', /removed from the catalog/i);

    // ModelSelector renders clear error alert AND keeps select enabled so user can switch to human
    const selectorHtml = renderToStaticMarkup(
      React.createElement(ModelSelector, {
        workspace: 'sculpt',
        models: catalogAfterRemoval.models,
        catalogErrors: catalogAfterRemoval.errors,
        selectedModelId: reconciledSculpt.selectedModelId,
        selectionError: reconciledSculpt.error,
        onSelectModel: () => {},
      })
    );
    assert.match(selectorHtml, /role="alert"/);
    assert.match(selectorHtml, /removed or is no longer available/i);
    assert.match(selectorHtml, /<option value="human"/);
    assert.doesNotMatch(selectorHtml, /<select[^>]*disabled/);

    // ExportModal blocks export cleanly with alert when active model has selectionError
    const blockedExportHtml = renderToStaticMarkup(
      React.createElement(ExportModal, {
        open: true,
        onClose: () => {},
        selectedModelId: reconciledSculpt.selectedModelId,
        selectionError: reconciledSculpt.error,
        modelDetail: null,
        face: DEFAULT_FACE_PARAMS,
        body: DEFAULT_BODY_PARAMS,
        extraValues: {},
        defaultResolution: 'medium',
        defaultIncludeBody: false,
        defaultIncludeEars: true,
        defaultIncludeEyes: true,
        defaultIncludeBrows: true,
        defaultIncludeLashes: true,
      })
    );
    assert.match(blockedExportHtml, /role="alert"/);
    assert.match(blockedExportHtml, /removed or is no longer available/i);
    assert.match(blockedExportHtml, /Export unavailable/);

    // Recovery: user selects valid published 'human' -> error clears completely
    const recovered = selectSculptModel(reconciledSculpt, 'human', catalogAfterRemoval);
    assert.equal(recovered.selectedModelId, 'human');
    assert.equal(recovered.error, null);
  });

  it('verifies component compatibility for head-only, full-body, non-human optional/dependent, and unsupported materials', () => {
    const headOnly = makeHeadOnlyDetail();
    const humanFull = makeHumanDetail();
    const vessel = makeNonHumanVesselDetail();

    // 1. Head-only human-family model never requests body component even if showBody is true
    const headOnlyReq = buildModelGenerationRequest({
      modelId: 'bust_only',
      modelDetail: headOnly,
      parameterValues: { gender: 0.2, browHeight: -0.3 },
      face: DEFAULT_FACE_PARAMS,
      body: DEFAULT_BODY_PARAMS,
      extraValues: {},
      appearance: {
        finish: 'clay',
        skinTone: '#d9b89c',
        irisColor: '#4a6b8a',
        hairColor: '#3b2b20',
        lipColor: '#b96e68',
        lipIntensity: 0.7,
        wireframe: false,
        showEyes: true,
        showEars: true,
        showBrows: true,
        showLashes: true,
        showBody: true,
      },
      resolution: 'medium',
    });
    assert.ok(headOnlyReq);
    assert.deepEqual(headOnlyReq.components, ['head']);
    assert.equal(headOnlyReq.includeBody, undefined);
    assert.deepEqual(Object.keys(headOnlyReq.values).sort(), ['browHeight', 'gender']);

    // 2. Full-body human-family model includes body when enabled
    const fullBodyReq = buildModelGenerationRequest({
      modelId: 'human',
      modelDetail: humanFull,
      parameterValues: { gender: 0.1, height: 0.4 },
      face: DEFAULT_FACE_PARAMS,
      body: DEFAULT_BODY_PARAMS,
      extraValues: {},
      appearance: {
        finish: 'clay',
        skinTone: '#d9b89c',
        irisColor: '#4a6b8a',
        hairColor: '#3b2b20',
        lipColor: '#b96e68',
        lipIntensity: 0.7,
        wireframe: false,
        showEyes: true,
        showEars: true,
        showBrows: true,
        showLashes: true,
        showBody: true,
      },
      resolution: 'high',
    });
    assert.ok(fullBodyReq);
    assert.deepEqual(fullBodyReq.components, ['head', 'body']);
    assert.equal(fullBodyReq.includeBody, true);

    // 3. Non-human model resolves transitive optional dependencies (wings -> thrusters -> chassis)
    assert.deepEqual(resolveComponentsWithDependencies(vessel, ['wings']), [
      'chassis',
      'thrusters',
      'wings',
    ]);
    assert.deepEqual(resolveComponentsWithDependencies(vessel, []), ['chassis']);
    // Resolution falls back cleanly when requested 'medium' is unsupported by vessel ('low'|'high')
    const vesselExportReq = buildModelExportRequest({
      modelId: 'vessel_bot',
      modelDetail: vessel,
      resolution: 'medium',
      selectedComponents: ['wings'],
      parameterValues: { hullRadius: 4.5, finCount: 6, armored: true, finishStyle: 'ceramic' },
      face: DEFAULT_FACE_PARAMS,
      body: DEFAULT_BODY_PARAMS,
      extraValues: {},
      includeBody: true,
      includeEars: true,
      includeEyes: true,
      includeBrows: true,
      includeLashes: true,
      includeMtl: true,
      filename: 'anatomia-vessel_bot.obj',
    });
    assert.equal(vesselExportReq.resolution, 'low');
    assert.deepEqual(vesselExportReq.components, ['chassis', 'thrusters', 'wings']);
    assert.equal('face' in vesselExportReq, false);
    assert.equal('body' in vesselExportReq, false);

    // 4. Unsupported material and geometry produce explicit compatibility errors
    const badShaderModel = createBoxDecodedModel('shader_box', 2, 2, 2, undefined, 'shader:toon_cel');
    const shaderCheck = validateDecodedModelCompatibility(badShaderModel);
    assert.equal(shaderCheck.compatible, false);
    assert.match(shaderCheck.reason || '', /unsupported material/i);
    badShaderModel.dispose();

    const badMatMetaModel = createBoxDecodedModel(
      'raymarch_box',
      2,
      2,
      2,
      undefined,
      'default',
      { materialType: 'raymarch_sdf' }
    );
    const metaCheck = validateDecodedModelCompatibility(badMatMetaModel);
    assert.equal(metaCheck.compatible, false);
    assert.match(metaCheck.reason || '', /unsupported material/i);
    badMatMetaModel.dispose();

    const emptyModel: DecodedModelMesh = {
      modelId: 'empty_model',
      modelVersion: '1.0.0',
      resolution: 'medium',
      parts: [],
      components: {},
      vertexCount: 0,
      triangleCount: 0,
      groundY: 0,
      generationMs: 0,
      includeBody: false,
      dispose: () => {},
    };
    const emptyCheck = validateDecodedModelCompatibility(emptyModel);
    assert.equal(emptyCheck.compatible, false);
    assert.match(emptyCheck.reason || '', /no renderable mesh components/i);

    // Distinct cache keys prevent cross-model response reuse
    assert.notEqual(buildGenerationCacheKey(headOnlyReq), buildGenerationCacheKey(fullBodyReq));
  });

  it('recovers cleanly after generation failure and export failure without restart', async () => {
    const originalFetch = globalThis.fetch;
    try {
      let attempt = 0;
      const validPositions = encodeFloat32Base64([0, 0, 0, 1, 0, 0, 0, 1, 0]);
      const validNormals = encodeFloat32Base64([0, 0, 1, 0, 0, 1, 0, 0, 1]);
      const validIndices = encodeUint32Base64([0, 1, 2]);

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        attempt += 1;

        if (url.includes('/api/models/broken_gen/generate')) {
          return new Response(
            JSON.stringify({ error: "Plugin 'broken.gen' failed during generation." }),
            { status: 500, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (url.includes('/api/models/vessel_bot/generate')) {
          return new Response(
            JSON.stringify({
              modelId: 'vessel_bot',
              modelVersion: '2.1.0',
              resolution: 'low',
              components: {
                chassis: {
                  meshes: {
                    hull: {
                      positions: validPositions,
                      normals: validNormals,
                      indices: validIndices,
                      vertexCount: 3,
                      triangleCount: 1,
                    },
                  },
                  metadata: { material: 'matte' },
                  vertexCount: 3,
                  triangleCount: 1,
                },
              },
              vertexCount: 3,
              triangleCount: 1,
              groundY: 0,
              generationMs: 2.0,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (url.includes('/api/models/broken_export/export/obj')) {
          return new Response(
            JSON.stringify({ error: 'OBJ export failed for model broken_export.' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }

        if (url.includes('/api/models/vessel_bot/export/obj')) {
          return new Response(
            JSON.stringify({
              filename: 'anatomia-vessel_bot.obj',
              mtlFilename: null,
              objContent: 'o Chassis\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n',
              mtlContent: null,
              vertexCount: 3,
              triangleCount: 1,
              byteSize: 48,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response(JSON.stringify({ error: 'Unexpected URL' }), { status: 404 });
      }) as typeof fetch;

      // 1. Failing generation rejects with clear error
      await assert.rejects(
        () =>
          generateModelMesh({
            modelId: 'broken_gen',
            resolution: 'low',
            values: {},
          }),
        /broken\.gen/i
      );

      // 2. Switching to valid model immediately succeeds (full recovery without restart)
      const recoveredMesh = await generateModelMesh({
        modelId: 'vessel_bot',
        resolution: 'low',
        values: { hullRadius: 2.5 },
      });
      assert.equal(recoveredMesh.modelId, 'vessel_bot');
      assert.equal(recoveredMesh.parts.length, 1);
      assert.equal(recoveredMesh.vertexCount, 3);
      recoveredMesh.dispose();

      // 3. Failing export rejects with clear error
      await assert.rejects(
        () =>
          exportObjOnBackend({
            modelId: 'broken_export',
            resolution: 'low',
            values: {},
            includeMtl: false,
            filename: 'broken.obj',
          }),
        /broken_export/i
      );

      // 4. Subsequent export on valid model immediately succeeds
      const recoveredExport = await exportObjOnBackend({
        modelId: 'vessel_bot',
        resolution: 'low',
        values: { hullRadius: 2.5 },
        includeMtl: false,
        filename: 'anatomia-vessel_bot.obj',
      });
      assert.equal(recoveredExport.filename, 'anatomia-vessel_bot.obj');
      assert.match(recoveredExport.objContent, /o Chassis/);
      assert.equal(attempt, 4);

      // 5. Decoding a response with no renderable components throws ModelCompatibilityError
      assert.throws(
        () =>
          decodeGeneratedModelResponse(
            {
              modelId: 'bad_parts',
              modelVersion: '1.0.0',
              resolution: 'low',
              components: {},
              vertexCount: 0,
              triangleCount: 0,
              groundY: 0,
              generationMs: 0,
            },
            'bad_parts'
          ),
        ModelCompatibilityError
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('computes accurate bounds including component transforms and frames tiny/huge/empty/invalid models safely', () => {
    // 1. Tiny model (0.12 units) vs Giant model (40 units)
    const tinyModel = createBoxDecodedModel('micro_part', 0.1, 0.12, 0.08);
    const hugeModel = createBoxDecodedModel('titan_statue', 16, 40, 12);

    const tinyBounds = computeDecodedModelBounds(tinyModel);
    const hugeBounds = computeDecodedModelBounds(hugeModel);
    assert.equal(tinyBounds.valid, true);
    assert.equal(hugeBounds.valid, true);
    assert.ok(tinyBounds.radius > 0 && tinyBounds.radius < 0.2);
    assert.ok(hugeBounds.radius > 20);

    const tinyPose = computeBoundsCameraPose(tinyBounds, 'threeQuarter', 34, 16 / 9, true);
    const hugePose = computeBoundsCameraPose(hugeBounds, 'threeQuarter', 34, 16 / 9, true);
    assert.ok(tinyPose.distance < hugePose.distance / 10);
    assert.ok(tinyPose.pos.every(Number.isFinite));
    assert.ok(hugePose.pos.every(Number.isFinite));

    // All 5 camera views produce finite, distinct framing positions
    const views: CameraViewId[] = ['threeQuarter', 'front', 'profile', 'back', 'top'];
    const poses = views.map((v) => computeBoundsCameraPose(hugeBounds, v, 34, 16 / 9, false));
    for (const pose of poses) {
      assert.ok(pose.pos.every(Number.isFinite));
      assert.ok(pose.target.every(Number.isFinite));
      assert.ok(pose.distance > hugeBounds.radius);
    }
    // Front is +Z, Back is -Z, Profile is +X, Top is +Y
    assert.ok(poses[1].pos[2] > hugeBounds.center[2]);
    assert.ok(poses[2].pos[0] > hugeBounds.center[0]);
    assert.ok(poses[3].pos[2] < hugeBounds.center[2]);
    assert.ok(poses[4].pos[1] > hugeBounds.center[1]);

    // Dock open shifts target downward so model clears bottom dock
    const poseOpen = computeBoundsCameraPose(hugeBounds, 'front', 34, 16 / 9, true);
    const poseClosed = computeBoundsCameraPose(hugeBounds, 'front', 34, 16 / 9, false);
    assert.ok(poseOpen.target[1] < poseClosed.target[1]);

    // Clip and light ranges scale appropriately for tiny vs huge models
    const tinyRange = computeViewportClipAndLightRange(tinyBounds);
    const hugeRange = computeViewportClipAndLightRange(hugeBounds);
    assert.ok(tinyRange.near < 0.05);
    assert.ok(hugeRange.far > 500);
    assert.ok(hugeRange.maxDistance > tinyRange.maxDistance);

    tinyModel.dispose();
    hugeModel.dispose();

    // 2. Component transforms (translation + 90-deg rotation + non-uniform scale + sphere primitive)
    const barGeo = new THREE.BoxGeometry(2, 1, 1); // local X in [-1, 1], Y in [-0.5, 0.5]
    const transformedModel: DecodedModelMesh = {
      modelId: 'transformed_rig',
      modelVersion: '1.0.0',
      resolution: 'medium',
      parts: [
        {
          id: 'bar',
          componentId: 'bar',
          meshKey: 'bar',
          name: 'Bar',
          geometry: barGeo,
          materialRef: 'default',
          // Scale X by 2 -> [-2, 2], rotate +90deg around Z -> now spans Y in [-2, 2], translate to (10, 5, -3)
          transform: {
            position: [10, 5, -3],
            rotation: [0, 0, Math.PI / 2],
            scale: [2, 1, 1],
          },
        },
        {
          id: 'orb',
          componentId: 'orb',
          meshKey: 'orb',
          name: 'Orb',
          geometry: null,
          primitive: { kind: 'sphere', radius: 0.5 },
          materialRef: 'eye_surface',
          transform: {
            position: [12, 5, -3],
            scale: 0.5,
          },
        },
      ],
      components: {},
      vertexCount: barGeo.getAttribute('position').count,
      triangleCount: 12,
      groundY: 3,
      generationMs: 1.0,
      includeBody: false,
      dispose: () => barGeo.dispose(),
    };

    const tfBounds = computeDecodedModelBounds(transformedModel);
    assert.equal(tfBounds.valid, true);
    assert.ok(Math.abs(tfBounds.min[0] - 9.5) < 1e-4, `Expected minX ~9.5, got ${tfBounds.min[0]}`);
    assert.ok(Math.abs(tfBounds.max[0] - 12.5) < 1e-4, `Expected maxX ~12.5, got ${tfBounds.max[0]}`);
    assert.ok(Math.abs(tfBounds.min[1] - 3.0) < 1e-4, `Expected minY ~3.0, got ${tfBounds.min[1]}`);
    assert.ok(Math.abs(tfBounds.max[1] - 7.0) < 1e-4, `Expected maxY ~7.0, got ${tfBounds.max[1]}`);
    assert.ok(Math.abs(tfBounds.groundY - 3.0) < 1e-4);
    const tfPose = computeBoundsCameraPose(tfBounds, 'front', 34, 16 / 9, false);
    assert.ok(Math.abs(tfPose.target[0] - tfBounds.center[0]) < 1e-4);
    transformedModel.dispose();

    // 3. Empty, degenerate, and NaN/Infinity bounds fall back safely without NaN camera poses
    const nanGeo = new THREE.BufferGeometry();
    nanGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([Number.NaN, 0, 0, 1, Number.POSITIVE_INFINITY, 0]), 3)
    );
    const nanModel: DecodedModelMesh = {
      modelId: 'nan_model',
      modelVersion: '1.0.0',
      resolution: 'low',
      parts: [
        {
          id: 'nan_part',
          componentId: 'nan_part',
          meshKey: 'nan_part',
          name: 'NaNPart',
          geometry: nanGeo,
          materialRef: 'default',
        },
      ],
      components: {},
      vertexCount: 2,
      triangleCount: 0,
      groundY: 0,
      generationMs: 0,
      includeBody: false,
      dispose: () => nanGeo.dispose(),
    };
    const nanBounds = computeDecodedModelBounds(nanModel);
    assert.equal(nanBounds.valid, false);
    const safeFallbackPose = computeBoundsCameraPose(nanBounds, 'threeQuarter', Number.NaN, -1, true);
    assert.ok(safeFallbackPose.pos.every(Number.isFinite));
    assert.ok(safeFallbackPose.target.every(Number.isFinite));
    assert.ok(Number.isFinite(safeFallbackPose.distance) && safeFallbackPose.distance > 0);
    nanModel.dispose();

    const degenerateGeo = new THREE.BufferGeometry();
    degenerateGeo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([5, 5, 5, 5, 5, 5, 5, 5, 5]), 3)
    );
    const degenerateModel: DecodedModelMesh = {
      modelId: 'point_model',
      modelVersion: '1.0.0',
      resolution: 'low',
      parts: [
        {
          id: 'pt',
          componentId: 'pt',
          meshKey: 'pt',
          name: 'Pt',
          geometry: degenerateGeo,
          materialRef: 'default',
        },
      ],
      components: {},
      vertexCount: 3,
      triangleCount: 1,
      groundY: 5,
      generationMs: 0,
      includeBody: false,
      dispose: () => degenerateGeo.dispose(),
    };
    assert.equal(computeDecodedModelBounds(degenerateModel).valid, false);
    degenerateModel.dispose();
  });

  it('preserves human camera presets, avoids slider camera jumps, and isolates workspace camera state in Viewport3D', () => {
    const viewportSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/Viewport3D.tsx'),
      'utf8'
    );
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');

    // Human presets preserved verbatim
    assert.match(viewportSrc, /const HEAD_CAMERA_PRESETS/);
    assert.match(viewportSrc, /const BODY_CAMERA_PRESETS/);
    // Bounds-based framing wired for non-human models
    assert.match(viewportSrc, /computeDecodedModelBounds\(decoded\)/);
    assert.match(viewportSrc, /computeBoundsCameraPose\(/);
    // Auto-framing guarded by !hasFramedCurrentModel so slider edits never jump camera
    assert.match(viewportSrc, /if \(!hasFramedCurrentModel\)/);
    // Selection error clears stale parts and surfaces error cleanly
    assert.match(viewportSrc, /const activeSelectionErr =/);
    // App reconciles catalog changes and guards stale randomize/stats updates
    assert.match(appSrc, /reconcileSculptSelectionWithCatalog/);
    assert.match(appSrc, /reconcileDeveloperSelectionWithCatalog/);
    assert.match(appSrc, /if \(statsModelId && statsModelId !== activeModelIdRef\.current\)/);
  });
});
