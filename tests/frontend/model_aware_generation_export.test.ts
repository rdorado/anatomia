import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ModelCompatibilityError,
  type ModelDetail,
  type RawGenerateModelResponse,
  type RawMeshPayload,
  decodeGeneratedModelResponse,
  estimateExportOnBackend,
  exportObjOnBackend,
  generateModelMesh,
} from '../../src/api/backendClient';
import ExportModal from '../../src/components/ExportModal';
import {
  DEFAULT_BODY_PARAMS,
  DEFAULT_FACE_PARAMS,
  HAIR_COLORS,
  IRIS_COLORS,
  LIP_COLORS,
  SKIN_TONES,
  type MaterialAppearance,
} from '../../src/types/faceParams';
import {
  buildExportStatsRequest,
  buildGenerationCacheKey,
  buildModelExportRequest,
  buildModelGenerationRequest,
  getDefaultExportFilename,
  resolveComponentsWithDependencies,
  resolvePartMaterialSlot,
  validateDecodedModelCompatibility,
} from '../../src/workspaces/sculpt/modelGeneration';
import { createAsyncRequestGuard } from '../../src/workspaces/sculpt/modelParameters';

function encodeFloat32(values: number[]): string {
  const arr = new Float32Array(values);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

function encodeUint32(values: number[]): string {
  const arr = new Uint32Array(values);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
}

function makeTrianglePayload(yMin = -0.5, yMax = 0.5): RawMeshPayload {
  return {
    vertexCount: 3,
    triangleCount: 1,
    positions: encodeFloat32([0, yMin, 0, 1, yMin, 0, 0.5, yMax, 0]),
    uvs: encodeFloat32([0, 0, 1, 0, 0.5, 1]),
    normals: encodeFloat32([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    indices: encodeUint32([0, 1, 2]),
    bboxMin: [0, yMin, 0],
    bboxMax: [1, yMax, 0],
  };
}

const BASE_APPEARANCE: MaterialAppearance = {
  finish: 'clay',
  skinTone: SKIN_TONES[1].hex,
  irisColor: IRIS_COLORS[0].hex,
  hairColor: HAIR_COLORS[1].hex,
  lipColor: LIP_COLORS[0].hex,
  lipIntensity: 0.72,
  wireframe: false,
  showEyes: true,
  showEars: true,
  showBrows: true,
  showLashes: true,
  showBody: false,
};

function makeSyntheticMechModel(overrides?: Partial<ModelDetail>): ModelDetail {
  return {
    schemaVersion: '1.0',
    modelId: 'mech_drone',
    modelVersion: '2.1.0',
    family: 'mechanical',
    label: 'Recon Drone',
    description: 'Synthetic multi-component mechanical test model.',
    status: 'published',
    available: true,
    origin: 'user-defined',
    plugin: 'mechanical',
    coordinateSystem: {
      units: 'meters',
      upAxis: 'Y',
      forwardAxis: '+Z',
      rightAxis: '+X',
      handedness: 'right-handed',
    },
    capabilities: {
      exportObj: true,
      exportMtl: true,
      materials: true,
      lipTint: false,
    },
    resolutions: ['low', 'medium'],
    modes: [
      { id: 'chassis', label: 'Chassis', component: 'chassis', defaultCategory: 'frame' },
      { id: 'surface', label: 'Surface', defaultCategory: 'surface' },
    ],
    componentIds: ['chassis', 'thruster', 'sensor_pod'],
    components: [
      {
        id: 'chassis',
        label: 'Main Chassis',
        plugin: 'mech_chassis',
        optional: false,
        defaultEnabled: true,
        dependencies: [],
        meshes: ['hull'],
        capabilities: {},
        attachments: [],
        parameterGroups: ['chassis'],
      },
      {
        id: 'thruster',
        label: 'Rear Thrusters',
        plugin: 'mech_thruster',
        optional: true,
        defaultEnabled: true,
        dependencies: ['chassis'],
        meshes: ['nozzle'],
        capabilities: {},
        attachments: [],
        parameterGroups: ['chassis'],
      },
      {
        id: 'sensor_pod',
        label: 'Sensor Pod',
        plugin: 'mech_sensor',
        optional: true,
        defaultEnabled: false,
        dependencies: ['thruster'],
        meshes: ['lens'],
        capabilities: {},
        attachments: [],
        parameterGroups: ['chassis'],
      },
    ],
    categories: [
      { id: 'frame', label: 'Frame', group: 'chassis', order: 0, component: 'chassis' },
    ],
    parameters: [
      {
        id: 'wingSpan',
        type: 'float',
        scope: 'component',
        group: 'chassis',
        component: 'chassis',
        affectsComponents: ['chassis'],
        category: 'frame',
        order: 0,
        label: 'Wing Span',
        default: 1.5,
        min: 0.5,
        max: 4.0,
        step: 0.1,
      },
      {
        id: 'rotorCount',
        type: 'integer',
        scope: 'component',
        group: 'chassis',
        component: 'thruster',
        affectsComponents: ['thruster'],
        category: 'frame',
        order: 1,
        label: 'Rotor Count',
        default: 4,
        min: 2,
        max: 8,
        step: 1,
      },
      {
        id: 'armored',
        type: 'boolean',
        scope: 'component',
        group: 'chassis',
        component: 'chassis',
        affectsComponents: ['chassis'],
        category: 'frame',
        order: 2,
        label: 'Armored Plating',
        default: true,
      },
      {
        id: 'hullProfile',
        type: 'enum',
        scope: 'component',
        group: 'chassis',
        component: 'chassis',
        affectsComponents: ['chassis'],
        category: 'frame',
        order: 3,
        label: 'Hull Profile',
        default: 'stealth',
        options: [
          { value: 'stealth', label: 'Stealth' },
          { value: 'cargo', label: 'Cargo' },
        ],
      },
      {
        id: 'accentHex',
        type: 'color',
        scope: 'component',
        group: 'chassis',
        component: 'chassis',
        affectsComponents: ['chassis'],
        category: 'frame',
        order: 4,
        label: 'Accent Color',
        default: '#44aaff',
      },
      {
        id: 'thrusterOffset',
        type: 'vector',
        scope: 'component',
        group: 'chassis',
        component: 'thruster',
        affectsComponents: ['thruster'],
        category: 'frame',
        order: 5,
        label: 'Thruster Offset',
        default: [0, 0.25, -0.8],
        vectorSize: 3,
        min: -2,
        max: 2,
      },
      {
        id: 'serialTag',
        type: 'string',
        scope: 'component',
        group: 'chassis',
        component: 'chassis',
        affectsComponents: ['chassis'],
        category: 'frame',
        order: 6,
        label: 'Serial Tag',
        default: 'RD-01',
      },
    ],
    materials: {
      finishes: [{ id: 'clay', label: 'Clay', swatch: '#c9a68b' }],
      skinTones: [],
      irisColors: [],
      hairColors: [],
      lipColors: [],
    },
    presets: [],
    ...overrides,
  };
}

function makeSyntheticHumanModel(): ModelDetail {
  return {
    schemaVersion: '1.0',
    modelId: 'human',
    modelVersion: '2.0.0',
    family: 'human',
    label: 'Human',
    description: 'Parametric human character.',
    status: 'published',
    available: true,
    origin: 'packaged',
    plugin: 'human',
    coordinateSystem: {
      units: 'decimeters',
      upAxis: 'Y',
      forwardAxis: '+Z',
      rightAxis: '+X',
      handedness: 'right-handed',
    },
    capabilities: {
      exportObj: true,
      exportMtl: true,
      fullBody: true,
      lipTint: true,
      materials: true,
    },
    resolutions: ['low', 'medium', 'high'],
    modes: [
      { id: 'face', label: 'Face', component: 'head', defaultCategory: 'identity', showBody: false },
      { id: 'body', label: 'Body', component: 'body', defaultCategory: 'build', showBody: true },
      { id: 'surface', label: 'Surface', defaultCategory: 'surface' },
    ],
    componentIds: ['head', 'body'],
    components: [
      {
        id: 'head',
        label: 'Head',
        plugin: 'human_head',
        optional: false,
        defaultEnabled: true,
        dependencies: [],
        meshes: ['bust', 'leftEar', 'rightEar', 'leftBrow', 'rightBrow', 'leftLash', 'rightLash'],
        capabilities: { ears: true, eyes: true, brows: true, lashes: true },
        attachments: [],
        parameterGroups: ['face'],
      },
      {
        id: 'body',
        label: 'Body',
        plugin: 'human_body',
        optional: true,
        defaultEnabled: false,
        dependencies: ['head'],
        meshes: ['torso', 'leftArm', 'rightArm', 'leftLeg', 'rightLeg'],
        capabilities: {},
        attachments: [],
        parameterGroups: ['body'],
      },
    ],
    categories: [
      { id: 'identity', label: 'Identity', group: 'face', order: 0, component: 'head' },
      { id: 'build', label: 'Build', group: 'body', order: 0, component: 'body' },
    ],
    parameters: [
      {
        id: 'gender',
        type: 'float',
        scope: 'global',
        group: 'face',
        component: 'head',
        affectsComponents: ['head', 'body'],
        category: 'identity',
        order: 0,
        label: 'Gender',
        default: 0,
        min: -1,
        max: 1,
      },
      {
        id: 'height',
        type: 'float',
        scope: 'component',
        group: 'body',
        component: 'body',
        affectsComponents: ['body'],
        category: 'build',
        order: 1,
        label: 'Height',
        default: 0,
        min: -1,
        max: 1,
      },
    ],
    materials: {
      finishes: [{ id: 'clay', label: 'Clay', swatch: '#c9a68b' }],
      skinTones: [],
      irisColors: [],
      hairColors: [],
      lipColors: [],
    },
    presets: [],
  };
}

describe('ANAT-206: Model-aware generation requests and schema-scoped serialization', () => {
  it('builds strictly schema-scoped generation requests for non-human models without human leakage', () => {
    const mech = makeSyntheticMechModel();
    const req = buildModelGenerationRequest({
      modelId: 'mech_drone',
      modelDetail: mech,
      parameterValues: {
        wingSpan: 2.8,
        rotorCount: 6,
        armored: false,
        hullProfile: 'cargo',
        accentHex: '#ff5500',
        thrusterOffset: [0.1, 0.5, -1.2],
        serialTag: 'MK-9',
        // Attempted leakage from human or another model:
        gender: -0.9,
        height: 0.8,
        unknownKey: 'leaked',
      },
      face: { ...DEFAULT_FACE_PARAMS, gender: -0.75 },
      body: { ...DEFAULT_BODY_PARAMS, height: 0.5 },
      extraValues: { staleExtra: 123 },
      appearance: { ...BASE_APPEARANCE, showBody: true },
      resolution: 'high', // mech only declares ['low', 'medium']
    });

    assert.ok(req, 'expected generation request for loaded mech model');
    assert.equal(req.modelId, 'mech_drone');
    assert.equal(req.modelVersion, '2.1.0');
    assert.equal(req.resolution, 'medium');
    assert.deepEqual(req.components, ['chassis', 'thruster']);
    assert.equal(req.includeBody, undefined);
    assert.equal(req.face, undefined);
    assert.equal(req.body, undefined);
    assert.equal(req.lipColor, undefined);
    assert.equal(req.lipIntensity, undefined);
    assert.equal(req.skinTone, undefined);

    assert.deepEqual(req.values, {
      wingSpan: 2.8,
      rotorCount: 6,
      armored: false,
      hullProfile: 'cargo',
      accentHex: '#ff5500',
      thrusterOffset: [0.1, 0.5, -1.2],
      serialTag: 'MK-9',
    });
    assert.equal('gender' in req.values, false);
    assert.equal('height' in req.values, false);
    assert.equal('unknownKey' in req.values, false);
    assert.equal('staleExtra' in req.values, false);
  });

  it('defers non-human generation until matching model schema loads', () => {
    const humanDetail = makeSyntheticHumanModel();
    assert.equal(
      buildModelGenerationRequest({
        modelId: 'mech_drone',
        modelDetail: null,
        face: DEFAULT_FACE_PARAMS,
        body: DEFAULT_BODY_PARAMS,
        extraValues: {},
        appearance: BASE_APPEARANCE,
        resolution: 'medium',
      }),
      null
    );
    assert.equal(
      buildModelGenerationRequest({
        modelId: 'mech_drone',
        modelDetail: humanDetail, // stale detail from previous model!
        face: DEFAULT_FACE_PARAMS,
        body: DEFAULT_BODY_PARAMS,
        extraValues: {},
        appearance: BASE_APPEARANCE,
        resolution: 'medium',
      }),
      null
    );
  });

  it('preserves human generation request contract including lipTint and optional body component', () => {
    const human = makeSyntheticHumanModel();
    const req = buildModelGenerationRequest({
      modelId: 'human',
      modelDetail: human,
      parameterValues: { gender: -0.4, height: 0.25, wingSpan: 99 },
      face: { ...DEFAULT_FACE_PARAMS, gender: -0.4 },
      body: { ...DEFAULT_BODY_PARAMS, height: 0.25 },
      extraValues: {},
      appearance: { ...BASE_APPEARANCE, showBody: true },
      resolution: 'high',
    });

    assert.ok(req);
    assert.equal(req.modelId, 'human');
    assert.equal(req.resolution, 'high');
    assert.equal(req.includeBody, true);
    assert.deepEqual(req.components, ['head', 'body']);
    assert.equal(req.lipColor, BASE_APPEARANCE.lipColor);
    assert.equal(req.lipIntensity, BASE_APPEARANCE.lipIntensity);
    assert.equal(req.skinTone, BASE_APPEARANCE.skinTone);
    assert.deepEqual(req.values, { gender: -0.4, height: 0.25 });
    assert.equal('wingSpan' in req.values, false);
  });
});

describe('ANAT-206: Generic component geometry decoding and compatibility validation', () => {
  it('decodes arbitrary non-human component payloads with transforms and material refs', () => {
    const raw: RawGenerateModelResponse = {
      modelId: 'mech_drone',
      modelVersion: '2.1.0',
      resolution: 'medium',
      vertexCount: 6,
      triangleCount: 2,
      groundY: -1.2,
      generationMs: 4.5,
      components: {
        chassis: {
          meshes: { hull: makeTrianglePayload(-1.2, 0.8) },
          metadata: {
            material: 'Alloy_Matte',
            transforms: {
              hull: { position: [0, 0.2, 0], rotation: [0, 0.5, 0], scale: [1, 1.2, 1] },
            },
          },
          vertexCount: 3,
          triangleCount: 1,
        },
        thruster: {
          meshes: { nozzle: makeTrianglePayload(-0.4, 0.1) },
          metadata: {
            materials: { nozzle: 'Carbon_Trim' },
            transform: { position: [0, 0, -0.75], scale: 0.85 },
          },
          vertexCount: 3,
          triangleCount: 1,
        },
      },
    };

    const decoded = decodeGeneratedModelResponse(raw, 'mech_drone');
    try {
      assert.equal(decoded.modelId, 'mech_drone');
      assert.equal(decoded.head, undefined);
      assert.equal(decoded.body, undefined);
      assert.equal(decoded.parts.length, 2);

      const hull = decoded.parts.find((p) => p.id === 'chassis.hull');
      const nozzle = decoded.parts.find((p) => p.id === 'thruster.nozzle');
      assert.ok(hull && hull.geometry);
      assert.ok(nozzle && nozzle.geometry);
      assert.equal(hull.materialRef, 'Alloy_Matte');
      assert.deepEqual(hull.transform, {
        position: [0, 0.2, 0],
        rotation: [0, 0.5, 0],
        scale: [1, 1.2, 1],
      });
      assert.equal(nozzle.materialRef, 'Carbon_Trim');
      assert.deepEqual(nozzle.transform, { position: [0, 0, -0.75], scale: 0.85 });

      const check = validateDecodedModelCompatibility(decoded, makeSyntheticMechModel());
      assert.equal(check.compatible, true);
    } finally {
      decoded.dispose();
    }
  });

  it('decodes legacy human head/body payloads into normalized parts with eye primitives and visibility keys', () => {
    const tri = makeTrianglePayload(-1.5, 1.5);
    const raw: RawGenerateModelResponse = {
      modelId: 'human',
      resolution: 'low',
      includeBody: true,
      vertexCount: 36,
      triangleCount: 12,
      groundY: -13.5,
      generationMs: 9.1,
      head: {
        bust: tri,
        leftEar: tri,
        rightEar: tri,
        leftBrow: tri,
        rightBrow: tri,
        leftLash: tri,
        rightLash: tri,
        leftEye: { position: [-0.32, 0.14, 0.82], radius: 0.12 },
        rightEye: { position: [0.32, 0.14, 0.82], radius: 0.12 },
        bustBottomY: -1.5,
      },
      body: {
        torso: tri,
        leftArm: tri,
        rightArm: tri,
        leftLeg: tri,
        rightLeg: tri,
        soleY: -13.5,
        topY: -1.0,
      },
    };

    const decoded = decodeGeneratedModelResponse(raw, 'human');
    try {
      assert.ok(decoded.head);
      assert.ok(decoded.body);
      assert.equal(decoded.parts.length, 14); // 7 head meshes + 2 eye primitives + 5 body meshes

      const leftEye = decoded.parts.find((p) => p.id === 'head.leftEye');
      assert.ok(leftEye);
      assert.equal(leftEye.geometry, null);
      assert.deepEqual(leftEye.primitive, { kind: 'sphere', radius: 0.12 });
      assert.equal(leftEye.visibilityKey, 'showEyes');
      assert.equal(resolvePartMaterialSlot(leftEye), 'eye');

      const leftBrow = decoded.parts.find((p) => p.id === 'head.leftBrow');
      assert.ok(leftBrow);
      assert.equal(leftBrow.visibilityKey, 'showBrows');
      assert.equal(resolvePartMaterialSlot(leftBrow), 'hair');

      const torso = decoded.parts.find((p) => p.id === 'body.torso');
      assert.ok(torso);
      assert.equal(torso.visibilityKey, 'showBody');
      assert.equal(resolvePartMaterialSlot(torso), 'primary');

      assert.equal(validateDecodedModelCompatibility(decoded).compatible, true);
    } finally {
      decoded.dispose();
    }
  });

  it('rejects unsupported geometry payloads and unsupported material declarations cleanly', () => {
    // Empty component set
    assert.throws(
      () =>
        decodeGeneratedModelResponse(
          {
            modelId: 'empty_model',
            resolution: 'low',
            vertexCount: 0,
            triangleCount: 0,
            groundY: 0,
            generationMs: 0,
            components: {},
          },
          'empty_model'
        ),
      ModelCompatibilityError
    );

    // Out-of-bounds index
    assert.throws(
      () =>
        decodeGeneratedModelResponse(
          {
            modelId: 'bad_idx',
            resolution: 'low',
            vertexCount: 3,
            triangleCount: 1,
            groundY: 0,
            generationMs: 0,
            components: {
              shell: {
                meshes: {
                  main: {
                    ...makeTrianglePayload(),
                    indices: encodeUint32([0, 1, 99]),
                  },
                },
                vertexCount: 3,
                triangleCount: 1,
              },
            },
          },
          'bad_idx'
        ),
      ModelCompatibilityError
    );

    // Unsupported primitive kind
    assert.throws(
      () =>
        decodeGeneratedModelResponse(
          {
            modelId: 'bad_prim',
            resolution: 'low',
            vertexCount: 0,
            triangleCount: 0,
            groundY: 0,
            generationMs: 0,
            components: {
              shell: {
                meshes: {},
                metadata: { primitives: [{ id: 'p1', kind: 'nurbs_patch' }] },
                vertexCount: 0,
                triangleCount: 0,
              },
            },
          },
          'bad_prim'
        ),
      ModelCompatibilityError
    );

    // Unsupported custom shader material
    const decodedUnsupported = decodeGeneratedModelResponse(
      {
        modelId: 'shader_model',
        resolution: 'low',
        vertexCount: 3,
        triangleCount: 1,
        groundY: 0,
        generationMs: 1,
        components: {
          core: {
            meshes: { shell: makeTrianglePayload() },
            metadata: { material: 'shader:volumetric_cloud', materialType: 'custom_glsl' },
            vertexCount: 3,
            triangleCount: 1,
          },
        },
      },
      'shader_model'
    );
    try {
      const check = validateDecodedModelCompatibility(decodedUnsupported);
      assert.equal(check.compatible, false);
      assert.match(check.reason || '', /unsupported material/i);
    } finally {
      decodedUnsupported.dispose();
    }
  });
});

describe('ANAT-206: Model-aware OBJ export requests and ExportModal UI', () => {
  it('builds non-human export requests with component dependencies and zero human defaults', () => {
    const mech = makeSyntheticMechModel();
    const expanded = resolveComponentsWithDependencies(mech, ['sensor_pod']);
    assert.deepEqual(expanded, ['chassis', 'thruster', 'sensor_pod']);

    const exportReq = buildModelExportRequest({
      modelId: 'mech_drone',
      modelDetail: mech,
      resolution: 'medium',
      selectedComponents: ['sensor_pod'],
      parameterValues: { wingSpan: 3.1, rotorCount: 8, gender: -0.9 },
      face: { ...DEFAULT_FACE_PARAMS, gender: -0.8 },
      body: { ...DEFAULT_BODY_PARAMS, height: 0.7 },
      extraValues: {},
      includeBody: true,
      includeEars: true,
      includeEyes: true,
      includeBrows: true,
      includeLashes: true,
      includeMtl: true,
      filename: 'anatomia-mech_drone.obj',
    });

    assert.equal(exportReq.modelId, 'mech_drone');
    assert.deepEqual(exportReq.components, ['chassis', 'thruster', 'sensor_pod']);
    assert.equal(exportReq.face, undefined);
    assert.equal(exportReq.body, undefined);
    assert.equal(exportReq.includeBody, undefined);
    assert.equal(exportReq.includeEars, undefined);
    assert.equal(exportReq.includeMtl, true);
    assert.equal(exportReq.values?.wingSpan, 3.1);
    assert.equal(exportReq.values?.rotorCount, 8);
    assert.equal('gender' in (exportReq.values || {}), false);

    const statsReq = buildExportStatsRequest({
      modelId: 'mech_drone',
      modelDetail: mech,
      resolution: 'low',
      selectedComponents: ['chassis'],
      parameterValues: { wingSpan: 2.0 },
      face: DEFAULT_FACE_PARAMS,
      body: DEFAULT_BODY_PARAMS,
      extraValues: {},
      includeBody: true,
      includeEars: true,
      includeEyes: true,
      includeBrows: true,
      includeLashes: true,
    });
    assert.equal(statsReq.modelId, 'mech_drone');
    assert.deepEqual(statsReq.components, ['chassis']);
    assert.equal(statsReq.includeBody, undefined);
    assert.equal(statsReq.includeEars, undefined);

    assert.equal(
      getDefaultExportFilename('mech_drone', mech, DEFAULT_FACE_PARAMS, false, false),
      'anatomia-mech_drone'
    );
  });

  it('respects exportMtl: false and preserves human export behavior', () => {
    const mechNoMtl = makeSyntheticMechModel({
      capabilities: { exportObj: true, exportMtl: false },
    });
    const noMtlReq = buildModelExportRequest({
      modelId: 'mech_drone',
      modelDetail: mechNoMtl,
      resolution: 'low',
      selectedComponents: ['chassis'],
      parameterValues: {},
      face: DEFAULT_FACE_PARAMS,
      body: DEFAULT_BODY_PARAMS,
      extraValues: {},
      includeBody: false,
      includeEars: false,
      includeEyes: false,
      includeBrows: false,
      includeLashes: false,
      includeMtl: true,
      filename: 'drone.obj',
    });
    assert.equal(noMtlReq.includeMtl, false);

    const human = makeSyntheticHumanModel();
    const humanReq = buildModelExportRequest({
      modelId: 'human',
      modelDetail: human,
      resolution: 'high',
      selectedComponents: [],
      parameterValues: { gender: -0.6, height: 0.3 },
      face: { ...DEFAULT_FACE_PARAMS, gender: -0.6 },
      body: { ...DEFAULT_BODY_PARAMS, height: 0.3 },
      extraValues: {},
      includeBody: true,
      includeEars: true,
      includeEyes: false,
      includeBrows: true,
      includeLashes: false,
      includeMtl: true,
      filename: 'human-full.obj',
    });
    assert.equal(humanReq.modelId, 'human');
    assert.equal(humanReq.includeBody, true);
    assert.equal(humanReq.includeEars, true);
    assert.equal(humanReq.includeEyes, false);
    assert.equal(humanReq.includeMtl, true);
    assert.ok(humanReq.face);
    assert.ok(humanReq.body);
  });

  it('renders ExportModal dynamically for human, non-human, and exportObj-disabled models', () => {
    const noop = () => {};
    const humanHtml = renderToStaticMarkup(
      React.createElement(ExportModal, {
        open: true,
        onClose: noop,
        selectedModelId: 'human',
        modelDetail: makeSyntheticHumanModel(),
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
    assert.match(humanHtml, /Human · v2\.0\.0/);
    assert.match(humanHtml, /Head Bust/);
    assert.match(humanHtml, /Full Character/);
    assert.match(humanHtml, /Ears \(Ear_Left, Ear_Right\)/);

    const mechHtml = renderToStaticMarkup(
      React.createElement(ExportModal, {
        open: true,
        onClose: noop,
        selectedModelId: 'mech_drone',
        modelDetail: makeSyntheticMechModel(),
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
    assert.match(mechHtml, /Recon Drone · v2\.1\.0/);
    assert.match(mechHtml, /Included components/);
    assert.match(mechHtml, /Main Chassis/);
    assert.match(mechHtml, /Rear Thrusters/);
    assert.match(mechHtml, /Sensor Pod/);
    assert.match(mechHtml, /anatomia-mech_drone/);
    assert.doesNotMatch(mechHtml, /Head Bust/);
    assert.doesNotMatch(mechHtml, /Ears \(Ear_Left, Ear_Right\)/);

    const disabledHtml = renderToStaticMarkup(
      React.createElement(ExportModal, {
        open: true,
        onClose: noop,
        selectedModelId: 'mech_drone',
        modelDetail: makeSyntheticMechModel({
          capabilities: { exportObj: false, exportMtl: false },
        }),
        face: DEFAULT_FACE_PARAMS,
        body: DEFAULT_BODY_PARAMS,
        extraValues: {},
        defaultResolution: 'medium',
        defaultIncludeBody: false,
        defaultIncludeEars: false,
        defaultIncludeEyes: false,
        defaultIncludeBrows: false,
        defaultIncludeLashes: false,
      })
    );
    assert.match(disabledHtml, /role="alert"/);
    assert.match(disabledHtml, /not supported/i);
    assert.match(disabledHtml, /type="submit"[^>]*disabled=""/);
  });
});

describe('ANAT-206: Client routing, cache isolation, and stale response protection', () => {
  it('routes generateModelMesh, stats, and exportObj to the selected model endpoint', async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, body });

      if (url.endsWith('/generate')) {
        return new Response(
          JSON.stringify({
            modelId: 'mech_drone',
            resolution: 'medium',
            vertexCount: 3,
            triangleCount: 1,
            groundY: -0.5,
            generationMs: 2.1,
            components: {
              chassis: {
                meshes: { hull: makeTrianglePayload() },
                metadata: { material: 'Alloy_Matte' },
                vertexCount: 3,
                triangleCount: 1,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/stats')) {
        return new Response(JSON.stringify({ vertices: 3, triangles: 1, approxMB: 0.01 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          filename: 'drone.obj',
          mtlFilename: null,
          objContent: '# Model: mech_drone\n',
          mtlContent: null,
          vertexCount: 3,
          triangleCount: 1,
          byteSize: 20,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    try {
      const decoded = await generateModelMesh({
        modelId: 'mech_drone',
        resolution: 'medium',
        components: ['chassis'],
        values: { wingSpan: 2.2 },
      });
      decoded.dispose();

      const stats = await estimateExportOnBackend({
        modelId: 'mech_drone',
        resolution: 'medium',
        components: ['chassis'],
        values: { wingSpan: 2.2 },
      });
      assert.equal(stats.vertices, 3);

      const exported = await exportObjOnBackend({
        modelId: 'mech_drone',
        resolution: 'medium',
        components: ['chassis'],
        values: { wingSpan: 2.2 },
        includeMtl: false,
        filename: 'drone.obj',
      });
      assert.equal(exported.filename, 'drone.obj');

      assert.equal(calls.length, 3);
      assert.equal(calls[0].url, '/api/models/mech_drone/generate');
      assert.deepEqual(calls[0].body, {
        resolution: 'medium',
        values: { wingSpan: 2.2 },
        components: ['chassis'],
      });
      assert.equal(calls[1].url, '/api/models/mech_drone/stats');
      assert.equal(calls[2].url, '/api/models/mech_drone/export/obj');
      assert.equal('face' in calls[2].body, false);
      assert.equal('body' in calls[2].body, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('produces isolated cache keys across models and guards against stale async responses', () => {
    const keyHuman = buildGenerationCacheKey({
      modelId: 'human',
      modelVersion: '2.0.0',
      resolution: 'medium',
      values: { scale: 1.0, width: 0.5 },
    });
    const keyHumanReordered = buildGenerationCacheKey({
      modelId: 'human',
      modelVersion: '2.0.0',
      resolution: 'medium',
      values: { width: 0.5, scale: 1.0 },
    });
    const keyMech = buildGenerationCacheKey({
      modelId: 'mech_drone',
      modelVersion: '2.0.0',
      resolution: 'medium',
      values: { scale: 1.0, width: 0.5 },
    });

    assert.equal(keyHuman, keyHumanReordered);
    assert.notEqual(keyHuman, keyMech);

    const guard = createAsyncRequestGuard();
    const tokenA = guard.begin('human');
    const tokenB = guard.begin('mech_drone');
    assert.equal(guard.isCurrent(tokenA, 'human'), false);
    assert.equal(guard.isCurrent(tokenB, 'mech_drone'), true);
    assert.equal(guard.isCurrent(tokenB, 'human'), false);

    // Viewport3D uses generic generateModelMesh, clears stale parts on model switch, and guards async responses
    const viewportSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/Viewport3D.tsx'),
      'utf8'
    );
    assert.match(viewportSrc, /generateModelMesh/);
    assert.doesNotMatch(viewportSrc, /generateCharacterMesh/);
    assert.match(viewportSrc, /clearRenderedParts\(\)/);
    assert.match(viewportSrc, /generationGuard\.isCurrent/);
  });
});
