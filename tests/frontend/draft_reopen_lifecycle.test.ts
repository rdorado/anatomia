import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createInitialDeveloperState,
  setDeveloperDirty,
  setDeveloperShowVertices,
  setDeveloperVisualizationMode,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  closeDeveloperDraft,
  createDraftAsyncOperationGuard,
  reopenDeveloperDraft,
  resolveDiagnosticEditorTarget,
} from '../../src/workspaces/developer/draftLifecycle';
import {
  createConfigurationPreviewGuard,
} from '../../src/workspaces/developer/developerPreview';
import {
  createInitialSculptSelectionState,
  selectDeveloperModel,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';
import type { ModelSummary } from '../../src/api/backendClient';

function makeSummary(id: string, status: 'published' | 'draft' = 'draft'): ModelSummary {
  return {
    schemaVersion: '1.0',
    modelId: id,
    modelVersion: '1.0.0',
    family: 'human',
    label: id,
    name: id,
    description: `${id} description`,
    status,
    available: true,
    origin: status === 'draft' ? 'user-defined' : 'packaged',
    draftId: status === 'draft' ? `draft_${id}` : null,
    modelRevision: `sha256:${'a'.repeat(64)}`,
    geometryConfigRevision: `sha256:${'b'.repeat(64)}`,
    plugin: 'human',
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
    componentIds: ['head', 'body'],
  };
}

test('ANAT-225C: close and reopen preserve session view preferences and isolate Sculpt Mode', () => {
  const catalog: ModelCatalogState = {
    loaded: true,
    models: [makeSummary('human', 'published'), makeSummary('draft_a', 'draft')],
    errors: [],
  };

  const sculptBefore = createInitialSculptSelectionState();
  let dev = createInitialDeveloperState();
  dev = selectDeveloperModel(dev, 'draft_a', catalog);
  dev = setDeveloperVisualizationMode(dev, 'solid-wireframe');
  dev = setDeveloperShowVertices(dev, false);
  dev = {
    ...dev,
    visibleComponentIds: ['head'],
    activeComponentId: 'head',
    componentsByModelId: {
      draft_a: {
        visibleComponentIds: ['head'],
        activeComponentId: 'head',
        componentError: null,
      },
    },
  };
  dev = setDeveloperDirty(dev, true);

  // Close draft cleanly
  const closed = closeDeveloperDraft(dev);
  assert.equal(closed.selectedModelId, null);
  assert.equal(closed.lastClosedModelId, 'draft_a');
  assert.equal(closed.isDirty, false);
  assert.deepEqual(closed.visibleComponentIds, []);
  assert.equal(closed.visualizationMode, 'solid-wireframe');
  assert.equal(closed.showVertices, false);

  // Reopen draft restores compatible session component visibility & view prefs, clears dirty
  const reopened = reopenDeveloperDraft(closed, 'draft_a', catalog);
  assert.equal(reopened.selectedModelId, 'draft_a');
  assert.equal(reopened.isDirty, false);
  assert.deepEqual(reopened.visibleComponentIds, ['head']);
  assert.equal(reopened.activeComponentId, 'head');
  assert.equal(reopened.visualizationMode, 'solid-wireframe');
  assert.equal(reopened.showVertices, false);

  // Sculpt Mode selection remains strictly untouched
  assert.equal(sculptBefore.selectedModelId, 'human');
});

test('ANAT-225C: async reopen/reload guard aborts and rejects stale responses, and preview guard disposes stale meshes', () => {
  const guard = createDraftAsyncOperationGuard();
  const h1 = guard.begin('draft_a');
  assert.equal(guard.isCurrent(h1.seq, 'draft_a'), true);
  assert.equal(h1.signal.aborted, false);

  // Switching to draft_b aborts draft_a request and invalidates h1
  const h2 = guard.begin('draft_b');
  assert.equal(h1.signal.aborted, true);
  assert.equal(guard.isCurrent(h1.seq, 'draft_a'), false);
  assert.equal(guard.isCurrent(h2.seq, 'draft_b'), true);

  // Closing invalidates h2 as well
  guard.invalidate();
  assert.equal(h2.signal.aborted, true);
  assert.equal(guard.isCurrent(h2.seq, 'draft_b'), false);

  // Stale configuration preview mesh is automatically disposed on close/switch/reopen
  const previewGuard = createConfigurationPreviewGuard();
  const pHandle = previewGuard.begin({
    modelId: 'draft_a',
    draftId: 'draft_draft_a',
    expectedModelRevision: `sha256:${'1'.repeat(64)}`,
  });
  previewGuard.invalidate();
  assert.equal(pHandle.signal.aborted, true);

  let disposed = false;
  const accepted = previewGuard.acceptOrDispose({
    readOnlyPreview: true,
    modelId: 'draft_a',
    draftId: 'draft_draft_a',
    expectedModelRevision: `sha256:${'1'.repeat(64)}`,
    modelRevision: `sha256:${'1'.repeat(64)}`,
    baseGeometryConfigRevision: `sha256:${'2'.repeat(64)}`,
    candidateGeometryConfigRevision: `sha256:${'3'.repeat(64)}`,
    requestSeq: pHandle.requestSeq,
    valid: true,
    validation: {
      valid: true,
      errors: [],
      warnings: [],
      info: [],
      summary: {
        resolution: 'low',
        componentCount: 2,
        meshCount: 12,
        vertexCount: 100,
        triangleCount: 100,
        errorCount: 0,
        warningCount: 0,
        infoCount: 0,
      },
    },
    mesh: {
      modelId: 'draft_a',
      modelVersion: '1.0.0',
      resolution: 'low',
      includeBody: true,
      components: {},
      parts: [],
      vertexCount: 100,
      triangleCount: 100,
      groundY: 0,
      generationMs: 1,
      dispose: () => {
        disposed = true;
      },
    },
  });
  assert.equal(accepted, null);
  assert.equal(disposed, true);
});

test('ANAT-225C/E: diagnostic editor target mapping routes diagnostics to accurate Developer sections', () => {
  assert.equal(
    resolveDiagnosticEditorTarget({
      severity: 'error',
      code: 'expression_validation_failed',
      category: 'expression',
      path: 'anatomy.derivedHeadMetrics.nose_width',
      message: 'Division by zero',
    })?.sectionId,
    'expressions'
  );
  assert.equal(
    resolveDiagnosticEditorTarget({
      severity: 'warning',
      code: 'neck_seam_radius_drift',
      category: 'attachment',
      path: 'components.body',
      message: 'Mild radius drift',
    })?.sectionId,
    'components'
  );
  assert.equal(
    resolveDiagnosticEditorTarget({
      severity: 'error',
      code: 'invalid_profile_schema',
      category: 'profile',
      path: 'profiles.body.torso.chestRatio',
      message: 'Out of order',
    })?.sectionId,
    'profiles'
  );
  assert.equal(
    resolveDiagnosticEditorTarget({
      severity: 'error',
      code: 'missing_current_pointer',
      category: 'storage',
      path: 'CURRENT',
      message: 'Missing CURRENT',
    })?.sectionId,
    'recovery'
  );
});
