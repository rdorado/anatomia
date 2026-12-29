import type {
  ComponentDescriptorSchema,
  ModelDetail,
  ModelSummary,
} from '../../api/backendClient';
import type {
  DeveloperComponentSelection,
  DeveloperWorkspaceState,
} from './DeveloperWorkspaceState';

export interface DeveloperComponentGenerationPlan {
  requestedVisibleIds: string[];
  generationComponentIds: string[];
  dependencyOnlyComponentIds: string[];
  invalidComponentIds: string[];
  missingDependencies: Array<{ componentId: string; dependencyId: string }>;
}

/**
 * Discovers declared components strictly from model metadata without hardcoding
 * model-specific component names.
 */
export function discoverModelComponents(
  detail: ModelDetail | null | undefined,
  summary?: ModelSummary | null | undefined
): ComponentDescriptorSchema[] {
  const source =
    detail && Array.isArray(detail.components) && detail.components.length > 0
      ? detail.components
      : summary && Array.isArray(summary.components) && summary.components.length > 0
        ? summary.components
        : [];

  const seen = new Set<string>();
  const result: ComponentDescriptorSchema[] = [];
  for (const comp of source) {
    if (!comp || typeof comp.id !== 'string') continue;
    const id = comp.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push({
      ...comp,
      id,
      dependencies: Array.isArray(comp.dependencies) ? [...comp.dependencies] : [],
    });
  }
  return result;
}

/**
 * Derives default visible components from metadata (`defaultEnabled || !optional`),
 * falling back to the first declared component when all components are optional
 * and disabled by default.
 */
export function getDefaultVisibleComponentIds(
  components: readonly ComponentDescriptorSchema[]
): string[] {
  if (components.length === 0) return [];
  const defaults = components
    .filter((comp) => comp.defaultEnabled || !comp.optional)
    .map((comp) => comp.id);
  if (defaults.length > 0) {
    return defaults;
  }
  return [components[0].id];
}

/**
 * Derives the initial active component for future Developer authoring tools.
 */
export function getDefaultActiveComponentId(
  components: readonly ComponentDescriptorSchema[],
  visibleIds: readonly string[]
): string | null {
  if (components.length === 0) return null;
  const validIds = new Set(components.map((c) => c.id));
  for (const id of visibleIds) {
    if (validIds.has(id)) return id;
  }
  return components[0].id;
}

/**
 * Resolves the minimal generation component plan for a set of visible
 * components by walking transitive `dependencies` in topological order while
 * tracking dependency-only components that must stay hidden from the viewport.
 */
export function resolveComponentGenerationPlan(
  components: readonly ComponentDescriptorSchema[],
  visibleComponentIds: readonly string[]
): DeveloperComponentGenerationPlan {
  const byId = new Map<string, ComponentDescriptorSchema>();
  for (const comp of components) {
    byId.set(comp.id, comp);
  }

  const requestedVisibleIds: string[] = [];
  const requestedSet = new Set<string>();
  const invalidComponentIds: string[] = [];
  const invalidSet = new Set<string>();

  for (const rawId of visibleComponentIds) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id || !byId.has(id)) {
      if (!invalidSet.has(rawId)) {
        invalidSet.add(rawId);
        invalidComponentIds.push(rawId);
      }
      continue;
    }
    if (!requestedSet.has(id)) {
      requestedSet.add(id);
      requestedVisibleIds.push(id);
    }
  }

  const orderedGeneration: string[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const missingDependencies: Array<{ componentId: string; dependencyId: string }> = [];
  const missingKeys = new Set<string>();

  const visit = (cid: string) => {
    if (visited.has(cid) || visiting.has(cid)) return;
    const comp = byId.get(cid);
    if (!comp) return;
    visiting.add(cid);
    for (const depId of comp.dependencies) {
      if (!byId.has(depId)) {
        const key = `${cid}->${depId}`;
        if (!missingKeys.has(key)) {
          missingKeys.add(key);
          missingDependencies.push({ componentId: cid, dependencyId: depId });
        }
        continue;
      }
      visit(depId);
    }
    visiting.delete(cid);
    visited.add(cid);
    orderedGeneration.push(cid);
  };

  // Preserve declared model order for top-level iteration while ensuring
  // every dependency appears before its dependents.
  for (const comp of components) {
    if (requestedSet.has(comp.id)) {
      visit(comp.id);
    }
  }

  const dependencyOnlyComponentIds = orderedGeneration.filter(
    (cid) => !requestedSet.has(cid)
  );

  // Normalize requestedVisibleIds to declared component order
  const normalizedVisible = components
    .map((c) => c.id)
    .filter((cid) => requestedSet.has(cid));

  return {
    requestedVisibleIds: normalizedVisible,
    generationComponentIds: orderedGeneration,
    dependencyOnlyComponentIds,
    invalidComponentIds,
    missingDependencies,
  };
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function withUpdatedModelComponentSelection(
  state: DeveloperWorkspaceState,
  modelId: string,
  next: DeveloperComponentSelection
): DeveloperWorkspaceState {
  const prevSaved = state.componentsByModelId[modelId];
  const sameTopLevel =
    areStringArraysEqual(state.visibleComponentIds, next.visibleComponentIds) &&
    state.activeComponentId === next.activeComponentId &&
    state.componentError === next.componentError;
  const sameSaved =
    prevSaved !== undefined &&
    areStringArraysEqual(prevSaved.visibleComponentIds, next.visibleComponentIds) &&
    prevSaved.activeComponentId === next.activeComponentId &&
    prevSaved.componentError === next.componentError;

  if (sameTopLevel && sameSaved) {
    return state;
  }

  return {
    ...state,
    visibleComponentIds: next.visibleComponentIds,
    activeComponentId: next.activeComponentId,
    componentError: next.componentError,
    componentsByModelId: {
      ...state.componentsByModelId,
      [modelId]: next,
    },
  };
}

/**
 * Reconciles Developer Mode component visibility and active component selection
 * whenever a model's metadata finishes loading or changes. Preserves existing
 * per-model selections across workspace switches while pruning stale IDs.
 */
export function reconcileDeveloperComponentsForModel(
  state: DeveloperWorkspaceState,
  modelDetail: ModelDetail | null
): DeveloperWorkspaceState {
  const modelId = state.selectedModelId;
  if (!modelId || !modelDetail || modelDetail.modelId !== modelId) {
    return state;
  }

  const components = discoverModelComponents(modelDetail);
  if (components.length === 0) {
    const label = modelDetail.name || modelDetail.label || modelDetail.modelId;
    return withUpdatedModelComponentSelection(state, modelId, {
      visibleComponentIds: [],
      activeComponentId: null,
      componentError: `Model '${label}' defines no previewable components.`,
    });
  }

  const validIds = new Set(components.map((c) => c.id));
  const saved = state.componentsByModelId[modelId];

  if (saved) {
    const prunedVisible = components
      .map((c) => c.id)
      .filter((cid) => saved.visibleComponentIds.includes(cid));
    const nextActive =
      saved.activeComponentId && validIds.has(saved.activeComponentId)
        ? saved.activeComponentId
        : getDefaultActiveComponentId(components, prunedVisible);

    // If previously saved IDs were all invalid (non-empty -> empty), restore defaults safely
    const finalVisible =
      saved.visibleComponentIds.length > 0 && prunedVisible.length === 0
        ? getDefaultVisibleComponentIds(components)
        : prunedVisible;

    return withUpdatedModelComponentSelection(state, modelId, {
      visibleComponentIds: finalVisible,
      activeComponentId: nextActive,
      componentError: null,
    });
  }

  const defaultVisible = getDefaultVisibleComponentIds(components);
  const defaultActive = getDefaultActiveComponentId(components, defaultVisible);
  return withUpdatedModelComponentSelection(state, modelId, {
    visibleComponentIds: defaultVisible,
    activeComponentId: defaultActive,
    componentError: null,
  });
}

export function setDeveloperVisibleComponents(
  state: DeveloperWorkspaceState,
  componentIds: readonly string[],
  components: readonly ComponentDescriptorSchema[]
): DeveloperWorkspaceState {
  const modelId = state.selectedModelId;
  if (!modelId) return state;

  if (components.length === 0) {
    return withUpdatedModelComponentSelection(state, modelId, {
      visibleComponentIds: [],
      activeComponentId: null,
      componentError: `Model '${modelId}' defines no previewable components.`,
    });
  }

  const plan = resolveComponentGenerationPlan(components, componentIds);
  if (plan.invalidComponentIds.length > 0) {
    return withUpdatedModelComponentSelection(state, modelId, {
      visibleComponentIds: state.visibleComponentIds,
      activeComponentId: state.activeComponentId,
      componentError: `Invalid component ID '${plan.invalidComponentIds[0]}' for model '${modelId}'.`,
    });
  }

  if (plan.missingDependencies.length > 0) {
    const missing = plan.missingDependencies[0];
    return withUpdatedModelComponentSelection(state, modelId, {
      visibleComponentIds: state.visibleComponentIds,
      activeComponentId: state.activeComponentId,
      componentError: `Component '${missing.componentId}' depends on missing component '${missing.dependencyId}'.`,
    });
  }

  return withUpdatedModelComponentSelection(state, modelId, {
    visibleComponentIds: plan.requestedVisibleIds,
    activeComponentId: state.activeComponentId,
    componentError: null,
  });
}

export function toggleDeveloperComponentVisibility(
  state: DeveloperWorkspaceState,
  componentId: string,
  components: readonly ComponentDescriptorSchema[]
): DeveloperWorkspaceState {
  const modelId = state.selectedModelId;
  if (!modelId) return state;

  const valid = components.some((c) => c.id === componentId);
  if (!valid) {
    return withUpdatedModelComponentSelection(state, modelId, {
      visibleComponentIds: state.visibleComponentIds,
      activeComponentId: state.activeComponentId,
      componentError: `Invalid component ID '${componentId}' for model '${modelId}'.`,
    });
  }

  const isCurrentlyVisible = state.visibleComponentIds.includes(componentId);
  const nextIds = isCurrentlyVisible
    ? state.visibleComponentIds.filter((id) => id !== componentId)
    : [...state.visibleComponentIds, componentId];

  return setDeveloperVisibleComponents(state, nextIds, components);
}

export function showAllDeveloperComponents(
  state: DeveloperWorkspaceState,
  components: readonly ComponentDescriptorSchema[]
): DeveloperWorkspaceState {
  return setDeveloperVisibleComponents(
    state,
    components.map((c) => c.id),
    components
  );
}

export function hideAllDeveloperComponents(
  state: DeveloperWorkspaceState,
  components: readonly ComponentDescriptorSchema[]
): DeveloperWorkspaceState {
  return setDeveloperVisibleComponents(state, [], components);
}

export function soloDeveloperComponent(
  state: DeveloperWorkspaceState,
  componentId: string,
  components: readonly ComponentDescriptorSchema[]
): DeveloperWorkspaceState {
  return setDeveloperVisibleComponents(state, [componentId], components);
}

/**
 * Updates the active component for future Developer Mode authoring tools
 * without hiding or altering any currently visible components.
 */
export function setDeveloperActiveComponent(
  state: DeveloperWorkspaceState,
  componentId: string | null,
  components: readonly ComponentDescriptorSchema[]
): DeveloperWorkspaceState {
  const modelId = state.selectedModelId;
  if (!modelId) return state;

  if (componentId === null) {
    return withUpdatedModelComponentSelection(state, modelId, {
      visibleComponentIds: state.visibleComponentIds,
      activeComponentId: null,
      componentError: null,
    });
  }

  const valid = components.some((c) => c.id === componentId);
  if (!valid) {
    return withUpdatedModelComponentSelection(state, modelId, {
      visibleComponentIds: state.visibleComponentIds,
      activeComponentId: state.activeComponentId,
      componentError: `Invalid component ID '${componentId}' for model '${modelId}'.`,
    });
  }

  return withUpdatedModelComponentSelection(state, modelId, {
    visibleComponentIds: state.visibleComponentIds,
    activeComponentId: componentId,
    componentError: null,
  });
}
