import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Check,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import {
  DraftParameterApiError,
  type CreateDraftParameterRequest,
  type CreateDraftParameterResponse,
  type ModelDetail,
  type ParameterSchema,
} from '../../api/backendClient';
import {
  MAX_ENUM_OPTIONS,
  MAX_PARAM_DESCRIPTION_LENGTH,
  MAX_PARAM_ID_LENGTH,
  MAX_PARAM_LABEL_LENGTH,
  MAX_PARAM_ORDER,
  MAX_PARAM_STRING_DEFAULT_LENGTH,
  MAX_VECTOR_SIZE,
  PARAMETER_SCOPES,
  PARAMETER_TYPES,
  applyTypeChangeToNewParameterForm,
  buildCreateDraftParameterPayload,
  createDraftParameterSubmissionGuard,
  createInitialNewParameterFormValues,
  createNewDraftParameterConflict,
  getNextParameterOrderForCategory,
  getSortedModelComponents,
  getSortedParameterCategories,
  hasNewDraftParameterInput,
  isParameterDuplicateIdError,
  isParameterRevisionConflictError,
  resizeCreateParameterVector,
  validateNewDraftParameterForm,
  type CreateDraftParameterConflict,
  type CreateDraftParameterFieldErrors,
  type CreateDraftParameterFormValues,
} from './draftParameters';

export interface DraftParameterCreateFormProps {
  modelId: string;
  detail: ModelDetail;
  loadedModelRevision: string | null;
  preferredCategoryId?: string | null;
  initialType?: ParameterSchema['type'];
  onCreateParameter?: (
    modelId: string,
    payload: CreateDraftParameterRequest
  ) => Promise<CreateDraftParameterResponse>;
  onReloadDraft?: (modelId: string) => Promise<ModelDetail | null>;
  onCreated: (response: CreateDraftParameterResponse) => void;
  onCancel: () => void;
  onDirtyChange?: (isDirty: boolean) => void;
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const VECTOR_AXIS_LABELS = ['X', 'Y', 'Z', 'W'] as const;

const TYPE_LABELS: Record<ParameterSchema['type'], string> = {
  float: 'Float (decimal number)',
  integer: 'Integer (whole number)',
  boolean: 'Boolean (true / false)',
  enum: 'Enum (fixed options)',
  color: 'Color (#RRGGBB)',
  vector: 'Vector (numeric array)',
  string: 'String (text)',
};

const SCOPE_LABELS: Record<ParameterSchema['scope'], string> = {
  component: 'Component',
  family: 'Family',
  global: 'Global',
};

export default function DraftParameterCreateForm({
  modelId,
  detail,
  loadedModelRevision,
  preferredCategoryId = null,
  initialType,
  onCreateParameter,
  onReloadDraft,
  onCreated,
  onCancel,
  onDirtyChange,
}: DraftParameterCreateFormProps) {
  const categories = useMemo(() => getSortedParameterCategories(detail), [detail]);
  const components = useMemo(() => getSortedModelComponents(detail), [detail]);

  const initialValues = useMemo(() => {
    const base = createInitialNewParameterFormValues(detail, preferredCategoryId);
    return initialType ? applyTypeChangeToNewParameterForm(base, initialType) : base;
  }, [modelId]);

  const [values, setValues] = useState<CreateDraftParameterFormValues>(initialValues);
  const [touched, setTouched] = useState<Partial<Record<keyof CreateDraftParameterFieldErrors, boolean>>>({});
  const [orderManuallyEdited, setOrderManuallyEdited] = useState(false);
  const [serverFieldErrors, setServerFieldErrors] = useState<CreateDraftParameterFieldErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [reloadNotice, setReloadNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState<CreateDraftParameterConflict | null>(null);

  const guardRef = useRef(createDraftParameterSubmissionGuard());
  const modelIdRef = useRef(modelId);
  modelIdRef.current = modelId;

  const validation = useMemo(
    () => validateNewDraftParameterForm(values, detail),
    [values, detail]
  );

  const isDirty = useMemo(
    () => Boolean(conflict) || hasNewDraftParameterInput(values, initialValues),
    [conflict, values, initialValues]
  );

  useEffect(() => {
    onDirtyChange?.(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.(false);
    };
  }, [onDirtyChange]);

  const busy = submitting || reloading;

  const canSubmit = Boolean(
    onCreateParameter &&
      loadedModelRevision &&
      !conflict &&
      validation.valid &&
      !busy
  );

  const canRetryConflict = Boolean(
    onCreateParameter &&
      conflict &&
      conflict.currentModelRevision &&
      validation.valid &&
      !busy
  );

  const markTouched = (field: keyof CreateDraftParameterFieldErrors) => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };

  const updateField = <K extends keyof CreateDraftParameterFormValues>(
    field: K,
    value: CreateDraftParameterFormValues[K],
    errorKey?: keyof CreateDraftParameterFieldErrors
  ) => {
    setValues((prev) => ({ ...prev, [field]: value }));
    if (errorKey) {
      markTouched(errorKey);
      setServerFieldErrors((prev) => ({ ...prev, [errorKey]: undefined }));
    }
    setSubmitError(null);
    setReloadNotice(null);
  };

  const handleTypeChange = (nextType: ParameterSchema['type']) => {
    setValues((prev) => applyTypeChangeToNewParameterForm(prev, nextType));
    setServerFieldErrors({});
    setSubmitError(null);
    setReloadNotice(null);
  };

  const handleCategoryChange = (nextCategoryId: string) => {
    setValues((prev) => {
      const next: CreateDraftParameterFormValues = {
        ...prev,
        category: nextCategoryId,
      };
      if (!orderManuallyEdited) {
        next.order = String(getNextParameterOrderForCategory(detail, nextCategoryId));
      }
      return next;
    });
    markTouched('category');
    setServerFieldErrors((prev) => ({ ...prev, category: undefined }));
    setSubmitError(null);
    setReloadNotice(null);
  };

  const handleScopeChange = (nextScope: ParameterSchema['scope']) => {
    setValues((prev) => ({
      ...prev,
      scope: nextScope,
      component:
        nextScope === 'global'
          ? ''
          : prev.component || components[0]?.id || '',
    }));
    markTouched('scope');
    setServerFieldErrors((prev) => ({ ...prev, scope: undefined, component: undefined }));
    setSubmitError(null);
    setReloadNotice(null);
  };

  const handleEnumOptionChange = (
    idx: number,
    key: 'value' | 'label',
    nextVal: string
  ) => {
    setValues((prev) => {
      const prevRow = prev.enumOptions[idx];
      const nextOptions = prev.enumOptions.map((row, i) =>
        i === idx ? { ...row, [key]: nextVal } : row
      );
      let nextDefault = prev.defaultText;
      if (key === 'value' && prevRow && prev.defaultText.trim() === prevRow.value.trim()) {
        nextDefault = nextVal.trim();
      }
      return {
        ...prev,
        enumOptions: nextOptions,
        defaultText: nextDefault,
      };
    });
    markTouched('options');
    setServerFieldErrors((prev) => ({ ...prev, options: undefined, default: undefined }));
    setSubmitError(null);
    setReloadNotice(null);
  };

  const handleAddEnumOption = () => {
    if (busy || values.enumOptions.length >= MAX_ENUM_OPTIONS) return;
    setValues((prev) => {
      const nextIndex = prev.enumOptions.length + 1;
      const existingVals = new Set(prev.enumOptions.map((o) => o.value.trim()));
      let candidateVal = `option_${nextIndex}`;
      let suffix = nextIndex;
      while (existingVals.has(candidateVal)) {
        suffix += 1;
        candidateVal = `option_${suffix}`;
      }
      const nextOptions = [
        ...prev.enumOptions,
        { value: candidateVal, label: `Option ${suffix}` },
      ];
      return {
        ...prev,
        enumOptions: nextOptions,
        defaultText: prev.defaultText || candidateVal,
      };
    });
    markTouched('options');
    setServerFieldErrors((prev) => ({ ...prev, options: undefined, default: undefined }));
    setSubmitError(null);
  };

  const handleRemoveEnumOption = (idx: number) => {
    if (busy) return;
    setValues((prev) => {
      const removed = prev.enumOptions[idx];
      const nextOptions = prev.enumOptions.filter((_, i) => i !== idx);
      let nextDefault = prev.defaultText;
      if (removed && prev.defaultText.trim() === removed.value.trim()) {
        nextDefault = nextOptions[0]?.value.trim() ?? '';
      }
      return {
        ...prev,
        enumOptions: nextOptions,
        defaultText: nextDefault,
      };
    });
    markTouched('options');
    setServerFieldErrors((prev) => ({ ...prev, options: undefined, default: undefined }));
    setSubmitError(null);
  };

  const executeCreate = async (expectedModelRevision: string | null) => {
    if (!onCreateParameter) return;

    const currentValidation = validateNewDraftParameterForm(values, detail);
    if (!currentValidation.valid) {
      setServerFieldErrors(currentValidation.fieldErrors);
      setSubmitError(currentValidation.summaryError);
      return;
    }

    let payload: CreateDraftParameterRequest;
    try {
      payload = buildCreateDraftParameterPayload(values, detail, expectedModelRevision);
    } catch (err) {
      setSubmitError(
        err instanceof Error
          ? err.message
          : 'Model revision token is missing. Reload the draft before creating a parameter.'
      );
      return;
    }

    const submissionKey = `${modelId}:create:${payload.parameter.id}`;
    const token = guardRef.current.tryAcquire(submissionKey);
    if (token === null) return;

    setSubmitting(true);
    setSubmitError(null);
    setReloadNotice(null);
    setServerFieldErrors({});

    try {
      const targetModelId = modelId;
      const response = await onCreateParameter(targetModelId, payload);
      if (
        guardRef.current.isCurrent(token, submissionKey) &&
        modelIdRef.current === targetModelId
      ) {
        setConflict(null);
        onCreated(response);
      }
    } catch (err) {
      if (
        guardRef.current.isCurrent(token, submissionKey) &&
        modelIdRef.current === modelId
      ) {
        if (isParameterDuplicateIdError(err)) {
          setConflict(null);
          setServerFieldErrors({
            id: err.message || `Parameter '${values.id}' already exists in this model.`,
          });
          setSubmitError(
            err.message || `Parameter '${values.id}' already exists in this model.`
          );
        } else if (isParameterRevisionConflictError(err)) {
          setConflict(createNewDraftParameterConflict(err, values));
          setSubmitError(null);
        } else {
          if (err instanceof DraftParameterApiError && err.fieldErrors) {
            setServerFieldErrors({
              id: err.fieldErrors.id,
              type: err.fieldErrors.type,
              label: err.fieldErrors.label,
              description: err.fieldErrors.description,
              category: err.fieldErrors.category,
              scope: err.fieldErrors.scope,
              component: err.fieldErrors.component,
              order: err.fieldErrors.order,
              min: err.fieldErrors.min,
              max: err.fieldErrors.max,
              step: err.fieldErrors.step,
              default: err.fieldErrors.default,
              options: err.fieldErrors.options,
              vectorSize: err.fieldErrors.vectorSize,
            });
          }
          setSubmitError(
            err instanceof Error ? err.message : 'Failed to create parameter definition.'
          );
        }
      }
    } finally {
      guardRef.current.release(token);
      setSubmitting(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || conflict) return;
    await executeCreate(loadedModelRevision);
  };

  const handleReloadLatest = async () => {
    if (busy || !onReloadDraft) return;
    const targetModelId = modelId;
    setReloading(true);
    setSubmitError(null);
    setReloadNotice(null);
    setServerFieldErrors({});

    try {
      const refreshed = await onReloadDraft(targetModelId);
      if (modelIdRef.current !== targetModelId) return;
      setConflict(null);
      const idAlreadyExists = Boolean(
        refreshed?.parameters?.some((p) => p.id === values.id)
      );
      if (idAlreadyExists) {
        const msg = `Parameter '${values.id}' already exists in the latest draft. Choose a different identifier.`;
        setServerFieldErrors({ id: msg });
        setSubmitError(msg);
      } else {
        setReloadNotice(
          'Draft reloaded to the latest revision. Review your definition and click Create Parameter.'
        );
      }
    } catch (err) {
      if (modelIdRef.current === targetModelId) {
        setSubmitError(
          err instanceof Error ? err.message : 'Failed to reload latest draft.'
        );
      }
    } finally {
      setReloading(false);
    }
  };

  const handleRetryCreate = async () => {
    if (!conflict || !conflict.currentModelRevision || busy) return;
    await executeCreate(conflict.currentModelRevision);
  };

  const fe = validation.fieldErrors;
  const idError =
    serverFieldErrors.id ??
    (touched.id || values.id.length > 0 ? fe.id : undefined);
  const labelError =
    serverFieldErrors.label ??
    (touched.label || values.label.length > 0 ? fe.label : undefined);
  const descriptionError =
    serverFieldErrors.description ?? (touched.description ? fe.description : undefined);
  const categoryError = serverFieldErrors.category ?? fe.category;
  const scopeError = serverFieldErrors.scope ?? fe.scope;
  const componentError = serverFieldErrors.component ?? fe.component;
  const orderError = serverFieldErrors.order ?? (touched.order ? fe.order : undefined);
  const minError = serverFieldErrors.min ?? fe.min;
  const maxError = serverFieldErrors.max ?? fe.max;
  const stepError = serverFieldErrors.step ?? fe.step;
  const optionsError = serverFieldErrors.options ?? fe.options;
  const vectorSizeError = serverFieldErrors.vectorSize ?? fe.vectorSize;
  const defaultError = serverFieldErrors.default ?? fe.default;

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      aria-label="Create new parameter definition"
      aria-busy={busy}
      className="mt-3 space-y-3 rounded-lg border border-[#d98a5c]/35 bg-[#16191f] p-3"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-2">
        <div className="flex items-center gap-1.5">
          <Plus className="h-3.5 w-3.5 text-[#d98a5c]" aria-hidden="true" />
          <h3 className="text-xs font-semibold text-[#eceef2]">New Parameter</h3>
          <span className="rounded border border-amber-300/30 bg-amber-400/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-200">
            Unbound
          </span>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          aria-label="Cancel creating parameter"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#949aa6] hover:bg-white/[0.06] hover:text-[#eceef2] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
        >
          <X className="h-3 w-3" aria-hidden="true" />
          <span>Cancel</span>
        </button>
      </div>

      <p className="rounded-md border border-white/5 bg-[#121418]/75 px-2.5 py-1.5 text-[10px] leading-relaxed text-[#949aa6]">
        New parameters are created as <span className="font-mono text-amber-200">Unbound</span> and do not alter generated 3D geometry until a future binding is configured.
      </p>

      {/* Parameter ID */}
      <div>
        <div className="flex items-baseline justify-between gap-2">
          <label
            htmlFor="create-param-id"
            className="text-[11px] font-medium text-[#dce0e8]"
          >
            Parameter ID <span className="text-[#d98a5c]" aria-hidden="true">*</span>
          </label>
          <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
            {values.id.length}/{MAX_PARAM_ID_LENGTH}
          </span>
        </div>
        <input
          id="create-param-id"
          name="id"
          type="text"
          value={values.id}
          disabled={busy}
          required
          placeholder="e.g. browArchHeight"
          aria-invalid={Boolean(idError)}
          aria-describedby={idError ? 'create-param-id-error' : undefined}
          onChange={(e) => updateField('id', e.target.value, 'id')}
          onBlur={() => markTouched('id')}
          className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 font-mono text-xs text-[#eceef2] placeholder:text-[#6f7682] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
        />
        {idError && (
          <p id="create-param-id-error" role="alert" className="mt-1 text-[11px] text-red-300">
            {idError}
          </p>
        )}
      </div>

      {/* Label */}
      <div>
        <div className="flex items-baseline justify-between gap-2">
          <label
            htmlFor="create-param-label"
            className="text-[11px] font-medium text-[#dce0e8]"
          >
            Label <span className="text-[#d98a5c]" aria-hidden="true">*</span>
          </label>
          <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
            {values.label.trim().length}/{MAX_PARAM_LABEL_LENGTH}
          </span>
        </div>
        <input
          id="create-param-label"
          name="label"
          type="text"
          value={values.label}
          disabled={busy}
          required
          placeholder="Human-readable label"
          aria-invalid={Boolean(labelError)}
          aria-describedby={labelError ? 'create-param-label-error' : undefined}
          onChange={(e) => updateField('label', e.target.value, 'label')}
          onBlur={() => markTouched('label')}
          className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] placeholder:text-[#6f7682] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
        />
        {labelError && (
          <p id="create-param-label-error" role="alert" className="mt-1 text-[11px] text-red-300">
            {labelError}
          </p>
        )}
      </div>

      {/* Description */}
      <div>
        <div className="flex items-baseline justify-between gap-2">
          <label
            htmlFor="create-param-description"
            className="text-[11px] font-medium text-[#dce0e8]"
          >
            Description
          </label>
          <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
            {values.description.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().length}/
            {MAX_PARAM_DESCRIPTION_LENGTH}
          </span>
        </div>
        <textarea
          id="create-param-description"
          name="description"
          rows={2}
          value={values.description}
          disabled={busy}
          placeholder="Optional description of what this parameter represents"
          aria-invalid={Boolean(descriptionError)}
          aria-describedby={descriptionError ? 'create-param-description-error' : undefined}
          onChange={(e) => updateField('description', e.target.value, 'description')}
          onBlur={() => markTouched('description')}
          className="mt-1 w-full resize-y rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs leading-relaxed text-[#eceef2] placeholder:text-[#6f7682] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
        />
        {descriptionError && (
          <p
            id="create-param-description-error"
            role="alert"
            className="mt-1 text-[11px] text-red-300"
          >
            {descriptionError}
          </p>
        )}
      </div>

      {/* Type & Category */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <div>
          <label
            htmlFor="create-param-type"
            className="text-[11px] font-medium text-[#dce0e8]"
          >
            Type <span className="text-[#d98a5c]" aria-hidden="true">*</span>
          </label>
          <select
            id="create-param-type"
            name="type"
            value={values.type}
            disabled={busy}
            onChange={(e) => handleTypeChange(e.target.value as ParameterSchema['type'])}
            className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
          >
            {PARAMETER_TYPES.map((t) => (
              <option key={t} value={t}>
                {TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label
            htmlFor="create-param-category"
            className="text-[11px] font-medium text-[#dce0e8]"
          >
            Category <span className="text-[#d98a5c]" aria-hidden="true">*</span>
          </label>
          <select
            id="create-param-category"
            name="category"
            value={values.category}
            disabled={busy || categories.length === 0}
            aria-invalid={Boolean(categoryError)}
            aria-describedby={categoryError ? 'create-param-category-error' : undefined}
            onChange={(e) => handleCategoryChange(e.target.value)}
            className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
          >
            {categories.length === 0 ? (
              <option value="">No categories available</option>
            ) : (
              categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.label} ({cat.group})
                </option>
              ))
            )}
          </select>
          {categoryError && (
            <p
              id="create-param-category-error"
              role="alert"
              className="mt-1 text-[11px] text-red-300"
            >
              {categoryError}
            </p>
          )}
        </div>
      </div>

      {/* Scope, Component & Display Order */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div>
          <label
            htmlFor="create-param-scope"
            className="text-[11px] font-medium text-[#dce0e8]"
          >
            Scope
          </label>
          <select
            id="create-param-scope"
            name="scope"
            value={values.scope}
            disabled={busy}
            aria-invalid={Boolean(scopeError)}
            onChange={(e) => handleScopeChange(e.target.value as ParameterSchema['scope'])}
            className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
          >
            {PARAMETER_SCOPES.map((sc) => (
              <option key={sc} value={sc}>
                {SCOPE_LABELS[sc]}
              </option>
            ))}
          </select>
          {scopeError && (
            <p role="alert" className="mt-1 text-[11px] text-red-300">
              {scopeError}
            </p>
          )}
        </div>

        {values.scope !== 'global' && (
          <div>
            <label
              htmlFor="create-param-component"
              className="text-[11px] font-medium text-[#dce0e8]"
            >
              Component
            </label>
            <select
              id="create-param-component"
              name="component"
              value={values.component}
              disabled={busy}
              aria-invalid={Boolean(componentError)}
              aria-describedby={componentError ? 'create-param-component-error' : undefined}
              onChange={(e) => updateField('component', e.target.value, 'component')}
              className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
            >
              <option value="">None</option>
              {components.map((comp) => (
                <option key={comp.id} value={comp.id}>
                  {comp.label || comp.id}
                </option>
              ))}
            </select>
            {componentError && (
              <p
                id="create-param-component-error"
                role="alert"
                className="mt-1 text-[11px] text-red-300"
              >
                {componentError}
              </p>
            )}
          </div>
        )}

        <div>
          <label
            htmlFor="create-param-order"
            className="text-[11px] font-medium text-[#dce0e8]"
          >
            Display Order
          </label>
          <input
            id="create-param-order"
            name="order"
            type="text"
            inputMode="numeric"
            value={values.order}
            disabled={busy}
            placeholder={`0–${MAX_PARAM_ORDER}`}
            aria-invalid={Boolean(orderError)}
            aria-describedby={orderError ? 'create-param-order-error' : undefined}
            onChange={(e) => {
              setOrderManuallyEdited(true);
              updateField('order', e.target.value, 'order');
            }}
            onBlur={() => markTouched('order')}
            className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
          />
          {orderError && (
            <p
              id="create-param-order-error"
              role="alert"
              className="mt-1 text-[11px] text-red-300"
            >
              {orderError}
            </p>
          )}
        </div>
      </div>

      {/* Type-Specific Fields: Float / Integer */}
      {(values.type === 'float' || values.type === 'integer') && (
        <div className="space-y-2.5">
          <div className="grid grid-cols-3 gap-2">
            <div>
              <label
                htmlFor="create-param-min"
                className="text-[11px] font-medium text-[#dce0e8]"
              >
                Min
              </label>
              <input
                id="create-param-min"
                name="min"
                type="text"
                inputMode="decimal"
                value={values.min}
                disabled={busy}
                aria-invalid={Boolean(minError)}
                onChange={(e) => {
                  setValues((prev) => ({ ...prev, min: e.target.value }));
                  setServerFieldErrors((prev) => ({
                    ...prev,
                    min: undefined,
                    max: undefined,
                    default: undefined,
                  }));
                  setSubmitError(null);
                }}
                className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor="create-param-max"
                className="text-[11px] font-medium text-[#dce0e8]"
              >
                Max
              </label>
              <input
                id="create-param-max"
                name="max"
                type="text"
                inputMode="decimal"
                value={values.max}
                disabled={busy}
                aria-invalid={Boolean(maxError)}
                onChange={(e) => {
                  setValues((prev) => ({ ...prev, max: e.target.value }));
                  setServerFieldErrors((prev) => ({
                    ...prev,
                    min: undefined,
                    max: undefined,
                    default: undefined,
                  }));
                  setSubmitError(null);
                }}
                className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor="create-param-step"
                className="text-[11px] font-medium text-[#dce0e8]"
              >
                Step
              </label>
              <input
                id="create-param-step"
                name="step"
                type="text"
                inputMode="decimal"
                value={values.step}
                disabled={busy}
                aria-invalid={Boolean(stepError)}
                onChange={(e) => updateField('step', e.target.value, 'step')}
                className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
              />
            </div>
          </div>

          {minError && (
            <p role="alert" className="text-[11px] text-red-300">
              {minError}
            </p>
          )}
          {maxError && maxError !== minError && (
            <p role="alert" className="text-[11px] text-red-300">
              {maxError}
            </p>
          )}
          {stepError && (
            <p role="alert" className="text-[11px] text-red-300">
              {stepError}
            </p>
          )}

          <div>
            <label
              htmlFor="create-param-default"
              className="text-[11px] font-medium text-[#dce0e8]"
            >
              Default Value <span className="text-[#d98a5c]" aria-hidden="true">*</span>
            </label>
            <input
              id="create-param-default"
              name="default"
              type="text"
              inputMode="decimal"
              value={values.defaultText}
              disabled={busy}
              aria-invalid={Boolean(defaultError)}
              aria-describedby={defaultError ? 'create-param-default-error' : undefined}
              onChange={(e) => updateField('defaultText', e.target.value, 'default')}
              className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
            />
            {defaultError && (
              <p
                id="create-param-default-error"
                role="alert"
                className="mt-1 text-[11px] text-red-300"
              >
                {defaultError}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Type-Specific Fields: Boolean */}
      {values.type === 'boolean' && (
        <div>
          <label
            htmlFor="create-param-default-boolean"
            className="flex items-center justify-between gap-2 rounded-lg border border-white/10 bg-[#121418] px-2.5 py-2 text-xs text-[#eceef2]"
          >
            <span className="font-medium text-[#dce0e8]">Default Value</span>
            <span className="inline-flex items-center gap-2">
              <span className="font-mono text-[11px] text-[#949aa6]">
                {values.defaultBoolean ? 'true' : 'false'}
              </span>
              <input
                id="create-param-default-boolean"
                name="default"
                type="checkbox"
                checked={values.defaultBoolean}
                disabled={busy}
                onChange={(e) =>
                  updateField('defaultBoolean', e.target.checked, 'default')
                }
                className="h-4 w-4 accent-[#d98a5c] disabled:opacity-60"
              />
            </span>
          </label>
        </div>
      )}

      {/* Type-Specific Fields: Enum */}
      {values.type === 'enum' && (
        <div className="space-y-2.5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-[#dce0e8]">
                Options <span className="text-[#d98a5c]" aria-hidden="true">*</span>
              </span>
              <button
                type="button"
                disabled={busy || values.enumOptions.length >= MAX_ENUM_OPTIONS}
                onClick={handleAddEnumOption}
                className="inline-flex items-center gap-1 rounded border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[10px] font-medium text-[#dce0e8] hover:bg-white/[0.08] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
              >
                <Plus className="h-2.5 w-2.5" aria-hidden="true" />
                <span>Add option</span>
              </button>
            </div>

            <div className="mt-1.5 space-y-1.5" aria-label="Enum options">
              {values.enumOptions.map((opt, idx) => (
                <div key={idx} className="flex items-center gap-1.5">
                  <input
                    id={`create-param-enum-value-${idx}`}
                    type="text"
                    value={opt.value}
                    disabled={busy}
                    placeholder="value"
                    aria-label={`Option ${idx + 1} value`}
                    onChange={(e) =>
                      handleEnumOptionChange(idx, 'value', e.target.value)
                    }
                    className="min-w-0 flex-1 rounded-md border border-white/10 bg-[#121418] px-2 py-1 font-mono text-[11px] text-[#eceef2] placeholder:text-[#6f7682] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                  />
                  <input
                    id={`create-param-enum-label-${idx}`}
                    type="text"
                    value={opt.label}
                    disabled={busy}
                    placeholder="Label"
                    aria-label={`Option ${idx + 1} label`}
                    onChange={(e) =>
                      handleEnumOptionChange(idx, 'label', e.target.value)
                    }
                    className="min-w-0 flex-1 rounded-md border border-white/10 bg-[#121418] px-2 py-1 text-[11px] text-[#eceef2] placeholder:text-[#6f7682] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
                  />
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleRemoveEnumOption(idx)}
                    aria-label={`Remove option ${idx + 1}`}
                    className="rounded p-1 text-[#8c93a0] hover:bg-white/[0.06] hover:text-red-300 disabled:opacity-40 transition-colors cursor-pointer disabled:cursor-not-allowed"
                  >
                    <Trash2 className="h-3 w-3" aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>

            {optionsError && (
              <p role="alert" className="mt-1 text-[11px] text-red-300">
                {optionsError}
              </p>
            )}
          </div>

          <div>
            <label
              htmlFor="create-param-default-enum"
              className="text-[11px] font-medium text-[#dce0e8]"
            >
              Default Option <span className="text-[#d98a5c]" aria-hidden="true">*</span>
            </label>
            <select
              id="create-param-default-enum"
              name="default"
              value={values.defaultText.trim()}
              disabled={busy || values.enumOptions.length === 0}
              aria-invalid={Boolean(defaultError)}
              onChange={(e) => updateField('defaultText', e.target.value, 'default')}
              className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
            >
              {values.enumOptions.map((opt, idx) => (
                <option key={`${opt.value}-${idx}`} value={opt.value.trim()}>
                  {(opt.label.trim() || opt.value.trim() || `Option ${idx + 1}`)} (
                  {opt.value.trim() || 'empty'})
                </option>
              ))}
            </select>
            {defaultError && (
              <p role="alert" className="mt-1 text-[11px] text-red-300">
                {defaultError}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Type-Specific Fields: Color */}
      {values.type === 'color' && (
        <div>
          <label
            htmlFor="create-param-default-color"
            className="text-[11px] font-medium text-[#dce0e8]"
          >
            Default Color <span className="text-[#d98a5c]" aria-hidden="true">*</span>
          </label>
          <div className="mt-1 flex items-center gap-2">
            <input
              type="color"
              aria-label="Pick default color"
              value={
                HEX_COLOR_RE.test(values.defaultText.trim())
                  ? values.defaultText.trim()
                  : '#808080'
              }
              disabled={busy}
              onChange={(e) => updateField('defaultText', e.target.value, 'default')}
              className="h-8 w-10 shrink-0 cursor-pointer rounded border border-white/10 bg-[#121418] p-0.5 disabled:cursor-not-allowed disabled:opacity-60"
            />
            <input
              id="create-param-default-color"
              name="default"
              type="text"
              value={values.defaultText}
              disabled={busy}
              placeholder="#RRGGBB"
              aria-invalid={Boolean(defaultError)}
              onChange={(e) => updateField('defaultText', e.target.value, 'default')}
              className="min-w-0 flex-1 rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
            />
          </div>
          {defaultError && (
            <p role="alert" className="mt-1 text-[11px] text-red-300">
              {defaultError}
            </p>
          )}
        </div>
      )}

      {/* Type-Specific Fields: Vector */}
      {values.type === 'vector' && (
        <div className="space-y-2.5">
          <div>
            <label
              htmlFor="create-param-vector-size"
              className="text-[11px] font-medium text-[#dce0e8]"
            >
              Vector Dimensions (1–{MAX_VECTOR_SIZE}){' '}
              <span className="text-[#d98a5c]" aria-hidden="true">*</span>
            </label>
            <input
              id="create-param-vector-size"
              name="vectorSize"
              type="text"
              inputMode="numeric"
              value={values.vectorSize}
              disabled={busy}
              aria-invalid={Boolean(vectorSizeError)}
              onChange={(e) => {
                setValues((prev) => resizeCreateParameterVector(prev, e.target.value));
                markTouched('vectorSize');
                setServerFieldErrors((prev) => ({
                  ...prev,
                  vectorSize: undefined,
                  default: undefined,
                }));
                setSubmitError(null);
              }}
              className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
            />
            {vectorSizeError && (
              <p role="alert" className="mt-1 text-[11px] text-red-300">
                {vectorSizeError}
              </p>
            )}
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div>
              <label
                htmlFor="create-param-min"
                className="text-[11px] font-medium text-[#dce0e8]"
              >
                Min (optional)
              </label>
              <input
                id="create-param-min"
                name="min"
                type="text"
                inputMode="decimal"
                value={values.min}
                disabled={busy}
                aria-invalid={Boolean(minError)}
                onChange={(e) => {
                  setValues((prev) => ({ ...prev, min: e.target.value }));
                  setServerFieldErrors((prev) => ({
                    ...prev,
                    min: undefined,
                    max: undefined,
                    default: undefined,
                  }));
                  setSubmitError(null);
                }}
                className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor="create-param-max"
                className="text-[11px] font-medium text-[#dce0e8]"
              >
                Max (optional)
              </label>
              <input
                id="create-param-max"
                name="max"
                type="text"
                inputMode="decimal"
                value={values.max}
                disabled={busy}
                aria-invalid={Boolean(maxError)}
                onChange={(e) => {
                  setValues((prev) => ({ ...prev, max: e.target.value }));
                  setServerFieldErrors((prev) => ({
                    ...prev,
                    min: undefined,
                    max: undefined,
                    default: undefined,
                  }));
                  setSubmitError(null);
                }}
                className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
              />
            </div>

            <div>
              <label
                htmlFor="create-param-step"
                className="text-[11px] font-medium text-[#dce0e8]"
              >
                Step (optional)
              </label>
              <input
                id="create-param-step"
                name="step"
                type="text"
                inputMode="decimal"
                value={values.step}
                disabled={busy}
                aria-invalid={Boolean(stepError)}
                onChange={(e) => updateField('step', e.target.value, 'step')}
                className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2 py-1.5 font-mono text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
              />
            </div>
          </div>

          {minError && (
            <p role="alert" className="text-[11px] text-red-300">
              {minError}
            </p>
          )}
          {maxError && maxError !== minError && (
            <p role="alert" className="text-[11px] text-red-300">
              {maxError}
            </p>
          )}
          {stepError && (
            <p role="alert" className="text-[11px] text-red-300">
              {stepError}
            </p>
          )}

          <div>
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[11px] font-medium text-[#dce0e8]">
                Default Vector <span className="text-[#d98a5c]" aria-hidden="true">*</span>
              </span>
              <span className="font-mono text-[10px] text-[#7c8390]">
                {values.defaultVector.length}D
              </span>
            </div>
            <div
              className={`mt-1 grid gap-2 ${
                values.defaultVector.length <= 1
                  ? 'grid-cols-1'
                  : values.defaultVector.length === 2
                    ? 'grid-cols-2'
                    : values.defaultVector.length === 3
                      ? 'grid-cols-3'
                      : 'grid-cols-4'
              }`}
            >
              {values.defaultVector.map((axisVal, idx) => {
                const axisLabel = VECTOR_AXIS_LABELS[idx] ?? `[${idx}]`;
                return (
                  <div key={idx}>
                    <label
                      htmlFor={`create-param-vector-${idx}`}
                      className="block font-mono text-[10px] text-[#8c93a0]"
                    >
                      {axisLabel}
                    </label>
                    <input
                      id={`create-param-vector-${idx}`}
                      type="text"
                      inputMode="decimal"
                      value={axisVal}
                      disabled={busy}
                      aria-invalid={Boolean(defaultError)}
                      onChange={(e) => {
                        const nextVec = [...values.defaultVector];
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
              <p role="alert" className="mt-1 text-[11px] text-red-300">
                {defaultError}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Type-Specific Fields: String */}
      {values.type === 'string' && (
        <div>
          <div className="flex items-baseline justify-between gap-2">
            <label
              htmlFor="create-param-default-string"
              className="text-[11px] font-medium text-[#dce0e8]"
            >
              Default String
            </label>
            <span className="font-mono tabular-nums text-[10px] text-[#7c8390]">
              {values.defaultText.length}/{MAX_PARAM_STRING_DEFAULT_LENGTH}
            </span>
          </div>
          <input
            id="create-param-default-string"
            name="default"
            type="text"
            value={values.defaultText}
            disabled={busy}
            aria-invalid={Boolean(defaultError)}
            onChange={(e) => updateField('defaultText', e.target.value, 'default')}
            className="mt-1 w-full rounded-lg border border-white/10 bg-[#121418] px-2.5 py-1.5 text-xs text-[#eceef2] focus:border-[#d98a5c]/60 focus:outline-none disabled:opacity-60"
          />
          {defaultError && (
            <p role="alert" className="mt-1 text-[11px] text-red-300">
              {defaultError}
            </p>
          )}
        </div>
      )}

      {/* Optimistic Concurrency Conflict Recovery Panel */}
      {conflict && (
        <div
          role="alert"
          aria-label="Draft parameter creation conflict"
          className="rounded-lg border border-amber-400/35 bg-amber-500/10 p-3 text-[11px] leading-relaxed text-amber-100"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle
              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-amber-200">Draft updated elsewhere</p>
              <p className="mt-0.5 text-amber-100/90">{conflict.message}</p>
              {conflict.currentModelRevision && (
                <p className="mt-1 font-mono text-[10px] text-amber-200/80 break-all">
                  Latest revision: {conflict.currentModelRevision}
                </p>
              )}
            </div>
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy || !onReloadDraft}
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
              onClick={handleRetryCreate}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md bg-[#d98a5c] px-2.5 py-1.5 text-[11px] font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/[0.06] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
            >
              <Plus className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{submitting ? 'Creating…' : 'Retry create'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Reload confirmation notice */}
      {reloadNotice && !conflict && !submitError && (
        <div
          role="status"
          className="flex items-center gap-1.5 rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] text-emerald-200"
        >
          <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{reloadNotice}</span>
        </div>
      )}

      {/* General Error Feedback */}
      {submitError && !conflict && (
        <div
          role="alert"
          className="rounded-lg border border-red-400/30 bg-[#26181b]/80 px-2.5 py-2 text-[11px] leading-relaxed text-red-200"
        >
          {submitError}
        </div>
      )}

      {/* Actions */}
      <div className="flex items-center gap-2 pt-1">
        <button
          type="submit"
          disabled={!canSubmit}
          aria-disabled={!canSubmit}
          className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#d98a5c] px-3 py-1.5 text-xs font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:bg-white/[0.06] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
        >
          <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{submitting ? 'Creating…' : 'Create Parameter'}</span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onCancel}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-medium text-[#cfd4de] hover:bg-white/[0.08] disabled:opacity-45 transition-colors cursor-pointer disabled:cursor-not-allowed"
        >
          <span>Cancel</span>
        </button>
      </div>
    </form>
  );
}
