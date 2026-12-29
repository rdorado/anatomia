import {
  DraftMetadataApiError,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
  type UpdateDraftMetadataRequest,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';

/**
 * Validation constants kept strictly identical to python_backend/models/draft_storage.py
 */
export const MAX_DRAFT_NAME_LENGTH = 80;
export const MAX_DRAFT_DESCRIPTION_LENGTH = 500;
export const MAX_DRAFT_TAGS = 12;
export const MAX_TAG_LENGTH = 32;
export const METADATA_TAG_REGEX = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/;

export interface DraftMetadataValues {
  name: string;
  description: string;
  tags: string[];
}

export interface DraftMetadataFieldErrors {
  name?: string;
  description?: string;
  tags?: string;
}

export interface DraftMetadataValidationResult {
  valid: boolean;
  normalized: DraftMetadataValues;
  fieldErrors: DraftMetadataFieldErrors;
  summaryError: string | null;
}

export interface DraftMetadataEligibilityInput {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
}

export function isDraftMetadataEditable({
  selectedModelId,
  summary = null,
  detail = null,
  catalogError = null,
  selectionError = null,
}: DraftMetadataEligibilityInput): boolean {
  if (!selectedModelId) return false;
  if (catalogError || selectionError) return false;
  const source = detail ?? summary;
  if (!source) return false;
  if (source.modelId !== selectedModelId) return false;
  if (source.available === false) return false;
  return source.origin === 'user-defined' && source.status === 'draft';
}

export function getMetadataReadOnlyReason({
  selectedModelId,
  summary = null,
  detail = null,
  catalogError = null,
  selectionError = null,
}: DraftMetadataEligibilityInput): string | null {
  if (!selectedModelId) return null;
  if (catalogError || selectionError) {
    return 'Metadata editing is unavailable while the selected model has errors.';
  }
  const source = detail ?? summary;
  if (!source) return null;
  if (source.available === false) {
    return 'Metadata editing is unavailable for models with missing runtime plugins.';
  }
  if (source.origin === 'packaged') {
    return 'Packaged models are read-only. Create a draft to edit metadata.';
  }
  if (source.status === 'published') {
    return 'Published models are read-only. Create a draft to edit metadata.';
  }
  if (source.status && source.status !== 'draft') {
    return `Models with status "${source.status}" are read-only.`;
  }
  if (source.origin !== 'user-defined') {
    return 'Only user-defined draft models can be edited.';
  }
  return null;
}

export function extractDraftMetadataValues(
  summary?: ModelSummary | null,
  detail?: ModelDetail | null
): DraftMetadataValues {
  const name =
    detail?.label ??
    detail?.name ??
    summary?.label ??
    summary?.name ??
    '';
  const description =
    typeof detail?.description === 'string'
      ? detail.description
      : typeof summary?.description === 'string'
        ? summary.description
        : '';
  const rawTags = Array.isArray(detail?.tags)
    ? detail.tags
    : Array.isArray(summary?.tags)
      ? summary.tags
      : [];
  const tags = rawTags.filter((t): t is string => typeof t === 'string');

  return {
    name,
    description,
    tags: [...tags],
  };
}

export function extractDraftMetadataRevision(
  summary?: ModelSummary | null,
  detail?: ModelDetail | null
): string | null {
  if (typeof detail?.revision === 'string' && detail.revision.trim().length > 0) {
    return detail.revision.trim();
  }
  if (typeof summary?.revision === 'string' && summary.revision.trim().length > 0) {
    return summary.revision.trim();
  }
  return null;
}

export interface DraftMetadataConflict {
  message: string;
  currentRevision: string | null;
  currentMetadata: ModelSummary | null;
  localValues: DraftMetadataValues;
}

export function isRevisionConflictError(err: unknown): err is DraftMetadataApiError {
  return (
    err instanceof DraftMetadataApiError &&
    (err.status === 409 || err.code === 'revision_conflict')
  );
}

export function createDraftMetadataConflict(
  err: DraftMetadataApiError,
  localValues: DraftMetadataValues
): DraftMetadataConflict {
  const currentMetadata = err.currentMetadata ?? null;
  const currentRevision =
    (typeof err.currentRevision === 'string' && err.currentRevision.trim()
      ? err.currentRevision.trim()
      : null) ??
    (typeof currentMetadata?.revision === 'string' && currentMetadata.revision.trim()
      ? currentMetadata.revision.trim()
      : null);
  return {
    message:
      err.message ||
      'Draft metadata was modified since you loaded it. Reload the latest version or overwrite with your changes.',
    currentRevision,
    currentMetadata,
    localValues: {
      name: localValues.name,
      description: localValues.description,
      tags: [...localValues.tags],
    },
  };
}

export function validateDraftMetadataName(rawName: unknown): {
  valid: boolean;
  normalized: string;
  error: string | null;
} {
  if (typeof rawName !== 'string') {
    return {
      valid: false,
      normalized: '',
      error: 'Display name is required and must be a string.',
    };
  }
  const cleaned = rawName.trim();
  if (!cleaned) {
    return {
      valid: false,
      normalized: '',
      error: 'Display name cannot be empty.',
    };
  }
  if (cleaned.length > MAX_DRAFT_NAME_LENGTH) {
    return {
      valid: false,
      normalized: cleaned,
      error: `Display name must be at most ${MAX_DRAFT_NAME_LENGTH} characters.`,
    };
  }
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return {
        valid: false,
        normalized: cleaned,
        error: 'Display name cannot contain control characters or line breaks.',
      };
    }
  }
  return { valid: true, normalized: cleaned, error: null };
}

export function validateDraftMetadataDescription(rawDescription: unknown): {
  valid: boolean;
  normalized: string;
  error: string | null;
} {
  if (typeof rawDescription !== 'string') {
    return {
      valid: false,
      normalized: '',
      error: 'Description must be a string.',
    };
  }
  const normalized = rawDescription.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (normalized.length > MAX_DRAFT_DESCRIPTION_LENGTH) {
    return {
      valid: false,
      normalized,
      error: `Description must be at most ${MAX_DRAFT_DESCRIPTION_LENGTH} characters.`,
    };
  }
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    const code = normalized.charCodeAt(i);
    if ((code < 0x20 && ch !== '\n') || code === 0x7f) {
      return {
        valid: false,
        normalized,
        error: 'Description cannot contain unsupported control characters.',
      };
    }
  }
  return { valid: true, normalized, error: null };
}

export function validateSingleDraftTag(
  rawTag: unknown,
  existingTags: readonly string[] = []
): {
  valid: boolean;
  normalized: string;
  error: string | null;
} {
  if (typeof rawTag !== 'string') {
    return { valid: false, normalized: '', error: 'Each tag must be a string.' };
  }
  const cleaned = rawTag.trim();
  if (!cleaned) {
    return { valid: false, normalized: '', error: 'Tags cannot be empty.' };
  }
  if (cleaned.length > MAX_TAG_LENGTH) {
    return {
      valid: false,
      normalized: cleaned,
      error: `Tag must be at most ${MAX_TAG_LENGTH} characters.`,
    };
  }
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return {
        valid: false,
        normalized: cleaned,
        error: 'Tags cannot contain control characters or line breaks.',
      };
    }
  }
  if (!METADATA_TAG_REGEX.test(cleaned)) {
    return {
      valid: false,
      normalized: cleaned,
      error:
        "Tags must start with a letter or number and use only letters, numbers, spaces, '.', '_', or '-'.",
    };
  }
  const lowered = cleaned.toLowerCase();
  if (existingTags.some((t) => t.trim().toLowerCase() === lowered)) {
    return {
      valid: false,
      normalized: cleaned,
      error: `Duplicate tag '${cleaned}' is not allowed.`,
    };
  }
  if (existingTags.length >= MAX_DRAFT_TAGS) {
    return {
      valid: false,
      normalized: cleaned,
      error: `At most ${MAX_DRAFT_TAGS} tags are allowed.`,
    };
  }
  return { valid: true, normalized: cleaned, error: null };
}

export function validateDraftMetadataTags(rawTags: unknown): {
  valid: boolean;
  normalized: string[];
  error: string | null;
} {
  if (!Array.isArray(rawTags)) {
    return { valid: false, normalized: [], error: 'Tags must be a list of strings.' };
  }
  if (rawTags.length > MAX_DRAFT_TAGS) {
    return {
      valid: false,
      normalized: [],
      error: `At most ${MAX_DRAFT_TAGS} tags are allowed.`,
    };
  }

  const normalized: string[] = [];
  for (const item of rawTags) {
    const check = validateSingleDraftTag(item, normalized);
    if (!check.valid) {
      return { valid: false, normalized: [], error: check.error };
    }
    normalized.push(check.normalized);
  }
  return { valid: true, normalized, error: null };
}

export function validateDraftMetadata(
  values: DraftMetadataValues
): DraftMetadataValidationResult {
  const nameRes = validateDraftMetadataName(values.name);
  const descRes = validateDraftMetadataDescription(values.description);
  const tagsRes = validateDraftMetadataTags(values.tags);

  const fieldErrors: DraftMetadataFieldErrors = {};
  if (!nameRes.valid && nameRes.error) fieldErrors.name = nameRes.error;
  if (!descRes.valid && descRes.error) fieldErrors.description = descRes.error;
  if (!tagsRes.valid && tagsRes.error) fieldErrors.tags = tagsRes.error;

  const firstError =
    fieldErrors.name ?? fieldErrors.description ?? fieldErrors.tags ?? null;

  return {
    valid: firstError === null,
    normalized: {
      name: nameRes.normalized,
      description: descRes.normalized,
      tags: tagsRes.valid ? tagsRes.normalized : [...values.tags],
    },
    fieldErrors,
    summaryError: firstError,
  };
}

function normalizeDescriptionForDiff(desc: string): string {
  return desc.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

export function hasDraftMetadataChanges(
  baseline: DraftMetadataValues,
  current: DraftMetadataValues
): boolean {
  if (baseline.name.trim() !== current.name.trim()) return true;
  if (
    normalizeDescriptionForDiff(baseline.description) !==
    normalizeDescriptionForDiff(current.description)
  ) {
    return true;
  }
  if (baseline.tags.length !== current.tags.length) return true;
  for (let i = 0; i < baseline.tags.length; i += 1) {
    if (baseline.tags[i].trim() !== current.tags[i].trim()) {
      return true;
    }
  }
  return false;
}

export function addDraftMetadataTag(
  existingTags: readonly string[],
  rawTag: string
): { tags: string[]; error: string | null; added: boolean } {
  const check = validateSingleDraftTag(rawTag, existingTags);
  if (!check.valid) {
    return {
      tags: [...existingTags],
      error: check.error,
      added: false,
    };
  }
  return {
    tags: [...existingTags, check.normalized],
    error: null,
    added: true,
  };
}

export function removeDraftMetadataTag(
  existingTags: readonly string[],
  tagToRemove: string
): string[] {
  return existingTags.filter((tag) => tag !== tagToRemove);
}

export interface DraftMetadataSubmissionGuard {
  tryAcquire: (modelId: string) => number | null;
  isCurrent: (token: number, modelId: string) => boolean;
  release: (token: number) => void;
  isSubmitting: () => boolean;
}

export function createDraftMetadataSubmissionGuard(): DraftMetadataSubmissionGuard {
  let activeToken: number | null = null;
  let activeModelId: string | null = null;
  let seq = 0;

  return {
    tryAcquire(modelId: string) {
      if (activeToken !== null) return null;
      seq += 1;
      activeToken = seq;
      activeModelId = modelId;
      return activeToken;
    },
    isCurrent(token: number, modelId: string) {
      return activeToken === token && activeModelId === modelId;
    },
    release(token: number) {
      if (activeToken === token) {
        activeToken = null;
        activeModelId = null;
      }
    },
    isSubmitting() {
      return activeToken !== null;
    },
  };
}

export function buildUpdateDraftMetadataPayload(
  values: DraftMetadataValues,
  expectedRevision: string | null | undefined
): UpdateDraftMetadataRequest {
  const revision = typeof expectedRevision === 'string' ? expectedRevision.trim() : '';
  if (!revision) {
    throw new Error('Draft revision token is missing. Reload the draft before saving.');
  }
  const validation = validateDraftMetadata(values);
  if (!validation.valid) {
    throw new Error(validation.summaryError || 'Draft metadata is invalid.');
  }
  return {
    name: validation.normalized.name,
    description: validation.normalized.description,
    tags: validation.normalized.tags,
    expectedRevision: revision,
  };
}
