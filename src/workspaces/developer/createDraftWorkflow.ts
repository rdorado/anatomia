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
 * Selects a newly created draft in Developer Mode while preserving compatible
 * component visibility, active component, and visualization settings from the
 * source model. If the draft's component structure differs, incompatible IDs are
 * pruned and safely reconciled.
 */
export function selectCreatedDraftInDeveloper(
  prevState: DeveloperWorkspaceState,
  sourceModelId: string,
  createdModelId: string,
  nextCatalogState: ModelCatalogState
): DeveloperWorkspaceState {
  const selected = selectDeveloperModel(prevState, createdModelId, nextCatalogState);
  if (selected.selectedModelId !== createdModelId || selected.selectionError) {
    return selected;
  }

  const sourceHasExplicitSelection =
    prevState.selectedModelId === sourceModelId
      ? sourceModelId in prevState.componentsByModelId ||
        prevState.visibleComponentIds.length > 0 ||
        prevState.activeComponentId !== null
      : sourceModelId in prevState.componentsByModelId;

  if (!sourceHasExplicitSelection) {
    return selected;
  }

  const sourceSelection =
    prevState.selectedModelId === sourceModelId
      ? {
          visibleComponentIds: prevState.visibleComponentIds,
          activeComponentId: prevState.activeComponentId,
        }
      : prevState.componentsByModelId[sourceModelId];

  if (!sourceSelection) {
    return selected;
  }

  const createdSummary =
    nextCatalogState.models.find((m) => m.modelId === createdModelId) ?? null;
  const declaredIds =
    createdSummary?.components && createdSummary.components.length > 0
      ? createdSummary.components.map((c) => c.id)
      : createdSummary?.componentIds ?? [];

  let nextVisible: string[];
  let nextActive: string | null;

  if (declaredIds.length > 0) {
    const validSet = new Set(declaredIds);
    const compatibleVisible = declaredIds.filter((id) =>
      sourceSelection.visibleComponentIds.includes(id)
    );
    // If the user had visible components on the source model but none match the
    // draft's structure, safely fall back to the draft's default/first components.
    if (sourceSelection.visibleComponentIds.length > 0 && compatibleVisible.length === 0) {
      const defaults =
        createdSummary?.components && createdSummary.components.length > 0
          ? createdSummary.components
              .filter((c) => c.defaultEnabled || !c.optional)
              .map((c) => c.id)
          : [];
      nextVisible = defaults.length > 0 ? defaults : [declaredIds[0]];
    } else {
      nextVisible = compatibleVisible;
    }

    nextActive =
      sourceSelection.activeComponentId && validSet.has(sourceSelection.activeComponentId)
        ? sourceSelection.activeComponentId
        : nextVisible[0] ?? declaredIds[0] ?? null;
  } else {
    // Summary omitted component metadata; seed and let reconcileDeveloperComponentsForModel
    // safely prune/reconcile once ModelDetail arrives.
    nextVisible = [...sourceSelection.visibleComponentIds];
    nextActive = sourceSelection.activeComponentId;
  }

  return {
    ...selected,
    visibleComponentIds: nextVisible,
    activeComponentId: nextActive,
    componentError: null,
    componentsByModelId: {
      ...selected.componentsByModelId,
      [createdModelId]: {
        visibleComponentIds: nextVisible,
        activeComponentId: nextActive,
        componentError: null,
      },
    },
  };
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
  const nextDeveloperState = selectCreatedDraftInDeveloper(
    params.developerState,
    params.sourceModelId,
    created.modelId,
    nextCatalogState
  );
  return {
    created,
    nextCatalogState,
    nextDeveloperState,
  };
}
