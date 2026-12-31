import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Box,
  CheckCircle2,
  Eye,
  FileUp,
  Info,
  Lock,
  Maximize2,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import {
  MeshAssetApiError,
  fetchDraftMeshAssetTopologySummary,
  listDraftMeshAssets,
  type ImportMeshAssetRequest,
  type MeshAssetImportResponse,
  type MeshAssetListResponse,
  type MeshAssetRecord,
  type MeshAssetValidationReport,
  type MeshTopologySummaryResponse,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  ABORT_IMPORT_CAVEAT_NOTE,
  SOURCE_VS_RENDER_TOPOLOGY_NOTE,
  createMeshAssetAsyncGuard,
  createMeshAssetConflictState,
  createMeshAssetSubmissionGuard,
  evaluateStagedObjFile,
  focusMeshAssetImportControl,
  formatAssetByteLength,
  formatMeshAssetUploadNotice,
  getMeshAssetReadOnlyReason,
  groupTopologyDiagnostics,
  isAbortLikeError,
  isMeshAssetImportEditable,
  isMeshAssetRevisionConflictError,
  reconcileSelectedMeshAssetId,
  shouldHandleImportFocusTrigger,
  type MeshAssetConflictState,
  type StagedLocalObjSelection,
} from './draftMeshAssets';
import {
  DEFAULT_IMPORTED_MESH_VIS_OPTIONS,
  type DecodedImportedMeshPreview,
  type DeveloperPreviewSource,
  type ImportedMeshVisualizationOptions,
} from './importedMeshPreview';
import {
  createEmptyGeometrySelection,
  createGeometrySelectionScopeFromTopologySummary,
  getGeometrySelectionCounts,
  type GeometrySelectionScope,
  type GeometrySelectionState,
} from './geometrySelection';
import {
  GEOMETRY_SELECTION_OVERLAY_COLORS,
  evaluateGeometrySelectionOverlayBudget,
} from './geometrySelectionOverlay';

export interface DraftMeshAssetsPanelProps {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
  loading?: boolean;
  onImportMeshAsset?: (
    modelId: string,
    request: ImportMeshAssetRequest,
    signal?: AbortSignal
  ) => Promise<MeshAssetImportResponse>;
  onReloadDraft?: (modelId: string) => Promise<ModelDetail | null>;
  onDirtyChange?: (isDirty: boolean) => void;
  /** Whether the Mesh Assets workspace tab is currently active (defers background fetches while hidden). */
  isActive?: boolean;
  /** Incrementing trigger from DeveloperToolbar "Import Mesh" to focus/open the existing picker. */
  importFocusTrigger?: number;
  /** Allows read-only models to launch the existing Create Draft workflow without duplicating it. */
  canCreateDraftFromSelected?: boolean;
  onRequestCreateDraft?: () => void;
  /** Focuses the existing Developer Mode model selector when no editable draft is selected. */
  onFocusModelSelector?: () => void;
  previewSource?: DeveloperPreviewSource;
  activeImportedPreview?: DecodedImportedMeshPreview | null;
  importedPreviewLoading?: boolean;
  importedPreviewError?: string | null;
  importedVisualizationOptions?: ImportedMeshVisualizationOptions;
  onPreviewImportedAsset?: (
    modelId: string,
    asset: MeshAssetRecord,
    existingSummary?: MeshTopologySummaryResponse | null
  ) => Promise<void> | void;
  onSwitchPreviewSource?: (source: DeveloperPreviewSource) => void;
  onFitImportedMesh?: () => void;
  onChangeImportedVisualizationOptions?: (
    patch: Partial<ImportedMeshVisualizationOptions>
  ) => void;
  /** Session-local read-only geometry selection state (ANAT-303A / ANAT-303B). */
  geometrySelection?: GeometrySelectionState;
  /** Whether interactive viewport picking is currently enabled for this imported preview. */
  geometryPickingEnabled?: boolean;
  /** Human-readable reason when interactive picking is unavailable. */
  geometryPickingReason?: string;
  /** Synchronizes authoritative asset/topology scope into DeveloperWorkspaceState. */
  onSyncGeometrySelectionScope?: (scope: GeometrySelectionScope | null) => void;
  /** Clears only the active element kind selection (session-local, non-dirty). */
  onClearActiveGeometrySelection?: () => void;
  /** Clears all vertex, edge, and face selections (session-local, non-dirty). */
  onClearAllGeometrySelection?: () => void;
  /** Optional dependency-injected fetchers (primarily for deterministic unit tests). */
  fetchAssetsFn?: (
    modelId: string,
    signal?: AbortSignal
  ) => Promise<MeshAssetListResponse>;
  fetchTopologySummaryFn?: (
    modelId: string,
    assetId: string,
    signal?: AbortSignal
  ) => Promise<MeshTopologySummaryResponse>;
  /** Optional initial state overrides for deterministic SSR rendering tests. */
  initialAssets?: MeshAssetRecord[];
  initialSelectedAssetId?: string | null;
  initialTopologySummary?: MeshTopologySummaryResponse | null;
  initialStagedFile?: StagedLocalObjSelection | null;
  initialUploading?: boolean;
  initialConflict?: MeshAssetConflictState | null;
  initialImportError?: string | null;
  initialImportValidation?: MeshAssetValidationReport | null;
  initialAssetsError?: string | null;
  initialTopologyError?: string | null;
}

export default function DraftMeshAssetsPanel({
  selectedModelId,
  summary = null,
  detail = null,
  catalogError = null,
  selectionError = null,
  loading = false,
  onImportMeshAsset,
  onReloadDraft,
  onDirtyChange,
  isActive = true,
  importFocusTrigger = 0,
  canCreateDraftFromSelected = false,
  onRequestCreateDraft,
  onFocusModelSelector,
  previewSource = 'procedural',
  activeImportedPreview = null,
  importedPreviewLoading = false,
  importedPreviewError = null,
  importedVisualizationOptions = DEFAULT_IMPORTED_MESH_VIS_OPTIONS,
  onPreviewImportedAsset,
  onSwitchPreviewSource,
  onFitImportedMesh,
  onChangeImportedVisualizationOptions,
  geometrySelection,
  geometryPickingEnabled = false,
  geometryPickingReason,
  onSyncGeometrySelectionScope,
  onClearActiveGeometrySelection,
  onClearAllGeometrySelection,
  fetchAssetsFn = listDraftMeshAssets,
  fetchTopologySummaryFn = fetchDraftMeshAssetTopologySummary,
  initialAssets,
  initialSelectedAssetId = null,
  initialTopologySummary = null,
  initialStagedFile = null,
  initialUploading = false,
  initialConflict = null,
  initialImportError = null,
  initialImportValidation = null,
  initialAssetsError = null,
  initialTopologyError = null,
}: DraftMeshAssetsPanelProps) {
  const matchedDetail =
    detail && selectedModelId && detail.modelId === selectedModelId ? detail : null;
  const modelRevision =
    matchedDetail?.modelRevision ?? summary?.modelRevision ?? null;
  const canImport = isMeshAssetImportEditable({
    selectedModelId,
    summary,
    detail: matchedDetail,
    catalogError,
    selectionError,
  });
  const readOnlyReason = !canImport
    ? getMeshAssetReadOnlyReason({
        selectedModelId,
        summary,
        detail: matchedDetail,
        catalogError,
        selectionError,
      })
    : null;

  const [assets, setAssets] = useState<MeshAssetRecord[]>(initialAssets ?? []);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [assetsError, setAssetsError] = useState<string | null>(initialAssetsError);
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(
    initialSelectedAssetId
  );

  const [topologySummary, setTopologySummary] =
    useState<MeshTopologySummaryResponse | null>(initialTopologySummary);
  const [topologyLoading, setTopologyLoading] = useState(false);
  const [topologyError, setTopologyError] = useState<string | null>(
    initialTopologyError
  );

  const [stagedFile, setStagedFile] = useState<StagedLocalObjSelection | null>(
    initialStagedFile
  );
  const [uploading, setUploading] = useState(initialUploading);
  const [reloadingConflict, setReloadingConflict] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [abortCaveat, setAbortCaveat] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(initialImportError);
  const [importValidation, setImportValidation] =
    useState<MeshAssetValidationReport | null>(initialImportValidation);
  const [conflict, setConflict] = useState<MeshAssetConflictState | null>(
    initialConflict
  );

  const panelSectionRef = useRef<HTMLElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastHandledImportTriggerRef = useRef<number>(importFocusTrigger);
  const canImportRef = useRef<boolean>(canImport);
  canImportRef.current = canImport;
  const listGuardRef = useRef(createMeshAssetAsyncGuard());
  const topologyGuardRef = useRef(createMeshAssetAsyncGuard());
  const importGuardRef = useRef(createMeshAssetAsyncGuard());
  const submissionGuardRef = useRef(createMeshAssetSubmissionGuard());
  const lastFetchedAssetsKeyRef = useRef<string | null>(null);
  const lastFetchedTopologyKeyRef = useRef<string | null>(null);

  // Report staged un-imported file or pending 409 retry into Developer Mode dirty guard
  const hasPendingAssetWork = Boolean(
    selectedModelId && canImport && (stagedFile !== null || conflict !== null || uploading)
  );
  useEffect(() => {
    onDirtyChange?.(hasPendingAssetWork);
  }, [hasPendingAssetWork, onDirtyChange]);

  // Clear local panel state and cancel in-flight requests when switching models or closing
  useEffect(() => {
    listGuardRef.current.invalidate();
    topologyGuardRef.current.invalidate();
    importGuardRef.current.invalidate();
    submissionGuardRef.current.finish();
    lastFetchedAssetsKeyRef.current = null;
    lastFetchedTopologyKeyRef.current = null;

    setAssets(initialAssets ?? []);
    setAssetsLoading(false);
    setAssetsError(initialAssetsError);
    setSelectedAssetId(initialSelectedAssetId);
    setTopologySummary(initialTopologySummary);
    setTopologyLoading(false);
    setTopologyError(initialTopologyError);
    setStagedFile(initialStagedFile);
    setUploading(initialUploading);
    setReloadingConflict(false);
    setStatusMessage(null);
    setAbortCaveat(null);
    setImportError(initialImportError);
    setImportValidation(initialImportValidation);
    setConflict(initialConflict);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedModelId]);

  // Respond strictly once per new DeveloperToolbar "Import Mesh" trigger by scrolling
  // to the import section and focusing the file input (never calling input.click()
  // programmatically, and never re-running when uploading/loading state changes).
  useEffect(() => {
    if (
      !shouldHandleImportFocusTrigger(
        importFocusTrigger,
        lastHandledImportTriggerRef.current
      )
    ) {
      return;
    }
    lastHandledImportTriggerRef.current = importFocusTrigger;
    if (!canImportRef.current) {
      return;
    }
    focusMeshAssetImportControl({
      panel: panelSectionRef.current,
      fileInput: fileInputRef.current,
    });
  }, [importFocusTrigger]);

  // Cancel all pending async operations on unmount
  useEffect(() => {
    return () => {
      listGuardRef.current.invalidate();
      topologyGuardRef.current.invalidate();
      importGuardRef.current.invalidate();
      submissionGuardRef.current.finish();
    };
  }, []);

  const refreshAssetList = useCallback(
    async (
      targetModelId: string,
      preferredSelectedAssetId?: string | null,
      cacheKey?: string
    ): Promise<MeshAssetRecord[] | null> => {
      const handle = listGuardRef.current.begin(targetModelId);
      setAssetsLoading(true);
      setAssetsError(null);
      try {
        const res = await fetchAssetsFn(targetModelId, handle.signal);
        if (!listGuardRef.current.isCurrent(handle.seq, targetModelId)) {
          return null;
        }
        const nextAssets = Array.isArray(res.assets) ? res.assets : [];
        if (cacheKey) {
          lastFetchedAssetsKeyRef.current = cacheKey;
        }
        setAssets(nextAssets);
        setAssetsLoading(false);
        setSelectedAssetId((prevSelected) => {
          const candidate =
            preferredSelectedAssetId !== undefined
              ? preferredSelectedAssetId
              : prevSelected;
          return reconcileSelectedMeshAssetId(candidate, nextAssets);
        });
        return nextAssets;
      } catch (err: unknown) {
        if (
          isAbortLikeError(err) ||
          !listGuardRef.current.isCurrent(handle.seq, targetModelId)
        ) {
          return null;
        }
        const msg =
          err instanceof Error
            ? err.message
            : `Failed to load mesh assets for '${targetModelId}'.`;
        setAssetsError(msg);
        setAssetsLoading(false);
        return null;
      }
    },
    [fetchAssetsFn]
  );

  // Load committed assets whenever selectedModelId or committed modelRevision changes,
  // deferred while the Mesh Assets workspace is hidden to avoid background fetches.
  // Cache key is recorded only on successful load so aborted or failed fetches retry cleanly.
  useEffect(() => {
    if (!selectedModelId || catalogError || selectionError) {
      listGuardRef.current.invalidate();
      lastFetchedAssetsKeyRef.current = null;
      setAssets([]);
      setAssetsLoading(false);
      setSelectedAssetId(null);
      return;
    }
    if (!isActive) {
      listGuardRef.current.invalidate();
      setAssetsLoading(false);
      return;
    }
    const assetsKey = `${selectedModelId}::${modelRevision ?? ''}`;
    if (lastFetchedAssetsKeyRef.current === assetsKey) {
      return;
    }
    void refreshAssetList(selectedModelId, undefined, assetsKey);
  }, [isActive, selectedModelId, modelRevision, catalogError, selectionError, refreshAssetList]);

  const loadTopologySummary = useCallback(
    async (targetModelId: string, targetAssetId: string, cacheKey?: string) => {
      const scopeKey = `${targetModelId}::${targetAssetId}`;
      const handle = topologyGuardRef.current.begin(scopeKey);
      setTopologyLoading(true);
      setTopologyError(null);
      try {
        const summaryRes = await fetchTopologySummaryFn(
          targetModelId,
          targetAssetId,
          handle.signal
        );
        if (!topologyGuardRef.current.isCurrent(handle.seq, scopeKey)) {
          return;
        }
        if (cacheKey) {
          lastFetchedTopologyKeyRef.current = cacheKey;
        }
        setTopologySummary(summaryRes);
        setTopologyLoading(false);
      } catch (err: unknown) {
        if (
          isAbortLikeError(err) ||
          !topologyGuardRef.current.isCurrent(handle.seq, scopeKey)
        ) {
          return;
        }
        const msg =
          err instanceof Error
            ? err.message
            : `Failed to load topology summary for '${targetAssetId}'.`;
        setTopologySummary(null);
        setTopologyError(msg);
        setTopologyLoading(false);
      }
    },
    [fetchTopologySummaryFn]
  );

  // Fetch read-only summaryOnly=true topology whenever selectedAssetId changes,
  // deferred while the Mesh Assets workspace is hidden.
  useEffect(() => {
    if (!selectedModelId || !selectedAssetId) {
      topologyGuardRef.current.invalidate();
      lastFetchedTopologyKeyRef.current = null;
      setTopologySummary(null);
      setTopologyLoading(false);
      setTopologyError(null);
      return;
    }
    if (!isActive) {
      topologyGuardRef.current.invalidate();
      setTopologyLoading(false);
      return;
    }
    const topoKey = `${selectedModelId}::${selectedAssetId}`;
    if (lastFetchedTopologyKeyRef.current === topoKey) {
      return;
    }
    void loadTopologySummary(selectedModelId, selectedAssetId, topoKey);
  }, [isActive, selectedModelId, selectedAssetId, loadTopologySummary]);

  const handleFileChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0] ?? null;
      const evaluated = evaluateStagedObjFile(file);
      setStagedFile(evaluated);
      setImportError(null);
      setImportValidation(null);
      setStatusMessage(null);
      setAbortCaveat(null);
      setConflict(null);
    },
    []
  );

  const handleClearSelectedFile = useCallback(() => {
    if (uploading) return;
    setStagedFile(null);
    setImportError(null);
    setImportValidation(null);
    setStatusMessage(null);
    setAbortCaveat(null);
    setConflict(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }, [uploading]);

  const handleStopWaitingUpload = useCallback(() => {
    if (!uploading) return;
    importGuardRef.current.invalidate();
    submissionGuardRef.current.finish();
    lastFetchedAssetsKeyRef.current = null;
    lastFetchedTopologyKeyRef.current = null;
    setUploading(false);
    setAbortCaveat(ABORT_IMPORT_CAVEAT_NOTE);
  }, [uploading]);

  const handleImportSubmit = useCallback(async () => {
    if (!selectedModelId || !canImport || !stagedFile || !stagedFile.valid) {
      return;
    }
    if (!onImportMeshAsset) {
      setImportError('Mesh asset import handler is not configured.');
      return;
    }
    if (!modelRevision) {
      setImportError(
        'Authoritative draft modelRevision is not loaded yet. Reload the draft and try again.'
      );
      return;
    }
    if (!submissionGuardRef.current.tryStart()) {
      return;
    }

    const handle = importGuardRef.current.begin(selectedModelId);
    setUploading(true);
    setImportError(null);
    setImportValidation(null);
    setStatusMessage(null);
    setAbortCaveat(null);
    setConflict(null);

    try {
      const response = await onImportMeshAsset(
        selectedModelId,
        {
          file: stagedFile.file,
          filename: stagedFile.filename,
          format: 'obj',
          expectedModelRevision: modelRevision,
        },
        handle.signal
      );

      if (!importGuardRef.current.isCurrent(handle.seq, selectedModelId)) {
        return;
      }

      setStagedFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      setImportValidation(response.validation ?? null);
      setStatusMessage(formatMeshAssetUploadNotice(response));

      // Refresh asset list and select the imported asset (topology summary refreshes automatically)
      const nextAssetId = response.asset.assetId;
      await refreshAssetList(selectedModelId, nextAssetId);
      if (importGuardRef.current.isCurrent(handle.seq, selectedModelId)) {
        void loadTopologySummary(selectedModelId, nextAssetId);
      }
    } catch (err: unknown) {
      if (
        isAbortLikeError(err) ||
        !importGuardRef.current.isCurrent(handle.seq, selectedModelId)
      ) {
        return;
      }

      if (isMeshAssetRevisionConflictError(err)) {
        // Preserve staged local file and require explicit Reload Latest + explicit retry
        setConflict(createMeshAssetConflictState(err));
        setImportError(null);
      } else if (err instanceof MeshAssetApiError) {
        setImportError(err.message);
        setImportValidation(err.validation ?? null);
      } else {
        setImportError(
          err instanceof Error ? err.message : 'Failed to import mesh asset.'
        );
      }
    } finally {
      submissionGuardRef.current.finish();
      if (importGuardRef.current.isCurrent(handle.seq, selectedModelId)) {
        setUploading(false);
      }
    }
  }, [
    canImport,
    loadTopologySummary,
    modelRevision,
    onImportMeshAsset,
    refreshAssetList,
    selectedModelId,
    stagedFile,
  ]);

  const handleReloadLatestAfterConflict = useCallback(async () => {
    if (!selectedModelId || reloadingConflict) return;
    setReloadingConflict(true);
    setImportError(null);
    setAbortCaveat(null);
    try {
      const fresh = onReloadDraft ? await onReloadDraft(selectedModelId) : null;
      await refreshAssetList(selectedModelId);
      setConflict((prev) =>
        prev
          ? {
              ...prev,
              currentModelRevision:
                fresh?.modelRevision ?? prev.currentModelRevision,
              reloaded: true,
            }
          : null
      );
    } catch (err: unknown) {
      setImportError(
        err instanceof Error
          ? err.message
          : 'Failed to reload latest draft revision.'
      );
    } finally {
      setReloadingConflict(false);
    }
  }, [onReloadDraft, refreshAssetList, reloadingConflict, selectedModelId]);

  const selectedAsset = useMemo(
    () => assets.find((a) => a.assetId === selectedAssetId) ?? null,
    [assets, selectedAssetId]
  );

  // Synchronize session-local geometry selection scope with the selected asset and
  // verified ANAT-302A topology summary. Never mutates dirty state or persists anything.
  useEffect(() => {
    if (!onSyncGeometrySelectionScope) return;
    if (!selectedModelId || !selectedAsset) {
      onSyncGeometrySelectionScope(null);
      return;
    }
    if (topologySummary) {
      const nextScope = createGeometrySelectionScopeFromTopologySummary(topologySummary, {
        modelId: selectedModelId,
        assetId: selectedAsset.assetId,
        contentSha256: selectedAsset.contentSha256,
      });
      if (nextScope) {
        onSyncGeometrySelectionScope(nextScope);
        return;
      }
    }
    const currentScope = geometrySelection?.scope ?? null;
    if (
      currentScope &&
      (currentScope.modelId !== selectedModelId ||
        currentScope.assetId !== selectedAsset.assetId ||
        currentScope.contentSha256 !== selectedAsset.contentSha256)
    ) {
      onSyncGeometrySelectionScope(null);
    }
  }, [
    geometrySelection?.scope,
    onSyncGeometrySelectionScope,
    selectedAsset,
    selectedModelId,
    topologySummary,
  ]);

  const resolvedGeometrySelection = useMemo(
    () => geometrySelection ?? createEmptyGeometrySelection(),
    [geometrySelection]
  );
  const selectionMatchesSelectedAsset = Boolean(
    selectedModelId &&
      selectedAsset &&
      resolvedGeometrySelection.scope &&
      resolvedGeometrySelection.scope.modelId === selectedModelId &&
      resolvedGeometrySelection.scope.assetId === selectedAsset.assetId &&
      resolvedGeometrySelection.scope.contentSha256 === selectedAsset.contentSha256
  );
  const selectionCounts = useMemo(
    () =>
      selectionMatchesSelectedAsset
        ? getGeometrySelectionCounts(resolvedGeometrySelection)
        : { vertices: 0, edges: 0, faces: 0, total: 0, activeKindCount: 0 },
    [resolvedGeometrySelection, selectionMatchesSelectedAsset]
  );

  const selectionOverlayBudget = useMemo(
    () =>
      selectionMatchesSelectedAsset &&
      activeImportedPreview &&
      activeImportedPreview.modelId === selectedModelId &&
      activeImportedPreview.assetId === selectedAsset?.assetId &&
      !activeImportedPreview.isDisposed()
        ? evaluateGeometrySelectionOverlayBudget(
            activeImportedPreview,
            resolvedGeometrySelection
          )
        : null,
    [
      activeImportedPreview,
      resolvedGeometrySelection,
      selectedAsset?.assetId,
      selectedModelId,
      selectionMatchesSelectedAsset,
    ]
  );

  const groupedTopologyDiagnostics = useMemo(
    () =>
      topologySummary
        ? groupTopologyDiagnostics(topologySummary.diagnostics)
        : { errors: [], warnings: [], info: [] },
    [topologySummary]
  );

  const importDisabled =
    !canImport ||
    !stagedFile ||
    !stagedFile.valid ||
    !modelRevision ||
    uploading ||
    Boolean(conflict && !conflict.reloaded);

  return (
    <section
      ref={panelSectionRef}
      id="developer-mesh-assets-panel"
      aria-label="Mesh Assets"
      className="border-b border-white/10 pb-4 mb-4"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Box className="h-3.5 w-3.5 text-[#d98a5c]" aria-hidden="true" />
          <h2 className="font-display text-xs font-semibold uppercase tracking-wider text-[#d98a5c]">
            Mesh Assets
          </h2>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-[#b5bcc8]">
            {assets.length} {assets.length === 1 ? 'asset' : 'assets'}
          </span>
          {selectedModelId && !catalogError && !selectionError && (
            <button
              type="button"
              onClick={() => void refreshAssetList(selectedModelId)}
              disabled={assetsLoading || uploading}
              title="Refresh registered mesh assets from active snapshot"
              className="rounded border border-white/10 bg-white/[0.03] p-1 text-[#9ca3af] hover:bg-white/[0.08] hover:text-[#eceef2] disabled:opacity-50 transition-colors cursor-pointer disabled:cursor-not-allowed"
            >
              <RefreshCw
                className={`h-3 w-3 ${assetsLoading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
            </button>
          )}
        </div>
      </div>

      <p className="mt-1 text-[11px] leading-relaxed text-[#8c93a0]">
        Import immutable Wavefront OBJ assets into editable drafts and inspect read-only topology summaries. Assets are independent of active procedural components.
      </p>

      {/* Import Controls */}
      {!selectedModelId ? (
        <div
          data-mesh-assets-no-selection="true"
          className="mt-2.5 rounded-lg border border-white/5 bg-white/[0.02] p-2.5 text-[11px] text-[#8c93a0]"
        >
          <p>
            Select an editable user-defined draft (or select a model and create a draft) to import a Wavefront OBJ mesh.
          </p>
          {onFocusModelSelector && (
            <button
              type="button"
              data-mesh-assets-focus-selector="true"
              onClick={onFocusModelSelector}
              className="mt-2 rounded-md border border-white/15 bg-white/[0.05] px-2.5 py-1 text-[11px] font-medium text-[#dce0e8] hover:bg-white/[0.1] transition-colors cursor-pointer"
            >
              Select Model / Draft
            </button>
          )}
        </div>
      ) : (
        <>
          <div
            data-mesh-assets-import-section="true"
            className="mt-3 rounded-lg border border-white/10 bg-white/[0.02] p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-[#dce0e8]">
                OBJ Mesh Import
              </span>
              {!canImport ? (
                <span className="inline-flex items-center gap-1 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-[#9ca3af]">
                  <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                  Read-only
                </span>
              ) : (
                <span
                  data-mesh-import-action-state={
                    uploading
                      ? 'uploading'
                      : conflict
                        ? 'conflict'
                        : importError
                          ? 'error'
                          : stagedFile
                            ? 'staged'
                            : 'ready'
                  }
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    conflict
                      ? 'border border-amber-400/40 bg-amber-500/15 text-amber-200'
                      : importError
                        ? 'border border-rose-400/35 bg-rose-500/15 text-rose-200'
                        : uploading
                          ? 'border border-sky-400/35 bg-sky-500/15 text-sky-200'
                          : stagedFile
                            ? 'border border-[#d98a5c]/40 bg-[#d98a5c]/15 text-[#f1c4a8]'
                            : 'border border-white/10 bg-white/[0.04] text-[#9ca3af]'
                  }`}
                >
                  {uploading
                    ? 'Uploading…'
                    : conflict
                      ? 'Conflict'
                      : importError
                        ? 'Error'
                        : stagedFile
                          ? 'File staged'
                          : 'Ready'}
                </span>
              )}
            </div>

            {!canImport ? (
              <div data-mesh-assets-readonly="true" className="mt-1.5 space-y-2">
                <p className="text-[11px] leading-relaxed text-[#949aa6]">
                  {readOnlyReason}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  {canCreateDraftFromSelected && onRequestCreateDraft && (
                    <button
                      type="button"
                      data-mesh-assets-create-draft-btn="true"
                      onClick={onRequestCreateDraft}
                      className="rounded-md border border-[#d98a5c]/45 bg-[#d98a5c]/15 px-2.5 py-1 text-[11px] font-semibold text-[#f1c4a8] hover:bg-[#d98a5c]/25 transition-colors cursor-pointer"
                    >
                      Create Draft to Import
                    </button>
                  )}
                  {onFocusModelSelector && (
                    <button
                      type="button"
                      data-mesh-assets-focus-selector="true"
                      onClick={onFocusModelSelector}
                      className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-[#dce0e8] hover:bg-white/[0.1] transition-colors cursor-pointer"
                    >
                      Select Another Model
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="mt-2 space-y-2">
                <div>
                  <label
                    htmlFor="developer-obj-file-input"
                    className="block text-[11px] font-medium text-[#b5bcc8]"
                  >
                    Wavefront OBJ file (max 10 MiB)
                  </label>
                  <input
                    ref={fileInputRef}
                    id="developer-obj-file-input"
                    type="file"
                    accept=".obj,text/plain,application/octet-stream"
                    disabled={uploading || loading}
                    onChange={handleFileChange}
                    className="mt-1 block w-full text-[11px] text-[#cfd4de] file:mr-2.5 file:rounded-md file:border file:border-white/15 file:bg-white/[0.06] file:px-2.5 file:py-1 file:text-[11px] file:font-medium file:text-[#eceef2] hover:file:bg-white/[0.12] disabled:opacity-50"
                  />
                </div>

                {stagedFile && (
                  <div
                    data-staged-obj-file="true"
                    className="rounded-md border border-white/10 bg-[#141518]/70 p-2 text-[11px]"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate font-medium text-[#eceef2]">
                          {stagedFile.filename}
                        </p>
                        <p className="mt-0.5 text-[10px] text-[#8c93a0]">
                          {formatAssetByteLength(stagedFile.byteLength)} ({stagedFile.byteLength.toLocaleString()} bytes) · Ready for explicit import
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={handleClearSelectedFile}
                        disabled={uploading}
                        aria-label="Clear selected OBJ file"
                        className="rounded p-0.5 text-[#8c93a0] hover:bg-white/10 hover:text-[#eceef2] disabled:opacity-40 cursor-pointer"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                    {!stagedFile.valid && stagedFile.error && (
                      <p
                        role="alert"
                        className="mt-1.5 text-[11px] text-rose-300"
                      >
                        {stagedFile.error}
                      </p>
                    )}
                  </div>
                )}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    data-mesh-asset-import-btn="true"
                    disabled={importDisabled}
                    aria-disabled={importDisabled}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleImportSubmit();
                    }}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#d98a5c] px-2.5 py-1.5 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/[0.08] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                  >
                    <FileUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {uploading
                        ? 'Uploading & validating OBJ...'
                        : conflict?.reloaded
                          ? 'Retry Import OBJ'
                          : 'Import OBJ'}
                    </span>
                  </button>

                  {uploading && (
                    <button
                      type="button"
                      onClick={handleStopWaitingUpload}
                      className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-[#dce0e8] hover:bg-white/[0.1] transition-colors cursor-pointer"
                    >
                      Stop Waiting
                    </button>
                  )}
                </div>

                {uploading && (
                  <p
                    role="status"
                    aria-live="polite"
                    className="text-[10px] leading-relaxed text-[#9ca3af]"
                  >
                    Uploading raw OBJ bytes and running backend validation. Upload progress percentage is not reported by this transport.
                  </p>
                )}

                {abortCaveat && (
                  <div
                    role="status"
                    className="rounded-md border border-amber-400/30 bg-amber-500/10 p-2 text-[11px] leading-relaxed text-amber-100"
                  >
                    <p>{abortCaveat}</p>
                    {onReloadDraft && (
                      <button
                        type="button"
                        onClick={() => void handleReloadLatestAfterConflict()}
                        disabled={reloadingConflict}
                        className="mt-1.5 rounded border border-amber-300/40 bg-amber-400/15 px-2 py-0.5 text-[10px] font-semibold text-amber-100 hover:bg-amber-400/25 cursor-pointer"
                      >
                        {reloadingConflict ? 'Reloading...' : 'Reload Latest'}
                      </button>
                    )}
                  </div>
                )}

                {/* HTTP 409 Revision Conflict Recovery */}
                {conflict && (
                  <div
                    role="alert"
                    data-mesh-asset-conflict="true"
                    className="rounded-md border border-amber-400/40 bg-amber-500/10 p-2.5 text-[11px] leading-relaxed text-amber-100"
                  >
                    <div className="flex items-start gap-1.5">
                      <AlertTriangle
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="font-semibold text-amber-200">
                          Draft revision conflict (HTTP 409)
                        </p>
                        <p className="mt-0.5 text-amber-100/90">{conflict.message}</p>
                        {conflict.currentModelRevision && (
                          <p className="mt-1 break-all font-mono text-[10px] text-amber-200/90">
                            Latest server revision: {conflict.currentModelRevision}
                          </p>
                        )}
                        <p className="mt-1 text-[10px] text-amber-100/80">
                          {conflict.reloaded
                            ? 'Latest draft revision loaded. Review current assets below, then click "Retry Import OBJ" if you still want to import the preserved local file.'
                            : 'Your selected local file has been preserved. Reload latest draft state first before retrying.'}
                        </p>
                      </div>
                    </div>
                    <div className="mt-2 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleReloadLatestAfterConflict()}
                        disabled={reloadingConflict || uploading}
                        className="rounded-md border border-amber-300/40 bg-amber-400/20 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-400/30 disabled:opacity-50 cursor-pointer"
                      >
                        {reloadingConflict ? 'Reloading...' : 'Reload Latest'}
                      </button>
                      {conflict.reloaded && stagedFile?.valid && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleImportSubmit();
                          }}
                          disabled={uploading}
                          className="rounded-md bg-[#d98a5c] px-2.5 py-1 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:opacity-50 cursor-pointer"
                        >
                          Retry Import OBJ
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {importError && (
                  <div
                    role="alert"
                    data-mesh-asset-error="true"
                    className="rounded-md border border-rose-400/35 bg-rose-500/10 p-2 text-[11px] leading-relaxed text-rose-200"
                  >
                    <div className="flex items-start gap-1.5">
                      <AlertCircle
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-300"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 break-words">{importError}</span>
                    </div>
                  </div>
                )}

                {statusMessage && (
                  <div
                    role="status"
                    data-mesh-asset-status="true"
                    className="rounded-md border border-emerald-400/30 bg-emerald-500/10 p-2 text-[11px] leading-relaxed text-emerald-200"
                  >
                    <div className="flex items-start gap-1.5">
                      <CheckCircle2
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-300"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 break-words">{statusMessage}</span>
                    </div>
                  </div>
                )}

                {/* Import Validation Diagnostics */}
                {importValidation &&
                  (importValidation.errors.length > 0 ||
                    importValidation.warnings.length > 0 ||
                    importValidation.info.length > 0) && (
                    <div
                      data-mesh-import-diagnostics="true"
                      className="space-y-1.5 rounded-md border border-white/10 bg-[#141518]/70 p-2 text-[10px]"
                    >
                      <p className="font-semibold uppercase tracking-wide text-[#9ca3af]">
                        Import Diagnostics ({importValidation.summary.errorCount} err ·{' '}
                        {importValidation.summary.warningCount} warn ·{' '}
                        {importValidation.summary.infoCount} info)
                      </p>
                      {importValidation.errors.map((d, idx) => (
                        <div key={`imp-err-${idx}`} className="text-rose-300">
                          <span className="font-mono">[{d.code}]</span>
                          {typeof d.line === 'number' ? ` (line ${d.line})` : ''}:{' '}
                          {d.message}
                        </div>
                      ))}
                      {importValidation.warnings.map((d, idx) => (
                        <div key={`imp-warn-${idx}`} className="text-amber-200">
                          <span className="font-mono">[{d.code}]</span>
                          {typeof d.line === 'number' ? ` (line ${d.line})` : ''}:{' '}
                          {d.message}
                        </div>
                      ))}
                      {importValidation.info.map((d, idx) => (
                        <div key={`imp-info-${idx}`} className="text-sky-200">
                          <span className="font-mono">[{d.code}]</span>
                          {typeof d.line === 'number' ? ` (line ${d.line})` : ''}:{' '}
                          {d.message}
                        </div>
                      ))}
                    </div>
                  )}
              </div>
            )}
          </div>

          {/* Registered Asset List */}
          <div className="mt-3">
            <div className="flex items-center justify-between">
              <h3 className="text-[11px] font-semibold text-[#cfd4de]">
                Registered Assets (Active Snapshot)
              </h3>
              {selectedAssetId && (
                <button
                  type="button"
                  onClick={() => setSelectedAssetId(null)}
                  className="text-[10px] text-[#8c93a0] hover:text-[#eceef2] cursor-pointer"
                >
                  Clear selection
                </button>
              )}
            </div>

            {assetsLoading && assets.length === 0 ? (
              <p className="mt-2 text-[11px] text-[#8c93a0]">
                Loading registered mesh assets...
              </p>
            ) : assetsError ? (
              <div
                role="alert"
                className="mt-2 rounded-md border border-rose-400/30 bg-rose-500/10 p-2 text-[11px] text-rose-200"
              >
                <p>{assetsError}</p>
                <button
                  type="button"
                  onClick={() => void refreshAssetList(selectedModelId)}
                  className="mt-1.5 rounded border border-rose-300/35 px-2 py-0.5 text-[10px] font-medium hover:bg-rose-400/15 cursor-pointer"
                >
                  Retry
                </button>
              </div>
            ) : assets.length === 0 ? (
              <p
                data-mesh-assets-empty="true"
                className="mt-2 rounded-md border border-white/5 bg-white/[0.02] p-2.5 text-[11px] text-[#8c93a0]"
              >
                No mesh assets imported into this model snapshot.
              </p>
            ) : (
              <ul
                aria-label="Registered mesh assets"
                className="mt-2 space-y-1.5"
              >
                {assets.map((asset) => {
                  const isSelected = asset.assetId === selectedAssetId;
                  return (
                    <li key={asset.assetId}>
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        data-asset-id={asset.assetId}
                        onClick={() => setSelectedAssetId(asset.assetId)}
                        className={`w-full rounded-lg border p-2.5 text-left transition-colors cursor-pointer ${
                          isSelected
                            ? 'border-[#d98a5c]/60 bg-[#d98a5c]/12 text-[#eceef2]'
                            : 'border-white/10 bg-white/[0.02] text-[#cfd4de] hover:bg-white/[0.06]'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-xs font-medium text-[#eceef2]">
                            {asset.originalFilename}
                          </span>
                          <div className="flex shrink-0 items-center gap-1">
                            {isSelected && (
                              <span
                                data-selected-asset-badge="true"
                                className="rounded border border-[#d98a5c]/50 bg-[#d98a5c]/20 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-[#f5d5c0]"
                              >
                                Selected
                              </span>
                            )}
                            <span className="rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[#cfd4de]">
                              {asset.format}
                            </span>
                          </div>
                        </div>
                        <p className="mt-0.5 truncate font-mono text-[10px] text-[#9ca3af]">
                          {asset.assetId}
                        </p>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] text-[#949aa6]">
                          <span>{formatAssetByteLength(asset.byteLength)}</span>
                          <span>{asset.metadata.vertexCount.toLocaleString()} verts</span>
                          <span>{asset.metadata.faceCount.toLocaleString()} polys</span>
                          <span>{asset.metadata.triangleCount.toLocaleString()} tris</span>
                        </div>
                        <div className="mt-1 flex items-center gap-1.5 text-[10px]">
                          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-200">
                            {asset.validationStatus}
                          </span>
                          <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[#b5bcc8]">
                            {asset.bindingStatus}
                          </span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Read-Only Selected Asset Details, Viewport Preview Controls & Topology Summary */}
          {selectedAsset && (
            <div
              data-topology-summary-panel="true"
              data-selected-asset-details="true"
              className="mt-3 rounded-lg border border-white/10 bg-[#141518]/75 p-3 text-[11px]"
            >
              <div className="flex items-start justify-between gap-2 border-b border-white/10 pb-2">
                <div className="min-w-0">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-[#d98a5c]">
                    Selected Asset Details
                  </p>
                  <p className="mt-0.5 truncate text-xs font-semibold text-[#eceef2]">
                    {selectedAsset.originalFilename}
                  </p>
                  <p className="truncate font-mono text-[10px] text-[#8c93a0]">
                    {selectedAsset.assetId} · {formatAssetByteLength(selectedAsset.byteLength)} ·{' '}
                    {selectedAsset.bindingStatus}
                  </p>
                </div>
                <span className="shrink-0 rounded bg-sky-500/15 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-sky-200">
                  summaryOnly
                </span>
              </div>

              {/* Explicit Read-Only Imported Mesh Preview Controls (ANAT-302C) */}
              {(() => {
                const isThisAssetLoaded = Boolean(
                  activeImportedPreview &&
                    activeImportedPreview.modelId === selectedModelId &&
                    activeImportedPreview.assetId === selectedAsset.assetId &&
                    !activeImportedPreview.isDisposed()
                );
                const isThisAssetActiveInViewport =
                  previewSource === 'imported' && isThisAssetLoaded;

                return (
                  <div
                    data-imported-preview-controls="true"
                    className="mt-2.5 space-y-2 border-b border-white/10 pb-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        data-preview-imported-mesh-btn="true"
                        disabled={importedPreviewLoading || !onPreviewImportedAsset}
                        onClick={() => {
                          if (isThisAssetLoaded && onSwitchPreviewSource) {
                            onSwitchPreviewSource('imported');
                          } else {
                            void onPreviewImportedAsset?.(
                              selectedModelId,
                              selectedAsset,
                              topologySummary
                            );
                          }
                        }}
                        className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                          isThisAssetActiveInViewport
                            ? 'border border-sky-400/50 bg-sky-500/20 text-sky-100'
                            : 'border border-white/15 bg-white/[0.06] text-[#eceef2] hover:bg-white/[0.12]'
                        }`}
                      >
                        <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>
                          {importedPreviewLoading
                            ? 'Loading Imported Mesh...'
                            : isThisAssetActiveInViewport
                              ? 'Previewing Imported Mesh'
                              : 'Preview Imported Mesh'}
                        </span>
                      </button>

                      {previewSource === 'imported' && (
                        <button
                          type="button"
                          data-return-procedural-preview-btn="true"
                          onClick={() => onSwitchPreviewSource?.('procedural')}
                          className="flex items-center gap-1 rounded-md border border-white/15 bg-white/[0.04] px-2 py-1.5 text-[10px] font-medium text-[#dce0e8] hover:bg-white/[0.1] transition-colors cursor-pointer"
                        >
                          <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>Procedural</span>
                        </button>
                      )}

                      {isThisAssetActiveInViewport && (
                        <button
                          type="button"
                          data-fit-imported-mesh-btn="true"
                          onClick={() => onFitImportedMesh?.()}
                          title="Frame the camera onto this imported OBJ mesh"
                          className="flex items-center gap-1 rounded-md border border-[#d98a5c]/45 bg-[#d98a5c]/15 px-2 py-1.5 text-[10px] font-semibold text-[#f1c4a8] hover:bg-[#d98a5c]/25 transition-colors cursor-pointer"
                        >
                          <Maximize2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>Fit Imported Mesh</span>
                        </button>
                      )}
                    </div>

                    {importedPreviewError && (
                      <div
                        role="alert"
                        data-imported-preview-error="true"
                        className="rounded-md border border-rose-400/35 bg-rose-500/10 p-2 text-[10px] text-rose-200"
                      >
                        {importedPreviewError}
                      </div>
                    )}

                    {isThisAssetLoaded && activeImportedPreview?.isPartial && (
                      <div
                        role="status"
                        data-imported-preview-partial="true"
                        className="rounded-md border border-amber-400/40 bg-amber-500/10 p-2 text-[10px] leading-relaxed text-amber-100"
                      >
                        <p className="font-semibold text-amber-200">
                          Partial Inspection Mode
                        </p>
                        <p className="mt-0.5">{activeImportedPreview.partialReason}</p>
                        <p className="mt-1 font-mono text-[9px] text-amber-200/90">
                          Rendered {activeImportedPreview.renderedCounts.faces.toLocaleString()}/
                          {activeImportedPreview.sourceCounts.faces.toLocaleString()} polys ·{' '}
                          {activeImportedPreview.renderedCounts.edges.toLocaleString()}/
                          {activeImportedPreview.sourceCounts.edges.toLocaleString()} edges ·{' '}
                          {activeImportedPreview.renderedCounts.triangles.toLocaleString()}/
                          {activeImportedPreview.sourceCounts.triangles.toLocaleString()} tris
                        </p>
                      </div>
                    )}

                    {isThisAssetActiveInViewport && (
                      <div
                        data-imported-visualization-controls="true"
                        className="space-y-1.5 rounded-md border border-white/10 bg-white/[0.02] p-2 text-[10px]"
                      >
                        <p className="font-semibold uppercase tracking-wide text-[#9ca3af]">
                          Imported Topology Overlays (Read-Only)
                        </p>
                        <label className="flex items-center gap-2 text-[#cfd4de] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={importedVisualizationOptions.showSourcePolygons}
                            onChange={(e) =>
                              onChangeImportedVisualizationOptions?.({
                                showSourcePolygons: e.target.checked,
                              })
                            }
                            className="accent-[#d98a5c]"
                          />
                          <span>Distinguish source polygon faces</span>
                        </label>
                        <label className="flex items-center gap-2 text-[#cfd4de] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={importedVisualizationOptions.highlightBoundaryEdges}
                            onChange={(e) =>
                              onChangeImportedVisualizationOptions?.({
                                highlightBoundaryEdges: e.target.checked,
                              })
                            }
                            className="accent-amber-400"
                          />
                          <span>Highlight canonical boundary edges</span>
                        </label>
                        <label className="flex items-center gap-2 text-[#cfd4de] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={importedVisualizationOptions.highlightNonManifoldEdges}
                            onChange={(e) =>
                              onChangeImportedVisualizationOptions?.({
                                highlightNonManifoldEdges: e.target.checked,
                              })
                            }
                            className="accent-rose-400"
                          />
                          <span>Highlight non-manifold edges</span>
                        </label>

                        {/* Compact Topology Color Legend */}
                        <div
                          data-imported-topology-legend="true"
                          className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-white/10 pt-1.5 text-[9px] text-[#9ca3af]"
                        >
                          <span className="inline-flex items-center gap-1">
                            <span className="inline-block h-2 w-2 rounded-full bg-[#9db8d8]" />
                            Source edges
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <span className="inline-block h-2 w-2 rounded-full bg-amber-400" />
                            Boundary
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <span className="inline-block h-2 w-2 rounded-full bg-rose-500" />
                            Non-manifold
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <span className="inline-block h-2 w-2 rounded-full bg-[#eef4ff]" />
                            Source vertices
                          </span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {topologyLoading ? (
                <p className="mt-2 text-[11px] text-[#8c93a0]">
                  Inspecting verified source topology...
                </p>
              ) : topologyError ? (
                <div
                  role="alert"
                  className="mt-2 rounded-md border border-rose-400/35 bg-rose-500/10 p-2 text-[11px] text-rose-200"
                >
                  <p>{topologyError}</p>
                  <button
                    type="button"
                    onClick={() =>
                      void loadTopologySummary(selectedModelId, selectedAsset.assetId)
                    }
                    className="mt-1.5 rounded border border-rose-300/35 px-2 py-0.5 text-[10px] font-medium hover:bg-rose-400/15 cursor-pointer"
                  >
                    Retry inspection
                  </button>
                </div>
              ) : topologySummary ? (
                <div className="mt-2.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-[#cfd4de]">
                      Topology Summary (Read-Only)
                    </p>
                    <span className="font-mono text-[9px] text-[#8c93a0]">
                      v{topologySummary.topologySchemaVersion}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                    <div className="rounded bg-white/[0.03] px-2 py-1.5">
                      <span className="block text-[#8c93a0]">Source Vertices</span>
                      <span className="font-mono text-xs font-semibold text-[#eceef2]">
                        {topologySummary.counts.vertices.toLocaleString()}
                      </span>
                    </div>
                    <div className="rounded bg-white/[0.03] px-2 py-1.5">
                      <span className="block text-[#8c93a0]">Source Polygons</span>
                      <span className="font-mono text-xs font-semibold text-[#eceef2]">
                        {topologySummary.counts.faces.toLocaleString()}
                      </span>
                    </div>
                    <div className="rounded bg-white/[0.03] px-2 py-1.5">
                      <span className="block text-[#8c93a0]">Canonical Edges</span>
                      <span className="font-mono text-xs font-semibold text-[#eceef2]">
                        {topologySummary.counts.edges.toLocaleString()}
                      </span>
                    </div>
                    <div className="rounded bg-white/[0.03] px-2 py-1.5">
                      <span className="block text-[#8c93a0]">Derived Triangles</span>
                      <span className="font-mono text-xs font-semibold text-[#eceef2]">
                        {topologySummary.counts.triangles.toLocaleString()}
                      </span>
                    </div>
                  </div>

                  <dl className="space-y-1 text-[10px] text-[#b5bcc8]">
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#8c93a0]">Boundary edges</dt>
                      <dd className="font-mono">
                        {topologySummary.metrics.boundaryEdges.toLocaleString()}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#8c93a0]">Non-manifold edges</dt>
                      <dd className="font-mono">
                        {topologySummary.metrics.nonManifoldEdges.toLocaleString()}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#8c93a0]">Inconsistent winding edges</dt>
                      <dd className="font-mono">
                        {topologySummary.metrics.inconsistentWindingEdges.toLocaleString()}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#8c93a0]">Isolated vertices</dt>
                      <dd className="font-mono">
                        {topologySummary.metrics.isolatedVertices.toLocaleString()}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#8c93a0]">Connected components</dt>
                      <dd className="font-mono">
                        {topologySummary.metrics.connectedComponents.toLocaleString()} (
                        {topologySummary.metrics.surfaceConnectedComponents.toLocaleString()} surface)
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#8c93a0]">Degenerate polygons</dt>
                      <dd className="font-mono">
                        {topologySummary.metrics.degeneratePolygons.toLocaleString()}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#8c93a0]">Euler characteristic (V-E+F)</dt>
                      <dd className="font-mono">
                        {topologySummary.metrics.eulerCharacteristic}{' '}
                        <span className="text-[#8c93a0]">
                          ({topologySummary.metrics.eulerApplicable ? 'applicable' : 'caveat'})
                        </span>
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#8c93a0]">Topology schema / scope</dt>
                      <dd className="font-mono">
                        v{topologySummary.topologySchemaVersion} · {topologySummary.identityScope}
                      </dd>
                    </div>
                  </dl>

                  {/* Source vs Render Triangulation Caveat */}
                  <div className="rounded-md border border-sky-400/20 bg-sky-500/5 p-2 text-[10px] leading-relaxed text-[#b5bcc8]">
                    <div className="flex items-start gap-1.5">
                      <Info
                        className="mt-0.5 h-3 w-3 shrink-0 text-sky-300"
                        aria-hidden="true"
                      />
                      <p>
                        {topologySummary.triangulation?.identityNote ||
                          SOURCE_VS_RENDER_TOPOLOGY_NOTE}
                      </p>
                    </div>
                  </div>

                  {/* Categorized Topology Diagnostics (expandable; auto-expanded when errors/warnings exist) */}
                  <details
                    open={
                      topologySummary.diagnosticSummary.errorCount > 0 ||
                      topologySummary.diagnosticSummary.warningCount > 0
                    }
                    data-topology-diagnostics-disclosure="true"
                    className="rounded-md border border-white/10 bg-white/[0.02] p-2"
                  >
                    <summary className="cursor-pointer text-[10px] font-semibold uppercase tracking-wide text-[#9ca3af]">
                      Topology Diagnostics ({topologySummary.diagnosticSummary.errorCount} err ·{' '}
                      {topologySummary.diagnosticSummary.warningCount} warn ·{' '}
                      {topologySummary.diagnosticSummary.infoCount} info)
                    </summary>
                    <div className="mt-1.5 space-y-1.5">
                      {topologySummary.diagnostics.length === 0 ? (
                        <p className="text-[10px] text-emerald-300">
                          No topology warnings or errors reported.
                        </p>
                      ) : (
                        <div className="space-y-1 text-[10px]">
                          {groupedTopologyDiagnostics.errors.map((d, idx) => (
                            <div
                              key={`topo-err-${idx}`}
                              className="rounded border border-rose-400/25 bg-rose-500/10 px-2 py-1 text-rose-200"
                            >
                              <span className="font-mono font-semibold">[{d.code}]</span>{' '}
                              {d.message}
                            </div>
                          ))}
                          {groupedTopologyDiagnostics.warnings.map((d, idx) => (
                            <div
                              key={`topo-warn-${idx}`}
                              className="rounded border border-amber-400/25 bg-amber-500/10 px-2 py-1 text-amber-100"
                            >
                              <span className="font-mono font-semibold">[{d.code}]</span>{' '}
                              {d.message}
                            </div>
                          ))}
                          {groupedTopologyDiagnostics.info.map((d, idx) => (
                            <div
                              key={`topo-info-${idx}`}
                              className="rounded border border-white/10 bg-white/[0.03] px-2 py-1 text-[#cfd4de]"
                            >
                              <span className="font-mono font-semibold">[{d.code}]</span>{' '}
                              {d.message}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </details>
                </div>
              ) : null}

              {/* Session-Local Geometry Selection Controls, Summary & Legend (ANAT-303A / ANAT-303B / ANAT-303C) */}
              <div
                data-geometry-selection-summary="true"
                data-geometry-selection-active-kind={resolvedGeometrySelection.activeKind}
                className="mt-2.5 rounded-md border border-white/10 bg-white/[0.02] p-2.5 text-[10px]"
              >
                <div className="flex items-center justify-between gap-2">
                  <p className="font-semibold uppercase tracking-wide text-[#cfd4de]">
                    Geometry Selection
                  </p>
                  <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-[#9ca3af]">
                    Session-local
                  </span>
                </div>
                <dl className="mt-1.5 space-y-1 text-[#b5bcc8]">
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#8c93a0]">Active asset</dt>
                    <dd className="truncate font-mono text-[#eceef2]">
                      {selectedAsset.assetId} · v
                      {resolvedGeometrySelection.scope?.topologySchemaVersion ??
                        topologySummary?.topologySchemaVersion ??
                        '1.0'}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#8c93a0]">Active tool</dt>
                    <dd className="font-mono capitalize text-[#eceef2]">
                      {resolvedGeometrySelection.activeKind === 'vertex'
                        ? 'Vertices'
                        : resolvedGeometrySelection.activeKind === 'edge'
                          ? 'Edges'
                          : 'Faces'}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-[#8c93a0]">Selected elements</dt>
                    <dd className="font-mono text-[#eceef2]">
                      {selectionCounts.vertices} verts · {selectionCounts.edges} edges ·{' '}
                      {selectionCounts.faces} faces
                    </dd>
                  </div>
                  {selectionMatchesSelectedAsset && resolvedGeometrySelection.lastSelected && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-[#8c93a0]">Last picked</dt>
                      <dd
                        data-geometry-selection-last-id={
                          resolvedGeometrySelection.lastSelected.elementId
                        }
                        className="font-mono text-sky-200"
                      >
                        {resolvedGeometrySelection.lastSelected.elementId}
                      </dd>
                    </div>
                  )}
                </dl>

                {selectionOverlayBudget?.status === 'budget_exceeded' &&
                  selectionOverlayBudget.limitNotice && (
                    <div
                      role="status"
                      data-geometry-selection-limit-notice="true"
                      className="mt-2 rounded border border-amber-400/35 bg-amber-500/10 px-2 py-1.5 text-[10px] leading-snug text-amber-100"
                    >
                      {selectionOverlayBudget.limitNotice}
                    </div>
                  )}

                {/* Clear Active Kind & Clear All Selection Controls (never persists or marks draft dirty) */}
                <div
                  data-geometry-selection-controls="true"
                  className="mt-2 flex flex-wrap items-center gap-1.5"
                >
                  <button
                    type="button"
                    data-clear-active-selection-btn="true"
                    aria-label={`Clear selected ${
                      resolvedGeometrySelection.activeKind === 'vertex'
                        ? 'vertices'
                        : `${resolvedGeometrySelection.activeKind}s`
                    }`}
                    disabled={
                      !selectionMatchesSelectedAsset ||
                      selectionCounts.activeKindCount === 0 ||
                      !onClearActiveGeometrySelection
                    }
                    aria-disabled={
                      !selectionMatchesSelectedAsset ||
                      selectionCounts.activeKindCount === 0 ||
                      !onClearActiveGeometrySelection
                    }
                    onClick={() => onClearActiveGeometrySelection?.()}
                    className="rounded border border-white/15 bg-white/[0.04] px-2 py-1 text-[10px] font-medium text-[#dce0e8] hover:bg-white/[0.1] disabled:border-white/5 disabled:bg-white/[0.02] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                  >
                    Clear{' '}
                    {resolvedGeometrySelection.activeKind === 'vertex'
                      ? 'Vertices'
                      : resolvedGeometrySelection.activeKind === 'edge'
                        ? 'Edges'
                        : 'Faces'}
                  </button>
                  <button
                    type="button"
                    data-clear-all-selection-btn="true"
                    aria-label="Clear all geometry selections"
                    disabled={
                      !selectionMatchesSelectedAsset ||
                      selectionCounts.total === 0 ||
                      !onClearAllGeometrySelection
                    }
                    aria-disabled={
                      !selectionMatchesSelectedAsset ||
                      selectionCounts.total === 0 ||
                      !onClearAllGeometrySelection
                    }
                    onClick={() => onClearAllGeometrySelection?.()}
                    className="rounded border border-white/15 bg-white/[0.04] px-2 py-1 text-[10px] font-medium text-[#dce0e8] hover:bg-white/[0.1] disabled:border-white/5 disabled:bg-white/[0.02] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                  >
                    Clear All
                  </button>
                </div>

                {/* Modifier-Key Guidance & Visual Overlay Legend */}
                <p
                  data-geometry-selection-modifier-guide="true"
                  className="mt-1.5 text-[9px] leading-snug text-[#949aa6]"
                >
                  Click: replace · Shift+click: add · Ctrl/Cmd+click: toggle · Alt+click: remove · Empty click: clear active
                </p>

                <div
                  data-geometry-selection-legend="true"
                  className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-white/10 pt-1.5 text-[9px] text-[#9ca3af]"
                >
                  <span className="inline-flex items-center gap-1">
                    <span
                      className="inline-block h-2 w-2 rounded-full"
                      style={{ backgroundColor: GEOMETRY_SELECTION_OVERLAY_COLORS.activeVertex }}
                    />
                    Active selection
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span
                      className="inline-block h-2 w-2 rounded-full"
                      style={{ backgroundColor: GEOMETRY_SELECTION_OVERLAY_COLORS.activeEdge }}
                    />
                    Selected edges
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span
                      className="inline-block h-2 w-2 rounded-full"
                      style={{ backgroundColor: GEOMETRY_SELECTION_OVERLAY_COLORS.subtleVertex }}
                    />
                    Other selected kinds
                  </span>
                </div>

                <p
                  data-geometry-selection-status-note="true"
                  className="mt-1.5 text-[10px] leading-snug text-[#8c93a0]"
                >
                  {geometryPickingEnabled
                    ? `Interactive ${resolvedGeometrySelection.activeKind} picking and selection highlights active on imported preview (session-local).`
                    : geometryPickingReason || 'Geometry selection tools are not enabled yet.'}
                </p>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
