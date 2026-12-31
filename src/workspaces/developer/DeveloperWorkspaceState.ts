import type { ModelSelectionError } from '../modelSelectionState';
import {
  DEFAULT_DEVELOPER_VISUALIZATION_MODE,
  normalizeDeveloperVisualizationMode,
  type DeveloperVisualizationMode,
} from './developerTopology';
import {
  clearGeometrySelection,
  clearGeometrySelectionKind,
  createEmptyGeometrySelection,
  setActiveGeometryElementKind,
  setGeometrySelectionScope,
  type GeometryElementKind,
  type GeometrySelectionScope,
  type GeometrySelectionState,
} from './geometrySelection';
import {
  applyGeometryPickResult,
  type GeometryPickResult,
  type GeometrySelectionModifierMode,
} from './geometryPicking';

export type DeveloperToolId = 'none';

export type DeveloperSectionId =
  | 'overview'
  | 'mesh-assets'
  | 'components'
  | 'parameters'
  | 'configuration'
  | 'regions'
  | 'bindings'
  | 'validation';

export type ConfigurationSubSectionId =
  | 'coefficients'
  | 'expressions'
  | 'profiles'
  | 'readonly';

export interface ConfigurationSubSectionMeta {
  id: ConfigurationSubSectionId;
  label: string;
  shortLabel: string;
  description: string;
}

export const DEFAULT_CONFIGURATION_SUBSECTION: ConfigurationSubSectionId = 'coefficients';

export const CONFIGURATION_SUBSECTIONS: readonly ConfigurationSubSectionMeta[] = [
  {
    id: 'coefficients',
    label: 'Coefficients',
    shortLabel: 'Coeffs',
    description: 'Bounded numeric anatomical sculpt and feature coefficients.',
  },
  {
    id: 'expressions',
    label: 'Derived Metrics',
    shortLabel: 'Metrics',
    description: 'Safe AST-validated derived metric formulas referencing bound parameters.',
  },
  {
    id: 'profiles',
    label: 'Profile Stations',
    shortLabel: 'Profiles',
    description: 'Indexed numeric profile shaping values with immutable station structure.',
  },
  {
    id: 'readonly',
    label: 'Read-only Sections',
    shortLabel: 'Read-only',
    description: 'Protected topology, structural, and plugin-private configuration sections.',
  },
] as const;

export function isConfigurationSubSectionId(
  value: unknown
): value is ConfigurationSubSectionId {
  return (
    value === 'coefficients' ||
    value === 'expressions' ||
    value === 'profiles' ||
    value === 'readonly'
  );
}

export function normalizeConfigurationSubSectionId(
  value: unknown,
  fallback: ConfigurationSubSectionId = DEFAULT_CONFIGURATION_SUBSECTION
): ConfigurationSubSectionId {
  return isConfigurationSubSectionId(value) ? value : fallback;
}

export function resolveNextConfigurationSubSectionKey(
  current: ConfigurationSubSectionId,
  key: string,
  availableIds?: readonly ConfigurationSubSectionId[]
): ConfigurationSubSectionId | null {
  const list =
    availableIds && availableIds.length > 0
      ? availableIds
      : CONFIGURATION_SUBSECTIONS.map((s) => s.id);
  const index = list.indexOf(current);
  if (index < 0) return list[0] ?? DEFAULT_CONFIGURATION_SUBSECTION;
  const count = list.length;

  switch (key) {
    case 'ArrowRight':
    case 'ArrowDown':
      return list[(index + 1) % count];
    case 'ArrowLeft':
    case 'ArrowUp':
      return list[(index - 1 + count) % count];
    case 'Home':
      return list[0];
    case 'End':
      return list[count - 1];
    default:
      return null;
  }
}

export interface DeveloperNavigationTarget {
  section: DeveloperSectionId;
  configurationSubSection?: ConfigurationSubSectionId;
}

export interface DeveloperSectionMeta {
  id: DeveloperSectionId;
  label: string;
  shortLabel: string;
  description: string;
}

export const DEFAULT_DEVELOPER_SECTION: DeveloperSectionId = 'overview';

export const DEVELOPER_SECTIONS: readonly DeveloperSectionMeta[] = [
  {
    id: 'overview',
    label: 'Overview',
    shortLabel: 'Overview',
    description: 'Draft metadata and read-only model specification.',
  },
  {
    id: 'mesh-assets',
    label: 'Mesh Assets',
    shortLabel: 'Assets',
    description: 'Wavefront OBJ import, registered assets, topology summary, and read-only preview.',
  },
  {
    id: 'components',
    label: 'Components',
    shortLabel: 'Parts',
    description: 'Procedural component visibility, soloing, active target, and viewport framing.',
  },
  {
    id: 'parameters',
    label: 'Parameters',
    shortLabel: 'Params',
    description: 'Parameter definitions, unbound creation, lifecycle deprecation, and safe deletion.',
  },
  {
    id: 'configuration',
    label: 'Configuration',
    shortLabel: 'Config',
    description: 'Anatomical coefficients, derived metric expressions, and profile station shaping.',
  },
  {
    id: 'regions',
    label: 'Regions',
    shortLabel: 'Regions',
    description: 'Persistent conceptual semantic region hierarchy (independent of geometry bindings).',
  },
  {
    id: 'bindings',
    label: 'Bindings',
    shortLabel: 'Bindings',
    description: 'Explicit persistent bindings connecting semantic regions to canonical imported OBJ topology IDs.',
  },
  {
    id: 'validation',
    label: 'Validation',
    shortLabel: 'Validate',
    description: 'Complete draft validation, save readiness, diagnostics, recovery, and reopen.',
  },
] as const;

export function isDeveloperSectionId(value: unknown): value is DeveloperSectionId {
  return (
    value === 'overview' ||
    value === 'mesh-assets' ||
    value === 'components' ||
    value === 'parameters' ||
    value === 'configuration' ||
    value === 'regions' ||
    value === 'bindings' ||
    value === 'validation'
  );
}

export function normalizeDeveloperSectionId(value: unknown): DeveloperSectionId {
  return isDeveloperSectionId(value) ? value : DEFAULT_DEVELOPER_SECTION;
}

export function getDeveloperSectionMeta(id: DeveloperSectionId): DeveloperSectionMeta {
  return (
    DEVELOPER_SECTIONS.find((section) => section.id === id) ?? DEVELOPER_SECTIONS[0]
  );
}

export function resolveDeveloperNavigationTargetForAnchor(
  anchorId: string
): DeveloperNavigationTarget {
  switch (anchorId) {
    case 'developer-metadata-editor':
      return { section: 'overview' };
    case 'developer-mesh-assets-panel':
      return { section: 'mesh-assets' };
    case 'developer-component-selector':
      return { section: 'components' };
    case 'developer-parameter-editor':
      return { section: 'parameters' };
    case 'developer-configuration-editor':
      return { section: 'configuration', configurationSubSection: 'coefficients' };
    case 'developer-expression-editor':
      return { section: 'configuration', configurationSubSection: 'expressions' };
    case 'developer-profile-editor':
      return { section: 'configuration', configurationSubSection: 'profiles' };
    case 'developer-semantic-regions-panel':
      return { section: 'regions' };
    case 'developer-geometry-bindings-panel':
      return { section: 'bindings' };
    case 'developer-draft-lifecycle-panel':
      return { section: 'validation' };
    default:
      return { section: DEFAULT_DEVELOPER_SECTION };
  }
}

export function resolveDeveloperSectionForAnchor(anchorId: string): DeveloperSectionId {
  return resolveDeveloperNavigationTargetForAnchor(anchorId).section;
}

export interface FocusableElementLike {
  focus?: () => void;
}

export interface PanelContainerLike<TNode = unknown> {
  contains?(node: TNode): boolean;
}

/**
 * Safely transfers keyboard focus out of any newly hidden tabpanel container
 * onto the active tab or designated fallback target so focus is never trapped
 * inside a hidden subtree or silently dropped during programmatic navigation.
 * Returns true if focus was transferred.
 */
export function transferFocusOutOfHiddenPanels<TNode>(
  inactivePanels: readonly (PanelContainerLike<TNode> | null | undefined)[],
  fallbackTarget: FocusableElementLike | null | undefined,
  activeElement: TNode | null | undefined
): boolean {
  if (!activeElement || !fallbackTarget || typeof fallbackTarget.focus !== 'function') {
    return false;
  }
  const focusedInsideHidden = inactivePanels.some(
    (panel) => Boolean(panel && typeof panel.contains === 'function' && panel.contains(activeElement))
  );
  if (!focusedInsideHidden) {
    return false;
  }
  fallbackTarget.focus();
  return true;
}

export function resolveNextDeveloperSectionKey(
  current: DeveloperSectionId,
  key: string
): DeveloperSectionId | null {
  const index = DEVELOPER_SECTIONS.findIndex((s) => s.id === current);
  if (index < 0) return DEFAULT_DEVELOPER_SECTION;
  const count = DEVELOPER_SECTIONS.length;

  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return DEVELOPER_SECTIONS[(index + 1) % count].id;
    case 'ArrowUp':
    case 'ArrowLeft':
      return DEVELOPER_SECTIONS[(index - 1 + count) % count].id;
    case 'Home':
      return DEVELOPER_SECTIONS[0].id;
    case 'End':
      return DEVELOPER_SECTIONS[count - 1].id;
    default:
      return null;
  }
}

export interface DeveloperComponentSelection {
  visibleComponentIds: string[];
  activeComponentId: string | null;
  componentError: string | null;
}

export interface DeveloperWorkspaceState {
  activeTool: DeveloperToolId;
  activeSection?: DeveloperSectionId;
  selectedModelId: string | null;
  lastClosedModelId?: string | null;
  selectionError: ModelSelectionError | null;
  selectedDocumentId: string | null;
  isDirty: boolean;
  visibleComponentIds: string[];
  activeComponentId: string | null;
  componentError: string | null;
  componentsByModelId: Record<string, DeveloperComponentSelection>;
  visualizationMode: DeveloperVisualizationMode;
  showVertices: boolean;
  geometrySelection?: GeometrySelectionState;
}

const DEFAULT_EMPTY_GEOMETRY_SELECTION: GeometrySelectionState =
  createEmptyGeometrySelection();

export function getDeveloperGeometrySelection(
  state: DeveloperWorkspaceState
): GeometrySelectionState {
  return state.geometrySelection ?? DEFAULT_EMPTY_GEOMETRY_SELECTION;
}

export function setDeveloperGeometrySelection(
  state: DeveloperWorkspaceState,
  nextSelection: GeometrySelectionState
): DeveloperWorkspaceState {
  if (state.geometrySelection === nextSelection) {
    return state;
  }
  return {
    ...state,
    geometrySelection: nextSelection,
  };
}

export function setDeveloperGeometrySelectionScope(
  state: DeveloperWorkspaceState,
  nextScope: GeometrySelectionScope | null
): DeveloperWorkspaceState {
  const current = getDeveloperGeometrySelection(state);
  const nextSelection = setGeometrySelectionScope(current, nextScope);
  if (nextSelection === current && state.geometrySelection !== undefined) {
    return state;
  }
  if (nextSelection === current && nextScope === null && state.geometrySelection === undefined) {
    return state;
  }
  return {
    ...state,
    geometrySelection: nextSelection,
  };
}

export function clearDeveloperGeometrySelection(
  state: DeveloperWorkspaceState
): DeveloperWorkspaceState {
  if (!state.geometrySelection) {
    return state;
  }
  const nextSelection = clearGeometrySelection(state.geometrySelection);
  if (nextSelection === state.geometrySelection) {
    return state;
  }
  return {
    ...state,
    geometrySelection: nextSelection,
  };
}

export function setDeveloperGeometryElementKind(
  state: DeveloperWorkspaceState,
  kind: GeometryElementKind
): DeveloperWorkspaceState {
  const current = getDeveloperGeometrySelection(state);
  const nextSelection = setActiveGeometryElementKind(current, kind);
  if (nextSelection === current && state.geometrySelection !== undefined) {
    return state;
  }
  if (nextSelection === current && state.geometrySelection === undefined) {
    return state;
  }
  return {
    ...state,
    geometrySelection: nextSelection,
  };
}

export function clearDeveloperGeometrySelectionKind(
  state: DeveloperWorkspaceState,
  kind?: GeometryElementKind
): DeveloperWorkspaceState {
  if (!state.geometrySelection) {
    return state;
  }
  const targetKind = kind ?? state.geometrySelection.activeKind;
  const nextSelection = clearGeometrySelectionKind(state.geometrySelection, targetKind);
  if (nextSelection === state.geometrySelection) {
    return state;
  }
  return {
    ...state,
    geometrySelection: nextSelection,
  };
}

export function applyDeveloperGeometryPick(
  state: DeveloperWorkspaceState,
  result: GeometryPickResult,
  modifierMode: GeometrySelectionModifierMode = 'replace'
): DeveloperWorkspaceState {
  const current = getDeveloperGeometrySelection(state);
  const nextSelection = applyGeometryPickResult(current, result, modifierMode);
  if (nextSelection === current) {
    return state;
  }
  return {
    ...state,
    geometrySelection: nextSelection,
  };
}

export function getDeveloperActiveSection(
  state: DeveloperWorkspaceState
): DeveloperSectionId {
  return normalizeDeveloperSectionId(state.activeSection);
}

export function setDeveloperActiveSection(
  state: DeveloperWorkspaceState,
  section: DeveloperSectionId
): DeveloperWorkspaceState {
  const normalized = normalizeDeveloperSectionId(section);
  if (getDeveloperActiveSection(state) === normalized && state.activeSection === normalized) {
    return state;
  }
  return {
    ...state,
    activeSection: normalized,
  };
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

