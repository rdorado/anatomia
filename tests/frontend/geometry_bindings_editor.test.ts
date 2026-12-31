/**
 * Frontend unit & SSR tests for ANAT-305C: Developer Mode Geometry Binding Editor.
 *
 * Covers:
 *  1. Eight workspace destinations (incl. 'bindings'), WAI-ARIA tabs/panels, keyboard navigation,
 *     diagnostic jump ('geometry_bindings'), and wired toolbar Bindings button (leaving other planned tools disabled)
 *  2. Region, asset, and element-kind filtering + bounded element-ID display (no unbounded DOM dumps)
 *  3. Strict selection scope & bounds validation (workspace, draft, region, asset, active complete preview,
 *     hash/schema match, non-empty selection, canonical v:/e:/f: bounds)
 *  4. Selection-to-create payload builder (user-specified bindingId, rejects invalid/reserved/duplicate IDs
 *     and exact duplicates, permits cross-region overlap)
 *  5. Add/remove/replace membership payload builders (immutable scope checks, canonical numeric sorting)
 *  6. Empty replacement & remove-final rejection (`empty_binding_not_allowed`, never auto-deletes)
 *  7. Immutable binding identity fields rendered read-only in GeometryBindingsPanel
 *  8. No-op detection (`willBeNoOp` for add-existing, remove-absent, identical-replace)
 *  9. Explicit delete payload & inline confirmation + bounded bulk operation validator
 * 10. Read-only protection for packaged/published/deprecated/broken models
 * 11. HTTP 409 revision_conflict recovery state preserving pending intent & selection
 * 12. Stale/aborted async guard & duplicate-submission guard
 * 13. Hidden-panel fetch deferral (`isActive` gate, success-only cache key commit, abort-on-hide)
 * 14. Dirty-state isolation (viewport picking never marks draft dirty; pending authoring intent does)
 * 15. Selection/picking/overlay preservation, camera/preview & Sculpt Mode isolation, zero selection persistence
 * 16. Region deletion dependency status reporting (bound vs unbound)
 * 17. Accessibility semantics, color-independent indicators, and responsive layout classes
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import DeveloperToolbar from '../../src/workspaces/developer/DeveloperToolbar';
import GeometryBindingsPanel from '../../src/workspaces/developer/GeometryBindingsPanel';
import {
  DEVELOPER_SECTIONS,
  createInitialDeveloperState,
  isDeveloperSectionId,
  resolveDeveloperNavigationTargetForAnchor,
  resolveNextDeveloperSectionKey,
  setDeveloperActiveSection,
  setDeveloperDirty,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import { resolveDiagnosticEditorTarget } from '../../src/workspaces/developer/draftLifecycle';
import {
  MAX_BULK_BINDING_OPERATIONS,
  MAX_DISPLAYED_ELEMENT_IDS,
  buildCreateGeometryBindingPayload,
  buildDeleteGeometryBindingPayload,
  buildMembershipUpdatePayload,
  createGeometryBindingAsyncGuard,
  createGeometryBindingConflictState,
  createGeometryBindingSubmissionGuard,
  filterGeometryBindings,
  formatBoundedElementIdSummary,
  getGeometryBindingsReadOnlyReason,
  getRegionBindingDependencyStatus,
  isGeometryBindingRevisionConflict,
  isGeometryBindingsEditable,
  reconcileSelectedBindingId,
  resolveBindingsToolbarState,
  validateBindingIdInput,
  validateBulkBindingOperations,
  validateSelectionForBindingAssignment,
} from '../../src/workspaces/developer/geometryBindings';
import {
  addGeometryElement,
  createEmptyGeometrySelection,
  selectGeometryElement,
  setGeometrySelectionScope,
  type GeometryElementKind,
  type GeometryElementReference,
  type GeometrySelectionScope,
} from '../../src/workspaces/developer/geometrySelection';
import {
  decodeImportedObjForPreview,
  type DecodedImportedMeshPreview,
} from '../../src/workspaces/developer/importedMeshPreview';
import {
  GeometryBindingApiError,
  type GeometryBindingDependencyIndex,
  type GeometryBindingDocumentResponse,
  type GeometryBindingRecord,
  type MeshAssetRecord,
  type MeshTopologySummaryResponse,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
  type SemanticRegionDocumentResponse,
  type SemanticRegionRecord,
} from '../../src/api/backendClient';

const SAMPLE_OBJ = [
  'v 0.0 0.0 0.0',
  'v 1.0 0.0 0.0',
  'v 1.0 1.0 0.0',
  'v 0.0 1.0 0.0',
  'v 2.0 0.5 0.0',
  'f 1 2 3 4',
  'f 2 5 3',
].join('\n');

const ASSET_HASH = '1'.repeat(64);
const ASSET_ID = 'asset_obj_1111111111111111';
const REV_1 = 'sha256:' + 'a'.repeat(64);
const REV_2 = 'sha256:' + 'b'.repeat(64);
const GEOM_REV = 'sha256:' + 'c'.repeat(64);

const PACKAGED_HUMAN_SUMMARY: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'human',
  modelVersion: '1.0.0',
  family: 'human',
  name: 'Human',
  label: 'Human',
  description: 'Packaged human model.',
  tags: ['human'],
  origin: 'packaged',
  status: 'published',
  available: true,
  revision: REV_1,
  manifestRevision: REV_1,
  modelRevision: REV_1,
  geometryConfigRevision: GEOM_REV,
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
  components: [],
  componentIds: ['head', 'body'],
};

const EDITABLE_DRAFT_SUMMARY: ModelSummary = {
  ...PACKAGED_HUMAN_SUMMARY,
  modelId: 'draft_bindings_test',
  draftId: 'draft_bindings_test',
  name: 'Draft Bindings Test',
  label: 'Draft Bindings Test',
  origin: 'user-defined',
  status: 'draft',
};

const PUBLISHED_USER_SUMMARY: ModelSummary = {
  ...EDITABLE_DRAFT_SUMMARY,
  modelId: 'published_bindings_test',
  status: 'published',
};

const DEPRECATED_USER_SUMMARY: ModelSummary = {
  ...EDITABLE_DRAFT_SUMMARY,
  modelId: 'deprecated_bindings_test',
  status: 'deprecated',
};

const BROKEN_CATALOG_ERROR: ModelCatalogError = {
  modelId: 'broken_bindings_test',
  code: 'draft_validation_failed',
  origin: 'user-defined',
  error: 'Draft YAML failed validation',
};

const EDITABLE_DRAFT_DETAIL: ModelDetail = {
  ...EDITABLE_DRAFT_SUMMARY,
  components: [],
  parameters: [],
  categories: [],
  materials: {
    finishes: [],
    skinTones: [],
    irisColors: [],
    hairColors: [],
    lipColors: [],
  },
  presets: [],
};

const SAMPLE_REGIONS: SemanticRegionRecord[] = [
  {
    regionId: 'region_right_hand',
    name: 'Right Hand',
    parentRegionId: null,
    description: 'Right hand root region',
    order: 0,
  },
  {
    regionId: 'region_index_finger',
    name: 'Index Finger',
    parentRegionId: 'region_right_hand',
    description: 'Index finger sub-region',
    order: 0,
  },
];

const SAMPLE_REGIONS_DOC: SemanticRegionDocumentResponse = {
  modelId: 'draft_bindings_test',
  modelVersion: '1.0.0',
  modelRevision: REV_1,
  schemaVersion: '1.0',
  count: SAMPLE_REGIONS.length,
  regions: SAMPLE_REGIONS,
};

const SAMPLE_ASSET: MeshAssetRecord = {
  assetId: ASSET_ID,
  contentSha256: ASSET_HASH,
  format: 'obj',
  storagePath: `assets/${ASSET_HASH}.obj`,
  originalFilename: 'hand_quad.obj',
  byteLength: Buffer.byteLength(SAMPLE_OBJ, 'utf8'),
  importedAt: '2026-01-01T00:00:00Z',
  validationStatus: 'valid',
  metadataSchemaVersion: '1.0',
  bindingStatus: 'unbound',
  metadata: {
    vertexCount: 5,
    faceCount: 2,
    triangleCount: 3,
    normalCount: 0,
    texcoordCount: 0,
    quadCount: 1,
    ngonCount: 0,
    degenerateFaceCount: 0,
    duplicateVertexCount: 0,
    triangulationPolicy: 'fan_ordered',
  },
};

const SAMPLE_TOPOLOGY_SUMMARY: MeshTopologySummaryResponse = {
  modelId: 'draft_bindings_test',
  draftId: 'draft_bindings_test',
  modelRevision: REV_1,
  integrityVerified: true,
  assetId: ASSET_ID,
  contentSha256: ASSET_HASH,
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
    originalFilename: 'hand_quad.obj',
    format: 'obj',
    byteLength: Buffer.byteLength(SAMPLE_OBJ, 'utf8'),
    bindingStatus: 'unbound',
  },
  summaryOnly: true,
  includeAdjacency: false,
  includeTriangles: false,
  counts: {
    vertices: 5,
    faces: 2,
    edges: 6,
    triangles: 3,
    quads: 1,
    ngons: 0,
  },
  metrics: {
    boundaryEdges: 5,
    manifoldInteriorEdges: 1,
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
    eulerAssumptions: 'single manifold component',
  },
  diagnostics: [],
  diagnosticSummary: {
    errorCount: 0,
    warningCount: 0,
    infoCount: 0,
  },
  triangulation: {
    policy: 'fan_ordered',
    totalTriangles: 3,
    identityNote: 'fan triangulation preserves source polygon identity',
    triangles: [],
  },
  pagination: {
    offset: 0,
    limit: 0,
    maxLimit: 1000,
    elementKind: 'all',
    truncated: false,
  },
};

function makeDecodedImportedPreview(
  overrides?: Partial<DecodedImportedMeshPreview>
): DecodedImportedMeshPreview {
  const bytes = new TextEncoder().encode(SAMPLE_OBJ);
  const base = decodeImportedObjForPreview(bytes, SAMPLE_TOPOLOGY_SUMMARY, {
    modelId: 'draft_bindings_test',
    originalFilename: 'hand_quad.obj',
  });
  return overrides ? { ...base, ...overrides } : base;
}

const SAMPLE_SCOPE: GeometrySelectionScope = {
  modelId: 'draft_bindings_test',
  assetId: ASSET_ID,
  contentSha256: ASSET_HASH,
  topologySchemaVersion: '1.0',
  bounds: {
    vertexCount: 5,
    edgeCount: 6,
    faceCount: 2,
  },
};

function makeRef(kind: GeometryElementKind, elementId: string): GeometryElementReference {
  return {
    assetId: ASSET_ID,
    contentSha256: ASSET_HASH,
    topologySchemaVersion: '1.0',
    elementKind: kind,
    elementId,
  };
}

const SAMPLE_BINDINGS: GeometryBindingRecord[] = [
  {
    bindingId: 'bind_hand_verts',
    regionId: 'region_right_hand',
    assetId: ASSET_ID,
    contentSha256: ASSET_HASH,
    topologySchemaVersion: '1.0',
    elementKind: 'vertex',
    elementIds: ['v:0', 'v:2', 'v:4'],
    elementCount: 3,
  },
  {
    bindingId: 'bind_hand_faces',
    regionId: 'region_right_hand',
    assetId: ASSET_ID,
    contentSha256: ASSET_HASH,
    topologySchemaVersion: '1.0',
    elementKind: 'face',
    elementIds: ['f:0'],
    elementCount: 1,
  },
];

const SAMPLE_DEPS: GeometryBindingDependencyIndex = {
  summary: {
    totalBindings: 2,
    totalElementReferences: 4,
    boundRegionCount: 1,
    boundAssetCount: 1,
    countsByKind: { vertex: 3, edge: 0, face: 1 },
    protectedRegionIds: ['region_right_hand'],
    protectedAssetIds: [ASSET_ID],
  },
  byRegion: {
    region_right_hand: {
      regionId: 'region_right_hand',
      bindingIds: ['bind_hand_faces', 'bind_hand_verts'],
      assetIds: [ASSET_ID],
      elementCounts: { vertex: 3, edge: 0, face: 1, total: 4 },
      bindingCount: 2,
      deletable: false,
      blockingReason: 'Referenced by 2 geometry bindings.',
    },
  },
  byAsset: {
    [ASSET_ID]: {
      assetId: ASSET_ID,
      bindingIds: ['bind_hand_faces', 'bind_hand_verts'],
      regionIds: ['region_right_hand'],
      elementCounts: { vertex: 3, edge: 0, face: 1, total: 4 },
      bindingCount: 2,
      deletable: false,
      blockingReason: 'Referenced by 2 geometry bindings.',
    },
  },
  byBinding: {
    bind_hand_verts: {
      bindingId: 'bind_hand_verts',
      regionId: 'region_right_hand',
      assetId: ASSET_ID,
      contentSha256: ASSET_HASH,
      topologySchemaVersion: '1.0',
      elementKind: 'vertex',
      elementCount: 3,
    },
    bind_hand_faces: {
      bindingId: 'bind_hand_faces',
      regionId: 'region_right_hand',
      assetId: ASSET_ID,
      contentSha256: ASSET_HASH,
      topologySchemaVersion: '1.0',
      elementKind: 'face',
      elementCount: 1,
    },
  },
};

const SAMPLE_BINDING_DOC: GeometryBindingDocumentResponse = {
  modelId: 'draft_bindings_test',
  draftId: 'draft_bindings_test',
  modelVersion: '1.0.0',
  modelRevision: REV_1,
  geometryConfigRevision: GEOM_REV,
  schemaVersion: '1.0',
  hasDocument: true,
  count: 2,
  totalCount: 2,
  filteredCount: 2,
  bindings: SAMPLE_BINDINGS,
  pagination: {
    offset: 0,
    limit: 2,
    returned: 2,
    total: 2,
    hasMore: false,
    nextOffset: null,
  },
  dependencies: SAMPLE_DEPS,
  validation: {
    valid: true,
    diagnostics: [],
  },
};

describe('ANAT-305C: Developer Mode Geometry Binding Editor', () => {
  it('1. integrates eighth Bindings destination with WAI-ARIA tabs, diagnostic jump, and wired Bindings toolbar button', () => {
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
    assert.equal(isDeveloperSectionId('bindings'), true);
    assert.equal(resolveNextDeveloperSectionKey('regions', 'ArrowDown'), 'bindings');
    assert.equal(resolveNextDeveloperSectionKey('bindings', 'ArrowDown'), 'validation');
    assert.equal(resolveNextDeveloperSectionKey('validation', 'ArrowUp'), 'bindings');
    assert.equal(resolveNextDeveloperSectionKey('bindings', 'ArrowUp'), 'regions');
    assert.equal(
      resolveDeveloperNavigationTargetForAnchor('developer-geometry-bindings-panel').section,
      'bindings'
    );

    const diagTarget = resolveDiagnosticEditorTarget({
      severity: 'error',
      code: 'binding_missing_region',
      category: 'geometry_bindings',
      path: 'geometry_bindings.yaml:bindings[0].regionId',
      message: 'Binding references missing region',
    });
    assert.equal(diagTarget?.anchorId, 'developer-geometry-bindings-panel');
    assert.equal(diagTarget?.sectionId, 'bindings');

    // Toolbar Bindings state helper
    assert.equal(resolveBindingsToolbarState({ selectedModelId: null }).enabled, false);
    assert.equal(
      resolveBindingsToolbarState({
        selectedModelId: 'draft_bindings_test',
        summary: EDITABLE_DRAFT_SUMMARY,
      }).enabled,
      true
    );
    const packagedToolbarState = resolveBindingsToolbarState({
      selectedModelId: 'human',
      summary: PACKAGED_HUMAN_SUMMARY,
    });
    assert.equal(packagedToolbarState.enabled, true);
    assert.match(packagedToolbarState.reason, /read-only/i);

    const onBindings = setDeveloperActiveSection(
      {
        ...createInitialDeveloperState(),
        selectedModelId: 'draft_bindings_test',
      },
      'bindings'
    );
    const html = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: onBindings,
        catalogModels: [PACKAGED_HUMAN_SUMMARY, EDITABLE_DRAFT_SUMMARY],
        selectedModelDetail: EDITABLE_DRAFT_DETAIL,
        initialGeometryBindingsDocument: SAMPLE_BINDING_DOC,
        initialSemanticRegionDocument: SAMPLE_REGIONS_DOC,
        initialGeometryBindingAssets: [SAMPLE_ASSET],
      })
    );

    const bindingsTab = html.match(/<button\b[^>]*id="developer-nav-tab-bindings"[^>]*>/);
    const bindingsPanel = html.match(/<div\b[^>]*id="developer-nav-panel-bindings"[^>]*>/);
    const overviewPanel = html.match(/<div\b[^>]*id="developer-nav-panel-overview"[^>]*>/);
    assert.ok(bindingsTab && bindingsPanel && overviewPanel);
    assert.match(bindingsTab[0], /aria-selected="true"/);
    assert.match(bindingsTab[0], /aria-controls="developer-nav-panel-bindings"/);
    assert.doesNotMatch(bindingsPanel[0], /\bhidden=""/);
    assert.match(bindingsPanel[0], /aria-hidden="false"/);
    assert.match(overviewPanel[0], /\bhidden=""/);
    assert.match(overviewPanel[0], /aria-hidden="true"/);
    assert.match(html, /id="developer-geometry-bindings-panel"/);

    // Toolbar Bindings button is enabled when a model is selected, while remaining 3 planned tools stay disabled
    const toolbarBindingsBtn = html.match(/<button\b[^>]*data-toolbar-bindings="true"[^>]*>/);
    assert.ok(toolbarBindingsBtn);
    assert.doesNotMatch(toolbarBindingsBtn[0], /\bdisabled=""/);
    assert.match(toolbarBindingsBtn[0], /aria-pressed="true"/);

    const plannedButtons = html.match(/<button\b[^>]*data-planned-tool="true"[^>]*>/g) ?? [];
    assert.equal(plannedButtons.length, 3);
    for (const btn of plannedButtons) {
      assert.match(btn, /\bdisabled=""/);
      assert.match(btn, /aria-disabled="true"/);
    }

    // Without a selected model, toolbar Bindings button is disabled cleanly
    const disabledToolbar = renderToStaticMarkup(React.createElement(DeveloperToolbar));
    const disabledBindingsBtn = disabledToolbar.match(
      /<button\b[^>]*data-toolbar-bindings="true"[^>]*>/
    );
    assert.ok(disabledBindingsBtn);
    assert.match(disabledBindingsBtn[0], /\bdisabled=""/);
  });

  it('2. filters bindings by region, asset, and element kind and bounds element-ID rendering', () => {
    assert.equal(
      filterGeometryBindings(SAMPLE_BINDINGS, { regionId: '', assetId: '', elementKind: 'all' })
        .length,
      2
    );
    assert.equal(
      filterGeometryBindings(SAMPLE_BINDINGS, {
        regionId: 'region_right_hand',
        assetId: '',
        elementKind: 'all',
      }).length,
      2
    );
    assert.equal(
      filterGeometryBindings(SAMPLE_BINDINGS, {
        regionId: 'region_index_finger',
        assetId: '',
        elementKind: 'all',
      }).length,
      0
    );
    assert.equal(
      filterGeometryBindings(SAMPLE_BINDINGS, {
        regionId: '',
        assetId: ASSET_ID,
        elementKind: 'all',
      }).length,
      2
    );
    assert.equal(
      filterGeometryBindings(SAMPLE_BINDINGS, {
        regionId: '',
        assetId: '',
        elementKind: 'vertex',
      }).length,
      1
    );
    assert.equal(
      filterGeometryBindings(SAMPLE_BINDINGS, {
        regionId: '',
        assetId: '',
        elementKind: 'edge',
      }).length,
      0
    );

    // Bounded element ID display avoids dumping 10,000 IDs into DOM
    const hugeIds = Array.from({ length: 10_000 }, (_, i) => `v:${i}`);
    const bounded = formatBoundedElementIdSummary(hugeIds);
    assert.equal(bounded.visibleIds.length, MAX_DISPLAYED_ELEMENT_IDS);
    assert.equal(bounded.hiddenCount, 10_000 - MAX_DISPLAYED_ELEMENT_IDS);
    assert.equal(bounded.totalCount, 10_000);
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.visibleIds[0], 'v:0');
    assert.equal(
      bounded.visibleIds[MAX_DISPLAYED_ELEMENT_IDS - 1],
      `v:${MAX_DISPLAYED_ELEMENT_IDS - 1}`
    );

    // Reconcile selected binding ID deterministically
    assert.equal(reconcileSelectedBindingId('bind_hand_faces', SAMPLE_BINDINGS), 'bind_hand_faces');
    assert.equal(reconcileSelectedBindingId('deleted_id', SAMPLE_BINDINGS), 'bind_hand_verts');
    assert.equal(reconcileSelectedBindingId('bind_hand_verts', []), null);
  });

  it('3. enforces strict selection scope, active preview integrity, and canonical bounds validation', () => {
    const preview = makeDecodedImportedPreview();
    let selection = setGeometrySelectionScope(createEmptyGeometrySelection(), SAMPLE_SCOPE);
    selection = selectGeometryElement(selection, makeRef('vertex', 'v:0'));
    selection = addGeometryElement(selection, makeRef('vertex', 'v:3'));

    const validResult = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: preview,
      geometrySelection: selection,
    });
    assert.equal(validResult.eligible, true);
    if (validResult.eligible) {
      assert.deepEqual(validResult.elementIds, ['v:0', 'v:3']);
      assert.equal(validResult.contentSha256, ASSET_HASH);
      assert.equal(validResult.topologySchemaVersion, '1.0');
    }

    // Rejects Sculpt Mode
    const sculptRes = validateSelectionForBindingAssignment({
      workspace: 'sculpt',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: preview,
      geometrySelection: selection,
    });
    assert.equal(sculptRes.eligible, false);
    if (!sculptRes.eligible) assert.equal(sculptRes.reasonCode, 'wrong_workspace');

    // Rejects read-only model
    const roRes = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: false,
      selectedModelId: 'human',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: preview,
      geometrySelection: selection,
    });
    assert.equal(roRes.eligible, false);
    if (!roRes.eligible) assert.equal(roRes.reasonCode, 'not_editable');

    // Rejects procedural preview mode
    const procRes = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'procedural',
      activeImportedPreview: preview,
      geometrySelection: selection,
    });
    assert.equal(procRes.eligible, false);
    if (!procRes.eligible) assert.equal(procRes.reasonCode, 'inactive_imported_preview');

    // Rejects partial inspection preview
    const partialPreview = makeDecodedImportedPreview({ isPartial: true });
    const partialRes = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: partialPreview,
      geometrySelection: selection,
    });
    assert.equal(partialRes.eligible, false);
    if (!partialRes.eligible) assert.equal(partialRes.reasonCode, 'partial_preview_blocked');

    // Rejects disposed preview
    const disposedPreview = makeDecodedImportedPreview();
    disposedPreview.dispose();
    const disposedRes = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: disposedPreview,
      geometrySelection: selection,
    });
    assert.equal(disposedRes.eligible, false);
    if (!disposedRes.eligible) assert.equal(disposedRes.reasonCode, 'disposed_preview');

    // Rejects mismatched content hash between asset and selection scope
    const staleScope: GeometrySelectionScope = {
      ...SAMPLE_SCOPE,
      contentSha256: '9'.repeat(64),
    };
    const staleHashSelection = selectGeometryElement(
      setGeometrySelectionScope(createEmptyGeometrySelection(), staleScope),
      { ...makeRef('vertex', 'v:0'), contentSha256: '9'.repeat(64) }
    );
    const staleRes = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: preview,
      geometrySelection: staleHashSelection,
    });
    assert.equal(staleRes.eligible, false);
    if (!staleRes.eligible) assert.equal(staleRes.reasonCode, 'scope_mismatch');

    // Rejects empty selection for target element kind
    const emptyKindRes = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'face',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: preview,
      geometrySelection: selection, // only vertices selected
    });
    assert.equal(emptyKindRes.eligible, false);
    if (!emptyKindRes.eligible) assert.equal(emptyKindRes.reasonCode, 'empty_selection');

    // Rejects out-of-bounds canonical element IDs
    const oobSelection = {
      ...selection,
      selectedVertexIds: ['v:0', 'v:99'],
    };
    const oobRes = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: preview,
      geometrySelection: oobSelection,
    });
    assert.equal(oobRes.eligible, false);
    if (!oobRes.eligible) assert.equal(oobRes.reasonCode, 'invalid_or_oob_element_id');

    // Rejects mixed-kind IDs
    const mixedSelection = {
      ...selection,
      selectedVertexIds: ['v:0', 'f:0'],
    };
    const mixedRes = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: preview,
      geometrySelection: mixedSelection,
    });
    assert.equal(mixedRes.eligible, false);
    if (!mixedRes.eligible) assert.equal(mixedRes.reasonCode, 'invalid_or_oob_element_id');
  });

  it('4. builds Create Binding payloads with explicit bindingId validation and allows cross-region overlap', () => {
    assert.ok(validateBindingIdInput('', SAMPLE_BINDINGS));
    assert.ok(validateBindingIdInput('BadUpper', SAMPLE_BINDINGS));
    assert.ok(validateBindingIdInput('constructor', SAMPLE_BINDINGS));
    assert.ok(validateBindingIdInput('bind_hand_verts', SAMPLE_BINDINGS));
    assert.equal(validateBindingIdInput('bind_finger_verts', SAMPLE_BINDINGS), null);

    const preview = makeDecodedImportedPreview();
    let selection = setGeometrySelectionScope(createEmptyGeometrySelection(), SAMPLE_SCOPE);
    selection = selectGeometryElement(selection, makeRef('vertex', 'v:4'));
    selection = addGeometryElement(selection, makeRef('vertex', 'v:0'));
    selection = addGeometryElement(selection, makeRef('vertex', 'v:2'));

    const sameRegionSel = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_right_hand',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: preview,
      geometrySelection: selection,
    });
    assert.equal(sameRegionSel.eligible, true);
    if (!sameRegionSel.eligible) return;

    // Exact duplicate record (same region + asset + hash + schema + kind + identical elementIds) is rejected
    const exactDup = buildCreateGeometryBindingPayload({
      expectedModelRevision: REV_1,
      bindingId: 'bind_hand_verts_copy',
      selection: sameRegionSel,
      existingBindings: SAMPLE_BINDINGS,
    });
    assert.equal(exactDup.ok, false);
    if (!exactDup.ok) assert.equal(exactDup.code, 'duplicate_binding_record');

    // Same elements bound to a DIFFERENT region (cross-region overlap) IS allowed
    const otherRegionSel = validateSelectionForBindingAssignment({
      workspace: 'developer',
      editable: true,
      selectedModelId: 'draft_bindings_test',
      targetRegionId: 'region_index_finger',
      targetAssetId: ASSET_ID,
      elementKind: 'vertex',
      regions: SAMPLE_REGIONS,
      assets: [SAMPLE_ASSET],
      previewSource: 'imported',
      activeImportedPreview: preview,
      geometrySelection: selection,
    });
    assert.equal(otherRegionSel.eligible, true);
    if (!otherRegionSel.eligible) return;

    const crossRegion = buildCreateGeometryBindingPayload({
      expectedModelRevision: REV_1,
      bindingId: 'bind_finger_verts',
      selection: otherRegionSel,
      existingBindings: SAMPLE_BINDINGS,
    });
    assert.equal(crossRegion.ok, true);
    if (crossRegion.ok) {
      assert.deepEqual(crossRegion.payload, {
        expectedModelRevision: REV_1,
        bindingId: 'bind_finger_verts',
        regionId: 'region_index_finger',
        assetId: ASSET_ID,
        contentSha256: ASSET_HASH,
        topologySchemaVersion: '1.0',
        elementKind: 'vertex',
        elementIds: ['v:0', 'v:2', 'v:4'], // canonically sorted
      });
    }
  });

  it('5, 6, 8. validates add/remove/replace payloads, blocks remove-final empty bindings, and detects no-ops', () => {
    const preview = makeDecodedImportedPreview();
    const targetBinding = SAMPLE_BINDINGS[0]; // bind_hand_verts: v:0, v:2, v:4

    const makeEligible = (ids: string[]) => {
      let s = setGeometrySelectionScope(createEmptyGeometrySelection(), SAMPLE_SCOPE);
      s = selectGeometryElement(s, makeRef('vertex', ids[0]));
      for (let i = 1; i < ids.length; i += 1) {
        s = addGeometryElement(s, makeRef('vertex', ids[i]));
      }
      const res = validateSelectionForBindingAssignment({
        workspace: 'developer',
        editable: true,
        selectedModelId: 'draft_bindings_test',
        targetRegionId: 'region_right_hand',
        targetAssetId: ASSET_ID,
        elementKind: 'vertex',
        regions: SAMPLE_REGIONS,
        assets: [SAMPLE_ASSET],
        previewSource: 'imported',
        activeImportedPreview: preview,
        geometrySelection: s,
      });
      assert.equal(res.eligible, true);
      if (!res.eligible) throw new Error('expected eligible');
      return res;
    };

    // Add new vertex v:1
    const addRes = buildMembershipUpdatePayload({
      expectedModelRevision: REV_1,
      binding: targetBinding,
      operation: 'add',
      selection: makeEligible(['v:1']),
      existingBindings: SAMPLE_BINDINGS,
    });
    assert.equal(addRes.ok, true);
    if (addRes.ok) {
      assert.equal(addRes.willBeNoOp, false);
      assert.equal(addRes.resultingCount, 4);
    }

    // Add already-present vertex v:0 -> valid no-op
    const addNoOp = buildMembershipUpdatePayload({
      expectedModelRevision: REV_1,
      binding: targetBinding,
      operation: 'add',
      selection: makeEligible(['v:0']),
      existingBindings: SAMPLE_BINDINGS,
    });
    assert.equal(addNoOp.ok, true);
    if (addNoOp.ok) assert.equal(addNoOp.willBeNoOp, true);

    // Remove absent vertex v:3 -> valid no-op
    const removeNoOp = buildMembershipUpdatePayload({
      expectedModelRevision: REV_1,
      binding: targetBinding,
      operation: 'remove',
      selection: makeEligible(['v:3']),
      existingBindings: SAMPLE_BINDINGS,
    });
    assert.equal(removeNoOp.ok, true);
    if (removeNoOp.ok) assert.equal(removeNoOp.willBeNoOp, true);

    // Remove subset (v:2) -> leaves 2 elements
    const removeSubset = buildMembershipUpdatePayload({
      expectedModelRevision: REV_1,
      binding: targetBinding,
      operation: 'remove',
      selection: makeEligible(['v:2']),
      existingBindings: SAMPLE_BINDINGS,
    });
    assert.equal(removeSubset.ok, true);
    if (removeSubset.ok) {
      assert.equal(removeSubset.willBeNoOp, false);
      assert.equal(removeSubset.resultingCount, 2);
    }

    // Remove ALL existing elements -> rejected with empty_binding_not_allowed (never auto-deletes)
    const removeAll = buildMembershipUpdatePayload({
      expectedModelRevision: REV_1,
      binding: targetBinding,
      operation: 'remove',
      selection: makeEligible(['v:0', 'v:2', 'v:4']),
      existingBindings: SAMPLE_BINDINGS,
    });
    assert.equal(removeAll.ok, false);
    if (!removeAll.ok) {
      assert.equal(removeAll.code, 'empty_binding_not_allowed');
      assert.match(removeAll.error, /Delete Binding/i);
    }

    // Replace with identical set -> valid no-op
    const replaceNoOp = buildMembershipUpdatePayload({
      expectedModelRevision: REV_1,
      binding: targetBinding,
      operation: 'replace',
      selection: makeEligible(['v:0', 'v:2', 'v:4']),
      existingBindings: SAMPLE_BINDINGS,
    });
    assert.equal(replaceNoOp.ok, true);
    if (replaceNoOp.ok) assert.equal(replaceNoOp.willBeNoOp, true);

    // Replace with new non-empty set (v:3, v:1) -> sorted canonically
    const replaceValid = buildMembershipUpdatePayload({
      expectedModelRevision: REV_1,
      binding: targetBinding,
      operation: 'replace',
      selection: makeEligible(['v:3', 'v:1']),
      existingBindings: SAMPLE_BINDINGS,
    });
    assert.equal(replaceValid.ok, true);
    if (replaceValid.ok) {
      assert.equal(replaceValid.willBeNoOp, false);
      assert.deepEqual(replaceValid.payload.elementIds, ['v:1', 'v:3']);
    }

    // Immutable scope mismatch (binding bound to another asset) rejected
    const foreignBinding: GeometryBindingRecord = {
      ...targetBinding,
      assetId: 'asset_obj_other_0000000000',
    };
    const foreignRes = buildMembershipUpdatePayload({
      expectedModelRevision: REV_1,
      binding: foreignBinding,
      operation: 'add',
      selection: makeEligible(['v:1']),
      existingBindings: SAMPLE_BINDINGS,
    });
    assert.equal(foreignRes.ok, false);
    if (!foreignRes.ok) assert.equal(foreignRes.code, 'binding_scope_mismatch');
  });

  it('7 & 9. renders immutable identity fields read-only, delete/replace controls, and enforces bulk limits', () => {
    const preview = makeDecodedImportedPreview();
    let selection = setGeometrySelectionScope(createEmptyGeometrySelection(), SAMPLE_SCOPE);
    selection = selectGeometryElement(selection, makeRef('vertex', 'v:1'));

    const html = renderToStaticMarkup(
      React.createElement(GeometryBindingsPanel, {
        selectedModelId: 'draft_bindings_test',
        summary: EDITABLE_DRAFT_SUMMARY,
        detail: EDITABLE_DRAFT_DETAIL,
        isActive: true,
        previewSource: 'imported',
        activeImportedPreview: preview,
        geometrySelection: selection,
        initialBindingsDocument: SAMPLE_BINDING_DOC,
        initialRegionsDocument: SAMPLE_REGIONS_DOC,
        initialAssets: [SAMPLE_ASSET],
        initialSelectedBindingId: 'bind_hand_verts',
      })
    );

    assert.match(html, /bind_hand_verts/);
    assert.match(html, /immutable after creation/i);
    assert.match(html, /session-local and is never saved automatically/i);
    assert.match(html, /Add Selected/);
    assert.match(html, /Remove Selected/);
    assert.match(html, /Replace With Selection/);
    assert.match(html, /Delete Binding/);

    // Explicit delete payload
    const delPayload = buildDeleteGeometryBindingPayload(REV_1);
    assert.equal(delPayload.ok, true);
    if (delPayload.ok) {
      assert.deepEqual(delPayload.payload, { expectedModelRevision: REV_1 });
    }

    // Bulk batch validator limits & conflict detection
    assert.equal(validateBulkBindingOperations([]).valid, false);
    const tooManyOps = Array.from({ length: MAX_BULK_BINDING_OPERATIONS + 1 }, (_, i) => ({
      operation: 'delete' as const,
      bindingId: `bind_${i}`,
    }));
    assert.equal(validateBulkBindingOperations(tooManyOps).valid, false);
    assert.equal(
      validateBulkBindingOperations([
        { operation: 'delete', bindingId: 'bind_same' },
        { operation: 'delete', bindingId: 'bind_same' },
      ]).valid,
      false
    );
    assert.equal(
      validateBulkBindingOperations([
        { operation: 'add', bindingId: 'bind_a', elementIds: ['v:0'] },
        { operation: 'delete', bindingId: 'bind_b' },
      ]).valid,
      true
    );
  });

  it('10. enforces read-only protection for packaged, published, deprecated, and broken models', () => {
    assert.equal(
      isGeometryBindingsEditable({
        selectedModelId: 'draft_bindings_test',
        summary: EDITABLE_DRAFT_SUMMARY,
      }),
      true
    );
    assert.equal(
      isGeometryBindingsEditable({
        selectedModelId: 'human',
        summary: PACKAGED_HUMAN_SUMMARY,
      }),
      false
    );
    assert.equal(
      isGeometryBindingsEditable({
        selectedModelId: 'published_bindings_test',
        summary: PUBLISHED_USER_SUMMARY,
      }),
      false
    );
    assert.equal(
      isGeometryBindingsEditable({
        selectedModelId: 'deprecated_bindings_test',
        summary: DEPRECATED_USER_SUMMARY,
      }),
      false
    );
    assert.equal(
      isGeometryBindingsEditable({
        selectedModelId: 'broken_bindings_test',
        catalogError: BROKEN_CATALOG_ERROR,
      }),
      false
    );
    assert.match(
      getGeometryBindingsReadOnlyReason({
        selectedModelId: 'human',
        summary: PACKAGED_HUMAN_SUMMARY,
      }) ?? '',
      /packaged/i
    );
    assert.match(
      getGeometryBindingsReadOnlyReason({
        selectedModelId: 'published_bindings_test',
        summary: PUBLISHED_USER_SUMMARY,
      }) ?? '',
      /published/i
    );
    assert.match(
      getGeometryBindingsReadOnlyReason({
        selectedModelId: 'deprecated_bindings_test',
        summary: DEPRECATED_USER_SUMMARY,
      }) ?? '',
      /deprecated/i
    );
    assert.match(
      getGeometryBindingsReadOnlyReason({
        selectedModelId: 'broken_bindings_test',
        catalogError: BROKEN_CATALOG_ERROR,
      }) ?? '',
      /failed validation/i
    );

    const readOnlyHtml = renderToStaticMarkup(
      React.createElement(GeometryBindingsPanel, {
        selectedModelId: 'human',
        summary: PACKAGED_HUMAN_SUMMARY,
        isActive: true,
        geometrySelection: createEmptyGeometrySelection(),
        initialBindingsDocument: {
          ...SAMPLE_BINDING_DOC,
          modelId: 'human',
          draftId: null,
        },
        initialRegionsDocument: {
          ...SAMPLE_REGIONS_DOC,
          modelId: 'human',
        },
        initialAssets: [SAMPLE_ASSET],
      })
    );
    assert.match(readOnlyHtml, /Packaged models are read-only/i);
    assert.doesNotMatch(readOnlyHtml, /Create Binding from Selection/);
    assert.doesNotMatch(readOnlyHtml, /Add Selected/);
    assert.doesNotMatch(readOnlyHtml, /Remove Selected/);
    assert.doesNotMatch(readOnlyHtml, /Replace With Selection/);
    assert.doesNotMatch(readOnlyHtml, /Delete Binding/);
  });

  it('11 & 12. handles HTTP 409 revision conflict recovery, async abort guards, and duplicate-submission prevention', () => {
    const conflictErr = new GeometryBindingApiError('Draft was modified elsewhere.', 409, {
      code: 'revision_conflict',
      currentModelRevision: REV_2,
    });
    assert.equal(isGeometryBindingRevisionConflict(conflictErr), true);

    const conflictState = createGeometryBindingConflictState(conflictErr, {
      kind: 'create',
      bindingId: 'bind_new',
    });
    assert.equal(conflictState.pendingAction.kind, 'create');
    assert.equal(conflictState.pendingAction.bindingId, 'bind_new');
    assert.equal(conflictState.currentModelRevision, REV_2);
    assert.equal(conflictState.reloadedAfterConflict, false);

    // Non-revision 409 is distinguished from revision_conflict
    const other409 = new GeometryBindingApiError('Duplicate bindingId', 409, {
      code: 'duplicate_binding_id',
    });
    assert.equal(isGeometryBindingRevisionConflict(other409), false);

    // Async guard cancels older in-flight fetch
    const asyncGuard = createGeometryBindingAsyncGuard();
    const h1 = asyncGuard.begin('draft_1');
    assert.equal(asyncGuard.isCurrent(h1.seq, 'draft_1'), true);
    const h2 = asyncGuard.begin('draft_1');
    assert.equal(h1.signal.aborted, true);
    assert.equal(asyncGuard.isCurrent(h1.seq, 'draft_1'), false);
    assert.equal(asyncGuard.isCurrent(h2.seq, 'draft_1'), true);
    asyncGuard.invalidate();
    assert.equal(h2.signal.aborted, true);

    // Duplicate-submission guard blocks overlapping mutations
    const subGuard = createGeometryBindingSubmissionGuard();
    assert.equal(subGuard.tryStart(), true);
    assert.equal(subGuard.tryStart(), false);
    assert.equal(subGuard.isBusy(), true);
    subGuard.finish();
    assert.equal(subGuard.isBusy(), false);
    assert.equal(subGuard.tryStart(), true);
    subGuard.finish();
  });

  it('13, 14, 15. verifies hidden-panel deferral, dirty-state isolation, non-persistence of selection, and Sculpt isolation', () => {
    const panelSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/workspaces/developer/GeometryBindingsPanel.tsx'),
      'utf8'
    );
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');

    // Hidden-panel fetch deferral: gates on isActive, aborts on hide, commits cache key only after success
    assert.match(panelSrc, /if \(!isActive\) \{/);
    assert.match(panelSrc, /asyncGuardRef\.current\.invalidate\(\);/);
    assert.match(panelSrc, /lastLoadedKeyRef\.current = `\$\{modelId\}:\$\{bindingsRes\.modelRevision \?\? ''\}`;/);

    // Never persists session selection in localStorage / sessionStorage / IndexedDB
    assert.doesNotMatch(panelSrc, /localStorage|sessionStorage|indexedDB/i);

    // Dirty state tracks ONLY pending authoring intent (bindingId input, confirmations, conflicts), NOT viewport picking
    assert.match(panelSrc, /Dirty-state reporting: pending authoring intent or unresolved 409 conflict only/);
    assert.doesNotMatch(panelSrc, /selectedVertexIds\.length > 0[\s\S]{0,80}onDirtyChange/);

    // App.tsx binding commit sync updates modelRevision without clearing imported preview or geometrySelection
    const syncIdx = appSrc.indexOf('const handleSyncDraftRevisionForBindings');
    assert.ok(syncIdx >= 0);
    const syncSlice = appSrc.slice(syncIdx, syncIdx + 1400);
    assert.doesNotMatch(syncSlice, /setDevImportedPreview|clearDeveloperGeometrySelection/);
    assert.match(syncSlice, /if \(response\.noOp\) return;/);

    // Dirty flag survives workspace destination switching across all 8 tabs
    const dirtyState = setDeveloperDirty(
      { ...createInitialDeveloperState(), selectedModelId: 'draft_bindings_test' },
      true
    );
    for (const sec of DEVELOPER_SECTIONS) {
      assert.equal(setDeveloperActiveSection(dirtyState, sec.id).isDirty, true);
    }
  });

  it('16 & 17. exposes region deletion dependency status, accessible semantics, and responsive layout classes', () => {
    const boundStatus = getRegionBindingDependencyStatus(SAMPLE_DEPS, 'region_right_hand');
    assert.equal(boundStatus.bound, true);
    assert.equal(boundStatus.deletable, false);
    assert.equal(boundStatus.bindingCount, 2);
    assert.deepEqual(boundStatus.bindingIds, ['bind_hand_faces', 'bind_hand_verts']);

    const unboundStatus = getRegionBindingDependencyStatus(SAMPLE_DEPS, 'region_index_finger');
    assert.equal(unboundStatus.bound, false);
    assert.equal(unboundStatus.deletable, true);
    assert.equal(unboundStatus.bindingCount, 0);

    const html = renderToStaticMarkup(
      React.createElement(GeometryBindingsPanel, {
        selectedModelId: 'draft_bindings_test',
        summary: EDITABLE_DRAFT_SUMMARY,
        detail: EDITABLE_DRAFT_DETAIL,
        isActive: true,
        geometrySelection: createEmptyGeometrySelection(),
        initialBindingsDocument: SAMPLE_BINDING_DOC,
        initialRegionsDocument: SAMPLE_REGIONS_DOC,
        initialAssets: [SAMPLE_ASSET],
        initialSelectedBindingId: 'bind_hand_verts',
        initialSelectedRegionId: 'region_right_hand',
      })
    );

    // Region deletion guard status visible in UI
    assert.match(html, /data-region-dependency-status="bound"/);
    assert.match(html, /region deletion blocked until resolved/i);
    // Accessible labels & roles
    assert.match(html, /role="listbox"/);
    assert.match(html, /for="bindings-target-region"/);
    assert.match(html, /for="bindings-create-id-input"/);
    // Responsive layout helpers
    assert.match(html, /grid-cols-1 gap-2 sm:grid-cols-2/);
    assert.match(html, /flex-wrap/);
  });
});
