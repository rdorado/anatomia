import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  validateModelDraft,
  type DraftValidationReport,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
} from '../../src/api/backendClient';
import DraftLifecyclePanel from '../../src/workspaces/developer/DraftLifecyclePanel';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import { createInitialDeveloperState } from '../../src/workspaces/developer/DeveloperWorkspaceState';

const DRAFT_SUMMARY: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'draft_hero',
  modelVersion: '1.0.0',
  family: 'human',
  label: 'Draft Hero',
  name: 'Draft Hero',
  description: 'Editable hero draft',
  status: 'draft',
  available: true,
  origin: 'user-defined',
  draftId: 'draft_hero',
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
  capabilities: { exportObj: true },
  resolutions: ['low', 'medium', 'high'],
  modes: [],
  componentIds: ['head', 'body'],
};

const DRAFT_DETAIL: ModelDetail = {
  ...DRAFT_SUMMARY,
  categories: [],
  parameters: [],
  components: [
    {
      id: 'head',
      label: 'Head',
      plugin: 'human.head',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['bust'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['face'],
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
  configurationSchema: {
    schemaVersion: '1.0',
    family: 'human',
    modelId: 'draft_hero',
    editable: true,
    unknownFieldsPolicy: 'read_only_preserve',
    sections: [],
  },
};

test('ANAT-225E: DraftLifecyclePanel renders validation diagnostics, editor links, and explicit non-published readiness', () => {
  const reportWithWarnings: DraftValidationReport = {
    modelId: 'draft_hero',
    draftId: 'draft_hero',
    origin: 'user-defined',
    modelStatus: 'draft',
    modelRevision: DRAFT_SUMMARY.modelRevision!,
    geometryConfigRevision: DRAFT_SUMMARY.geometryConfigRevision!,
    status: 'valid_with_warnings',
    valid: true,
    readiness: {
      readyToSave: true,
      saveStatus: 'ready_with_warnings',
      publishingEvaluated: false,
      publishingNote:
        'Publishing readiness is not evaluated in Phase 2.2; draft validation checks authoring integrity and save safety only.',
    },
    diagnostics: [
      {
        severity: 'warning',
        code: 'neck_seam_radius_drift',
        category: 'attachment',
        path: 'components.body',
        message: 'Torso collar radius drifts slightly from neck_base.',
      },
      {
        severity: 'info',
        code: 'neck_seam_alignment_info',
        category: 'attachment',
        path: 'components.body',
        message: 'Vertical seam alignment within tolerance.',
      },
    ],
    errors: [],
    warnings: [
      {
        severity: 'warning',
        code: 'neck_seam_radius_drift',
        category: 'attachment',
        path: 'components.body',
        message: 'Torso collar radius drifts slightly from neck_base.',
      },
    ],
    info: [
      {
        severity: 'info',
        code: 'neck_seam_alignment_info',
        category: 'attachment',
        path: 'components.body',
        message: 'Vertical seam alignment within tolerance.',
      },
    ],
    stages: { storage: 'passed', geometry: 'warning' },
    summary: { errorCount: 0, warningCount: 1, infoCount: 1 },
  };

  const html = renderToStaticMarkup(
    React.createElement(DraftLifecyclePanel, {
      selectedModelId: 'draft_hero',
      summary: DRAFT_SUMMARY,
      detail: DRAFT_DETAIL,
      catalogError: null,
      isDirty: true,
      validationReport: reportWithWarnings,
      validating: false,
      validationError: null,
      onValidateDraft: async () => reportWithWarnings,
      onReloadDraft: async () => DRAFT_DETAIL,
      onCloseDraft: () => {},
    })
  );

  assert.match(html, /Draft — Not Published/);
  assert.match(html, /Unsaved local edits/);
  assert.match(html, /Valid with warnings/);
  assert.match(html, /Ready to save \(warnings\)/);
  assert.match(html, /neck_seam_radius_drift/);
  assert.match(html, /Publishing readiness is not evaluated in Phase 2\.2/);
  assert.match(html, /Validate/);
  assert.match(html, /Reload Latest/);
  assert.match(html, /Close/);
  assert.match(html, /Components/);
  assert.match(html, /role="status"/);
  assert.match(html, /aria-live="polite"/);
});

test('ANAT-225E: DraftLifecyclePanel renders non-destructive recovery diagnostics and Reopen when closed', () => {
  const brokenError: ModelCatalogError = {
    modelId: 'broken_draft',
    code: 'invalid_model',
    recoveryCode: 'missing_current_pointer',
    error: "Draft 'broken_draft' is missing its CURRENT pointer while versioned revisions exist.",
    availableSnapshots: ['rev_1234abcd'],
    guidance: [
      'Inspect revisions/ externally and restore CURRENT if appropriate, then click Reload Latest.',
    ],
    origin: 'user-defined',
  };

  const brokenHtml = renderToStaticMarkup(
    React.createElement(DraftLifecyclePanel, {
      selectedModelId: 'broken_draft',
      summary: null,
      detail: null,
      catalogError: brokenError,
      isDirty: false,
      validationReport: null,
      validating: false,
      validationError: null,
      onValidateDraft: async () => null,
      onReloadDraft: async () => null,
      onCloseDraft: () => {},
    })
  );

  assert.match(brokenHtml, /data-recovery-diagnostics="true"/);
  assert.match(brokenHtml, /missing_current_pointer/);
  assert.match(brokenHtml, /rev_1234abcd/);
  assert.match(brokenHtml, /Anatomia did not automatically modify CURRENT or delete snapshots/);
  assert.match(brokenHtml, /role="alert"/);

  // Closed state with lastClosedModelId renders explicit Reopen action
  const closedHtml = renderToStaticMarkup(
    React.createElement(DraftLifecyclePanel, {
      selectedModelId: null,
      lastClosedModelId: 'draft_hero',
      summary: null,
      detail: null,
      catalogError: null,
      isDirty: false,
      validationReport: null,
      validating: false,
      validationError: null,
      onReopenDraft: () => {},
    })
  );
  assert.match(closedHtml, /Reopen draft_hero/);
});

test('ANAT-225E: DeveloperWorkspace mounts DraftLifecyclePanel alongside existing editors and anchor IDs', () => {
  const devState = {
    ...createInitialDeveloperState(),
    selectedModelId: 'draft_hero',
    visibleComponentIds: ['head'],
    activeComponentId: 'head',
  };

  const html = renderToStaticMarkup(
    React.createElement(DeveloperWorkspace, {
      state: devState,
      catalogModels: [DRAFT_SUMMARY],
      catalogErrors: [],
      selectedModelDetail: DRAFT_DETAIL,
      onValidateDraft: async () => null,
      onCloseDraft: () => {},
      onReopenDraft: () => {},
    })
  );

  assert.match(html, /id="developer-draft-lifecycle-panel"/);
  assert.match(html, /id="developer-component-selector"/);
  assert.match(html, /id="developer-metadata-editor"/);
  assert.match(html, /id="developer-parameter-editor"/);
  assert.match(html, /id="developer-configuration-editor"/);
});

test('ANAT-225E: validateModelDraft API client calls GET /validate and forwards AbortSignal', async () => {
  const origFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedSignal: AbortSignal | null | undefined;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedSignal = init?.signal;
    return new Response(
      JSON.stringify({
        modelId: 'draft_hero',
        draftId: 'draft_hero',
        origin: 'user-defined',
        modelStatus: 'draft',
        modelRevision: DRAFT_SUMMARY.modelRevision,
        geometryConfigRevision: DRAFT_SUMMARY.geometryConfigRevision,
        status: 'valid',
        valid: true,
        readiness: {
          readyToSave: true,
          saveStatus: 'ready',
          publishingEvaluated: false,
          publishingNote: 'Authoring check only.',
        },
        diagnostics: [],
        errors: [],
        warnings: [],
        info: [],
        stages: { storage: 'passed' },
        summary: { errorCount: 0, warningCount: 0, infoCount: 0 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const controller = new AbortController();
    const rep = await validateModelDraft('draft_hero', {
      includeGeometry: false,
      signal: controller.signal,
    });
    assert.equal(capturedUrl, '/api/models/draft_hero/validate?includeGeometry=false');
    assert.equal(capturedSignal, controller.signal);
    assert.equal(rep.status, 'valid');
    assert.equal(rep.readiness.publishingEvaluated, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});
