import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConfigurationPreviewApiError,
  previewDraftConfiguration,
  type CategorySchema,
  type ComponentDescriptorSchema,
  type ModelDetail,
  type ParameterSchema,
} from '../../src/api/backendClient';
import { DEFAULT_BODY_PARAMS, DEFAULT_FACE_PARAMS } from '../../src/types/faceParams';
import {
  buildDeveloperPreviewCacheKey,
  buildDeveloperPreviewRequest,
  createConfigurationPreviewGuard,
} from '../../src/workspaces/developer/developerPreview';
import { doesParameterSchemaChangeAffectPreview } from '../../src/workspaces/developer/draftParameters';
import { createDefaultAppearance } from '../../src/workspaces/modelSelectionState';
import {
  buildGenerationCacheKey,
  buildModelGenerationRequest,
} from '../../src/workspaces/sculpt/modelGeneration';

const REV_1 = 'sha256:' + '1'.repeat(64);
const REV_2 = 'sha256:' + '2'.repeat(64);
const GEOM_REV_A = 'sha256:' + 'a'.repeat(64);
const GEOM_REV_B = 'sha256:' + 'b'.repeat(64);

const CATEGORIES: CategorySchema[] = [
  { id: 'shell', label: 'Shell', group: 'hull', order: 0, component: 'chassis' },
];

const COMPONENTS: ComponentDescriptorSchema[] = [
  {
    id: 'chassis',
    label: 'Chassis',
    plugin: 'mecha.chassis',
    optional: false,
    defaultEnabled: true,
    dependencies: [],
    meshes: ['chassis'],
    capabilities: {},
    attachments: [],
    parameterGroups: ['hull'],
  },
];

const PARAMS: ParameterSchema[] = [
  {
    id: 'hullScale',
    label: 'Hull Scale',
    type: 'float',
    scope: 'component',
    group: 'hull',
    category: 'shell',
    component: 'chassis',
    affectsComponents: ['chassis'],
    min: 0.5,
    max: 2.0,
    step: 0.05,
    default: 1.0,
    order: 0,
    bindingStatus: 'bound',
    deprecated: false,
    replacementParameter: null,
  },
];

function makeDraftDetail(overrides: Partial<ModelDetail> = {}): ModelDetail {
  return {
    schemaVersion: '1.0',
    modelId: 'mecha_draft',
    modelVersion: '1.0.0',
    family: 'mecha',
    name: 'Mecha Draft',
    label: 'Mecha Draft',
    description: 'Editable draft',
    tags: [],
    status: 'draft',
    available: true,
    origin: 'user-defined',
    draftId: 'mecha_draft',
    revision: REV_1,
    manifestRevision: REV_1,
    modelRevision: REV_1,
    geometryConfigRevision: GEOM_REV_A,
    plugin: 'mecha',
    coordinateSystem: {
      units: 'meters',
      upAxis: 'Y',
      forwardAxis: 'Z',
      rightAxis: 'X',
      handedness: 'right',
    },
    capabilities: {},
    resolutions: ['low', 'medium'],
    modes: [{ id: 'hull', label: 'Hull', defaultCategory: 'shell' }],
    componentIds: ['chassis'],
    components: COMPONENTS,
    categories: CATEGORIES,
    parameters: PARAMS,
    materials: {
      finishes: [],
      skinTones: [],
      irisColors: [],
      hairColors: [],
      lipColors: [],
    },
    presets: [],
    ...overrides,
  };
}

function encodeFloat32Base64(values: number[]): string {
  const arr = new Float32Array(values);
  return Buffer.from(arr.buffer).toString('base64');
}

function encodeUint32Base64(values: number[]): string {
  const arr = new Uint32Array(values);
  return Buffer.from(arr.buffer).toString('base64');
}

function makeMinimalRawPreviewPayload(modelId: string) {
  return {
    modelId,
    modelVersion: '1.0.0',
    resolution: 'low' as const,
    includeBody: false,
    components: {
      chassis: {
        meshes: {
          chassis: {
            vertexCount: 3,
            triangleCount: 1,
            positions: encodeFloat32Base64([0, 0, 0, 1, 0, 0, 0, 1, 0]),
            uvs: encodeFloat32Base64([0, 0, 1, 0, 0, 1]),
            normals: encodeFloat32Base64([0, 0, 1, 0, 0, 1, 0, 0, 1]),
            indices: encodeUint32Base64([0, 1, 2]),
            bboxMin: [0, 0, 0] as [number, number, number],
            bboxMax: [1, 1, 0] as [number, number, number],
          },
        },
        attachments: {},
        metadata: {},
        vertexCount: 3,
        triangleCount: 1,
      },
    },
    attachments: {},
    cacheHits: [],
    cacheMisses: ['chassis'],
    vertexCount: 3,
    triangleCount: 1,
    groundY: 0,
    generationMs: 1.5,
  };
}

// 1. geometryConfigRevision invalidates preview/generation caches on anatomy changes while staying stable on lifecycle/metadata edits
test('geometryConfigRevision busts Developer/generation cache keys on geometry changes and stays stable for metadata/lifecycle edits', () => {
  const detailBase = makeDraftDetail({ modelRevision: REV_1, geometryConfigRevision: GEOM_REV_A });
  const detailLifecycleOnly = makeDraftDetail({
    modelRevision: REV_2,
    geometryConfigRevision: GEOM_REV_A, // unchanged for lifecycle/metadata edit
    label: 'Renamed Draft',
    parameters: [{ ...PARAMS[0], deprecated: true }],
  });
  const detailAnatomyChanged = makeDraftDetail({
    modelRevision: REV_2,
    geometryConfigRevision: GEOM_REV_B, // changed for anatomy edit
  });

  // Lifecycle-only / metadata-only edit -> identical preview cache key & no preview refresh
  const reqBase = buildDeveloperPreviewRequest('mecha_draft', detailBase, ['chassis'])!;
  const reqLifecycle = buildDeveloperPreviewRequest('mecha_draft', detailLifecycleOnly, ['chassis'])!;
  assert.equal(
    buildDeveloperPreviewCacheKey(reqBase),
    buildDeveloperPreviewCacheKey(reqLifecycle)
  );
  assert.equal(
    doesParameterSchemaChangeAffectPreview(detailBase, detailLifecycleOnly, ['chassis']),
    false
  );

  // Geometry-affecting config edit -> distinct cache key & triggers preview refresh
  const reqAnatomy = buildDeveloperPreviewRequest('mecha_draft', detailAnatomyChanged, ['chassis'])!;
  assert.notEqual(
    buildDeveloperPreviewCacheKey(reqBase),
    buildDeveloperPreviewCacheKey(reqAnatomy)
  );
  assert.equal(
    doesParameterSchemaChangeAffectPreview(detailBase, detailAnatomyChanged, ['chassis']),
    true
  );

  // Sculpt packaged 'human' pre-hydration vs post-hydration preserves exact cache key (zero Sculpt behavior change)
  const appearance = createDefaultAppearance();
  const humanPre = buildModelGenerationRequest({
    modelId: 'human',
    modelDetail: null,
    face: DEFAULT_FACE_PARAMS,
    body: DEFAULT_BODY_PARAMS,
    extraValues: {},
    appearance,
    resolution: 'medium',
  })!;
  const packagedHumanDetail = makeDraftDetail({
    modelId: 'human',
    family: 'human',
    origin: 'packaged',
    status: 'published',
    draftId: null,
    geometryConfigRevision: GEOM_REV_A,
    components: [
      {
        id: 'head',
        label: 'Head',
        plugin: 'human.head',
        optional: false,
        defaultEnabled: true,
        dependencies: [],
        meshes: ['bust'],
        capabilities: { lipTint: true },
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
        meshes: ['torso'],
        capabilities: {},
        attachments: [],
        parameterGroups: ['body'],
      },
    ],
    componentIds: ['head', 'body'],
    parameters: [],
  });
  const humanPost = buildModelGenerationRequest({
    modelId: 'human',
    modelDetail: packagedHumanDetail,
    face: DEFAULT_FACE_PARAMS,
    body: DEFAULT_BODY_PARAMS,
    extraValues: {},
    appearance,
    resolution: 'medium',
  })!;
  // Packaged human Sculpt request omits geometryConfigRevision so pre-hydration cache key stays untouched
  assert.equal(humanPost.geometryConfigRevision, undefined);
  assert.equal(humanPre.geometryConfigRevision, undefined);
  assert.equal(
    buildGenerationCacheKey({ ...humanPost, values: {} }),
    buildGenerationCacheKey({ ...humanPre, values: {} })
  );
});

// 2. previewDraftConfiguration client: 200 decode, AbortSignal, 400/403/409/422 error parsing
test('previewDraftConfiguration decodes valid preview geometry, forwards AbortSignal, and maps 409/422 errors', async () => {
  const originalFetch = globalThis.fetch;
  try {
    let seenSignal: AbortSignal | null | undefined;
    let seenUrl = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      seenSignal = init?.signal;
      return new Response(
        JSON.stringify({
          readOnlyPreview: true,
          modelId: 'mecha_draft',
          draftId: 'mecha_draft',
          expectedModelRevision: REV_1,
          modelRevision: REV_1,
          baseGeometryConfigRevision: GEOM_REV_A,
          candidateGeometryConfigRevision: GEOM_REV_B,
          requestSeq: 7,
          valid: true,
          validation: {
            valid: true,
            errors: [],
            warnings: [],
            info: [],
            summary: {
              resolution: 'low',
              componentCount: 1,
              meshCount: 1,
              vertexCount: 3,
              triangleCount: 1,
              errorCount: 0,
              warningCount: 0,
              infoCount: 0,
            },
          },
          preview: makeMinimalRawPreviewPayload('mecha_draft'),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const controller = new AbortController();
    const result = await previewDraftConfiguration(
      'mecha_draft',
      {
        expectedModelRevision: REV_1,
        requestSeq: 7,
        changes: { 'anatomy.shellConfig': { gain: 0.25 } },
      },
      controller.signal
    );
    assert.equal(seenUrl, '/api/models/mecha_draft/configuration/preview');
    assert.equal(seenSignal, controller.signal);
    assert.equal(result.readOnlyPreview, true);
    assert.equal(result.requestSeq, 7);
    assert.equal(result.candidateGeometryConfigRevision, GEOM_REV_B);
    assert.equal(result.mesh.vertexCount, 3);
    result.mesh.dispose();

    // 422 blocking geometry validation error carries structured validation report
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'Mesh contains NaN vertices.',
          code: 'geometry_validation_failed',
          requestSeq: 8,
          valid: false,
          preview: null,
          validation: {
            valid: false,
            errors: [{ severity: 'error', code: 'non_finite_position', message: 'NaN found' }],
            warnings: [],
            info: [],
            summary: {
              componentCount: 1,
              meshCount: 1,
              vertexCount: 3,
              triangleCount: 1,
              errorCount: 1,
              warningCount: 0,
              infoCount: 0,
            },
          },
        }),
        { status: 422, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      () =>
        previewDraftConfiguration('mecha_draft', {
          expectedModelRevision: REV_1,
          requestSeq: 8,
          changes: { 'anatomy.shellConfig': { gain: 0.9 } },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigurationPreviewApiError);
        assert.equal(err.status, 422);
        assert.equal(err.code, 'geometry_validation_failed');
        assert.equal(err.requestSeq, 8);
        assert.equal(err.validation?.valid, false);
        assert.equal(err.validation?.errors[0].code, 'non_finite_position');
        return true;
      }
    );

    // 409 revision conflict carries currentModelRevision & currentGeometryConfigRevision
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'Draft modified concurrently.',
          code: 'revision_conflict',
          currentModelRevision: REV_2,
          currentGeometryConfigRevision: GEOM_REV_B,
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      () =>
        previewDraftConfiguration('mecha_draft', {
          expectedModelRevision: REV_1,
          requestSeq: 9,
          changes: {},
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigurationPreviewApiError);
        assert.equal(err.status, 409);
        assert.equal(err.code, 'revision_conflict');
        assert.equal(err.currentModelRevision, REV_2);
        assert.equal(err.currentGeometryConfigRevision, GEOM_REV_B);
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 3. createConfigurationPreviewGuard aborts superseded requests, rejects stale scopes, and disposes discarded meshes
test('createConfigurationPreviewGuard scopes preview requests, aborts superseded fetches, and disposes stale meshes', () => {
  const guard = createConfigurationPreviewGuard();
  const scopeA = { modelId: 'mecha_draft', draftId: 'mecha_draft', expectedModelRevision: REV_1 };
  const scopeB = { modelId: 'other_draft', draftId: 'other_draft', expectedModelRevision: REV_2 };

  const h1 = guard.begin(scopeA);
  assert.equal(h1.signal.aborted, false);
  assert.equal(guard.isCurrent(scopeA, h1.requestSeq), true);

  // Starting a second preview aborts h1 immediately
  const h2 = guard.begin(scopeA);
  assert.equal(h1.signal.aborted, true);
  assert.equal(h2.signal.aborted, false);
  assert.equal(guard.isCurrent(scopeA, h1.requestSeq), false);
  assert.equal(guard.isCurrent(scopeA, h2.requestSeq), true);

  // Stale response for h1 is rejected AND its GPU mesh is automatically disposed
  let disposedStale = false;
  const staleAccepted = guard.acceptOrDispose({
    readOnlyPreview: true,
    modelId: scopeA.modelId,
    draftId: scopeA.draftId,
    expectedModelRevision: scopeA.expectedModelRevision,
    modelRevision: REV_1,
    baseGeometryConfigRevision: GEOM_REV_A,
    candidateGeometryConfigRevision: GEOM_REV_B,
    requestSeq: h1.requestSeq,
    valid: true,
    validation: {
      valid: true,
      errors: [],
      warnings: [],
      info: [],
      summary: {
        componentCount: 1,
        meshCount: 1,
        vertexCount: 3,
        triangleCount: 1,
        errorCount: 0,
        warningCount: 0,
        infoCount: 0,
      },
    },
    mesh: {
      modelId: 'mecha_draft',
      resolution: 'low',
      includeBody: false,
      vertexCount: 3,
      triangleCount: 1,
      groundY: 0,
      generationMs: 1,
      components: {},
      parts: [],
      dispose: () => {
        disposedStale = true;
      },
    },
  });
  assert.equal(staleAccepted, null);
  assert.equal(disposedStale, true);

  // Current response for h2 is accepted without disposing
  let disposedCurrent = false;
  const currentAccepted = guard.acceptOrDispose({
    readOnlyPreview: true,
    modelId: scopeA.modelId,
    draftId: scopeA.draftId,
    expectedModelRevision: scopeA.expectedModelRevision,
    modelRevision: REV_1,
    baseGeometryConfigRevision: GEOM_REV_A,
    candidateGeometryConfigRevision: GEOM_REV_B,
    requestSeq: h2.requestSeq,
    valid: true,
    validation: {
      valid: true,
      errors: [],
      warnings: [],
      info: [],
      summary: {
        componentCount: 1,
        meshCount: 1,
        vertexCount: 3,
        triangleCount: 1,
        errorCount: 0,
        warningCount: 0,
        infoCount: 0,
      },
    },
    mesh: {
      modelId: 'mecha_draft',
      resolution: 'low',
      includeBody: false,
      vertexCount: 3,
      triangleCount: 1,
      groundY: 0,
      generationMs: 1,
      components: {},
      parts: [],
      dispose: () => {
        disposedCurrent = true;
      },
    },
  });
  assert.notEqual(currentAccepted, null);
  assert.equal(disposedCurrent, false);

  // Switching to scopeB or calling invalidate aborts active request and rejects old scope
  const h3 = guard.begin(scopeB);
  assert.equal(h2.signal.aborted, true);
  assert.equal(guard.isCurrent(scopeA, h2.requestSeq), false);
  assert.equal(guard.isCurrent(scopeB, h3.requestSeq), true);

  guard.invalidate();
  assert.equal(h3.signal.aborted, true);
  assert.equal(guard.isCurrent(scopeB, h3.requestSeq), false);
});
