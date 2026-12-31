import type {
  DecodedComponentMeshPart,
  DecodedModelMesh,
  ModelDetail,
  ModelExportObjRequest,
  ModelExportStatsRequest,
  ModelGenerationRequest,
  ModelParameterValue,
} from '../../api/backendClient';
import {
  type BodyParams,
  type FaceParams,
  type MaterialAppearance,
  type MeshResolution,
  getGenderLabel,
} from '../../types/faceParams';
import { DEFAULT_SCULPT_MODEL_ID } from '../modelSelectionState';
import { initializeModelParameterValues } from './modelParameters';

export type ViewportMaterialSlot = 'primary' | 'hair' | 'eye' | 'unsupported';

const SUPPORTED_MATERIAL_TYPES = new Set(['standard', 'pbr', 'physical', 'basic']);
const UNSUPPORTED_MATERIAL_PREFIXES = ['custom:', 'shader:', 'unsupported:', 'procedural_shader:'];
const HAIR_MATERIAL_REFS = new Set(['hair_sculpt', 'hair', 'fur', 'brow', 'lash']);
const EYE_MATERIAL_REFS = new Set(['eye_surface', 'eye', 'cornea', 'iris']);

export function isHumanCompatibleModel(
  modelId: string,
  modelDetail: ModelDetail | null
): boolean {
  if (modelDetail && modelDetail.modelId === modelId) {
    return modelDetail.family === 'human' || modelDetail.modelId === DEFAULT_SCULPT_MODEL_ID;
  }
  return modelId === DEFAULT_SCULPT_MODEL_ID;
}

export function resolveModelResolution(
  resolution: MeshResolution,
  modelDetail: ModelDetail | null
): MeshResolution {
  if (modelDetail && modelDetail.resolutions.length > 0) {
    if (modelDetail.resolutions.includes(resolution)) {
      return resolution;
    }
    if (modelDetail.resolutions.includes('medium')) {
      return 'medium';
    }
    return modelDetail.resolutions[0];
  }
  return resolution;
}

/**
 * Resolves the enabled component IDs for generation based on the model's
 * component descriptors and current viewport visibility flags.
 */
export function resolveEnabledComponents(
  modelDetail: ModelDetail | null,
  appearance: Pick<MaterialAppearance, 'showBody'>
): string[] | undefined {
  if (!modelDetail || modelDetail.components.length === 0) {
    return undefined;
  }
  const enabled: string[] = [];
  for (const comp of modelDetail.components) {
    if (comp.id === 'body') {
      if (appearance.showBody && modelDetail.capabilities?.fullBody !== false) {
        enabled.push(comp.id);
      }
      continue;
    }
    if (comp.defaultEnabled || !comp.optional) {
      enabled.push(comp.id);
    }
  }
  if (enabled.length === 0 && modelDetail.components.length > 0) {
    enabled.push(modelDetail.components[0].id);
  }
  return enabled;
}

/**
 * Resolves a component selection including transitive component dependencies
 * declared in the model schema.
 */
export function resolveComponentsWithDependencies(
  modelDetail: ModelDetail | null,
  selectedComponentIds: string[]
): string[] {
  if (!modelDetail || modelDetail.components.length === 0) {
    return [...selectedComponentIds];
  }
  const byId = new Map(modelDetail.components.map((c) => [c.id, c]));
  const result = new Set<string>();
  const visit = (cid: string) => {
    const comp = byId.get(cid);
    if (!comp || result.has(cid)) return;
    for (const dep of comp.dependencies) {
      visit(dep);
    }
    result.add(cid);
  };
  for (const cid of selectedComponentIds) {
    visit(cid);
  }
  // Always retain non-optional required components
  for (const comp of modelDetail.components) {
    if (!comp.optional) {
      visit(comp.id);
    }
  }
  return modelDetail.components
    .map((c) => c.id)
    .filter((cid) => result.has(cid));
}

export interface BuildGenerationRequestInput {
  modelId: string;
  modelDetail: ModelDetail | null;
  parameterValues?: Record<string, ModelParameterValue>;
  face: FaceParams;
  body: BodyParams;
  extraValues: Record<string, ModelParameterValue>;
  appearance: MaterialAppearance;
  resolution: MeshResolution;
}

/**
 * Constructs a strictly schema-scoped generation request for the selected
 * Sculpt model.
 *
 * - For models with loaded `modelDetail`, sends ONLY parameters defined in
 *   `modelDetail.parameters` with validated model-specific types and values.
 * - For non-human models whose schema has not loaded yet, returns `null` so
 *   the viewport never sends human fallback parameters to another model.
 * - For the default `human` model before detail hydration completes, preserves
 *   immediate initial generation using the human state.
 */
export function buildModelGenerationRequest(
  input: BuildGenerationRequestInput
): ModelGenerationRequest | null {
  const {
    modelId,
    modelDetail,
    parameterValues,
    face,
    body,
    extraValues,
    appearance,
    resolution,
  } = input;

  if (!modelId) return null;

  const matchingDetail =
    modelDetail && modelDetail.modelId === modelId ? modelDetail : null;

  if (!matchingDetail) {
    if (modelId !== DEFAULT_SCULPT_MODEL_ID) {
      return null;
    }
    // Pre-hydration fallback strictly for the built-in human model
    const values: Record<string, ModelParameterValue> = {
      ...face,
      ...body,
      ...extraValues,
      ...(parameterValues || {}),
    };
    return {
      modelId,
      resolution,
      values,
      components: appearance.showBody ? ['head', 'body'] : ['head'],
      includeBody: appearance.showBody,
      lipColor: appearance.lipColor,
      lipIntensity: appearance.lipIntensity,
      skinTone: appearance.skinTone,
    };
  }

  const humanCompatible = isHumanCompatibleModel(modelId, matchingDetail);
  const rawSource: Record<string, ModelParameterValue> = humanCompatible
    ? { ...face, ...body, ...extraValues, ...(parameterValues || {}) }
    : { ...extraValues, ...(parameterValues || {}) };

  const scopedValues = initializeModelParameterValues(matchingDetail, rawSource);
  const resolvedResolution = resolveModelResolution(resolution, matchingDetail);
  const components = resolveEnabledComponents(matchingDetail, appearance);
  const hasBodyComp = matchingDetail.componentIds.includes('body');
  const supportsLipTint =
    matchingDetail.capabilities?.lipTint === true ||
    (humanCompatible && matchingDetail.capabilities?.lipTint !== false);

  const req: ModelGenerationRequest = {
    modelId: matchingDetail.modelId,
    modelVersion: matchingDetail.modelVersion,
    resolution: resolvedResolution,
    values: scopedValues,
  };
  if (
    typeof matchingDetail.geometryConfigRevision === 'string' &&
    matchingDetail.geometryConfigRevision.trim().length > 0 &&
    (matchingDetail.origin === 'user-defined' ||
      matchingDetail.modelId !== DEFAULT_SCULPT_MODEL_ID)
  ) {
    req.geometryConfigRevision = matchingDetail.geometryConfigRevision.trim();
  }

  if (components && components.length > 0) {
    req.components = components;
  }
  if (hasBodyComp) {
    req.includeBody = Boolean(components?.includes('body'));
  }
  if (supportsLipTint) {
    req.lipColor = appearance.lipColor;
    req.lipIntensity = appearance.lipIntensity;
    req.skinTone = appearance.skinTone;
  }

  return req;
}

/**
 * Produces a stable, model-scoped cache / deduplication key for a generation
 * request so switching models or parameters always produces distinct keys and
 * no-op re-renders (including initial human schema hydration) avoid redundant
 * backend calls and unnecessary request aborts.
 */
export function buildGenerationCacheKey(req: ModelGenerationRequest): string {
  const sortedValues: Record<string, ModelParameterValue> = {};
  for (const key of Object.keys(req.values).sort()) {
    sortedValues[key] = req.values[key];
  }
  const keyPayload: Record<string, unknown> = {
    modelId: req.modelId,
    resolution: req.resolution,
    components: req.components ?? null,
    includeBody: req.includeBody ?? null,
    values: sortedValues,
    lipColor: req.lipColor ?? null,
    lipIntensity: req.lipIntensity ?? null,
    skinTone: req.skinTone ?? null,
  };
  if (
    typeof req.geometryConfigRevision === 'string' &&
    req.geometryConfigRevision.trim().length > 0
  ) {
    keyPayload.geometryConfigRevision = req.geometryConfigRevision.trim();
  }
  return JSON.stringify(keyPayload);
}

/**
 * Maps a decoded part's material reference and metadata into one of the
 * viewport's supported rendering slots, or `'unsupported'` when the model
 * requests an incompatible shader/material type.
 */
export function resolvePartMaterialSlot(
  part: DecodedComponentMeshPart,
  modelDetail?: ModelDetail | null
): ViewportMaterialSlot {
  const meta = part.metadata || {};
  if (meta.unsupportedMaterial === true || meta.unsupported === true) {
    return 'unsupported';
  }
  if (typeof meta.materialType === 'string') {
    const normType = meta.materialType.trim().toLowerCase();
    if (normType && !SUPPORTED_MATERIAL_TYPES.has(normType)) {
      return 'unsupported';
    }
  }

  const ref = (part.materialRef || 'default').trim();
  const lower = ref.toLowerCase();
  if (UNSUPPORTED_MATERIAL_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return 'unsupported';
  }
  if (HAIR_MATERIAL_REFS.has(lower)) {
    return 'hair';
  }
  if (EYE_MATERIAL_REFS.has(lower)) {
    return 'eye';
  }
  if (
    lower === 'default' ||
    lower === 'skin_sculpt' ||
    lower === 'clay' ||
    lower === 'plaster' ||
    lower === 'skin' ||
    lower === 'graphite' ||
    lower === 'bronze' ||
    lower === 'normals'
  ) {
    return 'primary';
  }

  // Allow any material finish or named studio material declared by the model
  const declaredFinishes = modelDetail?.materials?.finishes?.map((f) => f.id.toLowerCase()) ?? [];
  if (declaredFinishes.includes(lower)) {
    return 'primary';
  }

  // Standard named OBJ/MTL materials (e.g. "Studio_Clay", "Alloy_Matte", "Ceramic_Shell")
  if (/^[a-zA-Z0-9_-]+$/.test(ref)) {
    return 'primary';
  }

  return 'unsupported';
}

export interface ModelCompatibilityCheck {
  compatible: boolean;
  reason?: string;
}

/**
 * Validates that a decoded model mesh can be rendered accurately by the
 * studio viewport without silently dropping unsupported geometry or materials.
 */
export function validateDecodedModelCompatibility(
  decoded: DecodedModelMesh,
  modelDetail?: ModelDetail | null
): ModelCompatibilityCheck {
  if (!decoded.parts || decoded.parts.length === 0) {
    return {
      compatible: false,
      reason: `Model '${decoded.modelId}' returned no renderable mesh components.`,
    };
  }

  for (const part of decoded.parts) {
    if (!part.geometry && !part.primitive) {
      return {
        compatible: false,
        reason: `Component part '${part.id}' is missing renderable geometry.`,
      };
    }
    if (part.geometry) {
      const pos = part.geometry.getAttribute('position');
      if (!pos || pos.count === 0) {
        return {
          compatible: false,
          reason: `Component part '${part.id}' contains empty vertex geometry.`,
        };
      }
    }
    if (part.primitive && part.primitive.kind !== 'sphere') {
      return {
        compatible: false,
        reason: `Component part '${part.id}' uses unsupported primitive geometry.`,
      };
    }
    const slot = resolvePartMaterialSlot(part, modelDetail);
    if (slot === 'unsupported') {
      return {
        compatible: false,
        reason: `Component part '${part.id}' requires an unsupported material ('${part.materialRef}').`,
      };
    }
  }

  return { compatible: true };
}

export function getDefaultExportFilename(
  modelId: string,
  modelDetail: ModelDetail | null,
  face: FaceParams,
  supportsFullBody: boolean,
  includeBody: boolean
): string {
  if (isHumanCompatibleModel(modelId, modelDetail)) {
    return `anatomia-${getGenderLabel(face.gender)}-${supportsFullBody && includeBody ? 'character' : 'bust'}`;
  }
  const safeId = modelId.replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase() || 'model';
  return `anatomia-${safeId}`;
}

export interface BuildExportStatsRequestInput {
  modelId: string;
  modelDetail: ModelDetail | null;
  resolution: MeshResolution;
  selectedComponents: string[];
  parameterValues?: Record<string, ModelParameterValue>;
  face: FaceParams;
  body: BodyParams;
  extraValues: Record<string, ModelParameterValue>;
  includeBody: boolean;
  includeEars: boolean;
  includeEyes: boolean;
  includeBrows: boolean;
  includeLashes: boolean;
}

export function buildExportStatsRequest(
  input: BuildExportStatsRequestInput
): ModelExportStatsRequest {
  const {
    modelId,
    modelDetail,
    resolution,
    selectedComponents,
    parameterValues,
    face,
    body,
    extraValues,
    includeBody,
    includeEars,
    includeEyes,
    includeBrows,
    includeLashes,
  } = input;

  const matchingDetail = modelDetail && modelDetail.modelId === modelId ? modelDetail : null;
  const resolvedResolution = resolveModelResolution(resolution, matchingDetail);
  const humanCompatible = isHumanCompatibleModel(modelId, matchingDetail);

  if (humanCompatible) {
    const supportsFullBody = matchingDetail
      ? matchingDetail.componentIds.includes('body') &&
        matchingDetail.capabilities?.fullBody !== false
      : true;
    const headCaps = matchingDetail?.components.find((c) => c.id === 'head')?.capabilities || {};
    return {
      modelId,
      resolution: resolvedResolution,
      includeBody: supportsFullBody && includeBody,
      includeEars: headCaps.ears !== false && includeEars,
      includeEyes: headCaps.eyes !== false && includeEyes,
      includeBrows: headCaps.brows !== false && includeBrows,
      includeLashes: headCaps.lashes !== false && includeLashes,
    };
  }

  const components = resolveComponentsWithDependencies(matchingDetail, selectedComponents);
  const values = matchingDetail
    ? initializeModelParameterValues(matchingDetail, {
        ...extraValues,
        ...(parameterValues || {}),
      })
    : { ...extraValues, ...(parameterValues || {}) };

  return {
    modelId,
    resolution: resolvedResolution,
    components,
    values,
  };
}

export interface BuildModelExportRequestInput extends BuildExportStatsRequestInput {
  includeMtl: boolean;
  filename: string;
}

/**
 * Builds a strictly model-aware Wavefront OBJ export payload.
 * Preserves the exact human export contract while preventing human defaults
 * or human-only flags from leaking into non-human model export requests.
 */
export function buildModelExportRequest(
  input: BuildModelExportRequestInput
): ModelExportObjRequest {
  const {
    modelId,
    modelDetail,
    resolution,
    selectedComponents,
    parameterValues,
    face,
    body,
    extraValues,
    includeBody,
    includeEars,
    includeEyes,
    includeBrows,
    includeLashes,
    includeMtl,
    filename,
  } = input;

  const matchingDetail = modelDetail && modelDetail.modelId === modelId ? modelDetail : null;
  const resolvedResolution = resolveModelResolution(resolution, matchingDetail);
  const humanCompatible = isHumanCompatibleModel(modelId, matchingDetail);
  const supportsMtl = matchingDetail?.capabilities?.exportMtl !== false;

  if (humanCompatible) {
    const supportsFullBody = matchingDetail
      ? matchingDetail.componentIds.includes('body') &&
        matchingDetail.capabilities?.fullBody !== false
      : true;
    const headCaps = matchingDetail?.components.find((c) => c.id === 'head')?.capabilities || {};
    const rawValues: Record<string, ModelParameterValue> = {
      ...face,
      ...body,
      ...extraValues,
      ...(parameterValues || {}),
    };
    const scopedValues = matchingDetail
      ? initializeModelParameterValues(matchingDetail, rawValues)
      : rawValues;

    return {
      modelId,
      face,
      body,
      values: scopedValues,
      resolution: resolvedResolution,
      includeBody: supportsFullBody && includeBody,
      includeEars: headCaps.ears !== false && includeEars,
      includeEyes: headCaps.eyes !== false && includeEyes,
      includeBrows: headCaps.brows !== false && includeBrows,
      includeLashes: headCaps.lashes !== false && includeLashes,
      includeMtl: supportsMtl && includeMtl,
      filename,
    };
  }

  const components = resolveComponentsWithDependencies(matchingDetail, selectedComponents);
  const values = matchingDetail
    ? initializeModelParameterValues(matchingDetail, {
        ...extraValues,
        ...(parameterValues || {}),
      })
    : { ...extraValues, ...(parameterValues || {}) };

  return {
    modelId,
    values,
    resolution: resolvedResolution,
    components,
    includeMtl: supportsMtl && includeMtl,
    filename,
  };
}
