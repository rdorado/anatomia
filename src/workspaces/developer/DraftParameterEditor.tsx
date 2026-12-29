import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Sliders,
} from 'lucide-react';
import {
  DraftParameterApiError,
  type CreateDraftParameterRequest,
  type CreateDraftParameterResponse,
  type ModelCatalogError,
  type ModelDetail,
  type ModelParameterValue,
  type ModelSummary,
  type ParameterSchema,
  type UpdateDraftParameterRequest,
  type UpdateDraftParameterResponse,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  MAX_PARAM_DESCRIPTION_LENGTH,
  MAX_PARAM_LABEL_LENGTH,
  MAX_PARAM_ORDER,
  MAX_PARAM_STRING_DEFAULT_LENGTH,
  buildUpdateDraftParameterPayload,
  createDraftParameterConflict,
  createDraftParameterSubmissionGuard,
  extractDraftModelRevision,
  extractParameterFormValues,
  getParameterReadOnlyReason,
  getParametersForCategory,
  getSortedParameterCategories,
  hasDraftParameterChanges,
  hasNumericBounds,
  isDraftParameterEditable,
  isParameterRevisionConflictError,
  isParameterUnbound,
  validateDraftParameterForm,
  type DraftParameterConflict,
  type DraftParameterFieldErrors,
  type DraftParameterFormValues,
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
  onReloadDraft?: (modelId: string) => Promise<ModelDetail | null>;
  onDirtyChange?: (isDirty: boolean) => void;
  initialCategoryId?: string | null;
  initialParameterId?: string | null;
  initialCreateMode?: boolean;
  initialCreateType?: ParameterSchema['type'];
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
  onReloadDraft,
  onDirtyChange,
  initialCategoryId = null,
  initialParameterId = null,
  initialCreateMode = false,
  initialCreateType,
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
  const [isCreating, setIsCreating] = useState<boolean>(Boolean(initialCreateMode && editable));
  const [isCreateDirty, setIsCreateDirty] = useState<boolean>(false);

  const guardRef = useRef(createDraftParameterSubmissionGuard());
  const selectedModelIdRef = useRef<string | null>(selectedModelId);
  selectedModelIdRef.current = selectedModelId;
  const selectedParameterIdRef = useRef<string | null>(selectedParameterId);
  selectedParameterIdRef.current = selectedParameterId;
  const lastModelIdRef = useRef<string | null>(selectedModelId);
  const lastParameterIdRef = useRef<string | null>(selectedParameterId);
  const conflictRef = useRef<DraftParameterConflict | null>(conflict);
  conflictRef.current = conflict;
  const dirtyRef = useRef<boolean>(false);

  const validation = useMemo(() => {
    if (!selectedParam || !formValues) return null;
    return validateDraftParameterForm(selectedParam, formValues, categories);
  }, [selectedParam, formValues, categories]);

  const isDirty = Boolean(
    editable &&
      selectedParam &&
      formValues &&
      (Boolean(conflict) || hasDraftParameterChanges(selectedParam, formValues))
  );
  dirtyRef.current = isDirty;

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
      setReloading(false);
      setIsCreating(false);
      setIsCreateDirty(false);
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
      return;
    }

    if (!conflictRef.current && !dirtyRef.current) {
      setFormValues(baseline);
      setServerFieldErrors({});
    }
  }, [baselineSignature, selectedParameterId]);

  useEffect(() => {
    if (!editable && isCreating) {
      setIsCreating(false);
      setIsCreateDirty(false);
    }
  }, [editable, isCreating]);

  const combinedDirty = Boolean(isDirty || (editable && isCreating && isCreateDirty));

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

  const busy = saving || reloading;
  const inputsDisabled = !editable || busy;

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
  };

  const handleSelectParameter = (param: ParameterSchema) => {
    if (busy || param.id === selectedParameterId) return;
    setSelectedParameterId(param.id);
    setFormValues(extractParameterFormValues(param));
    setServerFieldErrors({});
    setSaveError(null);
    setSaveSuccess(null);
    setConflict(null);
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
                conflict
                  ? 'font-medium text-amber-300'
                  : combinedDirty
                    ? 'font-medium text-[#f1c4a8]'
                    : 'text-[#8c93a0]'
              }`}
            >
              {saving
                ? 'Saving…'
                : reloading
                  ? 'Reloading…'
                  : conflict
                    ? 'Conflict detected'
                    : isCreating
                      ? isCreateDirty
                        ? 'Creating (unsaved)'
                        : 'Creating'
                      : isDirty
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
        <p className="mt-2.5 text-[11px] text-[#8c93a0]">
          This model does not define any parameters yet.
          {editable && categories.length > 0 && ' Use Add Parameter to create an unbound definition.'}
        </p>
      ) : !isCreating ? (
        <div className="mt-3 space-y-3">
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
                  {categories.length} {categories.length === 1 ? 'category' : 'categories'} ·{' '}
                  {detail.parameters.length} params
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
                className="studio-scroll mt-1.5 max-h-36 space-y-1 overflow-y-auto rounded-lg border border-white/10 bg-[#121418]/80 p-1.5"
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
                        <span className="flex shrink-0 items-center gap-1.5">
                          {isParameterUnbound(param) && (
                            <span className="rounded border border-amber-300/30 bg-amber-400/10 px-1 py-0.5 font-mono text-[9px] text-amber-200">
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

          {/* Selected Parameter Definition Form */}
          {selectedParam && formValues && (
            <form
              onSubmit={handleSubmit}
              noValidate
              aria-label={`Edit parameter ${selectedParam.id}`}
              className="space-y-3 rounded-lg border border-white/10 bg-white/[0.02] p-3"
            >
              {/* Read-only Parameter Identity Metadata */}
              <div className="rounded-md border border-white/5 bg-[#121418]/75 px-2.5 py-2 text-[10px] text-[#949aa6]">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                  <span>
                    ID:{' '}
                    <span className="font-mono text-[#eceef2]">{selectedParam.id}</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    {isParameterUnbound(selectedParam) && (
                      <span
                        data-binding-status="unbound"
                        className="rounded border border-amber-300/30 bg-amber-400/10 px-1.5 py-0.5 font-mono text-[9px] font-medium text-amber-200"
                      >
                        Unbound
                      </span>
                    )}
                    <span>
                      Type:{' '}
                      <span className="font-mono text-[#f1c4a8]">{selectedParam.type}</span>
                    </span>
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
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
                    <div>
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
                <div className="flex items-center gap-2 pt-1">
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

              <p className="text-[10px] leading-relaxed text-[#7c8390]">
                Parameter ID, type, scope, component bindings, vector dimensions, and enum options are immutable.
              </p>
            </form>
          )}
        </div>
      ) : null}
    </section>
  );
}
