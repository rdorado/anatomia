import * as THREE from 'three';
import type {
  BodyParams,
  CharacterParams,
  CharacterPreset,
  FaceParams,
  MaterialFinish,
  MeshResolution,
} from '../types/faceParams';

export type ModelParameterValue = number | boolean | string | number[];

export interface CategorySchema {
  id: string;
  label: string;
  group: string;
  order: number;
  component: string;
  description?: string;
}

export interface ParameterOption {
  value: string;
  label: string;
}

export interface ParameterSchema {
  id: string;
  type: 'float' | 'integer' | 'boolean' | 'enum' | 'color' | 'vector' | 'string';
  scope: 'global' | 'family' | 'component';
  group: string;
  component: string;
  affectsComponents: string[];
  category: string;
  order: number;
  label: string;
  description?: string;
  default: ModelParameterValue;
  min?: number;
  max?: number;
  step?: number;
  leftLabel?: string;
  rightLabel?: string;
  unit?: string;
  options?: ParameterOption[];
  vectorSize?: number;
  visibleWhen?: Record<string, unknown>;
  uiHint?: string;
}

export interface AttachmentDeclSchema {
  name: string;
  kind: string;
  direction: 'provides' | 'requires';
  space: string;
  description?: string;
}

export interface ComponentDescriptorSchema {
  id: string;
  label: string;
  plugin: string;
  description?: string;
  optional: boolean;
  defaultEnabled: boolean;
  dependencies: string[];
  meshes: string[];
  capabilities: Record<string, unknown>;
  attachments: AttachmentDeclSchema[];
  parameterGroups: string[];
  toggleKey?: string | null;
}

export interface ModelModeSchema {
  id: string;
  label: string;
  component?: string;
  defaultCategory?: string;
}

export interface MaterialOptionSchema {
  id: MaterialFinish;
  label: string;
  swatch: string;
}

export interface ColorSwatchSchema {
  id: string;
  label: string;
  hex: string;
}

export interface ModelMaterialsSchema {
  finishes: MaterialOptionSchema[];
  skinTones: ColorSwatchSchema[];
  irisColors: ColorSwatchSchema[];
  hairColors: ColorSwatchSchema[];
  lipColors: ColorSwatchSchema[];
  defaults?: {
    finish?: MaterialFinish;
    skinTone?: string;
    irisColor?: string;
    hairColor?: string;
    lipColor?: string;
    lipIntensity?: number;
  };
}

export interface ModelPresetDTO extends CharacterPreset {
  modelId?: string;
  modelVersion?: string;
  values?: Record<string, ModelParameterValue>;
}

export type ModelStatus = 'published' | 'draft' | 'deprecated';

export interface ModelCatalogError {
  modelId: string;
  code: string;
  error: string;
}

export interface ModelCatalogFilter {
  status?: ModelStatus;
  publishedOnly?: boolean;
}

export interface ModelSummary {
  schemaVersion: string;
  modelId: string;
  modelVersion: string;
  family: string;
  variation?: string | null;
  name?: string;
  label: string;
  description: string;
  status?: ModelStatus;
  available?: boolean;
  plugin: string;
  coordinateSystem: {
    units: string;
    upAxis: string;
    forwardAxis: string;
    rightAxis: string;
    handedness: string;
  };
  capabilities: Record<string, unknown>;
  resolutions: MeshResolution[];
  modes: ModelModeSchema[];
  componentIds: string[];
  components?: ComponentDescriptorSchema[];
}

export interface ModelCatalogResponse {
  models: ModelSummary[];
  errors: ModelCatalogError[];
}

export interface ModelDetail extends ModelSummary {
  categories: CategorySchema[];
  parameters: ParameterSchema[];
  components: ComponentDescriptorSchema[];
  materials: ModelMaterialsSchema;
  presets: ModelPresetDTO[];
}

let cachedBaseUrl: string | null = null;
let resolvingBaseUrl: Promise<string> | null = null;

export async function getBackendBaseUrl(): Promise<string> {
  if (cachedBaseUrl !== null) return cachedBaseUrl;
  if (resolvingBaseUrl) return resolvingBaseUrl;

  resolvingBaseUrl = (async () => {
    if (typeof window !== 'undefined' && window.electronAPI?.getBackendUrl) {
      const url = await window.electronAPI.getBackendUrl();
      if (url) {
        cachedBaseUrl = url.replace(/\/+$/, '');
        return cachedBaseUrl;
      }
    }
    cachedBaseUrl = '';
    return '';
  })();

  return resolvingBaseUrl;
}

async function apiRequest<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });

  if (!res.ok) {
    let message = `Backend request failed (${res.status})`;
    try {
      const data = await res.json();
      if (data && typeof data.error === 'string') {
        message = data.error;
      }
    } catch {
      // ignore non-json error body
    }
    throw new Error(message);
  }

  return (await res.json()) as T;
}

export async function fetchModelCatalog(
  filter?: ModelCatalogFilter
): Promise<ModelCatalogResponse> {
  const params = new URLSearchParams();
  if (filter?.publishedOnly) {
    params.set('publishedOnly', 'true');
  } else if (filter?.status) {
    params.set('status', filter.status);
  }
  const qs = params.toString();
  const path = qs ? `/api/models?${qs}` : '/api/models';
  const res = await apiRequest<Partial<ModelCatalogResponse>>(path, {
    method: 'GET',
  });
  return {
    models: Array.isArray(res.models) ? res.models : [],
    errors: Array.isArray(res.errors) ? res.errors : [],
  };
}

export async function fetchModels(filter?: ModelCatalogFilter): Promise<ModelSummary[]> {
  const catalog = await fetchModelCatalog(filter);
  return catalog.models;
}

export async function fetchModelDetail(modelId = 'human'): Promise<ModelDetail> {
  return apiRequest<ModelDetail>(`/api/models/${encodeURIComponent(modelId)}`, {
    method: 'GET',
  });
}

export async function fetchModelParameters(modelId = 'human'): Promise<{
  modelId: string;
  modelVersion: string;
  categories: CategorySchema[];
  parameters: ParameterSchema[];
  defaults: Record<string, ModelParameterValue>;
}> {
  return apiRequest(`/api/models/${encodeURIComponent(modelId)}/parameters`, {
    method: 'GET',
  });
}

export async function fetchModelComponents(modelId = 'human'): Promise<{
  modelId: string;
  modelVersion: string;
  components: ComponentDescriptorSchema[];
}> {
  return apiRequest(`/api/models/${encodeURIComponent(modelId)}/components`, {
    method: 'GET',
  });
}

export async function fetchModelPresets(modelId = 'human'): Promise<ModelPresetDTO[]> {
  const res = await apiRequest<{ presets: ModelPresetDTO[] }>(
    `/api/models/${encodeURIComponent(modelId)}/presets`,
    { method: 'GET' }
  );
  return Array.isArray(res.presets) ? res.presets : [];
}

interface RawMeshPayload {
  vertexCount: number;
  triangleCount: number;
  positions: string;
  uvs: string;
  indices: string;
  normals?: string;
  colors?: string;
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
}

interface RawEyeTransform {
  position: [number, number, number];
  radius: number;
}

interface GenerateMeshResponse {
  modelId?: string;
  modelVersion?: string;
  resolution: MeshResolution;
  includeBody: boolean;
  cacheHits?: string[];
  cacheMisses?: string[];
  vertexCount: number;
  triangleCount: number;
  groundY: number;
  generationMs: number;
  head: {
    bust: RawMeshPayload;
    leftEar: RawMeshPayload;
    rightEar: RawMeshPayload;
    leftBrow: RawMeshPayload;
    rightBrow: RawMeshPayload;
    leftLash: RawMeshPayload;
    rightLash: RawMeshPayload;
    leftEye: RawEyeTransform;
    rightEye: RawEyeTransform;
    bustBottomY: number;
  };
  body?: {
    torso: RawMeshPayload;
    leftArm: RawMeshPayload;
    rightArm: RawMeshPayload;
    leftLeg: RawMeshPayload;
    rightLeg: RawMeshPayload;
    soleY: number;
    topY: number;
  };
}

export interface DecodedCharacterMesh {
  vertexCount: number;
  triangleCount: number;
  groundY: number;
  generationMs: number;
  head: {
    bust: THREE.BufferGeometry;
    leftEar: THREE.BufferGeometry;
    rightEar: THREE.BufferGeometry;
    leftBrow: THREE.BufferGeometry;
    rightBrow: THREE.BufferGeometry;
    leftLash: THREE.BufferGeometry;
    rightLash: THREE.BufferGeometry;
    leftEye: { position: THREE.Vector3; radius: number };
    rightEye: { position: THREE.Vector3; radius: number };
    bustBottomY: number;
  };
  body?: {
    torso: THREE.BufferGeometry;
    leftArm: THREE.BufferGeometry;
    rightArm: THREE.BufferGeometry;
    leftLeg: THREE.BufferGeometry;
    rightLeg: THREE.BufferGeometry;
    soleY: number;
    topY: number;
  };
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeFloat32(b64: string): Float32Array {
  const bytes = decodeBase64ToBytes(b64);
  return new Float32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
}

function decodeUint32(b64: string): Uint32Array {
  const bytes = decodeBase64ToBytes(b64);
  return new Uint32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
}

function buildBufferGeometry(raw: RawMeshPayload): THREE.BufferGeometry {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(decodeFloat32(raw.positions), 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(decodeFloat32(raw.uvs), 2));
  if (raw.normals) {
    geo.setAttribute('normal', new THREE.BufferAttribute(decodeFloat32(raw.normals), 3));
  }
  if (raw.colors) {
    geo.setAttribute('color', new THREE.BufferAttribute(decodeFloat32(raw.colors), 3));
  }
  geo.setIndex(new THREE.BufferAttribute(decodeUint32(raw.indices), 1));
  if (!raw.normals) {
    geo.computeVertexNormals();
  }
  geo.boundingBox = new THREE.Box3(
    new THREE.Vector3(...raw.bboxMin),
    new THREE.Vector3(...raw.bboxMax)
  );
  geo.computeBoundingSphere();
  return geo;
}

export async function generateCharacterMesh(
  params: {
    modelId?: string;
    face: FaceParams;
    body: BodyParams;
    values?: Record<string, ModelParameterValue>;
    resolution: MeshResolution;
    includeBody: boolean;
    lipColor: string;
    lipIntensity: number;
    skinTone: string;
  },
  signal?: AbortSignal
): Promise<DecodedCharacterMesh> {
  const modelId = params.modelId || 'human';
  const data = await apiRequest<GenerateMeshResponse>(
    `/api/models/${encodeURIComponent(modelId)}/generate`,
    {
      method: 'POST',
      body: JSON.stringify(params),
      signal,
    }
  );

  return {
    vertexCount: data.vertexCount,
    triangleCount: data.triangleCount,
    groundY: data.groundY,
    generationMs: data.generationMs,
    head: {
      bust: buildBufferGeometry(data.head.bust),
      leftEar: buildBufferGeometry(data.head.leftEar),
      rightEar: buildBufferGeometry(data.head.rightEar),
      leftBrow: buildBufferGeometry(data.head.leftBrow),
      rightBrow: buildBufferGeometry(data.head.rightBrow),
      leftLash: buildBufferGeometry(data.head.leftLash),
      rightLash: buildBufferGeometry(data.head.rightLash),
      leftEye: {
        position: new THREE.Vector3(...data.head.leftEye.position),
        radius: data.head.leftEye.radius,
      },
      rightEye: {
        position: new THREE.Vector3(...data.head.rightEye.position),
        radius: data.head.rightEye.radius,
      },
      bustBottomY: data.head.bustBottomY,
    },
    body: data.body
      ? {
          torso: buildBufferGeometry(data.body.torso),
          leftArm: buildBufferGeometry(data.body.leftArm),
          rightArm: buildBufferGeometry(data.body.rightArm),
          leftLeg: buildBufferGeometry(data.body.leftLeg),
          rightLeg: buildBufferGeometry(data.body.rightLeg),
          soleY: data.body.soleY,
          topY: data.body.topY,
        }
      : undefined,
  };
}

export async function randomizeOnBackend(
  currentGender?: number,
  modelId = 'human'
): Promise<CharacterParams & { values?: Record<string, ModelParameterValue> }> {
  return apiRequest(`/api/models/${encodeURIComponent(modelId)}/randomize`, {
    method: 'POST',
    body: JSON.stringify(
      currentGender !== undefined ? { currentGender } : {}
    ),
  });
}

export async function fetchCustomPresets(modelId = 'human'): Promise<ModelPresetDTO[]> {
  const presets = await fetchModelPresets(modelId);
  return presets.filter((p) => p.custom);
}

export async function createCustomPreset(
  name: string,
  face: FaceParams,
  body: BodyParams,
  extraValues?: Record<string, ModelParameterValue>,
  modelId = 'human'
): Promise<ModelPresetDTO> {
  const res = await apiRequest<{ preset: ModelPresetDTO }>(
    `/api/models/${encodeURIComponent(modelId)}/presets`,
    {
      method: 'POST',
      body: JSON.stringify({
        name,
        face,
        body,
        values: { ...face, ...body, ...(extraValues || {}) },
      }),
    }
  );
  return res.preset;
}

export async function removeCustomPreset(id: string, modelId = 'human'): Promise<void> {
  await apiRequest<{ deleted: boolean }>(
    `/api/models/${encodeURIComponent(modelId)}/presets/${encodeURIComponent(id)}`,
    { method: 'DELETE' }
  );
}

export interface ExportStats {
  vertices: number;
  triangles: number;
  approxMB: number;
}

export async function estimateExportOnBackend(
  params: {
    modelId?: string;
    resolution: MeshResolution;
    includeBody: boolean;
    includeEars: boolean;
    includeEyes: boolean;
    includeBrows: boolean;
    includeLashes: boolean;
  },
  signal?: AbortSignal
): Promise<ExportStats> {
  const modelId = params.modelId || 'human';
  return apiRequest<ExportStats>(`/api/models/${encodeURIComponent(modelId)}/stats`, {
    method: 'POST',
    body: JSON.stringify(params),
    signal,
  });
}

export interface ObjExportResponse {
  filename: string;
  mtlFilename: string | null;
  objContent: string;
  mtlContent: string | null;
  vertexCount: number;
  triangleCount: number;
  byteSize: number;
}

export async function exportObjOnBackend(params: {
  modelId?: string;
  face: FaceParams;
  body: BodyParams;
  values?: Record<string, ModelParameterValue>;
  resolution: MeshResolution;
  includeBody: boolean;
  includeEars: boolean;
  includeEyes: boolean;
  includeBrows: boolean;
  includeLashes: boolean;
  includeMtl: boolean;
  filename: string;
}): Promise<ObjExportResponse> {
  const modelId = params.modelId || 'human';
  return apiRequest<ObjExportResponse>(
    `/api/models/${encodeURIComponent(modelId)}/export/obj`,
    {
      method: 'POST',
      body: JSON.stringify(params),
    }
  );
}

function browserDownload(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function saveExportResult(
  result: ObjExportResponse
): Promise<{ canceled: boolean; savedPath?: string }> {
  if (typeof window !== 'undefined' && window.electronAPI?.saveExportFiles) {
    const saved = await window.electronAPI.saveExportFiles({
      filename: result.filename,
      objContent: result.objContent,
      mtlContent: result.mtlContent,
    });
    return {
      canceled: saved.canceled,
      savedPath: saved.objPath,
    };
  }

  browserDownload(result.filename, result.objContent);
  if (result.mtlFilename && result.mtlContent) {
    setTimeout(() => {
      browserDownload(result.mtlFilename!, result.mtlContent!);
    }, 200);
  }
  return { canceled: false, savedPath: result.filename };
}
