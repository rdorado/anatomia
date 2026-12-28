import type {
  CreateDraftResponse,
  ModelCatalogError,
  ModelCatalogResponse,
  ModelSummary,
} from '../../api/backendClient';
import {
  selectDeveloperModel,
  type ModelCatalogState,
  type ModelSelectionError,
} from '../modelSelectionState';
import type { DeveloperWorkspaceState } from './DeveloperWorkspaceState';

export const MAX_DRAFT_NAME_LENGTH = 80;

export interface DraftEligibilityParams {
  selectedModelId: string | null;
  summary: ModelSummary | null;
  catalogError: ModelCatalogError | null;
  selectionError: ModelSelectionError | null;
  catalogLoading?: boolean;
}

/**
 * Returns true strictly when Developer Mode has a valid, available source model
 * selected (either packaged or an existing user-defined draft).
 */
export function canCreateDraftFromSelection({
  selectedModelId,
  summary,
  catalogError,
  selectionError,
  catalogLoading = false,
}: DraftEligibilityParams): boolean {
  if (catalogLoading) return false;
  if (!selectedModelId || !selectedModelId.trim()) return false;
  if (!summary || summary.modelId !== selectedModelId) return false;
  if (summary.available === false) return false;
  if (catalogError) return false;
  if (selectionError) return false;
  return true;
}

export type DraftNameValidationResult =
  | { valid: true; trimmed: string }
  | { valid: false; error: string };

export function validateDraftName(rawName: string): DraftNameValidationResult {
  const trimmed = rawName.trim();
  if (!trimmed) {
    return { valid: false, error: 'Enter a name for the new draft.' };
  }
  if (trimmed.length > MAX_DRAFT_NAME_LENGTH) {
    return {
      valid: false,
      error: `Draft name must be at most ${MAX_DRAFT_NAME_LENGTH} characters.`,
    };
  }
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return {
        valid: false,
        error: 'Draft name cannot contain control characters or line breaks.',
      };
    }
  }
  return { valid: true, trimmed };
}

export function getSuggestedDraftName(
  summary: ModelSummary | null,
  selectedModelId: string | null
): string {
  const base =
    summary?.label?.trim() ||
    summary?.name?.trim() ||
    selectedModelId?.trim() ||
    '';
  if (!base) return '';
  if (/\bdraft$/i.test(base)) {
    return `${base} Copy`.slice(0, MAX_DRAFT_NAME_LENGTH);
  }
  return `${base} Draft`.slice(0, MAX_DRAFT_NAME_LENGTH);
}

export interface SubmissionGuard {
  isInFlight: () => boolean;
  run: <T>(task: () => Promise<T>) => Promise<{ skipped: true } | { skipped: false; value: T }>;
}

/**
 * Prevents duplicate concurrent submissions while a draft creation request is in flight.
 */
export function createSubmissionGuard(): SubmissionGuard {
  let inFlight = false;
  return {
    isInFlight: () => inFlight,
    async run<T>(
      task: () => Promise<T>
    ): Promise<{ skipped: true } | { skipped: false; value: T }> {
      if (inFlight) {
        return { skipped: true };
      }
      inFlight = true;
      try {
        const value = await task();
        return { skipped: false, value };
      } finally {
        inFlight = false;
      }
    },
  };
}

export interface CreateDraftWorkflowResult {
  created: CreateDraftResponse;
  nextCatalogState: ModelCatalogState;
  nextDeveloperState: DeveloperWorkspaceState;
}

/**
 * Coordinates creating a draft, refreshing the catalog, and selecting the new
 * draft in Developer Mode without touching Sculpt selection state.
 */
export async function executeCreateDraftWorkflow(params: {
  sourceModelId: string;
  name: string;
  developerState: DeveloperWorkspaceState;
  createDraft: (sourceModelId: string, name: string) => Promise<CreateDraftResponse>;
  fetchCatalog: () => Promise<ModelCatalogResponse>;
}): Promise<CreateDraftWorkflowResult> {
  const validation = validateDraftName(params.name);
  if (!validation.valid) {
    throw new Error(validation.error);
  }
  const created = await params.createDraft(params.sourceModelId, validation.trimmed);
  const refreshedCatalog = await params.fetchCatalog();
  const nextCatalogState: ModelCatalogState = {
    models: refreshedCatalog.models,
    errors: refreshedCatalog.errors,
    loaded: true,
  };
  const nextDeveloperState = selectDeveloperModel(
    params.developerState,
    created.modelId,
    nextCatalogState
  );
  return {
    created,
    nextCatalogState,
    nextDeveloperState,
  };
}
