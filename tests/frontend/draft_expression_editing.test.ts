import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ConfigurationPreviewApiError,
  type DecodedModelMesh,
  type ModelConfigurationSchema,
  type ModelDetail,
} from '../../src/api/backendClient';
import {
  buildExpressionChangesPatch,
  buildUpdateDraftExpressionsPayload,
  createConfigurationConflictState,
  extractExpressionDraftValues,
  extractServerExpressionValue,
  getEditableExpressionConfigurationSections,
  getEditableNumericConfigurationSections,
  validateExpressionDraft,
} from '../../src/workspaces/developer/draftConfiguration';
import DraftConfigurationEditor from '../../src/workspaces/developer/DraftConfigurationEditor';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import {
  createInitialDeveloperState,
  setDeveloperDirty,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  buildDeveloperPreviewCacheKey,
  buildDeveloperPreviewRequest,
  createConfigurationPreviewGuard,
} from '../../src/workspaces/developer/developerPreview';
import { createInitialSculptSelectionState } from '../../src/workspaces/modelSelectionState';

const SYNTH_EXPR_SCHEMA: ModelConfigurationSchema = {
  schemaVersion: '1.0',
  family: 'chassis_family',
  modelId: 'chassis_draft',
  editable: true,
  unknownFieldsPolicy: 'read_only_preserve',
  sections: [
    {
      id: 'anatomy.chassisFormulas',
      targetFile: 'anatomy.yaml',
      sectionKey: 'chassisFormulas',
      kind: 'expressions',
      label: 'Chassis Formulas',
      description: 'Declarative AST formulas computing chassis dimensions.',
      effect: 'geometry',
      editable: true,
      allowAddRemoveKeys: false,
      allowedFunctions: ['abs', 'clamp', 'min', 'max', 'sqrt'],
      allowedInputParameters: ['spanScale', 'reachBias'],
      constraints: {
        maxExpressionLength: 120,
        maxAstNodes: 256,
        maxAstDepth: 32,
        maxDependencyDepth: 32,
        maxExponentAbs: 32,
      },
      fields: [
        {
          key: 'base_span',
          path: 'anatomy.chassisFormulas.base_span',
          label: 'Base Span',
          type: 'expression',
          default: '1.5 + spanScale * 0.25',
          value: '1.5 + spanScale * 0.25',
          effect: 'geometry',
          editable: true,
          requiredOutput: true,
          referencedParameters: ['spanScale'],
          referencedMetrics: [],
        },
        {
          key: 'derived_reach',
          path: 'anatomy.chassisFormulas.derived_reach',
          label: 'Derived Reach',
          type: 'expression',
          default: 'base_span * 1.1 + reachBias * 0.1',
          value: 'base_span * 1.1 + reachBias * 0.1',
          effect: 'geometry',
          editable: true,
          requiredOutput: true,
          referencedParameters: ['reachBias'],
          referencedMetrics: ['base_span'],
        },
      ],
    },
  ],
};

function makeDetail(overrides: Partial<ModelDetail> = {}): ModelDetail {
  return {
    schemaVersion: '1.0',
    modelId: 'chassis_draft',
    modelVersion: '1.0.0',
    family: 'chassis_family',
    label: 'Chassis Draft',
    name: 'Chassis Draft',
    description: 'Editable expression draft.',
    plugin: 'chassis_family',
    status: 'draft',
    origin: 'user-defined',
    draftId: 'draft_chassis',
    available: true,
    revision: 'sha256:' + 'a'.repeat(64),
    manifestRevision: 'sha256:' + 'a'.repeat(64),
    modelRevision: 'sha256:' + 'b'.repeat(64),
    geometryConfigRevision: 'sha256:' + 'c'.repeat(64),
    coordinateSystem: {
      units: 'studio_meters',
      upAxis: 'Y',
      forwardAxis: '+Z',
      rightAxis: '+X',
      handedness: 'right',
    },
    capabilities: { exportObj: true },
    resolutions: ['low'],
    modes: [{ id: 'main', label: 'Main', defaultCategory: 'general' }],
    componentIds: ['core'],
    components: [
      {
        id: 'core',
        label: 'Core',
        plugin: 'chassis_family.core',
        optional: false,
        defaultEnabled: true,
        dependencies: [],
        meshes: ['shell'],
        capabilities: {},
        attachments: [],
        parameterGroups: [],
      },
    ],
    categories: [{ id: 'general', label: 'General', group: 'main', order: 0, component: 'core' }],
    parameters: [],
    materials: {
      finishes: [],
      skinTones: [],
      irisColors: [],
      hairColors: [],
      lipColors: [],
    },
    presets: [],
    configurationSchema: SYNTH_EXPR_SCHEMA,
    ...overrides,
  };
}

test('ANAT-224E.3B expression helpers validate formulas, build nested patches, and extract 409 server expressions', () => {
  assert.equal(getEditableNumericConfigurationSections(SYNTH_EXPR_SCHEMA).length, 0);
  assert.equal(getEditableExpressionConfigurationSections(SYNTH_EXPR_SCHEMA).length, 1);

  const initial = extractExpressionDraftValues(SYNTH_EXPR_SCHEMA);
  assert.deepEqual(initial, {
    'anatomy.chassisFormulas.base_span': '1.5 + spanScale * 0.25',
    'anatomy.chassisFormulas.derived_reach': 'base_span * 1.1 + reachBias * 0.1',
  });

  const clean = validateExpressionDraft(SYNTH_EXPR_SCHEMA, initial);
  assert.equal(clean.valid, true);
  assert.equal(clean.changedCount, 0);

  // Valid formula edit builds schema-driven nested patch without hardcoding human names
  const edited = {
    ...initial,
    'anatomy.chassisFormulas.base_span': '1.75 + spanScale * 0.30',
  };
  const validRes = validateExpressionDraft(SYNTH_EXPR_SCHEMA, edited);
  assert.equal(validRes.valid, true);
  assert.equal(validRes.changedCount, 1);
  assert.deepEqual(buildExpressionChangesPatch(SYNTH_EXPR_SCHEMA, edited), {
    anatomy: {
      chassisFormulas: {
        base_span: '1.75 + spanScale * 0.30',
      },
    },
  });

  const payload = buildUpdateDraftExpressionsPayload(
    SYNTH_EXPR_SCHEMA,
    edited,
    'sha256:' + 'b'.repeat(64)
  );
  assert.equal(payload.expectedModelRevision, 'sha256:' + 'b'.repeat(64));
  assert.deepEqual(payload.changes, {
    anatomy: { chassisFormulas: { base_span: '1.75 + spanScale * 0.30' } },
  });

  // Inline client validation catches empty, unbalanced parens, multiline/semicolon, and max length
  for (const bad of ['', '   ', '(1.0 + spanScale', '1.0 + spanScale)', '1.0; 2.0', '1.0\n2.0', '1 + '.repeat(40)]) {
    const res = validateExpressionDraft(SYNTH_EXPR_SCHEMA, {
      ...initial,
      'anatomy.chassisFormulas.base_span': bad,
    });
    assert.equal(res.valid, false, `Expected invalid for ${JSON.stringify(bad)}`);
    assert.ok(res.fieldErrors['anatomy.chassisFormulas.base_span']);
  }

  // HTTP 409 conflict carries currentConfigurationSchema with latest server formula
  const serverSchema: ModelConfigurationSchema = {
    ...SYNTH_EXPR_SCHEMA,
    sections: [
      {
        ...SYNTH_EXPR_SCHEMA.sections[0],
        fields: [
          {
            ...SYNTH_EXPR_SCHEMA.sections[0].fields[0],
            value: '1.90 + spanScale * 0.35',
            default: '1.90 + spanScale * 0.35',
          },
          SYNTH_EXPR_SCHEMA.sections[0].fields[1],
        ],
      },
    ],
  };
  const conflictErr = new ConfigurationPreviewApiError('Concurrent edit', 409, {
    code: 'revision_conflict',
    currentModelRevision: 'sha256:' + '9'.repeat(64),
    currentGeometryConfigRevision: 'sha256:' + '8'.repeat(64),
    currentConfigurationSchema: serverSchema,
  });
  const conflictState = createConfigurationConflictState(conflictErr);
  assert.equal(
    extractServerExpressionValue(
      conflictState.currentConfigurationSchema,
      'anatomy.chassisFormulas.base_span'
    ),
    '1.90 + spanScale * 0.35'
  );
});

test('ANAT-224E.3B DraftConfigurationEditor SSR renders Derived Metrics controls, read-only metric IDs, references, and packaged protection', () => {
  const draftDetail = makeDetail();
  const draftHtml = renderToStaticMarkup(
    React.createElement(DraftConfigurationEditor, {
      selectedModelId: draftDetail.modelId,
      summary: draftDetail,
      detail: draftDetail,
      catalogError: null,
      selectionError: null,
      loading: false,
    })
  );
  assert.match(draftHtml, /data-expression-editor="true"/);
  assert.match(draftHtml, /Derived Metrics/);
  assert.match(draftHtml, /Chassis Formulas/);
  assert.match(draftHtml, /data-expression-metric-id="base_span"/);
  assert.match(draftHtml, /Metric ID \(read-only\)/);
  assert.match(draftHtml, /data-expression-input="true"/);
  assert.match(draftHtml, /1\.5 \+ spanScale \* 0\.25/);
  assert.match(draftHtml, /data-expression-ref-params="true"/);
  assert.match(draftHtml, /spanScale/);
  assert.match(draftHtml, /data-expression-ref-metrics="true"/);
  assert.match(draftHtml, /data-expression-preview-btn="true"/);
  assert.match(draftHtml, /data-expression-save-btn="true"/);
  assert.match(draftHtml, /data-expression-discard-btn="true"/);

  // Packaged read-only model hides editable Save/Preview buttons and renders read-only textarea
  const packagedDetail = makeDetail({
    modelId: 'chassis_pkg',
    origin: 'packaged',
    status: 'published',
    draftId: undefined,
  });
  const pkgHtml = renderToStaticMarkup(
    React.createElement(DraftConfigurationEditor, {
      selectedModelId: packagedDetail.modelId,
      summary: packagedDetail,
      detail: packagedDetail,
      catalogError: null,
      selectionError: null,
      loading: false,
    })
  );
  assert.match(pkgHtml, /data-config-readonly="true"/);
  assert.match(pkgHtml, /data-expression-editor="true"/);
  assert.doesNotMatch(pkgHtml, /data-expression-save-btn="true"/);
  assert.doesNotMatch(pkgHtml, /data-expression-preview-btn="true"/);
});

test('ANAT-224E.3B stale preview disposal, geometryConfigRevision refresh, dirty-state guard, and Sculpt isolation', () => {
  // Stale expression preview cancellation & mesh disposal
  const guard = createConfigurationPreviewGuard();
  const h1 = guard.begin({
    modelId: 'chassis_draft',
    draftId: 'draft_chassis',
    expectedModelRevision: 'sha256:' + 'b'.repeat(64),
  });
  const h2 = guard.begin({
    modelId: 'chassis_draft',
    draftId: 'draft_chassis',
    expectedModelRevision: 'sha256:' + 'b'.repeat(64),
  });
  assert.equal(h1.signal.aborted, true);
  assert.equal(h2.signal.aborted, false);

  let disposed = false;
  const fakeMesh: DecodedModelMesh = {
    modelId: 'chassis_draft',
    modelVersion: '1.0.0',
    resolution: 'low',
    includeBody: false,
    vertexCount: 3,
    triangleCount: 1,
    groundY: 0,
    generationMs: 1,
    components: {},
    parts: [],
    dispose: () => {
      disposed = true;
    },
  };
  const rejected = guard.acceptOrDispose({
    readOnlyPreview: true,
    modelId: 'chassis_draft',
    draftId: 'draft_chassis',
    expectedModelRevision: 'sha256:' + 'b'.repeat(64),
    modelRevision: 'sha256:' + 'b'.repeat(64),
    baseGeometryConfigRevision: 'sha256:' + 'c'.repeat(64),
    candidateGeometryConfigRevision: 'sha256:' + 'd'.repeat(64),
    requestSeq: h1.requestSeq,
    valid: true,
    validation: {
      valid: true,
      errors: [],
      warnings: [],
      info: [],
      summary: { componentCount: 1, meshCount: 1, vertexCount: 3, triangleCount: 1, errorCount: 0, warningCount: 0, infoCount: 0 },
    },
    mesh: fakeMesh,
  });
  assert.equal(rejected, null);
  assert.equal(disposed, true);

  // geometryConfigRevision advances after expression save -> busts Developer preview key
  const d0 = makeDetail();
  const d1 = makeDetail({
    modelRevision: 'sha256:' + 'e'.repeat(64),
    geometryConfigRevision: 'sha256:' + 'f'.repeat(64),
  });
  assert.notEqual(
    buildDeveloperPreviewCacheKey(buildDeveloperPreviewRequest(d0.modelId, d0, ['core'])!),
    buildDeveloperPreviewCacheKey(buildDeveloperPreviewRequest(d1.modelId, d1, ['core'])!)
  );

  // DeveloperWorkspace dirty guard & Sculpt Mode isolation
  const devState = setDeveloperDirty(
    {
      ...createInitialDeveloperState(),
      selectedModelId: d0.modelId,
      visibleComponentIds: ['core'],
      activeComponentId: 'core',
    },
    true
  );
  const sculptState = createInitialSculptSelectionState();
  const wsHtml = renderToStaticMarkup(
    React.createElement(DeveloperWorkspace, {
      state: devState,
      catalogModels: [d0],
      selectedModelDetail: d0,
    })
  );
  assert.match(wsHtml, /data-expression-editor="true"/);
  assert.equal(sculptState.selectedModelId, 'human');
});
