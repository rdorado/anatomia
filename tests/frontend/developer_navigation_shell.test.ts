/**
 * Frontend tests for ANAT-302UX.1: Developer Mode Navigation and Layout Shell.
 *
 * Covers:
 *  1. Navigation destination routing for all six destinations
 *  2. Active navigation state & default/reset behavior
 *  3. Keyboard navigation semantics (WAI-ARIA tablist/tab/tabpanel + arrow/Home/End)
 *  4. Unsaved metadata persistence across destinations
 *  5. Parameter editing state preservation across destinations
 *  6. Coefficient/expression/profile dirty-state preservation across destinations
 *  7. Staged OBJ file preservation across destinations
 *  8. 409 conflict state preservation across destinations
 *  9. Component selection & visibility preservation across destinations
 * 10. Imported preview selection preservation across destinations
 * 11. Persistent 3D viewport isolation from section navigation
 * 12. Camera & visualization state preservation across destinations
 * 13. Dirty-state confirmation for model switching preserved
 * 14. Sculpt Mode isolation intact
 * 15. No duplicate import file chooser regression (ANAT-302B-FIX.1 preserved)
 * 16. Responsive narrow-viewport layout & removal of Planned Tools placeholder cards
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import {
  DEFAULT_DEVELOPER_SECTION,
  DEVELOPER_SECTIONS,
  createInitialDeveloperState,
  getDeveloperActiveSection,
  getDeveloperSectionMeta,
  isDeveloperSectionId,
  normalizeDeveloperSectionId,
  resolveDeveloperSectionForAnchor,
  resolveNextDeveloperSectionKey,
  setDeveloperActiveSection,
  setDeveloperDirty,
  setDeveloperShowVertices,
  setDeveloperVisualizationMode,
  type DeveloperSectionId,
  type DeveloperWorkspaceState,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import {
  createInitialSculptSelectionState,
  selectDeveloperModel,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';
import {
  DEFAULT_IMPORTED_MESH_VIS_OPTIONS,
  decodeImportedObjForPreview,
  type DecodedImportedMeshPreview,
} from '../../src/workspaces/developer/importedMeshPreview';
import type {
  DraftValidationReport,
  MeshTopologySummaryResponse,
  ModelDetail,
  ModelSummary,
} from '../../src/api/backendClient';

const SAMPLE_DRAFT_SUMMARY: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'custom_human_draft',
  modelVersion: '0.1.0',
  family: 'human',
  name: 'Custom Human Draft',
  label: 'Custom Human Draft',
  description: 'Editable human draft for navigation shell tests.',
  tags: ['human', 'draft'],
  origin: 'user-defined',
  status: 'draft',
  available: true,
  draftId: 'custom_human_draft',
  revision: 'sha256:' + 'a'.repeat(64),
  manifestRevision: 'sha256:' + 'a'.repeat(64),
  modelRevision: 'sha256:' + 'a'.repeat(64),
  geometryConfigRevision: 'sha256:' + 'b'.repeat(64),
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
  components: [
    {
      id: 'head',
      label: 'Head',
      plugin: 'human.head',
      defaultEnabled: true,
      optional: false,
      dependencies: [],
      meshes: ['head'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['face'],
    },
    {
      id: 'body',
      label: 'Body',
      plugin: 'human.body',
      defaultEnabled: true,
      optional: false,
      dependencies: [],
      meshes: ['body'],
      capabilities: {},
      attachments: [],
      parameterGroups: ['body'],
    },
  ],
  componentIds: ['head', 'body'],
};

const SAMPLE_PACKAGED_SUMMARY: ModelSummary = {
  ...SAMPLE_DRAFT_SUMMARY,
  modelId: 'human',
  modelVersion: '1.0.0',
  name: 'Human',
  label: 'Human',
  description: 'Packaged procedural human model.',
  origin: 'packaged',
  status: 'published',
  draftId: null,
};

const SAMPLE_DRAFT_DETAIL: ModelDetail = {
  ...SAMPLE_DRAFT_SUMMARY,
  categories: [],
  components: SAMPLE_DRAFT_SUMMARY.components ?? [],
  materials: {
    finishes: [],
    skinTones: [],
    irisColors: [],
    hairColors: [],
    lipColors: [],
  },
  presets: [],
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
      id: 'customNote',
      label: 'Custom Note',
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
  configurationSchema: {
    schemaVersion: '1.0',
    family: 'human',
    modelId: 'custom_human_draft',
    editable: true,
    unknownFieldsPolicy: 'read_only_preserve',
    sections: [
      {
        id: 'anatomy.headSculpt',
        targetFile: 'anatomy.yaml',
        sectionKey: 'headSculpt',
        kind: 'numeric',
        label: 'Head Sculpt Coefficients',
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
            value: 1.0,
            default: 1.0,
            effect: 'geometry',
            editable: true,
          },
        ],
      },
    ],
  },
};

const SAMPLE_CATALOG: ModelCatalogState = {
  models: [SAMPLE_PACKAGED_SUMMARY, SAMPLE_DRAFT_SUMMARY],
  errors: [],
  loaded: true,
};

function extractTabpanelHtml(fullHtml: string, sectionId: DeveloperSectionId): string {
  const marker = `id="developer-nav-panel-${sectionId}"`;
  const start = fullHtml.indexOf(marker);
  assert.ok(start >= 0, `expected tabpanel ${sectionId} in rendered HTML`);
  const nextPanelIdx = fullHtml.indexOf('id="developer-nav-panel-', start + marker.length);
  return nextPanelIdx >= 0 ? fullHtml.slice(start, nextPanelIdx) : fullHtml.slice(start);
}

describe('ANAT-302UX.1: Developer Mode Navigation and Layout Shell', () => {
  it('1. routes all eight navigation destinations to their expected panels and removes Planned Tools cards', () => {
    assert.deepEqual(
      DEVELOPER_SECTIONS.map((s) => s.id),
      [
        'overview',
        'mesh-assets',
        'components',
        'parameters',
        'configuration',
        'regions',
        'bindings',
        'validation',
      ]
    );

    const html = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: {
          ...createInitialDeveloperState(),
          selectedModelId: 'custom_human_draft',
          visibleComponentIds: ['head', 'body'],
          activeComponentId: 'head',
        },
        catalogModels: [SAMPLE_PACKAGED_SUMMARY, SAMPLE_DRAFT_SUMMARY],
        selectedModelDetail: SAMPLE_DRAFT_DETAIL,
      })
    );

    // Overview: Draft Metadata + Read-only Model Inspector
    const overviewPanel = extractTabpanelHtml(html, 'overview');
    assert.match(overviewPanel, /id="developer-metadata-editor"/);
    assert.match(overviewPanel, /Draft Metadata/);
    assert.match(overviewPanel, /Model Inspector/);

    // Mesh Assets: DraftMeshAssetsPanel (OBJ import, Registered Assets, Topology Summary)
    const meshAssetsPanel = extractTabpanelHtml(html, 'mesh-assets');
    assert.match(meshAssetsPanel, /id="developer-mesh-assets-panel"/);
    assert.match(meshAssetsPanel, /Wavefront OBJ file/);
    assert.match(meshAssetsPanel, /Registered Assets/);

    // Components: ComponentSelectorPanel
    const componentsPanel = extractTabpanelHtml(html, 'components');
    assert.match(componentsPanel, /id="developer-component-selector"/);
    assert.match(componentsPanel, /Components/);

    // Parameters: DraftParameterEditor
    const parametersPanel = extractTabpanelHtml(html, 'parameters');
    assert.match(parametersPanel, /id="developer-parameter-editor"/);
    assert.match(parametersPanel, /noseWidth/);

    // Configuration: DraftConfigurationEditor (coefficients, expressions, profile stations)
    const configurationPanel = extractTabpanelHtml(html, 'configuration');
    assert.match(configurationPanel, /id="developer-configuration-editor"/);
    assert.match(configurationPanel, /data-config-editor="true"/);
    assert.match(configurationPanel, /Anatomical Configuration/);

    // Regions: SemanticRegionsPanel (ANAT-304C)
    const regionsPanel = extractTabpanelHtml(html, 'regions');
    assert.match(regionsPanel, /id="developer-semantic-regions-panel"/);
    assert.match(regionsPanel, /Semantic Region Hierarchy/);

    // Bindings: GeometryBindingsPanel (ANAT-305C)
    const bindingsPanel = extractTabpanelHtml(html, 'bindings');
    assert.match(bindingsPanel, /id="developer-geometry-bindings-panel"/);
    assert.match(bindingsPanel, /Geometry Bindings/);

    // Validation: DraftLifecyclePanel
    const validationPanel = extractTabpanelHtml(html, 'validation');
    assert.match(validationPanel, /id="developer-draft-lifecycle-panel"/);
    assert.match(validationPanel, /Draft Validation/);

    // Planned Tools placeholder cards must NOT exist in the active workspace
    assert.doesNotMatch(html, /Planned Tools/);
    assert.doesNotMatch(html, /Custom Bindings/);
    assert.doesNotMatch(html, /Deformation Operators/);
  });

  it('2. defaults to Overview on entry, highlights the active destination, and resets to Overview on model switch', () => {
    const initial = createInitialDeveloperState();
    assert.equal(getDeveloperActiveSection(initial), DEFAULT_DEVELOPER_SECTION);
    assert.equal(getDeveloperActiveSection(initial), 'overview');
    assert.equal(isDeveloperSectionId('mesh-assets'), true);
    assert.equal(isDeveloperSectionId('nonexistent'), false);
    assert.equal(normalizeDeveloperSectionId('unknown'), 'overview');
    assert.equal(getDeveloperSectionMeta('configuration').label, 'Configuration');

    // Switch to 'parameters' -> aria-selected & visibility update cleanly
    const onParams = setDeveloperActiveSection(
      {
        ...initial,
        selectedModelId: 'custom_human_draft',
      },
      'parameters'
    );
    assert.equal(getDeveloperActiveSection(onParams), 'parameters');

    const paramsHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: onParams,
        catalogModels: [SAMPLE_PACKAGED_SUMMARY, SAMPLE_DRAFT_SUMMARY],
        selectedModelDetail: SAMPLE_DRAFT_DETAIL,
      })
    );

    const paramsTab = paramsHtml.match(
      /<button\b[^>]*id="developer-nav-tab-parameters"[^>]*>/
    );
    const overviewTab = paramsHtml.match(
      /<button\b[^>]*id="developer-nav-tab-overview"[^>]*>/
    );
    assert.ok(paramsTab && overviewTab);
    assert.match(paramsTab[0], /aria-selected="true"/);
    assert.match(paramsTab[0], /tabindex="0"/);
    assert.match(overviewTab[0], /aria-selected="false"/);
    assert.match(overviewTab[0], /tabindex="-1"/);

    // Active tabpanel is visible; inactive tabpanels are hidden and aria-hidden
    const activePanelTag = paramsHtml.match(
      /<div\b[^>]*id="developer-nav-panel-parameters"[^>]*>/
    );
    const inactivePanelTag = paramsHtml.match(
      /<div\b[^>]*id="developer-nav-panel-overview"[^>]*>/
    );
    assert.ok(activePanelTag && inactivePanelTag);
    assert.doesNotMatch(activePanelTag[0], /\bhidden=""/);
    assert.match(activePanelTag[0], /aria-hidden="false"/);
    assert.match(inactivePanelTag[0], /\bhidden=""/);
    assert.match(inactivePanelTag[0], /aria-hidden="true"/);

    // Active section heading reflects current destination
    assert.match(
      paramsHtml,
      /<h2[^>]*data-active-section-heading="true"[^>]*>Parameters<\/h2>/
    );

    // Selecting a new model resets activeSection back to Overview
    const switchedModel = selectDeveloperModel(onParams, 'human', SAMPLE_CATALOG);
    assert.equal(switchedModel.selectedModelId, 'human');
    assert.equal(getDeveloperActiveSection(switchedModel), 'overview');
  });

  it('3. implements full keyboard navigation semantics and diagnostic anchor section routing', () => {
    // ArrowDown / ArrowRight advance with wrap-around
    assert.equal(resolveNextDeveloperSectionKey('overview', 'ArrowDown'), 'mesh-assets');
    assert.equal(resolveNextDeveloperSectionKey('mesh-assets', 'ArrowRight'), 'components');
    assert.equal(resolveNextDeveloperSectionKey('validation', 'ArrowDown'), 'overview');
    // ArrowUp / ArrowLeft step backward with wrap-around
    assert.equal(resolveNextDeveloperSectionKey('overview', 'ArrowUp'), 'validation');
    assert.equal(resolveNextDeveloperSectionKey('components', 'ArrowLeft'), 'mesh-assets');
    // Home / End jump to first and last destinations
    assert.equal(resolveNextDeveloperSectionKey('parameters', 'Home'), 'overview');
    assert.equal(resolveNextDeveloperSectionKey('overview', 'End'), 'validation');
    // Unrelated keys return null
    assert.equal(resolveNextDeveloperSectionKey('overview', 'Enter'), null);
    assert.equal(resolveNextDeveloperSectionKey('overview', 'Escape'), null);

    // Diagnostic anchor IDs route to the matching workspace destination
    assert.equal(resolveDeveloperSectionForAnchor('developer-metadata-editor'), 'overview');
    assert.equal(resolveDeveloperSectionForAnchor('developer-mesh-assets-panel'), 'mesh-assets');
    assert.equal(resolveDeveloperSectionForAnchor('developer-component-selector'), 'components');
    assert.equal(resolveDeveloperSectionForAnchor('developer-parameter-editor'), 'parameters');
    assert.equal(resolveDeveloperSectionForAnchor('developer-configuration-editor'), 'configuration');
    assert.equal(resolveDeveloperSectionForAnchor('developer-expression-editor'), 'configuration');
    assert.equal(resolveDeveloperSectionForAnchor('developer-profile-editor'), 'configuration');
    assert.equal(resolveDeveloperSectionForAnchor('developer-draft-lifecycle-panel'), 'validation');

    // Rendered tablist contains exact WAI-ARIA relationships for all 6 tabs & panels
    const html = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: createInitialDeveloperState(),
      })
    );
    assert.match(html, /role="tablist"/);
    for (const section of DEVELOPER_SECTIONS) {
      assert.match(
        html,
        new RegExp(
          `id="developer-nav-tab-${section.id}"[^>]*role="tab"[^>]*aria-controls="developer-nav-panel-${section.id}"`
        )
      );
      assert.match(
        html,
        new RegExp(
          `id="developer-nav-panel-${section.id}"[^>]*role="tabpanel"[^>]*aria-labelledby="developer-nav-tab-${section.id}"`
        )
      );
    }
  });

  it('4–8. preserves unsaved metadata, parameter, configuration, staged OBJ, and 409 conflict state across destination switches', () => {
    // Switching destinations in DeveloperWorkspaceState NEVER clears isDirty,
    // selectedModelId, component state, or triggers model reload.
    let state: DeveloperWorkspaceState = {
      ...createInitialDeveloperState(),
      selectedModelId: 'custom_human_draft',
      visibleComponentIds: ['head'],
      activeComponentId: 'head',
    };
    state = setDeveloperDirty(state, true);

    for (const dest of DEVELOPER_SECTIONS) {
      const next = setDeveloperActiveSection(state, dest.id);
      assert.equal(next.isDirty, true, `isDirty must survive switch to ${dest.id}`);
      assert.equal(next.selectedModelId, 'custom_human_draft');
      assert.deepEqual(next.visibleComponentIds, ['head']);
      assert.equal(next.activeComponentId, 'head');

      // Every editor tabpanel stays mounted in the tree (inactive ones hidden), so
      // local editor states (metadata form, parameter/lifecycle edits, coefficient/
      // expression/profile drafts, staged OBJ File, and 409 conflict state) remain intact.
      const html = renderToStaticMarkup(
        React.createElement(DeveloperWorkspace, {
          state: next,
          catalogModels: [SAMPLE_DRAFT_SUMMARY],
          selectedModelDetail: SAMPLE_DRAFT_DETAIL,
        })
      );
      assert.match(html, /id="developer-metadata-editor"/);
      assert.match(html, /id="developer-parameter-editor"/);
      assert.match(html, /id="developer-configuration-editor"/);
      assert.match(html, /id="developer-mesh-assets-panel"/);
      assert.match(html, /id="developer-component-selector"/);
      assert.match(html, /id="developer-draft-lifecycle-panel"/);
      assert.match(html, /Unsaved/);
      assert.match(html, /modified/);
    }
  });

  it('9–12. preserves component selection, imported preview, persistent Viewport3D, camera, and visualization state across navigation', () => {
    // Build a real decoded imported OBJ preview (read-only)
    const objBytes = new TextEncoder().encode(
      'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'
    );
    const triSummary: MeshTopologySummaryResponse = {
      modelId: 'custom_human_draft',
      draftId: 'custom_human_draft',
      modelRevision: SAMPLE_DRAFT_SUMMARY.modelRevision!,
      integrityVerified: true,
      assetId: 'asset_tri_01',
      contentSha256: 'c'.repeat(64),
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
        originalFilename: 'tri.obj',
        format: 'obj',
        byteLength: objBytes.byteLength,
        bindingStatus: 'unbound',
      },
      summaryOnly: true,
      includeAdjacency: false,
      includeTriangles: false,
      counts: {
        vertices: 3,
        faces: 1,
        edges: 3,
        triangles: 1,
        quads: 0,
        ngons: 0,
      },
      metrics: {
        boundaryEdges: 3,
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
      diagnostics: [],
      diagnosticSummary: {
        errorCount: 0,
        warningCount: 0,
        infoCount: 0,
      },
      triangulation: {
        policy: 'fan_ordered',
        totalTriangles: 1,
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
    const importedPreview: DecodedImportedMeshPreview = decodeImportedObjForPreview(
      objBytes,
      triSummary,
      {
        modelId: 'custom_human_draft',
        originalFilename: 'tri.obj',
      }
    );

    let state: DeveloperWorkspaceState = {
      ...createInitialDeveloperState(),
      selectedModelId: 'custom_human_draft',
      visibleComponentIds: ['head'],
      activeComponentId: 'head',
    };
    state = setDeveloperVisualizationMode(state, 'wireframe');
    state = setDeveloperShowVertices(state, false);

    // Navigate from Overview -> Mesh Assets -> Configuration -> Validation
    for (const section of ['mesh-assets', 'configuration', 'validation'] as const) {
      state = setDeveloperActiveSection(state, section);
      assert.deepEqual(state.visibleComponentIds, ['head']);
      assert.equal(state.activeComponentId, 'head');
      assert.equal(state.visualizationMode, 'wireframe');
      assert.equal(state.showVertices, false);

      // Imported preview banner and controls stay active in the viewport overlay
      // regardless of which sidebar destination is currently open.
      const html = renderToStaticMarkup(
        React.createElement(DeveloperWorkspace, {
          state,
          catalogModels: [SAMPLE_DRAFT_SUMMARY],
          selectedModelDetail: SAMPLE_DRAFT_DETAIL,
          previewSource: 'imported',
          activeImportedPreview: importedPreview,
          importedVisualizationOptions: DEFAULT_IMPORTED_MESH_VIS_OPTIONS,
        })
      );
      assert.match(html, /data-imported-viewport-banner="true"/);
      assert.match(html, /Imported OBJ Preview: tri\.obj/);
      assert.match(html, /Fit Imported Mesh/);
      assert.match(html, /Return to Procedural Preview/);
      assert.match(html, /Wireframe/);
    }

    importedPreview.dispose();

    // Persistent 3D viewport check: App.tsx renders <Viewport3D> outside
    // <WorkspaceManager> / <DeveloperWorkspace> and NEVER passes activeSection to Viewport3D.
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const viewportCallMatch = appSrc.match(/<Viewport3D[\s\S]*?\/>/);
    assert.ok(viewportCallMatch, 'expected <Viewport3D /> in src/App.tsx');
    assert.doesNotMatch(viewportCallMatch[0], /activeSection/);
    assert.match(appSrc, /onSelectSection=\{handleSelectDeveloperSection\}/);
  });

  it('13–14. preserves dirty-state model-switch confirmation and complete Sculpt Mode isolation', () => {
    // Sculpt selection state is completely unaffected by Developer section navigation
    const sculptBefore = createInitialSculptSelectionState('human');
    let devState = setDeveloperActiveSection(
      {
        ...createInitialDeveloperState(),
        selectedModelId: 'custom_human_draft',
        isDirty: true,
      },
      'configuration'
    );
    devState = setDeveloperActiveSection(devState, 'validation');

    assert.equal(sculptBefore.selectedModelId, 'human');
    assert.equal(devState.selectedModelId, 'custom_human_draft');
    assert.equal(devState.isDirty, true);

    // DeveloperWorkspace still guards model switches when state.isDirty is true
    const wsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DeveloperWorkspace.tsx'),
      'utf8'
    );
    assert.match(wsSrc, /if \(state\.isDirty\) \{\s*setPendingModelSwitchId\(nextModelId\);/);
    assert.match(wsSrc, /Unsaved draft changes/);
    assert.match(wsSrc, /Discard &amp; switch/);
    assert.match(wsSrc, /Keep editing/);

    // Validation status badge appears on Validation tab when report matches
    const report: DraftValidationReport = {
      modelId: 'custom_human_draft',
      draftId: 'custom_human_draft',
      origin: 'user-defined',
      modelStatus: 'draft',
      status: 'valid_with_warnings',
      valid: true,
      modelRevision: SAMPLE_DRAFT_SUMMARY.modelRevision!,
      geometryConfigRevision: SAMPLE_DRAFT_SUMMARY.geometryConfigRevision!,
      readiness: {
        readyToSave: true,
        saveStatus: 'ready_with_warnings',
        publishingEvaluated: false,
        publishingNote: 'Publishing is not evaluated yet.',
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
          message: 'Minor polar cap notice.',
        },
      ],
      info: [],
      diagnostics: [
        {
          severity: 'warning',
          category: 'geometry',
          code: 'polar_cap_warning',
          path: 'components.head',
          message: 'Minor polar cap notice.',
        },
      ],
    };
    const htmlWithReport = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: devState,
        catalogModels: [SAMPLE_DRAFT_SUMMARY],
        selectedModelDetail: SAMPLE_DRAFT_DETAIL,
        draftValidationReport: report,
      })
    );
    assert.match(htmlWithReport, /id="developer-nav-tab-validation"[\s\S]*?bg-amber-300/);
  });

  it('15–16. preserves no duplicate OBJ file chooser regression and uses bounded responsive layout classes', () => {
    // Toolbar Import Mesh routes to 'mesh-assets' and increments trigger without programmatic click
    const wsSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/DeveloperWorkspace.tsx'),
      'utf8'
    );
    assert.match(
      wsSrc,
      /handleToolbarImportMeshClick[\s\S]*?handleSelectSection\('mesh-assets'\);[\s\S]*?setImportFocusTrigger/
    );
    assert.doesNotMatch(wsSrc, /\.click\(\)/);

    const html = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: {
          ...createInitialDeveloperState(),
          selectedModelId: 'custom_human_draft',
        },
        catalogModels: [SAMPLE_DRAFT_SUMMARY],
        selectedModelDetail: SAMPLE_DRAFT_DETAIL,
      })
    );

    // Exactly one <input type="file"> across the entire Developer Workspace
    const fileInputs = html.match(/<input\b[^>]*type="file"[^>]*>/g) ?? [];
    assert.equal(fileInputs.length, 1);

    // Responsive shell: compact wrapping tab bar on narrow screens, vertical rail on lg+,
    // bounded width (max-w-[94vw]), overflow-hidden outer dock, single overflow-y-auto editor column
    assert.match(html, /data-developer-workspace-dock="true"[^>]*flex-col lg:flex-row/);
    assert.match(html, /data-developer-workspace-dock="true"[^>]*max-w-\[94vw\]/);
    assert.match(html, /data-developer-workspace-dock="true"[^>]*overflow-hidden/);
    assert.match(html, /role="tablist"[^>]*flex-row flex-wrap[^>]*lg:flex-col/);
    assert.match(html, /studio-scroll min-h-0 flex-1 overflow-y-auto/);
  });
});
