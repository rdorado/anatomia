import {
  DEFAULT_BODY_PARAMS,
  DEFAULT_FACE_PARAMS,
  HAIR_COLORS,
  IRIS_COLORS,
  LIP_COLORS,
  SKIN_TONES,
  type BodyParams,
  type CharacterParams,
  type ControlCategory,
  type FaceParams,
  type MaterialAppearance,
  type MeshResolution,
  type SculptMode,
} from '../types/faceParams';
import type {
  ModelCatalogError,
  ModelDetail,
  ModelParameterValue,
  ModelPresetDTO,
  ModelSummary,
} from '../api/backendClient';
import type { MeshStats } from '../components/Viewport3D';
import type { DeveloperWorkspaceState } from './developer/DeveloperWorkspaceState';

export const DEFAULT_SCULPT_MODEL_ID = 'human';
export const MAX_SCULPT_HISTORY = 25;

const MODEL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export interface ModelSelectionError {
  modelId: string;
  reason: 'invalid' | 'missing' | 'unavailable';
  message: string;
}

export interface SculptHistorySnapshot extends CharacterParams {
  extra: Record<string, ModelParameterValue>;
}

export interface SculptModelCustomization {
  face: FaceParams;
  body: BodyParams;
  extraValues: Record<string, ModelParameterValue>;
  history: SculptHistorySnapshot[];
  future: SculptHistorySnapshot[];
  sculptMode: SculptMode;
  activeCategory: ControlCategory;
  appearance: MaterialAppearance;
  resolution: MeshResolution;
  customPresets: ModelPresetDTO[];
  meshStats: MeshStats | null;
}

export interface SculptModelSelectionState {
  selectedModelId: string;
  error: ModelSelectionError | null;
  byModelId: Record<string, SculptModelCustomization>;
}

export interface ModelCatalogState {
  models: ModelSummary[];
  errors: ModelCatalogError[];
  loaded: boolean;
}

export function createDefaultAppearance(): MaterialAppearance {
  return {
    finish: 'clay',
    skinTone: SKIN_TONES[1].hex,
    irisColor: IRIS_COLORS[0].hex,
    hairColor: HAIR_COLORS[1].hex,
    lipColor: LIP_COLORS[0].hex,
    lipIntensity: 0.72,
    wireframe: false,
    showEyes: true,
    showEars: true,
    showBrows: true,
    showLashes: true,
    showBody: false,
  };
}

export function cloneHistorySnapshot(snapshot: SculptHistorySnapshot): SculptHistorySnapshot {
  return {
    face: { ...snapshot.face },
    body: { ...snapshot.body },
    extra: { ...snapshot.extra },
  };
}

export function createDefaultSculptCustomization(
  overrides?: Partial<SculptModelCustomization>
): SculptModelCustomization {
  return {
    face: overrides?.face ? { ...overrides.face } : { ...DEFAULT_FACE_PARAMS },
    body: overrides?.body ? { ...overrides.body } : { ...DEFAULT_BODY_PARAMS },
    extraValues: overrides?.extraValues ? { ...overrides.extraValues } : {},
    history: overrides?.history ? overrides.history.map(cloneHistorySnapshot) : [],
    future: overrides?.future ? overrides.future.map(cloneHistorySnapshot) : [],
    sculptMode: overrides?.sculptMode ?? 'face',
    activeCategory: overrides?.activeCategory ?? 'identity',
    appearance: overrides?.appearance
      ? { ...overrides.appearance }
      : createDefaultAppearance(),
    resolution: overrides?.resolution ?? 'medium',
    customPresets: overrides?.customPresets ? [...overrides.customPresets] : [],
    meshStats: overrides?.meshStats ? { ...overrides.meshStats } : null,
  };
}

export function createInitialSculptSelectionState(
  defaultModelId: string = DEFAULT_SCULPT_MODEL_ID
): SculptModelSelectionState {
  return {
    selectedModelId: defaultModelId,
    error: null,
    byModelId: {
      [defaultModelId]: createDefaultSculptCustomization(),
    },
  };
}

export function createInitialCatalogState(): ModelCatalogState {
  return {
    models: [],
    errors: [],
    loaded: false,
  };
}

export function getActiveSculptCustomization(
  state: SculptModelSelectionState
): SculptModelCustomization {
  return state.byModelId[state.selectedModelId] ?? createDefaultSculptCustomization();
}

export function extractExtraDefaults(
  detail: ModelDetail
): Record<string, ModelParameterValue> {
  const nextExtra: Record<string, ModelParameterValue> = {};
  for (const pdef of detail.parameters) {
    if (!(pdef.id in DEFAULT_FACE_PARAMS) && !(pdef.id in DEFAULT_BODY_PARAMS)) {
      nextExtra[pdef.id] = pdef.default;
    }
  }
  return nextExtra;
}

export function areParamMapsEqual(
  a: Record<string, ModelParameterValue>,
  b: Record<string, ModelParameterValue>
): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!(key in b)) return false;
    const va = a[key];
    const vb = b[key];
    if (Array.isArray(va) && Array.isArray(vb)) {
      if (va.length !== vb.length) return false;
      for (let i = 0; i < va.length; i++) {
        if (va[i] !== vb[i]) return false;
      }
    } else if (va !== vb) {
      return false;
    }
  }
  return true;
}

export function mergeMissingExtraDefaults(
  current: Record<string, ModelParameterValue>,
  defaults: Record<string, ModelParameterValue>
): Record<string, ModelParameterValue> {
  let changed = false;
  const merged: Record<string, ModelParameterValue> = { ...current };
  for (const [key, value] of Object.entries(defaults)) {
    if (!(key in merged)) {
      merged[key] = value;
      changed = true;
    }
  }
  return changed ? merged : current;
}

export function validateModelSelection(
  rawModelId: string,
  catalog: ModelSummary[],
  catalogErrors: ModelCatalogError[],
  catalogLoaded: boolean,
  options?: { requirePublished?: boolean }
): ModelSelectionError | null {
  const modelId = rawModelId.trim();
  if (!modelId || !MODEL_ID_PATTERN.test(modelId)) {
    return {
      modelId: rawModelId,
      reason: 'invalid',
      message: `Invalid model identifier '${rawModelId}'.`,
    };
  }

  const catalogErr = catalogErrors.find((e) => e.modelId === modelId);
  if (catalogErr) {
    return {
      modelId,
      reason: 'unavailable',
      message: catalogErr.error || `Model '${modelId}' is unavailable.`,
    };
  }

  if (!catalogLoaded) {
    return null;
  }

  const summary = catalog.find((m) => m.modelId === modelId);
  if (!summary) {
    return {
      modelId,
      reason: 'missing',
      message: `Model '${modelId}' was not found in the catalog.`,
    };
  }

  if (summary.available === false) {
    return {
      modelId,
      reason: 'unavailable',
      message: `Model '${modelId}' is currently unavailable.`,
    };
  }

  if (options?.requirePublished && summary.status && summary.status !== 'published') {
    return {
      modelId,
      reason: 'unavailable',
      message: `Model '${modelId}' is '${summary.status}' and not published for Sculpt Mode.`,
    };
  }

  return null;
}

export function selectSculptModel(
  state: SculptModelSelectionState,
  rawModelId: string,
  catalogState: ModelCatalogState
): SculptModelSelectionState {
  const modelId = rawModelId.trim();
  const validationError = validateModelSelection(
    modelId,
    catalogState.models,
    catalogState.errors,
    catalogState.loaded,
    { requirePublished: true }
  );

  if (validationError) {
    if (
      state.error &&
      state.error.modelId === validationError.modelId &&
      state.error.reason === validationError.reason &&
      state.error.message === validationError.message
    ) {
      return state;
    }
    return {
      ...state,
      error: validationError,
    };
  }

  if (modelId === state.selectedModelId) {
    return state.error ? { ...state, error: null } : state;
  }

  const existing = state.byModelId[modelId];
  return {
    selectedModelId: modelId,
    error: null,
    byModelId: existing
      ? state.byModelId
      : {
          ...state.byModelId,
          [modelId]: createDefaultSculptCustomization(),
        },
  };
}

export function selectDeveloperModel(
  state: DeveloperWorkspaceState,
  rawModelId: string | null,
  catalogState: ModelCatalogState
): DeveloperWorkspaceState {
  if (rawModelId === null) {
    if (state.selectedModelId === null && state.selectionError === null) {
      return state;
    }
    return {
      ...state,
      selectedModelId: null,
      selectionError: null,
    };
  }

  const modelId = rawModelId.trim();
  const validationError = validateModelSelection(
    modelId,
    catalogState.models,
    catalogState.errors,
    catalogState.loaded,
    { requirePublished: false }
  );

  if (validationError) {
    if (
      state.selectionError &&
      state.selectionError.modelId === validationError.modelId &&
      state.selectionError.reason === validationError.reason &&
      state.selectionError.message === validationError.message
    ) {
      return state;
    }
    return {
      ...state,
      selectionError: validationError,
    };
  }

  if (modelId === state.selectedModelId) {
    return state.selectionError ? { ...state, selectionError: null } : state;
  }

  return {
    ...state,
    selectedModelId: modelId,
    selectionError: null,
  };
}

export function updateSculptCustomizationForModel(
  state: SculptModelSelectionState,
  modelId: string,
  updater: (current: SculptModelCustomization) => SculptModelCustomization
): SculptModelSelectionState {
  const current = state.byModelId[modelId] ?? createDefaultSculptCustomization();
  const next = updater(current);
  if (next === current && modelId in state.byModelId) {
    return state;
  }
  return {
    ...state,
    byModelId: {
      ...state.byModelId,
      [modelId]: next,
    },
  };
}

export function updateActiveSculptCustomization(
  state: SculptModelSelectionState,
  updater: (current: SculptModelCustomization) => SculptModelCustomization
): SculptModelSelectionState {
  return updateSculptCustomizationForModel(state, state.selectedModelId, updater);
}

export function pushSculptHistory(
  cust: SculptModelCustomization,
  snapshot: SculptHistorySnapshot
): SculptModelCustomization {
  const nextHistory = [
    ...cust.history.slice(-(MAX_SCULPT_HISTORY - 1)),
    cloneHistorySnapshot(snapshot),
  ];
  return {
    ...cust,
    history: nextHistory,
    future: cust.future.length > 0 ? [] : cust.future,
  };
}

export function undoSculptHistory(
  cust: SculptModelCustomization
): SculptModelCustomization {
  if (cust.history.length === 0) return cust;
  const last = cust.history[cust.history.length - 1];
  const currentSnapshot: SculptHistorySnapshot = {
    face: { ...cust.face },
    body: { ...cust.body },
    extra: { ...cust.extraValues },
  };
  return {
    ...cust,
    face: { ...last.face },
    body: { ...last.body },
    extraValues: { ...last.extra },
    history: cust.history.slice(0, -1),
    future: [...cust.future.slice(-(MAX_SCULPT_HISTORY - 1)), currentSnapshot],
  };
}

export function redoSculptHistory(
  cust: SculptModelCustomization
): SculptModelCustomization {
  if (cust.future.length === 0) return cust;
  const next = cust.future[cust.future.length - 1];
  const currentSnapshot: SculptHistorySnapshot = {
    face: { ...cust.face },
    body: { ...cust.body },
    extra: { ...cust.extraValues },
  };
  return {
    ...cust,
    face: { ...next.face },
    body: { ...next.body },
    extraValues: { ...next.extra },
    history: [...cust.history.slice(-(MAX_SCULPT_HISTORY - 1)), currentSnapshot],
    future: cust.future.slice(0, -1),
  };
}
