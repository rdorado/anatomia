import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FolderGit2,
  Info,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  Replace,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import {
  createGeometryBinding,
  deleteGeometryBinding,
  fetchGeometryBindings,
  fetchSemanticRegions,
  listDraftMeshAssets,
  updateGeometryBinding,
  type CreateGeometryBindingRequest,
  type DeleteGeometryBindingRequest,
  type FetchGeometryBindingsOptions,
  type GeometryBindingDiagnostic,
  type GeometryBindingDocumentResponse,
  type GeometryBindingElementKind,
  type GeometryBindingMembershipOperation,
  type GeometryBindingMutationResponse,
  type GeometryBindingRecord,
  type MeshAssetListResponse,
  type MeshAssetRecord,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
  type SemanticRegionDocumentResponse,
  type SemanticRegionRecord,
  type UpdateGeometryBindingRequest,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  GEOMETRY_ELEMENT_KINDS,
  getGeometrySelectionCounts,
  type GeometryElementKind,
  type GeometrySelectionState,
} from './geometrySelection';
import type {
  DecodedImportedMeshPreview,
  DeveloperPreviewSource,
} from './importedMeshPreview';
import { buildSemanticRegionTree, flattenVisibleRegionTree } from './semanticRegions';
import {
  BINDING_IMMUTABLE_IDENTITY_NOTE,
  BINDING_SELECTION_NON_PERSISTENCE_NOTE,
  GEOMETRY_BINDING_SCHEMA_VERSION,
  MAX_BINDING_ID_LENGTH,
  MAX_DISPLAYED_ELEMENT_IDS,
  UNCERTAIN_BINDING_MUTATION_NOTE,
  buildCreateGeometryBindingPayload,
  buildDeleteGeometryBindingPayload,
  buildMembershipUpdatePayload,
  createGeometryBindingAsyncGuard,
  createGeometryBindingConflictState,
  createGeometryBindingSubmissionGuard,
  extractGeometryBindingDiagnostics,
  filterGeometryBindings,
  formatBoundedElementIdSummary,
  getGeometryBindingsReadOnlyReason,
  getRegionBindingDependencyStatus,
  getSelectedIdsForKind,
  isGeometryBindingRevisionConflict,
  isGeometryBindingsEditable,
  reconcileSelectedBindingId,
  validateBindingIdInput,
  validateSelectionForBindingAssignment,
  type GeometryBindingConflictState,
  type GeometryBindingFilterState,
  type PendingBindingRetryAction,
} from './geometryBindings';

export interface GeometryBindingsPanelProps {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
  loading?: boolean;
  isActive?: boolean;
  previewSource?: DeveloperPreviewSource;
  activeImportedPreview?: DecodedImportedMeshPreview | null;
  geometrySelection: GeometrySelectionState;
  onSelectGeometryElementKind?: (kind: GeometryElementKind) => void;
  initialBindingsDocument?: GeometryBindingDocumentResponse | null;
  initialRegionsDocument?: SemanticRegionDocumentResponse | null;
  initialAssets?: MeshAssetRecord[] | null;
  initialSelectedBindingId?: string | null;
  initialSelectedRegionId?: string | null;
  initialSelectedAssetId?: string | null;
  onFetchBindings?: (
    modelId: string,
    options?: FetchGeometryBindingsOptions
  ) => Promise<GeometryBindingDocumentResponse>;
  onFetchRegions?: (
    modelId: string,
    signal?: AbortSignal
  ) => Promise<SemanticRegionDocumentResponse>;
  onListAssets?: (
    modelId: string,
    signal?: AbortSignal
  ) => Promise<MeshAssetListResponse>;
  onCreateBinding?: (
    modelId: string,
    payload: CreateGeometryBindingRequest,
    signal?: AbortSignal
  ) => Promise<GeometryBindingMutationResponse>;
  onUpdateBinding?: (
    modelId: string,
    bindingId: string,
    payload: UpdateGeometryBindingRequest,
    signal?: AbortSignal
  ) => Promise<GeometryBindingMutationResponse>;
  onDeleteBinding?: (
    modelId: string,
    bindingId: string,
    payload: DeleteGeometryBindingRequest,
    signal?: AbortSignal
  ) => Promise<GeometryBindingMutationResponse>;
  onMutationCommitted?: (
    modelId: string,
    response: GeometryBindingMutationResponse
  ) => Promise<void> | void;
  onReloadDraft?: (modelId: string) => Promise<ModelDetail | null>;
  onDirtyChange?: (isDirty: boolean) => void;
}

const ELEMENT_KIND_LABELS: Record<GeometryBindingElementKind, string> = {
  vertex: 'Vertex',
  edge: 'Edge',
  face: 'Face',
};

export default function GeometryBindingsPanel({
  selectedModelId,
  summary = null,
  detail = null,
  catalogError = null,
  selectionError = null,
  loading = false,
  isActive = true,
  previewSource = 'procedural',
  activeImportedPreview = null,
  geometrySelection,
  onSelectGeometryElementKind,
  initialBindingsDocument = null,
  initialRegionsDocument = null,
  initialAssets = null,
  initialSelectedBindingId = null,
  initialSelectedRegionId = null,
  initialSelectedAssetId = null,
  onFetchBindings = fetchGeometryBindings,
  onFetchRegions = fetchSemanticRegions,
  onListAssets = listDraftMeshAssets,
  onCreateBinding = createGeometryBinding,
  onUpdateBinding = updateGeometryBinding,
  onDeleteBinding = deleteGeometryBinding,
  onMutationCommitted,
  onReloadDraft,
  onDirtyChange,
}: GeometryBindingsPanelProps) {
  const editable = isGeometryBindingsEditable({
    selectedModelId,
    summary,
    detail,
    catalogError,
    selectionError,
  });
  const readOnlyReason = getGeometryBindingsReadOnlyReason({
    selectedModelId,
    summary,
    detail,
    catalogError,
    selectionError,
  });

  const [bindingsDoc, setBindingsDoc] = useState<GeometryBindingDocumentResponse | null>(
    initialBindingsDocument
  );
  const [regions, setRegions] = useState<SemanticRegionRecord[]>(
    initialRegionsDocument?.regions ?? []
  );
  const [assets, setAssets] = useState<MeshAssetRecord[]>(initialAssets ?? []);
  const [fetchLoading, setFetchLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetchDiagnostics, setFetchDiagnostics] = useState<GeometryBindingDiagnostic[]>([]);

  const [targetRegionId, setTargetRegionId] = useState<string>(
    initialSelectedRegionId ?? initialRegionsDocument?.regions[0]?.regionId ?? ''
  );
  const [targetAssetId, setTargetAssetId] = useState<string>(
    initialSelectedAssetId ??
      activeImportedPreview?.assetId ??
      initialAssets?.[0]?.assetId ??
      ''
  );
  const [targetKind, setTargetKind] = useState<GeometryElementKind>(
    geometrySelection.activeKind
  );
  const [createBindingId, setCreateBindingId] = useState<string>('');
  const [selectedBindingId, setSelectedBindingId] = useState<string | null>(
    initialSelectedBindingId ?? initialBindingsDocument?.bindings[0]?.bindingId ?? null
  );
  const [filters, setFilters] = useState<GeometryBindingFilterState>({
    regionId: '',
    assetId: '',
    elementKind: 'all',
  });

  const [mutating, setMutating] = useState(false);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [statusTone, setStatusTone] = useState<'success' | 'info' | 'error'>('info');
  const [mutationDiagnostics, setMutationDiagnostics] = useState<GeometryBindingDiagnostic[]>([]);
  const [conflictState, setConflictState] = useState<GeometryBindingConflictState | null>(null);

  const asyncGuardRef = useRef(createGeometryBindingAsyncGuard());
  const submissionGuardRef = useRef(createGeometryBindingSubmissionGuard());
  const lastLoadedKeyRef = useRef<string | null>(null);
  const prevModelIdRef = useRef<string | null>(selectedModelId);

  const currentModelRevision =
    bindingsDoc?.modelRevision ??
    detail?.modelRevision ??
    summary?.modelRevision ??
    null;

  // Keep target element kind aligned when user switches active picking kind in toolbar
  useEffect(() => {
    setTargetKind(geometrySelection.activeKind);
  }, [geometrySelection.activeKind]);

  // Keep target asset synced when user activates an imported preview for this model
  useEffect(() => {
    if (
      activeImportedPreview &&
      activeImportedPreview.modelId === selectedModelId &&
      !activeImportedPreview.isDisposed()
    ) {
      setTargetAssetId(activeImportedPreview.assetId);
    }
  }, [activeImportedPreview, selectedModelId]);

  // Reset local editor state strictly on model switch
  useEffect(() => {
    if (prevModelIdRef.current === selectedModelId) return;
    prevModelIdRef.current = selectedModelId;
    asyncGuardRef.current.invalidate();
    lastLoadedKeyRef.current = null;
    setBindingsDoc(null);
    setRegions([]);
    setAssets([]);
    setFetchError(null);
    setFetchDiagnostics([]);
    setTargetRegionId('');
    setTargetAssetId('');
    setCreateBindingId('');
    setSelectedBindingId(null);
    setFilters({ regionId: '', assetId: '', elementKind: 'all' });
    setConfirmReplaceOpen(false);
    setConfirmDeleteOpen(false);
    setStatusMessage(null);
    setMutationDiagnostics([]);
    setConflictState(null);
  }, [selectedModelId]);

  // Clean up pending read-only requests on unmount
  useEffect(() => {
    const guard = asyncGuardRef.current;
    return () => {
      guard.invalidate();
    };
  }, []);

  const loadAuthoritativeData = useCallback(
    async (modelId: string, opts?: { force?: boolean; revisionKey?: string }) => {
      const revKey = opts?.revisionKey ?? `${modelId}:${detail?.modelRevision ?? summary?.modelRevision ?? ''}`;
      if (!opts?.force && lastLoadedKeyRef.current === revKey) {
        return;
      }
      const handle = asyncGuardRef.current.begin(modelId);
      setFetchLoading(true);
      setFetchError(null);
      setFetchDiagnostics([]);

      try {
        const [bindingsRes, regionsRes, assetsRes] = await Promise.all([
          onFetchBindings(modelId, { signal: handle.signal }),
          onFetchRegions(modelId, handle.signal).catch(() => null),
          onListAssets(modelId, handle.signal).catch(() => null),
        ]);
        if (handle.signal.aborted || !asyncGuardRef.current.isCurrent(handle.seq, modelId)) {
          return;
        }
        setBindingsDoc(bindingsRes);
        const nextRegions = regionsRes?.regions ?? [];
        const nextAssets = assetsRes?.assets ?? [];
        setRegions(nextRegions);
        setAssets(nextAssets);
        setSelectedBindingId((prev) => reconcileSelectedBindingId(prev, bindingsRes.bindings));
        setTargetRegionId((prev) =>
          prev && nextRegions.some((r) => r.regionId === prev)
            ? prev
            : nextRegions[0]?.regionId ?? ''
        );
        setTargetAssetId((prev) => {
          if (
            activeImportedPreview &&
            activeImportedPreview.modelId === modelId &&
            !activeImportedPreview.isDisposed() &&
            nextAssets.some((a) => a.assetId === activeImportedPreview.assetId)
          ) {
            return activeImportedPreview.assetId;
          }
          if (prev && nextAssets.some((a) => a.assetId === prev)) {
            return prev;
          }
          return nextAssets[0]?.assetId ?? '';
        });
        // Commit cache key strictly AFTER successful load
        lastLoadedKeyRef.current = `${modelId}:${bindingsRes.modelRevision ?? ''}`;
        setFetchLoading(false);
      } catch (err: unknown) {
        if (handle.signal.aborted || !asyncGuardRef.current.isCurrent(handle.seq, modelId)) {
          return;
        }
        const msg =
          err instanceof Error
            ? err.message
            : `Failed to load geometry bindings for '${modelId}'.`;
        setFetchError(msg);
        setFetchDiagnostics(extractGeometryBindingDiagnostics(err));
        setFetchLoading(false);
      }
    },
    [
      activeImportedPreview,
      detail?.modelRevision,
      onFetchBindings,
      onFetchRegions,
      onListAssets,
      summary?.modelRevision,
    ]
  );

  // Defer read-only GETs while hidden; abort active read-only GETs on hide without canceling mutations
  useEffect(() => {
    if (!isActive) {
      asyncGuardRef.current.invalidate();
      setFetchLoading(false);
      return;
    }
    if (!selectedModelId || selectionError) {
      return;
    }
    const revKey = `${selectedModelId}:${detail?.modelRevision ?? summary?.modelRevision ?? ''}`;
    if (lastLoadedKeyRef.current === revKey) {
      return;
    }
    void loadAuthoritativeData(selectedModelId, { revisionKey: revKey });
  }, [
    isActive,
    selectedModelId,
    selectionError,
    detail?.modelRevision,
    summary?.modelRevision,
    loadAuthoritativeData,
  ]);

  // Dirty-state reporting: pending authoring intent or unresolved 409 conflict only.
  // NEVER marks the draft dirty solely because a viewport vertex/edge/face was picked!
  const hasPendingIntent = Boolean(
    editable &&
      (createBindingId.trim().length > 0 ||
        confirmReplaceOpen ||
        confirmDeleteOpen ||
        conflictState !== null)
  );
  useEffect(() => {
    onDirtyChange?.(hasPendingIntent);
  }, [hasPendingIntent, onDirtyChange]);

  const bindings = bindingsDoc?.bindings ?? [];
  const dependencies = bindingsDoc?.dependencies ?? null;

  const flatRegions = useMemo(() => {
    const tree = buildSemanticRegionTree(regions);
    const expanded = new Set(regions.map((r) => r.regionId));
    return flattenVisibleRegionTree(tree, expanded);
  }, [regions]);

  const regionNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of regions) {
      map.set(r.regionId, r.name);
    }
    return map;
  }, [regions]);

  const filteredBindings = useMemo(
    () => filterGeometryBindings(bindings, filters),
    [bindings, filters]
  );

  const selectedBinding: GeometryBindingRecord | null = useMemo(
    () => bindings.find((b) => b.bindingId === selectedBindingId) ?? null,
    [bindings, selectedBindingId]
  );

  const selectionCounts = useMemo(
    () => getGeometrySelectionCounts(geometrySelection),
    [geometrySelection]
  );
  const selectedIdsForTargetKind = useMemo(
    () => getSelectedIdsForKind(geometrySelection, targetKind),
    [geometrySelection, targetKind]
  );
  const selectionPreviewSummary = useMemo(
    () => formatBoundedElementIdSummary(selectedIdsForTargetKind, selectedIdsForTargetKind.length),
    [selectedIdsForTargetKind]
  );

  const selectionCheck = useMemo(
    () =>
      validateSelectionForBindingAssignment({
        workspace: 'developer',
        editable,
        selectedModelId,
        targetRegionId: targetRegionId || null,
        regions,
        targetAssetId: targetAssetId || null,
        assets,
        elementKind: targetKind,
        previewSource,
        activeImportedPreview,
        geometrySelection,
      }),
    [
      editable,
      selectedModelId,
      targetRegionId,
      regions,
      targetAssetId,
      assets,
      targetKind,
      previewSource,
      activeImportedPreview,
      geometrySelection,
    ]
  );

  const targetRegionDepStatus = useMemo(
    () => getRegionBindingDependencyStatus(dependencies, targetRegionId || null),
    [dependencies, targetRegionId]
  );

  const bindingIdError = useMemo(() => {
    if (!createBindingId) return null;
    return validateBindingIdInput(createBindingId, bindings);
  }, [createBindingId, bindings]);

  const applyCommittedMutation = useCallback(
    async (
      modelId: string,
      res: GeometryBindingMutationResponse,
      successText: string,
      preferredBindingId?: string | null
    ) => {
      setBindingsDoc((prev) => ({
        modelId: res.modelId,
        draftId: res.draftId ?? prev?.draftId ?? null,
        modelVersion: res.modelVersion ?? prev?.modelVersion,
        modelRevision: res.modelRevision,
        geometryConfigRevision: res.geometryConfigRevision ?? prev?.geometryConfigRevision ?? null,
        schemaVersion: res.schemaVersion,
        hasDocument: res.hasDocument,
        bindings: res.bindings,
        count: res.count,
        totalCount: res.totalCount,
        filteredCount: res.count,
        pagination: {
          offset: 0,
          limit: Math.max(res.count, 100),
          total: res.totalCount,
          returned: res.count,
          hasMore: false,
          nextOffset: null,
        },
        dependencies: res.dependencies,
        validation: res.validation,
      }));
      lastLoadedKeyRef.current = `${modelId}:${res.modelRevision}`;
      setSelectedBindingId((prev) =>
        reconcileSelectedBindingId(
          preferredBindingId !== undefined ? preferredBindingId : prev,
          res.bindings
        )
      );
      setConflictState(null);
      setConfirmReplaceOpen(false);
      setConfirmDeleteOpen(false);
      setMutationDiagnostics([]);
      setStatusTone(res.noOp ? 'info' : 'success');
      setStatusMessage(
        res.noOp
          ? 'No changes needed — selected canonical IDs already match committed membership.'
          : successText
      );
      await onMutationCommitted?.(modelId, res);
    },
    [onMutationCommitted]
  );

  const handleMutationError = useCallback(
    (err: unknown, pendingAction: PendingBindingRetryAction) => {
      setMutationDiagnostics(extractGeometryBindingDiagnostics(err));
      if (isGeometryBindingRevisionConflict(err)) {
        setConflictState(createGeometryBindingConflictState(err, pendingAction));
        setStatusTone('error');
        setStatusMessage(
          'Revision conflict (409): another change was saved. Reload latest before retrying.'
        );
        return;
      }
      if (err instanceof DOMException && err.name === 'AbortError') {
        setStatusTone('info');
        setStatusMessage(UNCERTAIN_BINDING_MUTATION_NOTE);
        return;
      }
      setStatusTone('error');
      setStatusMessage(
        err instanceof Error ? err.message : 'Geometry binding mutation failed.'
      );
    },
    []
  );

  const executeCreateBinding = useCallback(async () => {
    if (!selectedModelId || !editable) return;
    if (!selectionCheck.eligible) {
      setStatusTone('error');
      setStatusMessage(selectionCheck.reason);
      return;
    }
    const built = buildCreateGeometryBindingPayload({
      expectedModelRevision: currentModelRevision,
      bindingId: createBindingId,
      selection: selectionCheck,
      existingBindings: bindings,
    });
    if (!built.ok) {
      setStatusTone('error');
      setStatusMessage(built.error);
      return;
    }
    if (!submissionGuardRef.current.tryStart()) return;
    setMutating(true);
    setMutationDiagnostics([]);
    try {
      const res = await onCreateBinding(selectedModelId, built.payload);
      setCreateBindingId('');
      await applyCommittedMutation(
        selectedModelId,
        res,
        `Created binding '${built.payload.bindingId}' (${built.payload.elementIds.length} ${built.payload.elementKind} IDs).`,
        built.payload.bindingId
      );
    } catch (err: unknown) {
      handleMutationError(err, { kind: 'create', bindingId: built.payload.bindingId });
    } finally {
      submissionGuardRef.current.finish();
      setMutating(false);
    }
  }, [
    applyCommittedMutation,
    bindings,
    createBindingId,
    currentModelRevision,
    editable,
    handleMutationError,
    onCreateBinding,
    selectedModelId,
    selectionCheck,
  ]);

  const executeMembershipOperation = useCallback(
    async (operation: GeometryBindingMembershipOperation) => {
      if (!selectedModelId || !editable || !selectedBinding) return;
      if (!selectionCheck.eligible) {
        setStatusTone('error');
        setStatusMessage(selectionCheck.reason);
        return;
      }
      const built = buildMembershipUpdatePayload({
        expectedModelRevision: currentModelRevision,
        binding: selectedBinding,
        operation,
        selection: selectionCheck,
        existingBindings: bindings,
      });
      if (!built.ok) {
        setStatusTone('error');
        setStatusMessage(built.error);
        return;
      }
      if (!submissionGuardRef.current.tryStart()) return;
      setMutating(true);
      setMutationDiagnostics([]);
      try {
        const res = await onUpdateBinding(
          selectedModelId,
          selectedBinding.bindingId,
          built.payload
        );
        const verb =
          operation === 'add'
            ? 'Added selection to'
            : operation === 'remove'
              ? 'Removed selection from'
              : 'Replaced membership of';
        await applyCommittedMutation(
          selectedModelId,
          res,
          `${verb} '${selectedBinding.bindingId}' (now ${res.binding?.elementCount ?? built.resultingCount} elements).`,
          selectedBinding.bindingId
        );
      } catch (err: unknown) {
        handleMutationError(err, {
          kind: 'membership',
          bindingId: selectedBinding.bindingId,
          operation,
        });
      } finally {
        submissionGuardRef.current.finish();
        setMutating(false);
      }
    },
    [
      applyCommittedMutation,
      bindings,
      currentModelRevision,
      editable,
      handleMutationError,
      onUpdateBinding,
      selectedBinding,
      selectedModelId,
      selectionCheck,
    ]
  );

  const executeDeleteBinding = useCallback(async () => {
    if (!selectedModelId || !editable || !selectedBinding) return;
    const built = buildDeleteGeometryBindingPayload(currentModelRevision);
    if (!built.ok) {
      setStatusTone('error');
      setStatusMessage(built.error);
      return;
    }
    if (!submissionGuardRef.current.tryStart()) return;
    setMutating(true);
    setMutationDiagnostics([]);
    const doomedId = selectedBinding.bindingId;
    try {
      const res = await onDeleteBinding(selectedModelId, doomedId, built.payload);
      await applyCommittedMutation(
        selectedModelId,
        res,
        `Deleted binding '${doomedId}'. Semantic regions and OBJ assets were preserved.`,
        null
      );
    } catch (err: unknown) {
      handleMutationError(err, { kind: 'delete', bindingId: doomedId });
    } finally {
      submissionGuardRef.current.finish();
      setMutating(false);
    }
  }, [
    applyCommittedMutation,
    currentModelRevision,
    editable,
    handleMutationError,
    onDeleteBinding,
    selectedBinding,
    selectedModelId,
  ]);

  const handleReloadLatestAfterConflict = useCallback(async () => {
    if (!selectedModelId) return;
    if (onReloadDraft) {
      await onReloadDraft(selectedModelId).catch(() => null);
    }
    await loadAuthoritativeData(selectedModelId, { force: true });
    setConflictState((prev) =>
      prev ? { ...prev, reloadedAfterConflict: true } : null
    );
    setStatusTone('info');
    setStatusMessage(
      'Reloaded latest committed bindings. Review the updated list and retry explicitly if still intended.'
    );
  }, [loadAuthoritativeData, onReloadDraft, selectedModelId]);

  const handleExplicitConflictRetry = useCallback(async () => {
    if (!conflictState || !conflictState.reloadedAfterConflict) return;
    const action = conflictState.pendingAction;
    if (action.kind === 'create') {
      await executeCreateBinding();
    } else if (action.kind === 'membership') {
      await executeMembershipOperation(action.operation);
    } else if (action.kind === 'delete') {
      await executeDeleteBinding();
    }
  }, [
    conflictState,
    executeCreateBinding,
    executeDeleteBinding,
    executeMembershipOperation,
  ]);

  const selectedBindingElementsSummary = useMemo(
    () =>
      selectedBinding
        ? formatBoundedElementIdSummary(
            selectedBinding.elementIds,
            selectedBinding.elementCount,
            MAX_DISPLAYED_ELEMENT_IDS
          )
        : null,
    [selectedBinding]
  );

  const selectedBindingScopeMatches = Boolean(
    selectedBinding &&
      selectionCheck.eligible &&
      selectedBinding.assetId === selectionCheck.assetId &&
      selectedBinding.contentSha256 === selectionCheck.contentSha256 &&
      selectedBinding.topologySchemaVersion === selectionCheck.topologySchemaVersion &&
      selectedBinding.elementKind === selectionCheck.elementKind
  );

  const selectedBindingRegionDep = useMemo(
    () =>
      getRegionBindingDependencyStatus(
        dependencies,
        selectedBinding?.regionId ?? null
      ),
    [dependencies, selectedBinding?.regionId]
  );

  return (
    <div
      id="developer-geometry-bindings-panel"
      data-geometry-bindings-panel="true"
      aria-busy={fetchLoading || mutating || loading}
      className="space-y-3 text-xs text-[#dce0e8]"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2">
        <div className="flex min-w-0 items-center gap-2">
          <FolderGit2 className="h-4 w-4 shrink-0 text-[#d98a5c]" aria-hidden="true" />
          <div className="min-w-0">
            <h3 className="truncate font-display text-xs font-semibold text-[#eceef2]">
              Geometry Bindings
            </h3>
            <p className="text-[10px] text-[#8c93a0]">
              Schema v{bindingsDoc?.schemaVersion ?? GEOMETRY_BINDING_SCHEMA_VERSION} ·{' '}
              {bindings.length} binding{bindings.length === 1 ? '' : 's'}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
              editable
                ? 'border border-emerald-400/30 bg-emerald-500/10 text-emerald-200'
                : 'border border-white/10 bg-white/[0.05] text-[#9aa1ae]'
            }`}
          >
            {editable ? (
              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
            ) : (
              <Lock className="h-3 w-3" aria-hidden="true" />
            )}
            <span>{editable ? 'Editable Draft' : 'Read-only'}</span>
          </span>
          {selectedModelId && (
            <button
              type="button"
              disabled={fetchLoading || mutating}
              onClick={() => void loadAuthoritativeData(selectedModelId, { force: true })}
              aria-label="Refresh geometry bindings"
              className="inline-flex items-center gap-1 rounded-md border border-white/12 bg-white/[0.04] px-2 py-1 text-[10px] font-medium text-[#cfd4de] hover:bg-white/[0.08] disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`h-3 w-3 ${fetchLoading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </button>
          )}
        </div>
      </div>

      {/* Read-only notice */}
      {!editable && readOnlyReason && (
        <div
          role="status"
          data-bindings-readonly-notice="true"
          className="flex items-start gap-2 rounded-lg border border-white/10 bg-white/[0.03] p-2.5 text-[11px] text-[#b4bac6]"
        >
          <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8c93a0]" aria-hidden="true" />
          <span>{readOnlyReason}</span>
        </div>
      )}

      {/* Load error / diagnostics */}
      {fetchError && (
        <div
          role="alert"
          className="rounded-lg border border-red-400/35 bg-red-500/10 p-2.5 text-[11px] text-red-100"
        >
          <p className="font-semibold text-red-200">Unable to load geometry bindings</p>
          <p className="mt-0.5 break-words">{fetchError}</p>
          {fetchDiagnostics.length > 0 && (
            <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[10px] text-red-100/90">
              {fetchDiagnostics.slice(0, 6).map((d, idx) => (
                <li key={`${d.code}-${idx}`}>
                  <span className="font-mono">{d.code}</span>: {d.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* HTTP 409 Revision Conflict Recovery Banner */}
      {conflictState && (
        <div
          role="alert"
          data-bindings-conflict-banner="true"
          className="rounded-lg border border-amber-400/40 bg-amber-500/12 p-3 text-[11px] text-amber-100 space-y-2"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-amber-200">
                Revision conflict (HTTP 409)
              </p>
              <p className="mt-0.5 break-words">{conflictState.message}</p>
              {conflictState.currentModelRevision && (
                <p className="mt-1 font-mono text-[10px] text-amber-200/90 break-all">
                  Server revision: {conflictState.currentModelRevision}
                </p>
              )}
              <p className="mt-1 text-[10px] text-amber-100/85">
                Your selected region, selected binding, local intent, and session geometry selection have been preserved.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={fetchLoading || mutating}
              onClick={() => void handleReloadLatestAfterConflict()}
              className="rounded-md border border-amber-300/40 bg-amber-400/20 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-400/30 disabled:opacity-50 cursor-pointer"
            >
              Reload Latest
            </button>
            <button
              type="button"
              disabled={!conflictState.reloadedAfterConflict || mutating || fetchLoading}
              onClick={() => void handleExplicitConflictRetry()}
              title={
                conflictState.reloadedAfterConflict
                  ? 'Retry your preserved action against the reloaded revision'
                  : 'Click Reload Latest first to review server changes before retrying'
              }
              className="rounded-md border border-[#d98a5c]/50 bg-[#d98a5c]/20 px-2.5 py-1 text-[11px] font-semibold text-[#f5d5c0] hover:bg-[#d98a5c]/30 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              Retry After Review
            </button>
            <button
              type="button"
              onClick={() => setConflictState(null)}
              className="rounded-md border border-white/15 bg-white/[0.04] px-2 py-1 text-[11px] text-[#cfd4de] hover:bg-white/[0.08] cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Contextual Status Feedback */}
      {statusMessage && (
        <div
          role={statusTone === 'error' ? 'alert' : 'status'}
          data-bindings-status={statusTone}
          className={`rounded-lg border p-2.5 text-[11px] ${
            statusTone === 'error'
              ? 'border-red-400/35 bg-red-500/10 text-red-100'
              : statusTone === 'success'
                ? 'border-emerald-400/35 bg-emerald-500/10 text-emerald-100'
                : 'border-sky-400/30 bg-sky-500/10 text-sky-100'
          }`}
        >
          <p className="break-words">{statusMessage}</p>
          {mutationDiagnostics.length > 0 && (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[10px]">
              {mutationDiagnostics.slice(0, 6).map((d, i) => (
                <li key={`${d.code}-${i}`}>
                  <span className="font-mono">{d.code}</span>: {d.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Section 1: Target Scope & Current Session Selection */}
      <div
        data-bindings-scope-card="true"
        className="rounded-xl border border-white/10 bg-white/[0.02] p-3 space-y-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-[#949aa6]">
            Assignment Scope &amp; Viewport Selection
          </span>
          <span className="font-mono text-[10px] text-[#8c93a0]">
            topology v1.0
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="min-w-0">
            <label
              htmlFor="bindings-target-region"
              className="block text-[10px] font-medium text-[#b4bac6]"
            >
              Semantic Region
            </label>
            <select
              id="bindings-target-region"
              value={targetRegionId}
              onChange={(e) => setTargetRegionId(e.target.value)}
              className="mt-1 w-full rounded-md border border-white/15 bg-[#121418] px-2 py-1.5 text-[11px] text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
            >
              {flatRegions.length === 0 ? (
                <option value="">No semantic regions defined</option>
              ) : (
                flatRegions.map((item) => (
                  <option
                    key={item.node.record.regionId}
                    value={item.node.record.regionId}
                    className="bg-[#121418] text-[#eceef2]"
                  >
                    {`${'— '.repeat(item.node.depth)}${item.node.record.name} (${item.node.record.regionId})`}
                  </option>
                ))
              )}
            </select>
            {targetRegionId && (
              <p
                data-region-dependency-status={targetRegionDepStatus.bound ? 'bound' : 'unbound'}
                className={`mt-1 text-[10px] ${
                  targetRegionDepStatus.bound ? 'text-amber-200' : 'text-[#8c93a0]'
                }`}
              >
                {targetRegionDepStatus.label}
              </p>
            )}
          </div>

          <div className="min-w-0">
            <label
              htmlFor="bindings-target-asset"
              className="block text-[10px] font-medium text-[#b4bac6]"
            >
              Imported OBJ Asset
            </label>
            <select
              id="bindings-target-asset"
              value={targetAssetId}
              onChange={(e) => setTargetAssetId(e.target.value)}
              className="mt-1 w-full rounded-md border border-white/15 bg-[#121418] px-2 py-1.5 text-[11px] text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
            >
              {assets.length === 0 ? (
                <option value="">No imported OBJ assets registered</option>
              ) : (
                assets.map((asset) => (
                  <option
                    key={asset.assetId}
                    value={asset.assetId}
                    className="bg-[#121418] text-[#eceef2]"
                  >
                    {asset.originalFilename} ({asset.assetId.slice(0, 21)}…)
                  </option>
                ))
              )}
            </select>
            {targetAssetId && (
              <p className="mt-1 truncate font-mono text-[10px] text-[#8c93a0]">
                {activeImportedPreview &&
                activeImportedPreview.assetId === targetAssetId &&
                previewSource === 'imported'
                  ? activeImportedPreview.isPartial
                    ? 'Preview active (Partial Inspection — blocked for binding)'
                    : `Verified preview active · sha256:${activeImportedPreview.contentSha256.slice(0, 12)}…`
                  : 'Preview inactive — activate Preview Imported Mesh in Mesh Assets'}
              </p>
            )}
          </div>
        </div>

        {/* Element Kind Selector */}
        <div>
          <span className="block text-[10px] font-medium text-[#b4bac6]">
            Element Kind (one kind per binding)
          </span>
          <div
            role="group"
            aria-label="Binding element kind"
            className="mt-1 flex flex-wrap gap-1.5"
          >
            {GEOMETRY_ELEMENT_KINDS.map((kind) => {
              const active = targetKind === kind;
              const countForKind =
                kind === 'vertex'
                  ? selectionCounts.vertices
                  : kind === 'edge'
                    ? selectionCounts.edges
                    : selectionCounts.faces;
              return (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={active}
                  data-binding-kind-option={kind}
                  onClick={() => {
                    setTargetKind(kind);
                    onSelectGeometryElementKind?.(kind);
                  }}
                  className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    active
                      ? 'border-[#d98a5c]/60 bg-[#d98a5c]/18 text-[#f5d5c0]'
                      : 'border-white/12 bg-white/[0.04] text-[#b4bac6] hover:bg-white/[0.08]'
                  }`}
                >
                  {ELEMENT_KIND_LABELS[kind]} ({countForKind})
                </button>
              );
            })}
          </div>
        </div>

        {/* Read-only Session Selection Summary */}
        <div
          data-bindings-selection-summary="true"
          className="rounded-lg border border-white/10 bg-[#14161a]/75 p-2.5 space-y-1.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[10px] font-semibold uppercase tracking-wide text-[#cfd4de]">
              Session Selection ({ELEMENT_KIND_LABELS[targetKind]})
            </span>
            <span className="font-mono text-[10px] text-[#9aa1ae]">
              V:{selectionCounts.vertices} · E:{selectionCounts.edges} · F:{selectionCounts.faces}
            </span>
          </div>

          {selectionPreviewSummary.totalCount > 0 ? (
            <div className="flex flex-wrap gap-1">
              {selectionPreviewSummary.visibleIds.map((id) => (
                <span
                  key={id}
                  className="rounded border border-sky-400/30 bg-sky-500/12 px-1.5 py-0.5 font-mono text-[10px] text-sky-100"
                >
                  {id}
                </span>
              ))}
              {selectionPreviewSummary.truncated && (
                <span className="rounded border border-white/10 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-[#9aa1ae]">
                  +{selectionPreviewSummary.hiddenCount.toLocaleString()} more
                </span>
              )}
            </div>
          ) : (
            <p className="text-[11px] text-[#8c93a0]">
              No {targetKind} elements selected in the viewport.
            </p>
          )}

          <p
            data-bindings-eligibility={selectionCheck.eligible ? 'ready' : selectionCheck.reasonCode}
            className={`flex items-start gap-1.5 text-[10px] ${
              selectionCheck.eligible ? 'text-emerald-200' : 'text-amber-200/90'
            }`}
          >
            {selectionCheck.eligible ? (
              <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
            ) : (
              <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
            )}
            <span>
              {selectionCheck.eligible
                ? `Verified scope ready: ${selectionCheck.elementIds.length} canonical ${selectionCheck.elementKind} ID(s) validated against topology v1.0.`
                : selectionCheck.reason}
            </span>
          </p>

          <p className="text-[10px] text-[#7e8592]">{BINDING_SELECTION_NON_PERSISTENCE_NOTE}</p>
        </div>

        {/* Create New Binding Form (Editable Drafts) */}
        {editable && (
          <div className="border-t border-white/10 pt-2.5 space-y-2">
            <label
              htmlFor="bindings-create-id-input"
              className="block text-[10px] font-semibold uppercase tracking-wider text-[#cfd4de]"
            >
              Create Binding From Current Selection
            </label>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
              <div className="min-w-0 flex-1">
                <input
                  id="bindings-create-id-input"
                  type="text"
                  maxLength={MAX_BINDING_ID_LENGTH}
                  value={createBindingId}
                  onChange={(e) => setCreateBindingId(e.target.value)}
                  placeholder="e.g. bind_right_hand_faces"
                  aria-label="New binding ID"
                  aria-invalid={Boolean(bindingIdError)}
                  className="w-full rounded-md border border-white/15 bg-[#121418] px-2.5 py-1.5 font-mono text-[11px] text-[#eceef2] placeholder:text-[#666d7a] focus:border-[#d98a5c] focus:outline-none"
                />
                {bindingIdError ? (
                  <p className="mt-1 text-[10px] text-red-300">{bindingIdError}</p>
                ) : (
                  <p className="mt-1 text-[10px] text-[#7e8592]">
                    User-specified immutable canonical ID (<code>^[a-z][a-z0-9_]&#123;0,63&#125;$</code>); never auto-generated.
                  </p>
                )}
              </div>
              <button
                type="button"
                data-create-binding-button="true"
                disabled={
                  mutating ||
                  !selectionCheck.eligible ||
                  !createBindingId ||
                  Boolean(bindingIdError)
                }
                onClick={() => void executeCreateBinding()}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md border border-[#d98a5c]/50 bg-[#d98a5c]/20 px-3 py-1.5 text-[11px] font-semibold text-[#f5d5c0] hover:bg-[#d98a5c]/30 disabled:border-white/10 disabled:bg-white/[0.03] disabled:text-[#6f7682] disabled:cursor-not-allowed cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Create Binding</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Section 2: Existing Bindings List & Filters */}
      <div
        data-bindings-list-card="true"
        className="rounded-xl border border-white/10 bg-white/[0.02] p-3 space-y-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-[#949aa6]">
            Committed Bindings ({filteredBindings.length} / {bindings.length})
          </span>
          {dependencies && (
            <span className="font-mono text-[10px] text-[#8c93a0]">
              {dependencies.summary.totalElementReferences.toLocaleString()} total refs ·{' '}
              {dependencies.summary.boundRegionCount} bound regions
            </span>
          )}
        </div>

        {/* Filters */}
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
          <select
            aria-label="Filter bindings by region"
            value={filters.regionId}
            onChange={(e) => setFilters((f) => ({ ...f, regionId: e.target.value }))}
            className="rounded-md border border-white/12 bg-[#121418] px-2 py-1 text-[10px] text-[#dce0e8]"
          >
            <option value="">All regions</option>
            {regions.map((r) => (
              <option key={r.regionId} value={r.regionId}>
                {r.name} ({r.regionId})
              </option>
            ))}
          </select>

          <select
            aria-label="Filter bindings by asset"
            value={filters.assetId}
            onChange={(e) => setFilters((f) => ({ ...f, assetId: e.target.value }))}
            className="rounded-md border border-white/12 bg-[#121418] px-2 py-1 text-[10px] text-[#dce0e8]"
          >
            <option value="">All assets</option>
            {assets.map((a) => (
              <option key={a.assetId} value={a.assetId}>
                {a.originalFilename}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter bindings by element kind"
            value={filters.elementKind}
            onChange={(e) =>
              setFilters((f) => ({
                ...f,
                elementKind: e.target.value as GeometryBindingFilterState['elementKind'],
              }))
            }
            className="rounded-md border border-white/12 bg-[#121418] px-2 py-1 text-[10px] text-[#dce0e8]"
          >
            <option value="all">All kinds</option>
            <option value="vertex">Vertex</option>
            <option value="edge">Edge</option>
            <option value="face">Face</option>
          </select>
        </div>

        {/* Bindings List */}
        {filteredBindings.length === 0 ? (
          <p className="rounded-lg border border-dashed border-white/10 p-3 text-center text-[11px] text-[#8c93a0]">
            {bindings.length === 0
              ? 'No geometry bindings committed in this model yet.'
              : 'No bindings match the active region/asset/kind filters.'}
          </p>
        ) : (
          <div
            role="listbox"
            aria-label="Committed geometry bindings"
            className="max-h-44 space-y-1 overflow-y-auto pr-1"
          >
            {filteredBindings.map((b) => {
              const isSelected = b.bindingId === selectedBindingId;
              return (
                <button
                  key={b.bindingId}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-binding-list-item={b.bindingId}
                  onClick={() => {
                    setSelectedBindingId(b.bindingId);
                    setConfirmReplaceOpen(false);
                    setConfirmDeleteOpen(false);
                  }}
                  className={`flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors cursor-pointer ${
                    isSelected
                      ? 'border-[#d98a5c]/55 bg-[#d98a5c]/16 text-[#f5d5c0]'
                      : 'border-white/8 bg-[#14161a]/60 text-[#cfd4de] hover:bg-white/[0.06]'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-mono text-[11px] font-semibold">
                      {b.bindingId}
                    </p>
                    <p className="truncate text-[10px] text-[#9aa1ae]">
                      {regionNameById.get(b.regionId) ?? b.regionId}{' '}
                      <span className="font-mono">({b.regionId})</span>
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px]">
                    <span className="rounded border border-white/12 bg-white/[0.05] px-1.5 py-0.5 uppercase">
                      {b.elementKind}
                    </span>
                    <span className="rounded border border-sky-400/25 bg-sky-500/10 px-1.5 py-0.5 text-sky-200">
                      {b.elementCount.toLocaleString()}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Section 3: Selected Binding Detail Inspector & Membership Actions */}
      {selectedBinding && (
        <div
          data-binding-inspector="true"
          className="rounded-xl border border-white/10 bg-[#14161a]/75 p-3 space-y-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[#cfd4de]">
              Binding Inspector
            </span>
            <span className="font-mono text-[10px] text-[#d98a5c]">
              {selectedBinding.bindingId}
            </span>
          </div>

          {/* Immutable Identity Metadata (Strictly Read-only) */}
          <dl className="grid grid-cols-1 gap-1.5 text-[10px] sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-[#8c93a0]">bindingId (immutable)</dt>
              <dd className="truncate font-mono text-[#eceef2]">{selectedBinding.bindingId}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-[#8c93a0]">regionId (immutable)</dt>
              <dd className="truncate font-mono text-[#eceef2]">
                {selectedBinding.regionId}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-[#8c93a0]">assetId (immutable)</dt>
              <dd className="truncate font-mono text-[#eceef2]">{selectedBinding.assetId}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-[#8c93a0]">contentSha256 (immutable)</dt>
              <dd className="truncate font-mono text-[#eceef2]" title={selectedBinding.contentSha256}>
                {selectedBinding.contentSha256.slice(0, 16)}…
              </dd>
            </div>
            <div>
              <dt className="text-[#8c93a0]">topologySchemaVersion</dt>
              <dd className="font-mono text-[#eceef2]">{selectedBinding.topologySchemaVersion}</dd>
            </div>
            <div>
              <dt className="text-[#8c93a0]">elementKind</dt>
              <dd className="font-mono text-[#eceef2]">{selectedBinding.elementKind}</dd>
            </div>
          </dl>

          <p className="text-[10px] text-[#7e8592]">{BINDING_IMMUTABLE_IDENTITY_NOTE}</p>

          {/* Region deletion dependency note */}
          <div className="flex items-start gap-1.5 rounded-md border border-amber-400/25 bg-amber-500/8 px-2 py-1.5 text-[10px] text-amber-100">
            <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden="true" />
            <span>{selectedBindingRegionDep.label}</span>
          </div>

          {/* Bounded Canonical Element IDs Display */}
          {selectedBindingElementsSummary && (
            <div className="space-y-1">
              <p className="text-[10px] font-medium text-[#b4bac6]">
                Bound Canonical IDs ({selectedBindingElementsSummary.totalCount.toLocaleString()})
              </p>
              <div className="flex flex-wrap gap-1">
                {selectedBindingElementsSummary.visibleIds.map((id) => (
                  <span
                    key={id}
                    className="rounded border border-white/12 bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-[#eceef2]"
                  >
                    {id}
                  </span>
                ))}
                {selectedBindingElementsSummary.truncated && (
                  <span className="rounded border border-white/10 bg-white/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-[#9aa1ae]">
                    +{selectedBindingElementsSummary.hiddenCount.toLocaleString()} more
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Explicit Membership & Delete Actions (Editable Drafts) */}
          {editable && (
            <div className="space-y-2 border-t border-white/10 pt-2.5">
              {!selectedBindingScopeMatches && (
                <p className="text-[10px] text-amber-200/90">
                  To Add, Remove, or Replace elements, activate this binding&apos;s verified asset preview ({selectedBinding.assetId.slice(0, 21)}…) and select at least one{' '}
                  <span className="font-mono">{selectedBinding.elementKind}</span>.
                </p>
              )}

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  data-binding-action="add"
                  disabled={mutating || !selectedBindingScopeMatches}
                  onClick={() => void executeMembershipOperation('add')}
                  className="inline-flex items-center gap-1 rounded-md border border-emerald-400/35 bg-emerald-500/12 px-2.5 py-1 text-[11px] font-medium text-emerald-100 hover:bg-emerald-500/20 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Plus className="h-3 w-3" aria-hidden="true" />
                  <span>Add Selected</span>
                </button>

                <button
                  type="button"
                  data-binding-action="remove"
                  disabled={mutating || !selectedBindingScopeMatches}
                  onClick={() => void executeMembershipOperation('remove')}
                  className="inline-flex items-center gap-1 rounded-md border border-amber-400/35 bg-amber-500/12 px-2.5 py-1 text-[11px] font-medium text-amber-100 hover:bg-amber-500/20 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Minus className="h-3 w-3" aria-hidden="true" />
                  <span>Remove Selected</span>
                </button>

                <button
                  type="button"
                  data-binding-action="replace"
                  disabled={mutating || !selectedBindingScopeMatches}
                  onClick={() => {
                    setConfirmDeleteOpen(false);
                    setConfirmReplaceOpen(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-sky-400/35 bg-sky-500/12 px-2.5 py-1 text-[11px] font-medium text-sky-100 hover:bg-sky-500/20 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Replace className="h-3 w-3" aria-hidden="true" />
                  <span>Replace With Selection</span>
                </button>

                <button
                  type="button"
                  data-binding-action="delete"
                  disabled={mutating}
                  onClick={() => {
                    setConfirmReplaceOpen(false);
                    setConfirmDeleteOpen(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-red-400/35 bg-red-500/12 px-2.5 py-1 text-[11px] font-medium text-red-100 hover:bg-red-500/20 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                  <span>Delete Binding</span>
                </button>
              </div>

              {/* Explicit Confirmation for Replace With Selection */}
              {confirmReplaceOpen && selectionCheck.eligible && (
                <div
                  role="alertdialog"
                  aria-label="Confirm replace binding membership"
                  data-confirm-replace-binding="true"
                  className="rounded-lg border border-sky-400/35 bg-sky-500/10 p-2.5 text-[11px] text-sky-100 space-y-2"
                >
                  <p>
                    Replace all <strong>{selectedBinding.elementCount}</strong> element(s) in{' '}
                    <code className="font-mono">{selectedBinding.bindingId}</code> with the{' '}
                    <strong>{selectionCheck.elementIds.length}</strong> currently selected{' '}
                    {selectedBinding.elementKind} ID(s)?
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={mutating}
                      onClick={() => void executeMembershipOperation('replace')}
                      className="rounded-md bg-sky-400/90 px-2.5 py-1 text-[11px] font-semibold text-[#101318] hover:bg-sky-300 cursor-pointer"
                    >
                      Confirm Replace
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmReplaceOpen(false)}
                      className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-[11px] text-[#dce0e8] hover:bg-white/[0.08] cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              {/* Explicit Confirmation for Delete Binding */}
              {confirmDeleteOpen && (
                <div
                  role="alertdialog"
                  aria-label="Confirm delete binding"
                  data-confirm-delete-binding="true"
                  className="rounded-lg border border-red-400/40 bg-red-500/10 p-2.5 text-[11px] text-red-100 space-y-2"
                >
                  <p>
                    Delete binding <code className="font-mono font-semibold">{selectedBinding.bindingId}</code>?
                    Semantic regions and imported OBJ asset blobs will not be deleted.
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={mutating}
                      onClick={() => void executeDeleteBinding()}
                      className="rounded-md bg-red-400/90 px-2.5 py-1 text-[11px] font-semibold text-[#180d0d] hover:bg-red-300 cursor-pointer"
                    >
                      Confirm Delete
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteOpen(false)}
                      className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-[11px] text-[#dce0e8] hover:bg-white/[0.08] cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
