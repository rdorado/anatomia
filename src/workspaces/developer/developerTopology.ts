import * as THREE from 'three';

export type DeveloperVisualizationMode =
  | 'solid'
  | 'wireframe'
  | 'wireframe-vertices'
  | 'solid-wireframe';

export interface DeveloperVisualizationModeOption {
  id: DeveloperVisualizationMode;
  label: string;
  shortLabel: string;
  description: string;
}

export const DEFAULT_DEVELOPER_VISUALIZATION_MODE: DeveloperVisualizationMode =
  'wireframe-vertices';

export const HIGH_RESOLUTION_VERTEX_THRESHOLD = 15000;
export const VERY_HIGH_RESOLUTION_VERTEX_THRESHOLD = 30000;

export const DEVELOPER_VISUALIZATION_MODES: readonly DeveloperVisualizationModeOption[] = [
  {
    id: 'solid',
    label: 'Solid',
    shortLabel: 'Solid',
    description: 'Shaded surface geometry only',
  },
  {
    id: 'wireframe',
    label: 'Wireframe',
    shortLabel: 'Wireframe',
    description: 'Mesh topology edges only',
  },
  {
    id: 'wireframe-vertices',
    label: 'Wireframe + Vertices',
    shortLabel: 'Wire + Verts',
    description: 'Mesh topology edges and vertex points',
  },
  {
    id: 'solid-wireframe',
    label: 'Solid + Wireframe',
    shortLabel: 'Solid + Wire',
    description: 'Shaded surface with topology edge overlay',
  },
] as const;

export interface VisualizationVisibility {
  showSolid: boolean;
  showEdges: boolean;
  showVertices: boolean;
}

export interface TopologyEdgeResult {
  edgeGeometry: THREE.BufferGeometry | null;
  edgeCount: number;
  vertexCount: number;
  triangleCount: number;
  indexed: boolean;
  isHighResolution: boolean;
  dispose: () => void;
}

export interface TopologySummary {
  totalVertices: number;
  totalEdges: number;
  totalTriangles: number;
  isHighResolution: boolean;
}

export function isDeveloperVisualizationMode(
  value: unknown
): value is DeveloperVisualizationMode {
  return (
    value === 'solid' ||
    value === 'wireframe' ||
    value === 'wireframe-vertices' ||
    value === 'solid-wireframe'
  );
}

export function normalizeDeveloperVisualizationMode(
  value: unknown
): DeveloperVisualizationMode {
  return isDeveloperVisualizationMode(value)
    ? value
    : DEFAULT_DEVELOPER_VISUALIZATION_MODE;
}

export function getVisualizationModeLabel(mode: DeveloperVisualizationMode): string {
  const match = DEVELOPER_VISUALIZATION_MODES.find((item) => item.id === mode);
  return match ? match.label : 'Wireframe + Vertices';
}

export function resolveVisualizationVisibility(
  mode: DeveloperVisualizationMode,
  showVertices = true
): VisualizationVisibility {
  switch (mode) {
    case 'solid':
      return { showSolid: true, showEdges: false, showVertices: false };
    case 'wireframe':
      return { showSolid: false, showEdges: true, showVertices: false };
    case 'solid-wireframe':
      return { showSolid: true, showEdges: true, showVertices: false };
    case 'wireframe-vertices':
    default:
      return {
        showSolid: false,
        showEdges: true,
        showVertices: Boolean(showVertices),
      };
  }
}

export function isHighResolutionTopology(vertexCount: number): boolean {
  return vertexCount >= HIGH_RESOLUTION_VERTEX_THRESHOLD;
}

/**
 * Computes screen-space point sizes (in pixels, with sizeAttenuation = false)
 * so vertices remain crisp on both low-poly and dense high-resolution meshes.
 */
export function resolveVertexPointSize(
  totalVisibleVertices: number,
  isActiveComponent: boolean
): number {
  if (totalVisibleVertices >= VERY_HIGH_RESOLUTION_VERTEX_THRESHOLD) {
    return isActiveComponent ? 2.4 : 1.9;
  }
  if (totalVisibleVertices >= HIGH_RESOLUTION_VERTEX_THRESHOLD) {
    return isActiveComponent ? 2.9 : 2.3;
  }
  return isActiveComponent ? 3.8 : 3.1;
}

function quantizeCoord(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const q = Math.round(v * 1e5);
  return q === 0 ? 0 : q;
}

/**
 * Builds a LineSegments-ready BufferGeometry containing every unique mesh topology
 * edge (including internal triangulation edges) while reusing the source BufferGeometry's
 * position attribute directly without duplicating vertex coordinate buffers.
 *
 * Call the returned `dispose()` helper before or during cleanup so the shared position
 * attribute is detached prior to disposing the edge index buffer.
 */
export function buildTopologyEdgeGeometry(
  sourceGeo: THREE.BufferGeometry | null | undefined
): TopologyEdgeResult {
  const noopDispose = () => {};
  if (!sourceGeo) {
    return {
      edgeGeometry: null,
      edgeCount: 0,
      vertexCount: 0,
      triangleCount: 0,
      indexed: false,
      isHighResolution: false,
      dispose: noopDispose,
    };
  }

  const posAttr = sourceGeo.getAttribute('position');
  if (!posAttr || posAttr.count <= 0) {
    return {
      edgeGeometry: null,
      edgeCount: 0,
      vertexCount: 0,
      triangleCount: 0,
      indexed: Boolean(sourceGeo.getIndex()),
      isHighResolution: false,
      dispose: noopDispose,
    };
  }

  const vertexCount = posAttr.count;
  const indexAttr = sourceGeo.getIndex();
  const indexed = Boolean(indexAttr);
  const isHighResolution = isHighResolutionTopology(vertexCount);

  const triangleCount = indexed
    ? Math.floor(indexAttr!.count / 3)
    : Math.floor(vertexCount / 3);

  if (triangleCount <= 0) {
    return {
      edgeGeometry: null,
      edgeCount: 0,
      vertexCount,
      triangleCount: 0,
      indexed,
      isHighResolution,
      dispose: noopDispose,
    };
  }

  // Temporary buffer sized for worst-case unique edges (3 edges per triangle * 2 indices).
  const maxEdgeIndices = triangleCount * 6;
  const scratchIndices = new Uint32Array(maxEdgeIndices);
  let writeOffset = 0;

  // Use safe integer packing for edge keys whenever vertexCount^2 fits in Number.MAX_SAFE_INTEGER.
  const canUseNumericKey = vertexCount <= 67_108_864;

  if (indexed && indexAttr) {
    const indexArray = indexAttr.array;
    const seenNum = canUseNumericKey ? new Set<number>() : null;
    const seenStr = canUseNumericKey ? null : new Set<string>();

    const tryAddIndexedEdge = (rawA: number, rawB: number) => {
      if (
        rawA === rawB ||
        rawA < 0 ||
        rawB < 0 ||
        rawA >= vertexCount ||
        rawB >= vertexCount
      ) {
        return;
      }
      const a = rawA < rawB ? rawA : rawB;
      const b = rawA < rawB ? rawB : rawA;
      if (seenNum) {
        const key = a * vertexCount + b;
        if (seenNum.has(key)) return;
        seenNum.add(key);
      } else if (seenStr) {
        const key = `${a}:${b}`;
        if (seenStr.has(key)) return;
        seenStr.add(key);
      }
      scratchIndices[writeOffset++] = a;
      scratchIndices[writeOffset++] = b;
    };

    for (let t = 0; t < triangleCount; t++) {
      const base = t * 3;
      const i0 = indexArray[base];
      const i1 = indexArray[base + 1];
      const i2 = indexArray[base + 2];
      tryAddIndexedEdge(i0, i1);
      tryAddIndexedEdge(i1, i2);
      tryAddIndexedEdge(i2, i0);
    }
  } else {
    // Non-indexed triangle soup: assign canonical spatial IDs so coincident triangle edges
    // along shared seams are deduplicated while preserving all internal triangulation edges
    // and referencing the existing source position buffer directly.
    const posToCanonical = new Map<string, number>();
    const canonicalIds = new Uint32Array(vertexCount);
    let nextCanonicalId = 0;

    for (let i = 0; i < vertexCount; i++) {
      const qx = quantizeCoord(posAttr.getX(i));
      const qy = quantizeCoord(posAttr.getY(i));
      const qz = quantizeCoord(posAttr.getZ(i));
      const posKey = `${qx},${qy},${qz}`;
      let cid = posToCanonical.get(posKey);
      if (cid === undefined) {
        cid = nextCanonicalId++;
        posToCanonical.set(posKey, cid);
      }
      canonicalIds[i] = cid;
    }

    const canonStride = Math.max(1, nextCanonicalId);
    const canUseCanonNumKey = canonStride <= 67_108_864;
    const seenNum = canUseCanonNumKey ? new Set<number>() : null;
    const seenStr = canUseCanonNumKey ? null : new Set<string>();

    const tryAddNonIndexedEdge = (idxA: number, idxB: number) => {
      const cA = canonicalIds[idxA];
      const cB = canonicalIds[idxB];
      if (cA === cB) return;
      const lo = cA < cB ? cA : cB;
      const hi = cA < cB ? cB : cA;
      if (seenNum) {
        const key = lo * canonStride + hi;
        if (seenNum.has(key)) return;
        seenNum.add(key);
      } else if (seenStr) {
        const key = `${lo}:${hi}`;
        if (seenStr.has(key)) return;
        seenStr.add(key);
      }
      scratchIndices[writeOffset++] = idxA;
      scratchIndices[writeOffset++] = idxB;
    };

    for (let t = 0; t < triangleCount; t++) {
      const base = t * 3;
      const i0 = base;
      const i1 = base + 1;
      const i2 = base + 2;
      tryAddNonIndexedEdge(i0, i1);
      tryAddNonIndexedEdge(i1, i2);
      tryAddNonIndexedEdge(i2, i0);
    }
  }

  const edgeCount = writeOffset / 2;
  if (edgeCount === 0) {
    return {
      edgeGeometry: null,
      edgeCount: 0,
      vertexCount,
      triangleCount,
      indexed,
      isHighResolution,
      dispose: noopDispose,
    };
  }

  const edgeIndexArray =
    vertexCount <= 65535
      ? new Uint16Array(writeOffset)
      : new Uint32Array(writeOffset);
  for (let i = 0; i < writeOffset; i++) {
    edgeIndexArray[i] = scratchIndices[i];
  }

  const edgeGeometry = new THREE.BufferGeometry();
  // Reuse the exact source position BufferAttribute (zero position buffer copying).
  edgeGeometry.setAttribute('position', posAttr);
  edgeGeometry.setIndex(new THREE.BufferAttribute(edgeIndexArray, 1));
  if (sourceGeo.boundingBox) {
    edgeGeometry.boundingBox = sourceGeo.boundingBox.clone();
  }
  if (sourceGeo.boundingSphere) {
    edgeGeometry.boundingSphere = sourceGeo.boundingSphere.clone();
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    // Detach shared position attribute first so disposing edgeGeometry only frees
    // the edge index buffer and never deletes the source geometry's GPU position buffer.
    edgeGeometry.deleteAttribute('position');
    edgeGeometry.dispose();
  };

  return {
    edgeGeometry,
    edgeCount,
    vertexCount,
    triangleCount,
    indexed,
    isHighResolution,
    dispose,
  };
}

export function summarizeTopologyParts(
  parts: Iterable<{
    vertexCount: number;
    edgeCount: number;
    triangleCount: number;
    visible?: boolean;
  }>
): TopologySummary {
  let totalVertices = 0;
  let totalEdges = 0;
  let totalTriangles = 0;

  for (const part of parts) {
    if (part.visible === false) continue;
    totalVertices += part.vertexCount;
    totalEdges += part.edgeCount;
    totalTriangles += part.triangleCount;
  }

  return {
    totalVertices,
    totalEdges,
    totalTriangles,
    isHighResolution: isHighResolutionTopology(totalVertices),
  };
}
