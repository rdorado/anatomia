import type { ModelSelectionError } from '../modelSelectionState';

export type DeveloperToolId = 'none';

export interface DeveloperWorkspaceState {
  activeTool: DeveloperToolId;
  selectedModelId: string | null;
  selectionError: ModelSelectionError | null;
  selectedDocumentId: string | null;
  isDirty: boolean;
}

export function createInitialDeveloperState(): DeveloperWorkspaceState {
  return {
    activeTool: 'none',
    selectedModelId: null,
    selectionError: null,
    selectedDocumentId: null,
    isDirty: false,
  };
}
