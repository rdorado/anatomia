import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ControlDock, { type ControlDockProps } from '../../src/components/ControlDock';
import { isParameterVisible } from '../../src/components/SchemaParameterControl';
import {
  createAsyncRequestGuard,
  getCategoriesForMode,
  getModelModes,
  getVisibleParametersForCategory,
  initializeModelParameterValues,
  resolveModeAndCategoryForModel,
  validateParameterValue,
} from '../../src/workspaces/sculpt/modelParameters';
import {
  applySchemaToSculptCustomization,
  createDefaultAppearance,
  createInitialSculptSelectionState,
  getActiveSculptCustomization,
  pushSculptHistory,
  redoSculptHistory,
  selectSculptModel,
  setSculptParameterValue,
  undoSculptHistory,
  updateSculptCustomizationForModel,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';
import { DEFAULT_BODY_PARAMS, DEFAULT_FACE_PARAMS } from '../../src/types/faceParams';
import type { ModelDetail, ModelParameterValue, ParameterSchema } from '../../src/api/backendClient';

const MECHA_DETAIL: ModelDetail = {
  schemaVersion: '1.0',
  modelId: 'mecha_unit',
  modelVersion: '1.0.0',
  family: 'mecha',
  name: 'Mecha Unit MK-IV',
  label: 'Mecha Unit MK-IV',
  description: 'Synthetic mechanical model for testing all parameter types and custom modes.',
  status: 'published',
  available: true,
  origin: 'packaged',
  plugin: 'mecha.family',
  coordinateSystem: {
    units: 'studio_meters',
    upAxis: 'Y',
    forwardAxis: '+Z',
    rightAxis: '+X',
    handedness: 'right',
  },
  capabilities: {
    exportObj: true,
    fullBody: false,
    lipTint: false,
    presets: true,
    customPresets: true,
    randomization: true,
  },
  resolutions: ['low', 'medium', 'high'],
  modes: [
    { id: 'chassis', label: 'Chassis', component: 'frame', defaultCategory: 'armor' },
    { id: 'propulsion', label: 'Propulsion', component: 'thrusters', defaultCategory: 'jets' },
    { id: 'surface', label: 'Surface', defaultCategory: 'surface' },
  ],
  componentIds: ['frame', 'thrusters'],
  components: [
    {
      id: 'frame',
      label: 'Armor Frame',
      plugin: 'mecha.frame',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['chassis_mesh'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['chassis'],
    },
    {
      id: 'thrusters',
      label: 'Jet Thrusters',
      plugin: 'mecha.thrusters',
      optional: true,
      defaultEnabled: true,
      dependencies: ['frame'],
      meshes: ['thruster_mesh'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['propulsion'],
    },
  ],
  categories: [
    { id: 'armor', label: 'Armor', group: 'chassis', order: 0, component: 'frame' },
    { id: 'telemetry', label: 'Telemetry', group: 'chassis', order: 1, component: 'frame' },
    { id: 'jets', label: 'Jets', group: 'propulsion', order: 0, component: 'thrusters' },
  ],
  parameters: [
    {
      id: 'plate_thickness',
      type: 'float',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 0,
      label: 'Plate Thickness',
      default: 0.5,
      min: 0.1,
      max: 2.0,
      step: 0.05,
      leftLabel: 'Light',
      rightLabel: 'Heavy',
    },
    {
      id: 'vent_count',
      type: 'integer',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 1,
      label: 'Vent Count',
      default: 4,
      min: 1,
      max: 12,
      step: 1,
    },
    {
      id: 'reactive_shield',
      type: 'boolean',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 2,
      label: 'Reactive Shield',
      default: true,
    },
    {
      id: 'armor_class',
      type: 'enum',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 3,
      label: 'Armor Class',
      default: 'recon',
      options: [
        { value: 'recon', label: 'Recon' },
        { value: 'assault', label: 'Assault' },
        { value: 'siege', label: 'Siege' },
      ],
    },
    {
      id: 'alloy_grade',
      type: 'enum',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 4,
      label: 'Alloy Grade',
      default: 'titanium',
      options: [
        { value: 'titanium', label: 'Titanium' },
        { value: 'ceramic', label: 'Ceramic' },
        { value: 'carbon', label: 'Carbon' },
        { value: 'composite', label: 'Composite' },
      ],
    },
    {
      id: 'hull_color',
      type: 'color',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 5,
      label: 'Hull Accent',
      default: '#4a90e2',
    },
    {
      id: 'center_offset',
      type: 'vector',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 6,
      label: 'Center Offset',
      default: [0, 0.5, 0, 1],
      min: -2,
      max: 2,
      step: 0.1,
      vectorSize: 4,
    },
    {
      id: 'callsign',
      type: 'string',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 7,
      label: 'Unit Callsign',
      default: 'MK-04',
    },
    {
      id: 'shield_output',
      type: 'float',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 8,
      label: 'Shield Output',
      default: 0.8,
      min: 0,
      max: 1,
      step: 0.05,
      visibleWhen: {
        reactive_shield: true,
        armor_class: ['assault', 'siege'],
      },
    },
    {
      id: 'heavy_bracing',
      type: 'boolean',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 9,
      label: 'Heavy Bracing',
      default: false,
      visibleWhen: {
        plate_thickness: { min: 1.0 },
      },
    },
    {
      id: 'orphan_param',
      type: 'float',
      scope: 'component',
      group: 'chassis',
      component: 'removed_turret',
      affectsComponents: ['removed_turret'],
      category: 'armor',
      order: 10,
      label: 'Orphan Turret Scale',
      default: 1.0,
      min: 0,
      max: 2,
    },
    {
      id: 'radar_range',
      type: 'float',
      scope: 'component',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'telemetry',
      order: 0,
      label: 'Radar Range',
      default: 0.6,
      min: 0,
      max: 1,
    },
    {
      id: 'nozzle_span',
      type: 'vector',
      scope: 'component',
      group: 'propulsion',
      component: 'thrusters',
      affectsComponents: ['thrusters'],
      category: 'jets',
      order: 0,
      label: 'Nozzle Span',
      default: [0.3, 0.4],
      min: 0,
      max: 1,
      vectorSize: 2,
    },
  ],
  presets: [
    {
      id: 'mecha_scout',
      name: 'Scout Config',
      subtitle: 'Lightweight recon profile',
      face: { ...DEFAULT_FACE_PARAMS },
      body: { ...DEFAULT_BODY_PARAMS },
      values: { plate_thickness: 0.25, armor_class: 'recon', vent_count: 2 },
    },
  ],
  materials: {
    finishes: [{ id: 'clay', label: 'Matte Alloy', swatch: '#8b929e' }],
    skinTones: [],
    irisColors: [],
    hairColors: [],
    lipColors: [],
  },
};

const AVIAN_DETAIL: ModelDetail = {
  schemaVersion: '1.0',
  modelId: 'avian_creature',
  modelVersion: '0.9.0',
  family: 'creature',
  name: 'Avian Creature',
  label: 'Avian Creature',
  description: 'Synthetic creature model omitting explicit modes to test derivation.',
  status: 'published',
  available: true,
  origin: 'user',
  plugin: 'creature.avian',
  coordinateSystem: {
    units: 'studio_meters',
    upAxis: 'Y',
    forwardAxis: '+Z',
    rightAxis: '+X',
    handedness: 'right',
  },
  capabilities: {
    exportObj: true,
    presets: false,
    randomization: false,
  },
  resolutions: ['low', 'high'],
  modes: [],
  componentIds: ['wings'],
  components: [
    {
      id: 'wings',
      label: 'Wing Pair',
      plugin: 'creature.wings',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['wing_mesh'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['anatomy'],
    },
  ],
  categories: [{ id: 'feathers', label: 'Feathers', group: 'anatomy', order: 0, component: 'wings' }],
  parameters: [
    {
      id: 'wingspan',
      type: 'float',
      scope: 'component',
      group: 'anatomy',
      component: 'wings',
      affectsComponents: ['wings'],
      category: 'feathers',
      order: 0,
      label: 'Wingspan',
      default: 1.4,
      min: 0.5,
      max: 3.0,
      step: 0.1,
    },
  ],
  presets: [],
  materials: {
    finishes: [],
    skinTones: [],
    irisColors: [],
    hairColors: [],
    lipColors: [],
  },
};

const SYNTHETIC_HUMAN_DETAIL: ModelDetail = {
  schemaVersion: '1.0',
  modelId: 'human',
  modelVersion: '1.0.0',
  family: 'human',
  name: 'Human Figure',
  label: 'Human Figure',
  description: 'Human sculpt schema subset for regression verification.',
  status: 'published',
  available: true,
  origin: 'packaged',
  plugin: 'human.family',
  coordinateSystem: {
    units: 'studio_meters',
    upAxis: 'Y',
    forwardAxis: '+Z',
    rightAxis: '+X',
    handedness: 'right',
  },
  capabilities: { fullBody: true, lipTint: true, presets: true },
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
      plugin: 'human.head',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['head'],
      capabilities: { lipTint: true, eyes: true, ears: true, brows: true, lashes: true },
      attachments: [],
      parameterGroups: ['face'],
    },
    {
      id: 'body',
      label: 'Body',
      plugin: 'human.body',
      optional: true,
      defaultEnabled: false,
      dependencies: ['head'],
      meshes: ['body'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['body'],
    },
  ],
  categories: [
    { id: 'identity', label: 'Identity', group: 'face', order: 0, component: 'head' },
    { id: 'mouth', label: 'Mouth', group: 'face', order: 1, component: 'head' },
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
      label: 'Gender Expression',
      default: DEFAULT_FACE_PARAMS.gender,
      min: -1,
      max: 1,
      step: 0.01,
    },
    {
      id: 'mouthWidth',
      type: 'float',
      scope: 'component',
      group: 'face',
      component: 'head',
      affectsComponents: ['head'],
      category: 'mouth',
      order: 0,
      label: 'Mouth Width',
      default: DEFAULT_FACE_PARAMS.mouthWidth,
      min: -1,
      max: 1,
      step: 0.01,
    },
    {
      id: 'height',
      type: 'float',
      scope: 'component',
      group: 'body',
      component: 'body',
      affectsComponents: ['body'],
      category: 'build',
      order: 0,
      label: 'Height',
      default: DEFAULT_BODY_PARAMS.height,
      min: -1,
      max: 1,
      step: 0.01,
    },
  ],
  presets: [
    {
      id: 'human_default',
      name: 'Studio Neutral',
      subtitle: 'Balanced human proportions',
      face: { ...DEFAULT_FACE_PARAMS },
      body: { ...DEFAULT_BODY_PARAMS },
    },
  ],
  materials: {
    finishes: [],
    skinTones: [],
    irisColors: [],
    hairColors: [],
    lipColors: [],
  },
};

function makeDockProps(overrides: Partial<ControlDockProps> = {}): ControlDockProps {
  return {
    open: true,
    onToggleOpen: () => {},
    modelDetail: MECHA_DETAIL,
    selectedModelId: MECHA_DETAIL.modelId,
    sculptMode: 'chassis',
    onSelectMode: () => {},
    activeCategory: 'armor',
    onSelectCategory: () => {},
    face: { ...DEFAULT_FACE_PARAMS },
    body: { ...DEFAULT_BODY_PARAMS },
    extraValues: {},
    parameterValues: initializeModelParameterValues(MECHA_DETAIL),
    onChangeFaceParam: () => {},
    onChangeBodyParam: () => {},
    onChangeExtraParam: () => {},
    onChangeParam: () => {},
    onCommitCharacter: () => {},
    onResetCategory: () => {},
    onResetAll: () => {},
    onRandomize: () => {},
    onUndo: () => {},
    canUndo: false,
    appearance: createDefaultAppearance(),
    onChangeAppearance: () => {},
    resolution: 'medium',
    onChangeResolution: () => {},
    customPresets: [],
    onSavePreset: () => {},
    onDeletePreset: () => {},
    meshStats: null,
    ...overrides,
  };
}

describe('ANAT-205 dynamic schema loading, mode & category resolution', () => {
  it('resolves arbitrary custom modes and categories without human-specific filtering', () => {
    const mechaModes = getModelModes(MECHA_DETAIL, false);
    assert.deepEqual(
      mechaModes.map((m) => m.id),
      ['chassis', 'propulsion', 'surface']
    );

    const chassisCats = getCategoriesForMode(MECHA_DETAIL, 'chassis', false);
    assert.deepEqual(
      chassisCats.map((c) => c.id),
      ['armor', 'telemetry']
    );

    const resolved = resolveModeAndCategoryForModel(MECHA_DETAIL, 'face', 'identity');
    assert.deepEqual(resolved, { sculptMode: 'chassis', activeCategory: 'armor' });
  });

  it('derives modes from category groups when a model omits explicit modes', () => {
    const derivedModes = getModelModes(AVIAN_DETAIL, false);
    assert.deepEqual(
      derivedModes.map((m) => m.id),
      ['anatomy', 'surface']
    );
    const resolved = resolveModeAndCategoryForModel(AVIAN_DETAIL, 'face', 'identity');
    assert.deepEqual(resolved, { sculptMode: 'anatomy', activeCategory: 'feathers' });
  });
});

describe('ANAT-205 dynamic ControlDock rendering for all 7 parameter types', () => {
  it('renders float, integer, boolean, enum (segmented & select), color, vector (4D), and string controls', () => {
    const html = renderToStaticMarkup(React.createElement(ControlDock, makeDockProps()));

    // Custom mode tabs and category tabs rendered dynamically
    assert.match(html, />Chassis</);
    assert.match(html, />Propulsion</);
    assert.match(html, />Armor</);
    assert.match(html, />Telemetry</);

    // All 7 declared parameter types rendered
    assert.match(html, /Plate Thickness/); // float slider
    assert.match(html, /Vent Count/); // integer slider
    assert.match(html, /Reactive Shield/); // boolean switch
    assert.match(html, /role="switch"/);
    assert.match(html, /Armor Class/); // enum <= 3 segmented buttons
    assert.match(html, />Recon</);
    assert.match(html, />Assault</);
    assert.match(html, /Alloy Grade/); // enum > 3 select dropdown
    assert.match(html, /<select[^>]*id="param-alloy_grade"/);
    assert.match(html, /Hull Accent/); // color picker
    assert.match(html, /type="color"/);
    assert.match(html, /Center Offset/); // vector (vectorSize = 4 -> X, Y, Z, W)
    assert.match(html, /aria-label="Center Offset X"/);
    assert.match(html, /aria-label="Center Offset W"/);
    assert.match(html, /Unit Callsign/); // string text input
    assert.match(html, /value="MK-04"/);

    // Model presets rendered, and human-specific UI does NOT leak
    assert.match(html, /Scout Config/);
    assert.doesNotMatch(html, />Gender</);
    assert.doesNotMatch(html, /Lip color/);
    assert.doesNotMatch(html, /Studio Neutral/);
    // Orphaned component parameter is filtered out
    assert.doesNotMatch(html, /Orphan Turret Scale/);
  });

  it('switches categories and modes dynamically without showing parameters from other categories', () => {
    const telemetryHtml = renderToStaticMarkup(
      React.createElement(ControlDock, makeDockProps({ activeCategory: 'telemetry' }))
    );
    assert.match(telemetryHtml, /Radar Range/);
    assert.doesNotMatch(telemetryHtml, /Plate Thickness/);

    const jetsHtml = renderToStaticMarkup(
      React.createElement(
        ControlDock,
        makeDockProps({ sculptMode: 'propulsion', activeCategory: 'jets' })
      )
    );
    assert.match(jetsHtml, /Nozzle Span/);
    assert.match(jetsHtml, /aria-label="Nozzle Span X"/);
    assert.match(jetsHtml, /aria-label="Nozzle Span Y"/);
    assert.doesNotMatch(jetsHtml, /aria-label="Nozzle Span Z"/);
  });

  it('preserves existing human Sculpt UI controls, Gender quick-picker, presets, and mouth lip tint', () => {
    const identityHtml = renderToStaticMarkup(
      React.createElement(
        ControlDock,
        makeDockProps({
          modelDetail: SYNTHETIC_HUMAN_DETAIL,
          selectedModelId: 'human',
          sculptMode: 'face',
          activeCategory: 'identity',
          parameterValues: initializeModelParameterValues(SYNTHETIC_HUMAN_DETAIL),
        })
      )
    );
    assert.match(identityHtml, />Gender</);
    assert.match(identityHtml, /Studio Neutral/);
    assert.match(identityHtml, /Gender Expression/);

    const mouthHtml = renderToStaticMarkup(
      React.createElement(
        ControlDock,
        makeDockProps({
          modelDetail: SYNTHETIC_HUMAN_DETAIL,
          selectedModelId: 'human',
          sculptMode: 'face',
          activeCategory: 'mouth',
          parameterValues: initializeModelParameterValues(SYNTHETIC_HUMAN_DETAIL),
        })
      )
    );
    assert.match(mouthHtml, /Mouth Width/);
    assert.match(mouthHtml, /Lip color/);
    assert.match(mouthHtml, /Lip tint/);
  });
});

describe('ANAT-205 parameter validation & conditional visibility', () => {
  it('validates and clamps all 7 parameter types safely', () => {
    const byId = Object.fromEntries(MECHA_DETAIL.parameters.map((p) => [p.id, p]));

    assert.equal(validateParameterValue(byId.plate_thickness, 99), 2.0);
    assert.equal(validateParameterValue(byId.plate_thickness, -5), 0.1);
    assert.equal(validateParameterValue(byId.plate_thickness, Number.NaN), 0.5);

    assert.equal(validateParameterValue(byId.vent_count, 7.6), 8);
    assert.equal(validateParameterValue(byId.vent_count, 999), 12);

    assert.equal(validateParameterValue(byId.reactive_shield, false), false);
    assert.equal(validateParameterValue(byId.reactive_shield, 'invalid'), true);

    assert.equal(validateParameterValue(byId.armor_class, 'siege'), 'siege');
    assert.equal(validateParameterValue(byId.armor_class, 'unknown_class'), 'recon');

    assert.equal(validateParameterValue(byId.hull_color, '#ff00aa'), '#ff00aa');
    assert.equal(validateParameterValue(byId.hull_color, 'not-a-color'), '#4a90e2');

    assert.deepEqual(validateParameterValue(byId.center_offset, [5, -5]), [2, -2, 0, 1]);
    assert.equal(validateParameterValue(byId.callsign, 'VANGUARD-9'), 'VANGUARD-9');
    assert.equal(validateParameterValue(byId.callsign, 12345), 'MK-04');
  });

  it('evaluates scalar, array, and operator visibility rules dynamically', () => {
    const shieldDef = MECHA_DETAIL.parameters.find((p) => p.id === 'shield_output')!;
    const bracingDef = MECHA_DETAIL.parameters.find((p) => p.id === 'heavy_bracing')!;

    // Default armor_class is 'recon' -> shield_output hidden
    const defaultVals = initializeModelParameterValues(MECHA_DETAIL);
    assert.equal(isParameterVisible(shieldDef, defaultVals), false);
    assert.equal(isParameterVisible(bracingDef, defaultVals), false);

    // Switching armor_class to 'assault' and plate_thickness to 1.2 reveals both
    const activeVals: Record<string, ModelParameterValue> = {
      ...defaultVals,
      armor_class: 'assault',
      plate_thickness: 1.2,
    };
    assert.equal(isParameterVisible(shieldDef, activeVals), true);
    assert.equal(isParameterVisible(bracingDef, activeVals), true);

    // Turning reactive_shield off hides shield_output again
    assert.equal(
      isParameterVisible(shieldDef, { ...activeVals, reactive_shield: false }),
      false
    );

    // Operator rules: equals, not, in, max
    const opParam: ParameterSchema = {
      id: 'op_test',
      type: 'float',
      scope: 'global',
      group: 'chassis',
      component: 'frame',
      affectsComponents: ['frame'],
      category: 'armor',
      order: 20,
      label: 'Op Test',
      default: 0,
      visibleWhen: {
        armor_class: { not: 'recon', in: ['assault', 'siege'] },
        vent_count: { min: 2, max: 6 },
      },
    };
    assert.equal(isParameterVisible(opParam, { armor_class: 'assault', vent_count: 4 }), true);
    assert.equal(isParameterVisible(opParam, { armor_class: 'recon', vent_count: 4 }), false);
    assert.equal(isParameterVisible(opParam, { armor_class: 'assault', vent_count: 9 }), false);

    // Component association & visibility inside getVisibleParametersForCategory
    const visibleDefault = getVisibleParametersForCategory(
      MECHA_DETAIL.parameters,
      'chassis',
      'armor',
      defaultVals,
      MECHA_DETAIL
    ).map((p) => p.id);
    assert.ok(!visibleDefault.includes('shield_output'));
    assert.ok(!visibleDefault.includes('heavy_bracing'));
    assert.ok(!visibleDefault.includes('orphan_param'));

    const visibleExpanded = getVisibleParametersForCategory(
      MECHA_DETAIL.parameters,
      'chassis',
      'armor',
      activeVals,
      MECHA_DETAIL
    ).map((p) => p.id);
    assert.ok(visibleExpanded.includes('shield_output'));
    assert.ok(visibleExpanded.includes('heavy_bracing'));
  });
});

describe('ANAT-205 per-model state preservation, zero leakage & undo/redo isolation', () => {
  const CATALOG: ModelCatalogState = {
    loaded: true,
    errors: [],
    models: [
      {
        schemaVersion: '1.0',
        modelId: 'human',
        name: 'Human Figure',
        label: 'Human Figure',
        description: 'Human sculpt model',
        modelVersion: '1.0.0',
        family: 'human',
        plugin: 'human.family',
        status: 'published',
        available: true,
        coordinateSystem: SYNTHETIC_HUMAN_DETAIL.coordinateSystem,
        capabilities: SYNTHETIC_HUMAN_DETAIL.capabilities,
        resolutions: ['low', 'medium', 'high'],
        modes: SYNTHETIC_HUMAN_DETAIL.modes,
        componentIds: ['head', 'body'],
      },
      {
        schemaVersion: '1.0',
        modelId: 'mecha_unit',
        name: 'Mecha Unit MK-IV',
        label: 'Mecha Unit MK-IV',
        description: 'Mecha unit model',
        modelVersion: '1.0.0',
        family: 'mecha',
        plugin: 'mecha.family',
        status: 'published',
        available: true,
        coordinateSystem: MECHA_DETAIL.coordinateSystem,
        capabilities: MECHA_DETAIL.capabilities,
        resolutions: ['low', 'medium', 'high'],
        modes: MECHA_DETAIL.modes,
        componentIds: ['frame', 'thrusters'],
      },
      {
        schemaVersion: '1.0',
        modelId: 'avian_creature',
        name: 'Avian Creature',
        label: 'Avian Creature',
        description: 'Avian creature model',
        modelVersion: '0.9.0',
        family: 'creature',
        plugin: 'creature.avian',
        status: 'published',
        available: true,
        coordinateSystem: AVIAN_DETAIL.coordinateSystem,
        capabilities: AVIAN_DETAIL.capabilities,
        resolutions: ['low', 'high'],
        modes: AVIAN_DETAIL.modes,
        componentIds: ['wings'],
      },
    ],
  };

  it('isolates parameter values across models with zero parameter leakage and restores state on switch', () => {
    let state = createInitialSculptSelectionState('human');

    // Initial human schema application preserves face/body references (no redundant regeneration)
    const initialHumanCust = getActiveSculptCustomization(state);
    state = updateSculptCustomizationForModel(state, 'human', (curr) =>
      applySchemaToSculptCustomization(curr, SYNTHETIC_HUMAN_DETAIL)
    );
    const initializedHumanCust = getActiveSculptCustomization(state);
    assert.strictEqual(initializedHumanCust.face, initialHumanCust.face);
    assert.strictEqual(initializedHumanCust.body, initialHumanCust.body);
    assert.strictEqual(initializedHumanCust.extraValues, initialHumanCust.extraValues);

    // Edit human gender
    const genderDef = SYNTHETIC_HUMAN_DETAIL.parameters.find((p) => p.id === 'gender')!;
    state = updateSculptCustomizationForModel(state, 'human', (curr) =>
      setSculptParameterValue(curr, genderDef, 0.75, SYNTHETIC_HUMAN_DETAIL)
    );
    assert.equal(getActiveSculptCustomization(state).values.gender, 0.75);
    assert.equal(getActiveSculptCustomization(state).face.gender, 0.75);

    // Switch to mecha_unit and apply its schema
    state = selectSculptModel(state, 'mecha_unit', CATALOG);
    state = updateSculptCustomizationForModel(state, 'mecha_unit', (curr) =>
      applySchemaToSculptCustomization(curr, MECHA_DETAIL)
    );
    const mechaCust = getActiveSculptCustomization(state);
    assert.equal(mechaCust.sculptMode, 'chassis');
    assert.equal(mechaCust.activeCategory, 'armor');
    assert.equal('gender' in mechaCust.values, false);
    assert.equal('height' in mechaCust.values, false);
    assert.equal(mechaCust.values.plate_thickness, 0.5);

    // Edit mecha parameters
    const plateDef = MECHA_DETAIL.parameters.find((p) => p.id === 'plate_thickness')!;
    const callsignDef = MECHA_DETAIL.parameters.find((p) => p.id === 'callsign')!;
    state = updateSculptCustomizationForModel(state, 'mecha_unit', (curr) =>
      setSculptParameterValue(
        setSculptParameterValue(curr, plateDef, 1.4, MECHA_DETAIL),
        callsignDef,
        'TITAN-7',
        MECHA_DETAIL
      )
    );

    // Switch to avian_creature and verify neither human nor mecha params leak
    state = selectSculptModel(state, 'avian_creature', CATALOG);
    state = updateSculptCustomizationForModel(state, 'avian_creature', (curr) =>
      applySchemaToSculptCustomization(curr, AVIAN_DETAIL)
    );
    const avianCust = getActiveSculptCustomization(state);
    assert.deepEqual(Object.keys(avianCust.values), ['wingspan']);
    assert.equal(avianCust.values.wingspan, 1.4);

    // Return to mecha_unit and human -> prior customizations intact
    state = selectSculptModel(state, 'mecha_unit', CATALOG);
    assert.equal(getActiveSculptCustomization(state).values.plate_thickness, 1.4);
    assert.equal(getActiveSculptCustomization(state).values.callsign, 'TITAN-7');

    state = selectSculptModel(state, 'human', CATALOG);
    assert.equal(getActiveSculptCustomization(state).values.gender, 0.75);
    assert.equal(getActiveSculptCustomization(state).face.gender, 0.75);
  });

  it('maintains independent undo/redo stacks per model including deep-cloned vectors', () => {
    let state = createInitialSculptSelectionState('human');
    state = updateSculptCustomizationForModel(state, 'human', (curr) =>
      applySchemaToSculptCustomization(curr, SYNTHETIC_HUMAN_DETAIL)
    );

    // Switch to mecha_unit and edit vector parameter with history snapshot
    state = selectSculptModel(state, 'mecha_unit', CATALOG);
    state = updateSculptCustomizationForModel(state, 'mecha_unit', (curr) =>
      applySchemaToSculptCustomization(curr, MECHA_DETAIL)
    );
    const offsetDef = MECHA_DETAIL.parameters.find((p) => p.id === 'center_offset')!;
    state = updateSculptCustomizationForModel(state, 'mecha_unit', (curr) => {
      const withSnap = pushSculptHistory(curr, {
        face: curr.face,
        body: curr.body,
        extra: curr.extraValues,
        values: curr.values,
      });
      return setSculptParameterValue(withSnap, offsetDef, [1.5, -0.5, 0.2, 0.8], MECHA_DETAIL);
    });
    assert.deepEqual(getActiveSculptCustomization(state).values.center_offset, [1.5, -0.5, 0.2, 0.8]);

    // Switch to human, edit & undo human -> mecha history remains untouched
    state = selectSculptModel(state, 'human', CATALOG);
    const genderDef = SYNTHETIC_HUMAN_DETAIL.parameters.find((p) => p.id === 'gender')!;
    state = updateSculptCustomizationForModel(state, 'human', (curr) => {
      const withSnap = pushSculptHistory(curr, {
        face: curr.face,
        body: curr.body,
        extra: curr.extraValues,
        values: curr.values,
      });
      return setSculptParameterValue(withSnap, genderDef, -0.6, SYNTHETIC_HUMAN_DETAIL);
    });
    state = updateSculptCustomizationForModel(state, 'human', undoSculptHistory);
    assert.equal(getActiveSculptCustomization(state).values.gender, DEFAULT_FACE_PARAMS.gender);

    // Switch back to mecha_unit -> undo & redo work cleanly on vector values
    state = selectSculptModel(state, 'mecha_unit', CATALOG);
    assert.deepEqual(getActiveSculptCustomization(state).values.center_offset, [1.5, -0.5, 0.2, 0.8]);

    state = updateSculptCustomizationForModel(state, 'mecha_unit', undoSculptHistory);
    assert.deepEqual(getActiveSculptCustomization(state).values.center_offset, [0, 0.5, 0, 1]);

    state = updateSculptCustomizationForModel(state, 'mecha_unit', redoSculptHistory);
    assert.deepEqual(getActiveSculptCustomization(state).values.center_offset, [1.5, -0.5, 0.2, 0.8]);
  });
});

describe('ANAT-205 loading, error, and stale async response handling', () => {
  it('renders accessible loading and error states for non-human models without human fallback sliders', () => {
    const loadingHtml = renderToStaticMarkup(
      React.createElement(
        ControlDock,
        makeDockProps({
          modelDetail: null,
          selectedModelId: 'mecha_unit',
          schemaLoading: true,
          schemaError: null,
          parameterValues: {},
        })
      )
    );
    assert.match(loadingHtml, /role="status"/);
    assert.match(loadingHtml, /aria-busy="true"/);
    assert.match(loadingHtml, /Loading parameter controls/);
    assert.doesNotMatch(loadingHtml, />Gender</);
    assert.doesNotMatch(loadingHtml, /Face Width/);

    const errorHtml = renderToStaticMarkup(
      React.createElement(
        ControlDock,
        makeDockProps({
          modelDetail: null,
          selectedModelId: 'mecha_unit',
          schemaLoading: false,
          schemaError: 'Model schema endpoint returned 503',
          parameterValues: {},
        })
      )
    );
    assert.match(errorHtml, /role="alert"/);
    assert.match(errorHtml, /Model schema endpoint returned 503/);
    assert.doesNotMatch(errorHtml, />Gender</);
    assert.doesNotMatch(errorHtml, /Face Width/);
  });

  it('prevents stale async schema responses from overwriting a newer model selection', async () => {
    const guard = createAsyncRequestGuard();
    let activeSchemaError: string | null = null;
    let activeLoading = false;
    const loadedCache: Record<string, ModelDetail> = {};

    let resolveMecha!: (detail: ModelDetail) => void;
    let rejectMecha!: (err: Error) => void;
    const slowMechaPromise = new Promise<ModelDetail>((res, rej) => {
      resolveMecha = res;
      rejectMecha = rej;
    });
    let resolveAvian!: (detail: ModelDetail) => void;
    const fastAvianPromise = new Promise<ModelDetail>((res) => {
      resolveAvian = res;
    });

    // User selects mecha_unit (request 1)
    const token1 = guard.begin('mecha_unit');
    activeLoading = true;
    const req1 = slowMechaPromise
      .then((detail) => {
        loadedCache.mecha_unit = detail;
        if (guard.isCurrent(token1, 'mecha_unit')) {
          activeLoading = false;
          activeSchemaError = null;
        }
      })
      .catch((err: Error) => {
        if (guard.isCurrent(token1, 'mecha_unit')) {
          activeLoading = false;
          activeSchemaError = err.message;
        }
      });

    // Before mecha_unit settles, user switches to avian_creature (request 2)
    const token2 = guard.begin('avian_creature');
    activeLoading = true;
    const req2 = fastAvianPromise.then((detail) => {
      loadedCache.avian_creature = detail;
      if (guard.isCurrent(token2, 'avian_creature')) {
        activeLoading = false;
        activeSchemaError = null;
      }
    });

    // avian_creature finishes first
    resolveAvian(AVIAN_DETAIL);
    await req2;
    assert.equal(activeLoading, false);
    assert.equal(activeSchemaError, null);
    assert.equal(loadedCache.avian_creature.modelId, 'avian_creature');

    // Now stale mecha_unit fails late -> MUST NOT overwrite active avian_creature state
    assert.equal(guard.isCurrent(token1, 'mecha_unit'), false);
    assert.equal(guard.isCurrent(token2, 'avian_creature'), true);
    void resolveMecha;
    rejectMecha(new Error('Stale mecha timeout'));
    await req1;

    assert.equal(activeLoading, false);
    assert.equal(activeSchemaError, null);
  });
});
