import type {
  DecodedModelMesh,
  ModelDetail,
  ModelGenerationRequest,
} from '../../api/backendClient';
import { createDefaultAppearance } from '../modelSelectionState';
import {
  buildGenerationCacheKey,
  isHumanCompatibleModel,
  resolveModelResolution,
} from '../sculpt/modelGeneration';
import {
  type CameraPose,
  type ModelBoundsSummary,
  computeBoundsCameraPose,
  computeDecodedModelBounds,
} from '../sculpt/cameraFraming';
import { initializeModelParameterValues } from '../sculpt/modelParameters';
import {
  discoverModelComponents,
  getDefaultVisibleComponentIds,
  resolveComponentGenerationPlan,
} from './developerComponents';

export interface VisibleComponentsValidationResult {
  ok: boolean;
  missingComponentIds: string[];
  message: string | null;
}

/**
 * Builds a strictly read-only, schema-default generation request for previewing
 * the selected Developer Mode model and its currently visible components (plus
 * any transitive dependencies resolved internally) without reading or mutating
 * any Sculpt Mode customization state.
 *
 * Returns `null` when no model is loaded, no components are visible, or the
 * requested visible components are invalid / missing dependencies.
 */
export function buildDeveloperPreviewRequest(
  modelId: string | null | undefined,
  modelDetail: ModelDetail | null | undefined,
  visibleComponentIds?: readonly string[] | null
): ModelGenerationRequest | null {
  if (!modelId || !modelDetail || modelDetail.modelId !== modelId) {
    return null;
  }

  const components = discoverModelComponents(modelDetail);
  if (components.length === 0) {
    return null;
  }

  const targetVisible =
    visibleComponentIds !== undefined && visibleComponentIds !== null
      ? visibleComponentIds
      : getDefaultVisibleComponentIds(components);

  if (targetVisible.length === 0) {
    return null;
  }

  const plan = resolveComponentGenerationPlan(components, targetVisible);
  if (
    plan.invalidComponentIds.length > 0 ||
    plan.missingDependencies.length > 0 ||
    plan.generationComponentIds.length === 0
  ) {
    return null;
  }

  const defaultValues = initializeModelParameterValues(modelDetail);
  const resolvedResolution = resolveModelResolution('medium', modelDetail);
  const humanCompatible = isHumanCompatibleModel(modelId, modelDetail);
  const hasBodyComp = modelDetail.componentIds.includes('body');
  const supportsLipTint =
    modelDetail.capabilities?.lipTint === true ||
    (humanCompatible && modelDetail.capabilities?.lipTint !== false);

  const req: ModelGenerationRequest = {
    modelId: modelDetail.modelId,
    modelVersion: modelDetail.modelVersion,
    resolution: resolvedResolution,
    values: defaultValues,
    components: plan.generationComponentIds,
  };

  if (hasBodyComp) {
    req.includeBody = plan.generationComponentIds.includes('body');
  }

  if (supportsLipTint) {
    const defaultAppearance = createDefaultAppearance();
    req.lipColor = defaultAppearance.lipColor;
    req.lipIntensity = defaultAppearance.lipIntensity;
    req.skinTone = defaultAppearance.skinTone;
  }

  return req;
}

export function buildDeveloperPreviewCacheKey(
  request: ModelGenerationRequest
): string {
  return buildGenerationCacheKey(request);
}

/**
 * Verifies that every component requested as visible in Developer Mode is
 * present in the decoded generation result with at least one renderable part.
 */
export function validateVisibleComponentsPresent(
  decoded: DecodedModelMesh,
  visibleComponentIds: readonly string[],
  modelDetail?: ModelDetail | null
): VisibleComponentsValidationResult {
  if (visibleComponentIds.length === 0) {
    return { ok: true, missingComponentIds: [], message: null };
  }

  const partsByComponent = new Map<string, number>();
  for (const part of decoded.parts) {
    const hasGeometry = Boolean(part.geometry || part.primitive);
    if (!hasGeometry) continue;
    partsByComponent.set(
      part.componentId,
      (partsByComponent.get(part.componentId) ?? 0) + 1
    );
  }

  const missingComponentIds: string[] = [];
  for (const cid of visibleComponentIds) {
    const hasComponentEntry = cid in decoded.components;
    const partCount = partsByComponent.get(cid) ?? 0;
    if (!hasComponentEntry || partCount === 0) {
      missingComponentIds.push(cid);
    }
  }

  if (missingComponentIds.length === 0) {
    return { ok: true, missingComponentIds: [], message: null };
  }

  const labelMap = new Map(
    (modelDetail?.components ?? []).map((c) => [c.id, c.label || c.id])
  );
  const missingLabels = missingComponentIds.map((id) => labelMap.get(id) ?? id);
  return {
    ok: false,
    missingComponentIds,
    message: `Preview geometry is missing for component${missingLabels.length > 1 ? 's' : ''}: ${missingLabels.join(', ')}.`,
  };
}

/**
 * Computes world-space bounds strictly from the currently visible components in
 * Developer Mode, excluding hidden dependency-only components (e.g. excluding
 * `head` bounds when previewing `body` only).
 */
export function computeVisibleDeveloperBounds(
  decoded: DecodedModelMesh | null | undefined,
  visibleComponentIds: readonly string[]
): ModelBoundsSummary {
  if (!decoded || visibleComponentIds.length === 0) {
    return computeDecodedModelBounds({
      modelId: decoded?.modelId ?? '',
      modelVersion: decoded?.modelVersion ?? '',
      resolution: decoded?.resolution ?? 'medium',
      includeBody: false,
      parts: [],
      components: {},
      vertexCount: 0,
      triangleCount: 0,
      groundY: -1.78,
      generationMs: 0,
      dispose: () => {},
    });
  }

  const visibleSet = new Set(visibleComponentIds);
  const visibleParts = decoded.parts.filter((part) => visibleSet.has(part.componentId));
  return computeDecodedModelBounds({
    ...decoded,
    parts: visibleParts,
  });
}

/**
 * Determines whether a decoded mesh part should be visible in Developer Mode.
 * Visibility is driven strictly by Developer Mode's `visibleComponentIds`
 * rather than Sculpt Mode `MaterialAppearance` flags (such as `showBody`).
 */
export function isDeveloperPartVisible(
  part: Pick<DecodedModelMesh['parts'][number], 'componentId'>,
  visibleComponentIds: ReadonlySet<string> | readonly string[]
): boolean {
  if (Array.isArray(visibleComponentIds)) {
    return visibleComponentIds.includes(part.componentId);
  }
  return (visibleComponentIds as ReadonlySet<string>).has(part.componentId);
}

/**
 * Computes a centered 3/4 framing pose for Developer Mode's 3D preview strictly
 * from the visible component bounds so single-component, multi-component, and
 * arbitrary model scales frame accurately without hardcoded component presets.
 */
export function computeDeveloperCameraPose(
  bounds: ModelBoundsSummary | null | undefined,
  fovDeg = 34,
  aspect = 16 / 9
): CameraPose {
  return computeBoundsCameraPose(bounds, 'threeQuarter', fovDeg, aspect, false);
}
