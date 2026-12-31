/**
 * Pure Developer Mode geometry binding helpers, selection-to-binding validation,
 * payload builders, conflict state, and async/submission guards (Phase 2.6 — ANAT-305C).
 *
 * Architectural Invariants:
 * - Connects persistent semantic regions `(modelId, regionId)` to immutable source
 *   mesh topology identities `(assetId, contentSha256, topologySchemaVersion,
 *   elementKind, elementId)` using explicit user actions only.
 * - Never auto-generates `bindingId` and never silently mutates immutable binding
 *   identity (`bindingId`, `regionId`, `assetId`, `contentSha256`,
 *   `topologySchemaVersion`, `elementKind`).
 * - Never persists session-local `GeometrySelectionState` automatically and never
 *   marks a draft dirty solely because a viewport element was picked.
 * - Rejects partial/stale/disposed imported previews, mismatched asset/hash/schema
 *   scopes, mixed element kinds, out-of-bounds indices, and removing final elements.
 */

import {
  GeometryBindingApiError,
  type BulkGeometryBindingOperation,
  type CreateGeometryBindingRequest,
  type DeleteGeometryBindingRequest,
  type GeometryBindingDependencyIndex,
  type GeometryBindingDiagnostic,
  type GeometryBindingElementKind,
  type GeometryBindingMembershipOperation,
  type GeometryBindingRecord,
  type MeshAssetRecord,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
  type SemanticRegionRecord,
  type UpdateGeometryBindingRequest,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION,
  isValidGeometrySelectionScope,
  parseGeometryElementId,
  type GeometryElementKind,
  type GeometrySelectionState,
} from './geometrySelection';

export function getSelectedIdsForKind(
  selection: GeometrySelectionState,
  kind: GeometryElementKind
): readonly string[] {
  if (kind === 'vertex') return selection.selectedVertexIds;
  if (kind === 'edge') return selection.selectedEdgeIds;
  return selection.selectedFaceIds;
}
import type {
  DecodedImportedMeshPreview,
  DeveloperPreviewSource,
} from './importedMeshPreview';

export const GEOMETRY_BINDING_SCHEMA_VERSION = '1.0' as const;
export const GEOMETRY_BINDING_TOPOLOGY_SCHEMA_VERSION = '1.0' as const;
export const MAX_BINDING_ID_LENGTH = 64;
export const MAX_GEOMETRY_BINDINGS = 512;
export const MAX_ELEMENT_IDS_PER_BINDING = 10_000;
export const MAX_TOTAL_ELEMENT_REFERENCES = 100_000;
export const MAX_BULK_BINDING_OPERATIONS = 64;
export const MAX_DISPLAYED_ELEMENT_IDS = 24;

export const BINDING_ID_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const RESERVED_BINDING_IDS: ReadonlySet<string> = new Set([
  'null',
  'none',
  'true',
  'false',
  '__proto__',
  'constructor',
  'prototype',
]);

export const BINDING_SELECTION_NON_PERSISTENCE_NOTE =
  'Viewport geometry selection is session-local and is never saved automatically. Use an explicit binding action to persist canonical element IDs.';

export const BINDING_IMMUTABLE_IDENTITY_NOTE =
  'Binding ID, region, asset, content hash, topology schema, and element kind are immutable after creation. Delete and recreate the binding to change them.';

export const UNCERTAIN_BINDING_MUTATION_NOTE =
  'The previous request did not complete locally. Reload the latest bindings to confirm whether the server committed the change before retrying.';

export interface GeometryBindingsEditabilityContext {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
}

export function isGeometryBindingsEditable(
  ctx: GeometryBindingsEditabilityContext
): boolean {
  if (!ctx.selectedModelId || ctx.catalogError || ctx.selectionError) {
    return false;
  }
  const source = ctx.detail ?? ctx.summary ?? null;
  if (!source) return false;
  return (
    source.origin === 'user-defined' &&
    source.status === 'draft' &&
    Boolean(source.draftId)
  );
}

export function getGeometryBindingsReadOnlyReason(
  ctx: GeometryBindingsEditabilityContext
): string | null {
  if (!ctx.selectedModelId) {
    return 'Select a model or create an editable draft to inspect or author geometry bindings.';
  }
  if (ctx.catalogError) {
    return 'Selected draft failed validation and is read-only until repaired.';
  }
  if (ctx.selectionError) {
    return 'Selected model is currently unavailable.';
  }
  const source = ctx.detail ?? ctx.summary ?? null;
  if (!source) {
    return 'Loading model details...';
  }
  if (source.origin === 'packaged') {
    return 'Packaged models are read-only. Create a draft to author geometry bindings.';
  }
  if (source.status !== 'draft') {
    return `Models with status '${source.status}' are read-only. Create a draft to edit geometry bindings.`;
  }
  if (!source.draftId) {
    return 'Selected model is missing editable draft metadata.';
  }
  return null;
}

export interface BindingsToolbarState {
  enabled: boolean;
  reason: string;
}

export function resolveBindingsToolbarState(
  ctx: GeometryBindingsEditabilityContext
): BindingsToolbarState {
  if (!ctx.selectedModelId) {
    return {
      enabled: false,
      reason: 'Select a model or editable draft to open Geometry Bindings.',
    };
  }
  if (ctx.selectionError) {
    return {
      enabled: false,
      reason: 'Selected model is unavailable.',
    };
  }
  const editable = isGeometryBindingsEditable(ctx);
  if (editable) {
    return {
      enabled: true,
      reason: 'Open Geometry Bindings to assign canonical selection elements to semantic regions.',
    };
  }
  return {
    enabled: true,
    reason: 'Open Geometry Bindings (read-only view for non-draft or broken models).',
  };
}

export function isValidBindingId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.length > MAX_BINDING_ID_LENGTH) return false;
  if (RESERVED_BINDING_IDS.has(raw)) return false;
  return BINDING_ID_RE.test(raw);
}

export function validateBindingIdInput(
  rawId: string,
  existingBindings: readonly GeometryBindingRecord[]
): string | null {
  if (!rawId) {
    return 'Binding ID is required (canonical lowercase identifier; never auto-generated).';
  }
  if (rawId !== rawId.trim()) {
    return 'Binding ID cannot have leading or trailing spaces.';
  }
  if (rawId.length > MAX_BINDING_ID_LENGTH) {
    return `Binding ID must be at most ${MAX_BINDING_ID_LENGTH} characters.`;
  }
  if (RESERVED_BINDING_IDS.has(rawId)) {
    return `Binding ID '${rawId}' is reserved and cannot be used.`;
  }
  if (!BINDING_ID_RE.test(rawId)) {
    return 'Binding ID must match ^[a-z][a-z0-9_]{0,63}$ (lowercase letters, digits, underscores).';
  }
  if (existingBindings.some((b) => b.bindingId === rawId)) {
    return `Binding ID '${rawId}' already exists in this draft.`;
  }
  return null;
}

export function sortCanonicalElementIds(
  elementIds: readonly string[],
  kind: GeometryElementKind
): string[] {
  const withIndex: Array<{ id: string; index: number }> = [];
  for (const id of elementIds) {
    const parsed = parseGeometryElementId(id, kind);
    if (parsed) {
      withIndex.push({ id: parsed.elementId, index: parsed.index });
    }
  }
  withIndex.sort((a, b) => a.index - b.index);
  return withIndex.map((item) => item.id);
}

export interface SelectionAssignmentValidationInput {
  workspace: 'developer' | 'sculpt';
  editable: boolean;
  selectedModelId: string | null;
  targetRegionId: string | null;
  regions: readonly SemanticRegionRecord[];
  targetAssetId: string | null;
  assets: readonly MeshAssetRecord[];
  elementKind: GeometryElementKind;
  previewSource: DeveloperPreviewSource;
  activeImportedPreview: DecodedImportedMeshPreview | null;
  geometrySelection: GeometrySelectionState;
}

export type SelectionAssignmentValidationResult =
  | {
      readonly eligible: true;
      readonly modelId: string;
      readonly regionId: string;
      readonly assetId: string;
      readonly contentSha256: string;
      readonly topologySchemaVersion: '1.0';
      readonly elementKind: GeometryElementKind;
      readonly elementIds: string[];
    }
  | {
      readonly eligible: false;
      readonly reasonCode:
        | 'wrong_workspace'
        | 'not_editable'
        | 'missing_region'
        | 'missing_asset'
        | 'inactive_imported_preview'
        | 'partial_preview_blocked'
        | 'disposed_preview'
        | 'preview_asset_mismatch'
        | 'missing_or_invalid_scope'
        | 'scope_mismatch'
        | 'empty_selection'
        | 'selection_exceeds_limit'
        | 'invalid_or_oob_element_id';
      readonly reason: string;
    };

/**
 * Enforces every ANAT-305C selection-to-binding precondition before allowing
 * explicit binding creation or membership updates from viewport selection.
 */
export function validateSelectionForBindingAssignment(
  input: SelectionAssignmentValidationInput
): SelectionAssignmentValidationResult {
  if (input.workspace !== 'developer') {
    return {
      eligible: false,
      reasonCode: 'wrong_workspace',
      reason: 'Geometry bindings can only be authored in Developer Mode.',
    };
  }
  if (!input.editable || !input.selectedModelId) {
    return {
      eligible: false,
      reasonCode: 'not_editable',
      reason: 'Select an editable user-defined draft to assign geometry bindings.',
    };
  }
  if (
    !input.targetRegionId ||
    !input.regions.some((r) => r.regionId === input.targetRegionId)
  ) {
    return {
      eligible: false,
      reasonCode: 'missing_region',
      reason:
        input.regions.length === 0
          ? 'Create a semantic region in the Regions workspace before binding geometry.'
          : 'Select an existing semantic region from this draft.',
    };
  }
  if (!input.targetAssetId) {
    return {
      eligible: false,
      reasonCode: 'missing_asset',
      reason: 'Select an imported OBJ asset from this draft.',
    };
  }
  const assetRecord = input.assets.find((a) => a.assetId === input.targetAssetId);
  if (!assetRecord) {
    return {
      eligible: false,
      reasonCode: 'missing_asset',
      reason: `Asset '${input.targetAssetId}' is not registered in this draft's CURRENT snapshot.`,
    };
  }

  const preview = input.activeImportedPreview;
  if (input.previewSource !== 'imported' || !preview) {
    return {
      eligible: false,
      reasonCode: 'inactive_imported_preview',
      reason:
        'Activate Preview Imported Mesh in Mesh Assets for this asset before binding viewport selections.',
    };
  }
  if (preview.isDisposed()) {
    return {
      eligible: false,
      reasonCode: 'disposed_preview',
      reason: 'Active imported mesh preview has been disposed. Reload the preview before assigning.',
    };
  }
  if (preview.isPartial) {
    return {
      eligible: false,
      reasonCode: 'partial_preview_blocked',
      reason:
        'Imported mesh is in Partial Inspection Mode; complete verified source topology is required for binding assignment.',
    };
  }
  if (
    preview.modelId !== input.selectedModelId ||
    preview.assetId !== assetRecord.assetId ||
    preview.contentSha256 !== assetRecord.contentSha256
  ) {
    return {
      eligible: false,
      reasonCode: 'preview_asset_mismatch',
      reason:
        'Active imported mesh preview does not match the selected asset and verified content hash.',
    };
  }

  const scope = input.geometrySelection.scope;
  if (!isValidGeometrySelectionScope(scope) || !scope.bounds) {
    return {
      eligible: false,
      reasonCode: 'missing_or_invalid_scope',
      reason: 'Verified authoritative topology selection scope is not active.',
    };
  }
  if (
    scope.modelId !== input.selectedModelId ||
    scope.assetId !== assetRecord.assetId ||
    scope.contentSha256 !== assetRecord.contentSha256 ||
    scope.topologySchemaVersion !== GEOMETRY_SELECTION_TOPOLOGY_SCHEMA_VERSION
  ) {
    return {
      eligible: false,
      reasonCode: 'scope_mismatch',
      reason:
        'Current geometry selection scope does not match the selected model, asset, content hash, or topology schema 1.0.',
    };
  }
  if (
    scope.bounds.vertexCount !== preview.sourceCounts.vertices ||
    scope.bounds.edgeCount !== preview.sourceCounts.edges ||
    scope.bounds.faceCount !== preview.sourceCounts.faces
  ) {
    return {
      eligible: false,
      reasonCode: 'scope_mismatch',
      reason: 'Selection topology bounds do not match the verified imported mesh preview.',
    };
  }

  const rawSelected = getSelectedIdsForKind(input.geometrySelection, input.elementKind);
  if (rawSelected.length === 0) {
    return {
      eligible: false,
      reasonCode: 'empty_selection',
      reason: `Select at least one ${input.elementKind} on the imported OBJ preview to assign.`,
    };
  }
  if (rawSelected.length > MAX_ELEMENT_IDS_PER_BINDING) {
    return {
      eligible: false,
      reasonCode: 'selection_exceeds_limit',
      reason: `Selection count (${rawSelected.length}) exceeds maximum elements per binding (${MAX_ELEMENT_IDS_PER_BINDING}).`,
    };
  }

  const bound =
    input.elementKind === 'vertex'
      ? scope.bounds.vertexCount
      : input.elementKind === 'edge'
        ? scope.bounds.edgeCount
        : scope.bounds.faceCount;

  const seen = new Set<number>();
  const validated: Array<{ id: string; index: number }> = [];
  for (const id of rawSelected) {
    const parsed = parseGeometryElementId(id, input.elementKind);
    if (!parsed || parsed.index < 0 || parsed.index >= bound || seen.has(parsed.index)) {
      return {
        eligible: false,
        reasonCode: 'invalid_or_oob_element_id',
        reason: `Selected element '${id}' is invalid or out of bounds for ${input.elementKind} count (${bound}).`,
      };
    }
    seen.add(parsed.index);
    validated.push({ id: parsed.elementId, index: parsed.index });
  }
  validated.sort((a, b) => a.index - b.index);

  return {
    eligible: true,
    modelId: input.selectedModelId,
    regionId: input.targetRegionId,
    assetId: assetRecord.assetId,
    contentSha256: assetRecord.contentSha256,
    topologySchemaVersion: GEOMETRY_BINDING_TOPOLOGY_SCHEMA_VERSION,
    elementKind: input.elementKind,
    elementIds: validated.map((v) => v.id),
  };
}

function bindingSignature(b: {
  regionId: string;
  assetId: string;
  contentSha256: string;
  topologySchemaVersion: string;
  elementKind: GeometryBindingElementKind;
  elementIds: readonly string[];
}): string {
  const sorted = sortCanonicalElementIds(b.elementIds, b.elementKind);
  return `${b.regionId}|${b.assetId}|${b.contentSha256}|${b.topologySchemaVersion}|${b.elementKind}|${sorted.join(',')}`;
}

export function buildCreateGeometryBindingPayload(args: {
  expectedModelRevision: string | null | undefined;
  bindingId: string;
  selection: Extract<SelectionAssignmentValidationResult, { eligible: true }>;
  existingBindings: readonly GeometryBindingRecord[];
}):
  | { ok: true; payload: CreateGeometryBindingRequest }
  | { ok: false; code: string; error: string } {
  if (!args.expectedModelRevision) {
    return {
      ok: false,
      code: 'missing_revision',
      error: 'Missing draft revision token. Reload the draft before saving.',
    };
  }
  if (args.existingBindings.length >= MAX_GEOMETRY_BINDINGS) {
    return {
      ok: false,
      code: 'binding_count_exceeded',
      error: `Maximum geometry bindings per model (${MAX_GEOMETRY_BINDINGS}) reached.`,
    };
  }
  const idErr = validateBindingIdInput(args.bindingId, args.existingBindings);
  if (idErr) {
    return { ok: false, code: 'invalid_binding_id', error: idErr };
  }

  const candidateSig = bindingSignature({
    regionId: args.selection.regionId,
    assetId: args.selection.assetId,
    contentSha256: args.selection.contentSha256,
    topologySchemaVersion: args.selection.topologySchemaVersion,
    elementKind: args.selection.elementKind,
    elementIds: args.selection.elementIds,
  });
  const duplicate = args.existingBindings.find(
    (b) =>
      Array.isArray(b.elementIds) &&
      bindingSignature({
        regionId: b.regionId,
        assetId: b.assetId,
        contentSha256: b.contentSha256,
        topologySchemaVersion: b.topologySchemaVersion,
        elementKind: b.elementKind,
        elementIds: b.elementIds,
      }) === candidateSig
  );
  if (duplicate) {
    return {
      ok: false,
      code: 'duplicate_binding_record',
      error: `Exact duplicate of existing binding '${duplicate.bindingId}' (same region, asset, kind, and element IDs).`,
    };
  }

  return {
    ok: true,
    payload: {
      expectedModelRevision: args.expectedModelRevision,
      bindingId: args.bindingId,
      regionId: args.selection.regionId,
      assetId: args.selection.assetId,
      contentSha256: args.selection.contentSha256,
      topologySchemaVersion: args.selection.topologySchemaVersion,
      elementKind: args.selection.elementKind,
      elementIds: [...args.selection.elementIds],
    },
  };
}

export function buildMembershipUpdatePayload(args: {
  expectedModelRevision: string | null | undefined;
  binding: GeometryBindingRecord;
  operation: GeometryBindingMembershipOperation;
  selection: Extract<SelectionAssignmentValidationResult, { eligible: true }>;
  existingBindings: readonly GeometryBindingRecord[];
}):
  | { ok: true; payload: UpdateGeometryBindingRequest; willBeNoOp: boolean; resultingCount: number }
  | { ok: false; code: string; error: string } {
  if (!args.expectedModelRevision) {
    return {
      ok: false,
      code: 'missing_revision',
      error: 'Missing draft revision token. Reload the draft before saving.',
    };
  }

  // Enforce immutable asset/hash/schema/kind scope matching — never silently remap!
  if (
    args.binding.assetId !== args.selection.assetId ||
    args.binding.contentSha256 !== args.selection.contentSha256 ||
    args.binding.topologySchemaVersion !== args.selection.topologySchemaVersion
  ) {
    return {
      ok: false,
      code: 'binding_scope_mismatch',
      error:
        `Selected preview asset (${args.selection.assetId}) does not match binding '${args.binding.bindingId}' (${args.binding.assetId}). ` +
        'Delete and recreate the binding to target a different asset.',
    };
  }
  if (args.binding.elementKind !== args.selection.elementKind) {
    return {
      ok: false,
      code: 'element_kind_mismatch',
      error:
        `Binding '${args.binding.bindingId}' stores '${args.binding.elementKind}' elements, not '${args.selection.elementKind}'. ` +
        'Switch selection kind or create a separate binding.',
    };
  }

  const currentIds = Array.isArray(args.binding.elementIds) ? args.binding.elementIds : [];
  const currentSet = new Set(currentIds);
  const incomingSet = new Set(args.selection.elementIds);

  let nextSet: Set<string>;
  if (args.operation === 'replace') {
    nextSet = new Set(incomingSet);
  } else if (args.operation === 'add') {
    nextSet = new Set([...currentSet, ...incomingSet]);
  } else {
    nextSet = new Set([...currentSet].filter((id) => !incomingSet.has(id)));
    if (nextSet.size === 0) {
      return {
        ok: false,
        code: 'empty_binding_not_allowed',
        error:
          `Cannot remove the final element(s) from '${args.binding.bindingId}'. ` +
          'Empty bindings are not allowed; use Delete Binding instead.',
      };
    }
  }

  if (nextSet.size > MAX_ELEMENT_IDS_PER_BINDING) {
    return {
      ok: false,
      code: 'binding_element_count_exceeded',
      error: `Resulting binding element count (${nextSet.size}) exceeds maximum (${MAX_ELEMENT_IDS_PER_BINDING}).`,
    };
  }

  const nextSorted = sortCanonicalElementIds([...nextSet], args.binding.elementKind);
  const currentSorted = sortCanonicalElementIds(currentIds, args.binding.elementKind);
  const willBeNoOp =
    nextSorted.length === currentSorted.length &&
    nextSorted.every((id, idx) => id === currentSorted[idx]);

  if (!willBeNoOp) {
    const nextSig = bindingSignature({
      regionId: args.binding.regionId,
      assetId: args.binding.assetId,
      contentSha256: args.binding.contentSha256,
      topologySchemaVersion: args.binding.topologySchemaVersion,
      elementKind: args.binding.elementKind,
      elementIds: nextSorted,
    });
    const duplicate = args.existingBindings.find(
      (b) =>
        b.bindingId !== args.binding.bindingId &&
        Array.isArray(b.elementIds) &&
        bindingSignature({
          regionId: b.regionId,
          assetId: b.assetId,
          contentSha256: b.contentSha256,
          topologySchemaVersion: b.topologySchemaVersion,
          elementKind: b.elementKind,
          elementIds: b.elementIds,
        }) === nextSig
    );
    if (duplicate) {
      return {
        ok: false,
        code: 'duplicate_binding_record',
        error: `Resulting membership would exactly duplicate binding '${duplicate.bindingId}'.`,
      };
    }
  }

  return {
    ok: true,
    payload: {
      expectedModelRevision: args.expectedModelRevision,
      operation: args.operation,
      elementIds: [...args.selection.elementIds],
    },
    willBeNoOp,
    resultingCount: nextSorted.length,
  };
}

export function buildDeleteGeometryBindingPayload(
  expectedModelRevision: string | null | undefined
):
  | { ok: true; payload: DeleteGeometryBindingRequest }
  | { ok: false; code: string; error: string } {
  if (!expectedModelRevision) {
    return {
      ok: false,
      code: 'missing_revision',
      error: 'Missing draft revision token. Reload the draft before deleting.',
    };
  }
  return {
    ok: true,
    payload: { expectedModelRevision },
  };
}

export function validateBulkBindingOperations(
  operations: readonly BulkGeometryBindingOperation[]
): { valid: true; totalIncomingElements: number } | { valid: false; code: string; error: string } {
  if (!Array.isArray(operations) || operations.length === 0) {
    return {
      valid: false,
      code: 'invalid_bulk_operation',
      error: 'Bulk request must contain at least one operation.',
    };
  }
  if (operations.length > MAX_BULK_BINDING_OPERATIONS) {
    return {
      valid: false,
      code: 'invalid_bulk_operation',
      error: `Bulk request exceeds maximum allowed operations (${MAX_BULK_BINDING_OPERATIONS}).`,
    };
  }

  const seenIds = new Set<string>();
  let totalIncomingElements = 0;

  for (const op of operations) {
    if (!isValidBindingId(op.bindingId)) {
      return {
        valid: false,
        code: 'invalid_binding_id',
        error: `Invalid bindingId '${String(op.bindingId)}' in bulk batch.`,
      };
    }
    if (seenIds.has(op.bindingId)) {
      return {
        valid: false,
        code: 'invalid_bulk_operation',
        error: `Conflicting bulk operations target the same bindingId '${op.bindingId}'.`,
      };
    }
    seenIds.add(op.bindingId);

    if (op.operation !== 'delete') {
      totalIncomingElements += op.elementIds.length;
      if (totalIncomingElements > MAX_TOTAL_ELEMENT_REFERENCES) {
        return {
          valid: false,
          code: 'invalid_bulk_operation',
          error: `Bulk incoming element count (${totalIncomingElements}) exceeds maximum budget (${MAX_TOTAL_ELEMENT_REFERENCES}).`,
        };
      }
    }
  }

  return { valid: true, totalIncomingElements };
}

export interface GeometryBindingFilterState {
  regionId: string; // '' means all
  assetId: string; // '' means all
  elementKind: GeometryBindingElementKind | 'all';
}

export function filterGeometryBindings(
  bindings: readonly GeometryBindingRecord[],
  filter: GeometryBindingFilterState
): GeometryBindingRecord[] {
  return bindings.filter((b) => {
    if (filter.regionId && b.regionId !== filter.regionId) return false;
    if (filter.assetId && b.assetId !== filter.assetId) return false;
    if (filter.elementKind !== 'all' && b.elementKind !== filter.elementKind) return false;
    return true;
  });
}

export interface BoundedElementIdSummary {
  visibleIds: string[];
  totalCount: number;
  hiddenCount: number;
  truncated: boolean;
}

export function formatBoundedElementIdSummary(
  elementIds: readonly string[] | undefined,
  elementCount?: number,
  maxDisplay: number = MAX_DISPLAYED_ELEMENT_IDS
): BoundedElementIdSummary {
  const list = Array.isArray(elementIds) ? elementIds : [];
  const totalCount =
    typeof elementCount === 'number' && elementCount >= list.length
      ? elementCount
      : list.length;
  const clampedMax = Math.max(1, maxDisplay);
  const visibleIds = list.slice(0, clampedMax);
  const hiddenCount = Math.max(0, totalCount - visibleIds.length);
  return {
    visibleIds,
    totalCount,
    hiddenCount,
    truncated: hiddenCount > 0,
  };
}

export function reconcileSelectedBindingId(
  currentBindingId: string | null,
  bindings: readonly GeometryBindingRecord[]
): string | null {
  if (currentBindingId && bindings.some((b) => b.bindingId === currentBindingId)) {
    return currentBindingId;
  }
  return bindings.length > 0 ? bindings[0].bindingId : null;
}

export function getRegionBindingDependencyStatus(
  dependencies: GeometryBindingDependencyIndex | null | undefined,
  regionId: string | null
): {
  bound: boolean;
  bindingCount: number;
  bindingIds: string[];
  deletable: boolean;
  label: string;
} {
  if (!regionId || !dependencies?.byRegion) {
    return {
      bound: false,
      bindingCount: 0,
      bindingIds: [],
      deletable: true,
      label: 'Unbound (no geometry bindings blocking deletion)',
    };
  }
  const entry = dependencies.byRegion[regionId];
  if (!entry || entry.bindingCount <= 0) {
    return {
      bound: false,
      bindingCount: 0,
      bindingIds: [],
      deletable: true,
      label: 'Unbound (no geometry bindings blocking deletion)',
    };
  }
  return {
    bound: true,
    bindingCount: entry.bindingCount,
    bindingIds: [...entry.bindingIds],
    deletable: false,
    label: `Bound (${entry.bindingCount} binding${entry.bindingCount === 1 ? '' : 's'} — region deletion blocked until resolved)`,
  };
}

export type PendingBindingRetryAction =
  | { kind: 'create'; bindingId: string }
  | { kind: 'membership'; bindingId: string; operation: GeometryBindingMembershipOperation }
  | { kind: 'delete'; bindingId: string };

export interface GeometryBindingConflictState {
  message: string;
  currentModelRevision: string | null;
  reloadedAfterConflict: boolean;
  pendingAction: PendingBindingRetryAction;
}

export function isGeometryBindingRevisionConflict(err: unknown): boolean {
  if (err instanceof GeometryBindingApiError) {
    return err.status === 409 && err.code === 'revision_conflict';
  }
  if (err && typeof err === 'object') {
    const candidate = err as { status?: unknown; code?: unknown };
    return candidate.status === 409 && candidate.code === 'revision_conflict';
  }
  return false;
}

export function createGeometryBindingConflictState(
  err: unknown,
  pendingAction: PendingBindingRetryAction
): GeometryBindingConflictState {
  const apiErr = err instanceof GeometryBindingApiError ? err : null;
  const currentRev =
    apiErr?.currentModelRevision ??
    apiErr?.currentRevision ??
    (err && typeof err === 'object' && 'currentModelRevision' in err
      ? String((err as { currentModelRevision?: unknown }).currentModelRevision ?? '') || null
      : null);
  return {
    message:
      apiErr?.message ||
      'Draft was modified concurrently. Reload the latest bindings and review before retrying.',
    currentModelRevision: currentRev,
    reloadedAfterConflict: false,
    pendingAction,
  };
}

export function extractGeometryBindingDiagnostics(
  err: unknown
): GeometryBindingDiagnostic[] {
  if (err instanceof GeometryBindingApiError && Array.isArray(err.diagnostics)) {
    return err.diagnostics;
  }
  if (err && typeof err === 'object' && 'diagnostics' in err) {
    const raw = (err as { diagnostics?: unknown }).diagnostics;
    if (Array.isArray(raw)) {
      return raw as GeometryBindingDiagnostic[];
    }
  }
  return [];
}

export interface GeometryBindingAsyncHandle {
  seq: number;
  modelId: string;
  signal: AbortSignal;
}

export interface GeometryBindingAsyncGuard {
  begin: (modelId: string) => GeometryBindingAsyncHandle;
  isCurrent: (seq: number, modelId: string) => boolean;
  invalidate: () => void;
}

export function createGeometryBindingAsyncGuard(): GeometryBindingAsyncGuard {
  let seq = 0;
  let activeModelId: string | null = null;
  let controller: AbortController | null = null;

  const abortActive = () => {
    if (controller) {
      try {
        controller.abort();
      } catch {
        // ignore double abort
      }
      controller = null;
    }
  };

  return {
    begin(modelId: string): GeometryBindingAsyncHandle {
      abortActive();
      seq += 1;
      activeModelId = modelId;
      controller = new AbortController();
      return {
        seq,
        modelId,
        signal: controller.signal,
      };
    },
    isCurrent(candidateSeq: number, modelId: string): boolean {
      return candidateSeq === seq && activeModelId === modelId;
    },
    invalidate(): void {
      abortActive();
      seq += 1;
      activeModelId = null;
    },
  };
}

export interface GeometryBindingSubmissionGuard {
  tryStart: () => boolean;
  finish: () => void;
  isBusy: () => boolean;
}

export function createGeometryBindingSubmissionGuard(): GeometryBindingSubmissionGuard {
  let busy = false;
  return {
    tryStart(): boolean {
      if (busy) return false;
      busy = true;
      return true;
    },
    finish(): void {
      busy = false;
    },
    isBusy(): boolean {
      return busy;
    },
  };
}
