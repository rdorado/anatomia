/**
 * GPU-safe, bounded selection overlay builder for Developer Mode imported Wavefront OBJ
 * previews (Phase 2.4 — ANAT-303C).
 *
 * Architectural Invariants:
 * - Renders selected canonical source vertices (`v:<idx>`), canonical polygon perimeter
 *   edges (`e:<idx>`, NEVER fan triangulation diagonals), and source polygon faces
 *   (`f:<idx>`, highlighting EVERY derived triangle mapped via `provenance.triangleToSourceFace`).
 * - Allocates exclusively overlay-owned `BufferGeometry` and `Float32Array` buffers so
 *   disposing selection overlays NEVER mutates or disposes base imported, procedural, or
 *   Sculpt Mode GPU resources.
 * - Strictly enforces bounded element and generated overlay vertex/triangle budgets. If a
 *   selection exceeds budgets, returns explicit `status: 'budget_exceeded'` with a clear
 *   `limitNotice` and zero geometries — NEVER silently truncating highlights.
 * - Disabled on Partial Inspection Mode (`preview.isPartial === true`), disposed previews,
 *   or mismatched/stale scopes (`modelId`, `assetId`, `contentSha256`, `topologySchemaVersion`).
 * - Strictly read-only and session-local: never mutates source OBJ bytes, topology IDs,
 *   `isDirty`, revisions, or backend state.
 */

import * as THREE from 'three';
import {
  areGeometrySelectionScopesEqual,
  isValidGeometrySelectionScope,
  parseGeometryElementId,
  type GeometrySelectionScope,
  type GeometrySelectionState,
} from './geometrySelection';
import {
  EXPECTED_TOPOLOGY_IDENTITY_SCOPE,
  EXPECTED_TOPOLOGY_SCHEMA_VERSION,
  type DecodedImportedMeshPreview,
} from './importedMeshPreview';

/** Shared overlay colors used consistently by Viewport3D materials and DraftMeshAssetsPanel legend. */
export const GEOMETRY_SELECTION_OVERLAY_COLORS = {
  activeVertex: '#38bdf8',
  subtleVertex: '#0284c7',
  activeEdge: '#22d3ee',
  subtleEdge: '#0891b2',
  activeFace: '#38bdf8',
  subtleFace: '#0ea5e9',
} as const;

export interface GeometrySelectionOverlayBudgets {
  /** Maximum selected source vertices rendered in vertex overlay. */
  readonly maxSelectedVertices: number;
  /** Maximum selected canonical edges rendered in edge overlay. */
  readonly maxSelectedEdges: number;
  /** Maximum selected source polygon faces rendered in face overlay. */
  readonly maxSelectedFaces: number;
  /** Maximum derived render triangles generated in face overlay across quads/N-gons. */
  readonly maxOverlayFaceTriangles: number;
  /** Maximum combined generated GPU vertices across vertex, edge, and face overlays. */
  readonly maxTotalOverlayVertices: number;
}

export const DEFAULT_SELECTION_OVERLAY_BUDGETS: GeometrySelectionOverlayBudgets = {
  maxSelectedVertices: 25_000,
  maxSelectedEdges: 50_000,
  maxSelectedFaces: 25_000,
  maxOverlayFaceTriangles: 50_000,
  maxTotalOverlayVertices: 150_000,
};

export type GeometrySelectionOverlayStatus =
  | 'ready'
  | 'empty'
  | 'inactive'
  | 'disabled'
  | 'invalid'
  | 'budget_exceeded';

export interface GeometrySelectionOverlayCounts {
  readonly vertices: number;
  readonly edges: number;
  readonly faces: number;
  readonly faceTriangles: number;
  readonly totalOverlayVertices: number;
}

export interface GeometrySelectionOverlayBudgetEvaluation {
  readonly status: GeometrySelectionOverlayStatus;
  readonly truncated: false;
  readonly limitNotice: string | null;
  readonly reason: string | null;
  readonly counts: GeometrySelectionOverlayCounts;
}

export interface GeometrySelectionOverlayBundle {
  readonly status: GeometrySelectionOverlayStatus;
  readonly truncated: false;
  readonly limitNotice: string | null;
  readonly reason: string | null;
  readonly scope: GeometrySelectionScope | null;
  readonly counts: GeometrySelectionOverlayCounts;
  readonly geometries: {
    readonly vertices: THREE.BufferGeometry | null;
    readonly edges: THREE.BufferGeometry | null;
    readonly faces: THREE.BufferGeometry | null;
  };
  readonly isDisposed: () => boolean;
  readonly dispose: () => void;
}

const ZERO_COUNTS: GeometrySelectionOverlayCounts = {
  vertices: 0,
  edges: 0,
  faces: 0,
  faceTriangles: 0,
  totalOverlayVertices: 0,
};

function createEmptyBundle(
  status: GeometrySelectionOverlayStatus,
  reason: string | null = null,
  limitNotice: string | null = null,
  scope: GeometrySelectionScope | null = null,
  counts: GeometrySelectionOverlayCounts = ZERO_COUNTS
): GeometrySelectionOverlayBundle {
  let disposed = false;
  return {
    status,
    truncated: false,
    limitNotice,
    reason,
    scope,
    counts,
    geometries: {
      vertices: null,
      edges: null,
      faces: null,
    },
    isDisposed: () => disposed,
    dispose: () => {
      disposed = true;
    },
  };
}

interface ValidatedSelectionIndices {
  readonly status: 'ok' | 'empty' | 'inactive' | 'disabled' | 'invalid';
  readonly reason: string | null;
  readonly scope: GeometrySelectionScope | null;
  readonly vertexIndices: number[];
  readonly edgeIndices: number[];
  readonly faceIndices: number[];
}

function validatePreviewAndExtractIndices(
  preview: DecodedImportedMeshPreview | null | undefined,
  selection: GeometrySelectionState | null | undefined
): ValidatedSelectionIndices {
  if (!preview || preview.isDisposed()) {
    return {
      status: 'inactive',
      reason: 'Imported mesh preview is unavailable or disposed.',
      scope: null,
      vertexIndices: [],
      edgeIndices: [],
      faceIndices: [],
    };
  }
  if (preview.isPartial) {
    return {
      status: 'disabled',
      reason: 'Selection highlights are disabled in Partial Inspection Mode.',
      scope: null,
      vertexIndices: [],
      edgeIndices: [],
      faceIndices: [],
    };
  }
  if (
    preview.topologySchemaVersion !== EXPECTED_TOPOLOGY_SCHEMA_VERSION ||
    preview.identityScope !== EXPECTED_TOPOLOGY_IDENTITY_SCOPE
  ) {
    return {
      status: 'invalid',
      reason: 'Imported preview topology schema is unsupported for selection overlays.',
      scope: null,
      vertexIndices: [],
      edgeIndices: [],
      faceIndices: [],
    };
  }
  if (!selection || !selection.scope || !isValidGeometrySelectionScope(selection.scope)) {
    return {
      status: 'inactive',
      reason: 'No active verified selection scope.',
      scope: null,
      vertexIndices: [],
      edgeIndices: [],
      faceIndices: [],
    };
  }

  const expectedScope: GeometrySelectionScope = {
    modelId: preview.modelId,
    assetId: preview.assetId,
    contentSha256: preview.contentSha256,
    topologySchemaVersion: preview.topologySchemaVersion,
    bounds: {
      vertexCount: preview.sourceCounts.vertices,
      edgeCount: preview.sourceCounts.edges,
      faceCount: preview.sourceCounts.faces,
    },
  };

  if (!areGeometrySelectionScopesEqual(selection.scope, expectedScope)) {
    return {
      status: 'invalid',
      reason: 'Selection scope does not match the mounted imported preview.',
      scope: null,
      vertexIndices: [],
      edgeIndices: [],
      faceIndices: [],
    };
  }

  const bounds = selection.scope.bounds;
  if (
    !bounds ||
    bounds.vertexCount !== preview.sourceCounts.vertices ||
    bounds.edgeCount !== preview.sourceCounts.edges ||
    bounds.faceCount !== preview.sourceCounts.faces ||
    preview.renderedCounts.vertices !== preview.sourceCounts.vertices ||
    preview.renderedCounts.edges !== preview.sourceCounts.edges ||
    preview.renderedCounts.faces !== preview.sourceCounts.faces ||
    preview.renderedCounts.triangles !== preview.sourceCounts.triangles ||
    preview.provenance.triangleToSourceFace.length !== preview.sourceCounts.triangles
  ) {
    return {
      status: 'invalid',
      reason: 'Imported preview topology counts do not match the active selection scope.',
      scope: null,
      vertexIndices: [],
      edgeIndices: [],
      faceIndices: [],
    };
  }

  const vertexSet = new Set<number>();
  for (let i = 0; i < selection.selectedVertexIds.length; i += 1) {
    const parsed = parseGeometryElementId(selection.selectedVertexIds[i], 'vertex');
    if (parsed && parsed.index < preview.sourceCounts.vertices) {
      vertexSet.add(parsed.index);
    }
  }

  const edgeSet = new Set<number>();
  for (let i = 0; i < selection.selectedEdgeIds.length; i += 1) {
    const parsed = parseGeometryElementId(selection.selectedEdgeIds[i], 'edge');
    if (parsed && parsed.index < preview.sourceCounts.edges) {
      edgeSet.add(parsed.index);
    }
  }

  const faceSet = new Set<number>();
  for (let i = 0; i < selection.selectedFaceIds.length; i += 1) {
    const parsed = parseGeometryElementId(selection.selectedFaceIds[i], 'face');
    if (parsed && parsed.index < preview.sourceCounts.faces) {
      faceSet.add(parsed.index);
    }
  }

  const vertexIndices = Array.from(vertexSet).sort((a, b) => a - b);
  const edgeIndices = Array.from(edgeSet).sort((a, b) => a - b);
  const faceIndices = Array.from(faceSet).sort((a, b) => a - b);

  if (vertexIndices.length === 0 && edgeIndices.length === 0 && faceIndices.length === 0) {
    return {
      status: 'empty',
      reason: null,
      scope: selection.scope,
      vertexIndices,
      edgeIndices,
      faceIndices,
    };
  }

  return {
    status: 'ok',
    reason: null,
    scope: selection.scope,
    vertexIndices,
    edgeIndices,
    faceIndices,
  };
}

function countMatchingFaceTriangles(
  preview: DecodedImportedMeshPreview,
  faceIndices: readonly number[]
): number {
  if (faceIndices.length === 0) return 0;
  const faceSet = new Set<number>(faceIndices);
  const triToFace = preview.provenance.triangleToSourceFace;
  let count = 0;
  for (let t = 0; t < triToFace.length; t += 1) {
    if (faceSet.has(triToFace[t])) {
      count += 1;
    }
  }
  return count;
}

function checkOverlayBudgets(
  counts: GeometrySelectionOverlayCounts,
  budgets: GeometrySelectionOverlayBudgets
): string | null {
  if (counts.vertices > budgets.maxSelectedVertices) {
    return `Selection highlight paused: selected vertices (${counts.vertices.toLocaleString()}) exceed the overlay budget (${budgets.maxSelectedVertices.toLocaleString()}). Clear or reduce the selection to display highlights.`;
  }
  if (counts.edges > budgets.maxSelectedEdges) {
    return `Selection highlight paused: selected edges (${counts.edges.toLocaleString()}) exceed the overlay budget (${budgets.maxSelectedEdges.toLocaleString()}). Clear or reduce the selection to display highlights.`;
  }
  if (counts.faces > budgets.maxSelectedFaces) {
    return `Selection highlight paused: selected faces (${counts.faces.toLocaleString()}) exceed the overlay budget (${budgets.maxSelectedFaces.toLocaleString()}). Clear or reduce the selection to display highlights.`;
  }
  if (counts.faceTriangles > budgets.maxOverlayFaceTriangles) {
    return `Selection highlight paused: selected face triangles (${counts.faceTriangles.toLocaleString()}) exceed the overlay budget (${budgets.maxOverlayFaceTriangles.toLocaleString()}). Clear or reduce the selection to display highlights.`;
  }
  if (counts.totalOverlayVertices > budgets.maxTotalOverlayVertices) {
    return `Selection highlight paused: overlay buffer vertices (${counts.totalOverlayVertices.toLocaleString()}) exceed the safety budget (${budgets.maxTotalOverlayVertices.toLocaleString()}). Clear or reduce the selection to display highlights.`;
  }
  return null;
}

/**
 * Lightweight, allocation-free budget check for UI status feedback (DraftMeshAssetsPanel)
 * without allocating any Three.js BufferGeometry objects during React render.
 */
export function evaluateGeometrySelectionOverlayBudget(
  preview: DecodedImportedMeshPreview | null | undefined,
  selection: GeometrySelectionState | null | undefined,
  budgets?: Partial<GeometrySelectionOverlayBudgets>
): GeometrySelectionOverlayBudgetEvaluation {
  const cfg: GeometrySelectionOverlayBudgets = {
    ...DEFAULT_SELECTION_OVERLAY_BUDGETS,
    ...(budgets ?? {}),
  };

  const validated = validatePreviewAndExtractIndices(preview, selection);
  if (validated.status !== 'ok' || !preview) {
    const status: GeometrySelectionOverlayStatus =
      validated.status === 'ok' ? 'inactive' : validated.status;
    return {
      status,
      truncated: false,
      limitNotice: null,
      reason: validated.reason,
      counts: ZERO_COUNTS,
    };
  }

  const faceTriangles = countMatchingFaceTriangles(preview, validated.faceIndices);
  const totalOverlayVertices =
    validated.vertexIndices.length + validated.edgeIndices.length * 2 + faceTriangles * 3;

  const counts: GeometrySelectionOverlayCounts = {
    vertices: validated.vertexIndices.length,
    edges: validated.edgeIndices.length,
    faces: validated.faceIndices.length,
    faceTriangles,
    totalOverlayVertices,
  };

  const limitNotice = checkOverlayBudgets(counts, cfg);
  if (limitNotice) {
    return {
      status: 'budget_exceeded',
      truncated: false,
      limitNotice,
      reason: limitNotice,
      counts,
    };
  }

  return {
    status: 'ready',
    truncated: false,
    limitNotice: null,
    reason: null,
    counts,
  };
}

/**
 * Builds dedicated, overlay-owned Three.js `BufferGeometry` instances strictly for the
 * currently selected canonical vertices (`v:*`), canonical perimeter edges (`e:*`), and
 * source polygon faces (`f:*`, expanding every triangle mapped via `triangleToSourceFace`).
 *
 * Never mutates or shares mutable ownership with `preview.geometries`, and never silently
 * truncates highlights when budgets are exceeded.
 */
export function buildGeometrySelectionOverlayBundle(
  preview: DecodedImportedMeshPreview | null | undefined,
  selection: GeometrySelectionState | null | undefined,
  budgets?: Partial<GeometrySelectionOverlayBudgets>
): GeometrySelectionOverlayBundle {
  const cfg: GeometrySelectionOverlayBudgets = {
    ...DEFAULT_SELECTION_OVERLAY_BUDGETS,
    ...(budgets ?? {}),
  };

  const validated = validatePreviewAndExtractIndices(preview, selection);
  if (validated.status !== 'ok' || !preview) {
    const status: GeometrySelectionOverlayStatus =
      validated.status === 'ok' ? 'inactive' : validated.status;
    return createEmptyBundle(
      status,
      validated.reason,
      null,
      validated.scope,
      ZERO_COUNTS
    );
  }

  const srcPosAttr = preview.geometries.sourceVerticesGeometry.getAttribute('position');
  const shadedPosAttr = preview.geometries.shadedGeometry.getAttribute('position');
  const shadedNormAttr = preview.geometries.shadedGeometry.getAttribute('normal');
  const edgeEndpoints = preview.canonicalTopology.edgeEndpoints;
  const triToFace = preview.provenance.triangleToSourceFace;

  if (
    !srcPosAttr ||
    srcPosAttr.count !== preview.sourceCounts.vertices ||
    !shadedPosAttr ||
    shadedPosAttr.count !== preview.sourceCounts.triangles * 3 ||
    !edgeEndpoints ||
    edgeEndpoints.length !== preview.sourceCounts.edges * 2
  ) {
    return createEmptyBundle(
      'invalid',
      'Imported preview buffers are incomplete or inconsistent.',
      null,
      null,
      ZERO_COUNTS
    );
  }

  const faceTriangles = countMatchingFaceTriangles(preview, validated.faceIndices);
  const totalOverlayVertices =
    validated.vertexIndices.length + validated.edgeIndices.length * 2 + faceTriangles * 3;
  const counts: GeometrySelectionOverlayCounts = {
    vertices: validated.vertexIndices.length,
    edges: validated.edgeIndices.length,
    faces: validated.faceIndices.length,
    faceTriangles,
    totalOverlayVertices,
  };

  const limitNotice = checkOverlayBudgets(counts, cfg);
  if (limitNotice) {
    // Explicit refusal — never silently truncate highlights
    return createEmptyBundle('budget_exceeded', limitNotice, limitNotice, validated.scope, counts);
  }

  const srcArr = srcPosAttr.array as ArrayLike<number>;
  let verticesGeo: THREE.BufferGeometry | null = null;
  let edgesGeo: THREE.BufferGeometry | null = null;
  let facesGeo: THREE.BufferGeometry | null = null;

  // 1. Selected canonical source vertices (exact original source positions, incl. duplicates)
  if (validated.vertexIndices.length > 0) {
    const vPositions = new Float32Array(validated.vertexIndices.length * 3);
    for (let i = 0; i < validated.vertexIndices.length; i += 1) {
      const vIdx = validated.vertexIndices[i];
      const srcBase = vIdx * 3;
      const dstBase = i * 3;
      vPositions[dstBase] = srcArr[srcBase];
      vPositions[dstBase + 1] = srcArr[srcBase + 1];
      vPositions[dstBase + 2] = srcArr[srcBase + 2];
    }
    verticesGeo = new THREE.BufferGeometry();
    verticesGeo.setAttribute('position', new THREE.BufferAttribute(vPositions, 3));
    verticesGeo.computeBoundingSphere();
  }

  // 2. Selected canonical source polygon perimeter edges (NEVER fan triangulation diagonals)
  if (validated.edgeIndices.length > 0) {
    const ePositions = new Float32Array(validated.edgeIndices.length * 6);
    for (let i = 0; i < validated.edgeIndices.length; i += 1) {
      const eIdx = validated.edgeIndices[i];
      const va = edgeEndpoints[eIdx * 2];
      const vb = edgeEndpoints[eIdx * 2 + 1];
      const baseA = va * 3;
      const baseB = vb * 3;
      const dst = i * 6;
      ePositions[dst] = srcArr[baseA];
      ePositions[dst + 1] = srcArr[baseA + 1];
      ePositions[dst + 2] = srcArr[baseA + 2];
      ePositions[dst + 3] = srcArr[baseB];
      ePositions[dst + 4] = srcArr[baseB + 1];
      ePositions[dst + 5] = srcArr[baseB + 2];
    }
    edgesGeo = new THREE.BufferGeometry();
    edgesGeo.setAttribute('position', new THREE.BufferAttribute(ePositions, 3));
    edgesGeo.computeBoundingSphere();
  }

  // 3. Selected source polygon faces (ALL derived triangles mapped via triangleToSourceFace)
  if (faceTriangles > 0) {
    const faceSet = new Set<number>(validated.faceIndices);
    const shadedPosArr = shadedPosAttr.array as ArrayLike<number>;
    const shadedNormArr = shadedNormAttr
      ? (shadedNormAttr.array as ArrayLike<number>)
      : null;
    const fPositions = new Float32Array(faceTriangles * 9);
    const fNormals = shadedNormArr ? new Float32Array(faceTriangles * 9) : null;

    let writeTri = 0;
    for (let t = 0; t < triToFace.length; t += 1) {
      if (!faceSet.has(triToFace[t])) {
        continue;
      }
      const srcBase = t * 9;
      const dstBase = writeTri * 9;
      for (let k = 0; k < 9; k += 1) {
        fPositions[dstBase + k] = shadedPosArr[srcBase + k];
        if (fNormals && shadedNormArr) {
          fNormals[dstBase + k] = shadedNormArr[srcBase + k];
        }
      }
      writeTri += 1;
    }

    facesGeo = new THREE.BufferGeometry();
    facesGeo.setAttribute('position', new THREE.BufferAttribute(fPositions, 3));
    if (fNormals) {
      facesGeo.setAttribute('normal', new THREE.BufferAttribute(fNormals, 3));
    }
    facesGeo.computeBoundingSphere();
  }

  let disposed = false;
  return {
    status: 'ready',
    truncated: false,
    limitNotice: null,
    reason: null,
    scope: validated.scope,
    counts,
    geometries: {
      vertices: verticesGeo,
      edges: edgesGeo,
      faces: facesGeo,
    },
    isDisposed: () => disposed,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      verticesGeo?.dispose();
      edgesGeo?.dispose();
      facesGeo?.dispose();
    },
  };
}
