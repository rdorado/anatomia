/**
 * Pure state, validation, conflict-recovery, and async-guard helpers for
 * Developer Mode Mesh Assets (ANAT-302B).
 *
 * Strictly decoupled from Sculpt Mode, procedural components (`activeComponentId`),
 * and `previewOverrideMesh`. Never stores raw mesh bytes in browser storage.
 */

import {
  MAX_MESH_ASSET_UPLOAD_BYTES,
  MeshAssetApiError,
  validateLocalMeshAssetFile,
  type MeshAssetImportResponse,
  type MeshAssetRecord,
  type MeshTopologyDiagnostic,
  type ModelCatalogError,
  type ModelDetail,
  type ModelSummary,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  createDraftAsyncOperationGuard,
  type DraftAsyncOperationGuard,
} from './draftLifecycle';

export const ABORT_IMPORT_CAVEAT_NOTE =
  'Stopping the upload in the UI cancels waiting for the response, but cannot guarantee the backend did not already commit the import. Use Reload Latest to verify current draft state.';

export const SOURCE_VS_RENDER_TOPOLOGY_NOTE =
  'Source vertices (v:<index>), canonical undirected edges (e:<index>), and source polygon faces (f:<index>) are preserved independently from rendered triangles. Derived triangles use deterministic fan_ordered triangulation, which does not guarantee accurate rendering for concave polygons and must not be used as stable semantic-binding identities.';

export interface MeshAssetConflictState {
  message: string;
  currentModelRevision: string | null;
  currentRevision: string | null;
  reloaded: boolean;
}

export interface StagedLocalObjSelection {
  file: File;
  filename: string;
  byteLength: number;
  valid: boolean;
  error: string | null;
  code: string | null;
}

export interface MeshAssetEditabilityInput {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
}

/**
 * Only valid, available user-defined drafts may import mesh assets.
 * Packaged, published, deprecated, and broken models remain strictly read-only.
 */
export function isMeshAssetImportEditable({
  selectedModelId,
  summary,
  detail,
  catalogError,
  selectionError,
}: MeshAssetEditabilityInput): boolean {
  if (!selectedModelId || catalogError || selectionError) {
    return false;
  }
  const source = detail && detail.modelId === selectedModelId ? detail : summary;
  if (!source) {
    return false;
  }
  return source.origin === 'user-defined' && source.status === 'draft';
}

export function getMeshAssetReadOnlyReason({
  selectedModelId,
  summary,
  detail,
  catalogError,
  selectionError,
}: MeshAssetEditabilityInput): string | null {
  if (!selectedModelId) {
    return 'Select a model to inspect registered mesh assets.';
  }
  if (catalogError || selectionError) {
    return 'Selected model is currently unavailable or invalid; mesh asset import is disabled.';
  }
  const source = detail && detail.modelId === selectedModelId ? detail : summary;
  if (!source) {
    return 'Loading model details...';
  }
  if (source.origin !== 'user-defined') {
    return 'Packaged models are read-only and cannot import mesh assets. Create a draft first.';
  }
  if (source.status !== 'draft') {
    return `Models with status "${source.status ?? 'unknown'}" are read-only and cannot import mesh assets.`;
  }
  return null;
}

/**
 * Evaluate a user-selected File before explicit Import submission.
 * Never starts a network request automatically on file selection.
 */
export function evaluateStagedObjFile(
  file: File | null | undefined
): StagedLocalObjSelection | null {
  if (!file) {
    return null;
  }
  const filename = typeof file.name === 'string' ? file.name : '';
  const byteLength = typeof file.size === 'number' ? file.size : 0;
  const check = validateLocalMeshAssetFile({
    name: filename,
    size: byteLength,
    type: file.type,
  });
  return {
    file,
    filename: filename || 'unnamed.obj',
    byteLength,
    valid: check.valid,
    error: check.error ?? null,
    code: check.code ?? null,
  };
}

/**
 * Preserve currently selected assetId when still present in the refreshed asset
 * list; clear selection to null when absent or empty. Independent of activeComponentId.
 */
export function reconcileSelectedMeshAssetId(
  currentSelectedId: string | null,
  assets: readonly MeshAssetRecord[]
): string | null {
  if (!currentSelectedId || assets.length === 0) {
    return null;
  }
  return assets.some((asset) => asset.assetId === currentSelectedId)
    ? currentSelectedId
    : null;
}

export function isMeshAssetRevisionConflictError(
  err: unknown
): err is MeshAssetApiError {
  return (
    err instanceof MeshAssetApiError &&
    err.status === 409 &&
    err.code === 'revision_conflict'
  );
}

export function createMeshAssetConflictState(
  err: MeshAssetApiError
): MeshAssetConflictState {
  return {
    message:
      err.message ||
      'Draft was modified concurrently. Reload latest state before retrying import.',
    currentModelRevision: err.currentModelRevision ?? null,
    currentRevision: err.currentRevision ?? null,
    reloaded: false,
  };
}

export function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError';
}

export function formatAssetByteLength(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatMeshAssetUploadNotice(
  response: MeshAssetImportResponse
): string {
  if (response.noOp || response.alreadyImported) {
    return `Asset ${response.asset.assetId} is already registered in this draft (no-op; no new snapshot created).`;
  }
  return `Imported "${response.asset.originalFilename}" (${response.asset.assetId}). Model revision advanced; procedural geometryConfigRevision unchanged.`;
}

export function groupTopologyDiagnostics(
  diagnostics: readonly MeshTopologyDiagnostic[]
): {
  errors: MeshTopologyDiagnostic[];
  warnings: MeshTopologyDiagnostic[];
  info: MeshTopologyDiagnostic[];
} {
  const errors: MeshTopologyDiagnostic[] = [];
  const warnings: MeshTopologyDiagnostic[] = [];
  const info: MeshTopologyDiagnostic[] = [];
  for (const diag of diagnostics) {
    if (diag.severity === 'error') {
      errors.push(diag);
    } else if (diag.severity === 'warning') {
      warnings.push(diag);
    } else {
      info.push(diag);
    }
  }
  return { errors, warnings, info };
}

export function createMeshAssetSubmissionGuard(): {
  tryStart: () => boolean;
  finish: () => void;
  isActive: () => boolean;
} {
  let active = false;
  return {
    tryStart(): boolean {
      if (active) {
        return false;
      }
      active = true;
      return true;
    },
    finish(): void {
      active = false;
    },
    isActive(): boolean {
      return active;
    },
  };
}

export function createMeshAssetAsyncGuard(): DraftAsyncOperationGuard {
  return createDraftAsyncOperationGuard();
}

export interface ImportMeshToolbarState {
  enabled: boolean;
  reason: string;
  mode: 'editable-draft' | 'read-only-model' | 'broken-model' | 'no-selection';
}

/**
 * Resolve enablement and accurate accessible tooltip for the DeveloperToolbar
 * `Import Mesh` entry point (ANAT-302C.1). Never uses a stale "planned for a
 * future milestone" message.
 */
export function resolveImportMeshToolbarState(
  input: MeshAssetEditabilityInput
): ImportMeshToolbarState {
  if (!input.selectedModelId) {
    return {
      enabled: false,
      mode: 'no-selection',
      reason:
        'Select or create an editable user-defined draft to import a Wavefront OBJ mesh.',
    };
  }
  if (input.catalogError || input.selectionError) {
    return {
      enabled: false,
      mode: 'broken-model',
      reason:
        'Selected model is currently unavailable or invalid; select or create an editable draft to import a mesh.',
    };
  }
  if (isMeshAssetImportEditable(input)) {
    return {
      enabled: true,
      mode: 'editable-draft',
      reason:
        'Scroll to OBJ Mesh Import in Mesh Assets and focus the file selector.',
    };
  }
  const readOnlyReason =
    getMeshAssetReadOnlyReason(input) ??
    'Selected model is read-only and cannot import mesh assets. Create a draft first.';
  return {
    enabled: false,
    mode: 'read-only-model',
    reason: readOnlyReason,
  };
}

/**
 * Deduplicate monotonically incrementing toolbar focus triggers so state changes
 * like `uploading: true -> false` or `loading` settlements never re-fire the effect.
 */
export function shouldHandleImportFocusTrigger(
  nextTrigger: number,
  lastHandledTrigger: number
): boolean {
  return nextTrigger > 0 && nextTrigger > lastHandledTrigger;
}

export interface FocusableImportElements {
  panel?: { scrollIntoView?: (options?: ScrollIntoViewOptions) => void } | null;
  fileInput?: {
    disabled?: boolean;
    focus?: () => void;
    click?: () => void;
  } | null;
}

/**
 * Navigate to the existing DraftMeshAssetsPanel import section and focus the
 * existing OBJ file input without opening the OS file chooser programmatically
 * or duplicating upload controls (ANAT-302B-FIX.1).
 *
 * Only the user interacting directly with the native `<input type="file">` /
 * Choose file control opens the native file picker.
 */
export function focusMeshAssetImportControl(
  elements: FocusableImportElements
): { scrolled: boolean; focused: boolean } {
  let scrolled = false;
  let focused = false;

  if (elements.panel && typeof elements.panel.scrollIntoView === 'function') {
    elements.panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    scrolled = true;
  }

  const input = elements.fileInput;
  if (input && !input.disabled && typeof input.focus === 'function') {
    input.focus();
    focused = true;
  }

  return { scrolled, focused };
}

export { MAX_MESH_ASSET_UPLOAD_BYTES };
