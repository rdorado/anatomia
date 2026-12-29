import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DraftMetadataApiError,
  updateDraftMetadata,
  type ModelDetail,
  type ModelSummary,
} from '../../src/api/backendClient';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import {
  createInitialDeveloperState,
  setDeveloperDirty,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import DraftMetadataEditor from '../../src/workspaces/developer/DraftMetadataEditor';
import {
  MAX_DRAFT_DESCRIPTION_LENGTH,
  MAX_DRAFT_NAME_LENGTH,
  MAX_DRAFT_TAGS,
  MAX_TAG_LENGTH,
  addDraftMetadataTag,
  buildUpdateDraftMetadataPayload,
  createDraftMetadataConflict,
  createDraftMetadataSubmissionGuard,
  extractDraftMetadataRevision,
  extractDraftMetadataValues,
  getMetadataReadOnlyReason,
  hasDraftMetadataChanges,
  isDraftMetadataEditable,
  isRevisionConflictError,
  removeDraftMetadataTag,
  validateDraftMetadata,
} from '../../src/workspaces/developer/draftMetadata';
import ModelInspector from '../../src/workspaces/developer/ModelInspector';
import {
  createInitialCatalogState,
  selectDeveloperModel,
} from '../../src/workspaces/modelSelectionState';

function makeHumanSummary(): ModelSummary {
  return {
    schemaVersion: '1.0',
    modelId: 'human',
    modelVersion: '1.0.0',
    family: 'human',
    name: 'Human Character',
    label: 'Human Character',
    description: 'Bundled procedural human character model.',
    tags: [],
    status: 'published',
    origin: 'packaged',
    available: true,
    plugin: 'human',
    coordinateSystem: {
      units: 'studio_meters',
      upAxis: 'Y',
      forwardAxis: '+Z',
      rightAxis: '+X',
      handedness: 'right',
    },
    capabilities: { exportObj: true, exportMtl: true },
    resolutions: ['low', 'medium', 'high'],
    modes: [{ id: 'head', label: 'Head' }],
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
        capabilities: {},
        attachments: [],
        parameterGroups: ['face'],
      },
    ],
  };
}

function makeDraftSummary(overrides: Partial<ModelSummary> = {}): ModelSummary {
  return {
    ...makeHumanSummary(),
    modelId: 'custom_hero_draft',
    draftId: 'draft_custom_hero',
    name: 'Custom Hero Draft',
    label: 'Custom Hero Draft',
    description: 'Editable studio draft.',
    tags: ['portrait', 'studio'],
    status: 'draft',
    origin: 'user-defined',
    createdAt: '2026-12-29T10:00:00Z',
    updatedAt: '2026-12-29T10:00:00Z',
    revision: 'sha256:' + 'a'.repeat(64),
    derivedFrom: {
      modelId: 'human',
      modelVersion: '1.0.0',
      origin: 'packaged',
    },
    ...overrides,
  };
}

function makeDetail(summary: ModelSummary): ModelDetail {
  return {
    ...summary,
    categories: [],
    parameters: [],
    components: summary.components ?? [],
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

test('ANAT-223: Draft metadata validation matches backend rules strictly', () => {
  // Valid payload
  const validRes = validateDraftMetadata({
    name: '  Studio Hero  ',
    description: 'Line 1\r\nLine 2  ',
    tags: ['Portrait', 'Hero_01', 'v2.1'],
  });
  assert.equal(validRes.valid, true);
  assert.deepEqual(validRes.normalized, {
    name: 'Studio Hero',
    description: 'Line 1\nLine 2',
    tags: ['Portrait', 'Hero_01', 'v2.1'],
  });
  assert.deepEqual(validRes.fieldErrors, {});

  // Invalid display name cases
  assert.equal(validateDraftMetadata({ name: '', description: '', tags: [] }).valid, false);
  assert.equal(
    validateDraftMetadata({ name: '   ', description: '', tags: [] }).fieldErrors.name,
    'Display name cannot be empty.'
  );
  assert.equal(
    validateDraftMetadata({
      name: 'x'.repeat(MAX_DRAFT_NAME_LENGTH + 1),
      description: '',
      tags: [],
    }).valid,
    false
  );
  assert.equal(
    validateDraftMetadata({ name: 'Bad\nName', description: '', tags: [] }).valid,
    false
  );

  // Invalid description cases
  assert.equal(
    validateDraftMetadata({
      name: 'Ok',
      description: 'd'.repeat(MAX_DRAFT_DESCRIPTION_LENGTH + 1),
      tags: [],
    }).valid,
    false
  );
  assert.equal(
    validateDraftMetadata({
      name: 'Ok',
      description: 'Bad\u0007Control',
      tags: [],
    }).valid,
    false
  );

  // Tag validation: max count, max length, unsupported chars, case-insensitive uniqueness
  assert.equal(
    validateDraftMetadata({
      name: 'Ok',
      description: '',
      tags: ['Hero', 'hero'],
    }).fieldErrors.tags?.includes('Duplicate tag'),
    true
  );
  assert.equal(
    validateDraftMetadata({
      name: 'Ok',
      description: '',
      tags: Array.from({ length: MAX_DRAFT_TAGS + 1 }, (_, i) => `tag_${i}`),
    }).valid,
    false
  );
  assert.equal(
    validateDraftMetadata({
      name: 'Ok',
      description: '',
      tags: ['t'.repeat(MAX_TAG_LENGTH + 1)],
    }).valid,
    false
  );
  assert.equal(
    validateDraftMetadata({
      name: 'Ok',
      description: '',
      tags: ['bad/tag'],
    }).valid,
    false
  );
  assert.equal(
    validateDraftMetadata({
      name: 'Ok',
      description: '',
      tags: ['<script>'],
    }).valid,
    false
  );

  // Add / remove tag helpers
  const added = addDraftMetadataTag(['studio'], '  Portrait ');
  assert.equal(added.added, true);
  assert.deepEqual(added.tags, ['studio', 'Portrait']);

  const dup = addDraftMetadataTag(added.tags, 'portrait');
  assert.equal(dup.added, false);
  assert.ok(dup.error?.includes('Duplicate'));

  const removed = removeDraftMetadataTag(added.tags, 'studio');
  assert.deepEqual(removed, ['Portrait']);

  // Payload builder emits editable fields plus required expectedRevision
  const revision = 'sha256:' + 'b'.repeat(64);
  const payload = buildUpdateDraftMetadataPayload(
    {
      name: '  Clean Name ',
      description: ' Clean desc ',
      tags: ['alpha'],
    },
    revision
  );
  assert.deepEqual(Object.keys(payload).sort(), [
    'description',
    'expectedRevision',
    'name',
    'tags',
  ]);
  assert.deepEqual(payload, {
    name: 'Clean Name',
    description: 'Clean desc',
    tags: ['alpha'],
    expectedRevision: revision,
  });

  // Missing expectedRevision is rejected before sending
  assert.throws(
    () =>
      buildUpdateDraftMetadataPayload(
        { name: 'Clean Name', description: '', tags: [] },
        null
      ),
    /revision token is missing/i
  );
});

test('ANAT-223: Eligibility protects packaged, published, deprecated, and errored models', () => {
  const human = makeHumanSummary();
  const draft = makeDraftSummary();
  const deprecatedDraft = makeDraftSummary({ status: 'deprecated' });
  const publishedUser = makeDraftSummary({ status: 'published' });
  const unavailableDraft = makeDraftSummary({ available: false });

  assert.equal(
    isDraftMetadataEditable({ selectedModelId: 'human', summary: human }),
    false
  );
  assert.ok(
    getMetadataReadOnlyReason({ selectedModelId: 'human', summary: human })?.includes(
      'Packaged models are read-only'
    )
  );

  assert.equal(
    isDraftMetadataEditable({ selectedModelId: publishedUser.modelId, summary: publishedUser }),
    false
  );
  assert.equal(
    isDraftMetadataEditable({
      selectedModelId: deprecatedDraft.modelId,
      summary: deprecatedDraft,
    }),
    false
  );
  assert.equal(
    isDraftMetadataEditable({
      selectedModelId: unavailableDraft.modelId,
      summary: unavailableDraft,
    }),
    false
  );
  assert.equal(
    isDraftMetadataEditable({
      selectedModelId: draft.modelId,
      summary: draft,
      catalogError: { modelId: draft.modelId, code: 'invalid_model', error: 'Broken' },
    }),
    false
  );
  assert.equal(
    isDraftMetadataEditable({ selectedModelId: draft.modelId, summary: draft }),
    true
  );
});

test('ANAT-223: Unsaved change tracking, dirty state, and duplicate-submission guard', () => {
  const draft = makeDraftSummary();
  const baseline = extractDraftMetadataValues(draft, null);

  assert.equal(hasDraftMetadataChanges(baseline, { ...baseline }), false);
  assert.equal(
    hasDraftMetadataChanges(baseline, {
      ...baseline,
      name: `  ${baseline.name}  `,
    }),
    false
  );
  assert.equal(
    hasDraftMetadataChanges(baseline, { ...baseline, name: 'Renamed Draft' }),
    true
  );
  assert.equal(
    hasDraftMetadataChanges(baseline, { ...baseline, description: 'New note' }),
    true
  );
  assert.equal(
    hasDraftMetadataChanges(baseline, { ...baseline, tags: ['portrait'] }),
    true
  );

  // DeveloperWorkspaceState tracks isDirty and resets it on model switch
  const catalog = {
    ...createInitialCatalogState(),
    loaded: true,
    models: [makeHumanSummary(), draft],
  };
  let devState = createInitialDeveloperState();
  devState = selectDeveloperModel(devState, draft.modelId, catalog);
  devState = setDeveloperDirty(devState, true);
  assert.equal(devState.isDirty, true);

  // Switching to another model resets isDirty cleanly
  devState = selectDeveloperModel(devState, 'human', catalog);
  assert.equal(devState.selectedModelId, 'human');
  assert.equal(devState.isDirty, false);

  // Submission guard blocks concurrent duplicate submits and detects stale model switches
  const guard = createDraftMetadataSubmissionGuard();
  const token1 = guard.tryAcquire(draft.modelId);
  assert.notEqual(token1, null);
  assert.equal(guard.isSubmitting(), true);
  assert.equal(guard.tryAcquire(draft.modelId), null);
  assert.equal(guard.isCurrent(token1!, draft.modelId), true);
  assert.equal(guard.isCurrent(token1!, 'other_model'), false);

  guard.release(token1!);
  assert.equal(guard.isSubmitting(), false);
  const token2 = guard.tryAcquire(draft.modelId);
  assert.notEqual(token2, null);
  guard.release(token2!);
});

test('ANAT-223: DraftMetadataEditor & DeveloperWorkspace render editable form for drafts and read-only protection for packaged models', () => {
  const human = makeHumanSummary();
  const draft = makeDraftSummary();
  const humanDetail = makeDetail(human);
  const draftDetail = makeDetail(draft);

  // 1. Packaged human model renders read-only protection with NO editable inputs or Save button
  const readOnlyHtml = renderToStaticMarkup(
    React.createElement(DraftMetadataEditor, {
      selectedModelId: 'human',
      summary: human,
      detail: humanDetail,
      onSaveMetadata: async () => human,
    })
  );
  assert.ok(readOnlyHtml.includes('Packaged models are read-only'));
  assert.equal(readOnlyHtml.includes('<form'), false);
  assert.equal(readOnlyHtml.includes('id="draft-metadata-name"'), false);

  // 2. User-defined draft renders Display Name, Description, Tags, disabled Save/Discard when clean
  const editableHtml = renderToStaticMarkup(
    React.createElement(DraftMetadataEditor, {
      selectedModelId: draft.modelId,
      summary: draft,
      detail: draftDetail,
      onSaveMetadata: async () => draft,
    })
  );
  assert.ok(editableHtml.includes('aria-label="Draft metadata editor"'));
  assert.ok(editableHtml.includes('id="draft-metadata-name"'));
  assert.ok(editableHtml.includes('Custom Hero Draft'));
  assert.ok(editableHtml.includes('id="draft-metadata-description"'));
  assert.ok(editableHtml.includes('Editable studio draft.'));
  assert.ok(editableHtml.includes('id="draft-metadata-tag-input"'));
  assert.ok(editableHtml.includes('portrait'));
  assert.ok(editableHtml.includes('studio'));
  assert.ok(editableHtml.includes('Save'));
  assert.ok(editableHtml.includes('Discard'));
  // Save and Discard are disabled when no unsaved changes exist
  assert.ok(editableHtml.includes('aria-disabled="true"'));

  // 3. ModelInspector shows tags read-only when present without exposing inputs
  const inspectorHtml = renderToStaticMarkup(
    React.createElement(ModelInspector, {
      selectedModelId: draft.modelId,
      summary: draft,
      detail: draftDetail,
    })
  );
  assert.ok(inspectorHtml.includes('Tags'));
  assert.ok(inspectorHtml.includes('portrait · studio'));
  assert.equal(inspectorHtml.includes('<input'), false);

  // 4. DeveloperWorkspace mounts DraftMetadataEditor and displays Document state cleanly
  const devState = setDeveloperDirty(
    {
      ...createInitialDeveloperState(),
      selectedModelId: draft.modelId,
      visibleComponentIds: ['head'],
      activeComponentId: 'head',
    },
    true
  );
  const workspaceHtml = renderToStaticMarkup(
    React.createElement(DeveloperWorkspace, {
      state: devState,
      catalogModels: [human, draft],
      catalogErrors: [],
      selectedModelDetail: draftDetail,
      onSaveDraftMetadata: async () => draft,
    })
  );
  assert.ok(workspaceHtml.includes('Draft metadata editor'));
  assert.ok(workspaceHtml.includes('modified'));
});

test('ANAT-223 Concurrency: revision extraction, 409 API error parsing, and conflict recovery workflow', async () => {
  const rev1 = 'sha256:' + '1'.repeat(64);
  const rev2 = 'sha256:' + '2'.repeat(64);
  const draftSummary = makeDraftSummary({ revision: rev1 });
  const draftDetail = makeDetail(makeDraftSummary({ revision: rev2 }));

  // Detail revision takes precedence over summary revision
  assert.equal(extractDraftMetadataRevision(draftSummary, draftDetail), rev2);
  assert.equal(extractDraftMetadataRevision(draftSummary, null), rev1);
  assert.equal(
    extractDraftMetadataRevision(makeDraftSummary({ revision: null }), null),
    null
  );

  // updateDraftMetadata sends expectedRevision and parses 409 conflict payload into DraftMetadataApiError
  const serverLatest = makeDraftSummary({
    label: 'Server Latest Draft',
    name: 'Server Latest Draft',
    description: 'Saved by another session.',
    tags: ['latest'],
    revision: rev2,
  });

  const originalFetch = globalThis.fetch;
  const capturedBodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        error: 'Draft metadata was modified since you loaded it.',
        code: 'revision_conflict',
        currentRevision: rev2,
        currentMetadata: serverLatest,
      }),
      {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }) as typeof fetch;

  let caught: unknown = null;
  try {
    await updateDraftMetadata(draftSummary.modelId, {
      name: 'My Local Edit',
      description: 'Unsaved local description',
      tags: ['local'],
      expectedRevision: rev1,
    });
  } catch (err) {
    caught = err;
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(capturedBodies.length, 1);
  assert.equal(capturedBodies[0]?.expectedRevision, rev1);
  assert.equal(isRevisionConflictError(caught), true);
  assert.ok(caught instanceof DraftMetadataApiError);
  assert.equal(caught.status, 409);
  assert.equal(caught.code, 'revision_conflict');
  assert.equal(caught.currentRevision, rev2);
  assert.equal(caught.currentMetadata?.label, 'Server Latest Draft');

  // Conflict state preserves user's local edits and supports both recovery actions
  const localValues = {
    name: 'My Local Edit',
    description: 'Unsaved local description',
    tags: ['local'],
  };
  const conflict = createDraftMetadataConflict(caught, localValues);
  assert.deepEqual(conflict.localValues, localValues);
  assert.equal(conflict.currentRevision, rev2);
  assert.equal(conflict.currentMetadata?.label, 'Server Latest Draft');

  // Recovery Option 1: Reload latest -> extracts server metadata
  const reloadedValues = extractDraftMetadataValues(conflict.currentMetadata, null);
  assert.deepEqual(reloadedValues, {
    name: 'Server Latest Draft',
    description: 'Saved by another session.',
    tags: ['latest'],
  });

  // Recovery Option 2: Overwrite with my edits -> builds payload with latest currentRevision
  const overwritePayload = buildUpdateDraftMetadataPayload(
    conflict.localValues,
    conflict.currentRevision
  );
  assert.deepEqual(overwritePayload, {
    name: 'My Local Edit',
    description: 'Unsaved local description',
    tags: ['local'],
    expectedRevision: rev2,
  });

  // Non-conflict errors are not misclassified as revision conflicts
  assert.equal(
    isRevisionConflictError(new DraftMetadataApiError('Bad request', 400)),
    false
  );
  assert.equal(isRevisionConflictError(new Error('Network error')), false);
});

test('ANAT-224A: ModelSummary and 409 conflict parsing distinguish manifestRevision and modelRevision', async () => {
  const manifestRev = 'sha256:' + '3'.repeat(64);
  const modelRev = 'sha256:' + '4'.repeat(64);
  const nextManifestRev = 'sha256:' + '5'.repeat(64);
  const nextModelRev = 'sha256:' + '6'.repeat(64);

  const summary = makeDraftSummary({
    revision: manifestRev,
    manifestRevision: manifestRev,
    modelRevision: modelRev,
  });
  assert.equal(summary.revision, manifestRev);
  assert.equal(summary.manifestRevision, manifestRev);
  assert.equal(summary.modelRevision, modelRev);
  assert.notEqual(summary.manifestRevision, summary.modelRevision);
  assert.equal(extractDraftMetadataRevision(summary, null), manifestRev);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        error: 'Draft metadata was modified since you loaded it.',
        code: 'revision_conflict',
        currentRevision: nextManifestRev,
        currentManifestRevision: nextManifestRev,
        currentModelRevision: nextModelRev,
        currentMetadata: makeDraftSummary({
          revision: nextManifestRev,
          manifestRevision: nextManifestRev,
          modelRevision: nextModelRev,
        }),
      }),
      { status: 409, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  let caught: unknown = null;
  try {
    await updateDraftMetadata(summary.modelId, {
      name: 'Local Edit',
      description: '',
      tags: [],
      expectedRevision: manifestRev,
    });
  } catch (err) {
    caught = err;
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.ok(caught instanceof DraftMetadataApiError);
  assert.equal(caught.status, 409);
  assert.equal(caught.currentRevision, nextManifestRev);
  assert.equal(caught.currentManifestRevision, nextManifestRev);
  assert.equal(caught.currentModelRevision, nextModelRev);
  assert.equal(caught.currentMetadata?.modelRevision, nextModelRev);
});

