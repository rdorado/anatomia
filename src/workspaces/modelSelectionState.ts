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
  ParameterSchema,
} from '../api/backendClient';
import type { MeshStats } from '../components/Viewport3D';
import {
  DEFAULT_DEVELOPER_SECTION,
  type DeveloperWorkspaceState,
} from './developer/DeveloperWorkspaceState';
import { setGeometrySelectionScope } from './developer/geometrySelection';
import {
  cloneParameterValues,
  initializeModelParameterValues,
  resolveModeAndCategoryForModel,
  validateParameterValue,
} from './sculpt/modelParameters';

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
  values?: Record<string, ModelParameterValue>;
}

export interface SculptModelCustomization {
  face: FaceParams;
  body: BodyParams;
  extraValues: Record<string, ModelParameterValue>;
  values: Record<string, ModelParameterValue>;
  schemaInitialized: boolean;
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
    extra: cloneParameterValues(snapshot.extra),
    values: snapshot.values ? cloneParameterValues(snapshot.values) : undefined,
  };
}

export function createDefaultSculptCustomization(
  overrides?: Partial<SculptModelCustomization>
): SculptModelCustomization {
  return {
    face: overrides?.face ? { ...overrides.face } : { ...DEFAULT_FACE_PARAMS },
    body: overrides?.body ? { ...overrides.body } : { ...DEFAULT_BODY_PARAMS },
    extraValues: overrides?.extraValues ? cloneParameterValues(overrides.extraValues) : {},
    values: overrides?.values ? cloneParameterValues(overrides.values) : {},
    schemaInitialized: overrides?.schemaInitialized ?? false,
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

export function isModelSculptSupported(summary: ModelSummary): boolean {
  const caps = summary.capabilities;
  if (!caps) return true;
  if (caps.supported === false || caps.sculpt === false || caps.sculptMode === false) {
    return false;
  }
  return true;
}

export function getSelectableSculptModelIds(catalogState: ModelCatalogState): string[] {
  const errorIds = new Set(catalogState.errors.map((e) => e.modelId));
  return catalogState.models
    .filter(
      (m) =>
        !errorIds.has(m.modelId) &&
        m.available !== false &&
        (!m.status || m.status === 'published') &&
        isModelSculptSupported(m)
    )
    .map((m) => m.modelId);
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

  if (options?.requirePublished && !isModelSculptSupported(summary)) {
    return {
      modelId,
      reason: 'unavailable',
      message: `Model '${modelId}' is not supported in Sculpt Mode.`,
    };
  }

  return null;
}

/**
 * Reconciles the currently selected Sculpt model against an updated catalog.
 * Handles cases where a model is removed, becomes unavailable, or loses
 * published/supported status while selected — preserving per-model in-memory
 * customization and surfacing a clear recoverable selection error.
 */
export function reconcileSculptSelectionWithCatalog(
  state: SculptModelSelectionState,
  catalogState: ModelCatalogState
): SculptModelSelectionState {
  if (!catalogState.loaded) {
    return state;
  }

  const validationError = validateModelSelection(
    state.selectedModelId,
    catalogState.models,
    catalogState.errors,
    catalogState.loaded,
    { requirePublished: true }
  );

  if (!validationError) {
    if (state.error && state.error.modelId === state.selectedModelId) {
      return { ...state, error: null };
    }
    return state;
  }

  const normalizedError: ModelSelectionError =
    validationError.reason === 'missing'
      ? {
          ...validationError,
          message: `Selected model '${state.selectedModelId}' was removed or is no longer available. Select an available model to continue.`,
        }
      : validationError;

  if (
    state.error &&
    state.error.modelId === normalizedError.modelId &&
    state.error.reason === normalizedError.reason &&
    state.error.message === normalizedError.message
  ) {
    return state;
  }

  return {
    ...state,
    error: normalizedError,
  };
}

/**
 * Reconciles the currently selected Developer Mode model against an updated
 * catalog without altering Sculpt selection state.
 */
export function reconcileDeveloperSelectionWithCatalog(
  state: DeveloperWorkspaceState,
  catalogState: ModelCatalogState
): DeveloperWorkspaceState {
  if (!catalogState.loaded || state.selectedModelId === null) {
    return state;
  }

  const validationError = validateModelSelection(
    state.selectedModelId,
    catalogState.models,
    catalogState.errors,
    catalogState.loaded,
    { requirePublished: false }
  );

  if (!validationError) {
    if (state.selectionError && state.selectionError.modelId === state.selectedModelId) {
      return { ...state, selectionError: null };
    }
    return state;
  }

  const normalizedError: ModelSelectionError =
    validationError.reason === 'missing'
      ? {
          ...validationError,
          message: `Selected model '${state.selectedModelId}' was removed from the catalog.`,
        }
      : validationError;

  if (
    state.selectionError &&
    state.selectionError.modelId === normalizedError.modelId &&
    state.selectionError.reason === normalizedError.reason &&
    state.selectionError.message === normalizedError.message
  ) {
    return state;
  }

  return {
    ...state,
    selectionError: normalizedError,
  };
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
    const hasGeometrySelection = Boolean(
      state.geometrySelection &&
        (state.geometrySelection.scope !== null ||
          state.geometrySelection.selectedVertexIds.length > 0 ||
          state.geometrySelection.selectedEdgeIds.length > 0 ||
          state.geometrySelection.selectedFaceIds.length > 0)
    );
    if (
      state.selectedModelId === null &&
      state.selectionError === null &&
      !state.isDirty &&
      state.visibleComponentIds.length === 0 &&
      state.activeComponentId === null &&
      state.componentError === null &&
      !hasGeometrySelection
    ) {
      return state;
    }
    return {
      ...state,
      selectedModelId: null,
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

  const savedComponents = state.componentsByModelId[modelId];
  return {
    ...state,
    ...(state.activeSection !== undefined
      ? { activeSection: DEFAULT_DEVELOPER_SECTION }
      : {}),
    selectedModelId: modelId,
    selectionError: null,
    isDirty: false,
    visibleComponentIds: savedComponents ? [...savedComponents.visibleComponentIds] : [],
    activeComponentId: savedComponents ? savedComponents.activeComponentId : null,
    componentError: savedComponents ? savedComponents.componentError : null,
    ...(state.geometrySelection !== undefined
      ? { geometrySelection: setGeometrySelectionScope(state.geometrySelection, null) }
      : {}),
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

export function applySchemaToSculptCustomization(
  curr: SculptModelCustomization,
  detail: ModelDetail
): SculptModelCustomization {
  const seed: Record<string, ModelParameterValue> = curr.schemaInitialized
    ? curr.values
    : detail.modelId === DEFAULT_SCULPT_MODEL_ID
      ? { ...curr.face, ...curr.body, ...curr.extraValues, ...curr.values }
      : { ...curr.extraValues, ...curr.values };

  const nextValues = initializeModelParameterValues(detail, seed);
  const extraDefaults = extractExtraDefaults(detail);
  const nextExtra = mergeMissingExtraDefaults(curr.extraValues, extraDefaults);
  const { sculptMode, activeCategory } = resolveModeAndCategoryForModel(
    detail,
    curr.sculptMode,
    curr.activeCategory
  );

  const valuesUnchanged =
    curr.schemaInitialized && areParamMapsEqual(curr.values, nextValues);
  const extraUnchanged = nextExtra === curr.extraValues;
  const navUnchanged =
    sculptMode === curr.sculptMode && activeCategory === curr.activeCategory;

  if (valuesUnchanged && extraUnchanged && navUnchanged) {
    return curr;
  }

  return {
    ...curr,
    extraValues: nextExtra,
    values: valuesUnchanged ? curr.values : nextValues,
    schemaInitialized: true,
    sculptMode,
    activeCategory,
  };
}

export function setSculptParameterValue(
  curr: SculptModelCustomization,
  def: ParameterSchema,
  rawValue: unknown,
  detail: ModelDetail | null
): SculptModelCustomization {
  const sanitized = validateParameterValue(def, rawValue);
  const nextValues = { ...curr.values, [def.id]: sanitized };
  const isHumanCompatible =
    !detail || detail.family === 'human' || detail.modelId === DEFAULT_SCULPT_MODEL_ID;

  if (
    isHumanCompatible &&
    def.id in DEFAULT_FACE_PARAMS &&
    typeof sanitized === 'number'
  ) {
    return {
      ...curr,
      face: { ...curr.face, [def.id as keyof FaceParams]: sanitized },
      values: nextValues,
    };
  }
  if (
    isHumanCompatible &&
    def.id in DEFAULT_BODY_PARAMS &&
    typeof sanitized === 'number'
  ) {
    return {
      ...curr,
      body: { ...curr.body, [def.id as keyof BodyParams]: sanitized },
      values: nextValues,
    };
  }
  return {
    ...curr,
    extraValues: { ...curr.extraValues, [def.id]: sanitized },
    values: nextValues,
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
    extra: cloneParameterValues(cust.extraValues),
    values: cloneParameterValues(cust.values),
  };
  return {
    ...cust,
    face: { ...last.face },
    body: { ...last.body },
    extraValues: cloneParameterValues(last.extra),
    values: last.values ? cloneParameterValues(last.values) : cust.values,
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
    extra: cloneParameterValues(cust.extraValues),
    values: cloneParameterValues(cust.values),
  };
  return {
    ...cust,
    face: { ...next.face },
    body: { ...next.body },
    extraValues: cloneParameterValues(next.extra),
    values: next.values ? cloneParameterValues(next.values) : cust.values,
    history: [...cust.history.slice(-(MAX_SCULPT_HISTORY - 1)), currentSnapshot],
    future: cust.future.slice(0, -1),
  };
}
