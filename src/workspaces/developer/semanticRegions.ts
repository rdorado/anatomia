/**
 * Pure state, iterative hierarchy tree, validation, reparent, reorder,
 * conservative deletion, conflict-recovery, and async-guard helpers for
 * Developer Mode Semantic Regions (ANAT-304C).
 *
 * Strictly separated from:
 * - Session-local `GeometrySelectionState` (asset-scoped v:/e:/f: IDs)
 * - Procedural components (`activeComponentId`) and `geometryConfigRevision`
 * - Sculpt Mode state
 *
 * Uses strictly iterative graph traversals (zero recursion) and mirrors
 * backend ANAT-304A/304B schema bounds and validation rules.
 */

import {
  SemanticRegionApiError,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
  type ReorderSemanticRegionsRequest,
  type SemanticRegionDiagnostic,
  type SemanticRegionRecord,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  createDraftAsyncOperationGuard,
  type DraftAsyncOperationGuard,
} from './draftLifecycle';

export const SEMANTIC_REGION_SCHEMA_VERSION = '1.0';
export const MAX_SEMANTIC_REGIONS = 512;
export const MAX_SEMANTIC_REGION_DEPTH = 16; // 16 levels: depth 0 (root) .. depth 15
export const MAX_REGION_ID_LENGTH = 64;
export const MAX_REGION_NAME_LENGTH = 100;
export const MAX_REGION_DESCRIPTION_LENGTH = 512;
export const MAX_SIBLING_ORDER = 1_000_000;

export const REGION_ID_REGEX = /^[a-z][a-z0-9_]{0,63}$/;
export const RESERVED_REGION_IDS: ReadonlySet<string> = new Set([
  'null',
  'none',
  'true',
  'false',
  '__proto__',
  'constructor',
  'prototype',
]);

export const REGION_SELECTION_SEPARATION_NOTE =
  'Semantic regions define persistent conceptual model hierarchy only. They remain strictly separate from session-local mesh geometry selection (v:/e:/f:) and future Phase 2.6 geometry bindings.';

export const UNCERTAIN_MUTATION_OUTCOME_NOTE =
  'The mutation request ended before confirmation was received. Changes may already have committed on the backend — use Reload Latest to inspect authoritative draft state before retrying.';

export interface SemanticRegionsEditabilityInput {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
}

export function isSemanticRegionsEditable({
  selectedModelId,
  summary,
  detail,
  catalogError,
  selectionError,
}: SemanticRegionsEditabilityInput): boolean {
  if (!selectedModelId || catalogError || selectionError) {
    return false;
  }
  const source = detail && detail.modelId === selectedModelId ? detail : summary;
  if (!source) {
    return false;
  }
  return source.origin === 'user-defined' && source.status === 'draft';
}

export function getSemanticRegionsReadOnlyReason({
  selectedModelId,
  summary,
  detail,
  catalogError,
  selectionError,
}: SemanticRegionsEditabilityInput): string | null {
  if (!selectedModelId) {
    return 'Select a model to inspect its semantic region hierarchy.';
  }
  if (catalogError || selectionError) {
    return 'Selected model is unavailable or has validation errors; semantic region editing is disabled.';
  }
  const source = detail && detail.modelId === selectedModelId ? detail : summary;
  if (!source) {
    return 'Loading model details...';
  }
  if (source.origin !== 'user-defined') {
    return 'Packaged models are read-only. Create a user-defined draft to edit semantic regions.';
  }
  if (source.status !== 'draft') {
    return `Models with status "${source.status ?? 'unknown'}" are read-only. Create an editable draft to modify semantic regions.`;
  }
  return null;
}

function hasForbiddenControlChars(text: string, allowMultiline: boolean): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0 || code === 0x7f) return true;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) {
      return true;
    }
    if (code < 0x20) {
      if (allowMultiline && (code === 0x0a || code === 0x09)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

export function isValidRegionId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > MAX_REGION_ID_LENGTH) return false;
  if (RESERVED_REGION_IDS.has(value)) return false;
  return REGION_ID_REGEX.test(value);
}

export function validateRegionIdField(
  rawId: unknown,
  existingRegions: readonly SemanticRegionRecord[]
): string | null {
  if (typeof rawId !== 'string' || !rawId) {
    return 'Region ID is required (lowercase letters, digits, and underscores, starting with a letter).';
  }
  if (rawId !== rawId.trim()) {
    return 'Region ID cannot have leading or trailing whitespace.';
  }
  if (rawId.length > MAX_REGION_ID_LENGTH) {
    return `Region ID must be at most ${MAX_REGION_ID_LENGTH} characters.`;
  }
  if (RESERVED_REGION_IDS.has(rawId)) {
    return `Region ID "${rawId}" is a reserved identifier.`;
  }
  if (!REGION_ID_REGEX.test(rawId)) {
    return 'Region ID must match ^[a-z][a-z0-9_]{0,63}$ (lowercase ASCII only).';
  }
  if (existingRegions.some((r) => r.regionId === rawId)) {
    return `Region ID "${rawId}" already exists in this model.`;
  }
  return null;
}

export function validateRegionNameField(rawName: unknown): string | null {
  if (typeof rawName !== 'string' || !rawName.trim()) {
    return 'Region name is required.';
  }
  if (rawName !== rawName.trim()) {
    return 'Region name cannot have leading or trailing whitespace.';
  }
  if (rawName.length > MAX_REGION_NAME_LENGTH) {
    return `Region name must be at most ${MAX_REGION_NAME_LENGTH} characters.`;
  }
  if (hasForbiddenControlChars(rawName, false)) {
    return 'Region name must be single-line plain text without control characters.';
  }
  return null;
}

export function validateRegionDescriptionField(rawDescription: unknown): string | null {
  if (rawDescription === undefined || rawDescription === null) {
    return null;
  }
  if (typeof rawDescription !== 'string') {
    return 'Description must be plain text.';
  }
  if (rawDescription.length > MAX_REGION_DESCRIPTION_LENGTH) {
    return `Description must be at most ${MAX_REGION_DESCRIPTION_LENGTH} characters.`;
  }
  if (hasForbiddenControlChars(rawDescription, true)) {
    return 'Description cannot contain NUL or non-whitespace control characters.';
  }
  return null;
}

export function parseOrderInput(raw: string | number): {
  valid: boolean;
  value: number | null;
  error: string | null;
} {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > MAX_SIBLING_ORDER) {
      return {
        valid: false,
        value: null,
        error: `Order must be a whole number between 0 and ${MAX_SIBLING_ORDER}.`,
      };
    }
    return { valid: true, value: raw, error: null };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      value: null,
      error: `Order must be a nonnegative integer (0..${MAX_SIBLING_ORDER}).`,
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_SIBLING_ORDER) {
    return {
      valid: false,
      value: null,
      error: `Order must be between 0 and ${MAX_SIBLING_ORDER}.`,
    };
  }
  return { valid: true, value: parsed, error: null };
}

// ---------------------------------------------------------------------------
// Strictly Iterative Hierarchy Tree Construction & Traversal
// ---------------------------------------------------------------------------

export interface SemanticRegionTreeNode {
  record: SemanticRegionRecord;
  depth: number;
  childCount: number;
  descendantCount: number;
  hasChildren: boolean;
  children: SemanticRegionTreeNode[];
}

export interface FlattenedRegionTreeRow {
  node: SemanticRegionTreeNode;
  isExpanded: boolean;
  siblingIndex: number;
  siblingCount: number;
}

function compareSiblingRecords(a: SemanticRegionRecord, b: SemanticRegionRecord): number {
  if (a.order !== b.order) {
    return a.order - b.order;
  }
  return a.regionId.localeCompare(b.regionId);
}

/**
 * Construct a deterministic forest of `SemanticRegionTreeNode`s iteratively (zero recursion).
 * Siblings under each parent are ordered strictly by `(order, regionId)`.
 * Never mutates the input array or records.
 */
export function buildSemanticRegionTree(
  regions: readonly SemanticRegionRecord[]
): SemanticRegionTreeNode[] {
  if (regions.length === 0) {
    return [];
  }

  const byId = new Map<string, SemanticRegionRecord>();
  for (const r of regions) {
    if (!byId.has(r.regionId)) {
      byId.set(r.regionId, r);
    }
  }

  const childrenMap = new Map<string | null, SemanticRegionRecord[]>();
  for (const r of byId.values()) {
    const parentKey =
      r.parentRegionId !== null && byId.has(r.parentRegionId) && r.parentRegionId !== r.regionId
        ? r.parentRegionId
        : null;
    const bucket = childrenMap.get(parentKey);
    if (bucket) {
      bucket.push(r);
    } else {
      childrenMap.set(parentKey, [r]);
    }
  }

  for (const bucket of childrenMap.values()) {
    bucket.sort(compareSiblingRecords);
  }

  const nodeById = new Map<string, SemanticRegionTreeNode>();
  const roots: SemanticRegionTreeNode[] = [];
  const visited = new Set<string>();

  interface BuildItem {
    record: SemanticRegionRecord;
    depth: number;
    parentNode: SemanticRegionTreeNode | null;
  }

  const topRecords = childrenMap.get(null) ?? [];
  const stack: BuildItem[] = [];
  for (let i = topRecords.length - 1; i >= 0; i -= 1) {
    stack.push({ record: topRecords[i], depth: 0, parentNode: null });
  }

  const postOrder: SemanticRegionTreeNode[] = [];

  while (stack.length > 0) {
    const item = stack.pop()!;
    const rid = item.record.regionId;
    if (visited.has(rid)) continue;
    visited.add(rid);

    const node: SemanticRegionTreeNode = {
      record: item.record,
      depth: item.depth,
      childCount: 0,
      descendantCount: 0,
      hasChildren: false,
      children: [],
    };
    nodeById.set(rid, node);
    postOrder.push(node);

    if (item.parentNode) {
      item.parentNode.children.push(node);
    } else {
      roots.push(node);
    }

    const kids = childrenMap.get(rid);
    if (kids && kids.length > 0) {
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        if (!visited.has(kids[i].regionId)) {
          stack.push({
            record: kids[i],
            depth: item.depth + 1,
            parentNode: node,
          });
        }
      }
    }
  }

  // Bottom-up iterative aggregation of childCount and descendantCount
  for (let i = postOrder.length - 1; i >= 0; i -= 1) {
    const node = postOrder[i];
    node.childCount = node.children.length;
    node.hasChildren = node.children.length > 0;
    let totalDesc = 0;
    for (const child of node.children) {
      totalDesc += 1 + child.descendantCount;
    }
    node.descendantCount = totalDesc;
  }

  return roots;
}

/**
 * Flatten visible rows in deterministic pre-order iteratively (respecting `collapsedIds`).
 */
export function flattenVisibleRegionTree(
  roots: readonly SemanticRegionTreeNode[],
  collapsedIds: ReadonlySet<string>
): FlattenedRegionTreeRow[] {
  const rows: FlattenedRegionTreeRow[] = [];
  interface StackFrame {
    node: SemanticRegionTreeNode;
    siblingIndex: number;
    siblingCount: number;
  }
  const stack: StackFrame[] = [];
  for (let i = roots.length - 1; i >= 0; i -= 1) {
    stack.push({ node: roots[i], siblingIndex: i, siblingCount: roots.length });
  }

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { node, siblingIndex, siblingCount } = frame;
    const isExpanded = !collapsedIds.has(node.record.regionId);
    rows.push({ node, isExpanded, siblingIndex, siblingCount });
    if (node.hasChildren && isExpanded) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push({
          node: node.children[i],
          siblingIndex: i,
          siblingCount: node.children.length,
        });
      }
    }
  }
  return rows;
}

export function computeRegionDepth(
  regions: readonly SemanticRegionRecord[],
  regionId: string
): number {
  const byId = new Map(regions.map((r) => [r.regionId, r]));
  let depth = 0;
  let curr: string | null = regionId;
  const visited = new Set<string>();
  while (curr !== null) {
    if (visited.has(curr)) break;
    visited.add(curr);
    const rec = byId.get(curr);
    if (!rec || rec.parentRegionId === null) break;
    curr = rec.parentRegionId;
    depth += 1;
  }
  return depth;
}

export function computeSubtreeMaxHeight(
  regions: readonly SemanticRegionRecord[],
  rootRegionId: string
): number {
  const childrenByParent = new Map<string, string[]>();
  for (const r of regions) {
    if (r.parentRegionId !== null) {
      const list = childrenByParent.get(r.parentRegionId);
      if (list) list.push(r.regionId);
      else childrenByParent.set(r.parentRegionId, [r.regionId]);
    }
  }

  let maxH = 0;
  const visited = new Set<string>();
  const stack: Array<{ id: string; height: number }> = [{ id: rootRegionId, height: 0 }];
  while (stack.length > 0) {
    const { id, height } = stack.pop()!;
    if (visited.has(id)) continue;
    visited.add(id);
    if (height > maxH) maxH = height;
    const kids = childrenByParent.get(id);
    if (kids) {
      for (const kid of kids) {
        if (!visited.has(kid)) {
          stack.push({ id: kid, height: height + 1 });
        }
      }
    }
  }
  return maxH;
}

export function collectRegionDescendantIds(
  regions: readonly SemanticRegionRecord[],
  regionId: string
): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const r of regions) {
    if (r.parentRegionId !== null) {
      const list = childrenByParent.get(r.parentRegionId);
      if (list) list.push(r.regionId);
      else childrenByParent.set(r.parentRegionId, [r.regionId]);
    }
  }

  const descendants = new Set<string>();
  const stack: string[] = [...(childrenByParent.get(regionId) ?? [])];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (descendants.has(curr) || curr === regionId) continue;
    descendants.add(curr);
    const kids = childrenByParent.get(curr);
    if (kids) {
      for (const kid of kids) {
        if (!descendants.has(kid)) {
          stack.push(kid);
        }
      }
    }
  }
  return descendants;
}

// ---------------------------------------------------------------------------
// Create Form Validation (Never Auto-Generates regionId)
// ---------------------------------------------------------------------------

export interface CreateSemanticRegionFormValues {
  regionId: string;
  name: string;
  description: string;
  parentRegionId: string | null;
  order: string;
}

export interface SemanticRegionFormValidation {
  valid: boolean;
  fieldErrors: Record<string, string>;
  error: string | null;
  parsedOrder?: number;
}

export function suggestNextSiblingOrder(
  regions: readonly SemanticRegionRecord[],
  parentRegionId: string | null
): number {
  let maxOrder = -1;
  for (const r of regions) {
    if (r.parentRegionId === parentRegionId && r.order > maxOrder) {
      maxOrder = r.order;
    }
  }
  return Math.min(maxOrder + 1, MAX_SIBLING_ORDER);
}

export function createInitialCreateRegionForm(
  regions: readonly SemanticRegionRecord[],
  parentRegionId: string | null
): CreateSemanticRegionFormValues {
  return {
    regionId: '',
    name: '',
    description: '',
    parentRegionId,
    order: String(suggestNextSiblingOrder(regions, parentRegionId)),
  };
}

export function validateCreateSemanticRegionForm(
  values: CreateSemanticRegionFormValues,
  existingRegions: readonly SemanticRegionRecord[]
): SemanticRegionFormValidation {
  const fieldErrors: Record<string, string> = {};

  if (existingRegions.length >= MAX_SEMANTIC_REGIONS) {
    return {
      valid: false,
      fieldErrors: {},
      error: `Maximum semantic region limit (${MAX_SEMANTIC_REGIONS}) reached.`,
    };
  }

  const idErr = validateRegionIdField(values.regionId, existingRegions);
  if (idErr) fieldErrors.regionId = idErr;

  const nameErr = validateRegionNameField(values.name);
  if (nameErr) fieldErrors.name = nameErr;

  const descErr = validateRegionDescriptionField(values.description);
  if (descErr) fieldErrors.description = descErr;

  if (values.parentRegionId !== null) {
    const parentExists = existingRegions.some(
      (r) => r.regionId === values.parentRegionId
    );
    if (!parentExists) {
      fieldErrors.parentRegionId = `Parent region "${values.parentRegionId}" does not exist.`;
    } else {
      const parentDepth = computeRegionDepth(existingRegions, values.parentRegionId);
      if (parentDepth + 1 >= MAX_SEMANTIC_REGION_DEPTH) {
        fieldErrors.parentRegionId = `Cannot add child under "${values.parentRegionId}": maximum hierarchy depth (${MAX_SEMANTIC_REGION_DEPTH} levels) reached.`;
      }
    }
  }

  const orderCheck = parseOrderInput(values.order);
  if (!orderCheck.valid || orderCheck.value === null) {
    fieldErrors.order = orderCheck.error ?? 'Invalid sibling order.';
  } else {
    const duplicateOrder = existingRegions.find(
      (r) => r.parentRegionId === values.parentRegionId && r.order === orderCheck.value
    );
    if (duplicateOrder) {
      const scope =
        values.parentRegionId === null
          ? 'root level'
          : `parent "${values.parentRegionId}"`;
      fieldErrors.order = `Order ${orderCheck.value} is already used under ${scope} by "${duplicateOrder.regionId}".`;
    }
  }

  const firstErr = Object.values(fieldErrors)[0] ?? null;
  return {
    valid: firstErr === null,
    fieldErrors,
    error: firstErr,
    parsedOrder: orderCheck.value ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// Details Editor Validation (Immutable regionId)
// ---------------------------------------------------------------------------

export interface UpdateSemanticRegionFormValues {
  name: string;
  description: string;
}

export function validateUpdateSemanticRegionForm(
  values: UpdateSemanticRegionFormValues,
  current: SemanticRegionRecord
): SemanticRegionFormValidation & { isDirty: boolean } {
  const fieldErrors: Record<string, string> = {};
  const nameErr = validateRegionNameField(values.name);
  if (nameErr) fieldErrors.name = nameErr;

  const descErr = validateRegionDescriptionField(values.description);
  if (descErr) fieldErrors.description = descErr;

  const isDirty =
    values.name !== current.name || values.description !== current.description;
  const firstErr = Object.values(fieldErrors)[0] ?? null;
  return {
    valid: firstErr === null,
    fieldErrors,
    error: firstErr,
    isDirty,
  };
}

// ---------------------------------------------------------------------------
// Safe Reparent Destination Filtering & Validation
// ---------------------------------------------------------------------------

export interface ReparentDestinationOption {
  parentRegionId: string | null;
  label: string;
  depth: number;
  isCurrentParent: boolean;
}

export interface ReparentDestinationsResult {
  options: ReparentDestinationOption[];
  excludedSelfAndDescendantCount: number;
  excludedDepthCount: number;
  subtreeHeight: number;
  currentParentId: string | null;
}

export function getValidReparentDestinations(
  regions: readonly SemanticRegionRecord[],
  regionId: string
): ReparentDestinationsResult {
  const target = regions.find((r) => r.regionId === regionId);
  if (!target) {
    return {
      options: [],
      excludedSelfAndDescendantCount: 0,
      excludedDepthCount: 0,
      subtreeHeight: 0,
      currentParentId: null,
    };
  }

  const descendants = collectRegionDescendantIds(regions, regionId);
  const subtreeHeight = computeSubtreeMaxHeight(regions, regionId);
  const roots = buildSemanticRegionTree(regions);
  const flatAll = flattenVisibleRegionTree(roots, new Set());

  const options: ReparentDestinationOption[] = [
    {
      parentRegionId: null,
      label: 'Root (top level)',
      depth: -1,
      isCurrentParent: target.parentRegionId === null,
    },
  ];

  let excludedSelfAndDescendantCount = 0;
  let excludedDepthCount = 0;

  for (const row of flatAll) {
    const rid = row.node.record.regionId;
    if (rid === regionId || descendants.has(rid)) {
      excludedSelfAndDescendantCount += 1;
      continue;
    }
    const resultingMaxDepth = row.node.depth + 1 + subtreeHeight;
    if (resultingMaxDepth >= MAX_SEMANTIC_REGION_DEPTH) {
      excludedDepthCount += 1;
      continue;
    }
    const indent = row.node.depth > 0 ? `${'  '.repeat(row.node.depth)}↳ ` : '';
    options.push({
      parentRegionId: rid,
      label: `${indent}${row.node.record.name} (${rid})`,
      depth: row.node.depth,
      isCurrentParent: target.parentRegionId === rid,
    });
  }

  return {
    options,
    excludedSelfAndDescendantCount,
    excludedDepthCount,
    subtreeHeight,
    currentParentId: target.parentRegionId,
  };
}

export function validateReparentDestination(
  regions: readonly SemanticRegionRecord[],
  regionId: string,
  targetParentId: string | null
): {
  valid: boolean;
  isNoOp: boolean;
  code: string | null;
  error: string | null;
} {
  const target = regions.find((r) => r.regionId === regionId);
  if (!target) {
    return {
      valid: false,
      isNoOp: false,
      code: 'region_not_found',
      error: `Region "${regionId}" no longer exists.`,
    };
  }
  if (targetParentId === target.parentRegionId) {
    return { valid: true, isNoOp: true, code: null, error: null };
  }
  if (targetParentId !== null) {
    if (targetParentId === regionId) {
      return {
        valid: false,
        isNoOp: false,
        code: 'hierarchy_cycle',
        error: 'A region cannot be moved under itself.',
      };
    }
    const destExists = regions.some((r) => r.regionId === targetParentId);
    if (!destExists) {
      return {
        valid: false,
        isNoOp: false,
        code: 'invalid_request',
        error: `Destination parent "${targetParentId}" does not exist.`,
      };
    }
    const descendants = collectRegionDescendantIds(regions, regionId);
    if (descendants.has(targetParentId)) {
      return {
        valid: false,
        isNoOp: false,
        code: 'hierarchy_cycle',
        error: `Cannot move "${regionId}" under its own descendant "${targetParentId}".`,
      };
    }
    const destDepth = computeRegionDepth(regions, targetParentId);
    const subtreeHeight = computeSubtreeMaxHeight(regions, regionId);
    if (destDepth + 1 + subtreeHeight >= MAX_SEMANTIC_REGION_DEPTH) {
      return {
        valid: false,
        isNoOp: false,
        code: 'hierarchy_depth_exceeded',
        error: `Moving "${regionId}" under "${targetParentId}" would exceed the maximum hierarchy depth (${MAX_SEMANTIC_REGION_DEPTH} levels).`,
      };
    }
  }
  return { valid: true, isNoOp: false, code: null, error: null };
}

// ---------------------------------------------------------------------------
// Complete Sibling Reorder (Move Up / Move Down)
// ---------------------------------------------------------------------------

export interface SiblingReorderState {
  parentRegionId: string | null;
  siblings: SemanticRegionRecord[];
  index: number;
  canMoveUp: boolean;
  canMoveDown: boolean;
}

export function getSiblingReorderState(
  regions: readonly SemanticRegionRecord[],
  regionId: string
): SiblingReorderState | null {
  const target = regions.find((r) => r.regionId === regionId);
  if (!target) return null;
  const siblings = regions
    .filter((r) => r.parentRegionId === target.parentRegionId)
    .sort(compareSiblingRecords);
  const index = siblings.findIndex((r) => r.regionId === regionId);
  if (index < 0) return null;
  return {
    parentRegionId: target.parentRegionId,
    siblings,
    index,
    canMoveUp: index > 0,
    canMoveDown: index < siblings.length - 1,
  };
}

export function buildSiblingReorderPayload(
  regions: readonly SemanticRegionRecord[],
  regionId: string,
  direction: 'up' | 'down',
  expectedModelRevision: string
): ReorderSemanticRegionsRequest | null {
  const state = getSiblingReorderState(regions, regionId);
  if (!state) return null;
  const targetIndex = direction === 'up' ? state.index - 1 : state.index + 1;
  if (targetIndex < 0 || targetIndex >= state.siblings.length) {
    return null;
  }
  const regionIds = state.siblings.map((r) => r.regionId);
  const tmp = regionIds[state.index];
  regionIds[state.index] = regionIds[targetIndex];
  regionIds[targetIndex] = tmp;
  return {
    expectedModelRevision,
    parentRegionId: state.parentRegionId,
    regionIds,
  };
}

// ---------------------------------------------------------------------------
// Conservative Leaf-Only Deletion Evaluator
// ---------------------------------------------------------------------------

export interface SemanticRegionDeletionEvaluation {
  deletable: boolean;
  childRegionIds: string[];
  reason: string | null;
}

export function evaluateSemanticRegionDeletion(
  regions: readonly SemanticRegionRecord[],
  regionId: string
): SemanticRegionDeletionEvaluation {
  const target = regions.find((r) => r.regionId === regionId);
  if (!target) {
    return {
      deletable: false,
      childRegionIds: [],
      reason: 'Selected region no longer exists.',
    };
  }
  const childRegionIds = regions
    .filter((r) => r.parentRegionId === regionId)
    .sort(compareSiblingRecords)
    .map((r) => r.regionId);

  if (childRegionIds.length > 0) {
    return {
      deletable: false,
      childRegionIds,
      reason: `Cannot delete "${target.name}" (${regionId}) because it has ${childRegionIds.length} child region${childRegionIds.length === 1 ? '' : 's'} (region_has_children). Delete or reparent child regions first.`,
    };
  }
  return {
    deletable: true,
    childRegionIds: [],
    reason: null,
  };
}

// ---------------------------------------------------------------------------
// Selection Reconciliation, Keyboard Tree Nav, Conflicts & Async Guards
// ---------------------------------------------------------------------------

export function reconcileSelectedRegionId(
  currentRegionId: string | null,
  regions: readonly SemanticRegionRecord[]
): string | null {
  if (!currentRegionId) return null;
  return regions.some((r) => r.regionId === currentRegionId)
    ? currentRegionId
    : null;
}

export type TreeKeyboardAction =
  | { type: 'select'; regionId: string }
  | { type: 'expand'; regionId: string }
  | { type: 'collapse'; regionId: string }
  | null;

export function resolveNextTreeRegionKey(
  rows: readonly FlattenedRegionTreeRow[],
  currentRegionId: string,
  key: string
): TreeKeyboardAction {
  if (rows.length === 0) return null;
  const idx = rows.findIndex((r) => r.node.record.regionId === currentRegionId);
  if (idx < 0) return null;
  const currentRow = rows[idx];

  switch (key) {
    case 'ArrowDown':
      return idx + 1 < rows.length
        ? { type: 'select', regionId: rows[idx + 1].node.record.regionId }
        : null;
    case 'ArrowUp':
      return idx - 1 >= 0
        ? { type: 'select', regionId: rows[idx - 1].node.record.regionId }
        : null;
    case 'Home':
      return { type: 'select', regionId: rows[0].node.record.regionId };
    case 'End':
      return { type: 'select', regionId: rows[rows.length - 1].node.record.regionId };
    case 'ArrowRight':
      if (currentRow.node.hasChildren) {
        if (!currentRow.isExpanded) {
          return { type: 'expand', regionId: currentRegionId };
        }
        return {
          type: 'select',
          regionId: currentRow.node.children[0].record.regionId,
        };
      }
      return null;
    case 'ArrowLeft':
      if (currentRow.node.hasChildren && currentRow.isExpanded) {
        return { type: 'collapse', regionId: currentRegionId };
      }
      if (currentRow.node.record.parentRegionId !== null) {
        return { type: 'select', regionId: currentRow.node.record.parentRegionId };
      }
      return null;
    default:
      return null;
  }
}

export interface SemanticRegionConflictState {
  message: string;
  currentModelRevision: string | null;
  currentRevision: string | null;
  reloaded: boolean;
}

export function isSemanticRegionRevisionConflict(err: unknown): boolean {
  return (
    err instanceof SemanticRegionApiError &&
    err.status === 409 &&
    err.code === 'revision_conflict'
  );
}

export function createSemanticRegionConflictState(
  err: unknown
): SemanticRegionConflictState {
  if (err instanceof SemanticRegionApiError) {
    return {
      message:
        err.message ||
        'Draft changed concurrently. Reload latest state and retry explicitly.',
      currentModelRevision: err.currentModelRevision ?? null,
      currentRevision: err.currentRevision ?? null,
      reloaded: false,
    };
  }
  return {
    message: 'Draft revision conflict detected. Reload latest state before retrying.',
    currentModelRevision: null,
    currentRevision: null,
    reloaded: false,
  };
}

export function extractSemanticRegionDiagnostics(
  err: unknown
): SemanticRegionDiagnostic[] {
  if (err instanceof SemanticRegionApiError && Array.isArray(err.diagnostics)) {
    return err.diagnostics;
  }
  return [];
}

export function createSemanticRegionAsyncGuard(): DraftAsyncOperationGuard {
  return createDraftAsyncOperationGuard();
}

export interface SemanticRegionSubmissionGuard {
  begin: () => boolean;
  end: () => void;
  isBusy: () => boolean;
}

export function createSemanticRegionSubmissionGuard(): SemanticRegionSubmissionGuard {
  let busy = false;
  return {
    begin() {
      if (busy) return false;
      busy = true;
      return true;
    },
    end() {
      busy = false;
    },
    isBusy() {
      return busy;
    },
  };
}
