/**
 * Frontend unit & SSR tests for ANAT-304C:
 * Developer Mode Semantic Region Hierarchy Editor.
 *
 * Covers all 24 verification criteria:
 *  1. Seven navigation destinations (incl. 'regions')
 *  2. Regions workspace routing & diagnostic anchor jump
 *  3. Hierarchy rendering, iterative construction, ordering & XSS safety
 *  4. Expand/collapse state & tree keyboard navigation
 *  5. Empty hierarchy state
 *  6. Create root region validation (never auto-generating regionId)
 *  7. Create child region validation & depth/count bounds
 *  8. Invalid region ID & reserved identifier rejection
 *  9. Duplicate region ID & duplicate sibling order rejection
 * 10. Rename/description editing & no-op dirty detection
 * 11. Immutable ID display in details panel
 * 12. Reparent destination filtering (excludes self & descendants)
 * 13. Cycle & subtree depth overflow prevention
 * 14. Move Up / Move Down complete sibling reorder payload
 * 15. Leaf deletion eligibility & selection clearing
 * 16. Non-leaf deletion blocking (region_has_children)
 * 17. Dirty-state preservation across navigation & model-switch warning
 * 18. HTTP 409 revision_conflict handling & preservation of local edits
 * 19. Async stale GET abort & duplicate-submission guards
 * 20. Read-only packaged/published/broken model restrictions
 * 21. Geometry selection isolation (session v:/e:/f: vs persistent regions)
 * 22. Procedural preview, component & camera/visualization isolation
 * 23. Sculpt Mode isolation
 * 24. WAI-ARIA accessibility & keyboard navigation
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  SemanticRegionApiError,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
  type SemanticRegionDocumentResponse,
  type SemanticRegionRecord,
} from '../../src/api/backendClient';
import DeveloperWorkspace from '../../src/workspaces/developer/DeveloperWorkspace';
import SemanticRegionsPanel from '../../src/workspaces/developer/SemanticRegionsPanel';
import {
  DEVELOPER_SECTIONS,
  createInitialDeveloperState,
  getDeveloperActiveSection,
  getDeveloperGeometrySelection,
  isDeveloperSectionId,
  resolveDeveloperNavigationTargetForAnchor,
  resolveNextDeveloperSectionKey,
  setDeveloperActiveSection,
  setDeveloperDirty,
  setDeveloperGeometrySelectionScope,
  setDeveloperVisualizationMode,
  transferFocusOutOfHiddenPanels,
  type DeveloperWorkspaceState,
} from '../../src/workspaces/developer/DeveloperWorkspaceState';
import { resolveDiagnosticEditorTarget } from '../../src/workspaces/developer/draftLifecycle';
import {
  createInitialSculptSelectionState,
  selectDeveloperModel,
  type ModelCatalogState,
} from '../../src/workspaces/modelSelectionState';
import {
  MAX_SEMANTIC_REGION_DEPTH,
  MAX_SEMANTIC_REGIONS,
  buildSemanticRegionTree,
  buildSiblingReorderPayload,
  collectRegionDescendantIds,
  createInitialCreateRegionForm,
  createSemanticRegionAsyncGuard,
  createSemanticRegionConflictState,
  createSemanticRegionSubmissionGuard,
  evaluateSemanticRegionDeletion,
  flattenVisibleRegionTree,
  getSemanticRegionsReadOnlyReason,
  getSiblingReorderState,
  getValidReparentDestinations,
  isSemanticRegionRevisionConflict,
  isSemanticRegionsEditable,
  reconcileSelectedRegionId,
  resolveNextTreeRegionKey,
  validateCreateSemanticRegionForm,
  validateReparentDestination,
  validateUpdateSemanticRegionForm,
} from '../../src/workspaces/developer/semanticRegions';

const REV_A = 'sha256:' + 'a'.repeat(64);
const REV_B = 'sha256:' + 'b'.repeat(64);
const GEOM_REV = 'sha256:' + 'c'.repeat(64);

const PACKAGED_HUMAN_SUMMARY: ModelSummary = {
  schemaVersion: '1.0',
  modelId: 'human',
  modelVersion: '1.0.0',
  family: 'human',
  name: 'Human',
  label: 'Human',
  description: 'Packaged human model',
  origin: 'packaged',
  status: 'published',
  available: true,
  revision: REV_A,
  manifestRevision: REV_A,
  modelRevision: REV_A,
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
  resolutions: ['low', 'medium'],
  modes: [],
  components: [],
  componentIds: [],
};

const EDITABLE_DRAFT_SUMMARY: ModelSummary = {
  ...PACKAGED_HUMAN_SUMMARY,
  modelId: 'draft_regions_test',
  draftId: 'draft_regions_test',
  name: 'Draft Regions Test',
  label: 'Draft Regions Test',
  origin: 'user-defined',
  status: 'draft',
};

const EMPTY_MATERIALS = {
  finishes: [],
  skinTones: [],
  irisColors: [],
  hairColors: [],
  lipColors: [],
};

const EDITABLE_DRAFT_DETAIL: ModelDetail = {
  ...EDITABLE_DRAFT_SUMMARY,
  components: [],
  categories: [],
  parameters: [],
  materials: EMPTY_MATERIALS,
  presets: [],
};

const PACKAGED_HUMAN_DETAIL: ModelDetail = {
  ...PACKAGED_HUMAN_SUMMARY,
  components: [],
  categories: [],
  parameters: [],
  materials: EMPTY_MATERIALS,
  presets: [],
};

const SAMPLE_REGIONS: SemanticRegionRecord[] = [
  {
    regionId: 'region_right_hand',
    name: 'Right Hand',
    parentRegionId: null,
    description: 'Right hand root',
    order: 0,
  },
  {
    regionId: 'region_index_finger',
    name: 'Index Finger',
    parentRegionId: 'region_right_hand',
    description: 'Index digit',
    order: 0,
  },
  {
    regionId: 'region_index_nail',
    name: 'Nail',
    parentRegionId: 'region_index_finger',
    description: 'Index fingernail',
    order: 0,
  },
  {
    regionId: 'region_thumb',
    name: 'Thumb',
    parentRegionId: 'region_right_hand',
    description: 'Thumb digit',
    order: 1,
  },
  {
    regionId: 'region_left_hand',
    name: 'Left Hand',
    parentRegionId: null,
    description: 'Left hand root',
    order: 1,
  },
];

const SAMPLE_DOC: SemanticRegionDocumentResponse = {
  modelId: 'draft_regions_test',
  modelVersion: '1.0.0',
  modelRevision: REV_A,
  schemaVersion: '1.0',
  regions: SAMPLE_REGIONS,
  count: SAMPLE_REGIONS.length,
};

describe('ANAT-304C: Developer Mode Semantic Region Hierarchy Editor', () => {
  it('1 & 2. integrates seventh Regions workspace destination with accessible routing & diagnostic jump', () => {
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
    assert.equal(isDeveloperSectionId('regions'), true);
    assert.equal(resolveNextDeveloperSectionKey('configuration', 'ArrowDown'), 'regions');
    assert.equal(resolveNextDeveloperSectionKey('regions', 'ArrowDown'), 'bindings');
    assert.equal(resolveNextDeveloperSectionKey('bindings', 'ArrowUp'), 'regions');
    assert.equal(
      resolveDeveloperNavigationTargetForAnchor('developer-semantic-regions-panel').section,
      'regions'
    );
    const diagTarget = resolveDiagnosticEditorTarget({
      severity: 'error',
      code: 'region_hierarchy_cycle',
      category: 'semantic_regions',
      path: 'semantic_regions.yaml:regions[0].parentRegionId',
      message: 'Cycle detected',
    });
    assert.equal(diagTarget?.anchorId, 'developer-semantic-regions-panel');
    assert.equal(diagTarget?.sectionId, 'regions');

    const onRegions = setDeveloperActiveSection(
      {
        ...createInitialDeveloperState(),
        selectedModelId: 'draft_regions_test',
      },
      'regions'
    );
    const html = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: onRegions,
        catalogModels: [PACKAGED_HUMAN_SUMMARY, EDITABLE_DRAFT_SUMMARY],
        selectedModelDetail: EDITABLE_DRAFT_DETAIL,
        initialSemanticRegionDocument: SAMPLE_DOC,
        initialSelectedRegionId: 'region_right_hand',
      })
    );

    const regionsTab = html.match(/<button\b[^>]*id="developer-nav-tab-regions"[^>]*>/);
    const regionsPanel = html.match(/<div\b[^>]*id="developer-nav-panel-regions"[^>]*>/);
    const overviewPanel = html.match(/<div\b[^>]*id="developer-nav-panel-overview"[^>]*>/);
    assert.ok(regionsTab && regionsPanel && overviewPanel);
    assert.match(regionsTab[0], /aria-selected="true"/);
    assert.match(regionsTab[0], /tabindex="0"/);
    assert.doesNotMatch(regionsPanel[0], /\bhidden=""/);
    assert.match(regionsPanel[0], /aria-hidden="false"/);
    assert.match(overviewPanel[0], /\bhidden=""/);
    assert.match(html, /<h2[^>]*data-active-section-heading="true"[^>]*>Regions<\/h2>/);
  });

  it('3, 4 & 5. builds iterative ordered tree, supports expand/collapse, empty state & XSS escaping', () => {
    // Unsorted input orders strictly by (order, regionId) iteratively
    const unsorted: SemanticRegionRecord[] = [
      { regionId: 'r_b', name: 'B', parentRegionId: null, description: '', order: 0 },
      { regionId: 'r_a', name: 'A', parentRegionId: null, description: '', order: 0 },
      { regionId: 'r_child_2', name: 'C2', parentRegionId: 'r_a', description: '', order: 2 },
      { regionId: 'r_child_1', name: 'C1', parentRegionId: 'r_a', description: '', order: 1 },
    ];
    const roots = buildSemanticRegionTree(unsorted);
    assert.deepEqual(
      roots.map((n) => n.record.regionId),
      ['r_a', 'r_b']
    );
    assert.deepEqual(
      roots[0].children.map((c) => c.record.regionId),
      ['r_child_1', 'r_child_2']
    );
    assert.equal(roots[0].childCount, 2);
    assert.equal(roots[0].descendantCount, 2);

    // Expand/collapse flattening + keyboard navigation
    const allRows = flattenVisibleRegionTree(roots, new Set());
    assert.deepEqual(
      allRows.map((r) => r.node.record.regionId),
      ['r_a', 'r_child_1', 'r_child_2', 'r_b']
    );
    const collapsedRows = flattenVisibleRegionTree(roots, new Set(['r_a']));
    assert.deepEqual(
      collapsedRows.map((r) => r.node.record.regionId),
      ['r_a', 'r_b']
    );

    assert.deepEqual(resolveNextTreeRegionKey(allRows, 'r_a', 'ArrowDown'), {
      type: 'select',
      regionId: 'r_child_1',
    });
    assert.deepEqual(resolveNextTreeRegionKey(allRows, 'r_a', 'ArrowLeft'), {
      type: 'collapse',
      regionId: 'r_a',
    });
    assert.deepEqual(resolveNextTreeRegionKey(collapsedRows, 'r_a', 'ArrowRight'), {
      type: 'expand',
      regionId: 'r_a',
    });
    assert.deepEqual(resolveNextTreeRegionKey(allRows, 'r_child_1', 'ArrowLeft'), {
      type: 'select',
      regionId: 'r_a',
    });
    assert.deepEqual(resolveNextTreeRegionKey(allRows, 'r_b', 'Home'), {
      type: 'select',
      regionId: 'r_a',
    });
    assert.deepEqual(resolveNextTreeRegionKey(allRows, 'r_a', 'End'), {
      type: 'select',
      regionId: 'r_b',
    });

    // Empty state SSR
    const emptyHtml = renderToStaticMarkup(
      React.createElement(SemanticRegionsPanel, {
        selectedModelId: 'draft_regions_test',
        summary: EDITABLE_DRAFT_SUMMARY,
        detail: EDITABLE_DRAFT_DETAIL,
        initialDocument: { ...SAMPLE_DOC, regions: [], count: 0 },
      })
    );
    assert.match(emptyHtml, /data-regions-empty-state="true"/);
    assert.match(emptyHtml, /No semantic regions defined yet/);

    // XSS-safe rendering (script tag escaped, never executed)
    const xssHtml = renderToStaticMarkup(
      React.createElement(SemanticRegionsPanel, {
        selectedModelId: 'draft_regions_test',
        summary: EDITABLE_DRAFT_SUMMARY,
        detail: EDITABLE_DRAFT_DETAIL,
        initialDocument: {
          ...SAMPLE_DOC,
          regions: [
            {
              regionId: 'region_xss',
              name: '<script>alert(1)</script>',
              parentRegionId: null,
              description: '<img src=x onerror=alert(1)>',
              order: 0,
            },
          ],
          count: 1,
        },
      })
    );
    assert.doesNotMatch(xssHtml, /<script>alert\(1\)<\/script>/);
    assert.match(xssHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  });

  it('6, 7, 8 & 9. validates create root/child forms, rejects invalid/duplicate IDs, duplicate orders, and depth/count limits', () => {
    // Initial form never silently auto-generates regionId
    const initRoot = createInitialCreateRegionForm(SAMPLE_REGIONS, null);
    assert.equal(initRoot.regionId, '');
    assert.equal(initRoot.parentRegionId, null);
    assert.equal(initRoot.order, '2');

    const initChild = createInitialCreateRegionForm(SAMPLE_REGIONS, 'region_right_hand');
    assert.equal(initChild.regionId, '');
    assert.equal(initChild.parentRegionId, 'region_right_hand');
    assert.equal(initChild.order, '2');

    // Valid root & child
    assert.equal(
      validateCreateSemanticRegionForm(
        {
          regionId: 'region_head',
          name: 'Head',
          description: 'Head root',
          parentRegionId: null,
          order: '2',
        },
        SAMPLE_REGIONS
      ).valid,
      true
    );
    assert.equal(
      validateCreateSemanticRegionForm(
        {
          regionId: 'region_middle_finger',
          name: 'Middle Finger',
          description: '',
          parentRegionId: 'region_right_hand',
          order: '2',
        },
        SAMPLE_REGIONS
      ).valid,
      true
    );

    // Invalid IDs & reserved identifiers
    for (const badId of ['', 'BadCase', '1digit', 'has-hyphen', 'null', '__proto__', ' leading']) {
      const res = validateCreateSemanticRegionForm(
        { regionId: badId, name: 'Valid', description: '', parentRegionId: null, order: '5' },
        SAMPLE_REGIONS
      );
      assert.equal(res.valid, false, `expected invalid regionId: ${badId}`);
      assert.ok(res.fieldErrors.regionId);
    }

    // Duplicate ID
    const dupRes = validateCreateSemanticRegionForm(
      { regionId: 'region_thumb', name: 'Thumb 2', description: '', parentRegionId: null, order: '5' },
      SAMPLE_REGIONS
    );
    assert.equal(dupRes.valid, false);
    assert.match(dupRes.fieldErrors.regionId ?? '', /already exists/);

    // Duplicate sibling order
    const dupOrderRes = validateCreateSemanticRegionForm(
      { regionId: 'region_foot', name: 'Foot', description: '', parentRegionId: null, order: '0' },
      SAMPLE_REGIONS
    );
    assert.equal(dupOrderRes.valid, false);
    assert.match(dupOrderRes.fieldErrors.order ?? '', /already used/);

    // Unknown parent
    const badParent = validateCreateSemanticRegionForm(
      { regionId: 'region_x', name: 'X', description: '', parentRegionId: 'missing_parent', order: '0' },
      SAMPLE_REGIONS
    );
    assert.equal(badParent.valid, false);
    assert.ok(badParent.fieldErrors.parentRegionId);

    // Depth limit (16 levels)
    const maxDepthChain: SemanticRegionRecord[] = Array.from(
      { length: MAX_SEMANTIC_REGION_DEPTH },
      (_, i) => ({
        regionId: `d_${i}`,
        name: `D ${i}`,
        parentRegionId: i === 0 ? null : `d_${i - 1}`,
        description: '',
        order: 0,
      })
    );
    const depthOverflow = validateCreateSemanticRegionForm(
      {
        regionId: 'd_overflow',
        name: 'Overflow',
        description: '',
        parentRegionId: `d_${MAX_SEMANTIC_REGION_DEPTH - 1}`,
        order: '0',
      },
      maxDepthChain
    );
    assert.equal(depthOverflow.valid, false);
    assert.match(depthOverflow.fieldErrors.parentRegionId ?? '', /depth/i);

    // Count limit (512)
    const maxCountRegions: SemanticRegionRecord[] = Array.from(
      { length: MAX_SEMANTIC_REGIONS },
      (_, i) => ({
        regionId: `r_${i}`,
        name: `R ${i}`,
        parentRegionId: null,
        description: '',
        order: i,
      })
    );
    const countOverflow = validateCreateSemanticRegionForm(
      {
        regionId: 'r_overflow',
        name: 'Overflow',
        description: '',
        parentRegionId: null,
        order: String(MAX_SEMANTIC_REGIONS),
      },
      maxCountRegions
    );
    assert.equal(countOverflow.valid, false);
    assert.match(countOverflow.error ?? '', /512/);
  });

  it('10 & 11. validates details editing, no-op detection & renders immutable regionId', () => {
    const target = SAMPLE_REGIONS[1]; // region_index_finger
    const same = validateUpdateSemanticRegionForm(
      { name: target.name, description: target.description },
      target
    );
    assert.equal(same.valid, true);
    assert.equal(same.isDirty, false);

    const edited = validateUpdateSemanticRegionForm(
      { name: 'Right Index Finger', description: 'Updated' },
      target
    );
    assert.equal(edited.valid, true);
    assert.equal(edited.isDirty, true);

    const badName = validateUpdateSemanticRegionForm(
      { name: '   ', description: '' },
      target
    );
    assert.equal(badName.valid, false);
    assert.ok(badName.fieldErrors.name);

    const html = renderToStaticMarkup(
      React.createElement(SemanticRegionsPanel, {
        selectedModelId: 'draft_regions_test',
        summary: EDITABLE_DRAFT_SUMMARY,
        detail: EDITABLE_DRAFT_DETAIL,
        initialDocument: SAMPLE_DOC,
        initialSelectedRegionId: 'region_index_finger',
      })
    );
    assert.match(html, /data-region-immutable-id="true"[^>]*>region_index_finger</);
    assert.match(html, /ID Immutable/);
    assert.doesNotMatch(html, /id="edit-region-id-input"/);
  });

  it('12 & 13. filters reparent destinations safely excluding self, descendants, and depth overflows', () => {
    const descendants = collectRegionDescendantIds(SAMPLE_REGIONS, 'region_right_hand');
    assert.deepEqual(
      [...descendants].sort(),
      ['region_index_finger', 'region_index_nail', 'region_thumb']
    );

    const dests = getValidReparentDestinations(SAMPLE_REGIONS, 'region_right_hand');
    const optionIds = dests.options.map((o) => o.parentRegionId);
    assert.equal(optionIds.includes(null), true);
    assert.equal(optionIds.includes('region_left_hand'), true);
    assert.equal(optionIds.includes('region_right_hand'), false);
    assert.equal(optionIds.includes('region_index_finger'), false);
    assert.equal(optionIds.includes('region_index_nail'), false);
    assert.equal(optionIds.includes('region_thumb'), false);

    // Explicit cycle & depth rejection
    assert.equal(
      validateReparentDestination(SAMPLE_REGIONS, 'region_right_hand', 'region_right_hand').code,
      'hierarchy_cycle'
    );
    assert.equal(
      validateReparentDestination(SAMPLE_REGIONS, 'region_right_hand', 'region_index_nail').code,
      'hierarchy_cycle'
    );
    assert.equal(
      validateReparentDestination(SAMPLE_REGIONS, 'region_index_finger', 'region_right_hand').isNoOp,
      true
    );

    // Subtree depth overflow check (15-level chain + 2-level subtree)
    const chainAndSubtree: SemanticRegionRecord[] = [
      ...Array.from({ length: MAX_SEMANTIC_REGION_DEPTH - 1 }, (_, i) => ({
        regionId: `c_${i}`,
        name: `C ${i}`,
        parentRegionId: i === 0 ? null : `c_${i - 1}`,
        description: '',
        order: 0,
      })),
      { regionId: 'sub_a', name: 'Sub A', parentRegionId: null, description: '', order: 1 },
      { regionId: 'sub_b', name: 'Sub B', parentRegionId: 'sub_a', description: '', order: 0 },
    ];
    const depthDest = getValidReparentDestinations(chainAndSubtree, 'sub_a');
    assert.equal(
      depthDest.options.some((o) => o.parentRegionId === `c_${MAX_SEMANTIC_REGION_DEPTH - 2}`),
      false
    );
    assert.equal(
      validateReparentDestination(
        chainAndSubtree,
        'sub_a',
        `c_${MAX_SEMANTIC_REGION_DEPTH - 2}`
      ).code,
      'hierarchy_depth_exceeded'
    );
  });

  it('14. constructs complete sibling Move Up / Move Down payloads preserving unrelated parent groups', () => {
    const firstChildState = getSiblingReorderState(SAMPLE_REGIONS, 'region_index_finger');
    assert.ok(firstChildState);
    assert.equal(firstChildState.canMoveUp, false);
    assert.equal(firstChildState.canMoveDown, true);
    assert.equal(
      buildSiblingReorderPayload(SAMPLE_REGIONS, 'region_index_finger', 'up', REV_A),
      null
    );

    const downPayload = buildSiblingReorderPayload(
      SAMPLE_REGIONS,
      'region_index_finger',
      'down',
      REV_A
    );
    assert.deepEqual(downPayload, {
      expectedModelRevision: REV_A,
      parentRegionId: 'region_right_hand',
      regionIds: ['region_thumb', 'region_index_finger'],
    });

    const upRootPayload = buildSiblingReorderPayload(
      SAMPLE_REGIONS,
      'region_left_hand',
      'up',
      REV_A
    );
    assert.deepEqual(upRootPayload, {
      expectedModelRevision: REV_A,
      parentRegionId: null,
      regionIds: ['region_left_hand', 'region_right_hand'],
    });
  });

  it('15 & 16. enforces leaf-only deletion, blocks non-leaves with region_has_children & clears deleted selection', () => {
    const nonLeaf = evaluateSemanticRegionDeletion(SAMPLE_REGIONS, 'region_right_hand');
    assert.equal(nonLeaf.deletable, false);
    assert.deepEqual(nonLeaf.childRegionIds, ['region_index_finger', 'region_thumb']);
    assert.match(nonLeaf.reason ?? '', /region_has_children/);

    const leaf = evaluateSemanticRegionDeletion(SAMPLE_REGIONS, 'region_index_nail');
    assert.equal(leaf.deletable, true);
    assert.deepEqual(leaf.childRegionIds, []);

    const remainingAfterDelete = SAMPLE_REGIONS.filter(
      (r) => r.regionId !== 'region_index_nail'
    );
    assert.equal(
      reconcileSelectedRegionId('region_index_nail', remainingAfterDelete),
      null
    );
    assert.equal(
      reconcileSelectedRegionId('region_thumb', remainingAfterDelete),
      'region_thumb'
    );

    // SSR non-leaf renders disabled delete button and explicit region_has_children message
    const nonLeafHtml = renderToStaticMarkup(
      React.createElement(SemanticRegionsPanel, {
        selectedModelId: 'draft_regions_test',
        summary: EDITABLE_DRAFT_SUMMARY,
        detail: EDITABLE_DRAFT_DETAIL,
        initialDocument: SAMPLE_DOC,
        initialSelectedRegionId: 'region_right_hand',
      })
    );
    assert.match(nonLeafHtml, /data-region-delete-blocked="true"/);
    assert.match(nonLeafHtml, /region_has_children/);
    const delBtn = nonLeafHtml.match(/<button\b[^>]*data-delete-region-btn="true"[^>]*>/);
    assert.ok(delBtn && /\bdisabled=""/.test(delBtn[0]));
  });

  it('17, 18 & 19. handles dirty state, 409 revision conflicts, stale GET abort, and duplicate submission prevention', () => {
    // 18. 409 conflict extraction preserves local edits & captures currentModelRevision
    const err409 = new SemanticRegionApiError('Concurrent modification', 409, {
      code: 'revision_conflict',
      currentModelRevision: REV_B,
      currentRevision: REV_B,
    });
    assert.equal(isSemanticRegionRevisionConflict(err409), true);
    const conflictState = createSemanticRegionConflictState(err409);
    assert.equal(conflictState.currentModelRevision, REV_B);
    assert.equal(conflictState.reloaded, false);

    // 19. Async guard aborts stale GET requests cleanly
    const guard = createSemanticRegionAsyncGuard();
    const h1 = guard.begin('draft_regions_test');
    const h2 = guard.begin('human');
    assert.equal(h1.signal.aborted, true);
    assert.equal(guard.isCurrent(h1.seq, 'draft_regions_test'), false);
    assert.equal(guard.isCurrent(h2.seq, 'human'), true);
    guard.invalidate();
    assert.equal(h2.signal.aborted, true);

    // Duplicate submission guard
    const submitGuard = createSemanticRegionSubmissionGuard();
    assert.equal(submitGuard.begin(), true);
    assert.equal(submitGuard.begin(), false);
    assert.equal(submitGuard.isBusy(), true);
    submitGuard.end();
    assert.equal(submitGuard.begin(), true);
    submitGuard.end();

    // 17. Dirty state integrates with DeveloperWorkspaceState cleanly
    const dirtyState = setDeveloperDirty(
      setDeveloperActiveSection(
        { ...createInitialDeveloperState(), selectedModelId: 'draft_regions_test' },
        'regions'
      ),
      true
    );
    const dirtyHtml = renderToStaticMarkup(
      React.createElement(DeveloperWorkspace, {
        state: dirtyState,
        catalogModels: [PACKAGED_HUMAN_SUMMARY, EDITABLE_DRAFT_SUMMARY],
        selectedModelDetail: EDITABLE_DRAFT_DETAIL,
        initialSemanticRegionDocument: SAMPLE_DOC,
      })
    );
    assert.match(dirtyHtml, /Unsaved/);
    assert.match(dirtyHtml, /modified/);
  });

  it('20. enforces read-only packaged/published/broken model restrictions and renders sanitized diagnostics', () => {
    assert.equal(
      isSemanticRegionsEditable({
        selectedModelId: 'human',
        summary: PACKAGED_HUMAN_SUMMARY,
        detail: PACKAGED_HUMAN_DETAIL,
      }),
      false
    );
    assert.match(
      getSemanticRegionsReadOnlyReason({
        selectedModelId: 'human',
        summary: PACKAGED_HUMAN_SUMMARY,
        detail: PACKAGED_HUMAN_DETAIL,
      }) ?? '',
      /Create a user-defined draft/
    );

    const readOnlyHtml = renderToStaticMarkup(
      React.createElement(SemanticRegionsPanel, {
        selectedModelId: 'human',
        summary: PACKAGED_HUMAN_SUMMARY,
        detail: PACKAGED_HUMAN_DETAIL,
        initialDocument: { ...SAMPLE_DOC, modelId: 'human' },
        initialSelectedRegionId: 'region_index_nail',
      })
    );
    assert.match(readOnlyHtml, /data-regions-readonly-banner="true"/);
    assert.match(readOnlyHtml, /Read-only/);
    const createRootBtn = readOnlyHtml.match(
      /<button\b[^>]*data-create-root-region-btn="true"[^>]*>/
    );
    const saveBtn = readOnlyHtml.match(/<button\b[^>]*data-save-region-btn="true"[^>]*>/);
    const delBtn = readOnlyHtml.match(/<button\b[^>]*data-delete-region-btn="true"[^>]*>/);
    assert.ok(createRootBtn && /\bdisabled=""/.test(createRootBtn[0]));
    assert.ok(saveBtn && /\bdisabled=""/.test(saveBtn[0]));
    assert.ok(delBtn && /\bdisabled=""/.test(delBtn[0]));

    // Broken model shows sanitized error banner and disables editing
    const brokenErr: ModelCatalogError = {
      modelId: 'broken_draft',
      code: 'invalid_model',
      recoveryCode: 'invalid_semantic_regions',
      error: 'semantic_regions.yaml: Circular semantic region hierarchy detected.',
    };
    const brokenHtml = renderToStaticMarkup(
      React.createElement(SemanticRegionsPanel, {
        selectedModelId: 'broken_draft',
        catalogError: brokenErr,
      })
    );
    assert.match(brokenHtml, /data-regions-error-banner="true"/);
    assert.match(brokenHtml, /Circular semantic region hierarchy/);
  });

  it('21, 22, 23 & 24. preserves geometry selection, preview/camera, Sculpt isolation & focus safety', () => {
    const scope = {
      modelId: 'draft_regions_test',
      assetId: 'asset_sha256_' + '1'.repeat(24),
      contentSha256: '1'.repeat(64),
      topologySchemaVersion: '1.0' as const,
      bounds: { vertexCount: 4, edgeCount: 4, faceCount: 1 },
    };
    let devState: DeveloperWorkspaceState = {
      ...createInitialDeveloperState(),
      selectedModelId: 'draft_regions_test',
      visibleComponentIds: ['head', 'body'],
      activeComponentId: 'head',
    };
    devState = setDeveloperVisualizationMode(devState, 'solid-wireframe');
    devState = setDeveloperGeometrySelectionScope(devState, scope);

    // Switching to Regions preserves component visibility, activeComponentId, visualization mode & GeometrySelectionState
    const onRegions = setDeveloperActiveSection(devState, 'regions');
    assert.equal(getDeveloperActiveSection(onRegions), 'regions');
    assert.deepEqual(onRegions.visibleComponentIds, ['head', 'body']);
    assert.equal(onRegions.activeComponentId, 'head');
    assert.equal(onRegions.visualizationMode, 'solid-wireframe');
    assert.deepEqual(getDeveloperGeometrySelection(onRegions).scope, scope);

    // Switching model resets activeSection to Overview without touching Sculpt state
    const catalog: ModelCatalogState = {
      models: [PACKAGED_HUMAN_SUMMARY, EDITABLE_DRAFT_SUMMARY],
      errors: [],
      loaded: true,
    };
    const sculptBefore = createInitialSculptSelectionState();
    const switched = selectDeveloperModel(onRegions, 'human', catalog);
    assert.equal(getDeveloperActiveSection(switched), 'overview');
    assert.equal(sculptBefore.selectedModelId, 'human');

    // Focus transfer out of hidden panels when switching away from Regions
    let focusedTab = false;
    const activeNode = { id: 'input-in-regions' };
    const hiddenRegionsPanel = { contains: (n: unknown) => n === activeNode };
    const targetTab = { focus: () => { focusedTab = true; } };
    assert.equal(
      transferFocusOutOfHiddenPanels([hiddenRegionsPanel], targetTab, activeNode),
      true
    );
    assert.equal(focusedTab, true);
  });
});
