import type { ModelSelectionError } from '../modelSelectionState';
import {
  DEFAULT_DEVELOPER_VISUALIZATION_MODE,
  normalizeDeveloperVisualizationMode,
  type DeveloperVisualizationMode,
} from './developerTopology';

export type DeveloperToolId = 'none';

export interface DeveloperComponentSelection {
  visibleComponentIds: string[];
  activeComponentId: string | null;
  componentError: string | null;
}

export interface DeveloperWorkspaceState {
  activeTool: DeveloperToolId;
  selectedModelId: string | null;
  selectionError: ModelSelectionError | null;
  selectedDocumentId: string | null;
  isDirty: boolean;
  visibleComponentIds: string[];
  activeComponentId: string | null;
  componentError: string | null;
  componentsByModelId: Record<string, DeveloperComponentSelection>;
  visualizationMode: DeveloperVisualizationMode;
  showVertices: boolean;
}

export function createInitialDeveloperState(): DeveloperWorkspaceState {
  return {
    activeTool: 'none',
    selectedModelId: null,
    selectionError: null,
    selectedDocumentId: null,
    isDirty: false,
    visibleComponentIds: [],
    activeComponentId: null,
    componentError: null,
    componentsByModelId: {},
    visualizationMode: DEFAULT_DEVELOPER_VISUALIZATION_MODE,
    showVertices: true,
  };
}

export function setDeveloperVisualizationMode(
  state: DeveloperWorkspaceState,
  mode: DeveloperVisualizationMode
): DeveloperWorkspaceState {
  const normalized = normalizeDeveloperVisualizationMode(mode);
  if (state.visualizationMode === normalized) {
    return state;
  }
  return {
    ...state,
    visualizationMode: normalized,
  };
}

export function setDeveloperShowVertices(
  state: DeveloperWorkspaceState,
  showVertices: boolean
): DeveloperWorkspaceState {
  const next = Boolean(showVertices);
  if (state.showVertices === next) {
    return state;
  }
  return {
    ...state,
    showVertices: next,
  };
}

export function toggleDeveloperShowVertices(
  state: DeveloperWorkspaceState
): DeveloperWorkspaceState {
  return {
    ...state,
    showVertices: !state.showVertices,
  };
}

export function setDeveloperDirty(
  state: DeveloperWorkspaceState,
  isDirty: boolean
): DeveloperWorkspaceState {
  const next = Boolean(isDirty);
  if (state.isDirty === next) {
    return state;
  }
  return {
    ...state,
    isDirty: next,
  };
}

