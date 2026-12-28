export type DeveloperToolId = 'none';

export interface DeveloperWorkspaceState {
  activeTool: DeveloperToolId;
  selectedDocumentId: string | null;
  isDirty: boolean;
}

export function createInitialDeveloperState(): DeveloperWorkspaceState {
  return {
    activeTool: 'none',
    selectedDocumentId: null,
    isDirty: false,
  };
}
