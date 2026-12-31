import {
  DraftParameterApiError,
  type CategorySchema,
  type ComponentDescriptorSchema,
  type CreateDraftParameterDefinition,
  type CreateDraftParameterRequest,
  type DeleteDraftParameterRequest,
  type ModelCatalogError,
  type ModelDetail,
  type ModelParameterValue,
  type ModelSummary,
  type ParameterDependencyReport,
  type ParameterOption,
  type ParameterSchema,
  type UpdateDraftParameterChanges,
  type UpdateDraftParameterLifecycleRequest,
  type UpdateDraftParameterRequest,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  MAX_DRAFT_DESCRIPTION_LENGTH,
  MAX_DRAFT_NAME_LENGTH,
  validateDraftMetadataDescription,
} from './draftMetadata';

export const MAX_PARAM_LABEL_LENGTH = MAX_DRAFT_NAME_LENGTH; // 80
export const MAX_PARAM_DESCRIPTION_LENGTH = MAX_DRAFT_DESCRIPTION_LENGTH; // 500
export const MAX_PARAM_STRING_DEFAULT_LENGTH = 128;
export const MAX_PARAM_ORDER = 10_000;
export const MAX_PARAM_ID_LENGTH = 64;
export const MAX_ENUM_OPTIONS = 100;
export const MAX_ENUM_OPTION_LENGTH = 80;
export const MAX_VECTOR_SIZE = 16;

export const PARAMETER_TYPES: readonly ParameterSchema['type'][] = [
  'float',
  'integer',
  'boolean',
  'enum',
  'color',
  'vector',
  'string',
] as const;

export const PARAMETER_SCOPES: readonly ParameterSchema['scope'][] = [
  'component',
  'family',
  'global',
] as const;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const PARAM_ID_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export const RESERVED_PARAMETER_IDS: ReadonlySet<string> = new Set([
  'id',
  'key',
  'type',
  'scope',
  'default',
  'min',
  'max',
  'step',
  'category',
  'categories',
  'group',
  'component',
  'components',
  'affectsComponents',
  'dependencies',
  'visibleWhen',
  'options',
  'vectorSize',
  'bindingStatus',
  'order',
  'label',
  'description',
  'unit',
  'advanced',
  'leftLabel',
  'rightLabel',
  'randomize',
  'values',
  'face',
  'body',
  'resolution',
  'includeBody',
  'skinTone',
  'lipColor',
  'lipIntensity',
  'modelId',
  'modelVersion',
  'draftId',
  'revision',
  'manifestRevision',
  'modelRevision',
  'expectedRevision',
  'expectedModelRevision',
  'parameter',
  'parameters',
  'changes',
]);

const PYTHON_KEYWORDS: ReadonlySet<string> = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

const RESERVED_LITERALS_LOWER: ReadonlySet<string> = new Set([
  'none',
  'null',
  'true',
  'false',
]);

export interface DraftParameterEligibilityInput {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
}

export interface DraftParameterFormValues {
  label: string;
  description: string;
  category: string;
  order: string;
  min: string;
  max: string;
  step: string;
  defaultText: string;
  defaultBoolean: boolean;
  defaultVector: string[];
}

export interface DraftParameterFieldErrors {
  label?: string;
  description?: string;
  category?: string;
  order?: string;
  min?: string;
  max?: string;
  step?: string;
  default?: string;
}

export interface DraftParameterValidationResult {
  valid: boolean;
  normalized: {
    label: string;
    description: string;
    category: string;
    order: number;
    min?: number | null;
    max?: number | null;
    step?: number | null;
    default: ModelParameterValue;
  };
  fieldErrors: DraftParameterFieldErrors;
  summaryError: string | null;
}

export interface DraftParameterConflict {
  message: string;
  currentModelRevision: string | null;
  currentMetadata: ModelSummary | null;
  currentParameter: ParameterSchema | null;
  localValues: DraftParameterFormValues;
}

export function isDraftParameterEditable({
  selectedModelId,
  summary = null,
  detail = null,
  catalogError = null,
  selectionError = null,
}: DraftParameterEligibilityInput): boolean {
  if (!selectedModelId) return false;
  if (catalogError || selectionError) return false;
  const source = detail ?? summary;
  if (!source) return false;
  if (source.modelId !== selectedModelId) return false;
  if (source.available === false) return false;
  return source.origin === 'user-defined' && source.status === 'draft';
}

export function getParameterReadOnlyReason({
  selectedModelId,
  summary = null,
  detail = null,
  catalogError = null,
  selectionError = null,
}: DraftParameterEligibilityInput): string | null {
  if (!selectedModelId) return null;
  if (catalogError || selectionError) {
    return 'Parameter editing is unavailable while the selected model has errors.';
  }
  const source = detail ?? summary;
  if (!source) return null;
  if (source.available === false) {
    return 'Parameter editing is unavailable for models with missing runtime plugins.';
  }
  if (source.origin === 'packaged') {
    return 'Packaged models are read-only. Create a draft to edit parameter definitions.';
  }
  if (source.status === 'published') {
    return 'Published models are read-only. Create a draft to edit parameter definitions.';
  }
  if (source.status && source.status !== 'draft') {
    return `Models with status "${source.status}" are read-only.`;
  }
  if (source.origin !== 'user-defined') {
    return 'Only user-defined draft models can be edited.';
  }
  return null;
}

export function extractDraftModelRevision(
  summary?: ModelSummary | null,
  detail?: ModelDetail | null
): string | null {
  if (typeof detail?.modelRevision === 'string' && detail.modelRevision.trim().length > 0) {
    return detail.modelRevision.trim();
  }
  if (typeof summary?.modelRevision === 'string' && summary.modelRevision.trim().length > 0) {
    return summary.modelRevision.trim();
  }
  return null;
}

export function getSortedParameterCategories(detail?: ModelDetail | null): CategorySchema[] {
  if (!detail?.categories || !Array.isArray(detail.categories)) return [];
  return [...detail.categories].sort((a, b) => {
    if (a.group !== b.group) return a.group.localeCompare(b.group);
    if (a.order !== b.order) return a.order - b.order;
    return a.id.localeCompare(b.id);
  });
}

export function getParametersForCategory(
  detail: ModelDetail | null | undefined,
  categoryId: string | null | undefined
): ParameterSchema[] {
  if (!detail?.parameters || !Array.isArray(detail.parameters) || !categoryId) {
    return [];
  }
  return detail.parameters
    .filter((p) => p.category === categoryId)
    .sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order;
      return a.id.localeCompare(b.id);
    });
}

export function hasNumericBounds(type: ParameterSchema['type']): boolean {
  return type === 'float' || type === 'integer' || type === 'vector';
}

export function extractParameterFormValues(param: ParameterSchema): DraftParameterFormValues {
  const vectorValues: string[] =
    param.type === 'vector' && Array.isArray(param.default)
      ? param.default.map((n) => String(n))
      : [];

  let defaultText = '';
  if (param.type === 'float' || param.type === 'integer') {
    defaultText = typeof param.default === 'number' ? String(param.default) : '';
  } else if (param.type === 'enum' || param.type === 'color' || param.type === 'string') {
    defaultText = typeof param.default === 'string' ? param.default : '';
  }

  return {
    label: param.label ?? '',
    description: param.description ?? '',
    category: param.category ?? '',
    order: String(typeof param.order === 'number' ? param.order : 0),
    min: typeof param.min === 'number' ? String(param.min) : '',
    max: typeof param.max === 'number' ? String(param.max) : '',
    step: typeof param.step === 'number' ? String(param.step) : '',
    defaultText,
    defaultBoolean: param.type === 'boolean' ? Boolean(param.default) : false,
    defaultVector: vectorValues,
  };
}

function parseStrictFiniteNumber(raw: string): { ok: boolean; value: number } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, value: Number.NaN };
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return { ok: false, value: Number.NaN };
  return { ok: true, value: num };
}

function validateLabel(raw: string): { valid: boolean; normalized: string; error?: string } {
  const cleaned = raw.trim();
  if (!cleaned) {
    return { valid: false, normalized: '', error: 'Parameter label cannot be empty.' };
  }
  if (cleaned.length > MAX_PARAM_LABEL_LENGTH) {
    return {
      valid: false,
      normalized: cleaned,
      error: `Parameter label must be at most ${MAX_PARAM_LABEL_LENGTH} characters.`,
    };
  }
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return {
        valid: false,
        normalized: cleaned,
        error: 'Parameter label cannot contain control characters or line breaks.',
      };
    }
  }
  return { valid: true, normalized: cleaned };
}

export function validateDraftParameterForm(
  param: ParameterSchema,
  values: DraftParameterFormValues,
  categories: readonly CategorySchema[]
): DraftParameterValidationResult {
  const fieldErrors: DraftParameterFieldErrors = {};

  const labelCheck = validateLabel(values.label);
  if (!labelCheck.valid && labelCheck.error) {
    fieldErrors.label = labelCheck.error;
  }

  const descCheck = validateDraftMetadataDescription(values.description);
  if (!descCheck.valid && descCheck.error) {
    fieldErrors.description = descCheck.error;
  }

  const categoryId = values.category.trim();
  const categoryIds = new Set(categories.map((c) => c.id));
  if (!categoryId) {
    fieldErrors.category = 'Category is required.';
  } else if (categoryIds.size > 0 && !categoryIds.has(categoryId)) {
    fieldErrors.category = `Unknown category '${categoryId}'.`;
  }

  let parsedOrder = param.order;
  const orderParsed = parseStrictFiniteNumber(values.order);
  if (!orderParsed.ok || !Number.isInteger(orderParsed.value)) {
    fieldErrors.order = 'Display order must be a non-negative integer.';
  } else if (orderParsed.value < 0 || orderParsed.value > MAX_PARAM_ORDER) {
    fieldErrors.order = `Display order must be between 0 and ${MAX_PARAM_ORDER}.`;
  } else {
    parsedOrder = orderParsed.value;
  }

  let parsedMin: number | null | undefined;
  let parsedMax: number | null | undefined;
  let parsedStep: number | null | undefined;
  let parsedDefault: ModelParameterValue = param.default;

  if (hasNumericBounds(param.type)) {
    const reqInt = param.type === 'integer';

    if (values.min.trim() === '') {
      parsedMin = null;
    } else {
      const m = parseStrictFiniteNumber(values.min);
      if (!m.ok) {
        fieldErrors.min = `Minimum value must be a finite ${reqInt ? 'integer' : 'number'}.`;
      } else if (reqInt && !Number.isInteger(m.value)) {
        fieldErrors.min = 'Minimum value must be an integer.';
      } else {
        parsedMin = m.value;
      }
    }

    if (values.max.trim() === '') {
      parsedMax = null;
    } else {
      const m = parseStrictFiniteNumber(values.max);
      if (!m.ok) {
        fieldErrors.max = `Maximum value must be a finite ${reqInt ? 'integer' : 'number'}.`;
      } else if (reqInt && !Number.isInteger(m.value)) {
        fieldErrors.max = 'Maximum value must be an integer.';
      } else {
        parsedMax = m.value;
      }
    }

    if (values.step.trim() === '') {
      parsedStep = null;
    } else {
      const s = parseStrictFiniteNumber(values.step);
      if (!s.ok || s.value <= 0) {
        fieldErrors.step = 'Step must be a finite number greater than 0.';
      } else if (reqInt && !Number.isInteger(s.value)) {
        fieldErrors.step = 'Step must be a positive integer.';
      } else {
        parsedStep = s.value;
      }
    }

    if (
      !fieldErrors.min &&
      !fieldErrors.max &&
      typeof parsedMin === 'number' &&
      typeof parsedMax === 'number' &&
      parsedMin > parsedMax
    ) {
      const msg = `Minimum (${parsedMin}) cannot exceed maximum (${parsedMax}).`;
      fieldErrors.min = msg;
      fieldErrors.max = msg;
    }

    if (param.type === 'float' || param.type === 'integer') {
      const d = parseStrictFiniteNumber(values.defaultText);
      if (!d.ok) {
        fieldErrors.default = `Default value must be a finite ${reqInt ? 'integer' : 'number'}.`;
      } else if (reqInt && !Number.isInteger(d.value)) {
        fieldErrors.default = 'Default value must be an integer.';
      } else {
        parsedDefault = d.value;
        if (!fieldErrors.min && typeof parsedMin === 'number' && d.value < parsedMin) {
          fieldErrors.default = `Default value (${d.value}) cannot be less than minimum (${parsedMin}).`;
        } else if (!fieldErrors.max && typeof parsedMax === 'number' && d.value > parsedMax) {
          fieldErrors.default = `Default value (${d.value}) cannot exceed maximum (${parsedMax}).`;
        }
      }
    } else {
      // vector
      const expectedLen =
        param.vectorSize ?? (Array.isArray(param.default) ? param.default.length : 0);
      if (values.defaultVector.length !== expectedLen) {
        fieldErrors.default = `Vector dimension cannot be changed (expected ${expectedLen} values).`;
      } else {
        const nums: number[] = [];
        for (let idx = 0; idx < values.defaultVector.length; idx += 1) {
          const item = parseStrictFiniteNumber(values.defaultVector[idx] ?? '');
          if (!item.ok) {
            fieldErrors.default = `Vector component [${idx}] must be a finite number.`;
            break;
          }
          if (!fieldErrors.min && typeof parsedMin === 'number' && item.value < parsedMin) {
            fieldErrors.default = `Vector component [${idx}] (${item.value}) cannot be less than minimum (${parsedMin}).`;
            break;
          }
          if (!fieldErrors.max && typeof parsedMax === 'number' && item.value > parsedMax) {
            fieldErrors.default = `Vector component [${idx}] (${item.value}) cannot exceed maximum (${parsedMax}).`;
            break;
          }
          nums.push(item.value);
        }
        if (!fieldErrors.default) {
          parsedDefault = nums;
        }
      }
    }
  } else if (param.type === 'boolean') {
    parsedDefault = Boolean(values.defaultBoolean);
  } else if (param.type === 'enum') {
    const allowed = new Set((param.options ?? []).map((o) => o.value));
    if (!allowed.has(values.defaultText)) {
      fieldErrors.default = 'Default value must match one of the existing options.';
    } else {
      parsedDefault = values.defaultText;
    }
  } else if (param.type === 'color') {
    const trimmed = values.defaultText.trim();
    if (!HEX_COLOR_RE.test(trimmed)) {
      fieldErrors.default = 'Default color must be a valid hex color (#RRGGBB).';
    } else {
      parsedDefault = trimmed;
    }
  } else if (param.type === 'string') {
    if (values.defaultText.length > MAX_PARAM_STRING_DEFAULT_LENGTH) {
      fieldErrors.default = `Default string must be at most ${MAX_PARAM_STRING_DEFAULT_LENGTH} characters.`;
    } else {
      let hasControl = false;
      for (let i = 0; i < values.defaultText.length; i += 1) {
        const code = values.defaultText.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) {
          hasControl = true;
          break;
        }
      }
      if (hasControl) {
        fieldErrors.default = 'Default string cannot contain control characters or line breaks.';
      } else {
        parsedDefault = values.defaultText;
      }
    }
  }

  const firstError =
    fieldErrors.label ??
    fieldErrors.description ??
    fieldErrors.category ??
    fieldErrors.order ??
    fieldErrors.min ??
    fieldErrors.max ??
    fieldErrors.step ??
    fieldErrors.default ??
    null;

  return {
    valid: firstError === null,
    normalized: {
      label: labelCheck.normalized,
      description: descCheck.normalized,
      category: categoryId,
      order: parsedOrder,
      ...(hasNumericBounds(param.type)
        ? { min: parsedMin, max: parsedMax, step: parsedStep }
        : {}),
      default: parsedDefault,
    },
    fieldErrors,
    summaryError: firstError,
  };
}

export function areParameterValuesEqual(
  a: ModelParameterValue | undefined,
  b: ModelParameterValue | undefined
): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (Math.abs(a[i] - b[i]) > 1e-12) return false;
    }
    return true;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) <= 1e-12;
  }
  return false;
}

function normalizeDescription(desc: string | undefined): string {
  return (desc ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function optionalNumbersEqual(a: number | null | undefined, b: number | null | undefined): boolean {
  const normA = typeof a === 'number' ? a : null;
  const normB = typeof b === 'number' ? b : null;
  if (normA === null && normB === null) return true;
  if (normA === null || normB === null) return false;
  return Math.abs(normA - normB) <= 1e-12;
}

export function computeChangedParameterFields(
  param: ParameterSchema,
  values: DraftParameterFormValues,
  categories: readonly CategorySchema[]
): UpdateDraftParameterChanges {
  const validation = validateDraftParameterForm(param, values, categories);
  const changes: UpdateDraftParameterChanges = {};

  if (validation.normalized.label !== (param.label ?? '').trim()) {
    changes.label = validation.normalized.label;
  }
  if (validation.normalized.description !== normalizeDescription(param.description)) {
    changes.description = validation.normalized.description;
  }
  if (validation.normalized.category !== param.category) {
    changes.category = validation.normalized.category;
  }
  if (validation.normalized.order !== param.order) {
    changes.order = validation.normalized.order;
  }
  if (hasNumericBounds(param.type)) {
    if (!optionalNumbersEqual(validation.normalized.min, param.min)) {
      changes.min = validation.normalized.min ?? null;
    }
    if (!optionalNumbersEqual(validation.normalized.max, param.max)) {
      changes.max = validation.normalized.max ?? null;
    }
    if (!optionalNumbersEqual(validation.normalized.step, param.step)) {
      changes.step = validation.normalized.step ?? null;
    }
  }
  if (!areParameterValuesEqual(validation.normalized.default, param.default)) {
    changes.default = validation.normalized.default;
  }

  return changes;
}

export function hasDraftParameterChanges(
  param: ParameterSchema,
  values: DraftParameterFormValues
): boolean {
  const baseline = extractParameterFormValues(param);
  if (values.label.trim() !== baseline.label.trim()) return true;
  if (normalizeDescription(values.description) !== normalizeDescription(baseline.description)) {
    return true;
  }
  if (values.category.trim() !== baseline.category.trim()) return true;
  if (values.order.trim() !== baseline.order.trim()) {
    const parsed = parseStrictFiniteNumber(values.order);
    if (!parsed.ok || parsed.value !== param.order) return true;
  }

  if (hasNumericBounds(param.type)) {
    const checkNumField = (raw: string, orig: number | undefined): boolean => {
      const trimmed = raw.trim();
      if (trimmed === '') return typeof orig === 'number';
      const parsed = parseStrictFiniteNumber(trimmed);
      if (!parsed.ok) return true;
      return typeof orig !== 'number' || Math.abs(parsed.value - orig) > 1e-12;
    };
    if (checkNumField(values.min, param.min)) return true;
    if (checkNumField(values.max, param.max)) return true;
    if (checkNumField(values.step, param.step)) return true;

    if (param.type === 'float' || param.type === 'integer') {
      const d = parseStrictFiniteNumber(values.defaultText);
      if (!d.ok) return true;
      if (typeof param.default !== 'number' || Math.abs(d.value - param.default) > 1e-12) {
        return true;
      }
    } else {
      const baseVec = Array.isArray(param.default) ? param.default : [];
      if (values.defaultVector.length !== baseVec.length) return true;
      for (let i = 0; i < baseVec.length; i += 1) {
        const parsed = parseStrictFiniteNumber(values.defaultVector[i] ?? '');
        if (!parsed.ok || Math.abs(parsed.value - baseVec[i]) > 1e-12) return true;
      }
    }
  } else if (param.type === 'boolean') {
    if (values.defaultBoolean !== Boolean(param.default)) return true;
  } else if (param.type === 'color') {
    if (values.defaultText.trim().toLowerCase() !== String(param.default ?? '').trim().toLowerCase()) {
      return true;
    }
  } else {
    if (values.defaultText !== String(param.default ?? '')) return true;
  }

  return false;
}

export function buildUpdateDraftParameterPayload(
  param: ParameterSchema,
  values: DraftParameterFormValues,
  categories: readonly CategorySchema[],
  expectedModelRevision: string | null | undefined
): UpdateDraftParameterRequest {
  const revision = typeof expectedModelRevision === 'string' ? expectedModelRevision.trim() : '';
  if (!revision) {
    throw new Error('Model revision token is missing. Reload the draft before saving.');
  }
  const validation = validateDraftParameterForm(param, values, categories);
  if (!validation.valid) {
    throw new Error(validation.summaryError || 'Parameter definition is invalid.');
  }
  const changes = computeChangedParameterFields(param, values, categories);
  if (Object.keys(changes).length === 0) {
    throw new Error('No parameter changes to save.');
  }
  return {
    expectedModelRevision: revision,
    changes,
  };
}

export function isParameterDuplicateIdError(
  err: unknown
): err is DraftParameterApiError {
  return (
    err instanceof DraftParameterApiError &&
    err.status === 409 &&
    err.code === 'duplicate_parameter_id'
  );
}

const DELETION_BLOCKED_ERROR_CODES: ReadonlySet<string> = new Set([
  'bound_parameter_protected',
  'parameter_has_dependencies',
  'deletion_blocked_caution',
  'deletion_blocked',
  'incomplete_dependency_analysis',
]);

export function isParameterDeletionBlockedError(
  err: unknown
): err is DraftParameterApiError {
  return (
    err instanceof DraftParameterApiError &&
    err.status === 409 &&
    typeof err.code === 'string' &&
    DELETION_BLOCKED_ERROR_CODES.has(err.code)
  );
}

export function isParameterRevisionConflictError(
  err: unknown
): err is DraftParameterApiError {
  if (!(err instanceof DraftParameterApiError)) return false;
  if (err.code === 'revision_conflict') return true;
  if (err.status === 409 && !err.code) return true;
  return false;
}

export function createDraftParameterConflict(
  err: DraftParameterApiError,
  localValues: DraftParameterFormValues
): DraftParameterConflict {
  const currentMetadata = err.currentMetadata ?? null;
  const currentModelRevision =
    (typeof err.currentModelRevision === 'string' && err.currentModelRevision.trim()
      ? err.currentModelRevision.trim()
      : null) ??
    (typeof err.currentRevision === 'string' && err.currentRevision.trim()
      ? err.currentRevision.trim()
      : null) ??
    (typeof currentMetadata?.modelRevision === 'string' && currentMetadata.modelRevision.trim()
      ? currentMetadata.modelRevision.trim()
      : null);

  return {
    message:
      err.message ||
      'Draft was modified since you loaded it. Reload the latest parameter definition or retry with your changes.',
    currentModelRevision,
    currentMetadata,
    currentParameter: err.currentParameter ?? null,
    localValues: {
      ...localValues,
      defaultVector: [...localValues.defaultVector],
    },
  };
}

export interface CreateDraftParameterOptionRow {
  value: string;
  label: string;
}

export interface CreateDraftParameterFormValues {
  id: string;
  type: ParameterSchema['type'];
  label: string;
  description: string;
  category: string;
  scope: ParameterSchema['scope'];
  component: string;
  order: string;
  min: string;
  max: string;
  step: string;
  defaultText: string;
  defaultBoolean: boolean;
  enumOptions: CreateDraftParameterOptionRow[];
  vectorSize: string;
  defaultVector: string[];
}

export interface CreateDraftParameterFieldErrors extends DraftParameterFieldErrors {
  id?: string;
  type?: string;
  scope?: string;
  component?: string;
  options?: string;
  vectorSize?: string;
}

export interface CreateDraftParameterValidationResult {
  valid: boolean;
  isDuplicateId: boolean;
  normalized: CreateDraftParameterDefinition;
  fieldErrors: CreateDraftParameterFieldErrors;
  summaryError: string | null;
}

export interface CreateDraftParameterConflict {
  message: string;
  currentModelRevision: string | null;
  currentMetadata: ModelSummary | null;
  localValues: CreateDraftParameterFormValues;
}

export function isParameterUnbound(param: ParameterSchema | null | undefined): boolean {
  return param?.bindingStatus === 'unbound';
}

export function getSortedModelComponents(
  detail?: ModelDetail | null
): ComponentDescriptorSchema[] {
  if (!detail?.components || !Array.isArray(detail.components)) return [];
  return [...detail.components].sort((a, b) => a.id.localeCompare(b.id));
}

export function getNextParameterOrderForCategory(
  detail: ModelDetail | null | undefined,
  categoryId: string | null | undefined
): number {
  if (!detail?.parameters || !Array.isArray(detail.parameters)) return 0;
  if (!categoryId) return detail.parameters.length;
  const orders = detail.parameters
    .filter((p) => p.category === categoryId)
    .map((p) => (typeof p.order === 'number' ? p.order : 0));
  return orders.length > 0 ? Math.max(...orders) + 1 : 0;
}

export function createInitialNewParameterFormValues(
  detail?: ModelDetail | null,
  preferredCategoryId?: string | null
): CreateDraftParameterFormValues {
  const categories = getSortedParameterCategories(detail);
  const preferred =
    preferredCategoryId && categories.some((c) => c.id === preferredCategoryId)
      ? categories.find((c) => c.id === preferredCategoryId) ?? null
      : categories[0] ?? null;

  const categoryId = preferred?.id ?? '';
  const components = getSortedModelComponents(detail);
  const componentIdSet = new Set(components.map((c) => c.id));
  const defaultComponent =
    preferred?.component && componentIdSet.has(preferred.component)
      ? preferred.component
      : components[0]?.id ?? '';
  const defaultScope: ParameterSchema['scope'] =
    components.length > 0 ? 'component' : 'global';

  const nextOrder = getNextParameterOrderForCategory(detail, categoryId);

  return {
    id: '',
    type: 'float',
    label: '',
    description: '',
    category: categoryId,
    scope: defaultScope,
    component: defaultScope === 'global' ? '' : defaultComponent,
    order: String(nextOrder),
    min: '0',
    max: '1',
    step: '0.01',
    defaultText: '0',
    defaultBoolean: false,
    enumOptions: [
      { value: 'option_a', label: 'Option A' },
      { value: 'option_b', label: 'Option B' },
    ],
    vectorSize: '3',
    defaultVector: ['0', '0', '0'],
  };
}

export function applyTypeChangeToNewParameterForm(
  values: CreateDraftParameterFormValues,
  nextType: ParameterSchema['type']
): CreateDraftParameterFormValues {
  const base: CreateDraftParameterFormValues = {
    ...values,
    type: nextType,
    enumOptions: values.enumOptions.map((o) => ({ ...o })),
    defaultVector: [...values.defaultVector],
  };

  switch (nextType) {
    case 'float':
      return {
        ...base,
        min: '0',
        max: '1',
        step: '0.01',
        defaultText: '0',
      };
    case 'integer':
      return {
        ...base,
        min: '0',
        max: '10',
        step: '1',
        defaultText: '0',
      };
    case 'boolean':
      return {
        ...base,
        min: '',
        max: '',
        step: '',
        defaultText: '',
        defaultBoolean: false,
      };
    case 'enum': {
      const options =
        base.enumOptions.length > 0
          ? base.enumOptions
          : [
              { value: 'option_a', label: 'Option A' },
              { value: 'option_b', label: 'Option B' },
            ];
      const firstVal = options[0]?.value ?? '';
      return {
        ...base,
        min: '',
        max: '',
        step: '',
        enumOptions: options,
        defaultText: firstVal,
      };
    }
    case 'color':
      return {
        ...base,
        min: '',
        max: '',
        step: '',
        defaultText: '#808080',
      };
    case 'vector': {
      const parsedSize = Number(base.vectorSize.trim());
      const size =
        Number.isInteger(parsedSize) && parsedSize >= 1 && parsedSize <= MAX_VECTOR_SIZE
          ? parsedSize
          : 3;
      const vec = Array.from({ length: size }, (_, idx) => base.defaultVector[idx] ?? '0');
      return {
        ...base,
        min: '',
        max: '',
        step: '',
        vectorSize: String(size),
        defaultVector: vec,
      };
    }
    case 'string':
      return {
        ...base,
        min: '',
        max: '',
        step: '',
        defaultText: '',
      };
  }
}

export function resizeCreateParameterVector(
  values: CreateDraftParameterFormValues,
  nextSizeRaw: string
): CreateDraftParameterFormValues {
  const trimmed = nextSizeRaw.trim();
  const parsed = Number(trimmed);
  if (
    trimmed.length > 0 &&
    Number.isInteger(parsed) &&
    parsed >= 1 &&
    parsed <= MAX_VECTOR_SIZE
  ) {
    const nextVec = Array.from(
      { length: parsed },
      (_, idx) => values.defaultVector[idx] ?? '0'
    );
    return {
      ...values,
      vectorSize: nextSizeRaw,
      defaultVector: nextVec,
    };
  }
  return {
    ...values,
    vectorSize: nextSizeRaw,
  };
}

export function validateNewParameterId(
  rawId: string,
  existingIds: ReadonlySet<string> | readonly string[]
): { valid: boolean; isDuplicate: boolean; error?: string } {
  if (!rawId) {
    return {
      valid: false,
      isDuplicate: false,
      error: 'Parameter id is required and must be a non-empty string.',
    };
  }
  if (rawId !== rawId.trim()) {
    return {
      valid: false,
      isDuplicate: false,
      error: 'Parameter id cannot contain leading or trailing whitespace.',
    };
  }
  if (!PARAM_ID_RE.test(rawId)) {
    return {
      valid: false,
      isDuplicate: false,
      error:
        'Parameter id must start with a letter or underscore, contain only ASCII letters, digits, and underscores, and be at most 64 characters.',
    };
  }
  if (rawId.startsWith('__')) {
    return {
      valid: false,
      isDuplicate: false,
      error: "Parameter id cannot start with a double underscore ('__').",
    };
  }
  if (PYTHON_KEYWORDS.has(rawId) || RESERVED_LITERALS_LOWER.has(rawId.toLowerCase())) {
    return {
      valid: false,
      isDuplicate: false,
      error: `Parameter id '${rawId}' is a reserved keyword and cannot be used.`,
    };
  }
  if (RESERVED_PARAMETER_IDS.has(rawId)) {
    return {
      valid: false,
      isDuplicate: false,
      error: `Parameter id '${rawId}' is a reserved identifier and cannot be used.`,
    };
  }
  const idSet = existingIds instanceof Set ? existingIds : new Set(existingIds);
  if (idSet.has(rawId)) {
    return {
      valid: false,
      isDuplicate: true,
      error: `Parameter '${rawId}' already exists in this model.`,
    };
  }
  return { valid: true, isDuplicate: false };
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function validateNewDraftParameterForm(
  values: CreateDraftParameterFormValues,
  detail: ModelDetail | null | undefined
): CreateDraftParameterValidationResult {
  const fieldErrors: CreateDraftParameterFieldErrors = {};
  const existingIds = new Set((detail?.parameters ?? []).map((p) => p.id));
  const categories = detail?.categories ?? [];
  const categoryMap = new Map(categories.map((c) => [c.id, c]));
  const componentIds = new Set((detail?.components ?? []).map((c) => c.id));

  // 1. Identifier
  const idCheck = validateNewParameterId(values.id, existingIds);
  if (!idCheck.valid && idCheck.error) {
    fieldErrors.id = idCheck.error;
  }

  // 2. Type
  const isValidType = (PARAMETER_TYPES as readonly string[]).includes(values.type);
  if (!isValidType) {
    fieldErrors.type = `Parameter type must be one of: ${PARAMETER_TYPES.join(', ')}.`;
  }

  // 3. Label
  const labelCheck = validateLabel(values.label);
  if (!labelCheck.valid && labelCheck.error) {
    fieldErrors.label = labelCheck.error;
  }

  // 4. Description
  const descCheck = validateDraftMetadataDescription(values.description);
  if (!descCheck.valid && descCheck.error) {
    fieldErrors.description = descCheck.error;
  }

  // 5. Category (must belong to model.categories)
  const categoryId = values.category.trim();
  if (!categoryId) {
    fieldErrors.category = 'Category is required.';
  } else if (categories.length === 0 || !categoryMap.has(categoryId)) {
    fieldErrors.category = `Unknown category '${categoryId}'.`;
  }

  // 6. Scope
  const isValidScope = (PARAMETER_SCOPES as readonly string[]).includes(values.scope);
  if (!isValidScope) {
    fieldErrors.scope = `Scope must be one of: ${PARAMETER_SCOPES.join(', ')}.`;
  }

  // 7. Component (validated against model.components when provided and scope !== 'global')
  const rawComp = values.component.trim();
  let normalizedComponent: string | undefined;
  if (values.scope !== 'global' && rawComp.length > 0) {
    if (!componentIds.has(rawComp)) {
      fieldErrors.component = `Unknown component '${rawComp}'.`;
    } else {
      normalizedComponent = rawComp;
    }
  }

  // 8. Order
  let parsedOrder = 0;
  if (values.order.trim() === '') {
    parsedOrder = getNextParameterOrderForCategory(detail, categoryId);
  } else {
    const orderParsed = parseStrictFiniteNumber(values.order);
    if (!orderParsed.ok || !Number.isInteger(orderParsed.value)) {
      fieldErrors.order = 'Display order must be a non-negative integer.';
    } else if (orderParsed.value < 0 || orderParsed.value > MAX_PARAM_ORDER) {
      fieldErrors.order = `Display order must be between 0 and ${MAX_PARAM_ORDER}.`;
    } else {
      parsedOrder = orderParsed.value;
    }
  }

  // 9. Type-specific validation
  let parsedMin: number | undefined;
  let parsedMax: number | undefined;
  let parsedStep: number | undefined;
  let parsedDefault: ModelParameterValue = 0;
  let parsedOptions: ParameterOption[] | undefined;
  let parsedVectorSize: number | undefined;

  if (isValidType) {
    if (values.type === 'float' || values.type === 'integer') {
      const reqInt = values.type === 'integer';

      if (values.min.trim() !== '') {
        const m = parseStrictFiniteNumber(values.min);
        if (!m.ok) {
          fieldErrors.min = `Minimum value must be a finite ${reqInt ? 'integer' : 'number'}.`;
        } else if (reqInt && !Number.isInteger(m.value)) {
          fieldErrors.min = 'Minimum value must be an integer.';
        } else {
          parsedMin = m.value;
        }
      }

      if (values.max.trim() !== '') {
        const m = parseStrictFiniteNumber(values.max);
        if (!m.ok) {
          fieldErrors.max = `Maximum value must be a finite ${reqInt ? 'integer' : 'number'}.`;
        } else if (reqInt && !Number.isInteger(m.value)) {
          fieldErrors.max = 'Maximum value must be an integer.';
        } else {
          parsedMax = m.value;
        }
      }

      if (values.step.trim() !== '') {
        const s = parseStrictFiniteNumber(values.step);
        if (!s.ok || s.value <= 0) {
          fieldErrors.step = 'Step must be a finite number greater than 0.';
        } else if (reqInt && !Number.isInteger(s.value)) {
          fieldErrors.step = 'Step must be a positive integer.';
        } else {
          parsedStep = s.value;
        }
      }

      if (
        !fieldErrors.min &&
        !fieldErrors.max &&
        typeof parsedMin === 'number' &&
        typeof parsedMax === 'number' &&
        parsedMin > parsedMax
      ) {
        const msg = `Minimum (${parsedMin}) cannot exceed maximum (${parsedMax}).`;
        fieldErrors.min = msg;
        fieldErrors.max = msg;
      }

      const d = parseStrictFiniteNumber(values.defaultText);
      if (!d.ok) {
        fieldErrors.default = `Default value must be a finite ${reqInt ? 'integer' : 'number'}.`;
      } else if (reqInt && !Number.isInteger(d.value)) {
        fieldErrors.default = 'Default value must be an integer.';
      } else {
        parsedDefault = d.value;
        if (!fieldErrors.min && typeof parsedMin === 'number' && d.value < parsedMin) {
          fieldErrors.default = `Default value (${d.value}) cannot be less than minimum (${parsedMin}).`;
        } else if (!fieldErrors.max && typeof parsedMax === 'number' && d.value > parsedMax) {
          fieldErrors.default = `Default value (${d.value}) cannot exceed maximum (${parsedMax}).`;
        }
      }
    } else if (values.type === 'boolean') {
      parsedDefault = Boolean(values.defaultBoolean);
    } else if (values.type === 'enum') {
      if (!Array.isArray(values.enumOptions) || values.enumOptions.length === 0) {
        fieldErrors.options = 'Enum parameter requires at least one option.';
      } else if (values.enumOptions.length > MAX_ENUM_OPTIONS) {
        fieldErrors.options = `Enum parameter supports at most ${MAX_ENUM_OPTIONS} options.`;
      } else {
        const normalizedOpts: ParameterOption[] = [];
        const seenValues = new Set<string>();
        for (let idx = 0; idx < values.enumOptions.length; idx += 1) {
          const row = values.enumOptions[idx];
          const val = (row?.value ?? '').trim();
          const lbl = (row?.label ?? '').trim();
          if (!val) {
            fieldErrors.options = `Option #${idx + 1} value cannot be empty.`;
            break;
          }
          if (!lbl) {
            fieldErrors.options = `Option #${idx + 1} label cannot be empty.`;
            break;
          }
          if (val.length > MAX_ENUM_OPTION_LENGTH || lbl.length > MAX_ENUM_OPTION_LENGTH) {
            fieldErrors.options = `Option #${idx + 1} value and label must be at most ${MAX_ENUM_OPTION_LENGTH} characters.`;
            break;
          }
          if (hasControlChars(val) || hasControlChars(lbl)) {
            fieldErrors.options = `Option #${idx + 1} cannot contain control characters or line breaks.`;
            break;
          }
          if (seenValues.has(val)) {
            fieldErrors.options = `Duplicate enum option value '${val}'.`;
            break;
          }
          seenValues.add(val);
          normalizedOpts.push({ value: val, label: lbl });
        }

        if (!fieldErrors.options) {
          parsedOptions = normalizedOpts;
          const defaultVal = values.defaultText.trim();
          if (!defaultVal || !seenValues.has(defaultVal)) {
            fieldErrors.default = 'Default value must match one of the defined options.';
          } else {
            parsedDefault = defaultVal;
          }
        }
      }
    } else if (values.type === 'color') {
      const trimmed = values.defaultText.trim();
      if (!HEX_COLOR_RE.test(trimmed)) {
        fieldErrors.default = 'Default color must be a valid hex color (#RRGGBB).';
      } else {
        parsedDefault = trimmed;
      }
    } else if (values.type === 'vector') {
      const vs = parseStrictFiniteNumber(values.vectorSize);
      if (
        !vs.ok ||
        !Number.isInteger(vs.value) ||
        vs.value < 1 ||
        vs.value > MAX_VECTOR_SIZE
      ) {
        fieldErrors.vectorSize = `Vector size must be an integer between 1 and ${MAX_VECTOR_SIZE}.`;
      } else {
        parsedVectorSize = vs.value;
      }

      if (values.min.trim() !== '') {
        const m = parseStrictFiniteNumber(values.min);
        if (!m.ok) {
          fieldErrors.min = 'Minimum value must be a finite number.';
        } else {
          parsedMin = m.value;
        }
      }

      if (values.max.trim() !== '') {
        const m = parseStrictFiniteNumber(values.max);
        if (!m.ok) {
          fieldErrors.max = 'Maximum value must be a finite number.';
        } else {
          parsedMax = m.value;
        }
      }

      if (values.step.trim() !== '') {
        const s = parseStrictFiniteNumber(values.step);
        if (!s.ok || s.value <= 0) {
          fieldErrors.step = 'Step must be a finite number greater than 0.';
        } else {
          parsedStep = s.value;
        }
      }

      if (
        !fieldErrors.min &&
        !fieldErrors.max &&
        typeof parsedMin === 'number' &&
        typeof parsedMax === 'number' &&
        parsedMin > parsedMax
      ) {
        const msg = `Minimum (${parsedMin}) cannot exceed maximum (${parsedMax}).`;
        fieldErrors.min = msg;
        fieldErrors.max = msg;
      }

      if (typeof parsedVectorSize === 'number') {
        if (values.defaultVector.length !== parsedVectorSize) {
          fieldErrors.default = `Vector default must contain exactly ${parsedVectorSize} value(s).`;
        } else {
          const nums: number[] = [];
          for (let idx = 0; idx < parsedVectorSize; idx += 1) {
            const item = parseStrictFiniteNumber(values.defaultVector[idx] ?? '');
            if (!item.ok) {
              fieldErrors.default = `Vector component [${idx}] must be a finite number.`;
              break;
            }
            if (!fieldErrors.min && typeof parsedMin === 'number' && item.value < parsedMin) {
              fieldErrors.default = `Vector component [${idx}] (${item.value}) cannot be less than minimum (${parsedMin}).`;
              break;
            }
            if (!fieldErrors.max && typeof parsedMax === 'number' && item.value > parsedMax) {
              fieldErrors.default = `Vector component [${idx}] (${item.value}) cannot exceed maximum (${parsedMax}).`;
              break;
            }
            nums.push(item.value);
          }
          if (!fieldErrors.default) {
            parsedDefault = nums;
          }
        }
      }
    } else if (values.type === 'string') {
      if (values.defaultText.length > MAX_PARAM_STRING_DEFAULT_LENGTH) {
        fieldErrors.default = `Default string must be at most ${MAX_PARAM_STRING_DEFAULT_LENGTH} characters.`;
      } else if (hasControlChars(values.defaultText)) {
        fieldErrors.default = 'Default string cannot contain control characters or line breaks.';
      } else {
        parsedDefault = values.defaultText;
      }
    }
  }

  const normalized: CreateDraftParameterDefinition = {
    id: values.id,
    type: values.type,
    label: labelCheck.normalized,
    category: categoryId,
    scope: values.scope,
    order: parsedOrder,
    default: parsedDefault,
  };

  if (descCheck.normalized.length > 0) {
    normalized.description = descCheck.normalized;
  }
  if (normalizedComponent) {
    normalized.component = normalizedComponent;
  }
  const catSchema = categoryMap.get(categoryId);
  if (catSchema?.group) {
    normalized.group = catSchema.group;
  }

  if (values.type === 'float' || values.type === 'integer' || values.type === 'vector') {
    if (typeof parsedMin === 'number') normalized.min = parsedMin;
    if (typeof parsedMax === 'number') normalized.max = parsedMax;
    if (typeof parsedStep === 'number') normalized.step = parsedStep;
  }
  if (values.type === 'enum' && parsedOptions) {
    normalized.options = parsedOptions;
  }
  if (values.type === 'vector' && typeof parsedVectorSize === 'number') {
    normalized.vectorSize = parsedVectorSize;
  }

  const firstError =
    fieldErrors.id ??
    fieldErrors.type ??
    fieldErrors.label ??
    fieldErrors.description ??
    fieldErrors.category ??
    fieldErrors.scope ??
    fieldErrors.component ??
    fieldErrors.order ??
    fieldErrors.options ??
    fieldErrors.vectorSize ??
    fieldErrors.min ??
    fieldErrors.max ??
    fieldErrors.step ??
    fieldErrors.default ??
    null;

  return {
    valid: firstError === null,
    isDuplicateId: idCheck.isDuplicate,
    normalized,
    fieldErrors,
    summaryError: firstError,
  };
}

export function hasNewDraftParameterInput(
  values: CreateDraftParameterFormValues,
  initial: CreateDraftParameterFormValues
): boolean {
  if (values.id !== initial.id) return true;
  if (values.type !== initial.type) return true;
  if (values.label !== initial.label) return true;
  if (values.description !== initial.description) return true;
  if (values.category !== initial.category) return true;
  if (values.scope !== initial.scope) return true;
  if (values.component !== initial.component) return true;
  if (values.order !== initial.order) return true;
  if (values.min !== initial.min) return true;
  if (values.max !== initial.max) return true;
  if (values.step !== initial.step) return true;
  if (values.defaultText !== initial.defaultText) return true;
  if (values.defaultBoolean !== initial.defaultBoolean) return true;
  if (values.vectorSize !== initial.vectorSize) return true;
  if (values.defaultVector.length !== initial.defaultVector.length) return true;
  for (let i = 0; i < values.defaultVector.length; i += 1) {
    if (values.defaultVector[i] !== initial.defaultVector[i]) return true;
  }
  if (values.enumOptions.length !== initial.enumOptions.length) return true;
  for (let i = 0; i < values.enumOptions.length; i += 1) {
    if (
      values.enumOptions[i].value !== initial.enumOptions[i].value ||
      values.enumOptions[i].label !== initial.enumOptions[i].label
    ) {
      return true;
    }
  }
  return false;
}

export function buildCreateDraftParameterPayload(
  values: CreateDraftParameterFormValues,
  detail: ModelDetail | null | undefined,
  expectedModelRevision: string | null | undefined
): CreateDraftParameterRequest {
  const revision = typeof expectedModelRevision === 'string' ? expectedModelRevision.trim() : '';
  if (!revision) {
    throw new Error('Model revision token is missing. Reload the draft before creating a parameter.');
  }
  const validation = validateNewDraftParameterForm(values, detail);
  if (!validation.valid) {
    throw new Error(validation.summaryError || 'Parameter definition is invalid.');
  }
  return {
    expectedModelRevision: revision,
    parameter: validation.normalized,
  };
}

export function createNewDraftParameterConflict(
  err: DraftParameterApiError,
  localValues: CreateDraftParameterFormValues
): CreateDraftParameterConflict {
  const currentMetadata = err.currentMetadata ?? null;
  const currentModelRevision =
    (typeof err.currentModelRevision === 'string' && err.currentModelRevision.trim()
      ? err.currentModelRevision.trim()
      : null) ??
    (typeof err.currentRevision === 'string' && err.currentRevision.trim()
      ? err.currentRevision.trim()
      : null) ??
    (typeof currentMetadata?.modelRevision === 'string' && currentMetadata.modelRevision.trim()
      ? currentMetadata.modelRevision.trim()
      : null);

  return {
    message:
      err.message ||
      'Draft was modified since you loaded it. Reload the latest draft or retry creating your parameter.',
    currentModelRevision,
    currentMetadata,
    localValues: {
      ...localValues,
      enumOptions: localValues.enumOptions.map((o) => ({ ...o })),
      defaultVector: [...localValues.defaultVector],
    },
  };
}

export interface DraftParameterSubmissionGuard {
  tryAcquire: (key: string) => number | null;
  isCurrent: (token: number, key: string) => boolean;
  release: (token: number) => void;
  isSubmitting: () => boolean;
}

export function createDraftParameterSubmissionGuard(): DraftParameterSubmissionGuard {
  let activeToken: number | null = null;
  let activeKey: string | null = null;
  let seq = 0;

  return {
    tryAcquire(key: string) {
      if (activeToken !== null) return null;
      seq += 1;
      activeToken = seq;
      activeKey = key;
      return activeToken;
    },
    isCurrent(token: number, key: string) {
      return activeToken === token && activeKey === key;
    },
    release(token: number) {
      if (activeToken === token) {
        activeToken = null;
        activeKey = null;
      }
    },
    isSubmitting() {
      return activeToken !== null;
    },
  };
}

export interface ParameterDependencyLoadState {
  status: 'idle' | 'loading' | 'loaded' | 'error';
  report: ParameterDependencyReport | null;
  error: string | null;
}

export interface ParameterDeletionUiState {
  visible: boolean;
  enabled: boolean;
  safetyStatus:
    | 'potentially_safe'
    | 'caution'
    | 'blocked'
    | 'loading'
    | 'error'
    | 'unavailable';
  reason: string | null;
  reasons: string[];
}

export interface DraftParameterDeleteConflict {
  message: string;
  parameterId: string;
  currentModelRevision: string | null;
  currentMetadata: ModelSummary | null;
  currentParameter: ParameterSchema | null;
}

export function buildDeleteDraftParameterPayload(
  expectedModelRevision: string | null | undefined
): DeleteDraftParameterRequest {
  const revision =
    typeof expectedModelRevision === 'string' ? expectedModelRevision.trim() : '';
  if (!revision) {
    throw new Error(
      'Model revision token is missing. Reload the draft before deleting a parameter.'
    );
  }
  return {
    expectedModelRevision: revision,
  };
}

export function createDraftParameterDeleteConflict(
  err: DraftParameterApiError,
  parameterId: string
): DraftParameterDeleteConflict {
  const currentMetadata = err.currentMetadata ?? null;
  const currentModelRevision =
    (typeof err.currentModelRevision === 'string' && err.currentModelRevision.trim()
      ? err.currentModelRevision.trim()
      : null) ??
    (typeof err.currentRevision === 'string' && err.currentRevision.trim()
      ? err.currentRevision.trim()
      : null) ??
    (typeof currentMetadata?.modelRevision === 'string' &&
    currentMetadata.modelRevision.trim()
      ? currentMetadata.modelRevision.trim()
      : null);

  return {
    message:
      err.message ||
      'Draft was modified since you loaded it. Reload the latest draft and re-check dependencies before deleting.',
    parameterId,
    currentModelRevision,
    currentMetadata,
    currentParameter: err.currentParameter ?? null,
  };
}

export function evaluateParameterDeletionUiState(
  editable: boolean,
  param: ParameterSchema | null | undefined,
  depState: ParameterDependencyLoadState,
  busy: boolean,
  loadedModelRevision?: string | null
): ParameterDeletionUiState {
  if (!editable || !param) {
    return {
      visible: false,
      enabled: false,
      safetyStatus: 'unavailable',
      reason: null,
      reasons: [],
    };
  }

  if (depState.status === 'idle' || depState.status === 'loading') {
    return {
      visible: true,
      enabled: false,
      safetyStatus: 'loading',
      reason: 'Analyzing parameter dependencies before enabling deletion…',
      reasons: [],
    };
  }

  if (depState.status === 'error' || !depState.report) {
    const errMsg =
      depState.error ||
      'Dependency analysis could not be completed. Deletion is disabled.';
    return {
      visible: true,
      enabled: false,
      safetyStatus: 'error',
      reason: errMsg,
      reasons: [errMsg],
    };
  }

  const report = depState.report;
  const safety = report.deletionSafety;
  const blockingMessages = (safety.blockingReasons ?? []).map((r) => r.message);
  const warningMessages = (safety.warnings ?? []).map((w) => w.message);
  const incompleteMessages = (report.incompleteSources ?? []).map((s) => s.message);

  if (report.analysisComplete === false || incompleteMessages.length > 0) {
    const reasons =
      blockingMessages.length > 0 ? blockingMessages : incompleteMessages;
    return {
      visible: true,
      enabled: false,
      safetyStatus: 'blocked',
      reason:
        reasons[0] ??
        'Dependency analysis is incomplete. Deletion is blocked until all sources can be inspected.',
      reasons,
    };
  }

  if (param.bindingStatus !== 'unbound' || report.bindingStatus !== 'unbound') {
    const msg =
      blockingMessages[0] ??
      `Parameter '${param.id}' is bound to procedural geometry and cannot be deleted.`;
    return {
      visible: true,
      enabled: false,
      safetyStatus: 'blocked',
      reason: msg,
      reasons: blockingMessages.length > 0 ? blockingMessages : [msg],
    };
  }

  if (safety.safetyStatus === 'blocked' || blockingMessages.length > 0) {
    const msg =
      blockingMessages[0] ??
      `Parameter '${param.id}' has blocking dependencies and cannot be deleted.`;
    return {
      visible: true,
      enabled: false,
      safetyStatus: 'blocked',
      reason: msg,
      reasons: blockingMessages.length > 0 ? blockingMessages : [msg],
    };
  }

  if (safety.safetyStatus === 'caution' || warningMessages.length > 0) {
    const msg =
      warningMessages[0] ??
      `Parameter '${param.id}' is classified as caution and cannot be deleted.`;
    return {
      visible: true,
      enabled: false,
      safetyStatus: 'caution',
      reason: msg,
      reasons: warningMessages.length > 0 ? warningMessages : [msg],
    };
  }

  if ((report.counts?.totalReferences ?? 0) > 0) {
    const msg = `Parameter '${param.id}' still has ${report.counts.totalReferences} reference(s) and cannot be deleted.`;
    return {
      visible: true,
      enabled: false,
      safetyStatus: 'blocked',
      reason: msg,
      reasons: [msg],
    };
  }

  if (
    safety.safetyStatus !== 'potentially_safe' ||
    !safety.potentiallySafeToDelete ||
    safety.deletable === false
  ) {
    const msg = `Parameter '${param.id}' did not pass deletion safety checks.`;
    return {
      visible: true,
      enabled: false,
      safetyStatus: 'blocked',
      reason: msg,
      reasons: [msg],
    };
  }

  if (!loadedModelRevision || !loadedModelRevision.trim()) {
    const msg = 'Model revision token is unavailable. Reload the draft before deleting.';
    return {
      visible: true,
      enabled: false,
      safetyStatus: 'unavailable',
      reason: msg,
      reasons: [msg],
    };
  }

  return {
    visible: true,
    enabled: !busy,
    safetyStatus: 'potentially_safe',
    reason: null,
    reasons: [],
  };
}

/**
 * Reconciles category and parameter selection cleanly after deleting a parameter.
 * Prefers another parameter in the same category when available, falls back to
 * any remaining parameter in another category, and returns `null` for 0-parameter models.
 */
export function reconcileSelectionAfterParameterDeletion(
  nextDetail: ModelDetail | null | undefined,
  deletedParameterId: string,
  preferredCategoryId?: string | null
): { categoryId: string | null; parameterId: string | null } {
  if (!nextDetail) {
    return { categoryId: null, parameterId: null };
  }
  const categories = getSortedParameterCategories(nextDetail);
  const remaining = (Array.isArray(nextDetail.parameters) ? nextDetail.parameters : []).filter(
    (p) => p.id !== deletedParameterId
  );

  if (remaining.length === 0) {
    return {
      categoryId:
        preferredCategoryId && categories.some((c) => c.id === preferredCategoryId)
          ? preferredCategoryId
          : categories[0]?.id ?? null,
      parameterId: null,
    };
  }

  if (preferredCategoryId && categories.some((c) => c.id === preferredCategoryId)) {
    const inPreferred = getParametersForCategory(nextDetail, preferredCategoryId).filter(
      (p) => p.id !== deletedParameterId
    );
    if (inPreferred.length > 0) {
      return {
        categoryId: preferredCategoryId,
        parameterId: inPreferred[0].id,
      };
    }
  }

  for (const cat of categories) {
    const inCat = getParametersForCategory(nextDetail, cat.id).filter(
      (p) => p.id !== deletedParameterId
    );
    if (inCat.length > 0) {
      return {
        categoryId: cat.id,
        parameterId: inCat[0].id,
      };
    }
  }

  return {
    categoryId: remaining[0].category ?? null,
    parameterId: remaining[0].id,
  };
}

/**
 * Determines whether updating a parameter definition affects Developer Mode's
 * 3D preview output for the currently generated components.
 *
 * Developer Mode previews models using their schema defaults, so metadata/bound
 * changes (`label`, `description`, `category`, `order`, `min`, `max`, `step`)
 * without a `default` change do not affect geometry output. Unbound parameters
 * (`bindingStatus === 'unbound'`) never affect geometry output. When a bound
 * parameter's `default` changes, geometry only regenerates if the parameter
 * affects at least one currently generated component.
 */
export function doesParameterUpdateAffectPreview(
  previousParam: ParameterSchema | null | undefined,
  nextParam: ParameterSchema | null | undefined,
  generationComponentIds: readonly string[]
): boolean {
  if (!previousParam || !nextParam) return false;
  if (isParameterUnbound(nextParam)) {
    return false;
  }
  if (areParameterValuesEqual(previousParam.default, nextParam.default)) {
    return false;
  }
  if (generationComponentIds.length === 0) {
    return false;
  }
  if (nextParam.scope === 'global') {
    return true;
  }
  const genSet = new Set(generationComponentIds);
  if (Array.isArray(nextParam.affectsComponents) && nextParam.affectsComponents.length > 0) {
    return nextParam.affectsComponents.some((cid) => genSet.has(cid));
  }
  if (nextParam.component) {
    return genSet.has(nextParam.component);
  }
  return true;
}

/**
 * Compares two versions of the same model's `ModelDetail` to determine whether
 * any bound parameter change affects the currently generated components.
 * Adding or removing unbound parameters (`bindingStatus === 'unbound'`) never
 * triggers geometry regeneration.
 */
export function doesParameterSchemaChangeAffectPreview(
  previousDetail: ModelDetail | null | undefined,
  nextDetail: ModelDetail | null | undefined,
  generationComponentIds: readonly string[]
): boolean {
  if (!previousDetail || !nextDetail) return true;
  if (previousDetail.modelId !== nextDetail.modelId) return true;

  if (
    typeof previousDetail.geometryConfigRevision === 'string' &&
    previousDetail.geometryConfigRevision.trim().length > 0 &&
    typeof nextDetail.geometryConfigRevision === 'string' &&
    nextDetail.geometryConfigRevision.trim().length > 0 &&
    previousDetail.geometryConfigRevision !== nextDetail.geometryConfigRevision
  ) {
    return true;
  }

  const prevById = new Map(previousDetail.parameters.map((p) => [p.id, p]));
  const nextById = new Map(nextDetail.parameters.map((p) => [p.id, p]));

  for (const [pid, nextParam] of nextById.entries()) {
    const prevParam = prevById.get(pid);
    if (!prevParam) {
      if (isParameterUnbound(nextParam)) {
        continue;
      }
      return true;
    }
    if (doesParameterUpdateAffectPreview(prevParam, nextParam, generationComponentIds)) {
      return true;
    }
  }

  for (const [pid, prevParam] of prevById.entries()) {
    if (!nextById.has(pid)) {
      if (isParameterUnbound(prevParam)) {
        continue;
      }
      return true;
    }
  }

  return false;
}

// ============================================================================
// Parameter Lifecycle (Deprecation & Replacement) Helpers — ANAT-224D.3C
// ============================================================================

export interface DraftParameterLifecycleValues {
  deprecated: boolean;
  replacementParameter: string | null;
}

export interface DraftParameterLifecycleFieldErrors {
  deprecated?: string;
  replacementParameter?: string;
}

export interface DraftParameterLifecycleValidationResult {
  valid: boolean;
  normalized: DraftParameterLifecycleValues;
  fieldErrors: DraftParameterLifecycleFieldErrors;
  summaryError: string | null;
}

export interface DraftParameterLifecycleConflict {
  message: string;
  currentModelRevision: string | null;
  currentMetadata: ModelSummary | null;
  currentParameter: ParameterSchema | null;
  localValues: DraftParameterLifecycleValues;
}

export interface ReplacementParameterCandidate {
  parameter: ParameterSchema;
  compatible: boolean;
  reason: string | null;
}

export function isParameterDeprecated(
  param: Pick<ParameterSchema, 'deprecated'> | null | undefined
): boolean {
  return Boolean(param?.deprecated);
}

export function extractParameterLifecycleValues(
  param: Pick<ParameterSchema, 'deprecated' | 'replacementParameter'>
): DraftParameterLifecycleValues {
  const deprecated = Boolean(param.deprecated);
  const rawReplacement =
    typeof param.replacementParameter === 'string' && param.replacementParameter.trim().length > 0
      ? param.replacementParameter.trim()
      : null;
  return {
    deprecated,
    replacementParameter: deprecated ? rawReplacement : null,
  };
}

export function applyDeprecatedToggle(
  values: DraftParameterLifecycleValues,
  nextDeprecated: boolean
): DraftParameterLifecycleValues {
  if (!nextDeprecated) {
    return {
      deprecated: false,
      replacementParameter: null,
    };
  }
  return {
    deprecated: true,
    replacementParameter: values.replacementParameter ?? null,
  };
}

export function hasDraftParameterLifecycleChanges(
  param: Pick<ParameterSchema, 'deprecated' | 'replacementParameter'>,
  values: DraftParameterLifecycleValues
): boolean {
  const baseline = extractParameterLifecycleValues(param);
  const normalizedReplacement =
    values.deprecated &&
    typeof values.replacementParameter === 'string' &&
    values.replacementParameter.trim().length > 0
      ? values.replacementParameter.trim()
      : null;
  return (
    Boolean(values.deprecated) !== baseline.deprecated ||
    normalizedReplacement !== baseline.replacementParameter
  );
}

function getEffectiveVectorDimension(param: ParameterSchema): number {
  if (typeof param.vectorSize === 'number' && Number.isFinite(param.vectorSize) && param.vectorSize > 0) {
    return Math.floor(param.vectorSize);
  }
  if (Array.isArray(param.default)) {
    return param.default.length;
  }
  return 0;
}

export function checkReplacementCompatibility(
  sourceParam: ParameterSchema,
  targetParam: ParameterSchema
): { compatible: boolean; reason: string | null } {
  if (sourceParam.id === targetParam.id) {
    return {
      compatible: false,
      reason: `Parameter '${sourceParam.id}' cannot reference itself as a replacement.`,
    };
  }

  if (sourceParam.type !== targetParam.type) {
    return {
      compatible: false,
      reason: `Incompatible type: '${sourceParam.type}' cannot be replaced by '${targetParam.type}'.`,
    };
  }

  if (sourceParam.type === 'vector') {
    const srcDim = getEffectiveVectorDimension(sourceParam);
    const tgtDim = getEffectiveVectorDimension(targetParam);
    if (srcDim <= 0 || tgtDim <= 0 || srcDim !== tgtDim) {
      return {
        compatible: false,
        reason: `Vector dimension mismatch: ${srcDim}D cannot be replaced by ${tgtDim}D.`,
      };
    }
  } else if (sourceParam.type === 'enum') {
    const srcValues = new Set(
      (sourceParam.options ?? [])
        .map((opt) => opt?.value)
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
    );
    const tgtValues = new Set(
      (targetParam.options ?? [])
        .map((opt) => opt?.value)
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
    );
    if (srcValues.size === 0 || tgtValues.size === 0) {
      return {
        compatible: false,
        reason: 'Enum option compatibility cannot be established without declared options.',
      };
    }
    const missing = [...srcValues].filter((v) => !tgtValues.has(v)).sort();
    if (missing.length > 0) {
      return {
        compatible: false,
        reason: `Target enum is missing option value(s): ${missing.join(', ')}.`,
      };
    }
  }

  return { compatible: true, reason: null };
}

function validateHypotheticalReplacementGraph(
  sourceParam: ParameterSchema,
  candidateDeprecated: boolean,
  candidateReplacement: string | null,
  allParameters: readonly ParameterSchema[]
): {
  valid: boolean;
  fieldErrors: DraftParameterLifecycleFieldErrors;
  summaryError: string | null;
} {
  const byId = new Map<string, ParameterSchema>();
  for (const p of allParameters) {
    byId.set(p.id, p);
  }
  byId.set(sourceParam.id, {
    ...sourceParam,
    deprecated: candidateDeprecated,
    replacementParameter: candidateReplacement,
  });

  if (candidateReplacement !== null) {
    if (!candidateDeprecated) {
      const msg = `Cannot set replacementParameter '${candidateReplacement}' while deprecated is false.`;
      return {
        valid: false,
        fieldErrors: { replacementParameter: msg },
        summaryError: msg,
      };
    }
    if (!PARAM_ID_RE.test(candidateReplacement)) {
      const msg = `Replacement parameter identifier '${candidateReplacement}' is invalid.`;
      return {
        valid: false,
        fieldErrors: { replacementParameter: msg },
        summaryError: msg,
      };
    }
    if (candidateReplacement === sourceParam.id) {
      const msg = `Parameter '${sourceParam.id}' cannot reference itself as replacementParameter.`;
      return {
        valid: false,
        fieldErrors: { replacementParameter: msg },
        summaryError: msg,
      };
    }
    const targetParam = byId.get(candidateReplacement);
    if (!targetParam) {
      const msg = `Replacement parameter '${candidateReplacement}' does not exist in this model.`;
      return {
        valid: false,
        fieldErrors: { replacementParameter: msg },
        summaryError: msg,
      };
    }
    const compat = checkReplacementCompatibility(sourceParam, targetParam);
    if (!compat.compatible) {
      const msg = compat.reason ?? 'Selected replacement parameter is incompatible.';
      return {
        valid: false,
        fieldErrors: { replacementParameter: msg },
        summaryError: msg,
      };
    }
  }

  // Build adjacency map matching backend validate_parameter_replacements()
  const adj = new Map<string, string | null>();
  for (const [pid, pdef] of byId.entries()) {
    const repl =
      typeof pdef.replacementParameter === 'string' && pdef.replacementParameter.trim().length > 0
        ? pdef.replacementParameter.trim()
        : null;
    adj.set(pid, repl);
  }

  // Iterative 3-color traversal (0 = unvisited, 1 = visiting, 2 = verified)
  const sortedIds = [...byId.keys()].sort();
  const state = new Map<string, number>();

  for (const start of sortedIds) {
    if (!adj.get(start) || state.get(start) === 2) {
      continue;
    }

    const path: string[] = [];
    const pathIndex = new Map<string, number>();
    let curr: string | null = start;

    while (curr !== null) {
      const st = state.get(curr) ?? 0;
      if (st === 2) break;
      if (st === 1) {
        const cycleStart = pathIndex.get(curr) ?? 0;
        const cycle = [...path.slice(cycleStart), curr].join(' -> ');
        const msg = `Circular parameter replacement chain detected: ${cycle}.`;
        return {
          valid: false,
          fieldErrors: { replacementParameter: msg },
          summaryError: msg,
        };
      }

      state.set(curr, 1);
      pathIndex.set(curr, path.length);
      path.push(curr);

      const nxt: string | null = adj.get(curr) ?? null;
      if (nxt === null) {
        const terminalParam = byId.get(curr);
        if (terminalParam?.deprecated) {
          const chain = path.join(' -> ');
          const msg =
            curr === sourceParam.id && candidateDeprecated && candidateReplacement === null
              ? `Other deprecated parameter(s) reference '${sourceParam.id}' as a replacement (${chain}). Assign an active replacement before deprecating.`
              : `Invalid replacement chain (${chain}): terminal target '${curr}' is deprecated without an active replacement.`;
          return {
            valid: false,
            fieldErrors: {
              replacementParameter: msg,
            },
            summaryError: msg,
          };
        }
      } else if (!byId.has(nxt)) {
        const msg = `Replacement target '${nxt}' does not exist in this model.`;
        return {
          valid: false,
          fieldErrors: { replacementParameter: msg },
          summaryError: msg,
        };
      }

      curr = nxt;
    }

    for (const node of path) {
      state.set(node, 2);
    }
  }

  return {
    valid: true,
    fieldErrors: {},
    summaryError: null,
  };
}

export function getReplacementParameterCandidates(
  sourceParam: ParameterSchema,
  allParameters: readonly ParameterSchema[]
): ReplacementParameterCandidate[] {
  const candidates: ReplacementParameterCandidate[] = [];
  for (const target of allParameters) {
    if (target.id === sourceParam.id) {
      continue;
    }
    const compat = checkReplacementCompatibility(sourceParam, target);
    if (!compat.compatible) {
      candidates.push({
        parameter: target,
        compatible: false,
        reason: compat.reason,
      });
      continue;
    }

    const graphCheck = validateHypotheticalReplacementGraph(
      sourceParam,
      true,
      target.id,
      allParameters
    );
    candidates.push({
      parameter: target,
      compatible: graphCheck.valid,
      reason: graphCheck.valid ? null : graphCheck.summaryError,
    });
  }

  candidates.sort((a, b) => {
    const labelA = (a.parameter.label || a.parameter.id).toLowerCase();
    const labelB = (b.parameter.label || b.parameter.id).toLowerCase();
    if (labelA !== labelB) return labelA.localeCompare(labelB);
    return a.parameter.id.localeCompare(b.parameter.id);
  });

  return candidates;
}

export function getCompatibleReplacementParameters(
  sourceParam: ParameterSchema,
  allParameters: readonly ParameterSchema[]
): ParameterSchema[] {
  return getReplacementParameterCandidates(sourceParam, allParameters)
    .filter((entry) => entry.compatible)
    .map((entry) => entry.parameter);
}

export function validateDraftParameterLifecycleForm(
  param: ParameterSchema,
  values: DraftParameterLifecycleValues,
  allParameters: readonly ParameterSchema[]
): DraftParameterLifecycleValidationResult {
  const deprecated = Boolean(values.deprecated);
  const rawReplacement =
    typeof values.replacementParameter === 'string' &&
    values.replacementParameter.trim().length > 0
      ? values.replacementParameter.trim()
      : null;

  const check = validateHypotheticalReplacementGraph(
    param,
    deprecated,
    rawReplacement,
    allParameters
  );

  return {
    valid: check.valid,
    normalized: {
      deprecated,
      replacementParameter: deprecated ? rawReplacement : null,
    },
    fieldErrors: check.fieldErrors,
    summaryError: check.summaryError,
  };
}

export function buildUpdateDraftParameterLifecyclePayload(
  param: ParameterSchema,
  values: DraftParameterLifecycleValues,
  allParameters: readonly ParameterSchema[],
  expectedModelRevision: string | null | undefined
): UpdateDraftParameterLifecycleRequest {
  const revision =
    typeof expectedModelRevision === 'string' ? expectedModelRevision.trim() : '';
  if (!revision) {
    throw new Error(
      'Model revision token is missing. Reload the draft before updating parameter lifecycle.'
    );
  }
  const validation = validateDraftParameterLifecycleForm(param, values, allParameters);
  if (!validation.valid) {
    throw new Error(validation.summaryError || 'Parameter lifecycle settings are invalid.');
  }
  if (!hasDraftParameterLifecycleChanges(param, validation.normalized)) {
    throw new Error('No parameter lifecycle changes to save.');
  }
  return {
    expectedModelRevision: revision,
    changes: {
      deprecated: validation.normalized.deprecated,
      replacementParameter: validation.normalized.deprecated
        ? validation.normalized.replacementParameter
        : null,
    },
  };
}

export function createDraftParameterLifecycleConflict(
  err: DraftParameterApiError,
  localValues: DraftParameterLifecycleValues
): DraftParameterLifecycleConflict {
  const currentMetadata = err.currentMetadata ?? null;
  const currentModelRevision =
    (typeof err.currentModelRevision === 'string' && err.currentModelRevision.trim()
      ? err.currentModelRevision.trim()
      : null) ??
    (typeof err.currentRevision === 'string' && err.currentRevision.trim()
      ? err.currentRevision.trim()
      : null) ??
    (typeof currentMetadata?.modelRevision === 'string' &&
    currentMetadata.modelRevision.trim()
      ? currentMetadata.modelRevision.trim()
      : null);

  return {
    message:
      err.message ||
      'Draft was modified since you loaded it. Review the latest lifecycle settings, then reload or retry with your edits.',
    currentModelRevision,
    currentMetadata,
    currentParameter: err.currentParameter ?? null,
    localValues: {
      deprecated: Boolean(localValues.deprecated),
      replacementParameter: localValues.deprecated
        ? localValues.replacementParameter ?? null
        : null,
    },
  };
}
