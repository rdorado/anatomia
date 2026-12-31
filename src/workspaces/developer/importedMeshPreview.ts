/**
 * Read-only imported OBJ mesh decoding, canonical source topology verification,
 * Three.js BufferGeometry construction, GPU resource lifecycle, and bounded
 * preview guards for Developer Mode (ANAT-302C).
 *
 * Architectural Invariants:
 * - Preserves exact source vertex order (`v:<idx>`) without welding duplicates.
 * - Preserves exact source polygon order (`f:<idx>`) and negative OBJ index resolution.
 * - Assigns canonical undirected edge indices (`e:<idx>`) sorted lexicographically by
 *   `(min(va, vb), max(va, vb))`, matching `python_backend/services/mesh_topology.py`.
 * - Uses deterministic `fan_ordered` `(v_0, v_i, v_{i+1})` triangulation strictly as a
 *   rendering artifact while preserving `triangleToSourceFace` and `triangleLocalIndex`
 *   provenance back to source polygons.
 * - Cross-verifies decoded counts and identity against the authoritative backend
 *   `MeshTopologySummaryResponse` (`assetId`, `contentSha256`, `topologySchemaVersion`).
 * - Enforces explicit client rendering budgets; meshes exceeding full-render budgets
 *   enter explicitly labeled Partial Inspection Mode rather than silently truncating.
 * - Owns all Three.js BufferGeometries cleanly and disposes them without touching
 *   procedural or Sculpt Mode resources.
 */

import * as THREE from 'three';
import {
  MAX_MESH_ASSET_UPLOAD_BYTES,
  fetchDraftMeshAssetContent,
  fetchDraftMeshAssetTopologyPage,
  fetchDraftMeshAssetTopologySummary,
  type MeshTopologyPageResponse,
  type MeshTopologySummaryResponse,
} from '../../api/backendClient';
import type { ModelBoundsSummary } from '../sculpt/cameraFraming';

export const EXPECTED_TOPOLOGY_SCHEMA_VERSION = '1.0';
export const EXPECTED_TOPOLOGY_IDENTITY_SCOPE = 'immutable_asset_content';
export const EXPECTED_TRIANGULATION_POLICY = 'fan_ordered';

export const CONCAVE_POLYGON_LIMITATION_NOTE =
  'Derived triangles are render-only artifacts built with deterministic fan_ordered triangulation (0, i, i+1). Concave N-gons are not guaranteed to render accurately under fan triangulation. Source vertex (v:<index>), canonical edge (e:<index>), and polygon face (f:<index>) IDs remain the authoritative topology identities.';

export type DeveloperPreviewSource = 'procedural' | 'imported';

export interface ImportedMeshVisualizationOptions {
  showSourcePolygons: boolean;
  highlightBoundaryEdges: boolean;
  highlightNonManifoldEdges: boolean;
}

export const DEFAULT_IMPORTED_MESH_VIS_OPTIONS: ImportedMeshVisualizationOptions = {
  showSourcePolygons: true,
  highlightBoundaryEdges: true,
  highlightNonManifoldEdges: true,
};

export interface ImportedMeshPreviewBudgets {
  maxBytes: number;
  maxLines: number;
  maxHardVertices: number;
  maxHardFaces: number;
  maxHardTriangles: number;
  maxHardEdges: number;
  maxFaceVertices: number;
  maxCoordinateAbs: number;
  /** Thresholds above which preview switches to explicitly labeled Partial Inspection Mode. */
  maxFullRenderVertices: number;
  maxFullRenderFaces: number;
  maxFullRenderEdges: number;
  maxFullRenderTriangles: number;
  /** Cap for bounded paginated topology inspection fetches. */
  maxTopologyPageRequests: number;
  maxTopologyPageItems: number;
}

export const DEFAULT_IMPORTED_MESH_BUDGETS: ImportedMeshPreviewBudgets = {
  maxBytes: MAX_MESH_ASSET_UPLOAD_BYTES,
  maxLines: 2_000_000,
  maxHardVertices: 250_000,
  maxHardFaces: 500_000,
  maxHardTriangles: 500_000,
  maxHardEdges: 1_500_000,
  maxFaceVertices: 64,
  maxCoordinateAbs: 1_000_000.0,
  maxFullRenderVertices: 100_000,
  maxFullRenderFaces: 150_000,
  maxFullRenderEdges: 300_000,
  maxFullRenderTriangles: 200_000,
  maxTopologyPageRequests: 10,
  maxTopologyPageItems: 25_000,
};

const _FORBIDDEN_OBJ_DIRECTIVES = new Set(['call', 'csh']);
const _UNSUPPORTED_OBJ_RECORDS = new Set([
  'vp',
  'cstype',
  'deg',
  'bmat',
  'step',
  'curv',
  'curv2',
  'surf',
  'parm',
  'trim',
  'hole',
  'scrv',
  'sp',
  'end',
  'con',
  'l',
  'p',
  'mg',
  'bevel',
  'c_interp',
  'd_interp',
  'lod',
  'shadow_obj',
  'trace_obj',
  'ctech',
  'stech',
]);

export class ImportedMeshDecodeError extends Error {
  code: string;

  constructor(message: string, code = 'imported_mesh_decode_failed') {
    super(message);
    this.name = 'ImportedMeshDecodeError';
    this.code = code;
  }
}

export interface DecodedImportedMeshPreview {
  modelId: string;
  assetId: string;
  contentSha256: string;
  topologySchemaVersion: string;
  identityScope: string;
  originalFilename: string;
  byteLength: number;
  summary: MeshTopologySummaryResponse;
  sourceCounts: {
    vertices: number;
    faces: number;
    edges: number;
    triangles: number;
    quads: number;
    ngons: number;
    boundaryEdges: number;
    nonManifoldEdges: number;
    isolatedVertices: number;
  };
  renderedCounts: {
    vertices: number;
    faces: number;
    edges: number;
    triangles: number;
    boundaryEdges: number;
    nonManifoldEdges: number;
  };
  isPartial: boolean;
  partialReason: string | null;
  bounds: ModelBoundsSummary;
  provenance: {
    policy: 'fan_ordered';
    triangleToSourceFace: Uint32Array;
    triangleLocalIndex: Uint16Array;
    concaveLimitationNote: string;
  };
  canonicalTopology: {
    /** Canonical sorted edge endpoints flattened [va0, vb0, va1, vb1, ...] matching e:0..e:(E-1). */
    edgeEndpoints: Uint32Array;
    boundaryEdgeIndices: Uint32Array;
    nonManifoldEdgeIndices: Uint32Array;
    isolatedVertexIndices: Uint32Array;
  };
  geometries: {
    /** Flat-shaded per-source-polygon triangle mesh (separate vertex buffer so polygon faces are crisp). */
    shadedGeometry: THREE.BufferGeometry;
    /** Source vertex points buffer in exact original v:0..v:(V-1) order. */
    sourceVerticesGeometry: THREE.BufferGeometry;
    /** Canonical source polygon perimeter edges (NO internal fan triangulation diagonals!). */
    sourceEdgesGeometry: THREE.BufferGeometry | null;
    /** Highlight overlay strictly for canonical boundary edges (faceCount === 1). */
    boundaryEdgesGeometry: THREE.BufferGeometry | null;
    /** Highlight overlay strictly for canonical non-manifold edges (faceCount > 2). */
    nonManifoldEdgesGeometry: THREE.BufferGeometry | null;
  };
  isDisposed: () => boolean;
  dispose: () => void;
}

export function formatSourceVertexId(index: number): string {
  return `v:${index}`;
}

export function formatSourceEdgeId(index: number): string {
  return `e:${index}`;
}

export function formatSourceFaceId(index: number): string {
  return `f:${index}`;
}

function resolveObjIndex(
  rawToken: string,
  currentCount: number,
  kind: string,
  lineNo: number
): number {
  if (!/^-?\d+$/.test(rawToken)) {
    throw new ImportedMeshDecodeError(
      `Line ${lineNo}: non-integer ${kind} index in face record.`,
      'malformed_face_record'
    );
  }
  const idx = Number.parseInt(rawToken, 10);
  if (idx === 0) {
    throw new ImportedMeshDecodeError(
      `Line ${lineNo}: OBJ ${kind} index 0 is invalid.`,
      'zero_face_index'
    );
  }
  const zeroBased = idx > 0 ? idx - 1 : currentCount + idx;
  if (zeroBased < 0 || zeroBased >= currentCount) {
    throw new ImportedMeshDecodeError(
      `Line ${lineNo}: OBJ ${kind} index ${idx} out of range for ${currentCount} defined ${kind}(s).`,
      'face_index_out_of_range'
    );
  }
  return zeroBased;
}

function parseFiniteFloat(
  token: string,
  maxAbs: number,
  lineNo: number,
  label: string
): number {
  const val = Number(token);
  if (!Number.isFinite(val)) {
    throw new ImportedMeshDecodeError(
      `Line ${lineNo}: non-finite coordinate in ${label} record.`,
      'non_finite_coordinate'
    );
  }
  if (Math.abs(val) > maxAbs) {
    throw new ImportedMeshDecodeError(
      `Line ${lineNo}: coordinate magnitude exceeds safety limit (${maxAbs}).`,
      'coordinate_out_of_bounds'
    );
  }
  return val;
}

/**
 * Deterministic subtle tone variation per source polygon index `f:<index>` so
 * quads and N-gons are visually distinguishable from derived render triangles
 * without using random colors or mutating source geometry.
 */
function polygonShadeRgb(faceIndex: number): [number, number, number] {
  // Golden-ratio hash into a calm neutral studio palette [0.64 .. 0.80]
  const t = ((faceIndex * 2654435761) >>> 0) / 4294967295;
  const base = 0.64 + t * 0.14;
  return [base * 0.96, base * 0.99, base * 1.04];
}

function buildLineSegmentsGeometry(
  sharedPositionAttr: THREE.BufferAttribute,
  edgePairs: Uint32Array,
  edgeIndices: readonly number[] | Uint32Array,
  vertexCount: number
): THREE.BufferGeometry | null {
  if (edgeIndices.length === 0) {
    return null;
  }
  const indexLen = edgeIndices.length * 2;
  const indexArray =
    vertexCount <= 65535
      ? new Uint16Array(indexLen)
      : new Uint32Array(indexLen);

  let w = 0;
  for (let i = 0; i < edgeIndices.length; i += 1) {
    const eIdx = edgeIndices[i];
    indexArray[w++] = edgePairs[eIdx * 2];
    indexArray[w++] = edgePairs[eIdx * 2 + 1];
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', sharedPositionAttr);
  geo.setIndex(new THREE.BufferAttribute(indexArray, 1));
  return geo;
}

async function computeSha256HexIfAvailable(bytes: Uint8Array): Promise<string | null> {
  try {
    if (typeof globalThis.crypto?.subtle?.digest !== 'function') {
      return null;
    }
    const copy = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength
    ) as ArrayBuffer;
    const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
    const view = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < view.length; i += 1) {
      hex += view[i].toString(16).padStart(2, '0');
    }
    return hex;
  } catch {
    return null;
  }
}

/**
 * Deterministically decode verified Wavefront OBJ bytes into a read-only
 * Three.js preview bundle preserving source vertex/edge/face identities and
 * `fan_ordered` triangle-to-source-polygon provenance.
 *
 * Cross-checks counts and schema identity against the authoritative backend
 * `MeshTopologySummaryResponse` whenever provided, rejecting inconsistent data.
 */
export function decodeImportedObjForPreview(
  rawBytes: Uint8Array,
  summary: MeshTopologySummaryResponse,
  options?: {
    modelId?: string;
    originalFilename?: string;
    budgets?: Partial<ImportedMeshPreviewBudgets>;
  }
): DecodedImportedMeshPreview {
  const cfg: ImportedMeshPreviewBudgets = {
    ...DEFAULT_IMPORTED_MESH_BUDGETS,
    ...(options?.budgets ?? {}),
  };

  if (summary.topologySchemaVersion !== EXPECTED_TOPOLOGY_SCHEMA_VERSION) {
    throw new ImportedMeshDecodeError(
      `Unsupported topologySchemaVersion '${summary.topologySchemaVersion}' (expected '${EXPECTED_TOPOLOGY_SCHEMA_VERSION}').`,
      'unsupported_topology_schema'
    );
  }
  if (summary.identityScope !== EXPECTED_TOPOLOGY_IDENTITY_SCOPE) {
    throw new ImportedMeshDecodeError(
      `Unexpected topology identityScope '${summary.identityScope}'.`,
      'invalid_topology_identity_scope'
    );
  }
  if (!rawBytes || rawBytes.byteLength === 0) {
    throw new ImportedMeshDecodeError(
      'Verified OBJ payload is empty.',
      'empty_asset_payload'
    );
  }
  if (rawBytes.byteLength > cfg.maxBytes) {
    throw new ImportedMeshDecodeError(
      `OBJ payload (${rawBytes.byteLength} bytes) exceeds safety limit (${cfg.maxBytes} bytes).`,
      'asset_size_exceeded'
    );
  }
  for (let i = 0; i < rawBytes.byteLength; i += 1) {
    if (rawBytes[i] === 0) {
      throw new ImportedMeshDecodeError(
        'OBJ payload contains binary NUL bytes.',
        'binary_nul_byte_rejected'
      );
    }
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    throw new ImportedMeshDecodeError(
      'OBJ payload is not valid UTF-8 text.',
      'invalid_utf8_encoding'
    );
  }
  if (text.startsWith('\ufeff')) {
    text = text.slice(1);
  }

  const vertices: number[] = []; // flat [x, y, z, ...] in exact source order
  const faces: number[][] = [];  // original polygon vertex index lists in exact source order
  let texcoordCount = 0;
  let normalCount = 0;
  let totalTriangles = 0;
  let quadCount = 0;
  let ngonCount = 0;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const lines = text.split(/\r?\n/);
  if (lines.length > cfg.maxLines) {
    throw new ImportedMeshDecodeError(
      `OBJ exceeds maximum line budget (${cfg.maxLines}).`,
      'line_budget_exceeded'
    );
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const rawLine = lines[idx];
    const hashPos = rawLine.indexOf('#');
    const withoutComment = hashPos >= 0 ? rawLine.slice(0, hashPos) : rawLine;
    const trimmedRight = withoutComment.trimEnd();
    if (!trimmedRight) continue;
    if (trimmedRight.endsWith('\\')) {
      throw new ImportedMeshDecodeError(
        `Line ${lineNo}: backslash line continuations are not supported.`,
        'unsupported_line_continuation'
      );
    }

    const tokens = trimmedRight.trimStart().split(/\s+/);
    if (tokens.length === 0) continue;
    const kw = tokens[0];

    if (kw === 'v') {
      const currentVertCount = vertices.length / 3;
      if (currentVertCount >= cfg.maxHardVertices) {
        throw new ImportedMeshDecodeError(
          `Vertex count exceeds client safety limit (${cfg.maxHardVertices}).`,
          'vertex_budget_exceeded'
        );
      }
      if (tokens.length !== 4 && tokens.length !== 5) {
        throw new ImportedMeshDecodeError(
          `Line ${lineNo}: vertex record requires 3 coordinates (or 4 with homogeneous w).`,
          'malformed_vertex_record'
        );
      }
      let x = parseFiniteFloat(tokens[1], cfg.maxCoordinateAbs, lineNo, 'vertex');
      let y = parseFiniteFloat(tokens[2], cfg.maxCoordinateAbs, lineNo, 'vertex');
      let z = parseFiniteFloat(tokens[3], cfg.maxCoordinateAbs, lineNo, 'vertex');
      if (tokens.length === 5) {
        const w = parseFiniteFloat(tokens[4], cfg.maxCoordinateAbs, lineNo, 'vertex');
        if (w === 0) {
          throw new ImportedMeshDecodeError(
            `Line ${lineNo}: homogeneous weight w cannot be zero.`,
            'malformed_vertex_record'
          );
        }
        x /= w;
        y /= w;
        z /= w;
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
          throw new ImportedMeshDecodeError(
            `Line ${lineNo}: normalized vertex coordinate is non-finite.`,
            'non_finite_coordinate'
          );
        }
      }
      vertices.push(x, y, z);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
      continue;
    }

    if (kw === 'vt') {
      if (tokens.length < 2 || tokens.length > 4) {
        throw new ImportedMeshDecodeError(
          `Line ${lineNo}: malformed texcoord record.`,
          'malformed_texcoord_record'
        );
      }
      for (let t = 1; t < tokens.length; t += 1) {
        parseFiniteFloat(tokens[t], cfg.maxCoordinateAbs, lineNo, 'texcoord');
      }
      texcoordCount += 1;
      continue;
    }

    if (kw === 'vn') {
      if (tokens.length !== 4) {
        throw new ImportedMeshDecodeError(
          `Line ${lineNo}: malformed normal record.`,
          'malformed_normal_record'
        );
      }
      for (let t = 1; t < tokens.length; t += 1) {
        parseFiniteFloat(tokens[t], cfg.maxCoordinateAbs, lineNo, 'normal');
      }
      normalCount += 1;
      continue;
    }

    if (kw === 'f') {
      if (faces.length >= cfg.maxHardFaces) {
        throw new ImportedMeshDecodeError(
          `Face count exceeds client safety limit (${cfg.maxHardFaces}).`,
          'face_budget_exceeded'
        );
      }
      const polyLen = tokens.length - 1;
      if (polyLen < 3) {
        throw new ImportedMeshDecodeError(
          `Line ${lineNo}: face requires at least 3 vertices.`,
          'insufficient_face_vertices'
        );
      }
      if (polyLen > cfg.maxFaceVertices) {
        throw new ImportedMeshDecodeError(
          `Line ${lineNo}: polygon complexity (${polyLen}) exceeds limit (${cfg.maxFaceVertices}).`,
          'polygon_complexity_exceeded'
        );
      }
      const triAdd = polyLen - 2;
      if (totalTriangles + triAdd > cfg.maxHardTriangles) {
        throw new ImportedMeshDecodeError(
          `Triangle count exceeds client safety limit (${cfg.maxHardTriangles}).`,
          'triangle_budget_exceeded'
        );
      }

      const currentVertCount = vertices.length / 3;
      const faceVerts: number[] = new Array(polyLen);
      const seenVerts = new Set<number>();
      for (let c = 0; c < polyLen; c += 1) {
        const corner = tokens[c + 1];
        const parts = corner.split('/');
        if (parts.length > 3 || !parts[0]) {
          throw new ImportedMeshDecodeError(
            `Line ${lineNo}: invalid face vertex token.`,
            'malformed_face_record'
          );
        }
        const vIdx = resolveObjIndex(parts[0], currentVertCount, 'vertex', lineNo);
        if (seenVerts.has(vIdx)) {
          throw new ImportedMeshDecodeError(
            `Line ${lineNo}: face references duplicate vertex index.`,
            'duplicate_face_vertex_index'
          );
        }
        seenVerts.add(vIdx);
        if (parts.length >= 2 && parts[1]) {
          resolveObjIndex(parts[1], texcoordCount, 'texcoord', lineNo);
        }
        if (parts.length === 3 && parts[2]) {
          resolveObjIndex(parts[2], normalCount, 'normal', lineNo);
        }
        faceVerts[c] = vIdx;
      }

      faces.push(faceVerts);
      totalTriangles += triAdd;
      if (polyLen === 4) quadCount += 1;
      else if (polyLen > 4) ngonCount += 1;
      continue;
    }

    if (kw === 'o' || kw === 'g' || kw === 's' || kw === 'mtllib' || kw === 'usemtl') {
      // Non-geometric metadata or untrusted material refs (strictly ignored)
      continue;
    }

    if (_FORBIDDEN_OBJ_DIRECTIVES.has(kw)) {
      throw new ImportedMeshDecodeError(
        `Line ${lineNo}: forbidden OBJ directive '${kw}'.`,
        'forbidden_obj_directive'
      );
    }

    if (_UNSUPPORTED_OBJ_RECORDS.has(kw) || !/^[a-zA-Z]+$/.test(kw)) {
      throw new ImportedMeshDecodeError(
        `Line ${lineNo}: unsupported OBJ record '${kw}'.`,
        'unsupported_obj_record'
      );
    }

    throw new ImportedMeshDecodeError(
      `Line ${lineNo}: unrecognized OBJ directive '${kw}'.`,
      'unsupported_obj_record'
    );
  }

  const vertexCount = vertices.length / 3;
  const faceCount = faces.length;
  if (vertexCount === 0 || faceCount === 0) {
    throw new ImportedMeshDecodeError(
      'OBJ mesh contains no vertices or faces.',
      'empty_mesh'
    );
  }

  // Build canonical undirected edges sorted lexicographically by (min(va, vb), max(va, vb))
  // using exact numeric packing when vertexCount <= 67,108,864 (always true under 250k budget).
  const vertexUsed = new Uint8Array(vertexCount);
  const edgeFaceCounts = new Map<number, number>();
  const edgeStride = vertexCount;

  for (let f = 0; f < faceCount; f += 1) {
    const fv = faces[f];
    const k = fv.length;
    for (let i = 0; i < k; i += 1) {
      const u = fv[i];
      const v = fv[(i + 1) % k];
      vertexUsed[u] = 1;
      const a = u < v ? u : v;
      const b = u < v ? v : u;
      const key = a * edgeStride + b;
      const prev = edgeFaceCounts.get(key);
      if (prev === undefined) {
        if (edgeFaceCounts.size >= cfg.maxHardEdges) {
          throw new ImportedMeshDecodeError(
            `Edge count exceeds client safety limit (${cfg.maxHardEdges}).`,
            'edge_budget_exceeded'
          );
        }
        edgeFaceCounts.set(key, 1);
      } else {
        edgeFaceCounts.set(key, prev + 1);
      }
    }
  }

  // Sort canonical edge keys numerically: since key = a * vertexCount + b with 0 <= b < vertexCount,
  // ascending numeric order is IDENTICAL to lexicographical (a, b) tuple order in Python!
  const sortedKeys = Array.from(edgeFaceCounts.keys()).sort((x, y) => x - y);
  const edgeCount = sortedKeys.length;

  const edgeEndpoints = new Uint32Array(edgeCount * 2);
  const boundaryEdgeList: number[] = [];
  const nonManifoldEdgeList: number[] = [];

  for (let eIdx = 0; eIdx < edgeCount; eIdx += 1) {
    const key = sortedKeys[eIdx];
    const a = Math.floor(key / edgeStride);
    const b = key - a * edgeStride;
    edgeEndpoints[eIdx * 2] = a;
    edgeEndpoints[eIdx * 2 + 1] = b;
    const deg = edgeFaceCounts.get(key) ?? 0;
    if (deg === 1) {
      boundaryEdgeList.push(eIdx);
    } else if (deg > 2) {
      nonManifoldEdgeList.push(eIdx);
    }
  }

  const isolatedVertexList: number[] = [];
  for (let v = 0; v < vertexCount; v += 1) {
    if (vertexUsed[v] === 0) {
      isolatedVertexList.push(v);
    }
  }

  // Cross-verify decoded source topology counts against authoritative backend summary!
  if (
    vertexCount !== summary.counts.vertices ||
    faceCount !== summary.counts.faces ||
    edgeCount !== summary.counts.edges ||
    totalTriangles !== summary.counts.triangles ||
    boundaryEdgeList.length !== summary.metrics.boundaryEdges ||
    nonManifoldEdgeList.length !== summary.metrics.nonManifoldEdges ||
    isolatedVertexList.length !== summary.metrics.isolatedVertices
  ) {
    throw new ImportedMeshDecodeError(
      'Decoded OBJ topology counts do not match authoritative backend topology summary; refusing inconsistent render data.',
      'topology_summary_mismatch'
    );
  }

  // Determine whether mesh fits full render budget or must enter explicitly labeled Partial Inspection Mode
  const partialReasons: string[] = [];
  if (vertexCount > cfg.maxFullRenderVertices) {
    partialReasons.push(
      `vertices (${vertexCount.toLocaleString()} > ${cfg.maxFullRenderVertices.toLocaleString()})`
    );
  }
  if (faceCount > cfg.maxFullRenderFaces) {
    partialReasons.push(
      `source polygons (${faceCount.toLocaleString()} > ${cfg.maxFullRenderFaces.toLocaleString()})`
    );
  }
  if (edgeCount > cfg.maxFullRenderEdges) {
    partialReasons.push(
      `canonical edges (${edgeCount.toLocaleString()} > ${cfg.maxFullRenderEdges.toLocaleString()})`
    );
  }
  if (totalTriangles > cfg.maxFullRenderTriangles) {
    partialReasons.push(
      `derived triangles (${totalTriangles.toLocaleString()} > ${cfg.maxFullRenderTriangles.toLocaleString()})`
    );
  }

  const isPartial = partialReasons.length > 0;
  const partialReason = isPartial
    ? `Partial Inspection Mode active: mesh exceeds client full-render budget for ${partialReasons.join(', ')}. Rendered preview is explicitly bounded; inspect summary metrics for full counts.`
    : null;

  // Bounded render counts (source counts remain exact; partial mode explicitly bounds GPU buffers)
  const renderVertexCap = isPartial
    ? Math.min(vertexCount, cfg.maxFullRenderVertices)
    : vertexCount;
  const renderFaceLimit = isPartial
    ? Math.min(faceCount, cfg.maxFullRenderFaces)
    : faceCount;
  const renderTriCap = isPartial
    ? Math.min(totalTriangles, cfg.maxFullRenderTriangles)
    : totalTriangles;
  const renderEdgeCap = isPartial
    ? Math.min(edgeCount, cfg.maxFullRenderEdges)
    : edgeCount;

  // Count how many faces & derived triangles fit within renderFaceLimit & renderTriCap
  let renderedFaces = 0;
  let renderedTriangles = 0;
  for (let f = 0; f < renderFaceLimit; f += 1) {
    const tAdd = faces[f].length - 2;
    if (renderedTriangles + tAdd > renderTriCap) {
      break;
    }
    renderedFaces += 1;
    renderedTriangles += tAdd;
  }

  // Build non-indexed flat-shaded shadedGeometry with per-source-polygon vertex colors
  // and exact `fan_ordered` triangle-to-source-face provenance arrays.
  const triPositions = new Float32Array(renderedTriangles * 9);
  const triNormals = new Float32Array(renderedTriangles * 9);
  const triColors = new Float32Array(renderedTriangles * 9);
  const triangleToSourceFace = new Uint32Array(renderedTriangles);
  const triangleLocalIndex = new Uint16Array(renderedTriangles);

  let triCursor = 0;
  for (let f = 0; f < renderedFaces; f += 1) {
    const fv = faces[f];
    const [r, g, b] = polygonShadeRgb(f);
    const v0 = fv[0];
    const x0 = vertices[v0 * 3];
    const y0 = vertices[v0 * 3 + 1];
    const z0 = vertices[v0 * 3 + 2];

    const polyTriCount = fv.length - 2;
    for (let local = 0; local < polyTriCount; local += 1) {
      const v1 = fv[local + 1];
      const v2 = fv[local + 2];
      const x1 = vertices[v1 * 3];
      const y1 = vertices[v1 * 3 + 1];
      const z1 = vertices[v1 * 3 + 2];
      const x2 = vertices[v2 * 3];
      const y2 = vertices[v2 * 3 + 1];
      const z2 = vertices[v2 * 3 + 2];

      // Flat triangle normal
      const ax = x1 - x0;
      const ay = y1 - y0;
      const az = z1 - z0;
      const bx = x2 - x0;
      const by = y2 - y0;
      const bz = z2 - z0;
      let nx = ay * bz - az * by;
      let ny = az * bx - ax * bz;
      let nz = ax * by - ay * bx;
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen > 1e-12) {
        nx /= nLen;
        ny /= nLen;
        nz /= nLen;
      } else {
        nx = 0;
        ny = 1;
        nz = 0;
      }

      const pBase = triCursor * 9;
      triPositions[pBase] = x0;
      triPositions[pBase + 1] = y0;
      triPositions[pBase + 2] = z0;
      triPositions[pBase + 3] = x1;
      triPositions[pBase + 4] = y1;
      triPositions[pBase + 5] = z1;
      triPositions[pBase + 6] = x2;
      triPositions[pBase + 7] = y2;
      triPositions[pBase + 8] = z2;

      for (let corner = 0; corner < 3; corner += 1) {
        const cBase = pBase + corner * 3;
        triNormals[cBase] = nx;
        triNormals[cBase + 1] = ny;
        triNormals[cBase + 2] = nz;
        triColors[cBase] = r;
        triColors[cBase + 1] = g;
        triColors[cBase + 2] = b;
      }

      triangleToSourceFace[triCursor] = f;
      triangleLocalIndex[triCursor] = local;
      triCursor += 1;
    }
  }

  const shadedGeometry = new THREE.BufferGeometry();
  shadedGeometry.setAttribute('position', new THREE.BufferAttribute(triPositions, 3));
  shadedGeometry.setAttribute('normal', new THREE.BufferAttribute(triNormals, 3));
  shadedGeometry.setAttribute('color', new THREE.BufferAttribute(triColors, 3));
  shadedGeometry.computeBoundingBox();
  shadedGeometry.computeBoundingSphere();

  // Source vertices geometry in exact v:0..v:(V-1) order (shared position attr for edge overlays)
  const fullVertexPositions = new Float32Array(vertices);
  const sharedSourcePosAttr = new THREE.BufferAttribute(fullVertexPositions, 3);
  const sourceVerticesGeometry = new THREE.BufferGeometry();
  sourceVerticesGeometry.setAttribute('position', sharedSourcePosAttr);
  if (renderVertexCap < vertexCount) {
    sourceVerticesGeometry.setDrawRange(0, renderVertexCap);
  }

  // Canonical source edges (only original polygon perimeter edges — NO fake fan diagonals!)
  const renderedEdgeIndices = new Uint32Array(renderEdgeCap);
  for (let i = 0; i < renderEdgeCap; i += 1) {
    renderedEdgeIndices[i] = i;
  }
  const sourceEdgesGeometry = buildLineSegmentsGeometry(
    sharedSourcePosAttr,
    edgeEndpoints,
    renderedEdgeIndices,
    vertexCount
  );

  // Highlight overlays strictly for canonical boundary & non-manifold edges (bounded in partial mode)
  const renderedBoundary =
    isPartial && boundaryEdgeList.length > renderEdgeCap
      ? boundaryEdgeList.slice(0, renderEdgeCap)
      : boundaryEdgeList;
  const renderedNonManifold =
    isPartial && nonManifoldEdgeList.length > renderEdgeCap
      ? nonManifoldEdgeList.slice(0, renderEdgeCap)
      : nonManifoldEdgeList;

  const boundaryEdgesGeometry = buildLineSegmentsGeometry(
    sharedSourcePosAttr,
    edgeEndpoints,
    renderedBoundary,
    vertexCount
  );
  const nonManifoldEdgesGeometry = buildLineSegmentsGeometry(
    sharedSourcePosAttr,
    edgeEndpoints,
    renderedNonManifold,
    vertexCount
  );

  // Compute accurate bounds for deliberate Fit Imported Mesh framing
  const sx = maxX - minX;
  const sy = maxY - minY;
  const sz = maxZ - minZ;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const radius = Math.max(0.05, Math.hypot(sx, sy, sz) * 0.5);
  const bounds: ModelBoundsSummary = {
    valid: Number.isFinite(minX) && Number.isFinite(maxX),
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center: [cx, cy, cz],
    size: [sx, sy, sz],
    radius,
    groundY: minY,
  };

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    // Detach shared source position attribute from line overlays before disposing their index buffers
    if (sourceEdgesGeometry) {
      sourceEdgesGeometry.deleteAttribute('position');
      sourceEdgesGeometry.dispose();
    }
    if (boundaryEdgesGeometry) {
      boundaryEdgesGeometry.deleteAttribute('position');
      boundaryEdgesGeometry.dispose();
    }
    if (nonManifoldEdgesGeometry) {
      nonManifoldEdgesGeometry.deleteAttribute('position');
      nonManifoldEdgesGeometry.dispose();
    }
    sourceVerticesGeometry.dispose();
    shadedGeometry.dispose();
  };

  return {
    modelId: options?.modelId ?? summary.modelId,
    assetId: summary.assetId,
    contentSha256: summary.contentSha256,
    topologySchemaVersion: summary.topologySchemaVersion,
    identityScope: summary.identityScope,
    originalFilename:
      options?.originalFilename ??
      summary.assetSummary?.originalFilename ??
      `${summary.assetId}.obj`,
    byteLength: rawBytes.byteLength,
    summary,
    sourceCounts: {
      vertices: vertexCount,
      faces: faceCount,
      edges: edgeCount,
      triangles: totalTriangles,
      quads: quadCount,
      ngons: ngonCount,
      boundaryEdges: boundaryEdgeList.length,
      nonManifoldEdges: nonManifoldEdgeList.length,
      isolatedVertices: isolatedVertexList.length,
    },
    renderedCounts: {
      vertices: renderVertexCap,
      faces: renderedFaces,
      edges: renderEdgeCap,
      triangles: renderedTriangles,
      boundaryEdges: renderedBoundary.length,
      nonManifoldEdges: renderedNonManifold.length,
    },
    isPartial,
    partialReason,
    bounds,
    provenance: {
      policy: EXPECTED_TRIANGULATION_POLICY,
      triangleToSourceFace,
      triangleLocalIndex,
      concaveLimitationNote:
        summary.triangulation?.identityNote || CONCAVE_POLYGON_LIMITATION_NOTE,
    },
    canonicalTopology: {
      edgeEndpoints,
      boundaryEdgeIndices: Uint32Array.from(boundaryEdgeList),
      nonManifoldEdgeIndices: Uint32Array.from(nonManifoldEdgeList),
      isolatedVertexIndices: Uint32Array.from(isolatedVertexList),
    },
    geometries: {
      shadedGeometry,
      sourceVerticesGeometry,
      sourceEdgesGeometry,
      boundaryEdgesGeometry,
      nonManifoldEdgesGeometry,
    },
    isDisposed: () => disposed,
    dispose,
  };
}

/**
 * Fetch verified OBJ bytes (`/content`) and authoritative topology summary
 * (`/topology?summaryOnly=true`), verify SHA-256 hash when Web Crypto is available,
 * and decode into a read-only GPU preview bundle.
 */
export async function loadImportedMeshPreview(
  modelId: string,
  assetId: string,
  options?: {
    existingSummary?: MeshTopologySummaryResponse | null;
    originalFilename?: string;
    budgets?: Partial<ImportedMeshPreviewBudgets>;
    signal?: AbortSignal;
    fetchContentFn?: typeof fetchDraftMeshAssetContent;
    fetchSummaryFn?: typeof fetchDraftMeshAssetTopologySummary;
  }
): Promise<DecodedImportedMeshPreview> {
  const fetchContent = options?.fetchContentFn ?? fetchDraftMeshAssetContent;
  const fetchSummary = options?.fetchSummaryFn ?? fetchDraftMeshAssetTopologySummary;

  const [rawBytes, summary] = await Promise.all([
    fetchContent(modelId, assetId, options?.signal),
    options?.existingSummary &&
    options.existingSummary.assetId === assetId &&
    options.existingSummary.modelId === modelId
      ? Promise.resolve(options.existingSummary)
      : fetchSummary(modelId, assetId, options?.signal),
  ]);

  if (options?.signal?.aborted) {
    const abortErr = new Error('Imported mesh preview request aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  if (summary.assetId !== assetId) {
    throw new ImportedMeshDecodeError(
      `Topology summary assetId '${summary.assetId}' does not match requested '${assetId}'.`,
      'asset_identity_mismatch'
    );
  }

  const computedHash = await computeSha256HexIfAvailable(rawBytes);
  if (computedHash && computedHash !== summary.contentSha256) {
    throw new ImportedMeshDecodeError(
      'Downloaded OBJ bytes failed client-side SHA-256 verification against committed asset digest.',
      'content_hash_mismatch'
    );
  }

  return decodeImportedObjForPreview(rawBytes, summary, {
    modelId,
    originalFilename: options?.originalFilename,
    budgets: options?.budgets,
  });
}

export interface BoundedTopologyInspectionResult {
  elementKind: 'vertices' | 'edges' | 'faces' | 'triangles';
  totalCount: number;
  fetchedCount: number;
  pagesFetched: number;
  isPartial: boolean;
  partialReason: string | null;
  pages: MeshTopologyPageResponse[];
}

/**
 * Fetch bounded paginated topology elements explicitly honoring client page and
 * total-item budgets rather than assuming `limit=5000` returns an entire large mesh.
 */
export async function fetchBoundedTopologyElements(
  modelId: string,
  assetId: string,
  elementKind: 'vertices' | 'edges' | 'faces' | 'triangles',
  options?: {
    pageSize?: number;
    maxPages?: number;
    maxItems?: number;
    includeAdjacency?: boolean;
    signal?: AbortSignal;
    fetchPageFn?: typeof fetchDraftMeshAssetTopologyPage;
  }
): Promise<BoundedTopologyInspectionResult> {
  const fetchPage = options?.fetchPageFn ?? fetchDraftMeshAssetTopologyPage;
  const maxPages = Math.max(
    1,
    options?.maxPages ?? DEFAULT_IMPORTED_MESH_BUDGETS.maxTopologyPageRequests
  );
  const maxItems = Math.max(
    1,
    options?.maxItems ?? DEFAULT_IMPORTED_MESH_BUDGETS.maxTopologyPageItems
  );
  const pageSize = Math.min(5000, Math.max(1, options?.pageSize ?? 1000));

  const pages: MeshTopologyPageResponse[] = [];
  let offset = 0;
  let fetchedCount = 0;
  let totalCount = 0;
  let hasMore = true;

  while (hasMore && pages.length < maxPages && fetchedCount < maxItems) {
    const remainingBudget = maxItems - fetchedCount;
    const reqLimit = Math.min(pageSize, remainingBudget);
    const page = await fetchPage(
      modelId,
      assetId,
      {
        elementKind,
        offset,
        limit: reqLimit,
        includeAdjacency: Boolean(options?.includeAdjacency),
        includeTriangles: elementKind === 'triangles',
      },
      options?.signal
    );
    pages.push(page);

    const meta = page.pagination[elementKind];
    if (!meta) {
      hasMore = false;
      break;
    }
    totalCount = meta.total;
    fetchedCount += meta.returned;
    hasMore = meta.hasMore && meta.nextOffset !== null && meta.returned > 0;
    if (meta.nextOffset !== null) {
      offset = meta.nextOffset;
    }
  }

  const isPartial = fetchedCount < totalCount;
  return {
    elementKind,
    totalCount,
    fetchedCount,
    pagesFetched: pages.length,
    isPartial,
    partialReason: isPartial
      ? `Partial topology inspection: loaded ${fetchedCount.toLocaleString()} of ${totalCount.toLocaleString()} ${elementKind} within client pagination budget.`
      : null,
    pages,
  };
}

export interface ImportedMeshPreviewGuardHandle {
  seq: number;
  modelId: string;
  assetId: string;
  signal: AbortSignal;
}

export interface ImportedMeshPreviewGuard {
  begin: (modelId: string, assetId: string) => ImportedMeshPreviewGuardHandle;
  isCurrent: (seq: number, modelId: string, assetId: string) => boolean;
  invalidate: () => void;
  getCurrentSeq: () => number;
}

/**
 * Monotonic AbortController guard scoping imported mesh preview loads to
 * `(modelId, assetId)` so stale downloads/decodes are aborted and disposed.
 */
export function createImportedMeshPreviewGuard(): ImportedMeshPreviewGuard {
  let seq = 0;
  let activeModelId: string | null = null;
  let activeAssetId: string | null = null;
  let activeController: AbortController | null = null;

  const abortActive = () => {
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
    begin(modelId: string, assetId: string): ImportedMeshPreviewGuardHandle {
      abortActive();
      seq += 1;
      activeModelId = modelId;
      activeAssetId = assetId;
      activeController = new AbortController();
      return {
        seq,
        modelId,
        assetId,
        signal: activeController.signal,
      };
    },
    isCurrent(candidateSeq: number, modelId: string, assetId: string): boolean {
      return (
        candidateSeq === seq &&
        activeModelId === modelId &&
        activeAssetId === assetId
      );
    },
    invalidate(): void {
      abortActive();
      seq += 1;
      activeModelId = null;
      activeAssetId = null;
    },
    getCurrentSeq(): number {
      return seq;
    },
  };
}
