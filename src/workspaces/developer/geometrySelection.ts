/**
 * Session-local geometry selection identity contracts and pure state operations
 * for Developer Mode imported Wavefront OBJ assets (Phase 2.4 — ANAT-303A).
 *
 * Architectural Invariants:
 * - Authoritative identity tuple:
 *     (assetId, contentSha256, topologySchemaVersion, elementKind, elementId)
 * - Canonical zero-based source IDs only:
 *     vertex -> v:<source_index>
 *     edge   -> e:<canonical_edge_index>
 *     face   -> f:<source_polygon_index>
 * - Never accepts GPU buffer indices, derived render triangle indices, negative
 *   indices, leading-zero/malformed IDs, or references from another asset,
 *   content hash, or topology schema version.
 * - Strictly session-local in memory only: NEVER persisted to YAML, snapshots,
 *   localStorage, IndexedDB, or backend APIs; NEVER mutates modelRevision,
 *   geometryConfigRevision, procedural caches, or draft dirty state.
 * - Per-kind selection semantics: switching `activeKind` preserves selections
 *   stored in the other element kinds while displaying/targeting `activeKind`.
 *   Switching to a different asset, content hash, schema version, or model
 *   clears selections to avoid ambiguous hidden selections.
 */

import type { MeshTopologySummaryResponse } from '../../api/backendClient';

export const GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION = '1.0' as const;
export const GEOMETRY_SELECTION_IDENTITY_SCOPE = 'immutable_asset_content' as const;

export type GeometryElementKind = 'vertex' | 'edge' | 'face';

export const GEOMETRY_ELEMENT_KINDS: readonly GeometryElementKind[] = [
  'vertex',
  'edge',
  'face',
] as const;

export const DEFAULT_GEOMETRY_ELEMENT_KIND: GeometryElementKind = 'vertex';

export interface GeometryElementReference {
  readonly assetId: string;
  readonly contentSha256: string;
  readonly topologySchemaVersion: string;
  readonly elementKind: GeometryElementKind;
  readonly elementId: string;
}

export interface GeometryTopologyBounds {
  readonly vertexCount: number;
  readonly edgeCount: number;
  readonly faceCount: number;
}

export interface GeometrySelectionScope {
  readonly modelId: string;
  readonly assetId: string;
  readonly contentSha256: string;
  readonly topologySchemaVersion: string;
  readonly bounds?: GeometryTopologyBounds | null;
}

export interface GeometrySelectionState {
  readonly scope: GeometrySelectionScope | null;
  readonly activeKind: GeometryElementKind;
  readonly selectedVertexIds: readonly string[];
  readonly selectedEdgeIds: readonly string[];
  readonly selectedFaceIds: readonly string[];
  readonly lastSelected: GeometryElementReference | null;
  readonly selectionRevision: number;
}

export interface GeometrySelectionCounts {
  readonly vertices: number;
  readonly edges: number;
  readonly faces: number;
  readonly total: number;
  readonly activeKindCount: number;
}

export interface ParsedGeometryElementId {
  readonly kind: GeometryElementKind;
  readonly index: number;
  readonly elementId: string;
}

export type GeometryElementValidationResult =
  | {
      readonly valid: true;
      readonly kind: GeometryElementKind;
      readonly index: number;
      readonly elementId: string;
    }
  | {
      readonly valid: false;
      readonly reason:
        | 'missing_scope'
        | 'invalid_scope'
        | 'invalid_reference'
        | 'asset_mismatch'
        | 'content_hash_mismatch'
        | 'topology_schema_mismatch'
        | 'invalid_element_kind'
        | 'malformed_element_id'
        | 'missing_topology_bounds'
        | 'index_out_of_range';
      readonly message: string;
    };

const CONTENT_SHA256_RE = /^[0-9a-f]{64}$/;
const VERTEX_ID_RE = /^v:(0|[1-9]\d*)$/;
const EDGE_ID_RE = /^e:(0|[1-9]\d*)$/;
const FACE_ID_RE = /^f:(0|[1-9]\d*)$/;

const KIND_PREFIX: Record<GeometryElementKind, string> = {
  vertex: 'v',
  edge: 'e',
  face: 'f',
};

export function isGeometryElementKind(value: unknown): value is GeometryElementKind {
  return value === 'vertex' || value === 'edge' || value === 'face';
}

export function isValidContentSha256(value: unknown): value is string {
  return typeof value === 'string' && CONTENT_SHA256_RE.test(value);
}

export function isValidTopologyBounds(
  bounds: unknown
): bounds is GeometryTopologyBounds {
  if (!bounds || typeof bounds !== 'object') return false;
  const b = bounds as Partial<GeometryTopologyBounds>;
  return (
    typeof b.vertexCount === 'number' &&
    Number.isInteger(b.vertexCount) &&
    b.vertexCount >= 0 &&
    typeof b.edgeCount === 'number' &&
    Number.isInteger(b.edgeCount) &&
    b.edgeCount >= 0 &&
    typeof b.faceCount === 'number' &&
    Number.isInteger(b.faceCount) &&
    b.faceCount >= 0
  );
}

export function isValidGeometrySelectionScope(
  scope: unknown
): scope is GeometrySelectionScope {
  if (!scope || typeof scope !== 'object') return false;
  const s = scope as Partial<GeometrySelectionScope>;
  if (typeof s.modelId !== 'string' || s.modelId.trim() === '' || s.modelId !== s.modelId.trim()) {
    return false;
  }
  if (typeof s.assetId !== 'string' || s.assetId.trim() === '' || s.assetId !== s.assetId.trim()) {
    return false;
  }
  if (!isValidContentSha256(s.contentSha256)) {
    return false;
  }
  if (s.topologySchemaVersion !== GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION) {
    return false;
  }
  if (s.bounds !== undefined && s.bounds !== null && !isValidTopologyBounds(s.bounds)) {
    return false;
  }
  return true;
}

export function areGeometrySelectionScopesEqual(
  a: GeometrySelectionScope | null | undefined,
  b: GeometrySelectionScope | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.modelId === b.modelId &&
    a.assetId === b.assetId &&
    a.contentSha256 === b.contentSha256 &&
    a.topologySchemaVersion === b.topologySchemaVersion
  );
}

function areTopologyBoundsEqual(
  a: GeometryTopologyBounds | null | undefined,
  b: GeometryTopologyBounds | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.vertexCount === b.vertexCount &&
    a.edgeCount === b.edgeCount &&
    a.faceCount === b.faceCount
  );
}

function cloneScope(scope: GeometrySelectionScope): GeometrySelectionScope {
  return {
    modelId: scope.modelId,
    assetId: scope.assetId,
    contentSha256: scope.contentSha256,
    topologySchemaVersion: scope.topologySchemaVersion,
    bounds: scope.bounds
      ? {
          vertexCount: scope.bounds.vertexCount,
          edgeCount: scope.bounds.edgeCount,
          faceCount: scope.bounds.faceCount,
        }
      : null,
  };
}

function cloneReference(ref: GeometryElementReference): GeometryElementReference {
  return {
    assetId: ref.assetId,
    contentSha256: ref.contentSha256,
    topologySchemaVersion: ref.topologySchemaVersion,
    elementKind: ref.elementKind,
    elementId: ref.elementId,
  };
}

/**
 * Formats a canonical zero-based source element ID (`v:<index>`, `e:<index>`, `f:<index>`).
 */
export function formatGeometryElementId(
  kind: GeometryElementKind,
  index: number
): string {
  if (!isGeometryElementKind(kind)) {
    throw new RangeError(`Invalid geometry element kind: ${String(kind)}`);
  }
  if (!Number.isInteger(index) || index < 0 || !Number.isSafeInteger(index)) {
    throw new RangeError(
      `Geometry element index must be a non-negative safe integer, received: ${String(index)}`
    );
  }
  return `${KIND_PREFIX[kind]}:${index}`;
}

/**
 * Strictly parses a canonical source element ID (`v:<index>`, `e:<index>`, `f:<index>`).
 * Rejects negative indices, leading zeros, whitespace, non-integers, GPU buffer indices,
 * derived triangle indices, and kind mismatches.
 */
export function parseGeometryElementId(
  elementId: unknown,
  expectedKind?: GeometryElementKind
): ParsedGeometryElementId | null {
  if (typeof elementId !== 'string') return null;

  let kind: GeometryElementKind | null = null;
  let match: RegExpMatchArray | null = null;

  if (VERTEX_ID_RE.test(elementId)) {
    kind = 'vertex';
    match = elementId.match(VERTEX_ID_RE);
  } else if (EDGE_ID_RE.test(elementId)) {
    kind = 'edge';
    match = elementId.match(EDGE_ID_RE);
  } else if (FACE_ID_RE.test(elementId)) {
    kind = 'face';
    match = elementId.match(FACE_ID_RE);
  } else {
    return null;
  }

  if (!kind || !match) return null;
  if (expectedKind !== undefined && kind !== expectedKind) {
    return null;
  }

  const index = Number(match[1]);
  if (!Number.isSafeInteger(index) || index < 0) {
    return null;
  }

  return {
    kind,
    index,
    elementId,
  };
}

/**
 * Builds an authoritative GeometrySelectionScope from an ANAT-302A topology summary.
 * Rejects unverified, unsupported-schema, invalid-count, or stale/mismatched summaries
 * by returning null. Uses source polygon count (`counts.faces`) — NEVER render triangle count.
 */
export function createGeometrySelectionScopeFromTopologySummary(
  summary: MeshTopologySummaryResponse | null | undefined,
  expected?: {
    modelId?: string | null;
    assetId?: string | null;
    contentSha256?: string | null;
  }
): GeometrySelectionScope | null {
  if (!summary || typeof summary !== 'object') return null;
  if (summary.integrityVerified !== true) return null;
  if (summary.topologySchemaVersion !== GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION) {
    return null;
  }
  if (summary.identityScope !== GEOMETRY_SELECTION_IDENTITY_SCOPE) {
    return null;
  }
  if (!summary.counts || typeof summary.counts !== 'object') return null;

  const bounds: GeometryTopologyBounds = {
    vertexCount: summary.counts.vertices,
    edgeCount: summary.counts.edges,
    faceCount: summary.counts.faces,
  };

  const scope: GeometrySelectionScope = {
    modelId: summary.modelId,
    assetId: summary.assetId,
    contentSha256: summary.contentSha256,
    topologySchemaVersion: summary.topologySchemaVersion,
    bounds,
  };

  if (!isValidGeometrySelectionScope(scope)) {
    return null;
  }

  if (expected?.modelId && scope.modelId !== expected.modelId) {
    return null;
  }
  if (expected?.assetId && scope.assetId !== expected.assetId) {
    return null;
  }
  if (expected?.contentSha256 && scope.contentSha256 !== expected.contentSha256) {
    return null;
  }

  return scope;
}

function getBoundCountForKind(
  bounds: GeometryTopologyBounds,
  kind: GeometryElementKind
): number {
  switch (kind) {
    case 'vertex':
      return bounds.vertexCount;
    case 'edge':
      return bounds.edgeCount;
    case 'face':
      return bounds.faceCount;
  }
}

/**
 * Validates a GeometryElementReference against the active GeometrySelectionScope and
 * authoritative source topology bounds (never derived render triangle counts).
 */
export function validateGeometryElementReference(
  ref: GeometryElementReference | null | undefined,
  scope: GeometrySelectionScope | null | undefined,
  boundsOverride?: GeometryTopologyBounds | null
): GeometryElementValidationResult {
  if (!scope) {
    return {
      valid: false,
      reason: 'missing_scope',
      message: 'No active asset selection scope is set.',
    };
  }
  if (!isValidGeometrySelectionScope(scope)) {
    return {
      valid: false,
      reason: 'invalid_scope',
      message: 'Active selection scope is invalid.',
    };
  }
  if (!ref || typeof ref !== 'object') {
    return {
      valid: false,
      reason: 'invalid_reference',
      message: 'Element reference is missing.',
    };
  }
  if (ref.topologySchemaVersion !== GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION ||
      ref.topologySchemaVersion !== scope.topologySchemaVersion) {
    return {
      valid: false,
      reason: 'topology_schema_mismatch',
      message: `Topology schema '${String(ref.topologySchemaVersion)}' does not match active schema '${scope.topologySchemaVersion}'.`,
    };
  }
  if (ref.assetId !== scope.assetId) {
    return {
      valid: false,
      reason: 'asset_mismatch',
      message: `Element assetId '${String(ref.assetId)}' does not match active asset '${scope.assetId}'.`,
    };
  }
  if (!isValidContentSha256(ref.contentSha256) || ref.contentSha256 !== scope.contentSha256) {
    return {
      valid: false,
      reason: 'content_hash_mismatch',
      message: 'Element contentSha256 does not match the active immutable asset content.',
    };
  }
  if (!isGeometryElementKind(ref.elementKind)) {
    return {
      valid: false,
      reason: 'invalid_element_kind',
      message: `Unsupported geometry element kind '${String(ref.elementKind)}'.`,
    };
  }
  const parsed = parseGeometryElementId(ref.elementId, ref.elementKind);
  if (!parsed) {
    return {
      valid: false,
      reason: 'malformed_element_id',
      message: `Malformed ${ref.elementKind} element ID '${String(ref.elementId)}'.`,
    };
  }

  const effectiveBounds = boundsOverride !== undefined ? boundsOverride : scope.bounds;
  if (!effectiveBounds || !isValidTopologyBounds(effectiveBounds)) {
    return {
      valid: false,
      reason: 'missing_topology_bounds',
      message: 'Authoritative source topology counts are required to validate element bounds.',
    };
  }

  const limit = getBoundCountForKind(effectiveBounds, parsed.kind);
  if (parsed.index < 0 || parsed.index >= limit) {
    return {
      valid: false,
      reason: 'index_out_of_range',
      message: `${parsed.kind} index ${parsed.index} is out of range [0, ${limit}).`,
    };
  }

  return {
    valid: true,
    kind: parsed.kind,
    index: parsed.index,
    elementId: parsed.elementId,
  };
}

function getSelectedListForKind(
  state: GeometrySelectionState,
  kind: GeometryElementKind
): readonly string[] {
  switch (kind) {
    case 'vertex':
      return state.selectedVertexIds;
    case 'edge':
      return state.selectedEdgeIds;
    case 'face':
      return state.selectedFaceIds;
  }
}

function withSelectedListForKind(
  state: GeometrySelectionState,
  kind: GeometryElementKind,
  nextIds: readonly string[],
  nextLastSelected: GeometryElementReference | null
): GeometrySelectionState {
  return {
    ...state,
    selectedVertexIds: kind === 'vertex' ? nextIds : state.selectedVertexIds,
    selectedEdgeIds: kind === 'edge' ? nextIds : state.selectedEdgeIds,
    selectedFaceIds: kind === 'face' ? nextIds : state.selectedFaceIds,
    lastSelected: nextLastSelected,
    selectionRevision: state.selectionRevision + 1,
  };
}

function insertCanonicalSorted(list: readonly string[], elementId: string): string[] {
  const targetParsed = parseGeometryElementId(elementId);
  const targetIndex = targetParsed ? targetParsed.index : Number.MAX_SAFE_INTEGER;
  const next = [...list, elementId];
  next.sort((a, b) => {
    const pa = parseGeometryElementId(a);
    const pb = parseGeometryElementId(b);
    const ia = pa ? pa.index : targetIndex;
    const ib = pb ? pb.index : targetIndex;
    return ia - ib;
  });
  return next;
}

/**
 * Creates a fresh empty session-local GeometrySelectionState.
 */
export function createEmptyGeometrySelection(
  activeKind: GeometryElementKind = DEFAULT_GEOMETRY_ELEMENT_KIND
): GeometrySelectionState {
  return {
    scope: null,
    activeKind: isGeometryElementKind(activeKind)
      ? activeKind
      : DEFAULT_GEOMETRY_ELEMENT_KIND,
    selectedVertexIds: [],
    selectedEdgeIds: [],
    selectedFaceIds: [],
    lastSelected: null,
    selectionRevision: 0,
  };
}

/**
 * Updates the active GeometrySelectionScope.
 * - Passing `null` clears any existing selection and resets `scope` to `null`.
 * - Passing an invalid scope is rejected without corrupting state.
 * - Passing a scope matching the exact `(modelId, assetId, contentSha256, topologySchemaVersion)`
 *   preserves existing selections (e.g., duplicate import of identical OBJ content), updating
 *   authoritative `bounds` cleanly when newly available.
 * - Switching to a different model, asset, content hash, or topology schema version clears
 *   all selections deterministically to prevent ambiguous hidden selections.
 */
export function setGeometrySelectionScope(
  state: GeometrySelectionState,
  nextScope: GeometrySelectionScope | null
): GeometrySelectionState {
  if (nextScope === null) {
    if (
      state.scope === null &&
      state.selectedVertexIds.length === 0 &&
      state.selectedEdgeIds.length === 0 &&
      state.selectedFaceIds.length === 0 &&
      state.lastSelected === null
    ) {
      return state;
    }
    return {
      ...state,
      scope: null,
      selectedVertexIds: [],
      selectedEdgeIds: [],
      selectedFaceIds: [],
      lastSelected: null,
      selectionRevision: state.selectionRevision + 1,
    };
  }

  if (!isValidGeometrySelectionScope(nextScope)) {
    return state;
  }

  if (areGeometrySelectionScopesEqual(state.scope, nextScope)) {
    const prevBounds = state.scope?.bounds ?? null;
    const nextBounds = nextScope.bounds ?? prevBounds;
    if (areTopologyBoundsEqual(prevBounds, nextBounds)) {
      return state;
    }
    return {
      ...state,
      scope: cloneScope({ ...nextScope, bounds: nextBounds }),
    };
  }

  return {
    ...state,
    scope: cloneScope(nextScope),
    selectedVertexIds: [],
    selectedEdgeIds: [],
    selectedFaceIds: [],
    lastSelected: null,
    selectionRevision: state.selectionRevision + 1,
  };
}

/**
 * Safely reconciles selection scope against an incoming ANAT-302A topology summary.
 * Rejects stale or mismatched summaries (different modelId or assetId from the currently
 * active Developer selection) so delayed async responses cannot overwrite or restore
 * an outdated selection scope.
 */
export function reconcileGeometrySelectionWithTopologySummary(
  state: GeometrySelectionState,
  summary: MeshTopologySummaryResponse | null | undefined,
  activeModelId: string | null,
  activeAssetId: string | null
): GeometrySelectionState {
  if (!activeModelId || !activeAssetId) {
    return setGeometrySelectionScope(state, null);
  }
  if (!summary) {
    if (
      state.scope &&
      (state.scope.modelId !== activeModelId || state.scope.assetId !== activeAssetId)
    ) {
      return setGeometrySelectionScope(state, null);
    }
    return state;
  }

  const nextScope = createGeometrySelectionScopeFromTopologySummary(summary, {
    modelId: activeModelId,
    assetId: activeAssetId,
  });
  if (!nextScope) {
    // Stale or invalid summary: never restore or corrupt active selection
    return state;
  }

  return setGeometrySelectionScope(state, nextScope);
}

/**
 * Switches the active element kind (`vertex` | `edge` | `face`).
 * Per-kind semantics: selections stored for the other element kinds are preserved.
 */
export function setActiveGeometryElementKind(
  state: GeometrySelectionState,
  kind: GeometryElementKind
): GeometrySelectionState {
  if (!isGeometryElementKind(kind) || state.activeKind === kind) {
    return state;
  }
  return {
    ...state,
    activeKind: kind,
    selectionRevision: state.selectionRevision + 1,
  };
}

/**
 * Single selection: replaces the selected set for `ref.elementKind` with `[ref.elementId]`,
 * preserving selections in the other element kinds. Rejects invalid, malformed, out-of-range,
 * or out-of-scope references by returning `state` unchanged.
 */
export function selectGeometryElement(
  state: GeometrySelectionState,
  ref: GeometryElementReference,
  bounds?: GeometryTopologyBounds | null
): GeometrySelectionState {
  const check = validateGeometryElementReference(ref, state.scope, bounds);
  if (!check.valid) {
    return state;
  }
  const current = getSelectedListForKind(state, check.kind);
  const normalizedRef = cloneReference(ref);
  if (
    current.length === 1 &&
    current[0] === check.elementId &&
    state.lastSelected?.elementKind === normalizedRef.elementKind &&
    state.lastSelected?.elementId === normalizedRef.elementId &&
    state.lastSelected?.assetId === normalizedRef.assetId
  ) {
    return state;
  }
  return withSelectedListForKind(state, check.kind, [check.elementId], normalizedRef);
}

/**
 * Additive selection (idempotent): adds a validated element ID in deterministic numeric
 * source-index order without storing duplicates.
 */
export function addGeometryElement(
  state: GeometrySelectionState,
  ref: GeometryElementReference,
  bounds?: GeometryTopologyBounds | null
): GeometrySelectionState {
  const check = validateGeometryElementReference(ref, state.scope, bounds);
  if (!check.valid) {
    return state;
  }
  const current = getSelectedListForKind(state, check.kind);
  if (current.includes(check.elementId)) {
    return state;
  }
  const nextIds = insertCanonicalSorted(current, check.elementId);
  return withSelectedListForKind(state, check.kind, nextIds, cloneReference(ref));
}

/**
 * Subtractive selection (idempotent): removes a validated element ID from its kind set.
 */
export function removeGeometryElement(
  state: GeometrySelectionState,
  ref: GeometryElementReference,
  bounds?: GeometryTopologyBounds | null
): GeometrySelectionState {
  const check = validateGeometryElementReference(ref, state.scope, bounds);
  if (!check.valid) {
    return state;
  }
  const current = getSelectedListForKind(state, check.kind);
  if (!current.includes(check.elementId)) {
    return state;
  }
  const nextIds = current.filter((id) => id !== check.elementId);
  const nextLast =
    state.lastSelected &&
    state.lastSelected.elementKind === check.kind &&
    state.lastSelected.elementId === check.elementId
      ? null
      : state.lastSelected;
  return withSelectedListForKind(state, check.kind, nextIds, nextLast);
}

/**
 * Deterministic toggle: removes the element if already selected, otherwise adds it.
 */
export function toggleGeometryElement(
  state: GeometrySelectionState,
  ref: GeometryElementReference,
  bounds?: GeometryTopologyBounds | null
): GeometrySelectionState {
  const check = validateGeometryElementReference(ref, state.scope, bounds);
  if (!check.valid) {
    return state;
  }
  const current = getSelectedListForKind(state, check.kind);
  if (current.includes(check.elementId)) {
    return removeGeometryElement(state, ref, bounds);
  }
  return addGeometryElement(state, ref, bounds);
}

/**
 * Clears all selected vertices, edges, and faces while preserving the active scope and kind.
 */
export function clearGeometrySelection(
  state: GeometrySelectionState
): GeometrySelectionState {
  if (
    state.selectedVertexIds.length === 0 &&
    state.selectedEdgeIds.length === 0 &&
    state.selectedFaceIds.length === 0 &&
    state.lastSelected === null
  ) {
    return state;
  }
  return {
    ...state,
    selectedVertexIds: [],
    selectedEdgeIds: [],
    selectedFaceIds: [],
    lastSelected: null,
    selectionRevision: state.selectionRevision + 1,
  };
}

/**
 * Clears selections strictly for one element kind (`vertex` | `edge` | `face`),
 * preserving selections stored in the remaining kinds.
 */
export function clearGeometrySelectionKind(
  state: GeometrySelectionState,
  kind: GeometryElementKind
): GeometrySelectionState {
  if (!isGeometryElementKind(kind)) {
    return state;
  }
  const current = getSelectedListForKind(state, kind);
  if (current.length === 0) {
    return state;
  }
  const nextLast =
    state.lastSelected && state.lastSelected.elementKind === kind
      ? null
      : state.lastSelected;
  return withSelectedListForKind(state, kind, [], nextLast);
}

/**
 * Returns deterministic selection counts across all element kinds and the active kind.
 */
export function getGeometrySelectionCounts(
  state: GeometrySelectionState
): GeometrySelectionCounts {
  const vertices = state.selectedVertexIds.length;
  const edges = state.selectedEdgeIds.length;
  const faces = state.selectedFaceIds.length;
  const activeKindCount =
    state.activeKind === 'vertex'
      ? vertices
      : state.activeKind === 'edge'
        ? edges
        : faces;
  return {
    vertices,
    edges,
    faces,
    total: vertices + edges + faces,
    activeKindCount,
  };
}

/**
 * Returns true strictly when `ref` matches the active scope (assetId, contentSha256,
 * topologySchemaVersion), carries a valid canonical ID, and is present in the selected set.
 */
export function isGeometryElementSelected(
  state: GeometrySelectionState,
  ref: GeometryElementReference
): boolean {
  if (!state.scope || !ref) return false;
  if (
    ref.assetId !== state.scope.assetId ||
    ref.contentSha256 !== state.scope.contentSha256 ||
    ref.topologySchemaVersion !== state.scope.topologySchemaVersion ||
    ref.topologySchemaVersion !== GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION
  ) {
    return false;
  }
  if (!isGeometryElementKind(ref.elementKind)) return false;
  const parsed = parseGeometryElementId(ref.elementId, ref.elementKind);
  if (!parsed) return false;
  return getSelectedListForKind(state, parsed.kind).includes(parsed.elementId);
}
