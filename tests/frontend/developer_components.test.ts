import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as THREE from 'three';
import {
  decodeGeneratedModelResponse,
  type ComponentDescriptorSchema,
  type DecodedModelMesh,
  type ModelDetail,
} from '../../src/api/backendClient';
import {
  createInitialCatalogState,
  createInitialSculptSelectionState,
  selectDeveloperModel,
} from '../../src/workspaces/modelSelectionState';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  discoverModelComponents,
  getDefaultActiveComponentId,
  getDefaultVisibleComponentIds,
  hideAllDeveloperComponents,
  reconcileDeveloperComponentsForModel,
  resolveComponentGenerationPlan,
  setDeveloperActiveComponent,
  setDeveloperVisibleComponents,
  showAllDeveloperComponents,
  soloDeveloperComponent,
  toggleDeveloperComponentVisibility,
} from '../../src/workspaces/developer/developerComponents';
import {
  buildDeveloperPreviewCacheKey,
  buildDeveloperPreviewRequest,
  computeDeveloperCameraPose,
  computeVisibleDeveloperBounds,
  isDeveloperPartVisible,
  validateVisibleComponentsPresent,
} from '../../src/workspaces/developer/developerPreview';
import ComponentSelectorPanel from '../../src/workspaces/developer/ComponentSelectorPanel';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import { createAsyncRequestGuard } from '../../src/workspaces/sculpt/modelParameters';

function makeBoxGeometry(
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  minZ: number,
  maxZ: number
): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  const positions = new Float32Array([
    minX, minY, minZ,
    maxX, minY, minZ,
    maxX, maxY, maxZ,
    minX, maxY, maxZ,
  ]);
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return geo;
}

function makeModelDetail(
  modelId: string,
  family: string,
  components: ComponentDescriptorSchema[],
  capabilities: Record<string, boolean> = {}
): ModelDetail {
  return {
    schemaVersion: '1.0',
    modelId,
    modelVersion: '1.0.0',
    family,
    name: modelId.replace(/_/g, ' '),
    label: modelId.replace(/_/g, ' '),
    description: `Synthetic model ${modelId}`,
    status: 'draft',
    available: true,
    origin: 'user-defined',
    plugin: family,
    coordinateSystem: {
      units: 'studio_meters',
      upAxis: 'Y',
      forwardAxis: '+Z',
      rightAxis: '+X',
      handedness: 'right',
    },
    capabilities,
    resolutions: ['low', 'medium', 'high'],
    modes: [],
    componentIds: components.map((c) => c.id),
    components,
    categories: [],
    parameters: [
      {
        id: 'scale',
        label: 'Scale',
        scope: 'global',
        group: 'general',
        category: 'general',
        component: components[0]?.id ?? '',
        affectsComponents: components.map((c) => c.id),
        order: 0,
        type: 'float',
        default: 1.0,
        min: 0.5,
        max: 2.0,
        step: 0.05,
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
}

const HUMAN_DETAIL = makeModelDetail(
  'human',
  'human',
  [
    {
      id: 'head',
      label: 'Head',
      plugin: 'human.head',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['bust'],
      capabilities: {},
      attachments: [
        { name: 'neck_base', kind: 'elliptic_ring', direction: 'provides', space: 'world' },
      ],
      parameterGroups: ['face'],
    },
    {
      id: 'body',
      label: 'Body',
      plugin: 'human.body',
      optional: true,
      defaultEnabled: false,
      dependencies: ['head'],
      meshes: ['torso', 'leftArm', 'rightArm', 'leftLeg', 'rightLeg'],
      capabilities: {},
      attachments: [
        { name: 'neck_base', kind: 'elliptic_ring', direction: 'requires', space: 'world' },
      ],
      parameterGroups: ['body'],
    },
  ],
  { lipTint: true, fullBody: true }
);

const DRONE_DETAIL = makeModelDetail('recon_drone', 'synthetic_mech', [
  {
    id: 'chassis',
    label: 'Chassis Core',
    plugin: 'mech.chassis',
    optional: false,
    defaultEnabled: true,
    dependencies: [],
    meshes: ['hull'],
    capabilities: {},
    attachments: [
      { name: 'thruster_mount', kind: 'socket', direction: 'provides', space: 'world' },
    ],
    parameterGroups: ['general'],
  },
  {
    id: 'thrusters',
    label: 'Thruster Pack',
    plugin: 'mech.thrusters',
    optional: true,
    defaultEnabled: false,
    dependencies: ['chassis'],
    meshes: ['nozzles'],
    capabilities: {},
    attachments: [
      { name: 'thruster_mount', kind: 'socket', direction: 'requires', space: 'world' },
      { name: 'wing_pylon', kind: 'socket', direction: 'provides', space: 'world' },
    ],
    parameterGroups: ['general'],
  },
  {
    id: 'wings',
    label: 'Aero Wings',
    plugin: 'mech.wings',
    optional: true,
    defaultEnabled: false,
    dependencies: ['thrusters'],
    meshes: ['foils'],
    capabilities: {},
    attachments: [],
    parameterGroups: ['general'],
  },
]);

const COMPONENTLESS_DETAIL = makeModelDetail('empty_model', 'synthetic_empty', []);

describe('ANAT-222A: Developer Mode component discovery and dependency resolution', () => {
  it('discovers components strictly from model metadata without hardcoding human names', () => {
    const humanComps = discoverModelComponents(HUMAN_DETAIL);
    assert.deepEqual(
      humanComps.map((c) => c.id),
      ['head', 'body']
    );

    const droneComps = discoverModelComponents(DRONE_DETAIL);
    assert.deepEqual(
      droneComps.map((c) => c.id),
      ['chassis', 'thrusters', 'wings']
    );

    assert.deepEqual(getDefaultVisibleComponentIds(humanComps), ['head']);
    assert.deepEqual(getDefaultVisibleComponentIds(droneComps), ['chassis']);
    assert.equal(getDefaultActiveComponentId(droneComps, ['chassis']), 'chassis');

    // Verify neither developerComponents.ts nor ComponentSelectorPanel.tsx hardcodes human names
    const helperSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/developerComponents.ts'),
      'utf8'
    );
    const panelSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/ComponentSelectorPanel.tsx'),
      'utf8'
    );
    assert.doesNotMatch(helperSrc, /['"](head|body)['"]/);
    assert.doesNotMatch(panelSrc, /['"](head|body)['"]/);
  });

  it('resolves Head-only, Body-only (with hidden head dependency), and Full-character plans cleanly', () => {
    const comps = discoverModelComponents(HUMAN_DETAIL);

    // 1. Head only
    const headPlan = resolveComponentGenerationPlan(comps, ['head']);
    assert.deepEqual(headPlan.requestedVisibleIds, ['head']);
    assert.deepEqual(headPlan.generationComponentIds, ['head']);
    assert.deepEqual(headPlan.dependencyOnlyComponentIds, []);
    const headReq = buildDeveloperPreviewRequest('human', HUMAN_DETAIL, ['head']);
    assert.ok(headReq);
    assert.deepEqual(headReq.components, ['head']);
    assert.equal(headReq.includeBody, false);

    // 2. Body only -> head is resolved internally for neck attachment but stays hidden
    const bodyPlan = resolveComponentGenerationPlan(comps, ['body']);
    assert.deepEqual(bodyPlan.requestedVisibleIds, ['body']);
    assert.deepEqual(bodyPlan.generationComponentIds, ['head', 'body']);
    assert.deepEqual(bodyPlan.dependencyOnlyComponentIds, ['head']);
    const bodyReq = buildDeveloperPreviewRequest('human', HUMAN_DETAIL, ['body']);
    assert.ok(bodyReq);
    assert.deepEqual(bodyReq.components, ['head', 'body']);
    assert.equal(bodyReq.includeBody, true);

    // 3. Full character -> identical generation request & cache key as Body-only (zero refetch!)
    const fullPlan = resolveComponentGenerationPlan(comps, ['head', 'body']);
    assert.deepEqual(fullPlan.requestedVisibleIds, ['head', 'body']);
    assert.deepEqual(fullPlan.generationComponentIds, ['head', 'body']);
    assert.deepEqual(fullPlan.dependencyOnlyComponentIds, []);
    const fullReq = buildDeveloperPreviewRequest('human', HUMAN_DETAIL, ['head', 'body']);
    assert.ok(fullReq);
    assert.equal(
      buildDeveloperPreviewCacheKey(bodyReq),
      buildDeveloperPreviewCacheKey(fullReq)
    );
  });

  it('resolves transitive dependencies, prevents cycles, and reports missing dependencies', () => {
    const droneComps = discoverModelComponents(DRONE_DETAIL);

    // Selecting only 'wings' must transitively require chassis -> thrusters -> wings
    const wingsPlan = resolveComponentGenerationPlan(droneComps, ['wings']);
    assert.deepEqual(wingsPlan.requestedVisibleIds, ['wings']);
    assert.deepEqual(wingsPlan.generationComponentIds, [
      'chassis',
      'thrusters',
      'wings',
    ]);
    assert.deepEqual(wingsPlan.dependencyOnlyComponentIds, ['chassis', 'thrusters']);
    assert.deepEqual(wingsPlan.invalidComponentIds, []);
    assert.deepEqual(wingsPlan.missingDependencies, []);

    const wingsReq = buildDeveloperPreviewRequest('recon_drone', DRONE_DETAIL, ['wings']);
    assert.ok(wingsReq);
    assert.deepEqual(wingsReq.components, ['chassis', 'thrusters', 'wings']);
    assert.equal(wingsReq.includeBody, undefined);

    // Cycle safety
    const cyclicComps: ComponentDescriptorSchema[] = [
      {
        id: 'a',
        label: 'A',
        plugin: 'p.a',
        optional: false,
        defaultEnabled: true,
        dependencies: ['b'],
        meshes: ['m'],
        capabilities: {},
        attachments: [],
        parameterGroups: [],
      },
      {
        id: 'b',
        label: 'B',
        plugin: 'p.b',
        optional: true,
        defaultEnabled: false,
        dependencies: ['a'],
        meshes: ['m'],
        capabilities: {},
        attachments: [],
        parameterGroups: [],
      },
    ];
    const cyclicPlan = resolveComponentGenerationPlan(cyclicComps, ['a']);
    assert.deepEqual(cyclicPlan.generationComponentIds.sort(), ['a', 'b']);

    // Missing dependency detection
    const brokenComps: ComponentDescriptorSchema[] = [
      {
        id: 'turret',
        label: 'Turret',
        plugin: 'p.turret',
        optional: true,
        defaultEnabled: false,
        dependencies: ['missing_mount'],
        meshes: ['gun'],
        capabilities: {},
        attachments: [],
        parameterGroups: [],
      },
    ];
    const brokenPlan = resolveComponentGenerationPlan(brokenComps, ['turret']);
    assert.deepEqual(brokenPlan.missingDependencies, [
      { componentId: 'turret', dependencyId: 'missing_mount' },
    ]);
  });
});

describe('ANAT-222A: Visibility, active component independence, model switching, and isolation', () => {
  it('supports show all, hide all, solo, independent toggling, and non-destructive active component selection', () => {
    const catalog = {
      ...createInitialCatalogState(),
      loaded: true,
      models: [HUMAN_DETAIL, DRONE_DETAIL],
    };
    const droneComps = discoverModelComponents(DRONE_DETAIL);

    let dev = createInitialDeveloperState();
    dev = selectDeveloperModel(dev, 'recon_drone', catalog);
    dev = reconcileDeveloperComponentsForModel(dev, DRONE_DETAIL);
    assert.deepEqual(dev.visibleComponentIds, ['chassis']);
    assert.equal(dev.activeComponentId, 'chassis');

    // Show all
    dev = showAllDeveloperComponents(dev, droneComps);
    assert.deepEqual(dev.visibleComponentIds, ['chassis', 'thrusters', 'wings']);
    assert.equal(dev.activeComponentId, 'chassis');

    // Changing active component must NOT hide other visible components
    dev = setDeveloperActiveComponent(dev, 'wings', droneComps);
    assert.equal(dev.activeComponentId, 'wings');
    assert.deepEqual(dev.visibleComponentIds, ['chassis', 'thrusters', 'wings']);

    // Toggle individual visibility without mutating activeComponentId
    dev = toggleDeveloperComponentVisibility(dev, 'thrusters', droneComps);
    assert.deepEqual(dev.visibleComponentIds, ['chassis', 'wings']);
    assert.equal(dev.activeComponentId, 'wings');

    // Solo a single component
    dev = soloDeveloperComponent(dev, 'thrusters', droneComps);
    assert.deepEqual(dev.visibleComponentIds, ['thrusters']);

    // Hide all -> returns null generation request (no wasted backend call)
    dev = hideAllDeveloperComponents(dev, droneComps);
    assert.deepEqual(dev.visibleComponentIds, []);
    assert.equal(
      buildDeveloperPreviewRequest('recon_drone', DRONE_DETAIL, dev.visibleComponentIds),
      null
    );
  });

  it('preserves per-model component selection across model switching and keeps Sculpt state isolated', () => {
    const catalog = {
      ...createInitialCatalogState(),
      loaded: true,
      models: [HUMAN_DETAIL, DRONE_DETAIL],
    };
    const sculptBefore = createInitialSculptSelectionState('human');
    const sculptSnapshot = JSON.stringify(sculptBefore);

    let dev = createInitialDeveloperState();
    dev = selectDeveloperModel(dev, 'human', catalog);
    dev = reconcileDeveloperComponentsForModel(dev, HUMAN_DETAIL);
    dev = soloDeveloperComponent(dev, 'body', discoverModelComponents(HUMAN_DETAIL));
    dev = setDeveloperActiveComponent(dev, 'body', discoverModelComponents(HUMAN_DETAIL));
    assert.deepEqual(dev.visibleComponentIds, ['body']);
    assert.equal(dev.activeComponentId, 'body');

    // Switch to recon_drone -> initializes drone defaults cleanly
    dev = selectDeveloperModel(dev, 'recon_drone', catalog);
    dev = reconcileDeveloperComponentsForModel(dev, DRONE_DETAIL);
    assert.deepEqual(dev.visibleComponentIds, ['chassis']);
    assert.equal(dev.activeComponentId, 'chassis');

    // Customize drone components
    dev = showAllDeveloperComponents(dev, discoverModelComponents(DRONE_DETAIL));
    dev = setDeveloperActiveComponent(dev, 'thrusters', discoverModelComponents(DRONE_DETAIL));

    // Switch back to human -> restores body-only selection & active component!
    dev = selectDeveloperModel(dev, 'human', catalog);
    assert.deepEqual(dev.visibleComponentIds, ['body']);
    assert.equal(dev.activeComponentId, 'body');

    // Switch back to recon_drone -> restores all-visible & thrusters active!
    dev = selectDeveloperModel(dev, 'recon_drone', catalog);
    assert.deepEqual(dev.visibleComponentIds, ['chassis', 'thrusters', 'wings']);
    assert.equal(dev.activeComponentId, 'thrusters');

    // Clearing selection resets top-level fields cleanly
    dev = selectDeveloperModel(dev, null, catalog);
    assert.equal(dev.selectedModelId, null);
    assert.deepEqual(dev.visibleComponentIds, []);
    assert.equal(dev.activeComponentId, null);

    // Sculpt Mode state untouched
    assert.equal(JSON.stringify(sculptBefore), sculptSnapshot);
  });

  it('handles invalid component IDs, componentless models, and missing preview geometry gracefully', () => {
    const catalog = {
      ...createInitialCatalogState(),
      loaded: true,
      models: [HUMAN_DETAIL, COMPONENTLESS_DETAIL],
    };
    const humanComps = discoverModelComponents(HUMAN_DETAIL);

    let dev = createInitialDeveloperState();
    dev = selectDeveloperModel(dev, 'human', catalog);
    dev = reconcileDeveloperComponentsForModel(dev, HUMAN_DETAIL);

    // Invalid visibility ID surfaces actionable error and keeps previous valid visibility
    dev = setDeveloperVisibleComponents(dev, ['does_not_exist'], humanComps);
    assert.match(dev.componentError ?? '', /Invalid component ID 'does_not_exist'/);
    assert.deepEqual(dev.visibleComponentIds, ['head']);

    // Invalid active component ID surfaces actionable error and preserves previous active
    dev = setDeveloperActiveComponent(dev, 'bad_target', humanComps);
    assert.match(dev.componentError ?? '', /Invalid component ID 'bad_target'/);
    assert.equal(dev.activeComponentId, 'head');

    // Model without components
    dev = selectDeveloperModel(dev, 'empty_model', catalog);
    dev = reconcileDeveloperComponentsForModel(dev, COMPONENTLESS_DETAIL);
    assert.deepEqual(dev.visibleComponentIds, []);
    assert.equal(dev.activeComponentId, null);
    assert.match(dev.componentError ?? '', /no previewable components/i);
    assert.equal(
      buildDeveloperPreviewRequest('empty_model', COMPONENTLESS_DETAIL, []),
      null
    );

    // Missing component geometry in decoded response
    const headGeo = makeBoxGeometry(-1, 1, -1, 1, -1, 1);
    const headPart = {
      id: 'head:bust',
      componentId: 'head',
      meshKey: 'bust',
      name: 'Head_Bust',
      geometry: headGeo,
      materialRef: 'Skin_Sculpt',
      metadata: {},
    };
    const partialDecoded: DecodedModelMesh = {
      modelId: 'human',
      modelVersion: '1.0.0',
      resolution: 'medium',
      includeBody: true,
      parts: [headPart],
      components: {
        head: {
          componentId: 'head',
          meshes: { bust: headGeo },
          parts: [headPart],
          attachments: {},
          metadata: {},
          vertexCount: 4,
          triangleCount: 2,
        },
      },
      vertexCount: 4,
      triangleCount: 2,
      groundY: -1,
      generationMs: 5,
      dispose: () => headGeo.dispose(),
    };
    const missingCheck = validateVisibleComponentsPresent(
      partialDecoded,
      ['body'],
      HUMAN_DETAIL
    );
    assert.equal(missingCheck.ok, false);
    assert.deepEqual(missingCheck.missingComponentIds, ['body']);
    assert.match(missingCheck.message ?? '', /missing for component: Body/i);
    partialDecoded.dispose();
  });
});

describe('ANAT-222A: Visible-only bounds framing, stale async guard, and UI rendering', () => {
  it('computes distinct visible-only bounds and camera poses for Head-only, Body-only, and Full character', () => {
    const headGeo = makeBoxGeometry(-0.8, 0.8, -0.4, 1.6, -0.9, 0.9);
    const bodyGeo = makeBoxGeometry(-2.4, 2.4, -13.6, -0.8, -1.4, 1.4);
    const headPart = {
      id: 'head:bust',
      componentId: 'head',
      meshKey: 'bust',
      name: 'Head_Bust',
      geometry: headGeo,
      materialRef: 'Skin_Sculpt',
      metadata: {},
    };
    const bodyPart = {
      id: 'body:torso',
      componentId: 'body',
      meshKey: 'torso',
      name: 'Body_Torso',
      geometry: bodyGeo,
      materialRef: 'Skin_Sculpt',
      metadata: {},
    };

    const decoded: DecodedModelMesh = {
      modelId: 'human',
      modelVersion: '1.0.0',
      resolution: 'medium',
      includeBody: true,
      parts: [headPart, bodyPart],
      components: {
        head: {
          componentId: 'head',
          meshes: { bust: headGeo },
          parts: [headPart],
          attachments: {},
          metadata: {},
          vertexCount: 4,
          triangleCount: 2,
        },
        body: {
          componentId: 'body',
          meshes: { torso: bodyGeo },
          parts: [bodyPart],
          attachments: {},
          metadata: {},
          vertexCount: 4,
          triangleCount: 2,
        },
      },
      vertexCount: 8,
      triangleCount: 4,
      groundY: -13.6,
      generationMs: 12,
      dispose: () => {
        headGeo.dispose();
        bodyGeo.dispose();
      },
    };

    const headBounds = computeVisibleDeveloperBounds(decoded, ['head']);
    const bodyBounds = computeVisibleDeveloperBounds(decoded, ['body']);
    const fullBounds = computeVisibleDeveloperBounds(decoded, ['head', 'body']);
    const hiddenBounds = computeVisibleDeveloperBounds(decoded, []);

    assert.equal(headBounds.valid, true);
    assert.equal(bodyBounds.valid, true);
    assert.equal(fullBounds.valid, true);
    assert.equal(hiddenBounds.valid, false);

    // Body-only bounds MUST exclude hidden head geometry (maxY <= -0.8, not +1.6)
    assert.ok(bodyBounds.max[1] < 0, `expected body maxY < 0, got ${bodyBounds.max[1]}`);
    assert.ok(fullBounds.max[1] > 1.0, `expected full maxY > 1.0, got ${fullBounds.max[1]}`);

    const headPose = computeDeveloperCameraPose(headBounds, 34, 16 / 9);
    const bodyPose = computeDeveloperCameraPose(bodyBounds, 34, 16 / 9);
    const fullPose = computeDeveloperCameraPose(fullBounds, 34, 16 / 9);

    // Camera distance and vertical target reflect exact visible component bounds
    assert.ok(bodyPose.distance > headPose.distance);
    assert.ok(fullPose.distance > bodyPose.distance);
    assert.ok(bodyPose.target[1] < headPose.target[1]);
    assert.ok(fullPose.target[1] > bodyPose.target[1]);

    decoded.dispose();
  });

  it('prevents stale async responses from overwriting rapid component or model switches', () => {
    const guard = createAsyncRequestGuard();
    const t1 = guard.begin('human');
    const t2 = guard.begin('human');
    const t3 = guard.begin('recon_drone');

    assert.equal(guard.isCurrent(t1, 'human'), false);
    assert.equal(guard.isCurrent(t2, 'human'), false);
    assert.equal(guard.isCurrent(t3, 'recon_drone'), true);
    assert.equal(guard.isCurrent(t3, 'human'), false);
  });

  it('renders ComponentSelectorPanel for multi-component models with dependency cues and active target', () => {
    // Drone with only 'wings' visible -> chassis & thrusters show "Resolved internally"
    const droneHtml = renderToStaticMarkup(
      React.createElement(ComponentSelectorPanel, {
        selectedModelId: 'recon_drone',
        summary: DRONE_DETAIL,
        detail: DRONE_DETAIL,
        visibleComponentIds: ['wings'],
        activeComponentId: 'wings',
      })
    );

    assert.match(droneHtml, /Components/);
    assert.match(droneHtml, /1 \/ 3 visible/);
    assert.match(droneHtml, /Chassis Core/);
    assert.match(droneHtml, /Thruster Pack/);
    assert.match(droneHtml, /Aero Wings/);
    assert.match(droneHtml, /Resolved internally/);
    assert.match(droneHtml, /Depends on:/);
    assert.match(droneHtml, /aria-pressed="true"/);

    // Componentless model renders actionable alert
    const emptyHtml = renderToStaticMarkup(
      React.createElement(ComponentSelectorPanel, {
        selectedModelId: 'empty_model',
        summary: COMPONENTLESS_DETAIL,
        detail: COMPONENTLESS_DETAIL,
        visibleComponentIds: [],
        activeComponentId: null,
        componentError: "Model 'empty model' defines no previewable components.",
      })
    );
    assert.match(emptyHtml, /role="alert"/);
    assert.match(emptyHtml, /no previewable components/i);

    // DeveloperWorkspace integrates ComponentSelectorPanel while keeping ModelInspector read-only
    const devWsHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: {
          ...createInitialDeveloperState(),
          selectedModelId: 'recon_drone',
          visibleComponentIds: ['chassis', 'wings'],
          activeComponentId: 'wings',
        },
        catalogModels: [DRONE_DETAIL],
        selectedModelDetail: DRONE_DETAIL,
      })
    );
    assert.match(devWsHtml, /Developer Mode component selector/);
    assert.match(devWsHtml, /Active target: Aero Wings/);
    assert.match(devWsHtml, /Chassis Core, Aero Wings/);
  });

  it('displays decoded human body parts in Developer Mode despite Sculpt showBody visibilityKey', () => {
    const f32ToB64 = (vals: number[]) =>
      Buffer.from(new Float32Array(vals).buffer).toString('base64');
    const u32ToB64 = (vals: number[]) =>
      Buffer.from(new Uint32Array(vals).buffer).toString('base64');
    const quad = {
      positions: f32ToB64([-1, -10, 0, 1, -10, 0, 1, -2, 0]),
      indices: u32ToB64([0, 1, 2]),
      vertexCount: 3,
      triangleCount: 1,
    };

    const decoded = decodeGeneratedModelResponse(
      {
        modelId: 'human',
        modelVersion: '1.0.0',
        resolution: 'low',
        includeBody: true,
        vertexCount: 6,
        triangleCount: 2,
        groundY: -10,
        generationMs: 4,
        components: {
          head: { meshes: { bust: quad }, metadata: {}, vertexCount: 3, triangleCount: 1 },
          body: { meshes: { torso: quad, leftArm: quad }, metadata: {}, vertexCount: 6, triangleCount: 2 },
        },
      },
      'human'
    );

    const bodyParts = decoded.parts.filter((p) => p.componentId === 'body');
    const headParts = decoded.parts.filter((p) => p.componentId === 'head');
    assert.ok(bodyParts.length >= 2);
    assert.equal(bodyParts[0].visibilityKey, 'showBody');

    // Body-only: body parts must be visible while dependency-only head parts remain hidden
    const bodyOnlySet = new Set(['body']);
    for (const p of bodyParts) {
      assert.equal(isDeveloperPartVisible(p, bodyOnlySet), true);
    }
    for (const p of headParts) {
      assert.equal(isDeveloperPartVisible(p, bodyOnlySet), false);
    }

    // Full character: both head and body parts must be visible
    const fullSet = new Set(['head', 'body']);
    for (const p of decoded.parts) {
      assert.equal(isDeveloperPartVisible(p, fullSet), true);
    }

    decoded.dispose();
  });

  it('verifies Viewport3D keeps isolated developerPreviewGroup, active highlight materials, and single WebGLRenderer', () => {
    const viewportSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/Viewport3D.tsx'),
      'utf8'
    );
    assert.equal(
      (viewportSrc.match(/new THREE\.WebGLRenderer\(/g) ?? []).length,
      1,
      'Must keep a single shared WebGLRenderer context'
    );
    assert.match(viewportSrc, /developerPreviewGroup/);
    assert.match(viewportSrc, /devActivePrimaryMat/);
    assert.match(viewportSrc, /devActiveHairMat/);
    assert.match(viewportSrc, /computeVisibleDeveloperBounds/);
    assert.match(viewportSrc, /validateVisibleComponentsPresent/);
    assert.match(viewportSrc, /isDeveloperPartVisible/);
    assert.match(viewportSrc, /syncDeveloperActiveHighlight/);
    assert.doesNotMatch(
      viewportSrc,
      /devDefaultAppearance\[entry\.part\.visibilityKey\]/
    );
  });
});
