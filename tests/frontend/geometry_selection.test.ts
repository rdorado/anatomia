import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  MeshAssetRecord,
  MeshTopologySummaryResponse,
  ModelSummary,
} from '../../src/api/backendClient';
import {
  clearDeveloperGeometrySelection,
  createInitialDeveloperState,
  getDeveloperGeometrySelection,
  setDeveloperGeometrySelection,
  setDeveloperGeometrySelectionScope,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import DeveloperToolbar from '../../src/workspaces/developer/DeveloperToolbar';
import DraftMeshAssetsPanel from '../../src/workspaces/developer/DraftMeshAssetsPanel';
import {
  closeDeveloperDraft,
  reopenDeveloperDraft,
} from '../../src/workspaces/developer/draftLifecycle';
import {
  DEFAULT_GEOMETRY_ELEMENT_KIND,
  GEOMETRY_SELECTION_IDENTITY_SCOPE,
  GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION,
  addGeometryElement,
  areGeometrySelectionScopesEqual,
  clearGeometrySelection,
  clearGeometrySelectionKind,
  createEmptyGeometrySelection,
  createGeometrySelectionScopeFromTopologySummary,
  formatGeometryElementId,
  getGeometrySelectionCounts,
  isGeometryElementSelected,
  parseGeometryElementId,
  reconcileGeometrySelectionWithTopologySummary,
  removeGeometryElement,
  selectGeometryElement,
  setActiveGeometryElementKind,
  setGeometrySelectionScope,
  toggleGeometryElement,
  validateGeometryElementReference,
  type GeometryElementReference,
  type GeometrySelectionScope,
} from '../../src/workspaces/developer/geometrySelection';
import {
  createInitialCatalogState,
  createInitialSculptSelectionState,
  selectDeveloperModel,
  selectSculptModel,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const MODEL_DRAFT_A: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'draft_alpha',
  modelVersion: '1.0.0',
  family: 'human',
  name: 'Draft Alpha',
  label: 'Draft Alpha',
  description: 'Editable draft A',
  status: 'draft',
  available: true,
  origin: 'user-defined',
  draftId: 'draft_alpha',
  revision: 'sha256:' + '1'.repeat(64),
  manifestRevision: 'sha256:' + '1'.repeat(64),
  modelRevision: 'sha256:' + '2'.repeat(64),
  geometryConfigRevision: 'sha256:' + '3'.repeat(64),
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
  componentIds: ['head'],
  components: [],
};

const MODEL_DRAFT_B: ModelSummary = {
  ...MODEL_DRAFT_A,
  modelId: 'draft_beta',
  draftId: 'draft_beta',
  name: 'Draft Beta',
  label: 'Draft Beta',
};

const MODEL_PACKAGED_HUMAN: ModelSummary = {
  ...MODEL_DRAFT_A,
  modelId: 'human',
  draftId: undefined,
  origin: 'packaged',
  status: 'published',
  name: 'Human',
  label: 'Human',
};

const CATALOG: ModelCatalogState = {
  ...createInitialCatalogState(),
  loaded: true,
  models: [MODEL_PACKAGED_HUMAN, MODEL_DRAFT_A, MODEL_DRAFT_B],
  errors: [],
};

function makeTopologySummary(
  overrides?: Partial<MeshTopologySummaryResponse>
): MeshTopologySummaryResponse {
  return {
    modelId: 'draft_alpha',
    draftId: 'draft_alpha',
    modelRevision: 'sha256:' + '2'.repeat(64),
    integrityVerified: true,
    assetId: 'asset_sha256_aaaaaaaaaaaa',
    contentSha256: SHA_A,
    topologySchemaVersion: GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION,
    identityScope: GEOMETRY_SELECTION_IDENTITY_SCOPE,
    identityContract: {
      vertexPrefix: 'v:',
      edgePrefix: 'e:',
      facePrefix: 'f:',
      indexBase: 0,
      stableAcrossModifications: false,
      usesGpuBufferIndices: false,
    },
    assetSummary: {
      originalFilename: 'head_cage.obj',
      format: 'obj',
      byteLength: 512,
      bindingStatus: 'unbound',
    },
    summaryOnly: true,
    includeAdjacency: false,
    includeTriangles: false,
    counts: {
      vertices: 12,
      edges: 18,
      faces: 6,
      triangles: 12, // 6 quads -> 12 derived render triangles (faces limit MUST be 6, not 12)
      quads: 6,
      ngons: 0,
    },
    metrics: {
      boundaryEdges: 0,
      manifoldInteriorEdges: 18,
      nonManifoldEdges: 0,
      inconsistentWindingEdges: 0,
      isolatedVertices: 0,
      degeneratePolygons: 0,
      degenerateTriangles: 0,
      duplicateVertexPositions: 0,
      connectedComponents: 1,
      surfaceConnectedComponents: 1,
      eulerCharacteristic: 0,
      eulerApplicable: true,
      eulerAssumptions: 'Computed as V - E + F.',
    },
    triangulation: {
      policy: 'fan_ordered',
      totalTriangles: 12,
      identityNote: 'Source polygons are authoritative; derived triangles are rendering artifacts.',
      triangles: [],
    },
    diagnostics: [],
    diagnosticSummary: {
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
    },
    pagination: {
      offset: 0,
      limit: 5000,
      maxLimit: 5000,
      elementKind: 'all',
      truncated: false,
    },
    ...overrides,
  };
}

function makeAssetRecord(overrides?: Partial<MeshAssetRecord>): MeshAssetRecord {
  return {
    assetId: 'asset_sha256_aaaaaaaaaaaa',
    contentSha256: SHA_A,
    storagePath: `assets/blobs/sha256/aa/${SHA_A}.blob`,
    originalFilename: 'head_cage.obj',
    format: 'obj',
    byteLength: 512,
    importedAt: '2026-12-30T12:00:00Z',
    validationStatus: 'valid',
    metadataSchemaVersion: '1.0',
    bindingStatus: 'unbound',
    metadata: {
      vertexCount: 12,
      texcoordCount: 0,
      normalCount: 0,
      faceCount: 6,
      triangleCount: 12,
      quadCount: 6,
      ngonCount: 0,
      degenerateFaceCount: 0,
      duplicateVertexCount: 0,
      triangulationPolicy: 'fan_ordered',
    },
    ...overrides,
  };
}

const SCOPE_A: GeometrySelectionScope = {
  modelId: 'draft_alpha',
  assetId: 'asset_sha256_aaaaaaaaaaaa',
  contentSha256: SHA_A,
  topologySchemaVersion: '1.0',
  bounds: { vertexCount: 12, edgeCount: 18, faceCount: 6 },
};

const SCOPE_B: GeometrySelectionScope = {
  modelId: 'draft_alpha',
  assetId: 'asset_sha256_bbbbbbbbbbbb',
  contentSha256: SHA_B,
  topologySchemaVersion: '1.0',
  bounds: { vertexCount: 8, edgeCount: 12, faceCount: 4 },
};

function makeRef(
  elementKind: 'vertex' | 'edge' | 'face',
  elementId: string,
  overrides?: Partial<GeometryElementReference>
): GeometryElementReference {
  return {
    assetId: SCOPE_A.assetId,
    contentSha256: SCOPE_A.contentSha256,
    topologySchemaVersion: SCOPE_A.topologySchemaVersion,
    elementKind,
    elementId,
    ...overrides,
  };
}

describe('ANAT-303A: Geometry Selection Identity & Parsing Contracts', () => {
  it('1-3. parses and formats canonical vertex (v:), edge (e:), and face (f:) IDs', () => {
    assert.deepEqual(parseGeometryElementId('v:0', 'vertex'), {
      kind: 'vertex',
      index: 0,
      elementId: 'v:0',
    });
    assert.deepEqual(parseGeometryElementId('v:42'), {
      kind: 'vertex',
      index: 42,
      elementId: 'v:42',
    });
    assert.deepEqual(parseGeometryElementId('e:0', 'edge'), {
      kind: 'edge',
      index: 0,
      elementId: 'e:0',
    });
    assert.deepEqual(parseGeometryElementId('e:15'), {
      kind: 'edge',
      index: 15,
      elementId: 'e:15',
    });
    assert.deepEqual(parseGeometryElementId('f:0', 'face'), {
      kind: 'face',
      index: 0,
      elementId: 'f:0',
    });
    assert.deepEqual(parseGeometryElementId('f:9'), {
      kind: 'face',
      index: 9,
      elementId: 'f:9',
    });

    assert.equal(formatGeometryElementId('vertex', 0), 'v:0');
    assert.equal(formatGeometryElementId('edge', 15), 'e:15');
    assert.equal(formatGeometryElementId('face', 9), 'f:9');
    assert.throws(() => formatGeometryElementId('vertex', -1), RangeError);
    assert.throws(() => formatGeometryElementId('face', 1.5), RangeError);
  });

  it('4. rejects malformed, non-canonical, GPU/triangle, and kind-mismatched IDs', () => {
    const malformed = [
      '',
      '0',
      'v:',
      'v:-1',
      'v:01',
      'v: 1',
      ' v:1',
      'v:1 ',
      'v:1.5',
      'v:+1',
      't:0', // derived render triangle index
      'tri:0',
      'gpu:3',
      'vertex:0',
      'V:0',
      'E:1',
      'F:2',
      'v:NaN',
      'v:Infinity',
    ];
    for (const bad of malformed) {
      assert.equal(parseGeometryElementId(bad), null, `Expected '${bad}' to be rejected`);
    }
    assert.equal(parseGeometryElementId(null), null);
    assert.equal(parseGeometryElementId(123), null);
    assert.equal(parseGeometryElementId('v:0', 'edge'), null);
    assert.equal(parseGeometryElementId('e:0', 'face'), null);
    assert.equal(parseGeometryElementId('f:0', 'vertex'), null);
  });

  it('5. rejects negative and out-of-range indices using source polygon counts (never derived triangle counts)', () => {
    const negRes = validateGeometryElementReference(makeRef('vertex', 'v:-1'), SCOPE_A);
    assert.equal(negRes.valid, false);
    if (!negRes.valid) assert.equal(negRes.reason, 'malformed_element_id');

    const vOob = validateGeometryElementReference(makeRef('vertex', 'v:12'), SCOPE_A);
    assert.equal(vOob.valid, false);
    if (!vOob.valid) assert.equal(vOob.reason, 'index_out_of_range');

    const eOob = validateGeometryElementReference(makeRef('edge', 'e:18'), SCOPE_A);
    assert.equal(eOob.valid, false);
    if (!eOob.valid) assert.equal(eOob.reason, 'index_out_of_range');

    // SCOPE_A came from 6 source quad faces (12 derived triangles): f:5 is valid, f:6..f:11 MUST fail!
    const fLastValid = validateGeometryElementReference(makeRef('face', 'f:5'), SCOPE_A);
    assert.equal(fLastValid.valid, true);

    const fDerivedTriIdx = validateGeometryElementReference(makeRef('face', 'f:6'), SCOPE_A);
    assert.equal(fDerivedTriIdx.valid, false);
    if (!fDerivedTriIdx.valid) assert.equal(fDerivedTriIdx.reason, 'index_out_of_range');

    // Missing bounds must fail safely
    const noBoundsScope: GeometrySelectionScope = { ...SCOPE_A, bounds: null };
    const noBoundsRes = validateGeometryElementReference(makeRef('vertex', 'v:0'), noBoundsScope);
    assert.equal(noBoundsRes.valid, false);
    if (!noBoundsRes.valid) assert.equal(noBoundsRes.reason, 'missing_topology_bounds');
  });

  it('6-8. rejects assetId mismatch, topologySchemaVersion mismatch, and contentSha256 mismatch', () => {
    const assetMismatch = validateGeometryElementReference(
      makeRef('vertex', 'v:0', { assetId: SCOPE_B.assetId }),
      SCOPE_A
    );
    assert.equal(assetMismatch.valid, false);
    if (!assetMismatch.valid) assert.equal(assetMismatch.reason, 'asset_mismatch');

    const schemaMismatch = validateGeometryElementReference(
      makeRef('vertex', 'v:0', { topologySchemaVersion: '2.0' }),
      SCOPE_A
    );
    assert.equal(schemaMismatch.valid, false);
    if (!schemaMismatch.valid) assert.equal(schemaMismatch.reason, 'topology_schema_mismatch');

    const hashMismatch = validateGeometryElementReference(
      makeRef('vertex', 'v:0', { contentSha256: SHA_B }),
      SCOPE_A
    );
    assert.equal(hashMismatch.valid, false);
    if (!hashMismatch.valid) assert.equal(hashMismatch.reason, 'content_hash_mismatch');
  });
});

describe('ANAT-303A: Pure Selection Operations & Immutability', () => {
  it('9-12. supports single selection replacement, idempotent add with canonical sorting, idempotent remove, and toggle', () => {
    let state = setGeometrySelectionScope(createEmptyGeometrySelection(), SCOPE_A);
    assert.equal(state.activeKind, DEFAULT_GEOMETRY_ELEMENT_KIND);

    // Add out of numeric order -> deterministic ascending source index order
    state = addGeometryElement(state, makeRef('vertex', 'v:10'));
    state = addGeometryElement(state, makeRef('vertex', 'v:2'));
    state = addGeometryElement(state, makeRef('vertex', 'v:0'));
    assert.deepEqual(state.selectedVertexIds, ['v:0', 'v:2', 'v:10']);

    // Idempotent duplicate add returns exact same state reference & revision
    const revBeforeDup = state.selectionRevision;
    const afterDup = addGeometryElement(state, makeRef('vertex', 'v:2'));
    assert.equal(afterDup, state);
    assert.equal(afterDup.selectionRevision, revBeforeDup);

    // Single selection replaces current kind set
    const replaced = selectGeometryElement(state, makeRef('vertex', 'v:5'));
    assert.deepEqual(replaced.selectedVertexIds, ['v:5']);
    assert.equal(replaced.lastSelected?.elementId, 'v:5');
    assert.equal(isGeometryElementSelected(replaced, makeRef('vertex', 'v:5')), true);
    assert.equal(isGeometryElementSelected(replaced, makeRef('vertex', 'v:2')), false);

    // Toggle removes if present, re-adds if absent
    const toggledOff = toggleGeometryElement(replaced, makeRef('vertex', 'v:5'));
    assert.deepEqual(toggledOff.selectedVertexIds, []);
    const toggledOn = toggleGeometryElement(toggledOff, makeRef('vertex', 'v:5'));
    assert.deepEqual(toggledOn.selectedVertexIds, ['v:5']);

    // Remove idempotence
    const removed = removeGeometryElement(toggledOn, makeRef('vertex', 'v:5'));
    assert.deepEqual(removed.selectedVertexIds, []);
    const removedAgain = removeGeometryElement(removed, makeRef('vertex', 'v:5'));
    assert.equal(removedAgain, removed);

    // Invalid references are silently rejected without corrupting state
    const afterBadRef = addGeometryElement(toggledOn, makeRef('vertex', 'v:999'));
    assert.equal(afterBadRef, toggledOn);
  });

  it('13-16. preserves per-kind selections across kind switch, clears one kind or all kinds, and computes counts accurately', () => {
    let state = setGeometrySelectionScope(createEmptyGeometrySelection(), SCOPE_A);
    state = addGeometryElement(state, makeRef('vertex', 'v:1'));
    state = addGeometryElement(state, makeRef('vertex', 'v:3'));
    state = setActiveGeometryElementKind(state, 'edge');
    state = addGeometryElement(state, makeRef('edge', 'e:4'));
    state = setActiveGeometryElementKind(state, 'face');
    state = addGeometryElement(state, makeRef('face', 'f:2'));
    state = addGeometryElement(state, makeRef('face', 'f:0'));

    // Switching active kind preserves selections in the other kinds
    assert.deepEqual(state.selectedVertexIds, ['v:1', 'v:3']);
    assert.deepEqual(state.selectedEdgeIds, ['e:4']);
    assert.deepEqual(state.selectedFaceIds, ['f:0', 'f:2']);

    assert.deepEqual(getGeometrySelectionCounts(state), {
      vertices: 2,
      edges: 1,
      faces: 2,
      total: 5,
      activeKindCount: 2,
    });

    // Clear one kind preserves others
    const clearedEdges = clearGeometrySelectionKind(state, 'edge');
    assert.deepEqual(clearedEdges.selectedVertexIds, ['v:1', 'v:3']);
    assert.deepEqual(clearedEdges.selectedEdgeIds, []);
    assert.deepEqual(clearedEdges.selectedFaceIds, ['f:0', 'f:2']);
    assert.equal(clearedEdges.scope?.assetId, SCOPE_A.assetId);

    // Clear all kinds preserves scope and activeKind
    const clearedAll = clearGeometrySelection(clearedEdges);
    assert.deepEqual(getGeometrySelectionCounts(clearedAll), {
      vertices: 0,
      edges: 0,
      faces: 0,
      total: 0,
      activeKindCount: 0,
    });
    assert.equal(clearedAll.scope?.assetId, SCOPE_A.assetId);
    assert.equal(clearedAll.activeKind, 'face');
  });

  it('17. maintains strict immutability (frozen input state is never mutated)', () => {
    const base = setGeometrySelectionScope(createEmptyGeometrySelection(), SCOPE_A);
    const frozen = Object.freeze({
      ...base,
      selectedVertexIds: Object.freeze([...base.selectedVertexIds]),
      selectedEdgeIds: Object.freeze([...base.selectedEdgeIds]),
      selectedFaceIds: Object.freeze([...base.selectedFaceIds]),
    });

    const next = addGeometryElement(frozen, makeRef('vertex', 'v:0'));
    assert.deepEqual(frozen.selectedVertexIds, []);
    assert.deepEqual(next.selectedVertexIds, ['v:0']);
    assert.notEqual(next, frozen);
  });
});

describe('ANAT-303A: Lifecycle, Stale Async Safety, and Workspace Isolation', () => {
  it('18-20. clears selections on model switch, asset switch, and draft close/reopen', () => {
    let dev = selectDeveloperModel(createInitialDeveloperState(), 'draft_alpha', CATALOG);
    dev = setDeveloperGeometrySelectionScope(dev, SCOPE_A);
    dev = setDeveloperGeometrySelection(
      dev,
      addGeometryElement(getDeveloperGeometrySelection(dev), makeRef('vertex', 'v:1'))
    );
    assert.deepEqual(getDeveloperGeometrySelection(dev).selectedVertexIds, ['v:1']);

    // 19. Asset switch clears selections
    const afterAssetSwitch = setDeveloperGeometrySelectionScope(dev, SCOPE_B);
    assert.equal(getDeveloperGeometrySelection(afterAssetSwitch).scope?.assetId, SCOPE_B.assetId);
    assert.deepEqual(getDeveloperGeometrySelection(afterAssetSwitch).selectedVertexIds, []);

    // 18. Model switch clears scope & selections
    const afterModelSwitch = selectDeveloperModel(dev, 'draft_beta', CATALOG);
    assert.equal(getDeveloperGeometrySelection(afterModelSwitch).scope, null);
    assert.deepEqual(getDeveloperGeometrySelection(afterModelSwitch).selectedVertexIds, []);

    // 20. Draft close clears selections; reopen starts with empty selection
    const afterClose = closeDeveloperDraft(dev);
    assert.equal(afterClose.selectedModelId, null);
    assert.equal(getDeveloperGeometrySelection(afterClose).scope, null);
    assert.deepEqual(getDeveloperGeometrySelection(afterClose).selectedVertexIds, []);

    const afterReopen = reopenDeveloperDraft(afterClose, 'draft_alpha', CATALOG);
    assert.equal(afterReopen.selectedModelId, 'draft_alpha');
    assert.equal(getDeveloperGeometrySelection(afterReopen).scope, null);
    assert.deepEqual(getDeveloperGeometrySelection(afterReopen).selectedVertexIds, []);
  });

  it('21-22. rejects stale/unverified topology summaries and preserves selection across duplicate identical imports', () => {
    const summaryA = makeTopologySummary();
    const scopeFromSummary = createGeometrySelectionScopeFromTopologySummary(summaryA, {
      modelId: 'draft_alpha',
      assetId: SCOPE_A.assetId,
      contentSha256: SHA_A,
    });
    assert.ok(scopeFromSummary);
    assert.equal(areGeometrySelectionScopesEqual(scopeFromSummary, SCOPE_A), true);

    // Unverified or unsupported schema rejected
    assert.equal(
      createGeometrySelectionScopeFromTopologySummary(
        makeTopologySummary({ integrityVerified: false })
      ),
      null
    );
    assert.equal(
      createGeometrySelectionScopeFromTopologySummary(
        makeTopologySummary({ topologySchemaVersion: '2.0' })
      ),
      null
    );

    // Build active selection for Asset A
    let sel = setGeometrySelectionScope(createEmptyGeometrySelection(), scopeFromSummary);
    sel = addGeometryElement(sel, makeRef('face', 'f:3'));

    // 21. Stale topology summary for another model or asset is rejected without corrupting state
    const staleSummary = makeTopologySummary({
      modelId: 'draft_beta',
      assetId: SCOPE_B.assetId,
      contentSha256: SHA_B,
    });
    const afterStale = reconcileGeometrySelectionWithTopologySummary(
      sel,
      staleSummary,
      'draft_alpha',
      SCOPE_A.assetId
    );
    assert.equal(afterStale, sel);
    assert.deepEqual(afterStale.selectedFaceIds, ['f:3']);

    // 22. Duplicate import of identical OBJ content (same assetId + contentSha256 + schema) preserves selection
    const duplicateScope = createGeometrySelectionScopeFromTopologySummary(
      makeTopologySummary(),
      { modelId: 'draft_alpha', assetId: SCOPE_A.assetId, contentSha256: SHA_A }
    );
    assert.ok(duplicateScope);
    const afterDuplicateImport = setGeometrySelectionScope(sel, duplicateScope);
    assert.deepEqual(afterDuplicateImport.selectedFaceIds, ['f:3']);
    assert.equal(afterDuplicateImport.scope?.assetId, SCOPE_A.assetId);
  });

  it('23-25. never mutates dirty state, never calls backend/persistence APIs, keeps toolbar tools disabled, renders read-only summary, and keeps Sculpt Mode isolated', () => {
    // 23. No dirty-state changes on selection operations
    let dev = selectDeveloperModel(createInitialDeveloperState(), 'draft_alpha', CATALOG);
    assert.equal(dev.isDirty, false);
    dev = setDeveloperGeometrySelectionScope(dev, SCOPE_A);
    assert.equal(dev.isDirty, false);
    dev = setDeveloperGeometrySelection(
      dev,
      addGeometryElement(getDeveloperGeometrySelection(dev), makeRef('vertex', 'v:0'))
    );
    assert.equal(dev.isDirty, false);
    dev = clearDeveloperGeometrySelection(dev);
    assert.equal(dev.isDirty, false);

    // 24a. Static guard: geometrySelection.ts executable code has zero network or browser persistence calls
    const modulePath = path.resolve(
      process.cwd(),
      'src/workspaces/developer/geometrySelection.ts'
    );
    const rawSource = fs.readFileSync(modulePath, 'utf8');
    const codeOnly = rawSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.equal(/\bfetch\s*\(/.test(codeOnly), false);
    assert.equal(/localStorage|sessionStorage|indexedDB/i.test(codeOnly), false);

    // 24b. DeveloperToolbar Vertices / Edges / Faces tools remain disabled by default when no imported preview is active
    const toolbarHtml = renderToStaticMarkup(React.createElement(DeveloperToolbar, {}));
    for (const [kind, label] of [
      ['vertex', 'Vertices'],
      ['edge', 'Edges'],
      ['face', 'Faces'],
    ] as const) {
      const pattern = new RegExp(
        `<button[^>]*data-selection-tool="${kind}"[^>]*disabled=""[^>]*aria-disabled="true"[^>]*>[\\s\\S]*?<span>${label}<\\/span>`
      );
      assert.match(toolbarHtml, pattern, `Expected selection tool '${label}' to stay disabled without active imported preview`);
    }

    // 24c. DraftMeshAssetsPanel renders compact read-only Geometry Selection summary
    const asset = makeAssetRecord();
    const summary = makeTopologySummary();
    let populatedSelection = setGeometrySelectionScope(
      createEmptyGeometrySelection('edge'),
      SCOPE_A
    );
    populatedSelection = addGeometryElement(populatedSelection, makeRef('edge', 'e:2'));

    const panelHtml = renderToStaticMarkup(
      React.createElement(DraftMeshAssetsPanel, {
        selectedModelId: 'draft_alpha',
        summary: MODEL_DRAFT_A,
        initialAssets: [asset],
        initialSelectedAssetId: asset.assetId,
        initialTopologySummary: summary,
        geometrySelection: populatedSelection,
      })
    );
    assert.match(panelHtml, /data-geometry-selection-summary="true"/);
    assert.match(panelHtml, /data-geometry-selection-active-kind="edge"/);
    assert.match(panelHtml, /Geometry selection tools are not enabled yet\./);
    assert.match(panelHtml, /0 verts · 1 edges · 0 faces/);

    // Verify clear buttons stay disabled when no clear handlers are wired and no persistent Save Selection button exists
    const summaryBlockMatch = panelHtml.match(
      /<div[^>]*data-geometry-selection-summary="true"[\s\S]*?<p[^>]*data-geometry-selection-status-note="true"[\s\S]*?<\/p><\/div>/
    );
    assert.ok(summaryBlockMatch, 'Expected Geometry Selection summary container to render');
    assert.equal(/<input\b|<select\b/.test(summaryBlockMatch[0]), false);
    assert.doesNotMatch(summaryBlockMatch[0], /Save Selection/i);
    assert.match(summaryBlockMatch[0], /data-clear-active-selection-btn="true"[^>]*disabled=""/);
    assert.match(summaryBlockMatch[0], /data-clear-all-selection-btn="true"[^>]*disabled=""/);

    // 25. Sculpt Mode state remains completely independent of Developer geometry selection
    const sculptInitial = createInitialSculptSelectionState('human');
    const sculptAfter = selectSculptModel(sculptInitial, 'human', CATALOG);
    assert.deepEqual(sculptAfter, sculptInitial);
    assert.equal('geometrySelection' in sculptAfter, false);
  });
});
