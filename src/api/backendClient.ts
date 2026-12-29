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
  advanced?: boolean;
  bindingStatus?: 'bound' | 'unbound';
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
  showBody?: boolean;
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
  origin?: 'packaged' | 'user-defined' | string;
}

export interface ModelCatalogFilter {
  status?: ModelStatus;
  publishedOnly?: boolean;
}

export interface DerivedFromProvenance {
  modelId: string;
  modelVersion?: string | null;
  origin?: 'packaged' | 'user-defined' | string | null;
  draftId?: string | null;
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
  tags?: string[];
  status?: ModelStatus;
  available?: boolean;
  origin?: 'packaged' | 'user-defined' | string;
  draftId?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  revision?: string | null;
  manifestRevision?: string | null;
  modelRevision?: string | null;
  derivedFrom?: DerivedFromProvenance | null;
  sourceModelId?: string | null;
  sourceModelVersion?: string | null;
  sourceOrigin?: 'packaged' | 'user-defined' | string | null;
  sourceDraftId?: string | null;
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

export interface CreateDraftResponse {
  draftId: string;
  modelId: string;
  modelVersion?: string;
  schemaVersion?: string;
  name?: string;
  label?: string;
  description?: string;
  tags?: string[];
  status: 'draft';
  origin: 'user-defined';
  createdAt?: string;
  updatedAt?: string;
  revision?: string | null;
  manifestRevision?: string | null;
  modelRevision?: string | null;
  derivedFrom?: DerivedFromProvenance;
  sourceModelId?: string;
  sourceModelVersion?: string;
  sourceOrigin?: 'packaged' | 'user-defined' | string;
  sourceDraftId?: string;
}

export interface UpdateDraftMetadataRequest {
  name: string;
  description: string;
  tags: string[];
  expectedRevision: string;
}

export interface DraftMetadataApiErrorOptions {
  fieldErrors?: Record<string, string>;
  code?: string;
  currentRevision?: string;
  currentManifestRevision?: string;
  currentModelRevision?: string;
  currentMetadata?: ModelSummary;
}

export class DraftMetadataApiError extends Error {
  status: number;
  fieldErrors?: Record<string, string>;
  code?: string;
  currentRevision?: string;
  currentManifestRevision?: string;
  currentModelRevision?: string;
  currentMetadata?: ModelSummary;

  constructor(
    message: string,
    status: number,
    fieldErrorsOrOptions?: Record<string, string> | DraftMetadataApiErrorOptions
  ) {
    super(message);
    this.name = 'DraftMetadataApiError';
    this.status = status;
    if (
      fieldErrorsOrOptions &&
      ('fieldErrors' in fieldErrorsOrOptions ||
        'code' in fieldErrorsOrOptions ||
        'currentRevision' in fieldErrorsOrOptions ||
        'currentManifestRevision' in fieldErrorsOrOptions ||
        'currentModelRevision' in fieldErrorsOrOptions ||
        'currentMetadata' in fieldErrorsOrOptions)
    ) {
      const opts = fieldErrorsOrOptions as DraftMetadataApiErrorOptions;
      this.fieldErrors = opts.fieldErrors;
      this.code = opts.code;
      this.currentRevision = opts.currentRevision;
      this.currentManifestRevision = opts.currentManifestRevision;
      this.currentModelRevision = opts.currentModelRevision;
      this.currentMetadata = opts.currentMetadata;
    } else {
      this.fieldErrors = fieldErrorsOrOptions as Record<string, string> | undefined;
    }
  }
}

export interface UpdateDraftParameterChanges {
  label?: string;
  description?: string;
  category?: string;
  order?: number;
  min?: number | null;
  max?: number | null;
  step?: number | null;
  default?: ModelParameterValue;
}

export interface UpdateDraftParameterRequest {
  expectedModelRevision: string;
  changes: UpdateDraftParameterChanges;
}

export interface UpdateDraftParameterResponse {
  draftId?: string | null;
  modelId: string;
  modelVersion: string;
  revision?: string | null;
  manifestRevision?: string | null;
  modelRevision: string;
  updatedAt?: string | null;
  parameter: ParameterSchema;
  model: ModelDetail;
}

export interface CreateDraftParameterDefinition {
  id: string;
  type: ParameterSchema['type'];
  label: string;
  description?: string;
  category: string;
  scope?: ParameterSchema['scope'];
  group?: string;
  component?: string;
  affectsComponents?: string[];
  order?: number;
  unit?: string;
  advanced?: boolean;
  leftLabel?: string;
  rightLabel?: string;
  default: ModelParameterValue;
  min?: number;
  max?: number;
  step?: number;
  options?: ParameterOption[];
  vectorSize?: number;
}

export interface CreateDraftParameterRequest {
  expectedModelRevision: string;
  parameter: CreateDraftParameterDefinition;
}

export interface CreateDraftParameterResponse {
  draftId?: string | null;
  modelId: string;
  modelVersion: string;
  revision?: string | null;
  manifestRevision?: string | null;
  modelRevision: string;
  updatedAt?: string | null;
  bindingStatus: 'unbound';
  parameter: ParameterSchema;
  model: ModelDetail;
}

export interface DraftParameterApiErrorOptions extends DraftMetadataApiErrorOptions {
  currentParameter?: ParameterSchema;
  parameterId?: string;
}

export class DraftParameterApiError extends DraftMetadataApiError {
  currentParameter?: ParameterSchema;
  parameterId?: string;

  constructor(
    message: string,
    status: number,
    options?: DraftParameterApiErrorOptions
  ) {
    super(message, status, options);
    this.name = 'DraftParameterApiError';
    this.currentParameter = options?.currentParameter;
    this.parameterId = options?.parameterId;
  }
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

export async function createModelDraft(
  sourceModelId: string,
  name: string
): Promise<CreateDraftResponse> {
  return apiRequest<CreateDraftResponse>(
    `/api/models/${encodeURIComponent(sourceModelId)}/drafts`,
    {
      method: 'POST',
      body: JSON.stringify({ name }),
    }
  );
}

export async function updateDraftMetadata(
  modelId: string,
  payload: UpdateDraftMetadataRequest
): Promise<ModelSummary> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/metadata`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }
  );

  if (!res.ok) {
    let message = `Failed to save draft metadata (${res.status})`;
    let fieldErrors: Record<string, string> | undefined;
    let code: string | undefined;
    let currentRevision: string | undefined;
    let currentManifestRevision: string | undefined;
    let currentModelRevision: string | undefined;
    let currentMetadata: ModelSummary | undefined;
    try {
      const data = await res.json();
      if (data && typeof data.error === 'string') {
        message = data.error;
      }
      if (data && data.fieldErrors && typeof data.fieldErrors === 'object') {
        fieldErrors = data.fieldErrors as Record<string, string>;
      }
      if (data && typeof data.code === 'string') {
        code = data.code;
      }
      if (data && typeof data.currentRevision === 'string') {
        currentRevision = data.currentRevision;
      }
      if (data && typeof data.currentManifestRevision === 'string') {
        currentManifestRevision = data.currentManifestRevision;
      }
      if (data && typeof data.currentModelRevision === 'string') {
        currentModelRevision = data.currentModelRevision;
      }
      if (data && data.currentMetadata && typeof data.currentMetadata === 'object') {
        currentMetadata = data.currentMetadata as ModelSummary;
      }
    } catch {
      // ignore non-json error body
    }
    throw new DraftMetadataApiError(message, res.status, {
      fieldErrors,
      code,
      currentRevision,
      currentManifestRevision,
      currentModelRevision,
      currentMetadata,
    });
  }

  return (await res.json()) as ModelSummary;
}

export async function updateDraftParameter(
  modelId: string,
  parameterId: string,
  payload: UpdateDraftParameterRequest
): Promise<UpdateDraftParameterResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/parameters/${encodeURIComponent(parameterId)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }
  );

  if (!res.ok) {
    let message = `Failed to save parameter definition (${res.status})`;
    let fieldErrors: Record<string, string> | undefined;
    let code: string | undefined;
    let currentRevision: string | undefined;
    let currentManifestRevision: string | undefined;
    let currentModelRevision: string | undefined;
    let currentMetadata: ModelSummary | undefined;
    let currentParameter: ParameterSchema | undefined;
    try {
      const data = await res.json();
      if (data && typeof data.error === 'string') {
        message = data.error;
      }
      if (data && data.fieldErrors && typeof data.fieldErrors === 'object') {
        fieldErrors = data.fieldErrors as Record<string, string>;
      }
      if (data && typeof data.code === 'string') {
        code = data.code;
      }
      if (data && typeof data.currentRevision === 'string') {
        currentRevision = data.currentRevision;
      }
      if (data && typeof data.currentManifestRevision === 'string') {
        currentManifestRevision = data.currentManifestRevision;
      }
      if (data && typeof data.currentModelRevision === 'string') {
        currentModelRevision = data.currentModelRevision;
      }
      if (data && data.currentMetadata && typeof data.currentMetadata === 'object') {
        currentMetadata = data.currentMetadata as ModelSummary;
      }
      if (data && data.currentParameter && typeof data.currentParameter === 'object') {
        currentParameter = data.currentParameter as ParameterSchema;
      }
    } catch {
      // ignore non-json error body
    }
    throw new DraftParameterApiError(message, res.status, {
      fieldErrors,
      code,
      currentRevision,
      currentManifestRevision,
      currentModelRevision,
      currentMetadata,
      currentParameter,
    });
  }

  return (await res.json()) as UpdateDraftParameterResponse;
}

export async function createDraftParameter(
  modelId: string,
  payload: CreateDraftParameterRequest
): Promise<CreateDraftParameterResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/parameters`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }
  );

  if (!res.ok) {
    let message = `Failed to create parameter definition (${res.status})`;
    let fieldErrors: Record<string, string> | undefined;
    let code: string | undefined;
    let parameterId: string | undefined;
    let currentRevision: string | undefined;
    let currentManifestRevision: string | undefined;
    let currentModelRevision: string | undefined;
    let currentMetadata: ModelSummary | undefined;
    let currentParameter: ParameterSchema | undefined;
    try {
      const data = await res.json();
      if (data && typeof data.error === 'string') {
        message = data.error;
      }
      if (data && data.fieldErrors && typeof data.fieldErrors === 'object') {
        fieldErrors = data.fieldErrors as Record<string, string>;
      }
      if (data && typeof data.code === 'string') {
        code = data.code;
      }
      if (data && typeof data.parameterId === 'string') {
        parameterId = data.parameterId;
      }
      if (data && typeof data.currentRevision === 'string') {
        currentRevision = data.currentRevision;
      }
      if (data && typeof data.currentManifestRevision === 'string') {
        currentManifestRevision = data.currentManifestRevision;
      }
      if (data && typeof data.currentModelRevision === 'string') {
        currentModelRevision = data.currentModelRevision;
      }
      if (data && data.currentMetadata && typeof data.currentMetadata === 'object') {
        currentMetadata = data.currentMetadata as ModelSummary;
      }
      if (data && data.currentParameter && typeof data.currentParameter === 'object') {
        currentParameter = data.currentParameter as ParameterSchema;
      }
    } catch {
      // ignore non-json error body
    }
    throw new DraftParameterApiError(message, res.status, {
      fieldErrors,
      code,
      parameterId,
      currentRevision,
      currentManifestRevision,
      currentModelRevision,
      currentMetadata,
      currentParameter,
    });
  }

  return (await res.json()) as CreateDraftParameterResponse;
}

export interface RawMeshPayload {
  vertexCount: number;
  triangleCount: number;
  positions: string;
  uvs?: string;
  indices: string;
  normals?: string;
  colors?: string;
  bboxMin?: [number, number, number];
  bboxMax?: [number, number, number];
}

export interface RawEyeTransform {
  position: [number, number, number];
  radius: number;
}

export interface RawComponentPayload {
  meshes: Record<string, RawMeshPayload>;
  attachments?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  vertexCount: number;
  triangleCount: number;
}

export interface RawGenerateModelResponse {
  modelId?: string;
  modelVersion?: string;
  resolution: MeshResolution;
  includeBody?: boolean;
  components?: Record<string, RawComponentPayload>;
  attachments?: Record<string, unknown>;
  cacheHits?: string[];
  cacheMisses?: string[];
  vertexCount: number;
  triangleCount: number;
  groundY: number;
  generationMs: number;
  head?: {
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

export type PartVisibilityKey =
  | 'showEars'
  | 'showEyes'
  | 'showBrows'
  | 'showLashes'
  | 'showBody';

export interface MeshTransform {
  position?: [number, number, number];
  rotation?: [number, number, number];
  scale?: number | [number, number, number];
}

export interface DecodedComponentMeshPart {
  id: string;
  componentId: string;
  meshKey: string;
  name: string;
  geometry: THREE.BufferGeometry | null;
  primitive?: {
    kind: 'sphere';
    radius: number;
  };
  transform?: MeshTransform;
  materialRef: string;
  visibilityKey?: PartVisibilityKey;
  wireframeOverlay?: boolean;
  metadata?: Record<string, unknown>;
}

export interface DecodedComponentGeometry {
  componentId: string;
  meshes: Record<string, THREE.BufferGeometry>;
  parts: DecodedComponentMeshPart[];
  attachments: Record<string, unknown>;
  metadata: Record<string, unknown>;
  vertexCount: number;
  triangleCount: number;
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

export interface DecodedModelMesh {
  modelId: string;
  modelVersion?: string;
  resolution: MeshResolution;
  includeBody: boolean;
  vertexCount: number;
  triangleCount: number;
  groundY: number;
  generationMs: number;
  components: Record<string, DecodedComponentGeometry>;
  parts: DecodedComponentMeshPart[];
  cacheHits?: string[];
  cacheMisses?: string[];
  head?: DecodedCharacterMesh['head'];
  body?: DecodedCharacterMesh['body'];
  dispose: () => void;
}

export class ModelCompatibilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelCompatibilityError';
  }
}

export interface ModelGenerationRequest {
  modelId: string;
  modelVersion?: string;
  resolution: MeshResolution;
  values: Record<string, ModelParameterValue>;
  components?: string[];
  includeBody?: boolean;
  face?: FaceParams;
  body?: BodyParams;
  lipColor?: string;
  lipIntensity?: number;
  skinTone?: string;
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

function isVec3Tuple(raw: unknown): raw is [number, number, number] {
  return (
    Array.isArray(raw) &&
    raw.length === 3 &&
    raw.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

function parseMeshTransform(raw: unknown): MeshTransform | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const out: MeshTransform = {};
  let hasAny = false;
  if (isVec3Tuple(obj.position)) {
    out.position = [obj.position[0], obj.position[1], obj.position[2]];
    hasAny = true;
  }
  if (isVec3Tuple(obj.rotation)) {
    out.rotation = [obj.rotation[0], obj.rotation[1], obj.rotation[2]];
    hasAny = true;
  }
  if (typeof obj.scale === 'number' && Number.isFinite(obj.scale)) {
    out.scale = obj.scale;
    hasAny = true;
  } else if (isVec3Tuple(obj.scale)) {
    out.scale = [obj.scale[0], obj.scale[1], obj.scale[2]];
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

export function buildBufferGeometry(
  raw: RawMeshPayload,
  partLabel = 'mesh'
): THREE.BufferGeometry {
  if (!raw || typeof raw.positions !== 'string' || typeof raw.indices !== 'string') {
    throw new ModelCompatibilityError(
      `Unsupported or malformed geometry payload for '${partLabel}'.`
    );
  }

  let positions: Float32Array;
  let indices: Uint32Array;
  try {
    positions = decodeFloat32(raw.positions);
    indices = decodeUint32(raw.indices);
  } catch {
    throw new ModelCompatibilityError(
      `Failed to decode binary geometry buffers for '${partLabel}'.`
    );
  }

  if (positions.length === 0 || positions.length % 3 !== 0) {
    throw new ModelCompatibilityError(
      `Invalid vertex position buffer for '${partLabel}'.`
    );
  }
  if (indices.length === 0 || indices.length % 3 !== 0) {
    throw new ModelCompatibilityError(
      `Invalid triangle index buffer for '${partLabel}'.`
    );
  }

  const vertCount = positions.length / 3;
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] >= vertCount) {
      throw new ModelCompatibilityError(
        `Index out of bounds in geometry buffer for '${partLabel}'.`
      );
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (typeof raw.uvs === 'string' && raw.uvs.length > 0) {
    const uvs = decodeFloat32(raw.uvs);
    if (uvs.length === vertCount * 2) {
      geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    }
  }
  if (typeof raw.normals === 'string' && raw.normals.length > 0) {
    const normals = decodeFloat32(raw.normals);
    if (normals.length === positions.length) {
      geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    }
  }
  if (typeof raw.colors === 'string' && raw.colors.length > 0) {
    const colors = decodeFloat32(raw.colors);
    if (colors.length === positions.length) {
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    }
  }
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  if (!geo.getAttribute('normal')) {
    geo.computeVertexNormals();
  }
  if (isVec3Tuple(raw.bboxMin) && isVec3Tuple(raw.bboxMax)) {
    geo.boundingBox = new THREE.Box3(
      new THREE.Vector3(...raw.bboxMin),
      new THREE.Vector3(...raw.bboxMax)
    );
  } else {
    geo.computeBoundingBox();
  }
  geo.computeBoundingSphere();
  return geo;
}

const HUMAN_HEAD_PART_CONFIG: Record<
  string,
  { materialRef: string; visibilityKey?: PartVisibilityKey; wireframeOverlay: boolean }
> = {
  bust: { materialRef: 'Skin_Sculpt', wireframeOverlay: true },
  leftEar: { materialRef: 'Skin_Sculpt', visibilityKey: 'showEars', wireframeOverlay: true },
  rightEar: { materialRef: 'Skin_Sculpt', visibilityKey: 'showEars', wireframeOverlay: true },
  leftBrow: { materialRef: 'Hair_Sculpt', visibilityKey: 'showBrows', wireframeOverlay: false },
  rightBrow: { materialRef: 'Hair_Sculpt', visibilityKey: 'showBrows', wireframeOverlay: false },
  leftLash: { materialRef: 'Hair_Sculpt', visibilityKey: 'showLashes', wireframeOverlay: false },
  rightLash: { materialRef: 'Hair_Sculpt', visibilityKey: 'showLashes', wireframeOverlay: false },
};

function resolveComponentMaterialRef(
  componentId: string,
  meshKey: string,
  metadata: Record<string, unknown>
): string {
  const matMap = metadata.materials;
  if (matMap && typeof matMap === 'object' && !Array.isArray(matMap)) {
    const mapped = (matMap as Record<string, unknown>)[meshKey];
    if (typeof mapped === 'string' && mapped.trim().length > 0) {
      return mapped.trim();
    }
  }
  if (typeof metadata.material === 'string' && metadata.material.trim().length > 0) {
    return metadata.material.trim();
  }
  if (componentId === 'head' && HUMAN_HEAD_PART_CONFIG[meshKey]) {
    return HUMAN_HEAD_PART_CONFIG[meshKey].materialRef;
  }
  if (componentId === 'body') {
    return 'Skin_Sculpt';
  }
  return 'default';
}

function resolveComponentTransform(
  meshKey: string,
  metadata: Record<string, unknown>
): MeshTransform | undefined {
  const transformMap = metadata.transforms;
  if (transformMap && typeof transformMap === 'object' && !Array.isArray(transformMap)) {
    const specific = parseMeshTransform((transformMap as Record<string, unknown>)[meshKey]);
    if (specific) return specific;
  }
  return parseMeshTransform(metadata.transform);
}

/**
 * Decodes a backend generation response into a model-independent component &
 * part representation while preserving backwards compatibility with the human
 * head/body layout.
 */
export function decodeGeneratedModelResponse(
  raw: RawGenerateModelResponse,
  fallbackModelId = 'human'
): DecodedModelMesh {
  const allocatedGeometries: THREE.BufferGeometry[] = [];
  const disposeAll = () => {
    for (const geo of allocatedGeometries) {
      geo.dispose();
    }
    allocatedGeometries.length = 0;
  };

  try {
    const modelId = raw.modelId || fallbackModelId;
    const rawComponents: Record<string, RawComponentPayload> = {};

    if (raw.components && typeof raw.components === 'object' && Object.keys(raw.components).length > 0) {
      for (const [cid, comp] of Object.entries(raw.components)) {
        rawComponents[cid] = comp;
      }
    } else {
      // Legacy top-level head/body compatibility adapter
      if (raw.head) {
        rawComponents.head = {
          meshes: {
            bust: raw.head.bust,
            leftEar: raw.head.leftEar,
            rightEar: raw.head.rightEar,
            leftBrow: raw.head.leftBrow,
            rightBrow: raw.head.rightBrow,
            leftLash: raw.head.leftLash,
            rightLash: raw.head.rightLash,
          },
          metadata: {
            leftEye: raw.head.leftEye,
            rightEye: raw.head.rightEye,
            bustBottomY: raw.head.bustBottomY,
          },
          vertexCount: raw.vertexCount,
          triangleCount: raw.triangleCount,
        };
      }
      if (raw.body) {
        rawComponents.body = {
          meshes: {
            torso: raw.body.torso,
            leftArm: raw.body.leftArm,
            rightArm: raw.body.rightArm,
            leftLeg: raw.body.leftLeg,
            rightLeg: raw.body.rightLeg,
          },
          metadata: {
            soleY: raw.body.soleY,
            topY: raw.body.topY,
          },
          vertexCount: 0,
          triangleCount: 0,
        };
      }
    }

    const components: Record<string, DecodedComponentGeometry> = {};
    const parts: DecodedComponentMeshPart[] = [];

    for (const [cid, comp] of Object.entries(rawComponents)) {
      if (!comp || typeof comp !== 'object' || !comp.meshes || typeof comp.meshes !== 'object') {
        throw new ModelCompatibilityError(
          `Component '${cid}' in model '${modelId}' has an unsupported mesh container.`
        );
      }
      const metadata: Record<string, unknown> =
        comp.metadata && typeof comp.metadata === 'object' ? { ...comp.metadata } : {};
      const meshes: Record<string, THREE.BufferGeometry> = {};
      const compParts: DecodedComponentMeshPart[] = [];

      for (const [meshKey, meshPayload] of Object.entries(comp.meshes)) {
        const partId = `${cid}.${meshKey}`;
        const geo = buildBufferGeometry(meshPayload, partId);
        allocatedGeometries.push(geo);
        meshes[meshKey] = geo;

        const headCfg = cid === 'head' ? HUMAN_HEAD_PART_CONFIG[meshKey] : undefined;
        const visibilityKey: PartVisibilityKey | undefined =
          headCfg?.visibilityKey ?? (cid === 'body' ? 'showBody' : undefined);
        const wireframeOverlay = headCfg ? headCfg.wireframeOverlay : true;

        const part: DecodedComponentMeshPart = {
          id: partId,
          componentId: cid,
          meshKey,
          name: `${cid}_${meshKey}`,
          geometry: geo,
          transform: resolveComponentTransform(meshKey, metadata),
          materialRef: resolveComponentMaterialRef(cid, meshKey, metadata),
          visibilityKey,
          wireframeOverlay,
          metadata,
        };
        compParts.push(part);
        parts.push(part);
      }

      // Human eye sphere primitives declared in head metadata
      if (cid === 'head') {
        const leftEye = metadata.leftEye as RawEyeTransform | undefined;
        const rightEye = metadata.rightEye as RawEyeTransform | undefined;
        if (leftEye && isVec3Tuple(leftEye.position) && typeof leftEye.radius === 'number') {
          const part: DecodedComponentMeshPart = {
            id: 'head.leftEye',
            componentId: 'head',
            meshKey: 'leftEye',
            name: 'Eye_Left',
            geometry: null,
            primitive: { kind: 'sphere', radius: leftEye.radius },
            transform: {
              position: [leftEye.position[0], leftEye.position[1], leftEye.position[2]],
              rotation: [0, 0.035, 0],
              scale: leftEye.radius,
            },
            materialRef: 'Eye_Surface',
            visibilityKey: 'showEyes',
            wireframeOverlay: false,
            metadata,
          };
          compParts.push(part);
          parts.push(part);
        }
        if (rightEye && isVec3Tuple(rightEye.position) && typeof rightEye.radius === 'number') {
          const part: DecodedComponentMeshPart = {
            id: 'head.rightEye',
            componentId: 'head',
            meshKey: 'rightEye',
            name: 'Eye_Right',
            geometry: null,
            primitive: { kind: 'sphere', radius: rightEye.radius },
            transform: {
              position: [rightEye.position[0], rightEye.position[1], rightEye.position[2]],
              rotation: [0, -0.035, 0],
              scale: rightEye.radius,
            },
            materialRef: 'Eye_Surface',
            visibilityKey: 'showEyes',
            wireframeOverlay: false,
            metadata,
          };
          compParts.push(part);
          parts.push(part);
        }
      }

      // Optional declarative primitives for future/custom model components
      if (Array.isArray(metadata.primitives)) {
        for (const rawPrim of metadata.primitives) {
          if (!rawPrim || typeof rawPrim !== 'object') continue;
          const prim = rawPrim as Record<string, unknown>;
          if (prim.kind !== 'sphere') {
            throw new ModelCompatibilityError(
              `Component '${cid}' declares unsupported primitive geometry '${String(prim.kind)}'.`
            );
          }
          const radius = typeof prim.radius === 'number' && Number.isFinite(prim.radius) ? prim.radius : 0.05;
          const key = typeof prim.id === 'string' && prim.id ? prim.id : `primitive_${compParts.length}`;
          const part: DecodedComponentMeshPart = {
            id: `${cid}.${key}`,
            componentId: cid,
            meshKey: key,
            name: `${cid}_${key}`,
            geometry: null,
            primitive: { kind: 'sphere', radius },
            transform: parseMeshTransform(prim.transform) ?? {
              position: isVec3Tuple(prim.position) ? prim.position : [0, 0, 0],
              scale: radius,
            },
            materialRef:
              typeof prim.material === 'string' && prim.material.trim()
                ? prim.material.trim()
                : resolveComponentMaterialRef(cid, key, metadata),
            wireframeOverlay: false,
            metadata: { ...metadata, ...prim },
          };
          compParts.push(part);
          parts.push(part);
        }
      }

      components[cid] = {
        componentId: cid,
        meshes,
        parts: compParts,
        attachments:
          comp.attachments && typeof comp.attachments === 'object' ? { ...comp.attachments } : {},
        metadata,
        vertexCount: comp.vertexCount ?? 0,
        triangleCount: comp.triangleCount ?? 0,
      };
    }

    if (parts.length === 0) {
      throw new ModelCompatibilityError(
        `Model '${modelId}' produced no renderable geometry components.`
      );
    }

    // Populate backwards-compatible head/body views when present
    let decodedHead: DecodedCharacterMesh['head'] | undefined;
    const headComp = components.head;
    if (
      headComp &&
      headComp.meshes.bust &&
      headComp.meshes.leftEar &&
      headComp.meshes.rightEar &&
      headComp.meshes.leftBrow &&
      headComp.meshes.rightBrow &&
      headComp.meshes.leftLash &&
      headComp.meshes.rightLash &&
      headComp.metadata.leftEye &&
      headComp.metadata.rightEye
    ) {
      const leftEye = headComp.metadata.leftEye as RawEyeTransform;
      const rightEye = headComp.metadata.rightEye as RawEyeTransform;
      decodedHead = {
        bust: headComp.meshes.bust,
        leftEar: headComp.meshes.leftEar,
        rightEar: headComp.meshes.rightEar,
        leftBrow: headComp.meshes.leftBrow,
        rightBrow: headComp.meshes.rightBrow,
        leftLash: headComp.meshes.leftLash,
        rightLash: headComp.meshes.rightLash,
        leftEye: {
          position: new THREE.Vector3(...leftEye.position),
          radius: leftEye.radius,
        },
        rightEye: {
          position: new THREE.Vector3(...rightEye.position),
          radius: rightEye.radius,
        },
        bustBottomY:
          typeof headComp.metadata.bustBottomY === 'number'
            ? headComp.metadata.bustBottomY
            : raw.groundY,
      };
    }

    let decodedBody: DecodedCharacterMesh['body'] | undefined;
    const bodyComp = components.body;
    if (
      bodyComp &&
      bodyComp.meshes.torso &&
      bodyComp.meshes.leftArm &&
      bodyComp.meshes.rightArm &&
      bodyComp.meshes.leftLeg &&
      bodyComp.meshes.rightLeg
    ) {
      decodedBody = {
        torso: bodyComp.meshes.torso,
        leftArm: bodyComp.meshes.leftArm,
        rightArm: bodyComp.meshes.rightArm,
        leftLeg: bodyComp.meshes.leftLeg,
        rightLeg: bodyComp.meshes.rightLeg,
        soleY:
          typeof bodyComp.metadata.soleY === 'number' ? bodyComp.metadata.soleY : raw.groundY,
        topY: typeof bodyComp.metadata.topY === 'number' ? bodyComp.metadata.topY : 0,
      };
    }

    return {
      modelId,
      modelVersion: raw.modelVersion,
      resolution: raw.resolution,
      includeBody: Boolean(raw.includeBody ?? Boolean(components.body)),
      vertexCount: raw.vertexCount,
      triangleCount: raw.triangleCount,
      groundY: raw.groundY,
      generationMs: raw.generationMs,
      components,
      parts,
      cacheHits: raw.cacheHits,
      cacheMisses: raw.cacheMisses,
      head: decodedHead,
      body: decodedBody,
      dispose: disposeAll,
    };
  } catch (err) {
    disposeAll();
    throw err;
  }
}

export async function generateModelMesh(
  request: ModelGenerationRequest,
  signal?: AbortSignal
): Promise<DecodedModelMesh> {
  if (!request.modelId) {
    throw new Error('Model ID is required for mesh generation.');
  }
  const payload: Record<string, unknown> = {
    resolution: request.resolution,
    values: request.values,
  };
  if (Array.isArray(request.components) && request.components.length > 0) {
    payload.components = request.components;
  }
  if (typeof request.includeBody === 'boolean') {
    payload.includeBody = request.includeBody;
  }
  if (request.face) {
    payload.face = request.face;
  }
  if (request.body) {
    payload.body = request.body;
  }
  if (typeof request.lipColor === 'string') {
    payload.lipColor = request.lipColor;
  }
  if (typeof request.lipIntensity === 'number') {
    payload.lipIntensity = request.lipIntensity;
  }
  if (typeof request.skinTone === 'string') {
    payload.skinTone = request.skinTone;
  }

  const data = await apiRequest<RawGenerateModelResponse>(
    `/api/models/${encodeURIComponent(request.modelId)}/generate`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }
  );
  return decodeGeneratedModelResponse(data, request.modelId);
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
  const data = await apiRequest<RawGenerateModelResponse>(
    `/api/models/${encodeURIComponent(modelId)}/generate`,
    {
      method: 'POST',
      body: JSON.stringify(params),
      signal,
    }
  );

  const decoded = decodeGeneratedModelResponse(data, modelId);
  if (!decoded.head) {
    decoded.dispose();
    throw new ModelCompatibilityError(
      `Model '${modelId}' did not return a legacy head component.`
    );
  }
  return {
    vertexCount: decoded.vertexCount,
    triangleCount: decoded.triangleCount,
    groundY: decoded.groundY,
    generationMs: decoded.generationMs,
    head: decoded.head,
    body: decoded.body,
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

export interface ModelExportStatsRequest {
  modelId?: string;
  resolution: MeshResolution;
  components?: string[];
  values?: Record<string, ModelParameterValue>;
  includeBody?: boolean;
  includeEars?: boolean;
  includeEyes?: boolean;
  includeBrows?: boolean;
  includeLashes?: boolean;
}

export async function estimateExportOnBackend(
  params: ModelExportStatsRequest,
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

export interface ModelExportObjRequest {
  modelId?: string;
  face?: FaceParams;
  body?: BodyParams;
  values?: Record<string, ModelParameterValue>;
  resolution: MeshResolution;
  components?: string[];
  includeBody?: boolean;
  includeEars?: boolean;
  includeEyes?: boolean;
  includeBrows?: boolean;
  includeLashes?: boolean;
  includeMtl: boolean;
  filename: string;
}

export async function exportObjOnBackend(
  params: ModelExportObjRequest,
  signal?: AbortSignal
): Promise<ObjExportResponse> {
  const modelId = params.modelId || 'human';
  return apiRequest<ObjExportResponse>(
    `/api/models/${encodeURIComponent(modelId)}/export/obj`,
    {
      method: 'POST',
      body: JSON.stringify(params),
      signal,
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
