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
  deprecated?: boolean;
  replacementParameter?: string | null;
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
  recoveryCode?: string;
  guidance?: string[];
  availableSnapshots?: string[];
  orphanedStaging?: string[];
}

export type DraftValidationStatus =
  | 'valid'
  | 'valid_with_warnings'
  | 'invalid'
  | 'validation_failed';

export interface DraftValidationDiagnostic {
  severity: 'error' | 'warning' | 'info';
  code: string;
  category: string;
  message: string;
  path?: string;
  componentId?: string;
  meshName?: string;
  details?: Record<string, unknown>;
}

export interface DraftValidationReadiness {
  readyToSave: boolean;
  saveStatus: 'ready' | 'ready_with_warnings' | 'blocked';
  publishingEvaluated: false;
  publishingNote: string;
}

export interface DraftValidationRecoveryInfo {
  corrupted: boolean;
  code: string;
  autoRepaired: boolean;
  availableSnapshots: string[];
  orphanedStaging: string[];
  guidance: string[];
}

export interface DraftValidationReport {
  modelId: string;
  draftId: string | null;
  origin: string | null;
  modelStatus: string | null;
  modelRevision: string | null;
  geometryConfigRevision: string | null;
  status: DraftValidationStatus;
  valid: boolean;
  readiness: DraftValidationReadiness;
  diagnostics: DraftValidationDiagnostic[];
  errors: DraftValidationDiagnostic[];
  warnings: DraftValidationDiagnostic[];
  info: DraftValidationDiagnostic[];
  stages: Record<string, string>;
  summary: {
    errorCount: number;
    warningCount: number;
    infoCount: number;
    resolution?: string;
    componentCount?: number;
    meshCount?: number;
    vertexCount?: number;
    triangleCount?: number;
  };
  recovery?: DraftValidationRecoveryInfo;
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
  geometryConfigRevision?: string | null;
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

export interface ConfigurationFieldSchema {
  key: string;
  path: string;
  stationIndex?: number | null;
  label: string;
  description?: string;
  type: 'float' | 'integer' | 'expression' | 'symbol' | 'structure' | string;
  min?: number;
  max?: number;
  step?: number;
  strictlyPositive?: boolean;
  unit?: string | null;
  default?: number | string | boolean | null;
  value?: number | string | boolean | null;
  effect: 'geometry' | 'appearance' | 'structural' | 'metadata' | string;
  editable: boolean;
  readOnlyReason?: string;
  requiredOutput?: boolean;
  referencedParameters?: string[];
  referencedMetrics?: string[];
}

export interface ConfigurationProfileStationMeta {
  index: number;
  s: number | null;
  label: string;
  readOnlyIdentifiers?: Record<string, number | string | boolean | null>;
}

export interface ConfigurationMonotonicSequence {
  keys: string[];
  strictMin?: number | null;
  maxInclusive?: number | null;
}

export interface ConfigurationExpressionConstraints {
  maxExpressionLength?: number;
  maxAstNodes?: number;
  maxAstDepth?: number;
  maxDependencyDepth?: number;
  maxExponentAbs?: number;
}

export interface ConfigurationSectionSchema {
  id: string;
  targetFile: string;
  sectionKey: string;
  profilePath?: string;
  kind?: 'numeric' | 'expressions' | 'profile' | string;
  label: string;
  description?: string;
  effect: 'geometry' | 'appearance' | 'structural' | 'metadata' | string;
  editable: boolean;
  readOnlyReason?: string;
  allowAddRemoveKeys?: boolean;
  stationCount?: number | null;
  stationCountLocked?: boolean;
  stations?: ConfigurationProfileStationMeta[];
  monotonicSequences?: ConfigurationMonotonicSequence[];
  allowedFunctions?: string[];
  allowedInputParameters?: string[];
  constraints?: ConfigurationExpressionConstraints;
  fields: ConfigurationFieldSchema[];
}

export interface ModelConfigurationSchema {
  schemaVersion: string;
  family: string;
  modelId: string;
  editable: boolean;
  unknownFieldsPolicy?: string;
  sections: ConfigurationSectionSchema[];
}

export interface ModelDetail extends ModelSummary {
  categories: CategorySchema[];
  parameters: ParameterSchema[];
  components: ComponentDescriptorSchema[];
  materials: ModelMaterialsSchema;
  presets: ModelPresetDTO[];
  configurationSchema?: ModelConfigurationSchema;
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
  geometryConfigRevision?: string | null;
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

export interface ParameterDependencyReason {
  code: string;
  category: string;
  message: string;
  count: number;
}

export interface ParameterDependencyIncompleteSource {
  code: string;
  source: string;
  message: string;
}

export interface ParameterDependencySafety {
  potentiallySafeToDelete: boolean;
  deletable?: boolean;
  safetyStatus: 'potentially_safe' | 'caution' | 'blocked';
  blockingReasons: ParameterDependencyReason[];
  warnings: ParameterDependencyReason[];
}

export interface ParameterDependencyReport {
  readOnlyAnalysis: boolean;
  analysisComplete?: boolean;
  analyzedSources?: string[];
  incompleteSources?: ParameterDependencyIncompleteSource[];
  model: {
    modelId: string;
    modelVersion: string;
    origin: string;
    status: ModelStatus;
    isDraft: boolean;
    plugin: string;
    manifestRevision?: string | null;
    modelRevision?: string | null;
  };
  parameter: {
    id: string;
    label: string;
    type: ParameterSchema['type'];
    scope: ParameterSchema['scope'];
    group: string;
    category: string;
    component?: string | null;
    order: number;
    affectsComponents: string[];
  };
  bindingStatus: 'bound' | 'unbound';
  referencingDefinitions: Array<Record<string, unknown>>;
  referencingExpressions: Array<Record<string, unknown>>;
  visibilityDependencies: Array<Record<string, unknown>>;
  presetReferences: Array<Record<string, unknown>>;
  componentDependencies: Array<Record<string, unknown>>;
  bindingReferences?: Array<Record<string, unknown>>;
  replacementReferences?: Array<Record<string, unknown>>;
  counts: {
    referencingDefinitions: number;
    parameterDependencies: number;
    migrationReferences: number;
    replacementReferences?: number;
    referencingExpressions: number;
    directExpressions: number;
    transitiveExpressions: number;
    visibilityDependencies: number;
    presetReferences: number;
    builtInPresets: number;
    userPresets: number;
    otherModelPresetsIgnored?: number;
    componentDependencies: number;
    bindingReferences?: number;
    incompleteSources?: number;
    totalReferences: number;
    blockingReasons: number;
    warnings: number;
  };
  deletionSafety: ParameterDependencySafety;
}

export interface UpdateDraftParameterLifecycleChanges {
  deprecated?: boolean;
  replacementParameter?: string | null;
}

export interface UpdateDraftParameterLifecycleRequest {
  expectedModelRevision: string;
  changes: UpdateDraftParameterLifecycleChanges;
}

export interface UpdateDraftParameterLifecycleResponse {
  draftId?: string | null;
  modelId: string;
  modelVersion: string;
  parameterId: string;
  deprecated: boolean;
  replacementParameter: string | null;
  noOp?: boolean;
  revision?: string | null;
  manifestRevision?: string | null;
  modelRevision: string;
  updatedAt?: string | null;
  parameter: ParameterSchema;
  model: ModelDetail;
}

export interface DeleteDraftParameterRequest {
  expectedModelRevision: string;
}

export interface DeleteDraftParameterResponse {
  draftId?: string | null;
  modelId: string;
  modelVersion: string;
  parameterId: string;
  deleted: true;
  revision?: string | null;
  manifestRevision?: string | null;
  modelRevision: string;
  updatedAt?: string | null;
  model: ModelDetail;
}

export interface DraftParameterApiErrorOptions extends DraftMetadataApiErrorOptions {
  currentParameter?: ParameterSchema;
  parameterId?: string;
  safetyStatus?: string;
  blockingReasons?: ParameterDependencyReason[];
  warnings?: ParameterDependencyReason[];
  incompleteSources?: ParameterDependencyIncompleteSource[];
  dependencyReport?: ParameterDependencyReport;
}

export class DraftParameterApiError extends DraftMetadataApiError {
  currentParameter?: ParameterSchema;
  parameterId?: string;
  safetyStatus?: string;
  blockingReasons?: ParameterDependencyReason[];
  warnings?: ParameterDependencyReason[];
  incompleteSources?: ParameterDependencyIncompleteSource[];
  dependencyReport?: ParameterDependencyReport;

  constructor(
    message: string,
    status: number,
    options?: DraftParameterApiErrorOptions
  ) {
    super(message, status, options);
    this.name = 'DraftParameterApiError';
    this.currentParameter = options?.currentParameter;
    this.parameterId = options?.parameterId;
    this.safetyStatus = options?.safetyStatus;
    this.blockingReasons = options?.blockingReasons;
    this.warnings = options?.warnings;
    this.incompleteSources = options?.incompleteSources;
    this.dependencyReport = options?.dependencyReport;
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
  filter?: ModelCatalogFilter,
  signal?: AbortSignal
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
    signal,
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

export async function fetchModelDetail(
  modelId = 'human',
  signal?: AbortSignal
): Promise<ModelDetail> {
  return apiRequest<ModelDetail>(`/api/models/${encodeURIComponent(modelId)}`, {
    method: 'GET',
    signal,
  });
}

export async function validateModelDraft(
  modelId: string,
  options?: { includeGeometry?: boolean; signal?: AbortSignal }
): Promise<DraftValidationReport> {
  const includeGeom = options?.includeGeometry ?? true;
  const qs = includeGeom ? '' : '?includeGeometry=false';
  return apiRequest<DraftValidationReport>(
    `/api/models/${encodeURIComponent(modelId)}/validate${qs}`,
    {
      method: 'GET',
      signal: options?.signal,
    }
  );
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

export async function fetchParameterDependencies(
  modelId: string,
  parameterId: string,
  signal?: AbortSignal
): Promise<ParameterDependencyReport> {
  return apiRequest<ParameterDependencyReport>(
    `/api/models/${encodeURIComponent(modelId)}/parameters/${encodeURIComponent(parameterId)}/dependencies`,
    {
      method: 'GET',
      signal,
    }
  );
}

export async function deleteDraftParameter(
  modelId: string,
  parameterId: string,
  payload: DeleteDraftParameterRequest
): Promise<DeleteDraftParameterResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/parameters/${encodeURIComponent(parameterId)}`,
    {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }
  );

  if (!res.ok) {
    let message = `Failed to delete parameter definition (${res.status})`;
    let fieldErrors: Record<string, string> | undefined;
    let code: string | undefined;
    let respParamId: string | undefined;
    let currentRevision: string | undefined;
    let currentManifestRevision: string | undefined;
    let currentModelRevision: string | undefined;
    let currentMetadata: ModelSummary | undefined;
    let currentParameter: ParameterSchema | undefined;
    let safetyStatus: string | undefined;
    let blockingReasons: ParameterDependencyReason[] | undefined;
    let warnings: ParameterDependencyReason[] | undefined;
    let incompleteSources: ParameterDependencyIncompleteSource[] | undefined;
    let dependencyReport: ParameterDependencyReport | undefined;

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
        respParamId = data.parameterId;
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
      if (data && typeof data.safetyStatus === 'string') {
        safetyStatus = data.safetyStatus;
      }
      if (data && Array.isArray(data.blockingReasons)) {
        blockingReasons = data.blockingReasons as ParameterDependencyReason[];
      }
      if (data && Array.isArray(data.warnings)) {
        warnings = data.warnings as ParameterDependencyReason[];
      }
      if (data && Array.isArray(data.incompleteSources)) {
        incompleteSources = data.incompleteSources as ParameterDependencyIncompleteSource[];
      }
      if (data && data.dependencyReport && typeof data.dependencyReport === 'object') {
        dependencyReport = data.dependencyReport as ParameterDependencyReport;
      }
    } catch {
      // ignore non-json error body
    }

    throw new DraftParameterApiError(message, res.status, {
      fieldErrors,
      code,
      parameterId: respParamId,
      currentRevision,
      currentManifestRevision,
      currentModelRevision,
      currentMetadata,
      currentParameter,
      safetyStatus,
      blockingReasons,
      warnings,
      incompleteSources,
      dependencyReport,
    });
  }

  return (await res.json()) as DeleteDraftParameterResponse;
}

export async function updateDraftParameterLifecycle(
  modelId: string,
  parameterId: string,
  payload: UpdateDraftParameterLifecycleRequest
): Promise<UpdateDraftParameterLifecycleResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/parameters/${encodeURIComponent(parameterId)}/lifecycle`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }
  );

  if (!res.ok) {
    let message = `Failed to update parameter lifecycle (${res.status})`;
    let fieldErrors: Record<string, string> | undefined;
    let code: string | undefined;
    let respParamId: string | undefined;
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
        respParamId = data.parameterId;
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
      parameterId: respParamId,
      currentRevision,
      currentManifestRevision,
      currentModelRevision,
      currentMetadata,
      currentParameter,
    });
  }

  return (await res.json()) as UpdateDraftParameterLifecycleResponse;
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
  geometryConfigRevision?: string | null;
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

export interface ConfigurationValidationIssue {
  severity: 'error' | 'warning' | 'info' | string;
  code: string;
  message: string;
  path?: string;
  componentId?: string;
  meshName?: string;
  details?: Record<string, unknown>;
}

export interface GeometryValidationSummary {
  resolution?: string;
  componentCount: number;
  meshCount: number;
  vertexCount: number;
  triangleCount: number;
  groundY?: number;
  errorCount: number;
  warningCount: number;
  infoCount: number;
}

export interface GeometryValidationReport {
  valid: boolean;
  errors: ConfigurationValidationIssue[];
  warnings: ConfigurationValidationIssue[];
  info: ConfigurationValidationIssue[];
  summary: GeometryValidationSummary;
}

export interface ConfigurationPreviewRequest {
  expectedModelRevision: string;
  changes: Record<string, Record<string, unknown>>;
  requestSeq?: number | string | null;
  components?: string[];
  includeBody?: boolean;
}

export interface UpdateDraftConfigurationRequest {
  expectedModelRevision: string;
  changes: Record<string, Record<string, unknown>>;
}

export interface UpdateDraftConfigurationResponse {
  draftId?: string | null;
  modelId: string;
  modelVersion?: string;
  revision?: string | null;
  manifestRevision?: string | null;
  modelRevision: string;
  geometryConfigRevision: string;
  updatedAt?: string | null;
  noOp?: boolean;
  validation?: GeometryValidationReport | null;
  model: ModelDetail;
}

export interface RawConfigurationPreviewResponse {
  readOnlyPreview: true;
  modelId: string;
  draftId?: string | null;
  expectedModelRevision: string;
  modelRevision: string;
  baseGeometryConfigRevision: string;
  candidateGeometryConfigRevision: string;
  requestSeq?: number | string | null;
  valid: boolean;
  validation: GeometryValidationReport;
  preview: RawGenerateModelResponse | null;
}

export interface DecodedConfigurationPreviewResult {
  readOnlyPreview: true;
  modelId: string;
  draftId: string | null;
  expectedModelRevision: string;
  modelRevision: string;
  baseGeometryConfigRevision: string;
  candidateGeometryConfigRevision: string;
  requestSeq: number | string | null;
  valid: true;
  validation: GeometryValidationReport;
  mesh: DecodedModelMesh;
}

export interface ConfigurationPreviewApiErrorOptions extends DraftMetadataApiErrorOptions {
  currentGeometryConfigRevision?: string;
  currentConfigurationSchema?: ModelConfigurationSchema;
  validation?: GeometryValidationReport;
  requestSeq?: number | string | null;
  baseGeometryConfigRevision?: string;
  candidateGeometryConfigRevision?: string;
}

export class ConfigurationPreviewApiError extends DraftMetadataApiError {
  currentGeometryConfigRevision?: string;
  currentConfigurationSchema?: ModelConfigurationSchema;
  validation?: GeometryValidationReport;
  requestSeq?: number | string | null;
  baseGeometryConfigRevision?: string;
  candidateGeometryConfigRevision?: string;

  constructor(
    message: string,
    status: number,
    options?: ConfigurationPreviewApiErrorOptions
  ) {
    super(message, status, options);
    this.name = 'ConfigurationPreviewApiError';
    this.currentGeometryConfigRevision = options?.currentGeometryConfigRevision;
    this.currentConfigurationSchema = options?.currentConfigurationSchema;
    this.validation = options?.validation;
    this.requestSeq = options?.requestSeq;
    this.baseGeometryConfigRevision = options?.baseGeometryConfigRevision;
    this.candidateGeometryConfigRevision = options?.candidateGeometryConfigRevision;
  }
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

export async function previewDraftConfiguration(
  modelId: string,
  payload: ConfigurationPreviewRequest,
  signal?: AbortSignal
): Promise<DecodedConfigurationPreviewResult> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/configuration/preview`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal,
    }
  );

  if (!res.ok) {
    let message = `Failed to preview configuration (${res.status})`;
    let fieldErrors: Record<string, string> | undefined;
    let code: string | undefined;
    let currentRevision: string | undefined;
    let currentManifestRevision: string | undefined;
    let currentModelRevision: string | undefined;
    let currentGeometryConfigRevision: string | undefined;
    let currentConfigurationSchema: ModelConfigurationSchema | undefined;
    let currentMetadata: ModelSummary | undefined;
    let validation: GeometryValidationReport | undefined;
    let requestSeq: number | string | null | undefined = payload.requestSeq;
    let baseGeometryConfigRevision: string | undefined;
    let candidateGeometryConfigRevision: string | undefined;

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
      if (data && typeof data.currentGeometryConfigRevision === 'string') {
        currentGeometryConfigRevision = data.currentGeometryConfigRevision;
      }
      if (
        data &&
        data.currentConfigurationSchema &&
        typeof data.currentConfigurationSchema === 'object'
      ) {
        currentConfigurationSchema =
          data.currentConfigurationSchema as ModelConfigurationSchema;
      }
      if (data && data.currentMetadata && typeof data.currentMetadata === 'object') {
        currentMetadata = data.currentMetadata as ModelSummary;
      }
      if (data && data.validation && typeof data.validation === 'object') {
        validation = data.validation as GeometryValidationReport;
      }
      if (data && 'requestSeq' in data) {
        requestSeq = data.requestSeq as number | string | null;
      }
      if (data && typeof data.baseGeometryConfigRevision === 'string') {
        baseGeometryConfigRevision = data.baseGeometryConfigRevision;
      }
      if (data && typeof data.candidateGeometryConfigRevision === 'string') {
        candidateGeometryConfigRevision = data.candidateGeometryConfigRevision;
      }
    } catch {
      // ignore non-json error body
    }

    throw new ConfigurationPreviewApiError(message, res.status, {
      fieldErrors,
      code,
      currentRevision,
      currentManifestRevision,
      currentModelRevision,
      currentGeometryConfigRevision,
      currentConfigurationSchema,
      currentMetadata,
      validation,
      requestSeq,
      baseGeometryConfigRevision,
      candidateGeometryConfigRevision,
    });
  }

  const raw = (await res.json()) as RawConfigurationPreviewResponse;
  if (!raw || !raw.valid || !raw.preview) {
    throw new ConfigurationPreviewApiError(
      'Preview did not return valid geometry.',
      422,
      {
        code: 'geometry_validation_failed',
        validation: raw?.validation,
        requestSeq: raw?.requestSeq ?? payload.requestSeq,
        baseGeometryConfigRevision: raw?.baseGeometryConfigRevision,
        candidateGeometryConfigRevision: raw?.candidateGeometryConfigRevision,
      }
    );
  }

  const mesh = decodeGeneratedModelResponse(raw.preview, modelId);
  return {
    readOnlyPreview: true,
    modelId: raw.modelId,
    draftId: raw.draftId ?? null,
    expectedModelRevision: raw.expectedModelRevision,
    modelRevision: raw.modelRevision,
    baseGeometryConfigRevision: raw.baseGeometryConfigRevision,
    candidateGeometryConfigRevision: raw.candidateGeometryConfigRevision,
    requestSeq: raw.requestSeq ?? null,
    valid: true,
    validation: raw.validation,
    mesh,
  };
}

export async function updateDraftConfiguration(
  modelId: string,
  payload: UpdateDraftConfigurationRequest
): Promise<UpdateDraftConfigurationResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/configuration`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }
  );

  if (!res.ok) {
    let message = `Failed to save configuration (${res.status})`;
    let fieldErrors: Record<string, string> | undefined;
    let code: string | undefined;
    let currentRevision: string | undefined;
    let currentManifestRevision: string | undefined;
    let currentModelRevision: string | undefined;
    let currentGeometryConfigRevision: string | undefined;
    let currentConfigurationSchema: ModelConfigurationSchema | undefined;
    let currentMetadata: ModelSummary | undefined;
    let validation: GeometryValidationReport | undefined;
    let baseGeometryConfigRevision: string | undefined;
    let candidateGeometryConfigRevision: string | undefined;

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
      if (data && typeof data.currentGeometryConfigRevision === 'string') {
        currentGeometryConfigRevision = data.currentGeometryConfigRevision;
      }
      if (
        data &&
        data.currentConfigurationSchema &&
        typeof data.currentConfigurationSchema === 'object'
      ) {
        currentConfigurationSchema =
          data.currentConfigurationSchema as ModelConfigurationSchema;
      }
      if (data && data.currentMetadata && typeof data.currentMetadata === 'object') {
        currentMetadata = data.currentMetadata as ModelSummary;
      }
      if (data && data.validation && typeof data.validation === 'object') {
        validation = data.validation as GeometryValidationReport;
      }
      if (data && typeof data.baseGeometryConfigRevision === 'string') {
        baseGeometryConfigRevision = data.baseGeometryConfigRevision;
      }
      if (data && typeof data.candidateGeometryConfigRevision === 'string') {
        candidateGeometryConfigRevision = data.candidateGeometryConfigRevision;
      }
    } catch {
      // ignore non-json error body
    }

    throw new ConfigurationPreviewApiError(message, res.status, {
      fieldErrors,
      code,
      currentRevision,
      currentManifestRevision,
      currentModelRevision,
      currentGeometryConfigRevision,
      currentConfigurationSchema,
      currentMetadata,
      validation,
      baseGeometryConfigRevision,
      candidateGeometryConfigRevision,
    });
  }

  return (await res.json()) as UpdateDraftConfigurationResponse;
}

// ============================================================================
// ANAT-302B: Binary Mesh Asset Import, Listing, Metadata & Topology Summary API
// ============================================================================

export const MAX_MESH_ASSET_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB raw payload cap

export interface MeshAssetMetadata {
  vertexCount: number;
  texcoordCount: number;
  normalCount: number;
  faceCount: number;
  triangleCount: number;
  quadCount: number;
  ngonCount: number;
  degenerateFaceCount: number;
  duplicateVertexCount: number;
  triangulationPolicy: string;
  bboxMin?: number[];
  bboxMax?: number[];
  objectNames?: string[];
  groupNames?: string[];
  ignoredMaterialReferences?: string[];
  warningCodes?: string[];
}

export interface MeshAssetRecord {
  assetId: string;
  contentSha256: string;
  storagePath: string;
  originalFilename: string;
  format: string;
  byteLength: number;
  importedAt: string;
  validationStatus: string;
  metadataSchemaVersion: string;
  bindingStatus: 'unbound' | string;
  metadata: MeshAssetMetadata;
}

export interface MeshAssetValidationDiagnostic {
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  line?: number;
}

export interface MeshAssetValidationReport {
  valid: boolean;
  errors: MeshAssetValidationDiagnostic[];
  warnings: MeshAssetValidationDiagnostic[];
  info: MeshAssetValidationDiagnostic[];
  summary: {
    errorCount: number;
    warningCount: number;
    infoCount: number;
  };
}

export interface MeshAssetListResponse {
  modelId: string;
  draftId: string | null;
  modelVersion: string;
  modelRevision: string | null;
  geometryConfigRevision: string | null;
  assets: MeshAssetRecord[];
}

export interface MeshAssetDetailResponse {
  modelId: string;
  draftId: string | null;
  modelRevision: string | null;
  integrityVerified: boolean;
  asset: MeshAssetRecord;
  contentBase64?: string;
}

export interface MeshAssetImportResponse {
  draftId: string | null;
  modelId: string;
  modelVersion: string;
  asset: MeshAssetRecord;
  imported: boolean;
  noOp: boolean;
  alreadyImported: boolean;
  revision: string | null;
  manifestRevision: string | null;
  modelRevision: string | null;
  geometryConfigRevision: string | null;
  updatedAt: string | null;
  validation: MeshAssetValidationReport;
}

export interface MeshTopologyDiagnostic {
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
  count?: number;
  elementIds?: string[];
  sampleTruncated?: boolean;
}

export interface MeshTopologySummaryResponse {
  modelId: string;
  draftId: string | null;
  modelRevision: string | null;
  integrityVerified: boolean;
  assetId: string;
  contentSha256: string;
  topologySchemaVersion: string;
  identityScope: string;
  identityContract: {
    vertexPrefix: string;
    edgePrefix: string;
    facePrefix: string;
    indexBase: number;
    stableAcrossModifications: boolean;
    usesGpuBufferIndices: boolean;
  };
  assetSummary?: {
    originalFilename: string;
    format: string;
    byteLength: number;
    bindingStatus: string;
  };
  summaryOnly: boolean;
  includeAdjacency: boolean;
  includeTriangles: boolean;
  counts: {
    vertices: number;
    faces: number;
    edges: number;
    triangles: number;
    quads: number;
    ngons: number;
  };
  metrics: {
    boundaryEdges: number;
    manifoldInteriorEdges: number;
    nonManifoldEdges: number;
    inconsistentWindingEdges: number;
    isolatedVertices: number;
    degeneratePolygons: number;
    degenerateTriangles: number;
    duplicateVertexPositions: number;
    connectedComponents: number;
    surfaceConnectedComponents: number;
    eulerCharacteristic: number;
    eulerApplicable: boolean;
    eulerAssumptions: string;
  };
  diagnostics: MeshTopologyDiagnostic[];
  diagnosticSummary: {
    errorCount: number;
    warningCount: number;
    infoCount: number;
  };
  triangulation: {
    policy: string;
    totalTriangles: number;
    identityNote: string;
    triangles: unknown[];
  };
  pagination: {
    offset: number;
    limit: number;
    maxLimit: number;
    elementKind: string;
    truncated: boolean;
  };
}

export interface ImportMeshAssetRequest {
  file: Blob | ArrayBuffer | Uint8Array;
  filename?: string;
  format?: string;
  expectedModelRevision: string;
}

export interface MeshAssetApiErrorOptions {
  code?: string;
  fieldErrors?: Record<string, string>;
  maxBytes?: number;
  assetId?: string;
  currentRevision?: string;
  currentManifestRevision?: string;
  currentModelRevision?: string;
  currentMetadata?: ModelSummary;
  validation?: MeshAssetValidationReport;
  diagnostics?: Record<string, unknown>;
}

export class MeshAssetApiError extends Error {
  status: number;
  code?: string;
  fieldErrors?: Record<string, string>;
  maxBytes?: number;
  assetId?: string;
  currentRevision?: string;
  currentManifestRevision?: string;
  currentModelRevision?: string;
  currentMetadata?: ModelSummary;
  validation?: MeshAssetValidationReport;
  diagnostics?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    options?: MeshAssetApiErrorOptions
  ) {
    super(message);
    this.name = 'MeshAssetApiError';
    this.status = status;
    this.code = options?.code;
    this.fieldErrors = options?.fieldErrors;
    this.maxBytes = options?.maxBytes;
    this.assetId = options?.assetId;
    this.currentRevision = options?.currentRevision;
    this.currentManifestRevision = options?.currentManifestRevision;
    this.currentModelRevision = options?.currentModelRevision;
    this.currentMetadata = options?.currentMetadata;
    this.validation = options?.validation;
    this.diagnostics = options?.diagnostics;
  }
}

export interface LocalMeshFileValidationResult {
  valid: boolean;
  error?: string;
  code?: string;
}

/**
 * Early client-side UX guard for OBJ mesh selection prior to upload.
 * Backend parsing, format checks, size limits, and filename sanitization remain authoritative.
 */
export function validateLocalMeshAssetFile(file: {
  name?: string;
  size: number;
  type?: string;
}): LocalMeshFileValidationResult {
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      valid: false,
      code: 'empty_asset_payload',
      error: 'Selected file is empty (0 bytes). Choose a valid Wavefront OBJ file.',
    };
  }
  if (file.size > MAX_MESH_ASSET_UPLOAD_BYTES) {
    return {
      valid: false,
      code: 'asset_size_exceeded',
      error: `Selected file (${file.size.toLocaleString()} bytes) exceeds the 10 MiB (${MAX_MESH_ASSET_UPLOAD_BYTES.toLocaleString()} bytes) upload limit.`,
    };
  }
  const name = typeof file.name === 'string' ? file.name.trim() : '';
  if (name && !name.toLowerCase().endsWith('.obj')) {
    return {
      valid: false,
      code: 'unsupported_asset_format',
      error: 'Only Wavefront OBJ (.obj) files are supported.',
    };
  }
  return { valid: true };
}

async function parseMeshAssetErrorResponse(
  res: Response,
  fallbackMessage: string
): Promise<MeshAssetApiError> {
  let message = fallbackMessage;
  let code: string | undefined;
  let fieldErrors: Record<string, string> | undefined;
  let maxBytes: number | undefined;
  let assetId: string | undefined;
  let currentRevision: string | undefined;
  let currentManifestRevision: string | undefined;
  let currentModelRevision: string | undefined;
  let currentMetadata: ModelSummary | undefined;
  let validation: MeshAssetValidationReport | undefined;
  let diagnostics: Record<string, unknown> | undefined;

  try {
    const data = await res.json();
    if (data && typeof data.error === 'string') {
      message = data.error;
    }
    if (data && typeof data.code === 'string') {
      code = data.code;
    }
    if (data && data.fieldErrors && typeof data.fieldErrors === 'object') {
      fieldErrors = data.fieldErrors as Record<string, string>;
    }
    if (data && typeof data.maxBytes === 'number') {
      maxBytes = data.maxBytes;
    }
    if (data && typeof data.assetId === 'string') {
      assetId = data.assetId;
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
    if (data && data.validation && typeof data.validation === 'object') {
      validation = data.validation as MeshAssetValidationReport;
    }
    if (data && data.diagnostics && typeof data.diagnostics === 'object') {
      diagnostics = data.diagnostics as Record<string, unknown>;
    }
  } catch {
    // ignore non-json error body
  }

  return new MeshAssetApiError(message, res.status, {
    code,
    fieldErrors,
    maxBytes,
    assetId,
    currentRevision,
    currentManifestRevision,
    currentModelRevision,
    currentMetadata,
    validation,
    diagnostics,
  });
}

function isHeaderSafeAscii(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return false;
    }
  }
  return true;
}

export async function importDraftMeshAsset(
  modelId: string,
  request: ImportMeshAssetRequest,
  signal?: AbortSignal
): Promise<MeshAssetImportResponse> {
  const rawFile = request.file;
  const byteLength =
    typeof Blob !== 'undefined' && rawFile instanceof Blob
      ? rawFile.size
      : rawFile instanceof Uint8Array
        ? rawFile.byteLength
        : rawFile instanceof ArrayBuffer
          ? rawFile.byteLength
          : 0;

  const resolvedFilename =
    typeof request.filename === 'string' && request.filename.trim()
      ? request.filename.trim()
      : typeof File !== 'undefined' && rawFile instanceof File
        ? rawFile.name
        : undefined;

  const localCheck = validateLocalMeshAssetFile({
    name: resolvedFilename,
    size: byteLength,
  });
  if (!localCheck.valid) {
    const status = localCheck.code === 'asset_size_exceeded' ? 413 : 400;
    throw new MeshAssetApiError(
      localCheck.error || 'Invalid mesh asset file.',
      status,
      {
        code: localCheck.code,
        maxBytes:
          localCheck.code === 'asset_size_exceeded'
            ? MAX_MESH_ASSET_UPLOAD_BYTES
            : undefined,
      }
    );
  }

  const expectedRevision = (request.expectedModelRevision || '').trim();
  if (!expectedRevision) {
    throw new MeshAssetApiError(
      'Missing expectedModelRevision for mesh asset import.',
      400,
      { code: 'invalid_revision' }
    );
  }

  const declaredFormat = (request.format || 'obj').trim().toLowerCase();
  const baseUrl = await getBackendBaseUrl();
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'X-Expected-Model-Revision': expectedRevision,
    'X-Asset-Format': declaredFormat,
  };

  let url = `${baseUrl}/api/models/${encodeURIComponent(modelId)}/assets/import`;
  if (resolvedFilename) {
    if (isHeaderSafeAscii(resolvedFilename)) {
      headers['X-Original-Filename'] = resolvedFilename;
    } else {
      url += `?filename=${encodeURIComponent(resolvedFilename)}`;
    }
  }

  let body: BodyInit;
  if (typeof Blob !== 'undefined' && rawFile instanceof Blob) {
    body = rawFile;
  } else if (rawFile instanceof Uint8Array) {
    body = rawFile.buffer.slice(
      rawFile.byteOffset,
      rawFile.byteOffset + rawFile.byteLength
    ) as ArrayBuffer;
  } else {
    body = rawFile;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body,
    signal,
  });

  if (!res.ok) {
    throw await parseMeshAssetErrorResponse(
      res,
      `Failed to import mesh asset (${res.status})`
    );
  }

  return (await res.json()) as MeshAssetImportResponse;
}

export async function listDraftMeshAssets(
  modelId: string,
  signal?: AbortSignal
): Promise<MeshAssetListResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/assets`,
    {
      method: 'GET',
      signal,
    }
  );
  if (!res.ok) {
    throw await parseMeshAssetErrorResponse(
      res,
      `Failed to list mesh assets (${res.status})`
    );
  }
  return (await res.json()) as MeshAssetListResponse;
}

export async function fetchDraftMeshAssetMetadata(
  modelId: string,
  assetId: string,
  signal?: AbortSignal
): Promise<MeshAssetDetailResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/assets/${encodeURIComponent(assetId)}`,
    {
      method: 'GET',
      signal,
    }
  );
  if (!res.ok) {
    throw await parseMeshAssetErrorResponse(
      res,
      `Failed to load mesh asset metadata (${res.status})`
    );
  }
  return (await res.json()) as MeshAssetDetailResponse;
}

export interface MeshTopologyPageOptions {
  elementKind?: 'all' | 'vertices' | 'edges' | 'faces' | 'triangles';
  offset?: number;
  limit?: number;
  includeAdjacency?: boolean;
  includeTriangles?: boolean;
}

export interface MeshTopologyVertexItem {
  id: string;
  index: number;
  position: [number, number, number];
  isolated: boolean;
  edgeIndices?: number[];
  edgeIds?: string[];
  faceIndices?: number[];
  faceIds?: string[];
}

export interface MeshTopologyEdgeItem {
  id: string;
  index: number;
  vertexIndices: [number, number];
  vertexIds: [string, string];
  faceCount: number;
  isBoundary: boolean;
  isNonManifold: boolean;
  hasInconsistentWinding: boolean;
  faceIndices?: number[];
  faceIds?: string[];
}

export interface MeshTopologyFaceItem {
  id: string;
  index: number;
  vertexIndices: number[];
  vertexIds: string[];
  vertexCount: number;
  triangleCount: number;
  degenerate: boolean;
  edgeIndices?: number[];
  edgeIds?: string[];
}

export interface MeshTopologyTriangleItem {
  triangleIndex: number;
  sourceFaceIndex: number;
  sourceFaceId: string;
  faceTriangleIndex: number;
  vertexIndices: [number, number, number];
  vertexIds: [string, string, string];
  degenerate: boolean;
}

export interface MeshTopologyCollectionPageMeta {
  total: number;
  returned: number;
  hasMore: boolean;
  nextOffset: number | null;
}

export interface MeshTopologyPageResponse extends Omit<MeshTopologySummaryResponse, 'pagination' | 'triangulation'> {
  elements?: {
    vertices: MeshTopologyVertexItem[];
    edges: MeshTopologyEdgeItem[];
    faces: MeshTopologyFaceItem[];
  };
  triangulation: {
    policy: string;
    totalTriangles: number;
    identityNote: string;
    triangles: MeshTopologyTriangleItem[];
  };
  pagination: {
    offset: number;
    limit: number;
    maxLimit: number;
    elementKind: string;
    vertices?: MeshTopologyCollectionPageMeta;
    edges?: MeshTopologyCollectionPageMeta;
    faces?: MeshTopologyCollectionPageMeta;
    triangles?: MeshTopologyCollectionPageMeta;
    truncated: boolean;
  };
}

export const MAX_TOPOLOGY_PAGE_LIMIT = 5000;

export async function fetchDraftMeshAssetTopologySummary(
  modelId: string,
  assetId: string,
  signal?: AbortSignal
): Promise<MeshTopologySummaryResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/assets/${encodeURIComponent(assetId)}/topology?summaryOnly=true`,
    {
      method: 'GET',
      signal,
    }
  );
  if (!res.ok) {
    throw await parseMeshAssetErrorResponse(
      res,
      `Failed to inspect mesh asset topology (${res.status})`
    );
  }
  return (await res.json()) as MeshTopologySummaryResponse;
}

export async function fetchDraftMeshAssetTopologyPage(
  modelId: string,
  assetId: string,
  options: MeshTopologyPageOptions = {},
  signal?: AbortSignal
): Promise<MeshTopologyPageResponse> {
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 1000;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new MeshAssetApiError(
      "'offset' must be a non-negative integer.",
      400,
      { code: 'invalid_request' }
    );
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TOPOLOGY_PAGE_LIMIT) {
    throw new MeshAssetApiError(
      `'limit' must be an integer between 1 and ${MAX_TOPOLOGY_PAGE_LIMIT}.`,
      400,
      { code: 'invalid_request' }
    );
  }

  const params = new URLSearchParams();
  params.set('summaryOnly', 'false');
  params.set('offset', String(offset));
  params.set('limit', String(limit));
  if (options.elementKind) {
    params.set('elementKind', options.elementKind);
  }
  if (options.includeAdjacency) {
    params.set('includeAdjacency', 'true');
  }
  if (options.includeTriangles) {
    params.set('includeTriangles', 'true');
  }

  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/assets/${encodeURIComponent(assetId)}/topology?${params.toString()}`,
    {
      method: 'GET',
      signal,
    }
  );
  if (!res.ok) {
    throw await parseMeshAssetErrorResponse(
      res,
      `Failed to load mesh topology page (${res.status})`
    );
  }
  return (await res.json()) as MeshTopologyPageResponse;
}

export async function fetchDraftMeshAssetContent(
  modelId: string,
  assetId: string,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/assets/${encodeURIComponent(assetId)}/content`,
    {
      method: 'GET',
      signal,
    }
  );
  if (!res.ok) {
    throw await parseMeshAssetErrorResponse(
      res,
      `Failed to download verified mesh asset content (${res.status})`
    );
  }
  const buf = await res.arrayBuffer();
  if (buf.byteLength <= 0) {
    throw new MeshAssetApiError(
      'Downloaded mesh asset content is empty.',
      500,
      { code: 'asset_integrity_error', assetId }
    );
  }
  if (buf.byteLength > MAX_MESH_ASSET_UPLOAD_BYTES) {
    throw new MeshAssetApiError(
      `Downloaded mesh asset (${buf.byteLength} bytes) exceeds client safety limit (${MAX_MESH_ASSET_UPLOAD_BYTES} bytes).`,
      413,
      { code: 'asset_size_exceeded', maxBytes: MAX_MESH_ASSET_UPLOAD_BYTES, assetId }
    );
  }
  return new Uint8Array(buf);
}

// ---------------------------------------------------------------------------
// Semantic Region Hierarchy API (ANAT-304A / ANAT-304B / ANAT-304C)
// ---------------------------------------------------------------------------

export interface SemanticRegionDiagnostic {
  severity: 'error' | 'warning' | 'info' | string;
  code: string;
  path: string;
  message: string;
}

export interface SemanticRegionRecord {
  regionId: string;
  name: string;
  parentRegionId: string | null;
  description: string;
  order: number;
}

export interface SemanticRegionDocumentResponse {
  modelId: string;
  modelVersion?: string;
  modelRevision: string | null;
  schemaVersion: string;
  regions: SemanticRegionRecord[];
  count: number;
}

export interface CreateSemanticRegionRequest {
  expectedModelRevision: string;
  regionId: string;
  name: string;
  parentRegionId: string | null;
  description?: string;
  order: number;
}

export interface UpdateSemanticRegionRequest {
  expectedModelRevision: string;
  name?: string;
  description?: string;
}

export interface ReparentSemanticRegionRequest {
  expectedModelRevision: string;
  parentRegionId: string | null;
  order?: number;
}

export interface ReorderSemanticRegionsRequest {
  expectedModelRevision: string;
  parentRegionId: string | null;
  regionIds: string[];
}

export interface DeleteSemanticRegionRequest {
  expectedModelRevision: string;
}

export interface SemanticRegionMutationResponse {
  draftId?: string | null;
  modelId: string;
  modelVersion?: string;
  revision?: string | null;
  manifestRevision?: string | null;
  modelRevision: string;
  geometryConfigRevision?: string | null;
  updatedAt?: string | null;
  noOp: boolean;
  schemaVersion: string;
  regions: SemanticRegionRecord[];
  count: number;
  region?: SemanticRegionRecord;
  parentRegionId?: string | null;
  deleted?: boolean;
  deletedRegionId?: string;
}

export interface SemanticRegionApiErrorOptions extends DraftMetadataApiErrorOptions {
  regionId?: string;
  diagnostics?: SemanticRegionDiagnostic[];
  childRegionIds?: string[];
}

export class SemanticRegionApiError extends DraftMetadataApiError {
  regionId?: string;
  diagnostics?: SemanticRegionDiagnostic[];
  childRegionIds?: string[];

  constructor(
    message: string,
    status: number,
    options?: SemanticRegionApiErrorOptions
  ) {
    super(message, status, options);
    this.name = 'SemanticRegionApiError';
    this.regionId = options?.regionId;
    this.diagnostics = options?.diagnostics;
    this.childRegionIds = options?.childRegionIds;
  }
}

async function parseSemanticRegionErrorResponse(
  res: Response,
  fallbackMessage: string
): Promise<SemanticRegionApiError> {
  const errBody = await res.json().catch(() => null);
  const msg =
    errBody && typeof errBody.error === 'string' && errBody.error.trim()
      ? errBody.error
      : fallbackMessage;
  const fieldErrors =
    errBody &&
    typeof errBody.fieldErrors === 'object' &&
    errBody.fieldErrors !== null &&
    !Array.isArray(errBody.fieldErrors)
      ? (errBody.fieldErrors as Record<string, string>)
      : undefined;
  const diagnostics =
    errBody && Array.isArray(errBody.diagnostics)
      ? (errBody.diagnostics as SemanticRegionDiagnostic[])
      : undefined;
  const childRegionIds =
    errBody && Array.isArray(errBody.childRegionIds)
      ? (errBody.childRegionIds as unknown[]).filter(
          (v): v is string => typeof v === 'string'
        )
      : undefined;

  return new SemanticRegionApiError(msg, res.status, {
    code:
      errBody && typeof errBody.code === 'string' ? errBody.code : undefined,
    regionId:
      errBody && typeof errBody.regionId === 'string'
        ? errBody.regionId
        : undefined,
    fieldErrors,
    diagnostics,
    childRegionIds,
    currentRevision:
      errBody && typeof errBody.currentRevision === 'string'
        ? errBody.currentRevision
        : undefined,
    currentManifestRevision:
      errBody && typeof errBody.currentManifestRevision === 'string'
        ? errBody.currentManifestRevision
        : undefined,
    currentModelRevision:
      errBody && typeof errBody.currentModelRevision === 'string'
        ? errBody.currentModelRevision
        : undefined,
    currentMetadata:
      errBody &&
      typeof errBody.currentMetadata === 'object' &&
      errBody.currentMetadata !== null
        ? (errBody.currentMetadata as ModelSummary)
        : undefined,
  });
}

export async function fetchSemanticRegions(
  modelId: string,
  signal?: AbortSignal
): Promise<SemanticRegionDocumentResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/semantic-regions`,
    {
      method: 'GET',
      signal,
    }
  );
  if (!res.ok) {
    throw await parseSemanticRegionErrorResponse(
      res,
      `Failed to load semantic regions (${res.status})`
    );
  }
  return (await res.json()) as SemanticRegionDocumentResponse;
}

export async function createSemanticRegion(
  modelId: string,
  payload: CreateSemanticRegionRequest,
  signal?: AbortSignal
): Promise<SemanticRegionMutationResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/semantic-regions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    throw await parseSemanticRegionErrorResponse(
      res,
      `Failed to create semantic region (${res.status})`
    );
  }
  return (await res.json()) as SemanticRegionMutationResponse;
}

export async function updateSemanticRegion(
  modelId: string,
  regionId: string,
  payload: UpdateSemanticRegionRequest,
  signal?: AbortSignal
): Promise<SemanticRegionMutationResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/semantic-regions/${encodeURIComponent(regionId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    throw await parseSemanticRegionErrorResponse(
      res,
      `Failed to update semantic region (${res.status})`
    );
  }
  return (await res.json()) as SemanticRegionMutationResponse;
}

export async function reparentSemanticRegion(
  modelId: string,
  regionId: string,
  payload: ReparentSemanticRegionRequest,
  signal?: AbortSignal
): Promise<SemanticRegionMutationResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/semantic-regions/${encodeURIComponent(regionId)}/reparent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    throw await parseSemanticRegionErrorResponse(
      res,
      `Failed to move semantic region (${res.status})`
    );
  }
  return (await res.json()) as SemanticRegionMutationResponse;
}

export async function reorderSemanticRegions(
  modelId: string,
  payload: ReorderSemanticRegionsRequest,
  signal?: AbortSignal
): Promise<SemanticRegionMutationResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/semantic-regions/reorder`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    throw await parseSemanticRegionErrorResponse(
      res,
      `Failed to reorder semantic regions (${res.status})`
    );
  }
  return (await res.json()) as SemanticRegionMutationResponse;
}

export async function deleteSemanticRegion(
  modelId: string,
  regionId: string,
  payload: DeleteSemanticRegionRequest,
  signal?: AbortSignal
): Promise<SemanticRegionMutationResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/semantic-regions/${encodeURIComponent(regionId)}`,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    throw await parseSemanticRegionErrorResponse(
      res,
      `Failed to delete semantic region (${res.status})`
    );
  }
  return (await res.json()) as SemanticRegionMutationResponse;
}

// ---------------------------------------------------------------------------
// Geometry Binding API (ANAT-305A / ANAT-305B / ANAT-305C)
// ---------------------------------------------------------------------------

export type GeometryBindingElementKind = 'vertex' | 'edge' | 'face';

export type GeometryBindingMembershipOperation = 'replace' | 'add' | 'remove';

export interface GeometryBindingDiagnostic {
  severity: 'error' | 'warning' | 'info' | string;
  code: string;
  path: string;
  message: string;
}

export interface GeometryBindingRecord {
  bindingId: string;
  regionId: string;
  assetId: string;
  contentSha256: string;
  topologySchemaVersion: string;
  elementKind: GeometryBindingElementKind;
  elementCount: number;
  elementIds?: string[];
}

export interface GeometryBindingElementCounts {
  vertex: number;
  edge: number;
  face: number;
  total: number;
}

export interface GeometryBindingRegionDependency {
  regionId: string;
  bindingIds: string[];
  assetIds: string[];
  bindingCount: number;
  elementCounts: GeometryBindingElementCounts;
  deletable: boolean;
  blockingReason: string | null;
}

export interface GeometryBindingAssetDependency {
  assetId: string;
  bindingIds: string[];
  regionIds: string[];
  bindingCount: number;
  elementCounts: GeometryBindingElementCounts;
  deletable: boolean;
  blockingReason: string | null;
}

export interface GeometryBindingSummaryDependency {
  bindingId: string;
  regionId: string;
  assetId: string;
  contentSha256: string;
  topologySchemaVersion: string;
  elementKind: GeometryBindingElementKind;
  elementCount: number;
}

export interface GeometryBindingDependencyIndex {
  summary: {
    totalBindings: number;
    totalElementReferences: number;
    boundRegionCount: number;
    boundAssetCount: number;
    countsByKind: {
      vertex: number;
      edge: number;
      face: number;
    };
    protectedRegionIds: string[];
    protectedAssetIds: string[];
  };
  byRegion: Record<string, GeometryBindingRegionDependency>;
  byAsset: Record<string, GeometryBindingAssetDependency>;
  byBinding: Record<string, GeometryBindingSummaryDependency>;
}

export interface GeometryBindingPagination {
  offset: number;
  limit: number;
  total: number;
  returned: number;
  hasMore: boolean;
  nextOffset: number | null;
}

export interface GeometryBindingDocumentResponse {
  modelId: string;
  draftId?: string | null;
  modelVersion?: string;
  modelRevision: string | null;
  geometryConfigRevision?: string | null;
  schemaVersion: string;
  hasDocument: boolean;
  bindings: GeometryBindingRecord[];
  count: number;
  totalCount: number;
  filteredCount: number;
  pagination: GeometryBindingPagination;
  dependencies: GeometryBindingDependencyIndex;
  validation: {
    valid: boolean;
    diagnostics: GeometryBindingDiagnostic[];
  };
}

export interface FetchGeometryBindingsOptions {
  summaryOnly?: boolean;
  offset?: number;
  limit?: number;
  regionId?: string;
  assetId?: string;
  elementKind?: GeometryBindingElementKind;
  signal?: AbortSignal;
}

export interface CreateGeometryBindingRequest {
  expectedModelRevision: string;
  bindingId: string;
  regionId: string;
  assetId: string;
  contentSha256: string;
  topologySchemaVersion: string;
  elementKind: GeometryBindingElementKind;
  elementIds: string[];
}

export interface UpdateGeometryBindingRequest {
  expectedModelRevision: string;
  operation: GeometryBindingMembershipOperation;
  elementIds: string[];
}

export interface DeleteGeometryBindingRequest {
  expectedModelRevision: string;
}

export type BulkGeometryBindingOperation =
  | {
      operation: 'create';
      bindingId: string;
      regionId: string;
      assetId: string;
      contentSha256: string;
      topologySchemaVersion: string;
      elementKind: GeometryBindingElementKind;
      elementIds: string[];
    }
  | {
      operation: GeometryBindingMembershipOperation;
      bindingId: string;
      elementIds: string[];
    }
  | {
      operation: 'delete';
      bindingId: string;
    };

export interface BulkGeometryBindingsRequest {
  expectedModelRevision: string;
  operations: BulkGeometryBindingOperation[];
}

export interface BulkGeometryBindingOperationResult {
  operation: string;
  bindingId: string;
  changed: boolean;
}

export interface GeometryBindingMutationResponse {
  draftId?: string | null;
  modelId: string;
  modelVersion?: string;
  revision?: string | null;
  manifestRevision?: string | null;
  modelRevision: string;
  geometryConfigRevision?: string | null;
  updatedAt?: string | null;
  noOp: boolean;
  schemaVersion: string;
  hasDocument: boolean;
  bindings: GeometryBindingRecord[];
  count: number;
  totalCount: number;
  dependencies: GeometryBindingDependencyIndex;
  validation: {
    valid: boolean;
    diagnostics: GeometryBindingDiagnostic[];
  };
  binding?: GeometryBindingRecord;
  deleted?: boolean;
  deletedBindingId?: string;
  operations?: BulkGeometryBindingOperationResult[];
}

export interface GeometryBindingApiErrorOptions extends DraftMetadataApiErrorOptions {
  bindingId?: string;
  diagnostics?: GeometryBindingDiagnostic[];
  currentGeometryConfigRevision?: string;
}

export class GeometryBindingApiError extends DraftMetadataApiError {
  bindingId?: string;
  diagnostics?: GeometryBindingDiagnostic[];
  currentGeometryConfigRevision?: string;

  constructor(
    message: string,
    status: number,
    options?: GeometryBindingApiErrorOptions
  ) {
    super(message, status, options);
    this.name = 'GeometryBindingApiError';
    this.bindingId = options?.bindingId;
    this.diagnostics = options?.diagnostics;
    this.currentGeometryConfigRevision = options?.currentGeometryConfigRevision;
  }
}

async function parseGeometryBindingErrorResponse(
  res: Response,
  fallbackMessage: string
): Promise<GeometryBindingApiError> {
  const errBody = await res.json().catch(() => null);
  const msg =
    errBody && typeof errBody.error === 'string' && errBody.error.trim()
      ? errBody.error
      : fallbackMessage;
  const fieldErrors =
    errBody &&
    typeof errBody.fieldErrors === 'object' &&
    errBody.fieldErrors !== null &&
    !Array.isArray(errBody.fieldErrors)
      ? (errBody.fieldErrors as Record<string, string>)
      : undefined;
  const diagnostics =
    errBody && Array.isArray(errBody.diagnostics)
      ? (errBody.diagnostics as GeometryBindingDiagnostic[])
      : undefined;

  return new GeometryBindingApiError(msg, res.status, {
    code:
      errBody && typeof errBody.code === 'string' ? errBody.code : undefined,
    bindingId:
      errBody && typeof errBody.bindingId === 'string'
        ? errBody.bindingId
        : undefined,
    fieldErrors,
    diagnostics,
    currentRevision:
      errBody && typeof errBody.currentRevision === 'string'
        ? errBody.currentRevision
        : undefined,
    currentManifestRevision:
      errBody && typeof errBody.currentManifestRevision === 'string'
        ? errBody.currentManifestRevision
        : undefined,
    currentModelRevision:
      errBody && typeof errBody.currentModelRevision === 'string'
        ? errBody.currentModelRevision
        : undefined,
    currentGeometryConfigRevision:
      errBody && typeof errBody.currentGeometryConfigRevision === 'string'
        ? errBody.currentGeometryConfigRevision
        : undefined,
    currentMetadata:
      errBody &&
      typeof errBody.currentMetadata === 'object' &&
      errBody.currentMetadata !== null
        ? (errBody.currentMetadata as ModelSummary)
        : undefined,
  });
}

export async function fetchGeometryBindings(
  modelId: string,
  options: FetchGeometryBindingsOptions = {}
): Promise<GeometryBindingDocumentResponse> {
  const params = new URLSearchParams();
  if (typeof options.summaryOnly === 'boolean') {
    params.set('summaryOnly', options.summaryOnly ? 'true' : 'false');
  }
  if (typeof options.offset === 'number') {
    params.set('offset', String(options.offset));
  }
  if (typeof options.limit === 'number') {
    params.set('limit', String(options.limit));
  }
  if (options.regionId) {
    params.set('regionId', options.regionId);
  }
  if (options.assetId) {
    params.set('assetId', options.assetId);
  }
  if (options.elementKind) {
    params.set('elementKind', options.elementKind);
  }
  const qs = params.toString();
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/geometry-bindings${qs ? `?${qs}` : ''}`,
    {
      method: 'GET',
      signal: options.signal,
    }
  );
  if (!res.ok) {
    throw await parseGeometryBindingErrorResponse(
      res,
      `Failed to load geometry bindings (${res.status})`
    );
  }
  return (await res.json()) as GeometryBindingDocumentResponse;
}

export async function createGeometryBinding(
  modelId: string,
  payload: CreateGeometryBindingRequest,
  signal?: AbortSignal
): Promise<GeometryBindingMutationResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/geometry-bindings`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    throw await parseGeometryBindingErrorResponse(
      res,
      `Failed to create geometry binding (${res.status})`
    );
  }
  return (await res.json()) as GeometryBindingMutationResponse;
}

export async function updateGeometryBinding(
  modelId: string,
  bindingId: string,
  payload: UpdateGeometryBindingRequest,
  signal?: AbortSignal
): Promise<GeometryBindingMutationResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/geometry-bindings/${encodeURIComponent(bindingId)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    throw await parseGeometryBindingErrorResponse(
      res,
      `Failed to update geometry binding (${res.status})`
    );
  }
  return (await res.json()) as GeometryBindingMutationResponse;
}

export async function deleteGeometryBinding(
  modelId: string,
  bindingId: string,
  payload: DeleteGeometryBindingRequest,
  signal?: AbortSignal
): Promise<GeometryBindingMutationResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/geometry-bindings/${encodeURIComponent(bindingId)}`,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    throw await parseGeometryBindingErrorResponse(
      res,
      `Failed to delete geometry binding (${res.status})`
    );
  }
  return (await res.json()) as GeometryBindingMutationResponse;
}

export async function bulkUpdateGeometryBindings(
  modelId: string,
  payload: BulkGeometryBindingsRequest,
  signal?: AbortSignal
): Promise<GeometryBindingMutationResponse> {
  const baseUrl = await getBackendBaseUrl();
  const res = await fetch(
    `${baseUrl}/api/models/${encodeURIComponent(modelId)}/geometry-bindings/bulk`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    throw await parseGeometryBindingErrorResponse(
      res,
      `Failed to apply bulk geometry binding operations (${res.status})`
    );
  }
  return (await res.json()) as GeometryBindingMutationResponse;
}
