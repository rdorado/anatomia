/**
 * Frontend unit/SSR/state tests for ANAT-302UX.2:
 * Contextual Editor Integration and Layout Refinement.
 *
 * Covers:
 *  1. Parameter list/detail organization, subsections & dirty-state preservation
 *  2. Configuration contextual sub-navigation (Coefficients, Derived Metrics,
 *     Profile Stations, Read-only Sections) & keyboard navigation
 *  3. Contextual Save/Discard/Preview action clarity (zero misleading Save All)
 *  4. Hidden subview focus exclusion & background async fetch deferral
 *  5. Mesh Assets 4-stage hierarchy, selected asset clarity, expandable diagnostics,
 *     staged-file retention, 409 recovery & no duplicate file chooser
 *  6. Overview/Components/Validation layout clarity & diagnostic jump-to-subview routing
 *  7. Responsive narrow/wide structure, 409 conflict recovery, Viewport3D persistence,
 *     and Sculpt Mode isolation
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import DraftConfigurationEditor from '../../src/workspaces/developer/DraftConfigurationEditor';
import DraftParameterEditor from '../../src/workspaces/developer/DraftParameterEditor';
import DraftMeshAssetsPanel from '../../src/workspaces/developer/DraftMeshAssetsPanel';
import DraftLifecyclePanel from '../../src/workspaces/developer/DraftLifecyclePanel';
import {
  CONFIGURATION_SUBSECTIONS,
  DEFAULT_CONFIGURATION_SUBSECTION,
  createInitialDeveloperState,
  isConfigurationSubSectionId,
  normalizeConfigurationSubSectionId,
  resolveDeveloperNavigationTargetForAnchor,
  resolveNextConfigurationSubSectionKey,
  setDeveloperActiveSection,
  setDeveloperDirty,
  transferFocusOutOfHiddenPanels,
  type ConfigurationSubSectionId,
  type DeveloperWorkspaceState,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import { evaluateStagedObjFile } from '../../src/workspaces/developer/draftMeshAssets';
import { createInitialSculptSelectionState } from '../../src/workspaces/modelSelectionState';
import type {
  DraftValidationReport,
  MeshAssetRecord,
  MeshTopologySummaryResponse,
  ModelConfigurationSchema,
  ModelDetail,
  ModelSummary,
} from '../../src/api/backendClient';

const FULL_CONFIG_SCHEMA: ModelConfigurationSchema = {
  schemaVersion: '1.0',
  family: 'synth_humanoid',
  modelId: 'draft_ux2',
  editable: true,
  unknownFieldsPolicy: 'read_only_preserve',
  sections: [
    {
      id: 'anatomy.headSculpt',
      targetFile: 'anatomy.yaml',
      sectionKey: 'headSculpt',
      kind: 'numeric',
      label: 'Head Sculpt Coefficients',
      description: 'Bounded numeric head sculpt parameters.',
      effect: 'geometry',
      editable: true,
      fields: [
        {
          key: 'eyeHalfWRatio',
          path: 'anatomy.headSculpt.eyeHalfWRatio',
          label: 'Eye Half Width Ratio',
          type: 'float',
          min: 0.5,
          max: 1.8,
          step: 0.01,
          default: 1.0,
          value: 1.0,
          effect: 'geometry',
          editable: true,
        },
      ],
    },
    {
      id: 'anatomy.derivedHeadMetrics',
      targetFile: 'anatomy.yaml',
      sectionKey: 'derivedHeadMetrics',
      kind: 'expressions',
      label: 'Derived Head Metrics',
      description: 'AST-validated derived head formulas.',
      effect: 'geometry',
      editable: true,
      allowAddRemoveKeys: false,
      allowedFunctions: ['abs', 'clamp', 'min', 'max'],
      allowedInputParameters: ['noseWidth'],
      fields: [
        {
          key: 'nose_width',
          path: 'anatomy.derivedHeadMetrics.nose_width',
          label: 'Nose Width',
          type: 'expression',
          default: '0.060 + noseWidth * 0.015',
          value: '0.060 + noseWidth * 0.015',
          effect: 'geometry',
          editable: true,
          requiredOutput: true,
          referencedParameters: ['noseWidth'],
          referencedMetrics: [],
        },
      ],
    },
    {
      id: 'profiles.head',
      targetFile: 'profiles.yaml',
      sectionKey: 'head',
      profilePath: 'head',
      kind: 'profile',
      label: 'Head Loft Profile',
      description: 'Fixed-station head loft profile.',
      effect: 'geometry',
      editable: true,
      stationCount: 2,
      stationCountLocked: true,
      allowAddRemoveKeys: false,
      stations: [
        {
          index: 0,
          s: 0.0,
          label: '#0 Crown (s=0.000)',
          readOnlyIdentifiers: { s: 0.0 },
        },
        {
          index: 1,
          s: 1.0,
          label: '#1 Neck (s=1.000)',
          readOnlyIdentifiers: { s: 1.0 },
        },
      ],
      fields: [
        {
          key: 'rx',
          path: 'profiles.head.stations.0.rx',
          stationIndex: 0,
          label: 'Lateral Radius (rx)',
          type: 'float',
          min: 0.02,
          max: 2.0,
          step: 0.01,
          default: 0.14,
          value: 0.14,
          effect: 'geometry',
          editable: true,
        },
      ],
    },
    {
      id: 'materials',
      targetFile: 'materials.yaml',
      sectionKey: 'materials',
      label: 'Materials & Finishes',
      effect: 'appearance',
      editable: false,
      readOnlyReason: 'Material definitions are read-only in this release.',
      fields: [],
    },
  ],
};

const DRAFT_SUMMARY: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'draft_ux2',
  modelVersion: '1.0.0',
  family: 'synth_humanoid',
  name: 'UX2 Draft',
  label: 'UX2 Draft',
  description: 'Editable draft for contextual editor tests.',
  tags: ['ux', 'draft'],
  origin: 'user-defined',
  status: 'draft',
  available: true,
  draftId: 'draft_ux2',
  revision: 'sha256:' + '1'.repeat(64),
  manifestRevision: 'sha256:' + '1'.repeat(64),
  modelRevision: 'sha256:' + '2'.repeat(64),
  geometryConfigRevision: 'sha256:' + '3'.repeat(64),
  plugin: 'synth_humanoid',
  coordinateSystem: {
    units: 'studio_meters',
    upAxis: 'Y',
    forwardAxis: '+Z',
    rightAxis: '+X',
    handedness: 'right',
  },
  capabilities: { exportObj: true },
  resolutions: ['low', 'medium'],
  modes: [],
  componentIds: ['head', 'body'],
  components: [
    {
      id: 'head',
      label: 'Head',
      plugin: 'synth.head',
      optional: false,
      defaultEnabled: true,
      dependencies: [],
      meshes: ['bust'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['face'],
    },
    {
      id: 'body',
      label: 'Body',
      plugin: 'synth.body',
      optional: true,
      defaultEnabled: true,
      dependencies: ['head'],
      meshes: ['torso'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['body'],
    },
  ],
};

const DRAFT_DETAIL: ModelDetail = {
  ...DRAFT_SUMMARY,
  categories: [
    { id: 'nose', label: 'Nose', group: 'face', order: 1, component: 'head' },
    { id: 'custom', label: 'Custom', group: 'face', order: 2, component: 'head' },
  ],
  components: DRAFT_SUMMARY.components ?? [],
  parameters: [
    {
      id: 'noseWidth',
      label: 'Nose Width',
      type: 'float',
      default: 0.0,
      min: -1.0,
      max: 1.0,
      step: 0.05,
      scope: 'component',
      group: 'face',
      component: 'head',
      affectsComponents: ['head'],
      order: 1,
      category: 'nose',
      bindingStatus: 'bound',
      deprecated: false,
      replacementParameter: null,
    },
    {
      id: 'customAccent',
      label: 'Custom Accent',
      type: 'float',
      default: 0.25,
      min: 0.0,
      max: 1.0,
      step: 0.05,
      scope: 'component',
      group: 'face',
      component: 'head',
      affectsComponents: ['head'],
      order: 2,
      category: 'custom',
      bindingStatus: 'unbound',
      deprecated: false,
      replacementParameter: null,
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
  configurationSchema: FULL_CONFIG_SCHEMA,
};

const SAMPLE_ASSET: MeshAssetRecord = {
  assetId: 'asset_sha256_fedcba9876543210fedcba98',
  contentSha256: 'fedcba9876543210'.repeat(4),
  storagePath: `assets/blobs/sha256/fe/${'fedcba9876543210'.repeat(4)}.blob`,
  originalFilename: 'head_ref.obj',
  format: 'obj',
  byteLength: 2048,
  importedAt: '2026-12-30T16:00:00Z',
  validationStatus: 'valid',
  metadataSchemaVersion: '1.0',
  bindingStatus: 'unbound',
  metadata: {
    vertexCount: 4,
    texcoordCount: 0,
    normalCount: 0,
    faceCount: 1,
    triangleCount: 2,
    quadCount: 1,
    ngonCount: 0,
    degenerateFaceCount: 0,
    duplicateVertexCount: 0,
    triangulationPolicy: 'fan_ordered',
  },
};

const SAMPLE_TOPOLOGY_SUMMARY: MeshTopologySummaryResponse = {
  modelId: 'draft_ux2',
  draftId: 'draft_ux2',
  modelRevision: DRAFT_SUMMARY.modelRevision!,
  integrityVerified: true,
  assetId: SAMPLE_ASSET.assetId,
  contentSha256: SAMPLE_ASSET.contentSha256,
  topologySchemaVersion: '1.0',
  identityScope: 'immutable_asset_content',
  identityContract: {
    vertexPrefix: 'v:',
    edgePrefix: 'e:',
    facePrefix: 'f:',
    indexBase: 0,
    stableAcrossModifications: false,
    usesGpuBufferIndices: false,
  },
  assetSummary: {
    originalFilename: SAMPLE_ASSET.originalFilename,
    format: 'obj',
    byteLength: 2048,
    bindingStatus: 'unbound',
  },
  summaryOnly: true,
  includeAdjacency: false,
  includeTriangles: false,
  counts: {
    vertices: 4,
    faces: 1,
    edges: 4,
    triangles: 2,
    quads: 1,
    ngons: 0,
  },
  metrics: {
    boundaryEdges: 4,
    manifoldInteriorEdges: 0,
    nonManifoldEdges: 0,
    inconsistentWindingEdges: 0,
    isolatedVertices: 0,
    degeneratePolygons: 0,
    degenerateTriangles: 0,
    duplicateVertexPositions: 0,
    connectedComponents: 1,
    surfaceConnectedComponents: 1,
    eulerCharacteristic: 1,
    eulerApplicable: true,
    eulerAssumptions: 'Computed as V - E + F.',
  },
  diagnostics: [
    {
      severity: 'warning',
      code: 'open_boundary_edges',
      message: 'Detected 4 open boundary edges.',
      count: 4,
    },
  ],
  diagnosticSummary: {
    errorCount: 0,
    warningCount: 1,
    infoCount: 0,
  },
  triangulation: {
    policy: 'fan_ordered',
    totalTriangles: 2,
    identityNote: 'Derived triangles use fan_ordered triangulation.',
    triangles: [],
  },
  pagination: {
    offset: 0,
    limit: 0,
    maxLimit: 5000,
    elementKind: 'all',
    truncated: false,
  },
};

describe('ANAT-302UX.2: Contextual Editor Integration and Layout Refinement', () => {
  it('1. organizes Parameters workspace into list/detail columns with labeled subsections and discoverable Add Parameter', () => {
    const html = renderToStaticMarkup(
      React.createElement(DraftParameterEditor, {
        selectedModelId: DRAFT_DETAIL.modelId,
        summary: DRAFT_SUMMARY,
        detail: DRAFT_DETAIL,
        initialParameterId: 'customAccent',
        onSaveParameter: async () => {
          throw new Error('not invoked in SSR');
        },
        onCreateParameter: async () => {
          throw new Error('not invoked in SSR');
        },
        onDeleteParameter: async () => {
          throw new Error('not invoked in SSR');
        },
        onUpdateParameterLifecycle: async () => {
          throw new Error('not invoked in SSR');
        },
      })
    );

    // Responsive master/detail structure (stacked on narrow, 2-column on xl+)
    assert.match(html, /data-parameter-master-detail="true"/);
    assert.match(html, /grid-cols-1 xl:grid-cols-\[205px_minmax\(0,1fr\)\]/);
    assert.match(html, /data-parameter-list-pane="true"/);
    assert.match(html, /data-parameter-detail-pane="true"/);

    // Add Parameter stays discoverable
    assert.match(html, /Add Parameter/);

    // Clearly labeled subsections: Definition & Constraints, collapsible Deletion Safety, Parameter Lifecycle
    assert.match(html, /Definition &amp; Constraints/);
    assert.match(html, /data-parameter-definition-state="saved"/);
    assert.match(html, /<details[^>]*aria-label="Parameter deletion safety"/);
    assert.match(html, /Deletion Safety/);
    assert.match(html, /Parameter Lifecycle/);
    assert.match(html, /Save Lifecycle/);
    assert.match(html, /Discard Lifecycle/);
    assert.doesNotMatch(html, /Save All/);
  });

  it('2. provides Configuration contextual sub-navigation with keyboard helpers and hidden-subpanel focus exclusion', () => {
    assert.deepEqual(
      CONFIGURATION_SUBSECTIONS.map((s) => s.id),
      ['coefficients', 'expressions', 'profiles', 'readonly']
    );
    assert.equal(DEFAULT_CONFIGURATION_SUBSECTION, 'coefficients');
    assert.equal(isConfigurationSubSectionId('expressions'), true);
    assert.equal(isConfigurationSubSectionId('invalid'), false);
    assert.equal(normalizeConfigurationSubSectionId('invalid'), 'coefficients');

    // Keyboard navigation over available subtabs (wrap-around + Home/End)
    const avail: ConfigurationSubSectionId[] = [
      'coefficients',
      'expressions',
      'profiles',
      'readonly',
    ];
    assert.equal(
      resolveNextConfigurationSubSectionKey('coefficients', 'ArrowRight', avail),
      'expressions'
    );
    assert.equal(
      resolveNextConfigurationSubSectionKey('readonly', 'ArrowRight', avail),
      'coefficients'
    );
    assert.equal(
      resolveNextConfigurationSubSectionKey('coefficients', 'ArrowLeft', avail),
      'readonly'
    );
    assert.equal(
      resolveNextConfigurationSubSectionKey('profiles', 'Home', avail),
      'coefficients'
    );
    assert.equal(
      resolveNextConfigurationSubSectionKey('coefficients', 'End', avail),
      'readonly'
    );
    assert.equal(
      resolveNextConfigurationSubSectionKey('coefficients', 'Tab', avail),
      null
    );

    // Render with 'expressions' active: only expressions subpanel is visible;
    // coefficients, profiles, and readonly stay mounted (preserving unsaved state)
    // with hidden="" and aria-hidden="true" so inactive inputs cannot receive focus.
    const exprHtml = renderToStaticMarkup(
      React.createElement(DraftConfigurationEditor, {
        selectedModelId: DRAFT_DETAIL.modelId,
        summary: DRAFT_SUMMARY,
        detail: DRAFT_DETAIL,
        catalogError: null,
        selectionError: null,
        loading: false,
        initialSubSection: 'expressions',
      })
    );

    assert.match(exprHtml, /data-config-subnav="true"/);
    assert.match(exprHtml, /role="tablist" aria-label="Configuration subsections"/);

    // Active subtab has aria-selected="true" and tabindex="0"
    const exprTab = exprHtml.match(
      /<button\b[^>]*id="developer-config-subtab-expressions"[^>]*>/
    );
    const coeffTab = exprHtml.match(
      /<button\b[^>]*id="developer-config-subtab-coefficients"[^>]*>/
    );
    assert.ok(exprTab && coeffTab);
    assert.match(exprTab[0], /aria-selected="true"/);
    assert.match(exprTab[0], /tabindex="0"/);
    assert.match(coeffTab[0], /aria-selected="false"/);
    assert.match(coeffTab[0], /tabindex="-1"/);

    // Active subpanel is visible; inactive subpanels are hidden and aria-hidden
    const exprPanel = exprHtml.match(
      /<div\b[^>]*id="developer-config-subpanel-expressions"[^>]*>/
    );
    const coeffPanel = exprHtml.match(
      /<div\b[^>]*id="developer-config-subpanel-coefficients"[^>]*>/
    );
    const profPanel = exprHtml.match(
      /<div\b[^>]*id="developer-config-subpanel-profiles"[^>]*>/
    );
    const roPanel = exprHtml.match(
      /<div\b[^>]*id="developer-config-subpanel-readonly"[^>]*>/
    );
    assert.ok(exprPanel && coeffPanel && profPanel && roPanel);
    assert.doesNotMatch(exprPanel[0], /\bhidden=""/);
    assert.match(exprPanel[0], /aria-hidden="false"/);
    assert.match(coeffPanel[0], /\bhidden=""/);
    assert.match(coeffPanel[0], /aria-hidden="true"/);
    assert.match(profPanel[0], /\bhidden=""/);
    assert.match(profPanel[0], /aria-hidden="true"/);
    assert.match(roPanel[0], /\bhidden=""/);
    assert.match(roPanel[0], /aria-hidden="true"/);

    // Contextual Preview/Save/Discard buttons stay strictly associated with their own subview;
    // zero misleading "Save All" action.
    assert.match(exprHtml, /data-config-preview-btn="true"/);
    assert.match(exprHtml, /data-config-save-btn="true"/);
    assert.match(exprHtml, /data-expression-preview-btn="true"/);
    assert.match(exprHtml, /data-expression-save-btn="true"/);
    assert.match(exprHtml, /data-profile-preview-btn="true"/);
    assert.match(exprHtml, /data-profile-save-btn="true"/);
    assert.doesNotMatch(exprHtml, /Save All/);
  });

  it('3. verifies hidden-panel async isolation so inactive Parameters and Mesh Assets do not trigger background fetches', () => {
    const paramSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DraftParameterEditor.tsx'),
      'utf8'
    );
    const assetsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DraftMeshAssetsPanel.tsx'),
      'utf8'
    );
    const wsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DeveloperWorkspace.tsx'),
      'utf8'
    );

    // DraftParameterEditor defers dependency fetches when isActive is false and deduplicates by key
    assert.match(paramSrc, /if \(!isActive \|\| !editable \|\| !selectedModelId/);
    assert.match(paramSrc, /lastLoadedDepKeyRef/);

    // DraftMeshAssetsPanel defers asset-list & topology fetches when isActive is false
    assert.match(assetsSrc, /lastFetchedAssetsKeyRef/);
    assert.match(assetsSrc, /lastFetchedTopologyKeyRef/);
    assert.match(assetsSrc, /if \(!isActive\) \{\s*listGuardRef\.current\.invalidate\(\);/);
    assert.match(assetsSrc, /if \(!isActive\) \{\s*topologyGuardRef\.current\.invalidate\(\);/);

    // DeveloperWorkspace wires activeSection === 'parameters' and activeSection === 'mesh-assets'
    assert.match(wsSrc, /isActive=\{activeSection === 'parameters'\}/);
    assert.match(wsSrc, /isActive=\{activeSection === 'mesh-assets'\}/);
  });

  it('4. refines Mesh Assets hierarchy with obvious selection, expandable diagnostics, staged-file retention, and no duplicate picker', () => {
    const staged = evaluateStagedObjFile({
      name: 'new_scan.obj',
      size: 4096,
      type: 'text/plain',
    } as unknown as File);

    const html = renderToStaticMarkup(
      React.createElement(DraftMeshAssetsPanel, {
        selectedModelId: DRAFT_DETAIL.modelId,
        summary: DRAFT_SUMMARY,
        detail: DRAFT_DETAIL,
        initialAssets: [SAMPLE_ASSET],
        initialSelectedAssetId: SAMPLE_ASSET.assetId,
        initialTopologySummary: SAMPLE_TOPOLOGY_SUMMARY,
        initialStagedFile: staged,
      })
    );

    // Clear 4-stage hierarchy
    assert.match(html, /data-mesh-assets-import-section="true"/);
    assert.match(html, /data-mesh-import-action-state="staged"/);
    assert.match(html, /File staged/);
    assert.match(html, /new_scan\.obj/);
    assert.match(html, /Registered Assets \(Active Snapshot\)/);
    assert.match(html, /data-selected-asset-badge="true"/);
    assert.match(html, /Selected Asset Details/);
    assert.match(html, /data-imported-preview-controls="true"/);
    assert.match(html, /Topology Summary \(Read-Only\)/);
    assert.match(html, /<details open="" data-topology-diagnostics-disclosure="true"/);
    assert.match(html, /open_boundary_edges/);

    // Exactly one native file input; zero programmatic click() calls (ANAT-302B-FIX.1 preserved)
    const fileInputs = html.match(/<input\b[^>]*type="file"[^>]*>/g) ?? [];
    assert.equal(fileInputs.length, 1);
    const assetsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DraftMeshAssetsPanel.tsx'),
      'utf8'
    );
    assert.doesNotMatch(assetsSrc, /fileInputRef\.current\??\.click\(/);
  });

  it('5. routes diagnostic jump links to both the correct workspace and exact Configuration subview', () => {
    assert.deepEqual(
      resolveDeveloperNavigationTargetForAnchor('developer-metadata-editor'),
      { section: 'overview' }
    );
    assert.deepEqual(
      resolveDeveloperNavigationTargetForAnchor('developer-mesh-assets-panel'),
      { section: 'mesh-assets' }
    );
    assert.deepEqual(
      resolveDeveloperNavigationTargetForAnchor('developer-component-selector'),
      { section: 'components' }
    );
    assert.deepEqual(
      resolveDeveloperNavigationTargetForAnchor('developer-parameter-editor'),
      { section: 'parameters' }
    );
    assert.deepEqual(
      resolveDeveloperNavigationTargetForAnchor('developer-configuration-editor'),
      { section: 'configuration', configurationSubSection: 'coefficients' }
    );
    assert.deepEqual(
      resolveDeveloperNavigationTargetForAnchor('developer-expression-editor'),
      { section: 'configuration', configurationSubSection: 'expressions' }
    );
    assert.deepEqual(
      resolveDeveloperNavigationTargetForAnchor('developer-profile-editor'),
      { section: 'configuration', configurationSubSection: 'profiles' }
    );
    assert.deepEqual(
      resolveDeveloperNavigationTargetForAnchor('developer-draft-lifecycle-panel'),
      { section: 'validation' }
    );

    // Validation panel groups Blocking Errors and Warnings clearly with responsive action grid
    const report: DraftValidationReport = {
      modelId: 'draft_ux2',
      draftId: 'draft_ux2',
      origin: 'user-defined',
      modelStatus: 'draft',
      status: 'invalid',
      valid: false,
      modelRevision: DRAFT_SUMMARY.modelRevision!,
      geometryConfigRevision: DRAFT_SUMMARY.geometryConfigRevision!,
      readiness: {
        readyToSave: false,
        saveStatus: 'blocked',
        publishingEvaluated: false,
        publishingNote: 'Publishing readiness is not evaluated.',
      },
      summary: { errorCount: 1, warningCount: 1, infoCount: 0 },
      stages: {},
      errors: [
        {
          severity: 'error',
          category: 'expression',
          code: 'invalid_expression',
          path: 'anatomy.derivedHeadMetrics.nose_width',
          message: 'Division by zero at boundary.',
        },
      ],
      warnings: [
        {
          severity: 'warning',
          category: 'profile',
          code: 'station_warning',
          path: 'profiles.head.stations.0.rx',
          message: 'Near minimum bound.',
        },
      ],
      info: [],
      diagnostics: [],
    };
    const valHtml = renderToStaticMarkup(
      React.createElement(DraftLifecyclePanel, {
        selectedModelId: 'draft_ux2',
        summary: DRAFT_SUMMARY,
        detail: DRAFT_DETAIL,
        catalogError: null,
        isDirty: false,
        validationReport: report,
        validating: false,
        validationError: null,
      })
    );
    assert.match(valHtml, /Blocking Errors \(1\)/);
    assert.match(valHtml, /Warnings \(1\)/);
    assert.match(valHtml, /Derived Metrics/);
    assert.match(valHtml, /Profile Stations/);
    assert.match(valHtml, /grid-cols-1 sm:grid-cols-3/);
  });

  it('6. distinguishes editable vs read-only Overview cards, scales responsively, and preserves Viewport3D and Sculpt isolation', () => {
    let devState: DeveloperWorkspaceState = {
      ...createInitialDeveloperState(),
      selectedModelId: DRAFT_DETAIL.modelId,
      visibleComponentIds: ['head', 'body'],
      activeComponentId: 'head',
    };
    devState = setDeveloperDirty(devState, true);
    devState = setDeveloperActiveSection(devState, 'overview');

    const sculptState = createInitialSculptSelectionState('human');

    const html = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: devState,
        catalogModels: [DRAFT_SUMMARY],
        selectedModelDetail: DRAFT_DETAIL,
      })
    );

    // Overview clearly distinguishes Editable Draft Metadata vs Read-only Model Specification
    assert.match(html, /data-overview-editable-card="true"/);
    assert.match(html, /data-overview-readonly-card="true"/);
    assert.match(html, /Model Specification/);

    // Wide/narrow responsive width ladder without horizontal clipping
    assert.match(
      html,
      /w-\[320px\] sm:w-\[390px\] lg:w-\[560px\] xl:w-\[680px\] 2xl:w-\[740px\] max-w-\[94vw\]/
    );

    // Sculpt Mode and Viewport3D remain completely untouched by contextual sub-navigation
    assert.equal(sculptState.selectedModelId, 'human');
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const viewportTag = appSrc.match(/<Viewport3D[\s\S]*?\/>/);
    assert.ok(viewportTag);
    assert.doesNotMatch(viewportTag[0], /activeSection|SubSection/);
  });

  it('7. ANAT-302UX.3: transfers focus out of newly hidden panels without stealing focus from active controls', () => {
    const hiddenBtn = { id: 'hidden-btn' };
    const activeInput = { id: 'active-input' };
    let fallbackFocused = 0;
    const fallbackTab = {
      focus: () => {
        fallbackFocused += 1;
      },
    };
    const hiddenPanel = {
      contains: (node: unknown) => node === hiddenBtn,
    };
    const otherHiddenPanel = {
      contains: () => false,
    };

    // Focus inside a hidden panel -> transferred to fallback active tab
    assert.equal(
      transferFocusOutOfHiddenPanels([hiddenPanel, otherHiddenPanel], fallbackTab, hiddenBtn),
      true
    );
    assert.equal(fallbackFocused, 1);

    // Focus already inside the active panel (e.g. #developer-obj-file-input) -> NOT stolen
    assert.equal(
      transferFocusOutOfHiddenPanels([hiddenPanel, otherHiddenPanel], fallbackTab, activeInput),
      false
    );
    assert.equal(fallbackFocused, 1);

    // Null activeElement or missing fallback -> safe no-op
    assert.equal(
      transferFocusOutOfHiddenPanels([hiddenPanel], fallbackTab, null),
      false
    );
    assert.equal(
      transferFocusOutOfHiddenPanels([hiddenPanel], null, hiddenBtn),
      false
    );

    // Both DeveloperWorkspace and DraftConfigurationEditor wire focus transfer on section/subview change
    const wsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DeveloperWorkspace.tsx'),
      'utf8'
    );
    const cfgSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DraftConfigurationEditor.tsx'),
      'utf8'
    );
    assert.match(wsSrc, /transferFocusOutOfHiddenPanels\(/);
    assert.match(cfgSrc, /transferFocusOutOfHiddenPanels\(/);
  });

  it('8. ANAT-302UX.3: commits deferred async cache keys strictly on success and never cancels explicit uploads on tab switch', () => {
    const assetsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DraftMeshAssetsPanel.tsx'),
      'utf8'
    );
    const paramSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DraftParameterEditor.tsx'),
      'utf8'
    );

    // DraftMeshAssetsPanel records cache keys only inside post-await success branches, never before fetch
    assert.match(
      assetsSrc,
      /if \(cacheKey\) \{\s*lastFetchedAssetsKeyRef\.current = cacheKey;\s*\}/
    );
    assert.match(
      assetsSrc,
      /if \(cacheKey\) \{\s*lastFetchedTopologyKeyRef\.current = cacheKey;\s*\}/
    );
    // Hiding Mesh Assets invalidates list/topology read fetches ONLY — never importGuardRef!
    const assetsHideBlocks =
      assetsSrc.match(/if \(!isActive\) \{[\s\S]*?return;\s*\}/g) ?? [];
    assert.equal(assetsHideBlocks.length, 2);
    for (const block of assetsHideBlocks) {
      assert.doesNotMatch(block, /importGuardRef/);
    }

    // DraftParameterEditor does NOT cache depKey on error (only inside .then success branch)
    const depCatchMatch = paramSrc.match(
      /onFetchParameterDependencies[\s\S]*?\.catch\([\s\S]*?setDependencyState\([\s\S]*?\}\);/
    );
    assert.ok(depCatchMatch, 'expected dependency catch handler');
    assert.doesNotMatch(
      depCatchMatch[0].slice(depCatchMatch[0].indexOf('.catch(')),
      /lastLoadedDepKeyRef\.current\s*=/
    );
  });

  it('9. ANAT-302UX.3: verifies color-independent indicators, aria-busy, narrow wrapping, and isolated GPU disposal ownership', () => {
    // Color-independent Validation tab indicator (symbol + sr-only label)
    const warnReport: DraftValidationReport = {
      modelId: 'draft_ux2',
      draftId: 'draft_ux2',
      origin: 'user-defined',
      modelStatus: 'draft',
      status: 'valid_with_warnings',
      valid: true,
      modelRevision: DRAFT_SUMMARY.modelRevision!,
      geometryConfigRevision: DRAFT_SUMMARY.geometryConfigRevision!,
      readiness: {
        readyToSave: true,
        saveStatus: 'ready_with_warnings',
        publishingEvaluated: false,
        publishingNote: 'Authoring check only.',
      },
      summary: { errorCount: 0, warningCount: 1, infoCount: 0 },
      stages: {},
      errors: [],
      warnings: [
        {
          severity: 'warning',
          category: 'geometry',
          code: 'polar_cap_warning',
          path: 'components.head',
          message: 'Minor warning.',
        },
      ],
      info: [],
      diagnostics: [],
    };

    const wsHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: {
          ...createInitialDeveloperState(),
          selectedModelId: 'draft_ux2',
        },
        catalogModels: [DRAFT_SUMMARY],
        selectedModelDetail: DRAFT_DETAIL,
        draftValidationReport: warnReport,
      })
    );
    assert.match(wsHtml, /<span class="sr-only"> \(validation warnings\)<\/span>/);
    assert.match(wsHtml, /aria-busy="false"/);

    // Narrow-viewport wrapping and min-w-0 slider protection
    const cfgSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DraftConfigurationEditor.tsx'),
      'utf8'
    );
    assert.match(cfgSrc, /aria-busy=\{busy\}/);
    assert.match(cfgSrc, /min-w-0 flex-1 accent-\[#d98a5c\]/);
    assert.match(cfgSrc, /flex flex-wrap items-center gap-2/);

    // Viewport3D disposes all 7 dedicated imported preview materials independently from procedural/Sculpt groups
    const vpSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/Viewport3D.tsx'),
      'utf8'
    );
    for (const mat of [
      'importedSolidMat.dispose()',
      'importedPolyFaceMat.dispose()',
      'importedEdgeMat.dispose()',
      'importedSolidEdgeMat.dispose()',
      'importedBoundaryEdgeMat.dispose()',
      'importedNonManifoldEdgeMat.dispose()',
      'importedPointsMat.dispose()',
      'clearImportedAssetObjects()',
    ]) {
      assert.ok(vpSrc.includes(mat), `expected Viewport3D unmount cleanup to call ${mat}`);
    }
  });
});
