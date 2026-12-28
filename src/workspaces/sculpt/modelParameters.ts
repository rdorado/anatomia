import type {
  CategorySchema,
  ModelDetail,
  ModelModeSchema,
  ModelParameterValue,
  ParameterSchema,
} from '../../api/backendClient';
import { isParameterVisible } from '../../components/SchemaParameterControl';

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export const HUMAN_FALLBACK_MODES: readonly ModelModeSchema[] = [
  { id: 'face', label: 'Face', defaultCategory: 'identity', showBody: false },
  { id: 'body', label: 'Body', defaultCategory: 'build', showBody: true },
  { id: 'surface', label: 'Surface', defaultCategory: 'surface' },
];

export const HUMAN_FALLBACK_CATEGORIES: Record<string, readonly CategorySchema[]> = {
  face: [
    { id: 'identity', label: 'Identity', group: 'face', order: 0, component: 'head' },
    { id: 'cranium', label: 'Cranium', group: 'face', order: 1, component: 'head' },
    { id: 'eyes', label: 'Eyes', group: 'face', order: 2, component: 'head' },
    { id: 'brows', label: 'Brows', group: 'face', order: 3, component: 'head' },
    { id: 'nose', label: 'Nose', group: 'face', order: 4, component: 'head' },
    { id: 'mouth', label: 'Mouth', group: 'face', order: 5, component: 'head' },
    { id: 'ears', label: 'Ears', group: 'face', order: 6, component: 'head' },
    { id: 'neck', label: 'Neck', group: 'face', order: 7, component: 'head' },
  ],
  body: [
    { id: 'build', label: 'Build', group: 'body', order: 0, component: 'body' },
    { id: 'torso', label: 'Torso', group: 'body', order: 1, component: 'body' },
    { id: 'arms', label: 'Arms', group: 'body', order: 2, component: 'body' },
    { id: 'legs', label: 'Legs', group: 'body', order: 3, component: 'body' },
  ],
};

function clampNumber(val: number, min?: number, max?: number): number {
  let out = val;
  if (typeof min === 'number' && Number.isFinite(min)) {
    out = Math.max(min, out);
  }
  if (typeof max === 'number' && Number.isFinite(max)) {
    out = Math.min(max, out);
  }
  return out;
}

export function cloneParameterValue(value: ModelParameterValue): ModelParameterValue {
  return Array.isArray(value) ? [...value] : value;
}

export function cloneParameterValues(
  values: Record<string, ModelParameterValue>
): Record<string, ModelParameterValue> {
  const out: Record<string, ModelParameterValue> = {};
  for (const [k, v] of Object.entries(values)) {
    out[k] = cloneParameterValue(v);
  }
  return out;
}

/**
 * Validates and sanitizes a raw value against a ParameterSchema definition,
 * enforcing type, numeric bounds, integer rounding, enum options, hex color,
 * and vector length without hardcoding model-specific parameter names.
 */
export function validateParameterValue(
  def: ParameterSchema,
  rawValue: unknown
): ModelParameterValue {
  switch (def.type) {
    case 'float': {
      const fallback =
        typeof def.default === 'number' && Number.isFinite(def.default) ? def.default : 0;
      const num =
        typeof rawValue === 'number' && Number.isFinite(rawValue)
          ? rawValue
          : typeof rawValue === 'string' && rawValue.trim() !== '' && Number.isFinite(Number(rawValue))
            ? Number(rawValue)
            : fallback;
      return clampNumber(num, def.min, def.max);
    }

    case 'integer': {
      const fallback =
        typeof def.default === 'number' && Number.isFinite(def.default)
          ? Math.round(def.default)
          : 0;
      const num =
        typeof rawValue === 'number' && Number.isFinite(rawValue)
          ? Math.round(rawValue)
          : typeof rawValue === 'string' && rawValue.trim() !== '' && Number.isFinite(Number(rawValue))
            ? Math.round(Number(rawValue))
            : fallback;
      return Math.round(clampNumber(num, def.min, def.max));
    }

    case 'boolean': {
      if (typeof rawValue === 'boolean') return rawValue;
      return Boolean(def.default);
    }

    case 'enum': {
      const validValues = Array.isArray(def.options)
        ? def.options.map((opt) => opt.value)
        : [];
      if (typeof rawValue === 'string') {
        if (validValues.length === 0 || validValues.includes(rawValue)) {
          return rawValue;
        }
      }
      if (typeof def.default === 'string' && (validValues.length === 0 || validValues.includes(def.default))) {
        return def.default;
      }
      return validValues[0] ?? String(def.default ?? '');
    }

    case 'color': {
      if (typeof rawValue === 'string' && HEX_COLOR_RE.test(rawValue.trim())) {
        return rawValue.trim();
      }
      if (typeof def.default === 'string' && HEX_COLOR_RE.test(def.default.trim())) {
        return def.default.trim();
      }
      return '#d98a5c';
    }

    case 'vector': {
      const defaultArr = Array.isArray(def.default)
        ? def.default.map((n) => (typeof n === 'number' && Number.isFinite(n) ? n : 0))
        : [0, 0, 0];
      const targetLen =
        typeof def.vectorSize === 'number' && def.vectorSize > 0
          ? Math.floor(def.vectorSize)
          : defaultArr.length || 3;
      const sourceArr = Array.isArray(rawValue) ? rawValue : defaultArr;
      const out: number[] = [];
      for (let i = 0; i < targetLen; i++) {
        const candidate = sourceArr[i];
        const fallback = defaultArr[i] ?? 0;
        const n =
          typeof candidate === 'number' && Number.isFinite(candidate)
            ? candidate
            : fallback;
        out.push(clampNumber(n, def.min, def.max));
      }
      return out;
    }

    case 'string': {
      if (typeof rawValue === 'string') return rawValue;
      return typeof def.default === 'string' ? def.default : String(def.default ?? '');
    }
  }
}

/**
 * Initializes a strictly schema-scoped parameter value map for a model.
 * Any unknown keys from other models or legacy structures are stripped so
 * parameters never leak across models.
 */
export function initializeModelParameterValues(
  detail: ModelDetail,
  existing?: Record<string, ModelParameterValue> | null
): Record<string, ModelParameterValue> {
  const out: Record<string, ModelParameterValue> = {};
  for (const pdef of detail.parameters) {
    const raw = existing && pdef.id in existing ? existing[pdef.id] : pdef.default;
    out[pdef.id] = validateParameterValue(pdef, raw);
  }
  return out;
}

function titleizeId(id: string): string {
  return id
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/**
 * Returns the sculpting modes declared by a model (or derived from its
 * categories/parameters when modes are omitted). Falls back to human modes
 * only when explicitly permitted during initial pre-load of the human model.
 */
export function getModelModes(
  detail: ModelDetail | null,
  allowHumanFallback: boolean
): ModelModeSchema[] {
  if (!detail) {
    return allowHumanFallback ? [...HUMAN_FALLBACK_MODES] : [];
  }
  if (Array.isArray(detail.modes) && detail.modes.length > 0) {
    return [...detail.modes];
  }

  const seen = new Set<string>();
  const derived: ModelModeSchema[] = [];

  for (const cat of [...detail.categories].sort((a, b) => a.order - b.order)) {
    if (!cat.group || seen.has(cat.group)) continue;
    seen.add(cat.group);
    derived.push({
      id: cat.group,
      label: titleizeId(cat.group),
      component: cat.component,
      defaultCategory: cat.id,
    });
  }

  if (derived.length === 0) {
    for (const p of [...detail.parameters].sort((a, b) => a.order - b.order)) {
      if (!p.group || seen.has(p.group)) continue;
      seen.add(p.group);
      derived.push({
        id: p.group,
        label: titleizeId(p.group),
        component: p.component,
        defaultCategory: p.category,
      });
    }
  }

  if (detail.capabilities?.materials !== false && !seen.has('surface')) {
    derived.push({ id: 'surface', label: 'Surface', defaultCategory: 'surface' });
  }

  return derived;
}

/**
 * Returns sorted parameter categories belonging to the active mode for a model.
 */
export function getCategoriesForMode(
  detail: ModelDetail | null,
  modeId: string,
  allowHumanFallback: boolean
): CategorySchema[] {
  if (modeId === 'surface') return [];
  if (!detail) {
    if (!allowHumanFallback) return [];
    const fallback = HUMAN_FALLBACK_CATEGORIES[modeId];
    return fallback ? [...fallback] : [];
  }

  const modeDef = detail.modes.find((m) => m.id === modeId);
  const byGroup = detail.categories
    .filter((c) => c.group === modeId)
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.id.localeCompare(b.id)));
  if (byGroup.length > 0) return byGroup;

  if (modeDef?.component) {
    const byComponent = detail.categories
      .filter((c) => c.component === modeDef.component)
      .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.id.localeCompare(b.id)));
    if (byComponent.length > 0) return byComponent;
  }

  // Synthesize categories from parameters if a model omits explicit categories
  const seen = new Set<string>();
  const derived: CategorySchema[] = [];
  for (const p of [...detail.parameters].sort((a, b) => a.order - b.order)) {
    const matchesMode =
      p.group === modeId || (Boolean(modeDef?.component) && p.component === modeDef?.component);
    if (!matchesMode || !p.category || seen.has(p.category)) continue;
    seen.add(p.category);
    derived.push({
      id: p.category,
      label: titleizeId(p.category),
      group: p.group,
      order: derived.length,
      component: p.component,
    });
  }
  return derived;
}

/**
 * Resolves a valid (sculptMode, activeCategory) pair for a loaded model so
 * switching from one model schema to another never leaves the dock pointing at
 * a non-existent mode or category.
 */
export function resolveModeAndCategoryForModel(
  detail: ModelDetail,
  currentMode: string,
  currentCategory: string
): { sculptMode: string; activeCategory: string } {
  const modes = getModelModes(detail, false);
  if (modes.length === 0) {
    return { sculptMode: currentMode, activeCategory: currentCategory };
  }

  const activeModeDef = modes.find((m) => m.id === currentMode) ?? modes[0];
  const nextMode = activeModeDef.id;
  if (nextMode === 'surface') {
    return { sculptMode: 'surface', activeCategory: 'surface' };
  }

  const categories = getCategoriesForMode(detail, nextMode, false);
  if (categories.some((c) => c.id === currentCategory)) {
    return { sculptMode: nextMode, activeCategory: currentCategory };
  }
  if (
    activeModeDef.defaultCategory &&
    categories.some((c) => c.id === activeModeDef.defaultCategory)
  ) {
    return { sculptMode: nextMode, activeCategory: activeModeDef.defaultCategory };
  }
  return {
    sculptMode: nextMode,
    activeCategory: categories[0]?.id ?? activeModeDef.defaultCategory ?? 'surface',
  };
}

/**
 * Filters and sorts parameters for a given mode & category, respecting
 * component associations, visibility conditions, and parameter dependencies.
 */
export function getVisibleParametersForCategory(
  params: ParameterSchema[],
  modeId: string,
  categoryId: string,
  values: Record<string, ModelParameterValue>,
  detail: ModelDetail | null
): ParameterSchema[] {
  if (modeId === 'surface') return [];
  const modeDef = detail?.modes.find((m) => m.id === modeId);
  const declaredComponents =
    detail && detail.components.length > 0
      ? new Set(detail.components.map((c) => c.id))
      : null;

  return params
    .filter((p) => {
      if (p.category !== categoryId) return false;
      const groupMatches =
        p.group === modeId ||
        (Boolean(modeDef?.component) && p.component === modeDef?.component);
      if (!groupMatches) return false;
      if (
        declaredComponents &&
        p.component &&
        p.component !== 'global' &&
        !declaredComponents.has(p.component)
      ) {
        return false;
      }
      return isParameterVisible(p, values);
    })
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.id.localeCompare(b.id)));
}

/**
 * Tracks monotonic request tokens so out-of-order async schema responses can
 * never overwrite the state of a newer model selection.
 */
export interface AsyncRequestGuard {
  begin: (modelId: string) => number;
  isCurrent: (token: number, modelId: string) => boolean;
}

export function createAsyncRequestGuard(): AsyncRequestGuard {
  let seq = 0;
  let activeToken = 0;
  let activeModelId: string | null = null;
  return {
    begin(modelId: string) {
      seq += 1;
      activeToken = seq;
      activeModelId = modelId;
      return seq;
    },
    isCurrent(token: number, modelId: string) {
      return token === activeToken && modelId === activeModelId;
    },
  };
}
