import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  FolderTree,
  Info,
  Lock,
  MoveRight,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
} from 'lucide-react';
import {
  SemanticRegionApiError,
  createSemanticRegion,
  deleteSemanticRegion,
  fetchSemanticRegions,
  reorderSemanticRegions,
  reparentSemanticRegion,
  updateSemanticRegion,
  type CreateSemanticRegionRequest,
  type DeleteSemanticRegionRequest,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
  type ReorderSemanticRegionsRequest,
  type ReparentSemanticRegionRequest,
  type SemanticRegionDiagnostic,
  type SemanticRegionDocumentResponse,
  type SemanticRegionMutationResponse,
  type SemanticRegionRecord,
  type UpdateSemanticRegionRequest,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  MAX_REGION_DESCRIPTION_LENGTH,
  MAX_REGION_ID_LENGTH,
  MAX_REGION_NAME_LENGTH,
  MAX_SEMANTIC_REGION_DEPTH,
  MAX_SEMANTIC_REGIONS,
  REGION_SELECTION_SEPARATION_NOTE,
  SEMANTIC_REGION_SCHEMA_VERSION,
  UNCERTAIN_MUTATION_OUTCOME_NOTE,
  buildSemanticRegionTree,
  buildSiblingReorderPayload,
  computeRegionDepth,
  createInitialCreateRegionForm,
  createSemanticRegionAsyncGuard,
  createSemanticRegionConflictState,
  createSemanticRegionSubmissionGuard,
  evaluateSemanticRegionDeletion,
  extractSemanticRegionDiagnostics,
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
  type CreateSemanticRegionFormValues,
  type SemanticRegionConflictState,
  type UpdateSemanticRegionFormValues,
} from './semanticRegions';

export interface SemanticRegionsPanelProps {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
  loading?: boolean;
  isActive?: boolean;
  initialDocument?: SemanticRegionDocumentResponse | null;
  initialSelectedRegionId?: string | null;
  onFetchRegions?: (
    modelId: string,
    signal?: AbortSignal
  ) => Promise<SemanticRegionDocumentResponse>;
  onCreateRegion?: (
    modelId: string,
    payload: CreateSemanticRegionRequest,
    signal?: AbortSignal
  ) => Promise<SemanticRegionMutationResponse>;
  onUpdateRegion?: (
    modelId: string,
    regionId: string,
    payload: UpdateSemanticRegionRequest,
    signal?: AbortSignal
  ) => Promise<SemanticRegionMutationResponse>;
  onReparentRegion?: (
    modelId: string,
    regionId: string,
    payload: ReparentSemanticRegionRequest,
    signal?: AbortSignal
  ) => Promise<SemanticRegionMutationResponse>;
  onReorderRegions?: (
    modelId: string,
    payload: ReorderSemanticRegionsRequest,
    signal?: AbortSignal
  ) => Promise<SemanticRegionMutationResponse>;
  onDeleteRegion?: (
    modelId: string,
    regionId: string,
    payload: DeleteSemanticRegionRequest,
    signal?: AbortSignal
  ) => Promise<SemanticRegionMutationResponse>;
  onMutationCommitted?: (
    modelId: string,
    response: SemanticRegionMutationResponse
  ) => Promise<void> | void;
  onReloadDraft?: (modelId: string) => Promise<ModelDetail | null>;
  onDirtyChange?: (isDirty: boolean) => void;
}

const ROOT_SELECT_VALUE = '__ROOT__';

export default function SemanticRegionsPanel({
  selectedModelId,
  summary = null,
  detail = null,
  catalogError = null,
  selectionError = null,
  loading = false,
  isActive = true,
  initialDocument = null,
  initialSelectedRegionId = null,
  onFetchRegions = fetchSemanticRegions,
  onCreateRegion = createSemanticRegion,
  onUpdateRegion = updateSemanticRegion,
  onReparentRegion = reparentSemanticRegion,
  onReorderRegions = reorderSemanticRegions,
  onDeleteRegion = deleteSemanticRegion,
  onMutationCommitted,
  onReloadDraft,
  onDirtyChange,
}: SemanticRegionsPanelProps) {
  const editable = isSemanticRegionsEditable({
    selectedModelId,
    summary,
    detail,
    catalogError,
    selectionError,
  });
  const readOnlyReason = getSemanticRegionsReadOnlyReason({
    selectedModelId,
    summary,
    detail,
    catalogError,
    selectionError,
  });

  const [documentData, setDocumentData] =
    useState<SemanticRegionDocumentResponse | null>(() =>
      initialDocument && initialDocument.modelId === selectedModelId
        ? initialDocument
        : null
    );
  const [regionsLoading, setRegionsLoading] = useState(false);
  const [regionsError, setRegionsError] = useState<string | null>(null);
  const [regionsDiagnostics, setRegionsDiagnostics] = useState<
    SemanticRegionDiagnostic[]
  >([]);

  const [selectedRegionId, setSelectedRegionId] = useState<string | null>(
    initialSelectedRegionId
  );
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());

  // Details editor form state (preserved across tab switches)
  const [editForm, setEditForm] = useState<UpdateSemanticRegionFormValues>({
    name: '',
    description: '',
  });
  const [editFieldErrors, setEditFieldErrors] = useState<Record<string, string>>({});

  // Create form state
  const [createMode, setCreateMode] = useState<'root' | 'child' | null>(null);
  const [createForm, setCreateForm] = useState<CreateSemanticRegionFormValues>(() =>
    createInitialCreateRegionForm([], null)
  );
  const [createFieldErrors, setCreateFieldErrors] = useState<Record<string, string>>(
    {}
  );

  // Reparent & Delete UI state
  const [reparentTarget, setReparentTarget] = useState<string>(ROOT_SELECT_VALUE);
  const [confirmDeleteRegionId, setConfirmDeleteRegionId] = useState<string | null>(
    null
  );

  // Operation / status / conflict state
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [uncertainOutcome, setUncertainOutcome] = useState(false);
  const [conflict, setConflict] = useState<SemanticRegionConflictState | null>(null);

  const fetchGuardRef = useRef(createSemanticRegionAsyncGuard());
  const submitGuardRef = useRef(createSemanticRegionSubmissionGuard());
  const lastFetchedKeyRef = useRef<string | null>(
    initialDocument && initialDocument.modelId === selectedModelId
      ? `${selectedModelId}|${initialDocument.modelRevision ?? ''}`
      : null
  );
  const isMountedRef = useRef(true);

  const authoritativeRevision =
    documentData?.modelRevision ??
    (detail && detail.modelId === selectedModelId ? detail.modelRevision : null) ??
    (summary && summary.modelId === selectedModelId ? summary.modelRevision : null) ??
    null;

  const regions: readonly SemanticRegionRecord[] = useMemo(
    () => documentData?.regions ?? [],
    [documentData]
  );

  const selectedRegion = useMemo(
    () =>
      selectedRegionId
        ? regions.find((r) => r.regionId === selectedRegionId) ?? null
        : null,
    [regions, selectedRegionId]
  );

  const treeRoots = useMemo(() => buildSemanticRegionTree(regions), [regions]);
  const visibleRows = useMemo(
    () => flattenVisibleRegionTree(treeRoots, collapsedIds),
    [treeRoots, collapsedIds]
  );

  const detailsValidation = useMemo(() => {
    if (!selectedRegion) {
      return { valid: true, fieldErrors: {}, error: null, isDirty: false };
    }
    return validateUpdateSemanticRegionForm(editForm, selectedRegion);
  }, [editForm, selectedRegion]);

  const createHasUnsavedInput =
    createMode !== null &&
    (createForm.regionId.length > 0 ||
      createForm.name.length > 0 ||
      createForm.description.length > 0);

  const isDirty = editable && (detailsValidation.isDirty || createHasUnsavedInput);

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      fetchGuardRef.current.invalidate();
    };
  }, []);

  // Reset local editor state strictly when switching models
  useEffect(() => {
    fetchGuardRef.current.invalidate();
    lastFetchedKeyRef.current =
      initialDocument && initialDocument.modelId === selectedModelId
        ? `${selectedModelId}|${initialDocument.modelRevision ?? ''}`
        : null;
    setDocumentData(
      initialDocument && initialDocument.modelId === selectedModelId
        ? initialDocument
        : null
    );
    setRegionsLoading(false);
    setRegionsError(null);
    setRegionsDiagnostics([]);
    setSelectedRegionId(initialSelectedRegionId);
    setCollapsedIds(new Set());
    setCreateMode(null);
    setCreateFieldErrors({});
    setEditFieldErrors({});
    setConfirmDeleteRegionId(null);
    setStatusMessage(null);
    setMutationError(null);
    setUncertainOutcome(false);
    setConflict(null);
    onDirtyChange?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedModelId]);

  // Sync details form & reparent target when switching selected region
  useEffect(() => {
    if (!selectedRegion) {
      setEditForm({ name: '', description: '' });
      setEditFieldErrors({});
      setReparentTarget(ROOT_SELECT_VALUE);
      setConfirmDeleteRegionId(null);
      return;
    }
    setEditForm({
      name: selectedRegion.name,
      description: selectedRegion.description,
    });
    setEditFieldErrors({});
    setReparentTarget(selectedRegion.parentRegionId ?? ROOT_SELECT_VALUE);
    setConfirmDeleteRegionId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRegion?.regionId]);

  const loadAuthoritativeRegions = useCallback(
    async (
      targetModelId: string,
      options?: { preserveLocalEdits?: boolean; expectedKey?: string }
    ): Promise<SemanticRegionDocumentResponse | null> => {
      const handle = fetchGuardRef.current.begin(targetModelId);
      setRegionsLoading(true);
      setRegionsError(null);
      setRegionsDiagnostics([]);
      try {
        const doc = await onFetchRegions(targetModelId, handle.signal);
        if (
          !isMountedRef.current ||
          handle.signal.aborted ||
          !fetchGuardRef.current.isCurrent(handle.seq, targetModelId)
        ) {
          return null;
        }
        setDocumentData(doc);
        lastFetchedKeyRef.current =
          options?.expectedKey ?? `${targetModelId}|${doc.modelRevision ?? ''}`;
        const nextSel = reconcileSelectedRegionId(selectedRegionId, doc.regions);
        setSelectedRegionId(nextSel);
        if (!options?.preserveLocalEdits && nextSel) {
          const rec = doc.regions.find((r) => r.regionId === nextSel);
          if (rec) {
            setEditForm({ name: rec.name, description: rec.description });
            setReparentTarget(rec.parentRegionId ?? ROOT_SELECT_VALUE);
          }
        }
        setRegionsLoading(false);
        return doc;
      } catch (err: unknown) {
        if (
          !isMountedRef.current ||
          handle.signal.aborted ||
          !fetchGuardRef.current.isCurrent(handle.seq, targetModelId)
        ) {
          return null;
        }
        const msg =
          err instanceof Error
            ? err.message
            : `Failed to load semantic regions for '${targetModelId}'.`;
        setRegionsError(msg);
        setRegionsDiagnostics(extractSemanticRegionDiagnostics(err));
        setRegionsLoading(false);
        return null;
      }
    },
    [onFetchRegions, selectedRegionId]
  );

  // Deferred fetch: only loads when Regions tab is active, committing cache key strictly on success.
  const externalRev =
    (detail && detail.modelId === selectedModelId ? detail.modelRevision : null) ??
    (summary && summary.modelId === selectedModelId ? summary.modelRevision : null) ??
    '';

  useEffect(() => {
    if (!selectedModelId) {
      fetchGuardRef.current.invalidate();
      return;
    }
    if (!isActive) {
      // Abort any in-flight read-only GET when hidden; never cancel in-flight mutations.
      fetchGuardRef.current.invalidate();
      return;
    }
    if (catalogError || selectionError) {
      return;
    }
    const fetchKey = `${selectedModelId}|${externalRev}`;
    if (lastFetchedKeyRef.current === fetchKey) {
      return;
    }
    void loadAuthoritativeRegions(selectedModelId, {
      preserveLocalEdits: isDirty,
      expectedKey: fetchKey,
    });
  }, [
    selectedModelId,
    externalRev,
    isActive,
    catalogError,
    selectionError,
    isDirty,
    loadAuthoritativeRegions,
  ]);

  const applyMutationSuccess = useCallback(
    async (
      targetModelId: string,
      response: SemanticRegionMutationResponse,
      options?: {
        selectRegionId?: string | null;
        message: string;
        syncFormFromRegion?: boolean;
      }
    ) => {
      const nextDoc: SemanticRegionDocumentResponse = {
        modelId: response.modelId,
        modelVersion: response.modelVersion,
        modelRevision: response.modelRevision,
        schemaVersion: response.schemaVersion,
        regions: response.regions,
        count: response.count,
      };
      setDocumentData(nextDoc);
      lastFetchedKeyRef.current = `${targetModelId}|${response.modelRevision}`;
      setConflict(null);
      setMutationError(null);
      setUncertainOutcome(false);
      setRegionsError(null);
      setRegionsDiagnostics([]);
      setStatusMessage(options?.message ?? 'Saved.');

      const resolvedSelection =
        options && options.selectRegionId !== undefined
          ? options.selectRegionId
          : reconcileSelectedRegionId(selectedRegionId, response.regions);
      setSelectedRegionId(resolvedSelection);

      if (options?.syncFormFromRegion && resolvedSelection) {
        const rec = response.regions.find((r) => r.regionId === resolvedSelection);
        if (rec) {
          setEditForm({ name: rec.name, description: rec.description });
          setReparentTarget(rec.parentRegionId ?? ROOT_SELECT_VALUE);
        }
      }

      if (!response.noOp && onMutationCommitted) {
        await onMutationCommitted(targetModelId, response);
      }
    },
    [onMutationCommitted, selectedRegionId]
  );

  const handleMutationError = useCallback((err: unknown, fallback: string) => {
    if (isSemanticRegionRevisionConflict(err)) {
      setConflict(createSemanticRegionConflictState(err));
      setMutationError(null);
      setUncertainOutcome(false);
      return;
    }
    if (err instanceof SemanticRegionApiError) {
      setMutationError(err.message);
      if (err.fieldErrors) {
        setEditFieldErrors(err.fieldErrors);
        setCreateFieldErrors(err.fieldErrors);
      }
      if (err.diagnostics) {
        setRegionsDiagnostics(err.diagnostics);
      }
      setUncertainOutcome(false);
      return;
    }
    // Network / abort / unexpected error during mutation -> uncertain outcome!
    setUncertainOutcome(true);
    setMutationError(
      err instanceof Error ? `${err.message} — ${UNCERTAIN_MUTATION_OUTCOME_NOTE}` : fallback
    );
  }, []);

  const handleReloadLatest = useCallback(async () => {
    if (!selectedModelId) return;
    setStatusMessage(null);
    setMutationError(null);
    setUncertainOutcome(false);
    try {
      const freshDetail = onReloadDraft ? await onReloadDraft(selectedModelId) : null;
      const expectedKey = `${selectedModelId}|${freshDetail?.modelRevision ?? ''}`;
      const doc = await loadAuthoritativeRegions(selectedModelId, {
        preserveLocalEdits: Boolean(conflict) || isDirty,
        expectedKey: freshDetail?.modelRevision ? expectedKey : undefined,
      });
      if (doc && conflict) {
        setConflict((prev) =>
          prev
            ? {
                ...prev,
                currentModelRevision: doc.modelRevision ?? prev.currentModelRevision,
                reloaded: true,
              }
            : null
        );
        setStatusMessage(
          'Reloaded latest draft revision. Review your unsaved edits and click Save/Retry explicitly.'
        );
      } else if (doc) {
        setStatusMessage('Reloaded latest semantic regions.');
      }
    } catch (err: unknown) {
      setMutationError(
        err instanceof Error ? err.message : 'Failed to reload latest draft state.'
      );
    }
  }, [conflict, isDirty, loadAuthoritativeRegions, onReloadDraft, selectedModelId]);

  const handleToggleExpand = useCallback((regionId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(regionId)) next.delete(regionId);
      else next.add(regionId);
      return next;
    });
  }, []);

  const handleTreeKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>, regionId: string) => {
      const action = resolveNextTreeRegionKey(visibleRows, regionId, e.key);
      if (!action) return;
      e.preventDefault();
      if (action.type === 'select') {
        setSelectedRegionId(action.regionId);
        if (typeof document !== 'undefined') {
          document.getElementById(`semantic-region-treeitem-${action.regionId}`)?.focus();
        }
      } else if (action.type === 'expand') {
        setCollapsedIds((prev) => {
          const next = new Set(prev);
          next.delete(action.regionId);
          return next;
        });
      } else if (action.type === 'collapse') {
        setCollapsedIds((prev) => {
          const next = new Set(prev);
          next.add(action.regionId);
          return next;
        });
      }
    },
    [visibleRows]
  );

  const handleOpenCreateForm = useCallback(
    (mode: 'root' | 'child') => {
      if (!editable) return;
      const parentId = mode === 'child' ? selectedRegionId : null;
      if (mode === 'child' && !parentId) return;
      setCreateMode(mode);
      setCreateForm(createInitialCreateRegionForm(regions, parentId));
      setCreateFieldErrors({});
      setMutationError(null);
      setStatusMessage(null);
    },
    [editable, regions, selectedRegionId]
  );

  const handleConfirmCreate = useCallback(async () => {
    if (!editable || !selectedModelId || !authoritativeRevision || !createMode) return;
    if (conflict && !conflict.reloaded) return;

    const validation = validateCreateSemanticRegionForm(createForm, regions);
    setCreateFieldErrors(validation.fieldErrors);
    if (!validation.valid || validation.parsedOrder === undefined) {
      setMutationError(validation.error);
      return;
    }

    if (!submitGuardRef.current.begin()) return;
    setBusy(true);
    setMutationError(null);
    setStatusMessage(null);
    try {
      const response = await onCreateRegion(selectedModelId, {
        expectedModelRevision: authoritativeRevision,
        regionId: createForm.regionId,
        name: createForm.name,
        description: createForm.description,
        parentRegionId: createForm.parentRegionId,
        order: validation.parsedOrder,
      });
      if (!isMountedRef.current) return;
      // Ensure parent node is expanded so newly created child is visible
      if (createForm.parentRegionId) {
        setCollapsedIds((prev) => {
          if (!prev.has(createForm.parentRegionId!)) return prev;
          const next = new Set(prev);
          next.delete(createForm.parentRegionId!);
          return next;
        });
      }
      setCreateMode(null);
      setCreateFieldErrors({});
      await applyMutationSuccess(selectedModelId, response, {
        selectRegionId: response.region?.regionId ?? createForm.regionId,
        message: `Created region "${createForm.name}" (${createForm.regionId}).`,
        syncFormFromRegion: true,
      });
    } catch (err: unknown) {
      if (isMountedRef.current) {
        handleMutationError(err, 'Failed to create semantic region.');
      }
    } finally {
      submitGuardRef.current.end();
      if (isMountedRef.current) setBusy(false);
    }
  }, [
    applyMutationSuccess,
    authoritativeRevision,
    conflict,
    createForm,
    createMode,
    editable,
    handleMutationError,
    onCreateRegion,
    regions,
    selectedModelId,
  ]);

  const handleSaveDetails = useCallback(async () => {
    if (!editable || !selectedModelId || !selectedRegion || !authoritativeRevision) {
      return;
    }
    if (conflict && !conflict.reloaded) return;

    const validation = validateUpdateSemanticRegionForm(editForm, selectedRegion);
    setEditFieldErrors(validation.fieldErrors);
    if (!validation.valid) {
      setMutationError(validation.error);
      return;
    }
    if (!validation.isDirty) {
      setStatusMessage('No changes to save.');
      return;
    }

    if (!submitGuardRef.current.begin()) return;
    setBusy(true);
    setMutationError(null);
    setStatusMessage(null);
    try {
      const response = await onUpdateRegion(selectedModelId, selectedRegion.regionId, {
        expectedModelRevision: authoritativeRevision,
        name: editForm.name,
        description: editForm.description,
      });
      if (!isMountedRef.current) return;
      setEditFieldErrors({});
      await applyMutationSuccess(selectedModelId, response, {
        selectRegionId: selectedRegion.regionId,
        message: response.noOp
          ? 'No changes detected (no snapshot created).'
          : `Saved metadata for "${editForm.name}" (${selectedRegion.regionId}).`,
        syncFormFromRegion: true,
      });
    } catch (err: unknown) {
      if (isMountedRef.current) {
        handleMutationError(err, 'Failed to save region metadata.');
      }
    } finally {
      submitGuardRef.current.end();
      if (isMountedRef.current) setBusy(false);
    }
  }, [
    applyMutationSuccess,
    authoritativeRevision,
    conflict,
    editForm,
    editable,
    handleMutationError,
    onUpdateRegion,
    selectedModelId,
    selectedRegion,
  ]);

  const handleDiscardDetails = useCallback(() => {
    if (!selectedRegion) return;
    setEditForm({
      name: selectedRegion.name,
      description: selectedRegion.description,
    });
    setEditFieldErrors({});
    setMutationError(null);
    setStatusMessage('Discarded unsaved metadata changes.');
  }, [selectedRegion]);

  const handleReparent = useCallback(async () => {
    if (!editable || !selectedModelId || !selectedRegion || !authoritativeRevision) {
      return;
    }
    if (conflict && !conflict.reloaded) return;

    const targetParentId =
      reparentTarget === ROOT_SELECT_VALUE ? null : reparentTarget;
    const check = validateReparentDestination(
      regions,
      selectedRegion.regionId,
      targetParentId
    );
    if (!check.valid) {
      setMutationError(check.error);
      return;
    }
    if (check.isNoOp) {
      setStatusMessage('Region is already under the selected parent.');
      return;
    }

    if (!submitGuardRef.current.begin()) return;
    setBusy(true);
    setMutationError(null);
    setStatusMessage(null);
    try {
      const response = await onReparentRegion(selectedModelId, selectedRegion.regionId, {
        expectedModelRevision: authoritativeRevision,
        parentRegionId: targetParentId,
      });
      if (!isMountedRef.current) return;
      if (targetParentId) {
        setCollapsedIds((prev) => {
          if (!prev.has(targetParentId)) return prev;
          const next = new Set(prev);
          next.delete(targetParentId);
          return next;
        });
      }
      await applyMutationSuccess(selectedModelId, response, {
        selectRegionId: selectedRegion.regionId,
        message: response.noOp
          ? 'Region parent unchanged.'
          : `Moved "${selectedRegion.name}" to ${targetParentId ?? 'Root'}.`,
        syncFormFromRegion: !detailsValidation.isDirty,
      });
    } catch (err: unknown) {
      if (isMountedRef.current) {
        handleMutationError(err, 'Failed to reparent semantic region.');
      }
    } finally {
      submitGuardRef.current.end();
      if (isMountedRef.current) setBusy(false);
    }
  }, [
    applyMutationSuccess,
    authoritativeRevision,
    conflict,
    detailsValidation.isDirty,
    editable,
    handleMutationError,
    onReparentRegion,
    regions,
    reparentTarget,
    selectedModelId,
    selectedRegion,
  ]);

  const handleReorder = useCallback(
    async (direction: 'up' | 'down') => {
      if (!editable || !selectedModelId || !selectedRegion || !authoritativeRevision) {
        return;
      }
      if (conflict && !conflict.reloaded) return;

      const payload = buildSiblingReorderPayload(
        regions,
        selectedRegion.regionId,
        direction,
        authoritativeRevision
      );
      if (!payload) return;

      if (!submitGuardRef.current.begin()) return;
      setBusy(true);
      setMutationError(null);
      setStatusMessage(null);
      try {
        const response = await onReorderRegions(selectedModelId, payload);
        if (!isMountedRef.current) return;
        await applyMutationSuccess(selectedModelId, response, {
          selectRegionId: selectedRegion.regionId,
          message: `Reordered "${selectedRegion.name}" ${direction}.`,
          syncFormFromRegion: !detailsValidation.isDirty,
        });
      } catch (err: unknown) {
        if (isMountedRef.current) {
          handleMutationError(err, 'Failed to reorder sibling regions.');
        }
      } finally {
        submitGuardRef.current.end();
        if (isMountedRef.current) setBusy(false);
      }
    },
    [
      applyMutationSuccess,
      authoritativeRevision,
      conflict,
      detailsValidation.isDirty,
      editable,
      handleMutationError,
      onReorderRegions,
      regions,
      selectedModelId,
      selectedRegion,
    ]
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!editable || !selectedModelId || !selectedRegion || !authoritativeRevision) {
      return;
    }
    if (confirmDeleteRegionId !== selectedRegion.regionId) return;
    if (conflict && !conflict.reloaded) return;

    const delCheck = evaluateSemanticRegionDeletion(regions, selectedRegion.regionId);
    if (!delCheck.deletable) {
      setMutationError(delCheck.reason);
      return;
    }

    if (!submitGuardRef.current.begin()) return;
    setBusy(true);
    setMutationError(null);
    setStatusMessage(null);
    try {
      const targetId = selectedRegion.regionId;
      const targetName = selectedRegion.name;
      const response = await onDeleteRegion(selectedModelId, targetId, {
        expectedModelRevision: authoritativeRevision,
      });
      if (!isMountedRef.current) return;
      setConfirmDeleteRegionId(null);
      await applyMutationSuccess(selectedModelId, response, {
        selectRegionId: null,
        message: `Deleted leaf region "${targetName}" (${targetId}).`,
        syncFormFromRegion: false,
      });
    } catch (err: unknown) {
      if (isMountedRef.current) {
        handleMutationError(err, 'Failed to delete semantic region.');
      }
    } finally {
      submitGuardRef.current.end();
      if (isMountedRef.current) setBusy(false);
    }
  }, [
    applyMutationSuccess,
    authoritativeRevision,
    confirmDeleteRegionId,
    conflict,
    editable,
    handleMutationError,
    onDeleteRegion,
    regions,
    selectedModelId,
    selectedRegion,
  ]);

  const siblingReorderState = useMemo(
    () =>
      selectedRegion
        ? getSiblingReorderState(regions, selectedRegion.regionId)
        : null,
    [regions, selectedRegion]
  );

  const reparentDestinations = useMemo(
    () =>
      selectedRegion
        ? getValidReparentDestinations(regions, selectedRegion.regionId)
        : null,
    [regions, selectedRegion]
  );

  const deletionEvaluation = useMemo(
    () =>
      selectedRegion
        ? evaluateSemanticRegionDeletion(regions, selectedRegion.regionId)
        : null,
    [regions, selectedRegion]
  );

  const selectedDepth = useMemo(
    () =>
      selectedRegion ? computeRegionDepth(regions, selectedRegion.regionId) : 0,
    [regions, selectedRegion]
  );

  const canCreateChild =
    editable &&
    selectedRegion !== null &&
    regions.length < MAX_SEMANTIC_REGIONS &&
    selectedDepth + 1 < MAX_SEMANTIC_REGION_DEPTH;

  const parentRecord = useMemo(
    () =>
      selectedRegion && selectedRegion.parentRegionId
        ? regions.find((r) => r.regionId === selectedRegion.parentRegionId) ?? null
        : null,
    [regions, selectedRegion]
  );

  const statusPill = useMemo(() => {
    if (!editable) return { label: 'Read-only', cls: 'border-white/15 bg-white/[0.05] text-[#949aa6]' };
    if (busy) return { label: 'Saving', cls: 'border-sky-400/40 bg-sky-500/15 text-sky-200' };
    if (conflict) return { label: 'Conflict', cls: 'border-amber-400/45 bg-amber-500/15 text-amber-200' };
    if (mutationError || regionsError) {
      return { label: 'Error', cls: 'border-red-400/45 bg-red-500/15 text-red-200' };
    }
    if (isDirty) return { label: 'Unsaved', cls: 'border-amber-400/40 bg-amber-500/15 text-amber-200' };
    return { label: 'Saved', cls: 'border-emerald-400/35 bg-emerald-500/12 text-emerald-200' };
  }, [busy, conflict, editable, isDirty, mutationError, regionsError]);

  if (!selectedModelId) {
    return (
      <section
        id="developer-semantic-regions-panel"
        data-semantic-regions-panel="true"
        aria-label="Semantic Regions"
        className="rounded-xl border border-white/10 bg-white/[0.02] p-4 text-xs text-[#8c93a0]"
      >
        Select a model or editable draft to view its semantic region hierarchy.
      </section>
    );
  }

  return (
    <section
      id="developer-semantic-regions-panel"
      data-semantic-regions-panel="true"
      aria-label="Semantic Regions"
      aria-busy={busy || regionsLoading}
      className="space-y-3"
    >
      {/* Header & Status */}
      <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <FolderTree className="h-4 w-4 text-[#d98a5c]" aria-hidden="true" />
            <h3 className="text-xs font-semibold text-[#eceef2]">
              Semantic Region Hierarchy
            </h3>
            <span
              data-region-status-pill="true"
              className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusPill.cls}`}
            >
              {statusPill.label}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[10px] text-[#8c93a0]">
              {regions.length}/{MAX_SEMANTIC_REGIONS} · v
              {documentData?.schemaVersion ?? SEMANTIC_REGION_SCHEMA_VERSION}
            </span>
            <button
              type="button"
              disabled={busy || regionsLoading || loading}
              onClick={() => void handleReloadLatest()}
              className="inline-flex items-center gap-1 rounded-md border border-white/12 bg-white/[0.04] px-2 py-1 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.09] disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              <span>Reload</span>
            </button>
          </div>
        </div>

        <p className="mt-2 flex items-start gap-1.5 text-[11px] leading-snug text-[#8c93a0]">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-300/80" aria-hidden="true" />
          <span>{REGION_SELECTION_SEPARATION_NOTE}</span>
        </p>

        {/* Read-only notice for packaged / published / deprecated / broken models */}
        {!editable && readOnlyReason && (
          <div
            role="status"
            data-regions-readonly-banner="true"
            className="mt-2.5 flex items-start gap-2 rounded-lg border border-white/12 bg-[#14161a]/75 p-2.5 text-[11px] text-[#b4bac6]"
          >
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#8c93a0]" aria-hidden="true" />
            <span>{readOnlyReason}</span>
          </div>
        )}

        {/* Sanitized catalog/load diagnostics */}
        {(regionsError || catalogError) && (
          <div
            role="alert"
            data-regions-error-banner="true"
            className="mt-2.5 rounded-lg border border-red-400/35 bg-red-500/10 p-2.5 text-[11px] text-red-100"
          >
            <p className="font-semibold text-red-200">
              {regionsError || catalogError?.error || 'Unable to load semantic regions.'}
            </p>
            {regionsDiagnostics.length > 0 && (
              <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-[10px] text-red-200/90">
                {regionsDiagnostics.map((d, idx) => (
                  <li key={`${d.code}-${d.path}-${idx}`}>
                    <span className="font-mono">[{d.code}]</span>{' '}
                    {d.path ? <span className="font-mono">{d.path}: </span> : null}
                    {d.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* HTTP 409 revision_conflict banner preserving unsaved edits */}
        {conflict && (
          <div
            role="alert"
            data-regions-conflict-banner="true"
            className="mt-2.5 rounded-lg border border-amber-400/45 bg-amber-500/12 p-2.5 text-[11px] text-amber-100"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-amber-200">
                  Draft revision conflict (409)
                </p>
                <p className="mt-0.5 text-amber-100/90">{conflict.message}</p>
                {conflict.currentModelRevision && (
                  <p className="mt-1 truncate font-mono text-[10px] text-amber-200/90">
                    Server revision: {conflict.currentModelRevision}
                  </p>
                )}
                <p className="mt-1 text-[10px] text-amber-100/80">
                  {conflict.reloaded
                    ? 'Latest revision loaded. Your local edits were preserved — click Save or Create explicitly to retry.'
                    : 'Your unsaved local edits have been preserved. Click Reload Latest before retrying.'}
                </p>
              </div>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleReloadLatest()}
                className="rounded-md bg-amber-400/90 px-2.5 py-1 text-[11px] font-semibold text-[#141518] hover:bg-amber-300 cursor-pointer disabled:opacity-50"
              >
                Reload Latest
              </button>
            </div>
          </div>
        )}

        {/* Operation error or status feedback */}
        {mutationError && (
          <div
            role="alert"
            data-regions-mutation-error="true"
            className="mt-2.5 rounded-lg border border-red-400/40 bg-red-500/12 p-2.5 text-[11px] text-red-100"
          >
            <p>{mutationError}</p>
            {uncertainOutcome && (
              <button
                type="button"
                onClick={() => void handleReloadLatest()}
                className="mt-2 rounded-md border border-red-300/40 bg-red-400/15 px-2.5 py-1 text-[10px] font-semibold text-red-100 hover:bg-red-400/25 cursor-pointer"
              >
                Reload Latest State
              </button>
            )}
          </div>
        )}

        {statusMessage && !mutationError && (
          <div
            role="status"
            data-regions-status-message="true"
            className="mt-2 rounded-lg border border-emerald-400/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200"
          >
            {statusMessage}
          </div>
        )}
      </div>

      {/* Create Action Bar (editable drafts only) */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-create-root-region-btn="true"
          disabled={!editable || busy || regions.length >= MAX_SEMANTIC_REGIONS}
          onClick={() => handleOpenCreateForm('root')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[#d98a5c]/45 bg-[#d98a5c]/15 px-2.5 py-1.5 text-[11px] font-medium text-[#f1c4a8] hover:bg-[#d98a5c]/25 disabled:border-white/10 disabled:bg-white/[0.03] disabled:text-[#6f7682] cursor-pointer disabled:cursor-not-allowed"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Create Root Region</span>
        </button>
        <button
          type="button"
          data-create-child-region-btn="true"
          disabled={!canCreateChild || busy}
          title={
            !editable
              ? 'Editable draft required'
              : !selectedRegion
                ? 'Select a parent region in the tree first'
                : selectedDepth + 1 >= MAX_SEMANTIC_REGION_DEPTH
                  ? `Maximum hierarchy depth (${MAX_SEMANTIC_REGION_DEPTH} levels) reached`
                  : `Create child under ${selectedRegion.regionId}`
          }
          onClick={() => handleOpenCreateForm('child')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/[0.05] px-2.5 py-1.5 text-[11px] font-medium text-[#dce0e8] hover:bg-white/[0.1] disabled:border-white/10 disabled:bg-white/[0.02] disabled:text-[#6f7682] cursor-pointer disabled:cursor-not-allowed"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Create Child Region</span>
        </button>
      </div>

      {/* Inline Create Region Form (only persists on explicit Create confirmation) */}
      {createMode !== null && editable && (
        <div
          data-create-region-form="true"
          className="space-y-2.5 rounded-xl border border-[#d98a5c]/40 bg-[#14161a]/90 p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-[#f1c4a8]">
              {createMode === 'root'
                ? 'New Root Semantic Region'
                : `New Child Region under "${createForm.parentRegionId}"`}
            </h4>
            <button
              type="button"
              onClick={() => {
                setCreateMode(null);
                setCreateFieldErrors({});
                setMutationError(null);
              }}
              className="text-[11px] text-[#8c93a0] hover:text-[#eceef2] cursor-pointer"
            >
              Cancel
            </button>
          </div>

          <div>
            <label
              htmlFor="create-region-id-input"
              className="block text-[11px] font-medium text-[#cfd4de]"
            >
              Region ID (immutable)
            </label>
            <input
              id="create-region-id-input"
              type="text"
              value={createForm.regionId}
              maxLength={MAX_REGION_ID_LENGTH}
              placeholder="e.g. region_right_hand"
              onChange={(e) => {
                const val = e.target.value;
                setCreateForm((prev) => ({ ...prev, regionId: val }));
                setCreateFieldErrors((prev) => {
                  const copy = { ...prev };
                  delete copy.regionId;
                  return copy;
                });
              }}
              className="mt-1 w-full rounded-md border border-white/15 bg-[#0f1115] px-2.5 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
            />
            {createFieldErrors.regionId && (
              <p className="mt-1 text-[10px] text-red-300" role="alert">
                {createFieldErrors.regionId}
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="create-region-name-input"
              className="block text-[11px] font-medium text-[#cfd4de]"
            >
              Display Name
            </label>
            <input
              id="create-region-name-input"
              type="text"
              value={createForm.name}
              maxLength={MAX_REGION_NAME_LENGTH}
              placeholder="e.g. Right Hand"
              onChange={(e) => {
                const val = e.target.value;
                setCreateForm((prev) => ({ ...prev, name: val }));
                setCreateFieldErrors((prev) => {
                  const copy = { ...prev };
                  delete copy.name;
                  return copy;
                });
              }}
              className="mt-1 w-full rounded-md border border-white/15 bg-[#0f1115] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
            />
            {createFieldErrors.name && (
              <p className="mt-1 text-[10px] text-red-300" role="alert">
                {createFieldErrors.name}
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="create-region-desc-input"
              className="block text-[11px] font-medium text-[#cfd4de]"
            >
              Description (optional)
            </label>
            <textarea
              id="create-region-desc-input"
              rows={2}
              value={createForm.description}
              maxLength={MAX_REGION_DESCRIPTION_LENGTH}
              placeholder="Conceptual anatomical or structural notes"
              onChange={(e) => {
                const val = e.target.value;
                setCreateForm((prev) => ({ ...prev, description: val }));
                setCreateFieldErrors((prev) => {
                  const copy = { ...prev };
                  delete copy.description;
                  return copy;
                });
              }}
              className="mt-1 w-full rounded-md border border-white/15 bg-[#0f1115] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
            />
            {createFieldErrors.description && (
              <p className="mt-1 text-[10px] text-red-300" role="alert">
                {createFieldErrors.description}
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <span className="block text-[11px] font-medium text-[#cfd4de]">
                Parent Region
              </span>
              <p className="mt-1 truncate rounded-md border border-white/10 bg-white/[0.03] px-2.5 py-1.5 font-mono text-[11px] text-[#9aa1ae]">
                {createForm.parentRegionId ?? 'null (Root)'}
              </p>
              {createFieldErrors.parentRegionId && (
                <p className="mt-1 text-[10px] text-red-300" role="alert">
                  {createFieldErrors.parentRegionId}
                </p>
              )}
            </div>
            <div>
              <label
                htmlFor="create-region-order-input"
                className="block text-[11px] font-medium text-[#cfd4de]"
              >
                Sibling Order
              </label>
              <input
                id="create-region-order-input"
                type="number"
                min={0}
                step={1}
                value={createForm.order}
                onChange={(e) => {
                  const val = e.target.value;
                  setCreateForm((prev) => ({ ...prev, order: val }));
                  setCreateFieldErrors((prev) => {
                    const copy = { ...prev };
                    delete copy.order;
                    return copy;
                  });
                }}
                className="mt-1 w-full rounded-md border border-white/15 bg-[#0f1115] px-2.5 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
              />
              {createFieldErrors.order && (
                <p className="mt-1 text-[10px] text-red-300" role="alert">
                  {createFieldErrors.order}
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              data-confirm-create-region-btn="true"
              disabled={busy || Boolean(conflict && !conflict.reloaded)}
              onClick={() => void handleConfirmCreate()}
              className="rounded-md bg-[#d98a5c] px-3 py-1.5 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              {busy ? 'Creating...' : 'Create Region'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setCreateMode(null);
                setCreateFieldErrors({});
                setMutationError(null);
              }}
              className="rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.09] cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Responsive Split: Hierarchy Tree + Selected Region Details */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {/* Region Hierarchy Tree */}
        <div className="rounded-xl border border-white/10 bg-[#14161a]/70 p-2.5">
          <div className="mb-2 flex items-center justify-between border-b border-white/10 pb-1.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[#949aa6]">
              Hierarchy Tree
            </span>
            <span className="font-mono text-[10px] text-[#7c8390]">
              max depth {MAX_SEMANTIC_REGION_DEPTH}
            </span>
          </div>

          {regionsLoading && regions.length === 0 ? (
            <p className="py-4 text-center text-xs text-[#8c93a0]">
              Loading semantic regions...
            </p>
          ) : visibleRows.length === 0 ? (
            <div
              data-regions-empty-state="true"
              className="rounded-lg border border-dashed border-white/12 px-3 py-5 text-center text-xs text-[#8c93a0]"
            >
              No semantic regions defined yet.
              {editable && (
                <p className="mt-1 text-[11px] text-[#6f7682]">
                  Use &ldquo;Create Root Region&rdquo; to start a hierarchy.
                </p>
              )}
            </div>
          ) : (
            <div
              role="tree"
              aria-label="Semantic region hierarchy"
              className="space-y-0.5"
            >
              {visibleRows.map(({ node, isExpanded }) => {
                const rec = node.record;
                const isSelected = selectedRegionId === rec.regionId;
                return (
                  <div
                    key={rec.regionId}
                    id={`semantic-region-treeitem-${rec.regionId}`}
                    role="treeitem"
                    aria-level={node.depth + 1}
                    aria-selected={isSelected}
                    aria-expanded={node.hasChildren ? isExpanded : undefined}
                    tabIndex={
                      isSelected ||
                      (!selectedRegionId && visibleRows[0]?.node.record.regionId === rec.regionId)
                        ? 0
                        : -1
                    }
                    data-region-tree-item={rec.regionId}
                    data-region-depth={node.depth}
                    onClick={() => setSelectedRegionId(rec.regionId)}
                    onKeyDown={(e) => handleTreeKeyDown(e, rec.regionId)}
                    style={{ paddingLeft: `${node.depth * 14 + 6}px` }}
                    className={`flex items-center justify-between gap-1.5 rounded-lg border py-1.5 pr-2 text-left text-xs transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[#d98a5c] ${
                      isSelected
                        ? 'border-[#d98a5c]/55 bg-[#d98a5c]/16 text-[#f5d5c0]'
                        : 'border-transparent text-[#cfd4de] hover:bg-white/[0.05]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-1">
                      {node.hasChildren ? (
                        <button
                          type="button"
                          aria-label={
                            isExpanded
                              ? `Collapse ${rec.name}`
                              : `Expand ${rec.name}`
                          }
                          data-region-toggle={rec.regionId}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleExpand(rec.regionId);
                          }}
                          className="rounded p-0.5 text-[#9aa1ae] hover:bg-white/10 hover:text-[#eceef2] cursor-pointer"
                        >
                          {isExpanded ? (
                            <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </button>
                      ) : (
                        <span className="inline-block w-4 shrink-0" aria-hidden="true" />
                      )}
                      <div className="min-w-0">
                        <p className="truncate font-medium leading-tight">{rec.name}</p>
                        <p className="truncate font-mono text-[10px] text-[#8c93a0]">
                          {rec.regionId}
                        </p>
                      </div>
                    </div>
                    <span
                      title={`${node.childCount} direct child${node.childCount === 1 ? '' : 'ren'}`}
                      className="shrink-0 rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-[#9aa1ae]"
                    >
                      {node.childCount}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Selected Region Details Editor */}
        <div
          data-region-details-panel="true"
          className="rounded-xl border border-white/10 bg-white/[0.02] p-3"
        >
          {!selectedRegion ? (
            <p className="py-6 text-center text-xs text-[#8c93a0]">
              Select a region from the hierarchy tree to inspect or edit its details.
            </p>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2">
                <div className="min-w-0">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-[#949aa6]">
                    Region Details
                  </span>
                  <p
                    data-region-immutable-id="true"
                    className="mt-0.5 truncate font-mono text-xs text-[#f1c4a8]"
                  >
                    {selectedRegion.regionId}
                  </p>
                </div>
                <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-[#9aa1ae]">
                  ID Immutable
                </span>
              </div>

              {/* Structural metadata summary */}
              <dl className="grid grid-cols-3 gap-2 rounded-lg border border-white/8 bg-[#14161a]/70 p-2 text-[10px]">
                <div className="min-w-0">
                  <dt className="text-[#7c8390]">Parent</dt>
                  <dd className="truncate font-mono text-[#cfd4de]">
                    {parentRecord
                      ? `${parentRecord.name} (${parentRecord.regionId})`
                      : 'Root'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[#7c8390]">Order</dt>
                  <dd className="font-mono text-[#cfd4de]">{selectedRegion.order}</dd>
                </div>
                <div>
                  <dt className="text-[#7c8390]">Children</dt>
                  <dd className="font-mono text-[#cfd4de]">
                    {deletionEvaluation?.childRegionIds.length ?? 0}
                  </dd>
                </div>
              </dl>

              {/* Editable Metadata (name & description only) */}
              <div className="space-y-2">
                <div>
                  <label
                    htmlFor="edit-region-name-input"
                    className="block text-[11px] font-medium text-[#cfd4de]"
                  >
                    Name
                  </label>
                  <input
                    id="edit-region-name-input"
                    type="text"
                    disabled={!editable || busy}
                    value={editForm.name}
                    maxLength={MAX_REGION_NAME_LENGTH}
                    onChange={(e) => {
                      setEditForm((prev) => ({ ...prev, name: e.target.value }));
                      setEditFieldErrors((prev) => {
                        const copy = { ...prev };
                        delete copy.name;
                        return copy;
                      });
                    }}
                    className="mt-1 w-full rounded-md border border-white/15 bg-[#0f1115] px-2.5 py-1.5 text-xs text-[#eceef2] disabled:opacity-60 focus:border-[#d98a5c] focus:outline-none"
                  />
                  {editFieldErrors.name && (
                    <p className="mt-1 text-[10px] text-red-300" role="alert">
                      {editFieldErrors.name}
                    </p>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="edit-region-desc-input"
                    className="block text-[11px] font-medium text-[#cfd4de]"
                  >
                    Description
                  </label>
                  <textarea
                    id="edit-region-desc-input"
                    rows={2}
                    disabled={!editable || busy}
                    value={editForm.description}
                    maxLength={MAX_REGION_DESCRIPTION_LENGTH}
                    onChange={(e) => {
                      setEditForm((prev) => ({ ...prev, description: e.target.value }));
                      setEditFieldErrors((prev) => {
                        const copy = { ...prev };
                        delete copy.description;
                        return copy;
                      });
                    }}
                    className="mt-1 w-full rounded-md border border-white/15 bg-[#0f1115] px-2.5 py-1.5 text-xs text-[#eceef2] disabled:opacity-60 focus:border-[#d98a5c] focus:outline-none"
                  />
                  {editFieldErrors.description && (
                    <p className="mt-1 text-[10px] text-red-300" role="alert">
                      {editFieldErrors.description}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-save-region-btn="true"
                    disabled={
                      !editable ||
                      busy ||
                      !detailsValidation.isDirty ||
                      Boolean(conflict && !conflict.reloaded)
                    }
                    onClick={() => void handleSaveDetails()}
                    className="inline-flex items-center gap-1 rounded-md bg-[#d98a5c] px-2.5 py-1 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <Save className="h-3 w-3" aria-hidden="true" />
                    <span>{busy ? 'Saving...' : 'Save'}</span>
                  </button>
                  <button
                    type="button"
                    data-discard-region-btn="true"
                    disabled={!editable || busy || !detailsValidation.isDirty}
                    onClick={handleDiscardDetails}
                    className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.1] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    <span>Discard</span>
                  </button>
                </div>
              </div>

              {/* Sibling Reorder (Move Up / Move Down) */}
              <div className="border-t border-white/10 pt-2.5">
                <span className="block text-[10px] font-semibold uppercase tracking-wider text-[#949aa6]">
                  Sibling Order
                </span>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-move-region-up-btn="true"
                    disabled={
                      !editable ||
                      busy ||
                      !siblingReorderState?.canMoveUp ||
                      Boolean(conflict && !conflict.reloaded)
                    }
                    onClick={() => void handleReorder('up')}
                    className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.1] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <ArrowUp className="h-3 w-3" aria-hidden="true" />
                    <span>Move Up</span>
                  </button>
                  <button
                    type="button"
                    data-move-region-down-btn="true"
                    disabled={
                      !editable ||
                      busy ||
                      !siblingReorderState?.canMoveDown ||
                      Boolean(conflict && !conflict.reloaded)
                    }
                    onClick={() => void handleReorder('down')}
                    className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.1] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <ArrowDown className="h-3 w-3" aria-hidden="true" />
                    <span>Move Down</span>
                  </button>
                </div>
              </div>

              {/* Safe Reparent (Move Region) */}
              <div className="border-t border-white/10 pt-2.5">
                <label
                  htmlFor="reparent-region-select"
                  className="block text-[10px] font-semibold uppercase tracking-wider text-[#949aa6]"
                >
                  Move Region (Reparent)
                </label>
                <p className="mt-1 text-[10px] text-[#8c93a0]">
                  Current parent:{' '}
                  <span className="font-mono text-[#cfd4de]">
                    {selectedRegion.parentRegionId ?? 'Root'}
                  </span>
                  {' → '}New parent:{' '}
                  <span className="font-mono text-[#cfd4de]">
                    {reparentTarget === ROOT_SELECT_VALUE ? 'Root' : reparentTarget}
                  </span>
                </p>
                <p className="mt-0.5 text-[10px] text-[#7c8390]">
                  Moving this region moves all of its descendants with it while preserving every regionId.
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                  <select
                    id="reparent-region-select"
                    disabled={!editable || busy}
                    value={reparentTarget}
                    onChange={(e) => setReparentTarget(e.target.value)}
                    className="min-w-0 flex-1 rounded-md border border-white/15 bg-[#0f1115] px-2 py-1 text-xs text-[#eceef2] disabled:opacity-60 focus:border-[#d98a5c] focus:outline-none"
                  >
                    {(reparentDestinations?.options ?? []).map((opt) => (
                      <option
                        key={opt.parentRegionId ?? ROOT_SELECT_VALUE}
                        value={opt.parentRegionId ?? ROOT_SELECT_VALUE}
                      >
                        {opt.label}
                        {opt.isCurrentParent ? ' (current)' : ''}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    data-reparent-region-btn="true"
                    disabled={
                      !editable ||
                      busy ||
                      (reparentTarget === ROOT_SELECT_VALUE ? null : reparentTarget) ===
                        selectedRegion.parentRegionId ||
                      Boolean(conflict && !conflict.reloaded)
                    }
                    onClick={() => void handleReparent()}
                    className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-white/[0.06] px-2.5 py-1 text-[11px] font-medium text-[#eceef2] hover:bg-white/[0.12] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                  >
                    <MoveRight className="h-3 w-3" aria-hidden="true" />
                    <span>Move Region</span>
                  </button>
                </div>
              </div>

              {/* Safe Leaf-Only Deletion */}
              <div className="border-t border-white/10 pt-2.5">
                <span className="block text-[10px] font-semibold uppercase tracking-wider text-[#949aa6]">
                  Delete Region
                </span>
                {deletionEvaluation && !deletionEvaluation.deletable && (
                  <p
                    data-region-delete-blocked="true"
                    className="mt-1 text-[10px] text-amber-200/90"
                  >
                    {deletionEvaluation.reason}
                  </p>
                )}

                {confirmDeleteRegionId === selectedRegion.regionId ? (
                  <div
                    role="alertdialog"
                    aria-label="Confirm semantic region deletion"
                    data-region-delete-confirm="true"
                    className="mt-1.5 rounded-lg border border-red-400/40 bg-red-500/10 p-2.5 text-[11px] text-red-100"
                  >
                    <p>
                      Delete leaf region{' '}
                      <span className="font-semibold">{selectedRegion.name}</span> (
                      <span className="font-mono">{selectedRegion.regionId}</span>)?
                      Unrelated regions, assets, and geometry selections are preserved.
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        data-confirm-delete-region-btn="true"
                        disabled={busy || Boolean(conflict && !conflict.reloaded)}
                        onClick={() => void handleConfirmDelete()}
                        className="rounded-md bg-red-500/90 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-400 disabled:opacity-50 cursor-pointer"
                      >
                        {busy ? 'Deleting...' : 'Confirm Delete'}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmDeleteRegionId(null)}
                        className="rounded-md border border-white/15 bg-white/[0.05] px-2.5 py-1 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.1] cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-delete-region-btn="true"
                    disabled={
                      !editable ||
                      busy ||
                      !deletionEvaluation?.deletable ||
                      Boolean(conflict && !conflict.reloaded)
                    }
                    onClick={() => setConfirmDeleteRegionId(selectedRegion.regionId)}
                    className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-red-400/35 bg-red-500/10 px-2.5 py-1 text-[11px] font-medium text-red-200 hover:bg-red-500/20 disabled:border-white/10 disabled:bg-white/[0.02] disabled:text-[#6f7682] cursor-pointer disabled:cursor-not-allowed"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                    <span>Delete Region</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
