/**
 * Pure Developer Mode draft lifecycle helpers (ANAT-225C / ANAT-225E).
 *
 * Manages session-scoped Close / Reopen state transitions, AbortController +
 * monotonic-sequence stale-response guards, validation status labels, and
 * diagnostic-to-editor navigation targets without persisting ephemeral UI state
 * or coupling to Sculpt Mode.
 */

import type {
  DraftValidationDiagnostic,
  DraftValidationReadiness,
  DraftValidationStatus,
} from '../../api/backendClient';
import {
  selectDeveloperModel,
  type ModelCatalogState,
} from '../modelSelectionState';
import type { DeveloperWorkspaceState } from './DeveloperWorkspaceState';
import { setGeometrySelectionScope } from './geometrySelection';

export type DiagnosticEditorSectionId =
  | 'metadata'
  | 'parameters'
  | 'configuration'
  | 'expressions'
  | 'profiles'
  | 'regions'
  | 'bindings'
  | 'components'
  | 'recovery';

export interface DiagnosticEditorTarget {
  sectionId: DiagnosticEditorSectionId;
  anchorId: string;
  label: string;
}

export interface DraftAsyncOperationHandle {
  seq: number;
  targetModelId: string;
  signal: AbortSignal;
}

export interface DraftAsyncOperationGuard {
  begin: (targetModelId: string) => DraftAsyncOperationHandle;
  isCurrent: (seq: number, targetModelId: string) => boolean;
  invalidate: () => void;
  getCurrentSeq: () => number;
}

/**
 * Create an AbortController-backed monotonic async guard for Developer Mode
 * draft reopen, reload, and validation requests so stale responses after close,
 * model switch, or rapid re-triggers can never overwrite active state.
 */
export function createDraftAsyncOperationGuard(): DraftAsyncOperationGuard {
  let seq = 0;
  let activeModelId: string | null = null;
  let activeController: AbortController | null = null;

  const abortCurrent = () => {
    if (activeController) {
      try {
        activeController.abort();
      } catch {
        // ignore double abort
      }
      activeController = null;
    }
  };

  return {
    begin(targetModelId: string): DraftAsyncOperationHandle {
      abortCurrent();
      seq += 1;
      activeModelId = targetModelId;
      activeController = new AbortController();
      return {
        seq,
        targetModelId,
        signal: activeController.signal,
      };
    },
    isCurrent(candidateSeq: number, targetModelId: string): boolean {
      return candidateSeq === seq && activeModelId === targetModelId;
    },
    invalidate(): void {
      abortCurrent();
      seq += 1;
      activeModelId = null;
    },
    getCurrentSeq(): number {
      return seq;
    },
  };
}

/**
 * Close the currently active Developer Mode model/draft cleanly while preserving
 * session-scoped view preferences (visualizationMode, showVertices, and per-model
 * component selections in `componentsByModelId`) and remembering `lastClosedModelId`
 * for one-click in-session Reopen.
 */
export function closeDeveloperDraft(
  state: DeveloperWorkspaceState
): DeveloperWorkspaceState {
  const departingId = state.selectedModelId;
  const hasGeometrySelection = Boolean(
    state.geometrySelection &&
      (state.geometrySelection.scope !== null ||
        state.geometrySelection.selectedVertexIds.length > 0 ||
        state.geometrySelection.selectedEdgeIds.length > 0 ||
        state.geometrySelection.selectedFaceIds.length > 0)
  );
  if (
    departingId === null &&
    state.selectionError === null &&
    !state.isDirty &&
    !hasGeometrySelection
  ) {
    return state;
  }
  return {
    ...state,
    selectedModelId: null,
    lastClosedModelId: departingId ?? state.lastClosedModelId ?? null,
    selectionError: null,
    isDirty: false,
    visibleComponentIds: [],
    activeComponentId: null,
    componentError: null,
    ...(state.geometrySelection !== undefined
      ? { geometrySelection: setGeometrySelectionScope(state.geometrySelection, null) }
      : {}),
  };
}

/**
 * Reopen a model/draft in Developer Mode from the authoritative catalog state.
 * Restores any compatible in-session component visibility & active target from
 * `componentsByModelId`, preserves `visualizationMode` and `showVertices`, and
 * clears `isDirty` and any session-local geometry selection.
 */
export function reopenDeveloperDraft(
  state: DeveloperWorkspaceState,
  targetModelId: string,
  catalogState: ModelCatalogState
): DeveloperWorkspaceState {
  const trimmed = targetModelId.trim();
  if (!trimmed) {
    return state;
  }
  const selected = selectDeveloperModel(state, trimmed, catalogState);
  const savedComp = selected.componentsByModelId[trimmed];
  return {
    ...selected,
    isDirty: false,
    visibleComponentIds: savedComp ? [...savedComp.visibleComponentIds] : selected.visibleComponentIds,
    activeComponentId: savedComp ? savedComp.activeComponentId : selected.activeComponentId,
    componentError: savedComp ? savedComp.componentError : null,
    ...(selected.geometrySelection !== undefined
      ? { geometrySelection: setGeometrySelectionScope(selected.geometrySelection, null) }
      : {}),
  };
}

/**
 * Map a structured ANAT-225A/D diagnostic to the relevant Developer Mode editor
 * section anchor so users can jump straight to the affected configuration area.
 */
export function resolveDiagnosticEditorTarget(
  diagnostic: DraftValidationDiagnostic
): DiagnosticEditorTarget | null {
  const category = (diagnostic.category || '').toLowerCase();
  const path = (diagnostic.path || '').toLowerCase();

  if (category === 'storage' || category === 'plugin' || category === 'validator') {
    return {
      sectionId: 'recovery',
      anchorId: 'developer-draft-lifecycle-panel',
      label: 'Lifecycle & Recovery',
    };
  }
  if (category === 'profile' || path.startsWith('profiles.')) {
    return {
      sectionId: 'profiles',
      anchorId: 'developer-profile-editor',
      label: 'Profile Stations',
    };
  }
  if (category === 'expression' || path.startsWith('anatomy.derived')) {
    return {
      sectionId: 'expressions',
      anchorId: 'developer-expression-editor',
      label: 'Derived Metrics',
    };
  }
  if (category === 'configuration' || path.startsWith('anatomy.')) {
    return {
      sectionId: 'configuration',
      anchorId: 'developer-configuration-editor',
      label: 'Anatomical Coefficients',
    };
  }
  if (category === 'semantic_regions' || path.startsWith('semantic_regions')) {
    return {
      sectionId: 'regions',
      anchorId: 'developer-semantic-regions-panel',
      label: 'Semantic Regions',
    };
  }
  if (category === 'geometry_bindings' || path.startsWith('geometry_bindings')) {
    return {
      sectionId: 'bindings',
      anchorId: 'developer-geometry-bindings-panel',
      label: 'Geometry Bindings',
    };
  }
  if (category === 'parameter' || category === 'dependency' || path.startsWith('parameters.')) {
    return {
      sectionId: 'parameters',
      anchorId: 'developer-parameter-editor',
      label: 'Parameters',
    };
  }
  if (
    category === 'attachment' ||
    category === 'geometry' ||
    category === 'schema' ||
    path.startsWith('components')
  ) {
    return {
      sectionId: 'components',
      anchorId: 'developer-component-selector',
      label: 'Components',
    };
  }
  if (path.startsWith('manifest')) {
    return {
      sectionId: 'metadata',
      anchorId: 'developer-metadata-editor',
      label: 'Draft Metadata',
    };
  }
  return null;
}

export function formatValidationStatusLabel(status: DraftValidationStatus): string {
  switch (status) {
    case 'valid':
      return 'Valid';
    case 'valid_with_warnings':
      return 'Valid with warnings';
    case 'invalid':
      return 'Invalid';
    case 'validation_failed':
      return 'Validation failed';
  }
}

export function formatSaveReadinessLabel(readiness: DraftValidationReadiness): string {
  switch (readiness.saveStatus) {
    case 'ready':
      return 'Ready to save';
    case 'ready_with_warnings':
      return 'Ready to save (warnings)';
    case 'blocked':
      return 'Save blocked';
  }
}
