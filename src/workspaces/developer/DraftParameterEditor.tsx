import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
} from 'lucide-react';
import {
  DraftParameterApiError,
  fetchParameterDependencies,
  type CreateDraftParameterRequest,
  type CreateDraftParameterResponse,
  type DeleteDraftParameterRequest,
  type DeleteDraftParameterResponse,
  type ModelCatalogError,
  type ModelDetail,
  type ModelParameterValue,
  type ModelSummary,
  type ParameterDependencyReport,
  type ParameterSchema,
  type UpdateDraftParameterLifecycleRequest,
  type UpdateDraftParameterLifecycleResponse,
  type UpdateDraftParameterRequest,
  type UpdateDraftParameterResponse,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  MAX_PARAM_DESCRIPTION_LENGTH,
  MAX_PARAM_LABEL_LENGTH,
  MAX_PARAM_ORDER,
  MAX_PARAM_STRING_DEFAULT_LENGTH,
  applyDeprecatedToggle,
  buildDeleteDraftParameterPayload,
  buildUpdateDraftParameterLifecyclePayload,
  buildUpdateDraftParameterPayload,
  createDraftParameterConflict,
  createDraftParameterDeleteConflict,
  createDraftParameterLifecycleConflict,
  createDraftParameterSubmissionGuard,
  evaluateParameterDeletionUiState,
  extractDraftModelRevision,
  extractParameterFormValues,
  extractParameterLifecycleValues,
  getParameterReadOnlyReason,
  getParametersForCategory,
  getReplacementParameterCandidates,
  getSortedParameterCategories,
  hasDraftParameterChanges,
  hasDraftParameterLifecycleChanges,
  hasNumericBounds,
  isDraftParameterEditable,
  isParameterDeletionBlockedError,
  isParameterDeprecated,
  isParameterRevisionConflictError,
  isParameterUnbound,
  reconcileSelectionAfterParameterDeletion,
  validateDraftParameterForm,
  validateDraftParameterLifecycleForm,
  type DraftParameterConflict,
  type DraftParameterDeleteConflict,
  type DraftParameterFieldErrors,
  type DraftParameterFormValues,
  type DraftParameterLifecycleConflict,
  type DraftParameterLifecycleFieldErrors,
  type DraftParameterLifecycleValues,
  type ParameterDependencyLoadState,
} from './draftParameters';
import DraftParameterCreateForm from './DraftParameterCreateForm';

export interface DraftParameterEditorProps {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
  loading?: boolean;
  onSaveParameter?: (
    modelId: string,
    parameterId: string,
    payload: UpdateDraftParameterRequest
  ) => Promise<UpdateDraftParameterResponse>;
  onCreateParameter?: (
    modelId: string,
    payload: CreateDraftParameterRequest
  ) => Promise<CreateDraftParameterResponse>;
  onDeleteParameter?: (
    modelId: string,
    parameterId: string,
    payload: DeleteDraftParameterRequest
  ) => Promise<DeleteDraftParameterResponse>;
  onUpdateParameterLifecycle?: (
    modelId: string,
    parameterId: string,
    payload: UpdateDraftParameterLifecycleRequest
  ) => Promise<UpdateDraftParameterLifecycleResponse>;
  onFetchParameterDependencies?: (
    modelId: string,
    parameterId: string,
    signal?: AbortSignal
  ) => Promise<ParameterDependencyReport>;
  onReloadDraft?: (modelId: string) => Promise<ModelDetail | null>;
  onDirtyChange?: (isDirty: boolean) => void;
  /** Whether the Parameters workspace tab is currently active (defers background dependency fetches while hidden). */
  isActive?: boolean;
  initialCategoryId?: string | null;
  initialParameterId?: string | null;
  initialCreateMode?: boolean;
  initialCreateType?: ParameterSchema['type'];
  initialDependencyState?: ParameterDependencyLoadState;
  initialDeleteConfirmOpen?: boolean;
  initialDeleteConflict?: DraftParameterDeleteConflict | null;
  initialDeleteError?: string | null;
  initialDeleting?: boolean;
  initialLifecycleValues?: DraftParameterLifecycleValues | null;
  initialLifecycleConflict?: DraftParameterLifecycleConflict | null;
  initialLifecycleError?: string | null;
  initialLifecycleSaving?: boolean;
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const VECTOR_AXIS_LABELS = ['X', 'Y', 'Z', 'W'] as const;

function formatParameterValueSummary(value: ModelParameterValue | undefined): string {
  if (Array.isArray(value)) {
    return `[${value.join(', ')}]`;
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (value === undefined || value === null) {
    return '—';
  }
  return String(value);
}

function resolveInitialSelection(
  detail: ModelDetail | null | undefined,
  initialCategoryId?: string | null,
  initialParameterId?: string | null
): { categoryId: string | null; parameterId: string | null } {
  if (!detail) {
    return { categoryId: null, parameterId: null };
  }
  const categories = getSortedParameterCategories(detail);
  const allParams = Array.isArray(detail.parameters) ? detail.parameters : [];

  if (initialParameterId) {
    const match = allParams.find((p) => p.id === initialParameterId);
    if (match) {
      return { categoryId: match.category, parameterId: match.id };
    }
  }

  if (initialCategoryId && categories.some((c) => c.id === initialCategoryId)) {
    const inCat = getParametersForCategory(detail, initialCategoryId);
    return {
      categoryId: initialCategoryId,
      parameterId: inCat[0]?.id ?? null,
    };
  }

  for (const cat of categories) {
    const inCat = getParametersForCategory(detail, cat.id);
    if (inCat.length > 0) {
      return { categoryId: cat.id, parameterId: inCat[0].id };
    }
  }

  if (categories.length > 0) {
    return { categoryId: categories[0].id, parameterId: null };
  }

  if (allParams.length > 0) {
    return { categoryId: allParams[0].category ?? null, parameterId: allParams[0].id };
  }

  return { categoryId: null, parameterId: null };
}

export default function DraftParameterEditor({
  selectedModelId,
  summary = null,
  detail = null,
  catalogError = null,
  selectionError = null,
  loading = false,
  onSaveParameter,
  onCreateParameter,
  onDeleteParameter,
  onUpdateParameterLifecycle,
  onFetchParameterDependencies = fetchParameterDependencies,
  onReloadDraft,
  onDirtyChange,
  isActive = true,
  initialCategoryId = null,
  initialParameterId = null,
  initialCreateMode = false,
  initialCreateType,
  initialDependencyState,
  initialDeleteConfirmOpen = false,
  initialDeleteConflict = null,
  initialDeleteError = null,
  initialDeleting = false,
  initialLifecycleValues = null,
  initialLifecycleConflict = null,
  initialLifecycleError = null,
  initialLifecycleSaving = false,
}: DraftParameterEditorProps) {
  const editable = isDraftParameterEditable({
    selectedModelId,
    summary,
    detail,
    catalogError,
    selectionError,
  });

  const readOnlyReason = !editable
    ? getParameterReadOnlyReason({
        selectedModelId,
        summary,
        detail,
        catalogError,
        selectionError,
      })
    : null;

  const categories = useMemo(() => getSortedParameterCategories(detail), [detail]);

  const paramCountByCategory = useMemo(() => {
    const counts = new Map<string, number>();
    if (!detail?.parameters) return counts;
    for (const p of detail.parameters) {
      counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
    }
    return counts;
  }, [detail?.parameters]);

  const initialSelection = resolveInitialSelection(
    detail,
    initialCategoryId,
    initialParameterId
  );

  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(
    initialSelection.categoryId
  );
  const [selectedParameterId, setSelectedParameterId] = useState<string | null>(
    initialSelection.parameterId
  );

  const categoryParameters = useMemo(
    () => getParametersForCategory(detail, selectedCategoryId),
    [detail, selectedCategoryId]
  );

  const selectedParam: ParameterSchema | null = useMemo(() => {
    if (!detail?.parameters || !selectedParameterId) return null;
    return detail.parameters.find((p) => p.id === selectedParameterId) ?? null;
  }, [detail?.parameters, selectedParameterId]);

  const loadedModelRevision = useMemo(
    () => extractDraftModelRevision(summary, detail),
    [detail?.modelRevision, summary?.modelRevision]
  );

  const baseline = useMemo<DraftParameterFormValues | null>(
    () => (selectedParam ? extractParameterFormValues(selectedParam) : null),
    [selectedParam]
  );

  const lifecycleBaseline = useMemo<DraftParameterLifecycleValues | null>(
    () => (selectedParam ? extractParameterLifecycleValues(selectedParam) : null),
    [selectedParam]
  );

  const lifecycleBaselineSignature = useMemo(() => {
    if (!selectedParam || !lifecycleBaseline) return `${selectedModelId ?? ''}\u0001none`;
    return [
      selectedModelId ?? '',
      loadedModelRevision ?? '',
      selectedParam.id,
      String(lifecycleBaseline.deprecated),
      lifecycleBaseline.replacementParameter ?? '',
    ].join('\u0001');
  }, [selectedModelId, loadedModelRevision, selectedParam, lifecycleBaseline]);

  const parameterMap = useMemo(() => {
    const map = new Map<string, ParameterSchema>();
    if (detail?.parameters) {
      for (const p of detail.parameters) {
        map.set(p.id, p);
      }
    }
    return map;
  }, [detail?.parameters]);

  const replacementCandidates = useMemo(() => {
    if (!selectedParam || !detail?.parameters) return [];
    return getReplacementParameterCandidates(selectedParam, detail.parameters);
  }, [selectedParam, detail?.parameters]);

  const compatibleReplacements = useMemo(
    () => replacementCandidates.filter((c) => c.compatible),
    [replacementCandidates]
  );

  const baselineSignature = useMemo(() => {
    if (!selectedParam || !baseline) return `${selectedModelId ?? ''}\u0001none`;
    return [
      selectedModelId ?? '',
      loadedModelRevision ?? '',
      selectedParam.id,
      baseline.label,
      baseline.description,
      baseline.category,
      baseline.order,
      baseline.min,
      baseline.max,
      baseline.step,
      baseline.defaultText,
      String(baseline.defaultBoolean),
      baseline.defaultVector.join(','),
    ].join('\u0001');
  }, [selectedModelId, loadedModelRevision, selectedParam, baseline]);

  const [formValues, setFormValues] = useState<DraftParameterFormValues | null>(baseline);
  const [serverFieldErrors, setServerFieldErrors] = useState<DraftParameterFieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [conflict, setConflict] = useState<DraftParameterConflict | null>(null);
  const [lifecycleValues, setLifecycleValues] = useState<DraftParameterLifecycleValues | null>(
    initialLifecycleValues ?? lifecycleBaseline
  );
  const [lifecycleServerFieldErrors, setLifecycleServerFieldErrors] =
    useState<DraftParameterLifecycleFieldErrors>({});
  const [lifecycleSaving, setLifecycleSaving] = useState<boolean>(
    Boolean(initialLifecycleSaving && editable)
  );
  const [lifecycleError, setLifecycleError] = useState<string | null>(initialLifecycleError);
  const [lifecycleSuccess, setLifecycleSuccess] = useState<string | null>(null);
  const [lifecycleConflict, setLifecycleConflict] =
    useState<DraftParameterLifecycleConflict | null>(initialLifecycleConflict);
  const [isCreating, setIsCreating] = useState<boolean>(Boolean(initialCreateMode && editable));
  const [isCreateDirty, setIsCreateDirty] = useState<boolean>(false);
  const [dependencyState, setDependencyState] = useState<ParameterDependencyLoadState>(
    initialDependencyState ?? { status: 'idle', report: null, error: null }
  );
  const [dependencyRefreshSeq, setDependencyRefreshSeq] = useState(0);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState<boolean>(
    Boolean(initialDeleteConfirmOpen && editable)
  );
  const [deleting, setDeleting] = useState<boolean>(Boolean(initialDeleting && editable));
  const [deleteError, setDeleteError] = useState<string | null>(initialDeleteError);
  const [deleteConflict, setDeleteConflict] = useState<DraftParameterDeleteConflict | null>(
    initialDeleteConflict
  );

  const guardRef = useRef(createDraftParameterSubmissionGuard());
  const lifecycleGuardRef = useRef(createDraftParameterSubmissionGuard());
  const deleteGuardRef = useRef(createDraftParameterSubmissionGuard());
  const dependencySeqRef = useRef(0);
  const lastLoadedDepKeyRef = useRef<string | null>(null);
  const selectedModelIdRef = useRef<string | null>(selectedModelId);
  selectedModelIdRef.current = selectedModelId;
  const selectedParameterIdRef = useRef<string | null>(selectedParameterId);
  selectedParameterIdRef.current = selectedParameterId;
  const lastModelIdRef = useRef<string | null>(selectedModelId);
  const lastParameterIdRef = useRef<string | null>(selectedParameterId);
  const conflictRef = useRef<DraftParameterConflict | null>(conflict);
  conflictRef.current = conflict;
  const dirtyRef = useRef<boolean>(false);
  const lifecycleConflictRef = useRef<DraftParameterLifecycleConflict | null>(lifecycleConflict);
  lifecycleConflictRef.current = lifecycleConflict;
  const lifecycleDirtyRef = useRef<boolean>(false);

  const validation = useMemo(() => {
    if (!selectedParam || !formValues) return null;
    return validateDraftParameterForm(selectedParam, formValues, categories);
  }, [selectedParam, formValues, categories]);

  const lifecycleValidation = useMemo(() => {
    if (!selectedParam || !lifecycleValues || !detail?.parameters) return null;
    return validateDraftParameterLifecycleForm(
      selectedParam,
      lifecycleValues,
      detail.parameters
    );
  }, [selectedParam, lifecycleValues, detail?.parameters]);

  const isDirty = Boolean(
    editable &&
      selectedParam &&
      formValues &&
      (Boolean(conflict) || hasDraftParameterChanges(selectedParam, formValues))
  );
  dirtyRef.current = isDirty;

  const isLifecycleDirty = Boolean(
    editable &&
      selectedParam &&
      lifecycleValues &&
      (Boolean(lifecycleConflict) ||
        hasDraftParameterLifecycleChanges(selectedParam, lifecycleValues))
  );
  lifecycleDirtyRef.current = isLifecycleDirty;

  // Reconcile category & parameter selection when model switches or detail loads/refreshes.
  useEffect(() => {
    const modelChanged = lastModelIdRef.current !== selectedModelId;
    lastModelIdRef.current = selectedModelId;

    if (modelChanged) {
      const next = resolveInitialSelection(detail, initialCategoryId, initialParameterId);
      setSelectedCategoryId(next.categoryId);
      setSelectedParameterId(next.parameterId);
      const nextParam =
        detail?.parameters?.find((p) => p.id === next.parameterId) ?? null;
      lastParameterIdRef.current = next.parameterId;
      setFormValues(nextParam ? extractParameterFormValues(nextParam) : null);
      setServerFieldErrors({});
      setSaveError(null);
      setSaveSuccess(null);
      setConflict(null);
      setLifecycleValues(nextParam ? extractParameterLifecycleValues(nextParam) : null);
      setLifecycleServerFieldErrors({});
      setLifecycleSaving(false);
      setLifecycleError(null);
      setLifecycleSuccess(null);
      setLifecycleConflict(null);
      setReloading(false);
      setIsCreating(false);
      setIsCreateDirty(false);
      lastLoadedDepKeyRef.current = null;
      setDependencyState({ status: 'idle', report: null, error: null });
      setDeleteConfirmOpen(false);
      setDeleting(false);
      setDeleteError(null);
      setDeleteConflict(null);
      return;
    }

    if (!detail) {
      return;
    }

    const currentParam = selectedParameterId
      ? detail.parameters.find((p) => p.id === selectedParameterId) ?? null
      : null;

    if (currentParam) {
      // Keep the edited parameter selected even if its category was updated.
      if (selectedCategoryId !== currentParam.category) {
        setSelectedCategoryId(currentParam.category);
      }
      return;
    }

    const fallback = resolveInitialSelection(detail, selectedCategoryId, null);
    setSelectedCategoryId(fallback.categoryId);
    setSelectedParameterId(fallback.parameterId);
  }, [selectedModelId, detail]);

  // Synchronize form values when switching parameters or when server data refreshes cleanly.
  useEffect(() => {
    const paramChanged = lastParameterIdRef.current !== selectedParameterId;
    lastParameterIdRef.current = selectedParameterId;

    if (paramChanged) {
      setFormValues(baseline);
      setServerFieldErrors({});
      setSaveError(null);
      setSaveSuccess(null);
      setConflict(null);
      setLifecycleValues(lifecycleBaseline);
      setLifecycleServerFieldErrors({});
      setLifecycleError(null);
      setLifecycleSuccess(null);
      setLifecycleConflict(null);
      setDeleteConfirmOpen(false);
      setDeleteError(null);
      setDeleteConflict(null);
      return;
    }

    if (!conflictRef.current && !dirtyRef.current) {
      setFormValues(baseline);
      setServerFieldErrors({});
    }
  }, [baselineSignature, selectedParameterId]);

  useEffect(() => {
    if (!lifecycleConflictRef.current && !lifecycleDirtyRef.current) {
      setLifecycleValues(lifecycleBaseline);
      setLifecycleServerFieldErrors({});
    }
  }, [lifecycleBaselineSignature]);

  // Fetch read-only dependency analysis for the currently selected editable draft parameter.
  // Deferred while the Parameters workspace is hidden so background edits in other
  // workspaces do not issue unsolicited dependency requests.
  useEffect(() => {
    if (!isActive || !editable || !selectedModelId || !selectedParameterId || isCreating) {
      return;
    }
    const depKey = `${selectedModelId}::${selectedParameterId}::${loadedModelRevision ?? ''}::${dependencyRefreshSeq}`;
    if (lastLoadedDepKeyRef.current === depKey) {
      return;
    }
    const controller = new AbortController();
    const reqSeq = ++dependencySeqRef.current;
    const targetModelId = selectedModelId;
    const targetParamId = selectedParameterId;

    setDependencyState({ status: 'loading', report: null, error: null });

    void onFetchParameterDependencies(targetModelId, targetParamId, controller.signal)
      .then((report) => {
        if (
          controller.signal.aborted ||
          dependencySeqRef.current !== reqSeq ||
          selectedModelIdRef.current !== targetModelId ||
          selectedParameterIdRef.current !== targetParamId
        ) {
          return;
        }
        lastLoadedDepKeyRef.current = depKey;
        setDependencyState({ status: 'loaded', report, error: null });
      })
      .catch((err: unknown) => {
        if (
          controller.signal.aborted ||
          dependencySeqRef.current !== reqSeq ||
          selectedModelIdRef.current !== targetModelId ||
          selectedParameterIdRef.current !== targetParamId
        ) {
          return;
        }
        setDependencyState({
          status: 'error',
          report: null,
          error:
            err instanceof Error
              ? err.message
              : 'Unable to analyze parameter dependencies.',
        });
      });

    return () => {
      controller.abort();
    };
  }, [
    isActive,
    editable,
    selectedModelId,
    selectedParameterId,
    loadedModelRevision,
    isCreating,
    dependencyRefreshSeq,
    onFetchParameterDependencies,
  ]);

  useEffect(() => {
    if (!editable && isCreating) {
      setIsCreating(false);
      setIsCreateDirty(false);
    }
  }, [editable, isCreating]);

  const combinedDirty = Boolean(
    isDirty || isLifecycleDirty || (editable && isCreating && isCreateDirty)
  );

  useEffect(() => {
    onDirtyChange?.(combinedDirty);
  }, [combinedDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  if (!selectedModelId) {
    return null;
  }

  if (loading && !detail) {
    return (
      <section
        aria-label="Draft parameter editor"
        aria-busy="true"
        className="border-b border-white/10 pb-4 mb-4"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="font-display text-xs font-semibold tracking-wide text-[#d98a5c]">
            Parameter Definitions
          </h2>
          <span className="text-[11px] text-[#8c93a0]">Loading…</span>
        </div>
        <p className="mt-2 text-[11px] text-[#949aa6]">
          Loading parameter definitions for the selected model…
        </p>
      </section>
    );
  }

  if (!detail) {
    if (!editable && readOnlyReason) {
      return (
        <section
          aria-label="Draft parameter protection"
          className="border-b border-white/10 pb-4 mb-4"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-display text-xs font-semibold tracking-wide text-[#d98a5c]">
              Parameter Definitions
            </h2>
            <span className="inline-flex items-center gap-1 text-[11px] text-[#8c93a0]">
              <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>Read-only</span>
            </span>
          </div>
          <p className="mt-2 text-[11px] leading-relaxed text-[#949aa6]">
            {readOnlyReason}
          </p>
        </section>
      );
    }
    return null;
  }

  const busy = saving || lifecycleSaving || reloading || deleting;
  const inputsDisabled = !editable || busy;

  const deletionUi = evaluateParameterDeletionUiState(
    editable,
    selectedParam,
    dependencyState,
    busy || Boolean(deleteConflict),
    loadedModelRevision
  );
  const canDelete = Boolean(
    deletionUi.enabled && onDeleteParameter && !deleteConflict && !busy
  );

  const canSave = Boolean(
    editable &&
      selectedParam &&
      formValues &&
      onSaveParameter &&
      loadedModelRevision &&
      !conflict &&
      isDirty &&
      validation?.valid &&
      !busy
  );

  const canDiscard = Boolean(editable && selectedParam && !conflict && isDirty && !busy);

  const canRetryConflict = Boolean(
    editable &&
      selectedParam &&
      formValues &&
      conflict &&
      conflict.currentModelRevision &&
      onSaveParameter &&
      validation?.valid &&
      !busy
  );

  const canSaveLifecycle = Boolean(
    editable &&
      selectedParam &&
      lifecycleValues &&
      onUpdateParameterLifecycle &&
      loadedModelRevision &&
      !lifecycleConflict &&
      isLifecycleDirty &&
      lifecycleValidation?.valid &&
      !busy
  );

  const canDiscardLifecycle = Boolean(
    editable && selectedParam && !lifecycleConflict && isLifecycleDirty && !busy
  );

  const canRetryLifecycleConflict = Boolean(
    editable &&
      selectedParam &&
      lifecycleValues &&
      lifecycleConflict &&
      lifecycleConflict.currentModelRevision &&
      onUpdateParameterLifecycle &&
      lifecycleValidation?.valid &&
      !busy
  );

  const handleSelectCategory = (nextCategoryId: string) => {
    if (busy) return;
    setSelectedCategoryId(nextCategoryId);
    const paramsInCat = getParametersForCategory(detail, nextCategoryId);
    const nextParam = paramsInCat[0] ?? null;
    setSelectedParameterId(nextParam?.id ?? null);
    setFormValues(nextParam ? extractParameterFormValues(nextParam) : null);
    setServerFieldErrors({});
    setSaveError(null);
    setSaveSuccess(null);
    setConflict(null);
    setLifecycleValues(nextParam ? extractParameterLifecycleValues(nextParam) : null);
    setLifecycleServerFieldErrors({});
    setLifecycleError(null);
    setLifecycleSuccess(null);
    setLifecycleConflict(null);
    setDeleteConfirmOpen(false);
    setDeleteError(null);
    setDeleteConflict(null);
  };

  const handleSelectParameter = (param: ParameterSchema) => {
    if (busy || param.id === selectedParameterId) return;
    setSelectedParameterId(param.id);
    setFormValues(extractParameterFormValues(param));
    setServerFieldErrors({});
    setSaveError(null);
    setSaveSuccess(null);
    setConflict(null);
    setLifecycleValues(extractParameterLifecycleValues(param));
    setLifecycleServerFieldErrors({});
    setLifecycleError(null);
    setLifecycleSuccess(null);
    setLifecycleConflict(null);
    setDeleteConfirmOpen(false);
    setDeleteError(null);
    setDeleteConflict(null);
  };

  const handleDiscard = () => {
    if (!canDiscard || !baseline) return;
    setFormValues(baseline);
    setServerFieldErrors({});
    setSaveError(null);
    setSaveSuccess(null);
    setConflict(null);
  };

  const canAddParameter = Boolean(
    editable && onCreateParameter && categories.length > 0 && !busy
  );

  const handleOpenCreate = () => {
    if (!canAddParameter) return;
    setIsCreating(true);
    setIsCreateDirty(false);
    setSaveError(null);
    setSaveSuccess(null);
    setDeleteConfirmOpen(false);
    setDeleteError(null);
    setDeleteConflict(null);
  };

  const handleCancelCreate = () => {
    setIsCreating(false);
    setIsCreateDirty(false);
  };

  const handleParameterCreated = (response: CreateDraftParameterResponse) => {
    setIsCreating(false);
    setIsCreateDirty(false);
    const createdParam =
      response.parameter ??
      response.model?.parameters?.[response.model.parameters.length - 1] ??
      null;
    if (createdParam) {
      setSelectedCategoryId(createdParam.category);
      setSelectedParameterId(createdParam.id);
      lastParameterIdRef.current = createdParam.id;
      setFormValues(extractParameterFormValues(createdParam));
      setServerFieldErrors({});
      setSaveError(null);
      setConflict(null);
      setLifecycleValues(extractParameterLifecycleValues(createdParam));
      setLifecycleServerFieldErrors({});
      setLifecycleError(null);
      setLifecycleSuccess(null);
      setLifecycleConflict(null);
      setSaveSuccess(`Parameter '${createdParam.id}' created (Unbound).`);
    }
  };

  const executeSave = async (expectedModelRevision: string | null) => {
    if (!editable || !selectedModelId || !selectedParam || !formValues || !onSaveParameter) {
      return;
    }

    const currentValidation = validateDraftParameterForm(
      selectedParam,
      formValues,
      categories
    );
    if (!currentValidation.valid) {
      setServerFieldErrors(currentValidation.fieldErrors);
      setSaveError(currentValidation.summaryError);
      setSaveSuccess(null);
      return;
    }

    let payload: UpdateDraftParameterRequest;
    try {
      payload = buildUpdateDraftParameterPayload(
        selectedParam,
        formValues,
        categories,
        expectedModelRevision
      );
    } catch (err) {
      setSaveError(
        err instanceof Error
          ? err.message
          : 'Model revision token is missing. Reload the draft before saving.'
      );
      setSaveSuccess(null);
      return;
    }

    const submissionKey = `${selectedModelId}:${selectedParam.id}`;
    const token = guardRef.current.tryAcquire(submissionKey);
    if (token === null) return;

    setSaving(true);
    setSaveError(null);
    setSaveSuccess(null);
    setServerFieldErrors({});

    try {
      const targetModelId = selectedModelId;
      const targetParamId = selectedParam.id;
      const response = await onSaveParameter(targetModelId, targetParamId, payload);

      if (
        guardRef.current.isCurrent(token, submissionKey) &&
        selectedModelIdRef.current === targetModelId &&
        selectedParameterIdRef.current === targetParamId
      ) {
        setConflict(null);
        const savedParam =
          response.parameter ??
          response.model?.parameters?.find((p) => p.id === targetParamId) ??
          null;
        if (savedParam) {
          setSelectedCategoryId(savedParam.category);
          setFormValues(extractParameterFormValues(savedParam));
        }
        setSaveSuccess('Parameter definition saved.');
      }
    } catch (err) {
      if (
        guardRef.current.isCurrent(token, submissionKey) &&
        selectedModelIdRef.current === selectedModelId &&
        selectedParameterIdRef.current === selectedParam.id
      ) {
        if (isParameterRevisionConflictError(err)) {
          setConflict(createDraftParameterConflict(err, formValues));
          setSaveError(null);
          setSaveSuccess(null);
        } else {
          if (err instanceof DraftParameterApiError && err.fieldErrors) {
            setServerFieldErrors({
              label: err.fieldErrors.label,
              description: err.fieldErrors.description,
              category: err.fieldErrors.category,
              order: err.fieldErrors.order,
              min: err.fieldErrors.min,
              max: err.fieldErrors.max,
              step: err.fieldErrors.step,
              default: err.fieldErrors.default,
            });
          }
          setSaveError(
            err instanceof Error ? err.message : 'Failed to save parameter definition.'
          );
        }
      }
    } finally {
      guardRef.current.release(token);
      setSaving(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editable || !isDirty || conflict) return;
    await executeSave(loadedModelRevision);
  };

  const handleReloadLatest = async () => {
    if (!selectedModelId || !selectedParam || busy) return;
    const targetModelId = selectedModelId;
    const targetParamId = selectedParam.id;
    setReloading(true);
    setSaveError(null);
    setSaveSuccess(null);
    setServerFieldErrors({});

    try {
      let latestParam: ParameterSchema | null = null;
      if (onReloadDraft) {
        const refreshed = await onReloadDraft(targetModelId);
        if (
          selectedModelIdRef.current !== targetModelId ||
          selectedParameterIdRef.current !== targetParamId
        ) {
          return;
        }
        if (refreshed) {
          latestParam =
            refreshed.parameters.find((p) => p.id === targetParamId) ?? null;
        }
      }
      if (!latestParam && conflict?.currentParameter) {
        latestParam = conflict.currentParameter;
      }
      if (latestParam) {
        setSelectedCategoryId(latestParam.category);
        setFormValues(extractParameterFormValues(latestParam));
      } else if (baseline) {
        setFormValues(baseline);
      }
      setConflict(null);
      setSaveSuccess('Loaded latest parameter definition.');
    } catch (err) {
      if (selectedModelIdRef.current === targetModelId) {
        setSaveError(
          err instanceof Error
            ? err.message
            : 'Failed to reload latest parameter definition.'
        );
      }
    } finally {
      setReloading(false);
    }
  };

  const handleRetryWithMyEdits = async () => {
    if (!conflict || !conflict.currentModelRevision || busy) return;
    await executeSave(conflict.currentModelRevision);
  };

  const handleToggleDeprecated = (nextDeprecated: boolean) => {
    setLifecycleValues((prev) =>
      prev ? applyDeprecatedToggle(prev, nextDeprecated) : { deprecated: nextDeprecated, replacementParameter: null }
    );
    setLifecycleServerFieldErrors({});
    setLifecycleError(null);
    setLifecycleSuccess(null);
  };

  const handleChangeReplacementParameter = (nextValue: string) => {
    const normalized = nextValue.trim().length > 0 ? nextValue.trim() : null;
    setLifecycleValues((prev) =>
      prev
        ? {
            ...prev,
            replacementParameter: prev.deprecated ? normalized : null,
          }
        : prev
    );
    setLifecycleServerFieldErrors((prev) => ({ ...prev, replacementParameter: undefined }));
    setLifecycleError(null);
    setLifecycleSuccess(null);
  };

  const handleDiscardLifecycle = () => {
    if (!canDiscardLifecycle || !lifecycleBaseline) return;
    setLifecycleValues(lifecycleBaseline);
    setLifecycleServerFieldErrors({});
    setLifecycleError(null);
    setLifecycleSuccess(null);
    setLifecycleConflict(null);
  };

  const executeLifecycleSave = async (expectedModelRevision: string | null) => {
    if (
      !editable ||
      !selectedModelId ||
      !selectedParam ||
      !lifecycleValues ||
      !detail?.parameters ||
      !onUpdateParameterLifecycle
    ) {
      return;
    }

    const currentValidation = validateDraftParameterLifecycleForm(
      selectedParam,
      lifecycleValues,
      detail.parameters
    );
    if (!currentValidation.valid) {
      setLifecycleServerFieldErrors(currentValidation.fieldErrors);
      setLifecycleError(currentValidation.summaryError);
      setLifecycleSuccess(null);
      return;
    }

    let payload: UpdateDraftParameterLifecycleRequest;
    try {
      payload = buildUpdateDraftParameterLifecyclePayload(
        selectedParam,
        lifecycleValues,
        detail.parameters,
        expectedModelRevision
      );
    } catch (err) {
      setLifecycleError(
        err instanceof Error
          ? err.message
          : 'Model revision token is missing. Reload the draft before saving lifecycle changes.'
      );
      setLifecycleSuccess(null);
      return;
    }

    const targetModelId = selectedModelId;
    const targetParamId = selectedParam.id;
    const submissionKey = `lifecycle:${targetModelId}:${targetParamId}`;
    const token = lifecycleGuardRef.current.tryAcquire(submissionKey);
    if (token === null) return;

    setLifecycleSaving(true);
    setLifecycleError(null);
    setLifecycleSuccess(null);
    setLifecycleServerFieldErrors({});

    try {
      const response = await onUpdateParameterLifecycle(targetModelId, targetParamId, payload);

      if (
        lifecycleGuardRef.current.isCurrent(token, submissionKey) &&
        selectedModelIdRef.current === targetModelId &&
        selectedParameterIdRef.current === targetParamId
      ) {
        setLifecycleConflict(null);
        const savedParam =
          response.parameter ??
          response.model?.parameters?.find((p) => p.id === targetParamId) ??
          null;
        if (savedParam) {
          setLifecycleValues(extractParameterLifecycleValues(savedParam));
        } else {
          setLifecycleValues({
            deprecated: Boolean(response.deprecated),
            replacementParameter: response.deprecated
              ? response.replacementParameter ?? null
              : null,
          });
        }

        if (response.noOp) {
          setLifecycleSuccess('No lifecycle changes needed.');
        } else {
          setDependencyRefreshSeq((n) => n + 1);
          setLifecycleSuccess(
            response.deprecated
              ? response.replacementParameter
                ? `Parameter deprecated (replacement: ${response.replacementParameter}).`
                : 'Parameter marked as deprecated.'
              : 'Parameter reactivated.'
          );
        }
      }
    } catch (err) {
      if (
        lifecycleGuardRef.current.isCurrent(token, submissionKey) &&
        selectedModelIdRef.current === targetModelId &&
        selectedParameterIdRef.current === targetParamId
      ) {
        if (isParameterRevisionConflictError(err)) {
          setLifecycleConflict(createDraftParameterLifecycleConflict(err, lifecycleValues));
          setLifecycleError(null);
          setLifecycleSuccess(null);
        } else {
          if (err instanceof DraftParameterApiError && err.fieldErrors) {
            setLifecycleServerFieldErrors({
              deprecated: err.fieldErrors.deprecated,
              replacementParameter: err.fieldErrors.replacementParameter,
            });
          }
          setLifecycleError(
            err instanceof Error
              ? err.message
              : 'Failed to update parameter lifecycle.'
          );
        }
      }
    } finally {
      lifecycleGuardRef.current.release(token);
      setLifecycleSaving(false);
    }
  };

  const handleLifecycleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!editable || !isLifecycleDirty || lifecycleConflict) return;
    await executeLifecycleSave(loadedModelRevision);
  };

  const handleReloadAfterLifecycleConflict = async () => {
    if (!selectedModelId || !selectedParam || busy) return;
    const targetModelId = selectedModelId;
    const targetParamId = selectedParam.id;
    setReloading(true);
    setLifecycleError(null);
    setLifecycleSuccess(null);
    setLifecycleServerFieldErrors({});

    try {
      let latestParam: ParameterSchema | null = null;
      if (onReloadDraft) {
        const refreshed = await onReloadDraft(targetModelId);
        if (
          selectedModelIdRef.current !== targetModelId ||
          selectedParameterIdRef.current !== targetParamId
        ) {
          return;
        }
        if (refreshed) {
          latestParam =
            refreshed.parameters.find((p) => p.id === targetParamId) ?? null;
        }
      }
      if (!latestParam && lifecycleConflict?.currentParameter) {
        latestParam = lifecycleConflict.currentParameter;
      }
      if (latestParam) {
        setLifecycleValues(extractParameterLifecycleValues(latestParam));
      } else if (lifecycleBaseline) {
        setLifecycleValues(lifecycleBaseline);
      }
      setLifecycleConflict(null);
      setDependencyRefreshSeq((n) => n + 1);
      setLifecycleSuccess('Loaded latest lifecycle state.');
    } catch (err) {
      if (selectedModelIdRef.current === targetModelId) {
        setLifecycleError(
          err instanceof Error
            ? err.message
            : 'Failed to reload latest parameter lifecycle.'
        );
      }
    } finally {
      setReloading(false);
    }
  };

  const handleRetryLifecycleWithMyEdits = async () => {
    if (!lifecycleConflict || !lifecycleConflict.currentModelRevision || busy) return;
    await executeLifecycleSave(lifecycleConflict.currentModelRevision);
  };

  const handleRequestDelete = () => {
    if (!canDelete) return;
    setDeleteConfirmOpen(true);
    setDeleteError(null);
    setDeleteConflict(null);
    setSaveSuccess(null);
  };

  const handleCancelDelete = () => {
    if (deleting) return;
    setDeleteConfirmOpen(false);
    setDeleteError(null);
  };

  const handleRefreshDependencies = () => {
    if (!editable || !selectedModelId || !selectedParameterId || busy) return;
    setDeleteError(null);
    setDependencyRefreshSeq((n) => n + 1);
  };

  const handleConfirmDelete = async () => {
    if (
      !editable ||
      !selectedModelId ||
      !selectedParam ||
      !onDeleteParameter ||
      !canDelete
    ) {
      return;
    }

    let payload: DeleteDraftParameterRequest;
    try {
      payload = buildDeleteDraftParameterPayload(loadedModelRevision);
    } catch (err) {
      setDeleteError(
        err instanceof Error
          ? err.message
          : 'Model revision token is missing. Reload the draft before deleting.'
      );
      setDeleteConfirmOpen(false);
      return;
    }

    const targetModelId = selectedModelId;
    const targetParamId = selectedParam.id;
    const submissionKey = `delete:${targetModelId}:${targetParamId}`;
    const token = deleteGuardRef.current.tryAcquire(submissionKey);
    if (token === null) return;

    setDeleting(true);
    setDeleteError(null);
    setDeleteConflict(null);
    setSaveError(null);
    setSaveSuccess(null);

    try {
      const response = await onDeleteParameter(targetModelId, targetParamId, payload);

      if (
        deleteGuardRef.current.isCurrent(token, submissionKey) &&
        selectedModelIdRef.current === targetModelId
      ) {
        setDeleteConfirmOpen(false);
        setDeleteConflict(null);
        setDeleteError(null);
        setConflict(null);
        setServerFieldErrors({});
        setSaveError(null);

        const nextSelection = reconcileSelectionAfterParameterDeletion(
          response.model,
          targetParamId,
          selectedCategoryId
        );
        const nextParam = nextSelection.parameterId
          ? response.model.parameters.find((p) => p.id === nextSelection.parameterId) ?? null
          : null;

        setSelectedCategoryId(nextSelection.categoryId);
        setSelectedParameterId(nextSelection.parameterId);
        lastParameterIdRef.current = nextSelection.parameterId;
        setFormValues(nextParam ? extractParameterFormValues(nextParam) : null);
        setLifecycleValues(nextParam ? extractParameterLifecycleValues(nextParam) : null);
        setLifecycleConflict(null);
        setLifecycleError(null);
        setLifecycleSuccess(null);
        setDependencyState({ status: 'idle', report: null, error: null });
        setDependencyRefreshSeq((n) => n + 1);
        setSaveSuccess(`Parameter '${targetParamId}' deleted.`);
      }
    } catch (err) {
      if (
        deleteGuardRef.current.isCurrent(token, submissionKey) &&
        selectedModelIdRef.current === targetModelId &&
        selectedParameterIdRef.current === targetParamId
      ) {
        // Always close confirmation on failure so explicit re-confirmation is required.
        setDeleteConfirmOpen(false);

        if (isParameterRevisionConflictError(err)) {
          setDeleteConflict(createDraftParameterDeleteConflict(err, targetParamId));
          setDeleteError(null);
        } else if (isParameterDeletionBlockedError(err)) {
          if (err.dependencyReport) {
            setDependencyState({
              status: 'loaded',
              report: err.dependencyReport,
              error: null,
            });
          } else {
            setDependencyRefreshSeq((n) => n + 1);
          }
          setDeleteError(err.message || 'Parameter cannot be safely deleted.');
        } else {
          setDeleteError(
            err instanceof Error ? err.message : 'Failed to delete parameter definition.'
          );
        }
      }
    } finally {
      deleteGuardRef.current.release(token);
      setDeleting(false);
    }
  };

  const handleReloadAfterDeleteConflict = async () => {
    if (!selectedModelId || !selectedParam || busy) return;
    const targetModelId = selectedModelId;
    const targetParamId = selectedParam.id;
    setReloading(true);
    setDeleteError(null);
    setSaveError(null);
    setSaveSuccess(null);

    try {
      if (onReloadDraft) {
        const refreshed = await onReloadDraft(targetModelId);
        if (selectedModelIdRef.current !== targetModelId) {
          return;
        }
        if (refreshed) {
          const stillExists = refreshed.parameters.find((p) => p.id === targetParamId) ?? null;
          if (!stillExists) {
            const nextSel = reconcileSelectionAfterParameterDeletion(
              refreshed,
              targetParamId,
              selectedCategoryId
            );
            const nextParam = nextSel.parameterId
              ? refreshed.parameters.find((p) => p.id === nextSel.parameterId) ?? null
              : null;
            setSelectedCategoryId(nextSel.categoryId);
            setSelectedParameterId(nextSel.parameterId);
            lastParameterIdRef.current = nextSel.parameterId;
            setFormValues(nextParam ? extractParameterFormValues(nextParam) : null);
            setDeleteConflict(null);
            setDeleteConfirmOpen(false);
            setDependencyState({ status: 'idle', report: null, error: null });
            setDependencyRefreshSeq((n) => n + 1);
            setSaveSuccess(
              `Reloaded latest draft. Parameter '${targetParamId}' was already removed.`
            );
            return;
          }
          setSelectedCategoryId(stillExists.category);
          setFormValues(extractParameterFormValues(stillExists));
        }
      }
      setDeleteConflict(null);
      setDeleteConfirmOpen(false);
      setDependencyRefreshSeq((n) => n + 1);
      setSaveSuccess(
        'Reloaded latest draft and refreshed dependency analysis. Confirm again before deleting.'
      );
    } catch (err) {
      if (selectedModelIdRef.current === targetModelId) {
        setDeleteError(
          err instanceof Error ? err.message : 'Failed to reload latest draft.'
        );
      }
    } finally {
      setReloading(false);
    }
  };

  const updateField = <K extends keyof DraftParameterFormValues>(
    field: K,
    value: DraftParameterFormValues[K],
    errorKey?: keyof DraftParameterFieldErrors
  ) => {
    setFormValues((prev) => (prev ? { ...prev, [field]: value } : prev));
    if (errorKey) {
      setServerFieldErrors((prev) => ({ ...prev, [errorKey]: undefined }));
    }
    setSaveError(null);
    setSaveSuccess(null);
  };

  const fieldErrors = validation?.fieldErrors ?? {};
  const labelError =
    serverFieldErrors.label ??
    (editable && (isDirty || formValues?.label.trim() === '')
      ? fieldErrors.label
      : undefined);
  const descriptionError =
    serverFieldErrors.description ?? (editable ? fieldErrors.description : undefined);
  const categoryError =
    serverFieldErrors.category ?? (editable ? fieldErrors.category : undefined);
  const orderError =
    serverFieldErrors.order ?? (editable ? fieldErrors.order : undefined);
  const minError = serverFieldErrors.min ?? (editable ? fieldErrors.min : undefined);
  const maxError = serverFieldErrors.max ?? (editable ? fieldErrors.max : undefined);
  const stepError = serverFieldErrors.step ?? (editable ? fieldErrors.step : undefined);
  const defaultError =
    serverFieldErrors.default ?? (editable ? fieldErrors.default : undefined);

  const latestConflictParam = conflict?.currentParameter ?? null;
  const latestLifecycleConflictParam = lifecycleConflict?.currentParameter ?? null;
  const lifecycleDeprecatedError =
    lifecycleServerFieldErrors.deprecated ??
    (editable ? lifecycleValidation?.fieldErrors.deprecated : undefined);
  const lifecycleReplacementError =
    lifecycleServerFieldErrors.replacementParameter ??
    (editable ? lifecycleValidation?.fieldErrors.replacementParameter : undefined);
  const selectedParamDeprecated = isParameterDeprecated(selectedParam);
  const selectedReplacementParam =
    selectedParam?.replacementParameter
      ? parameterMap.get(selectedParam.replacementParameter) ?? null
      : null;

  return (
    <section
      aria-label={editable ? 'Draft parameter editor' : 'Parameter definitions read-only'}
      aria-busy={busy}
      className="border-b border-white/10 pb-4 mb-4"
    >
      <div className="flex items-baseline justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Sliders className="h-3.5 w-3.5 text-[#d98a5c]" aria-hidden="true" />
          <h2 className="font-display text-xs font-semibold tracking-wide text-[#d98a5c]">
            Parameter Definitions
          </h2>
        </div>

        {editable ? (
          <div className="flex items-center gap-2">
            <span
              className={`text-[11px] ${
                conflict || lifecycleConflict || deleteConflict
                  ? 'font-medium text-amber-300'
                  : combinedDirty
                    ? 'font-medium text-[#f1c4a8]'
                    : 'text-[#8c93a0]'
              }`}
            >
              {saving || lifecycleSaving
                ? 'Saving…'
                : deleting
                  ? 'Deleting…'
                  : reloading
                    ? 'Reloading…'
                    : conflict || lifecycleConflict || deleteConflict
                      ? 'Conflict detected'
                      : isCreating
                        ? isCreateDirty
                          ? 'Creating (unsaved)'
                          : 'Creating'
                        : isDirty || isLifecycleDirty
                          ? 'Unsaved changes'
                          : 'Saved'}
            </span>
            {!isCreating && (
              <button
                type="button"
                disabled={!canAddParameter}
                aria-disabled={!canAddParameter}
                onClick={handleOpenCreate}
                className="inline-flex items-center gap-1 rounded-md border border-[#d98a5c]/40 bg-[#d98a5c]/15 px-2 py-0.5 text-[11px] font-medium text-[#f1c4a8] hover:bg-[#d98a5c]/25 disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
              >
                <Plus className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>Add Parameter</span>
              </button>
            )}
          </div>
        ) : (
          <span className="inline-flex items-center gap-1 text-[11px] text-[#8c93a0]">
            <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>Read-only</span>
          </span>
        )}
      </div>

      {!editable && readOnlyReason && (
        <p className="mt-2 rounded-md border border-white/10 bg-white/[0.02] px-2.5 py-2 text-[11px] leading-relaxed text-[#949aa6]">
          {readOnlyReason}
        </p>
      )}

      {editable && isCreating && selectedModelId && (
        <DraftParameterCreateForm
          modelId={selectedModelId}
          detail={detail}
          loadedModelRevision={loadedModelRevision}
          preferredCategoryId={selectedCategoryId}
          initialType={initialCreateType}
          onCreateParameter={onCreateParameter}
          onReloadDraft={onReloadDraft}
          onCreated={handleParameterCreated}
          onCancel={handleCancelCreate}
          onDirtyChange={setIsCreateDirty}
        />
      )}

      {!isCreating && detail.parameters.length === 0 ? (
        <div className="mt-2.5 space-y-2">
          {saveSuccess && (
            <div
              role="status"
              className="flex items-center gap-1.5 rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200"
            >
              <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{saveSuccess}</span>
            </div>
          )}
          <p className="text-[11px] text-[#8c93a0]">
            This model does not define any parameters yet.
            {editable && categories.length > 0 && ' Use Add Parameter to create an unbound definition.'}
          </p>
        </div>
      ) : !isCreating ? (
        <div
          data-parameter-master-detail="true"
          className="mt-3 grid grid-cols-1 xl:grid-cols-[205px_minmax(0,1fr)] gap-3 items-start"
        >
          {/* Left Column: Category & Parameter Browser */}
          <div
            data-parameter-list-pane="true"
            className="min-w-0 space-y-2.5 rounded-lg border border-white/10 bg-[#14161a]/60 p-2.5"
          >
            {/* Category Navigation */}
            {categories.length > 0 && (
              <div>
                <div className="flex items-baseline justify-between gap-2">
                  <label
                    htmlFor="draft-param-category-nav"
                    className="text-[11px] font-medium text-[#dce0e8]"
                  >
                    Category
                  </label>
                  <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
                    {categories.length} {categories.length === 1 ? 'cat' : 'cats'} ·{' '}
                    {detail.parameters.length}
                  </span>
                </div>
                <select
                  id="draft-param-category-nav"
                  value={selectedCategoryId ?? ''}
                  disabled={busy}
                  onChange={(e) => handleSelectCategory(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                >
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.label} ({cat.group}) — {paramCountByCategory.get(cat.id) ?? 0}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Parameter Selector List */}
            <div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[11px] font-medium text-[#dce0e8]">
                  Parameters in category
                </span>
                <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
                  {categoryParameters.length}
                </span>
              </div>

              {categoryParameters.length === 0 ? (
                <p className="mt-1.5 rounded-md border border-white/5 bg-white/[0.02] px-2.5 py-2 text-[11px] text-[#8c93a0]">
                  No parameters in this category.
                </p>
              ) : (
                <ul
                  role="listbox"
                  aria-label="Category parameters"
                  className="studio-scroll mt-1.5 max-h-48 xl:max-h-[420px] space-y-1 overflow-y-auto rounded-lg border border-white/10 bg-[#121418]/80 p-1.5"
                >
                  {categoryParameters.map((param) => {
                    const isSelected = param.id === selectedParameterId;
                    return (
                      <li key={param.id} role="option" aria-selected={isSelected}>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleSelectParameter(param)}
                          className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors cursor-pointer disabled:cursor-not-allowed ${
                            isSelected
                              ? 'border border-[#d98a5c]/45 bg-[#d98a5c]/15 text-[#eceef2]'
                              : 'border border-transparent text-[#cfd4de] hover:bg-white/[0.05]'
                          }`}
                        >
                          <span className="min-w-0 truncate font-medium">
                            {param.label || param.id}
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            {isParameterDeprecated(param) && (
                              <span
                                data-lifecycle-status="deprecated"
                                className="rounded border border-rose-400/35 bg-rose-500/15 px-1 py-0.5 font-mono text-[9px] text-rose-200"
                              >
                                Deprecated
                              </span>
                            )}
                            {isParameterUnbound(param) && (
                              <span
                                data-binding-status="unbound"
                                className="rounded border border-amber-300/30 bg-amber-400/10 px-1 py-0.5 font-mono text-[9px] text-amber-200"
                              >
                                Unbound
                              </span>
                            )}
                            <span className="font-mono text-[10px] text-[#8c93a0]">
                              {param.type}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>

          {/* Right Column: Selected Parameter Details (Definition, Deletion Safety & Lifecycle) */}
          <div data-parameter-detail-pane="true" className="min-w-0 space-y-3">
          {/* Selected Parameter Definition Form */}
          {selectedParam && formValues && (
            <form
              onSubmit={handleSubmit}
              noValidate
              aria-label={`Edit parameter ${selectedParam.id}`}
              className="space-y-3 rounded-lg border border-white/10 bg-white/[0.02] p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2">
                <h3 className="text-[11px] font-semibold uppercase tracking-wide text-[#dce0e8]">
                  Definition &amp; Constraints
                </h3>
                {editable && (
                  <span
                    data-parameter-definition-state={
                      saving
                        ? 'saving'
                        : conflict
                          ? 'conflict'
                          : saveError
                            ? 'error'
                            : isDirty
                              ? 'unsaved'
                              : 'saved'
                    }
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      conflict
                        ? 'border border-amber-400/40 bg-amber-500/15 text-amber-200'
                        : saveError
                          ? 'border border-red-400/35 bg-red-500/15 text-red-200'
                          : saving
                            ? 'border border-sky-400/35 bg-sky-500/15 text-sky-200'
                            : isDirty
                              ? 'border border-[#d98a5c]/40 bg-[#d98a5c]/15 text-[#f1c4a8]'
                              : 'border border-emerald-400/25 bg-emerald-500/10 text-emerald-200'
                    }`}
                  >
                    {saving
                      ? 'Saving…'
                      : conflict
                        ? 'Conflict'
                        : saveError
                          ? 'Error'
                          : isDirty
                            ? 'Unsaved'
                            : 'Saved'}
                  </span>
                )}
              </div>
              {/* Read-only Parameter Identity Metadata */}
              <div className="rounded-md border border-white/5 bg-[#121418]/75 px-2.5 py-2 text-[10px] text-[#949aa6]">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span>
                    ID:{' '}
                    <span className="font-mono text-[#eceef2]">{selectedParam.id}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      data-lifecycle-status={selectedParamDeprecated ? 'deprecated' : 'active'}
                      className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-medium ${
                        selectedParamDeprecated
                          ? 'border border-rose-400/35 bg-rose-500/15 text-rose-200'
                          : 'border border-emerald-400/25 bg-emerald-500/10 text-emerald-200'
                      }`}
                    >
                      {selectedParamDeprecated ? 'Deprecated' : 'Active'}
                    </span>
                    <span
                      data-binding-status={isParameterUnbound(selectedParam) ? 'unbound' : 'bound'}
                      className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-medium ${
                        isParameterUnbound(selectedParam)
                          ? 'border border-amber-300/30 bg-amber-400/10 text-amber-200'
                          : 'border border-white/15 bg-white/[0.04] text-[#cfd4de]'
                      }`}
                    >
                      {isParameterUnbound(selectedParam) ? 'Unbound' : 'Bound'}
                    </span>
                    <span>
                      Type:{' '}
                      <span className="font-mono text-[#f1c4a8]">{selectedParam.type}</span>
                    </span>
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span>
                    Lifecycle:{' '}
                    <span
                      className={`font-mono ${
                        selectedParamDeprecated ? 'text-rose-200' : 'text-emerald-200'
                      }`}
                    >
                      {selectedParamDeprecated ? 'Deprecated' : 'Active'}
                    </span>
                  </span>
                  {selectedParamDeprecated && selectedParam.replacementParameter && (
                    <span>
                      Replacement:{' '}
                      <span className="font-mono text-[#eceef2]">
                        {selectedReplacementParam
                          ? `${selectedReplacementParam.label} (${selectedParam.replacementParameter})`
                          : selectedParam.replacementParameter}
                      </span>
                    </span>
                  )}
                  <span>
                    Scope:{' '}
                    <span className="font-mono text-[#cfd4de]">{selectedParam.scope}</span>
                  </span>
                  <span>
                    Binding:{' '}
                    <span
                      className={`font-mono ${
                        isParameterUnbound(selectedParam)
                          ? 'text-amber-200'
                          : 'text-[#cfd4de]'
                      }`}
                    >
                      {isParameterUnbound(selectedParam) ? 'Unbound' : 'Bound'}
                    </span>
                  </span>
                  {selectedParam.component && (
                    <span>
                      Component:{' '}
                      <span className="font-mono text-[#cfd4de]">
                        {selectedParam.component}
                      </span>
                    </span>
                  )}
                  {selectedParam.affectsComponents &&
                    selectedParam.affectsComponents.length > 0 && (
                      <span>
                        Affects:{' '}
                        <span className="font-mono text-[#cfd4de]">
                          {selectedParam.affectsComponents.join(', ')}
                        </span>
                      </span>
                    )}
                  {selectedParam.type === 'vector' && (
                    <span>
                      Dimensions:{' '}
                      <span className="font-mono text-[#cfd4de]">
                        {selectedParam.vectorSize ?? formValues.defaultVector.length}
                      </span>
                    </span>
                  )}
                </div>
                {isParameterUnbound(selectedParam) && (
                  <p className="mt-1.5 text-[10px] text-amber-200/80">
                    Unbound parameter: does not modify generated 3D geometry.
                  </p>
                )}
              </div>

              {/* Label */}
              <div>
                <div className="flex items-baseline justify-between gap-2">
                  <label
                    htmlFor="draft-param-label"
                    className="text-[11px] font-medium text-[#dce0e8]"
                  >
                    Label <span className="text-[#d98a5c]" aria-hidden="true">*</span>
                  </label>
                  <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
                    {formValues.label.trim().length}/{MAX_PARAM_LABEL_LENGTH}
                  </span>
                </div>
                <input
                  id="draft-param-label"
                  name="label"
                  type="text"
                  value={formValues.label}
                  disabled={inputsDisabled}
                  required
                  aria-invalid={Boolean(labelError)}
                  aria-describedby={labelError ? 'draft-param-label-error' : undefined}
                  onChange={(e) => updateField('label', e.target.value, 'label')}
                  className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] placeholder:text-[#6f7682] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                />
                {labelError && (
                  <p
                    id="draft-param-label-error"
                    role="alert"
                    className="mt-1 text-[11px] text-red-300"
                  >
                    {labelError}
                  </p>
                )}
              </div>

              {/* Description */}
              <div>
                <div className="flex items-baseline justify-between gap-2">
                  <label
                    htmlFor="draft-param-description"
                    className="text-[11px] font-medium text-[#dce0e8]"
                  >
                    Description
                  </label>
                  <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
                    {formValues.description.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().length}
                    /{MAX_PARAM_DESCRIPTION_LENGTH}
                  </span>
                </div>
                <textarea
                  id="draft-param-description"
                  name="description"
                  rows={2}
                  value={formValues.description}
                  disabled={inputsDisabled}
                  aria-invalid={Boolean(descriptionError)}
                  aria-describedby={
                    descriptionError ? 'draft-param-description-error' : undefined
                  }
                  onChange={(e) =>
                    updateField('description', e.target.value, 'description')
                  }
                  placeholder="Describe what this parameter controls (optional)"
                  className="mt-1 w-full resize-y rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs leading-relaxed text-[#eceef2] placeholder:text-[#6f7682] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                />
                {descriptionError && (
                  <p
                    id="draft-param-description-error"
                    role="alert"
                    className="mt-1 text-[11px] text-red-300"
                  >
                    {descriptionError}
                  </p>
                )}
              </div>

              {/* Category & Display Order */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label
                    htmlFor="draft-param-category"
                    className="text-[11px] font-medium text-[#dce0e8]"
                  >
                    Category
                  </label>
                  <select
                    id="draft-param-category"
                    name="category"
                    value={formValues.category}
                    disabled={inputsDisabled}
                    aria-invalid={Boolean(categoryError)}
                    aria-describedby={
                      categoryError ? 'draft-param-category-error' : undefined
                    }
                    onChange={(e) => updateField('category', e.target.value, 'category')}
                    className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                  >
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.label}
                      </option>
                    ))}
                  </select>
                  {categoryError && (
                    <p
                      id="draft-param-category-error"
                      role="alert"
                      className="mt-1 text-[11px] text-red-300"
                    >
                      {categoryError}
                    </p>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="draft-param-order"
                    className="text-[11px] font-medium text-[#dce0e8]"
                  >
                    Display Order
                  </label>
                  <input
                    id="draft-param-order"
                    name="order"
                    type="text"
                    inputMode="numeric"
                    value={formValues.order}
                    disabled={inputsDisabled}
                    aria-invalid={Boolean(orderError)}
                    aria-describedby={orderError ? 'draft-param-order-error' : undefined}
                    onChange={(e) => updateField('order', e.target.value, 'order')}
                    placeholder={`0–${MAX_PARAM_ORDER}`}
                    className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                  />
                  {orderError && (
                    <p
                      id="draft-param-order-error"
                      role="alert"
                      className="mt-1 text-[11px] text-red-300"
                    >
                      {orderError}
                    </p>
                  )}
                </div>
              </div>

              {/* Type-Specific Constraints: Numeric Bounds (float, integer, vector) */}
              {hasNumericBounds(selectedParam.type) && (
                <div className="space-y-2.5">
                  <div className="grid grid-cols-3 gap-2">
                    <div className="min-w-0">
                      <label
                        htmlFor="draft-param-min"
                        className="text-[11px] font-medium text-[#dce0e8]"
                      >
                        Min
                      </label>
                      <input
                        id="draft-param-min"
                        name="min"
                        type="text"
                        inputMode="decimal"
                        value={formValues.min}
                        disabled={inputsDisabled}
                        aria-invalid={Boolean(minError)}
                        aria-describedby={minError ? 'draft-param-min-error' : undefined}
                        onChange={(e) => {
                          setFormValues((prev) =>
                            prev ? { ...prev, min: e.target.value } : prev
                          );
                          setServerFieldErrors((prev) => ({
                            ...prev,
                            min: undefined,
                            max: undefined,
                            default: undefined,
                          }));
                          setSaveError(null);
                          setSaveSuccess(null);
                        }}
                        className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="draft-param-max"
                        className="text-[11px] font-medium text-[#dce0e8]"
                      >
                        Max
                      </label>
                      <input
                        id="draft-param-max"
                        name="max"
                        type="text"
                        inputMode="decimal"
                        value={formValues.max}
                        disabled={inputsDisabled}
                        aria-invalid={Boolean(maxError)}
                        aria-describedby={maxError ? 'draft-param-max-error' : undefined}
                        onChange={(e) => {
                          setFormValues((prev) =>
                            prev ? { ...prev, max: e.target.value } : prev
                          );
                          setServerFieldErrors((prev) => ({
                            ...prev,
                            min: undefined,
                            max: undefined,
                            default: undefined,
                          }));
                          setSaveError(null);
                          setSaveSuccess(null);
                        }}
                        className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="draft-param-step"
                        className="text-[11px] font-medium text-[#dce0e8]"
                      >
                        Step
                      </label>
                      <input
                        id="draft-param-step"
                        name="step"
                        type="text"
                        inputMode="decimal"
                        value={formValues.step}
                        disabled={inputsDisabled}
                        aria-invalid={Boolean(stepError)}
                        aria-describedby={stepError ? 'draft-param-step-error' : undefined}
                        onChange={(e) => updateField('step', e.target.value, 'step')}
                        className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                      />
                    </div>
                  </div>

                  {minError && (
                    <p
                      id="draft-param-min-error"
                      role="alert"
                      className="text-[11px] text-red-300"
                    >
                      {minError}
                    </p>
                  )}
                  {maxError && maxError !== minError && (
                    <p
                      id="draft-param-max-error"
                      role="alert"
                      className="text-[11px] text-red-300"
                    >
                      {maxError}
                    </p>
                  )}
                  {stepError && (
                    <p
                      id="draft-param-step-error"
                      role="alert"
                      className="text-[11px] text-red-300"
                    >
                      {stepError}
                    </p>
                  )}
                </div>
              )}

              {/* Type-Specific Default Value */}
              {(selectedParam.type === 'float' || selectedParam.type === 'integer') && (
                <div>
                  <label
                    htmlFor="draft-param-default"
                    className="text-[11px] font-medium text-[#dce0e8]"
                  >
                    Default Value
                  </label>
                  <input
                    id="draft-param-default"
                    name="default"
                    type="text"
                    inputMode="decimal"
                    value={formValues.defaultText}
                    disabled={inputsDisabled}
                    aria-invalid={Boolean(defaultError)}
                    aria-describedby={
                      defaultError ? 'draft-param-default-error' : undefined
                    }
                    onChange={(e) =>
                      updateField('defaultText', e.target.value, 'default')
                    }
                    className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                  />
                  {defaultError && (
                    <p
                      id="draft-param-default-error"
                      role="alert"
                      className="mt-1 text-[11px] text-red-300"
                    >
                      {defaultError}
                    </p>
                  )}
                </div>
              )}

              {selectedParam.type === 'boolean' && (
                <div>
                  <label
                    htmlFor="draft-param-default-boolean"
                    className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-[#121418] px-2.5 py-2 text-xs text-[#eceef2]"
                  >
                    <span className="font-medium text-[#dce0e8]">Default Value</span>
                    <span className="inline-flex items-center gap-2">
                      <span className="font-mono text-[11px] text-[#949aa6]">
                        {formValues.defaultBoolean ? 'true' : 'false'}
                      </span>
                      <input
                        id="draft-param-default-boolean"
                        name="default"
                        type="checkbox"
                        checked={formValues.defaultBoolean}
                        disabled={inputsDisabled}
                        onChange={(e) =>
                          updateField('defaultBoolean', e.target.checked, 'default')
                        }
                        className="h-4 w-4 accent-[#d98a5c] disabled:opacity-60"
                      />
                    </span>
                  </label>
                  {defaultError && (
                    <p
                      id="draft-param-default-error"
                      role="alert"
                      className="mt-1 text-[11px] text-red-300"
                    >
                      {defaultError}
                    </p>
                  )}
                </div>
              )}

              {selectedParam.type === 'enum' && (
                <div>
                  <label
                    htmlFor="draft-param-default-enum"
                    className="text-[11px] font-medium text-[#dce0e8]"
                  >
                    Default Option
                  </label>
                  <select
                    id="draft-param-default-enum"
                    name="default"
                    value={formValues.defaultText}
                    disabled={inputsDisabled}
                    aria-invalid={Boolean(defaultError)}
                    aria-describedby={
                      defaultError ? 'draft-param-default-error' : undefined
                    }
                    onChange={(e) =>
                      updateField('defaultText', e.target.value, 'default')
                    }
                    className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                  >
                    {(selectedParam.options ?? []).map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label} ({opt.value})
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-[10px] text-[#7c8390]">
                    Existing options:{' '}
                    {(selectedParam.options ?? []).map((o) => o.value).join(', ') || 'None'}
                  </p>
                  {defaultError && (
                    <p
                      id="draft-param-default-error"
                      role="alert"
                      className="mt-1 text-[11px] text-red-300"
                    >
                      {defaultError}
                    </p>
                  )}
                </div>
              )}

              {selectedParam.type === 'color' && (
                <div>
                  <label
                    htmlFor="draft-param-default-color"
                    className="text-[11px] font-medium text-[#dce0e8]"
                  >
                    Default Color
                  </label>
                  <div className="mt-1 flex items-center gap-2">
                    <input
                      type="color"
                      aria-label="Pick default color"
                      value={
                        HEX_COLOR_RE.test(formValues.defaultText.trim())
                          ? formValues.defaultText.trim()
                          : '#808080'
                      }
                      disabled={inputsDisabled}
                      onChange={(e) =>
                        updateField('defaultText', e.target.value, 'default')
                      }
                      className="h-8 w-10 shrink-0 cursor-pointer rounded border border-white/10 bg-[#121418] p-0.5 disabled:cursor-not-allowed disabled:opacity-60"
                    />
                    <input
                      id="draft-param-default-color"
                      name="default"
                      type="text"
                      value={formValues.defaultText}
                      disabled={inputsDisabled}
                      aria-invalid={Boolean(defaultError)}
                      aria-describedby={
                        defaultError ? 'draft-param-default-error' : undefined
                      }
                      onChange={(e) =>
                        updateField('defaultText', e.target.value, 'default')
                      }
                      placeholder="#RRGGBB"
                      className="min-w-0 flex-1 rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                    />
                  </div>
                  {defaultError && (
                    <p
                      id="draft-param-default-error"
                      role="alert"
                      className="mt-1 text-[11px] text-red-300"
                    >
                      {defaultError}
                    </p>
                  )}
                </div>
              )}

              {selectedParam.type === 'vector' && (
                <div>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-[11px] font-medium text-[#dce0e8]">
                      Default Vector
                    </span>
                    <span className="font-mono text-[10px] text-[#7c8390]">
                      {formValues.defaultVector.length}D (fixed)
                    </span>
                  </div>
                  <div
                    className={`mt-1 grid gap-2 ${
                      formValues.defaultVector.length <= 1
                        ? 'grid-cols-1'
                        : formValues.defaultVector.length === 2
                          ? 'grid-cols-2'
                          : formValues.defaultVector.length === 3
                            ? 'grid-cols-3'
                            : 'grid-cols-4'
                    }`}
                  >
                    {formValues.defaultVector.map((axisVal, idx) => {
                      const axisLabel =
                        VECTOR_AXIS_LABELS[idx] ?? `[${idx}]`;
                      return (
                        <div key={idx}>
                          <label
                            htmlFor={`draft-param-vector-${idx}`}
                            className="block text-[10px] font-mono text-[#8c93a0]"
                          >
                            {axisLabel}
                          </label>
                          <input
                            id={`draft-param-vector-${idx}`}
                            type="text"
                            inputMode="decimal"
                            value={axisVal}
                            disabled={inputsDisabled}
                            aria-invalid={Boolean(defaultError)}
                            onChange={(e) => {
                              const nextVec = [...formValues.defaultVector];
                              nextVec[idx] = e.target.value;
                              updateField('defaultVector', nextVec, 'default');
                            }}
                            className="mt-0.5 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                          />
                        </div>
                      );
                    })}
                  </div>
                  {defaultError && (
                    <p
                      id="draft-param-default-error"
                      role="alert"
                      className="mt-1 text-[11px] text-red-300"
                    >
                      {defaultError}
                    </p>
                  )}
                </div>
              )}

              {selectedParam.type === 'string' && (
                <div>
                  <div className="flex items-baseline justify-between gap-2">
                    <label
                      htmlFor="draft-param-default-string"
                      className="text-[11px] font-medium text-[#dce0e8]"
                    >
                      Default String
                    </label>
                    <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
                      {formValues.defaultText.length}/{MAX_PARAM_STRING_DEFAULT_LENGTH}
                    </span>
                  </div>
                  <input
                    id="draft-param-default-string"
                    name="default"
                    type="text"
                    value={formValues.defaultText}
                    disabled={inputsDisabled}
                    aria-invalid={Boolean(defaultError)}
                    aria-describedby={
                      defaultError ? 'draft-param-default-error' : undefined
                    }
                    onChange={(e) =>
                      updateField('defaultText', e.target.value, 'default')
                    }
                    className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                  />
                  {defaultError && (
                    <p
                      id="draft-param-default-error"
                      role="alert"
                      className="mt-1 text-[11px] text-red-300"
                    >
                      {defaultError}
                    </p>
                  )}
                </div>
              )}

              {/* Optimistic Concurrency Conflict Recovery Panel */}
              {editable && conflict && (
                <div
                  role="alert"
                  aria-label="Draft parameter conflict"
                  className="rounded-lg border border-amber-400/35 bg-amber-500/10 p-3 text-[11px] leading-relaxed text-amber-100"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-amber-200">
                        Draft updated elsewhere
                      </p>
                      <p className="mt-0.5 text-amber-100/90">{conflict.message}</p>
                    </div>
                  </div>

                  {latestConflictParam && (
                    <div className="mt-2.5 rounded-md border border-white/10 bg-[#121418]/80 px-2.5 py-2 text-[10px] text-[#cfd4de]">
                      <p className="font-semibold uppercase tracking-wide text-[#949aa6]">
                        Latest saved parameter
                      </p>
                      <p className="mt-1">
                        <span className="text-[#8c93a0]">Label: </span>
                        <span className="font-medium text-[#eceef2]">
                          {latestConflictParam.label}
                        </span>
                      </p>
                      <p className="mt-0.5">
                        <span className="text-[#8c93a0]">Category / Order: </span>
                        <span className="font-mono">
                          {latestConflictParam.category} / {latestConflictParam.order}
                        </span>
                      </p>
                      {hasNumericBounds(latestConflictParam.type) && (
                        <p className="mt-0.5">
                          <span className="text-[#8c93a0]">Bounds: </span>
                          <span className="font-mono">
                            min {latestConflictParam.min ?? '—'} · max{' '}
                            {latestConflictParam.max ?? '—'} · step{' '}
                            {latestConflictParam.step ?? '—'}
                          </span>
                        </p>
                      )}
                      <p className="mt-0.5">
                        <span className="text-[#8c93a0]">Default: </span>
                        <span className="font-mono text-[#eceef2]">
                          {formatParameterValueSummary(latestConflictParam.default)}
                        </span>
                      </p>
                    </div>
                  )}

                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleReloadLatest}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-amber-300/35 bg-amber-400/15 px-2.5 py-1.5 text-[11px] font-medium text-amber-100 hover:bg-amber-400/25 disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>{reloading ? 'Reloading…' : 'Reload latest'}</span>
                    </button>

                    <button
                      type="button"
                      disabled={!canRetryConflict}
                      aria-disabled={!canRetryConflict}
                      onClick={handleRetryWithMyEdits}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#d98a5c] px-2.5 py-1.5 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/[0.06] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Save className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span>{saving ? 'Saving…' : 'Retry with my edits'}</span>
                    </button>
                  </div>
                </div>
              )}

              {/* General Error Feedback */}
              {saveError && !conflict && (
                <div
                  role="alert"
                  className="rounded-lg border border-red-400/30 bg-[#26181b]/80 px-2.5 py-2 text-[11px] leading-relaxed text-red-200"
                >
                  {saveError}
                </div>
              )}

              {saveSuccess && !isDirty && !conflict && (
                <div
                  role="status"
                  className="flex items-center gap-1.5 rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200"
                >
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{saveSuccess}</span>
                </div>
              )}

              {/* Save / Discard Actions (Drafts only) */}
              {editable && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="submit"
                    disabled={!canSave}
                    aria-disabled={!canSave}
                    className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#d98a5c] px-3 py-1.5 text-xs font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/[0.06] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                  >
                    <Save className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>{saving ? 'Saving…' : 'Save'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={!canDiscard}
                    aria-disabled={!canDiscard}
                    onClick={handleDiscard}
                    className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-[#cfd4de] hover:bg-white/[0.08] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
                  >
                    <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>Discard</span>
                  </button>
                </div>
              )}

              {/* Safe Parameter Deletion (Editable Drafts Only, collapsible when blocked/routine) */}
              {deletionUi.visible && (
                <details
                  open={Boolean(
                    deleteConfirmOpen ||
                      deleteConflict ||
                      deleteError ||
                      deletionUi.enabled ||
                      deletionUi.safetyStatus === 'error'
                  )}
                  aria-label="Parameter deletion safety"
                  className="mt-2 rounded-lg border border-white/10 bg-[#121418]/75 p-2.5"
                >
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      {deletionUi.safetyStatus === 'potentially_safe' ? (
                        <ShieldCheck
                          className="h-3.5 w-3.5 shrink-0 text-emerald-300"
                          aria-hidden="true"
                        />
                      ) : (
                        <ShieldAlert
                          className={`h-3.5 w-3.5 shrink-0 ${
                            deletionUi.safetyStatus === 'caution'
                              ? 'text-amber-300'
                              : 'text-[#8c93a0]'
                          }`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="text-[11px] font-medium text-[#dce0e8]">
                        Deletion Safety
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span
                        data-deletion-safety={deletionUi.safetyStatus}
                        className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-medium uppercase tracking-wide ${
                          deletionUi.safetyStatus === 'potentially_safe'
                            ? 'border border-emerald-400/30 bg-emerald-500/15 text-emerald-200'
                            : deletionUi.safetyStatus === 'caution'
                              ? 'border border-amber-400/35 bg-amber-500/15 text-amber-200'
                              : deletionUi.safetyStatus === 'loading'
                                ? 'border border-white/15 bg-white/[0.05] text-[#949aa6]'
                                : 'border border-red-400/30 bg-red-500/15 text-red-200'
                        }`}
                      >
                        {deletionUi.safetyStatus === 'potentially_safe'
                          ? 'Potentially Safe'
                          : deletionUi.safetyStatus === 'caution'
                            ? 'Caution'
                            : deletionUi.safetyStatus === 'loading'
                              ? 'Checking…'
                              : deletionUi.safetyStatus === 'error'
                                ? 'Error'
                                : 'Blocked'}
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={(e) => {
                          e.preventDefault();
                          handleRefreshDependencies();
                        }}
                        title="Re-run dependency analysis"
                        aria-label="Refresh dependency analysis"
                        className="rounded p-1 text-[#8c93a0] hover:bg-white/[0.06] hover:text-[#eceef2] disabled:opacity-45 cursor-pointer disabled:cursor-not-allowed"
                      >
                        <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  </summary>
                  <div className="mt-2 space-y-2">

                  {/* Deletion Revision Conflict Recovery (NEVER auto-retries) */}
                  {deleteConflict && (
                    <div
                      role="alert"
                      aria-label="Draft parameter deletion conflict"
                      className="rounded-md border border-amber-400/35 bg-amber-500/10 p-2.5 text-[11px] leading-relaxed text-amber-100"
                    >
                      <div className="flex items-start gap-2">
                        <AlertTriangle
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold text-amber-200">
                            Draft updated elsewhere
                          </p>
                          <p className="mt-0.5 text-amber-100/90">
                            {deleteConflict.message}
                          </p>
                          <p className="mt-1 text-[10px] text-amber-200/80">
                            Nothing was deleted. Reload the latest draft to re-run dependency
                            analysis; confirmation is required again before deleting.
                          </p>
                        </div>
                      </div>
                      <div className="mt-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={handleReloadAfterDeleteConflict}
                          className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-amber-300/35 bg-amber-400/15 px-2.5 py-1.5 text-[11px] font-medium text-amber-100 hover:bg-amber-400/25 disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
                        >
                          <RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>{reloading ? 'Reloading…' : 'Reload latest'}</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Deletion Error Feedback */}
                  {deleteError && !deleteConflict && (
                    <div
                      role="alert"
                      className="rounded-md border border-red-400/30 bg-[#26181b]/80 px-2.5 py-2 text-[11px] leading-relaxed text-red-200"
                    >
                      {deleteError}
                    </div>
                  )}

                  {/* Explicit User Confirmation Dialog */}
                  {deleteConfirmOpen && !deleteConflict ? (
                    <div
                      role="alertdialog"
                      aria-label="Confirm parameter deletion"
                      className="space-y-2 rounded-md border border-red-400/35 bg-red-500/10 p-2.5 text-[11px] text-red-100"
                    >
                      <p className="font-semibold text-red-200">
                        Confirm parameter deletion
                      </p>
                      <p className="leading-relaxed text-red-100/90">
                        Permanently remove unbound parameter{' '}
                        <span className="font-semibold text-white">
                          {selectedParam.label || selectedParam.id}
                        </span>{' '}
                        (<span className="font-mono text-red-200">{selectedParam.id}</span>)
                        from this draft?
                      </p>
                      <p className="text-[10px] text-red-200/80">
                        Dependencies will be revalidated inside the transaction lock before
                        committing. Packaged models and user presets will not be modified.
                      </p>
                      <div className="flex items-center gap-2 pt-0.5">
                        <button
                          type="button"
                          disabled={deleting}
                          onClick={handleCancelDelete}
                          className="flex-1 rounded-md border border-white/15 bg-white/[0.05] px-2.5 py-1.5 text-[11px] font-medium text-[#eceef2] hover:bg-white/[0.1] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={deleting || !canDelete}
                          aria-disabled={deleting || !canDelete}
                          onClick={handleConfirmDelete}
                          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md bg-red-500/90 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-red-500 disabled:bg-white/[0.08] disabled:text-[#8c93a0] transition-colors cursor-pointer disabled:cursor-not-allowed"
                        >
                          <Trash2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>{deleting ? 'Deleting…' : 'Confirm Delete'}</span>
                        </button>
                      </div>
                    </div>
                  ) : !deleteConflict ? (
                    <div className="space-y-1.5">
                      <button
                        type="button"
                        disabled={!canDelete}
                        aria-disabled={!canDelete}
                        onClick={handleRequestDelete}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-red-400/35 bg-red-500/12 px-2.5 py-1.5 text-xs font-medium text-red-200 hover:bg-red-500/20 disabled:border-white/10 disabled:bg-white/[0.03] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                      >
                        <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>{deleting ? 'Deleting…' : 'Delete Parameter'}</span>
                      </button>

                      {!deletionUi.enabled && deletionUi.reason && (
                        <div
                          data-delete-unavailable-reason="true"
                          className="space-y-1 text-[10px] leading-relaxed text-[#949aa6]"
                        >
                          <p>{deletionUi.reason}</p>
                          {deletionUi.reasons.length > 1 && (
                            <ul className="list-disc pl-4 space-y-0.5 text-[#8c93a0]">
                              {deletionUi.reasons.slice(1).map((extraReason, idx) => (
                                <li key={idx}>{extraReason}</li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </div>
                  ) : null}
                  </div>
                </details>
              )}

              <p className="text-[10px] leading-relaxed text-[#7c8390]">
                Parameter ID, type, scope, component bindings, vector dimensions, and enum options are immutable.
              </p>
            </form>
          )}

          {/* Separate Parameter Lifecycle Section (Editable for drafts, Read-only for packaged/published) */}
          {selectedParam && lifecycleValues && (
            <section
              aria-label={
                editable
                  ? `Parameter lifecycle for ${selectedParam.id}`
                  : `Parameter lifecycle read-only for ${selectedParam.id}`
              }
              className="space-y-2.5 rounded-lg border border-white/10 bg-white/[0.02] p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-medium text-[#dce0e8]">Parameter Lifecycle</h3>
                {editable ? (
                  <span
                    className={`text-[10px] ${
                      lifecycleConflict
                        ? 'font-medium text-amber-300'
                        : isLifecycleDirty
                          ? 'font-medium text-[#f1c4a8]'
                          : 'text-[#8c93a0]'
                    }`}
                  >
                    {lifecycleSaving
                      ? 'Saving…'
                      : lifecycleConflict
                        ? 'Conflict'
                        : isLifecycleDirty
                          ? 'Unsaved lifecycle changes'
                          : selectedParamDeprecated
                            ? 'Deprecated'
                            : 'Active'}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[10px] text-[#8c93a0]">
                    <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>Read-only</span>
                  </span>
                )}
              </div>

              {!editable ? (
                <dl
                  data-lifecycle-readonly="true"
                  className="space-y-1 rounded-md border border-white/5 bg-[#121418]/75 px-2.5 py-2 text-[11px]"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <dt className="text-[#8c93a0]">Status</dt>
                    <dd
                      className={`font-mono ${
                        selectedParamDeprecated ? 'text-rose-200' : 'text-emerald-200'
                      }`}
                    >
                      {selectedParamDeprecated ? 'Deprecated' : 'Active'}
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-2">
                    <dt className="text-[#8c93a0]">Replacement</dt>
                    <dd className="font-mono text-[#cfd4de] truncate">
                      {selectedParamDeprecated && selectedParam.replacementParameter
                        ? selectedReplacementParam
                          ? `${selectedReplacementParam.label} (${selectedParam.replacementParameter})`
                          : selectedParam.replacementParameter
                        : 'None'}
                    </dd>
                  </div>
                </dl>
              ) : (
                <form
                  onSubmit={handleLifecycleSubmit}
                  noValidate
                  aria-label={`Edit lifecycle for ${selectedParam.id}`}
                  className="space-y-2.5"
                >
                  <label
                    htmlFor="draft-param-lifecycle-deprecated"
                    className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-[#121418] px-2.5 py-2 text-xs text-[#eceef2] cursor-pointer"
                  >
                    <div className="min-w-0">
                      <span className="block font-medium text-[#dce0e8]">Deprecated</span>
                      <span className="block text-[10px] text-[#8c93a0]">
                        Informational only. Keeps defaults, values, presets, and 3D geometry unchanged.
                      </span>
                    </div>
                    <input
                      id="draft-param-lifecycle-deprecated"
                      name="deprecated"
                      type="checkbox"
                      checked={lifecycleValues.deprecated}
                      disabled={busy}
                      aria-invalid={Boolean(lifecycleDeprecatedError)}
                      onChange={(e) => handleToggleDeprecated(e.target.checked)}
                      className="h-4 w-4 shrink-0 accent-[#d98a5c] disabled:opacity-60"
                    />
                  </label>
                  {lifecycleDeprecatedError && (
                    <p role="alert" className="text-[11px] text-red-300">
                      {lifecycleDeprecatedError}
                    </p>
                  )}

                  <div>
                    <div className="flex items-baseline justify-between gap-2">
                      <label
                        htmlFor="draft-param-lifecycle-replacement"
                        className="text-[11px] font-medium text-[#dce0e8]"
                      >
                        Replacement Parameter (optional)
                      </label>
                      <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
                        {compatibleReplacements.length} compatible
                      </span>
                    </div>
                    <select
                      id="draft-param-lifecycle-replacement"
                      name="replacementParameter"
                      value={
                        lifecycleValues.deprecated
                          ? lifecycleValues.replacementParameter ?? ''
                          : ''
                      }
                      disabled={busy || !lifecycleValues.deprecated}
                      aria-invalid={Boolean(lifecycleReplacementError)}
                      aria-describedby={
                        lifecycleReplacementError
                          ? 'draft-param-lifecycle-replacement-error'
                          : undefined
                      }
                      onChange={(e) => handleChangeReplacementParameter(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-55"
                    >
                      <option value="">None (no replacement)</option>
                      {lifecycleValues.deprecated &&
                        lifecycleValues.replacementParameter &&
                        !compatibleReplacements.some(
                          (c) => c.parameter.id === lifecycleValues.replacementParameter
                        ) && (
                          <option value={lifecycleValues.replacementParameter}>
                            {lifecycleValues.replacementParameter} (invalid / incompatible)
                          </option>
                        )}
                      {compatibleReplacements.map(({ parameter: cand }) => (
                        <option key={cand.id} value={cand.id}>
                          {cand.label || cand.id} ({cand.id})
                          {cand.deprecated && cand.replacementParameter
                            ? ` — Deprecated → ${cand.replacementParameter}`
                            : ''}
                        </option>
                      ))}
                    </select>
                    <p className="mt-1 text-[10px] leading-relaxed text-[#7c8390]">
                      {lifecycleValues.deprecated
                        ? compatibleReplacements.length > 0
                          ? `Filtered to ${compatibleReplacements.length} compatible same-type parameter(s) without cycles.`
                          : 'No compatible replacement parameters exist in this model.'
                        : 'Enable Deprecated to recommend a replacement parameter.'}
                    </p>
                    {lifecycleReplacementError && (
                      <p
                        id="draft-param-lifecycle-replacement-error"
                        role="alert"
                        className="mt-1 text-[11px] text-red-300"
                      >
                        {lifecycleReplacementError}
                      </p>
                    )}
                  </div>

                  {/* Lifecycle HTTP 409 Revision Conflict Recovery Panel */}
                  {lifecycleConflict && (
                    <div
                      role="alert"
                      aria-label="Draft parameter lifecycle conflict"
                      className="rounded-lg border border-amber-400/35 bg-amber-500/10 p-3 text-[11px] leading-relaxed text-amber-100"
                    >
                      <div className="flex items-start gap-2">
                        <AlertTriangle
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
                          aria-hidden="true"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="font-semibold text-amber-200">
                            Draft updated elsewhere
                          </p>
                          <p className="mt-0.5 text-amber-100/90">
                            {lifecycleConflict.message}
                          </p>
                          {lifecycleConflict.currentModelRevision && (
                            <p className="mt-1 font-mono text-[10px] text-amber-200/85 break-all">
                              Current revision: {lifecycleConflict.currentModelRevision}
                            </p>
                          )}
                        </div>
                      </div>

                      {latestLifecycleConflictParam && (
                        <div className="mt-2 rounded-md border border-white/10 bg-[#121418]/80 px-2.5 py-2 text-[10px] text-[#cfd4de]">
                          <p className="font-semibold uppercase tracking-wide text-[#949aa6]">
                            Latest saved lifecycle
                          </p>
                          <p className="mt-1">
                            <span className="text-[#8c93a0]">Status: </span>
                            <span className="font-mono text-[#eceef2]">
                              {latestLifecycleConflictParam.deprecated ? 'Deprecated' : 'Active'}
                            </span>
                          </p>
                          <p className="mt-0.5">
                            <span className="text-[#8c93a0]">Replacement: </span>
                            <span className="font-mono text-[#eceef2]">
                              {latestLifecycleConflictParam.replacementParameter ?? 'None'}
                            </span>
                          </p>
                        </div>
                      )}

                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={handleReloadAfterLifecycleConflict}
                          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md border border-amber-300/35 bg-amber-400/15 px-2.5 py-1.5 text-[11px] font-medium text-amber-100 hover:bg-amber-400/25 disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
                        >
                          <RefreshCw className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>{reloading ? 'Reloading…' : 'Reload latest'}</span>
                        </button>

                        <button
                          type="button"
                          disabled={!canRetryLifecycleConflict}
                          aria-disabled={!canRetryLifecycleConflict}
                          onClick={handleRetryLifecycleWithMyEdits}
                          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#d98a5c] px-2.5 py-1.5 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/[0.06] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                        >
                          <Save className="h-3 w-3 shrink-0" aria-hidden="true" />
                          <span>
                            {lifecycleSaving ? 'Saving…' : 'Retry with my edits'}
                          </span>
                        </button>
                      </div>
                    </div>
                  )}

                  {lifecycleError && !lifecycleConflict && (
                    <div
                      role="alert"
                      className="rounded-lg border border-red-400/30 bg-[#26181b]/80 px-2.5 py-2 text-[11px] leading-relaxed text-red-200"
                    >
                      {lifecycleError}
                    </div>
                  )}

                  {lifecycleSuccess && !isLifecycleDirty && !lifecycleConflict && (
                    <div
                      role="status"
                      className="flex items-center gap-1.5 rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200"
                    >
                      <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{lifecycleSuccess}</span>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <button
                      type="submit"
                      disabled={!canSaveLifecycle}
                      aria-disabled={!canSaveLifecycle}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#d98a5c] px-3 py-1.5 text-xs font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/[0.06] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Save className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>{lifecycleSaving ? 'Saving…' : 'Save Lifecycle'}</span>
                    </button>

                    <button
                      type="button"
                      disabled={!canDiscardLifecycle}
                      aria-disabled={!canDiscardLifecycle}
                      onClick={handleDiscardLifecycle}
                      className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-[#cfd4de] hover:bg-white/[0.08] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
                    >
                      <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>Discard Lifecycle</span>
                    </button>
                  </div>
                </form>
              )}
            </section>
          )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
