import type {
  DecodedConfigurationPreviewResult,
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
  if (
    typeof modelDetail.geometryConfigRevision === 'string' &&
    modelDetail.geometryConfigRevision.trim().length > 0
  ) {
    req.geometryConfigRevision = modelDetail.geometryConfigRevision.trim();
  }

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

/**
 * Determines whether the existing Developer Mode camera pose should be preserved
 * when switching to a newly created draft whose visible geometry has compatible
 * bounds and scale. Returns false if bounds differ significantly or are invalid,
 * triggering a safe reframe instead.
 */
export function shouldPreserveDeveloperCamera(
  previousBounds: ModelBoundsSummary | null | undefined,
  nextBounds: ModelBoundsSummary | null | undefined,
  preserveRequested: boolean
): boolean {
  if (!preserveRequested) return false;
  if (!previousBounds?.valid || !nextBounds?.valid) return false;
  if (!Number.isFinite(previousBounds.radius) || !Number.isFinite(nextBounds.radius)) {
    return false;
  }
  if (previousBounds.radius <= 1e-6 || nextBounds.radius <= 1e-6) {
    return false;
  }

  const ratio = nextBounds.radius / previousBounds.radius;
  if (ratio < 0.75 || ratio > 1.35) {
    return false;
  }

  const dx = nextBounds.center[0] - previousBounds.center[0];
  const dy = nextBounds.center[1] - previousBounds.center[1];
  const dz = nextBounds.center[2] - previousBounds.center[2];
  const centerDelta = Math.hypot(dx, dy, dz);
  const maxCenterDelta = Math.max(0.5, previousBounds.radius * 0.25);

  return centerDelta <= maxCenterDelta;
}

export interface ConfigurationPreviewScope {
  modelId: string;
  draftId: string | null;
  expectedModelRevision: string;
}

export interface ConfigurationPreviewRequestHandle {
  scope: ConfigurationPreviewScope;
  requestSeq: number;
  signal: AbortSignal;
}

export interface ConfigurationPreviewGuard {
  begin: (scope: ConfigurationPreviewScope) => ConfigurationPreviewRequestHandle;
  isCurrent: (scope: ConfigurationPreviewScope, requestSeq: number | string | null) => boolean;
  acceptOrDispose: (
    result: DecodedConfigurationPreviewResult
  ) => DecodedConfigurationPreviewResult | null;
  invalidate: () => void;
}

/**
 * Scopes isolated configuration preview requests to `(modelId, draftId,
 * expectedModelRevision, requestSeq)`, aborts superseded in-flight fetches via
 * `AbortController`, rejects stale responses, and disposes discarded GPU
 * `BufferGeometry` resources automatically.
 */
export function createConfigurationPreviewGuard(): ConfigurationPreviewGuard {
  let seq = 0;
  let activeScope: ConfigurationPreviewScope | null = null;
  let activeController: AbortController | null = null;

  const matchesScope = (
    a: ConfigurationPreviewScope | null,
    b: ConfigurationPreviewScope
  ): boolean =>
    Boolean(
      a &&
        a.modelId === b.modelId &&
        a.draftId === b.draftId &&
        a.expectedModelRevision === b.expectedModelRevision
    );

  return {
    begin(scope: ConfigurationPreviewScope): ConfigurationPreviewRequestHandle {
      if (activeController) {
        activeController.abort();
      }
      seq += 1;
      const controller = new AbortController();
      activeController = controller;
      activeScope = {
        modelId: scope.modelId,
        draftId: scope.draftId ?? null,
        expectedModelRevision: scope.expectedModelRevision,
      };
      return {
        scope: activeScope,
        requestSeq: seq,
        signal: controller.signal,
      };
    },
    isCurrent(scope: ConfigurationPreviewScope, requestSeq: number | string | null): boolean {
      if (activeScope === null) return false;
      return requestSeq === seq && matchesScope(activeScope, scope);
    },
    acceptOrDispose(
      result: DecodedConfigurationPreviewResult
    ): DecodedConfigurationPreviewResult | null {
      const resultScope: ConfigurationPreviewScope = {
        modelId: result.modelId,
        draftId: result.draftId ?? null,
        expectedModelRevision: result.expectedModelRevision,
      };
      if (
        activeScope !== null &&
        result.requestSeq === seq &&
        matchesScope(activeScope, resultScope)
      ) {
        return result;
      }
      result.mesh.dispose();
      return null;
    },
    invalidate(): void {
      seq += 1;
      activeScope = null;
      if (activeController) {
        activeController.abort();
        activeController = null;
      }
    },
  };
}

