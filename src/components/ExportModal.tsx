import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Download, FolderOpen, Loader2, X } from 'lucide-react';
import {
  BodyParams,
  FaceParams,
  MeshResolution,
} from '../types/faceParams';
import {
  ExportStats,
  ModelDetail,
  ModelParameterValue,
  estimateExportOnBackend,
  exportObjOnBackend,
  saveExportResult,
} from '../api/backendClient';
import { createAsyncRequestGuard } from '../workspaces/sculpt/modelParameters';
import {
  buildExportStatsRequest,
  buildModelExportRequest,
  getDefaultExportFilename,
  isHumanCompatibleModel,
  resolveComponentsWithDependencies,
  resolveModelResolution,
} from '../workspaces/sculpt/modelGeneration';
import type { ModelSelectionError } from '../workspaces/modelSelectionState';

export interface ExportModalProps {
  open: boolean;
  onClose: () => void;
  selectedModelId?: string | null;
  selectionError?: ModelSelectionError | null;
  modelDetail: ModelDetail | null;
  face: FaceParams;
  body: BodyParams;
  extraValues: Record<string, ModelParameterValue>;
  parameterValues?: Record<string, ModelParameterValue>;
  defaultResolution: MeshResolution;
  defaultIncludeBody: boolean;
  defaultIncludeEars: boolean;
  defaultIncludeEyes: boolean;
  defaultIncludeBrows: boolean;
  defaultIncludeLashes: boolean;
}

const RESOLUTION_HINTS: Record<string, { label: string; hint: string }> = {
  low: { label: 'Low', hint: 'Game-ready' },
  medium: { label: 'Medium', hint: 'Balanced' },
  high: { label: 'High', hint: 'Sculpt detail' },
};

function getInitialSelectedComponents(detail: ModelDetail | null): string[] {
  if (!detail || detail.components.length === 0) return [];
  const defaults = detail.components
    .filter((c) => c.defaultEnabled || !c.optional)
    .map((c) => c.id);
  return resolveComponentsWithDependencies(
    detail,
    defaults.length > 0 ? defaults : [detail.components[0].id]
  );
}

export default function ExportModal({
  open,
  onClose,
  selectedModelId,
  selectionError = null,
  modelDetail,
  face,
  body,
  extraValues,
  parameterValues,
  defaultResolution,
  defaultIncludeBody,
  defaultIncludeEars,
  defaultIncludeEyes,
  defaultIncludeBrows,
  defaultIncludeLashes,
}: ExportModalProps) {
  const modelId = selectedModelId || modelDetail?.modelId || 'human';
  const matchingDetail =
    modelDetail && modelDetail.modelId === modelId ? modelDetail : null;
  const activeSelectionError =
    selectionError && selectionError.modelId === modelId ? selectionError : null;
  const humanCompatible = isHumanCompatibleModel(modelId, matchingDetail);
  const schemaPending = !activeSelectionError && !matchingDetail && !humanCompatible;

  const availableResolutions: MeshResolution[] =
    matchingDetail && matchingDetail.resolutions.length > 0
      ? matchingDetail.resolutions
      : ['low', 'medium', 'high'];

  const supportsExportObj = matchingDetail
    ? matchingDetail.capabilities?.exportObj !== false
    : true;
  const supportsFullBody =
    humanCompatible &&
    (matchingDetail
      ? matchingDetail.componentIds.includes('body') &&
        matchingDetail.capabilities?.fullBody !== false
      : true);
  const headCaps = humanCompatible
    ? matchingDetail?.components.find((c) => c.id === 'head')?.capabilities || {}
    : {};
  const supportsEars = humanCompatible && headCaps.ears !== false;
  const supportsEyes = humanCompatible && headCaps.eyes !== false;
  const supportsBrows = humanCompatible && headCaps.brows !== false;
  const supportsLashes = humanCompatible && headCaps.lashes !== false;
  const supportsMtl = matchingDetail
    ? matchingDetail.capabilities?.exportMtl !== false
    : true;

  const [resolution, setResolution] = useState<MeshResolution>(() =>
    resolveModelResolution(defaultResolution, matchingDetail)
  );
  const [includeBody, setIncludeBody] = useState(defaultIncludeBody);
  const [includeEars, setIncludeEars] = useState(defaultIncludeEars);
  const [includeEyes, setIncludeEyes] = useState(defaultIncludeEyes);
  const [includeBrows, setIncludeBrows] = useState(defaultIncludeBrows);
  const [includeLashes, setIncludeLashes] = useState(defaultIncludeLashes);
  const [selectedComponents, setSelectedComponents] = useState<string[]>(() =>
    getInitialSelectedComponents(matchingDetail)
  );
  const [includeMtl, setIncludeMtl] = useState(false);
  const [filename, setFilename] = useState(() =>
    getDefaultExportFilename(modelId, matchingDetail, face, supportsFullBody, defaultIncludeBody)
  );
  const [exportedInfo, setExportedInfo] = useState<string | null>(null);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [estimate, setEstimate] = useState<ExportStats | null>(null);
  const [estimateError, setEstimateError] = useState(false);

  const exportAbortRef = useRef<AbortController | null>(null);
  const exportGuardRef = useRef(createAsyncRequestGuard());

  // Reset modal state and cancel in-flight export whenever dialog reopens or active model changes
  useEffect(() => {
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    exportGuardRef.current.begin(modelId);
    setIsExporting(false);

    if (!open) return;

    setResolution(resolveModelResolution(defaultResolution, matchingDetail));
    setIncludeBody(supportsFullBody ? defaultIncludeBody : false);
    setIncludeEars(supportsEars ? defaultIncludeEars : false);
    setIncludeEyes(supportsEyes ? defaultIncludeEyes : false);
    setIncludeBrows(supportsBrows ? defaultIncludeBrows : false);
    setIncludeLashes(supportsLashes ? defaultIncludeLashes : false);
    setSelectedComponents(getInitialSelectedComponents(matchingDetail));
    if (!supportsMtl) {
      setIncludeMtl(false);
    }
    setFilename(
      getDefaultExportFilename(
        modelId,
        matchingDetail,
        face,
        supportsFullBody,
        defaultIncludeBody
      )
    );
    setEstimate(null);
    setEstimateError(false);
    setExportedInfo(null);
    setSavedPath(null);
    setExportError(null);
  }, [
    open,
    modelId,
    matchingDetail,
    defaultResolution,
    defaultIncludeBody,
    defaultIncludeEars,
    defaultIncludeEyes,
    defaultIncludeBrows,
    defaultIncludeLashes,
    face.gender,
    supportsFullBody,
    supportsEars,
    supportsEyes,
    supportsBrows,
    supportsLashes,
    supportsMtl,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  const resolvedComponents = useMemo(
    () => resolveComponentsWithDependencies(matchingDetail, selectedComponents),
    [matchingDetail, selectedComponents]
  );

  // Estimate mesh stats for the active model & selected components
  useEffect(() => {
    if (!open || !supportsExportObj || schemaPending || activeSelectionError) {
      setEstimate(null);
      setEstimateError(false);
      return;
    }
    const controller = new AbortController();
    const targetModelId = modelId;
    setEstimateError(false);
    const statsRequest = buildExportStatsRequest({
      modelId: targetModelId,
      modelDetail: matchingDetail,
      resolution,
      selectedComponents: resolvedComponents,
      parameterValues,
      face,
      body,
      extraValues,
      includeBody,
      includeEars,
      includeEyes,
      includeBrows,
      includeLashes,
    });

    estimateExportOnBackend(statsRequest, controller.signal)
      .then((stats) => {
        if (!controller.signal.aborted) {
          setEstimate(stats);
          setEstimateError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setEstimate(null);
          setEstimateError(true);
        }
      });

    return () => controller.abort();
  }, [
    open,
    modelId,
    matchingDetail,
    supportsExportObj,
    schemaPending,
    activeSelectionError,
    resolution,
    resolvedComponents,
    parameterValues,
    face,
    body,
    extraValues,
    includeBody,
    includeEars,
    includeEyes,
    includeBrows,
    includeLashes,
  ]);

  if (!open) return null;

  const isElectron = typeof window !== 'undefined' && Boolean(window.electronAPI?.isElectron);

  const handleToggleComponent = (componentId: string, checked: boolean) => {
    setExportError(null);
    setSelectedComponents((prev) => {
      const next = checked
        ? [...prev, componentId]
        : prev.filter((id) => id !== componentId);
      return resolveComponentsWithDependencies(matchingDetail, next);
    });
  };

  const handleExport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isExporting || !supportsExportObj || schemaPending || activeSelectionError) return;

    const fallbackName = humanCompatible ? 'anatomia-character' : `anatomia-${modelId}`;
    const safeName = (filename.trim() || fallbackName)
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase();
    const objName = `${safeName || fallbackName}.obj`;

    exportAbortRef.current?.abort();
    const controller = new AbortController();
    exportAbortRef.current = controller;
    const targetModelId = modelId;
    const token = exportGuardRef.current.begin(targetModelId);

    setIsExporting(true);
    setExportError(null);
    setExportedInfo(null);
    setSavedPath(null);

    try {
      const payload = buildModelExportRequest({
        modelId: targetModelId,
        modelDetail: matchingDetail,
        resolution,
        selectedComponents: resolvedComponents,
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
        filename: objName,
      });

      const result = await exportObjOnBackend(payload, controller.signal);

      if (
        controller.signal.aborted ||
        !exportGuardRef.current.isCurrent(token, targetModelId)
      ) {
        return;
      }

      const saveRes = await saveExportResult(result);
      if (
        saveRes.canceled ||
        !exportGuardRef.current.isCurrent(token, targetModelId)
      ) {
        return;
      }

      const sizeMB = (result.byteSize / (1024 * 1024)).toFixed(2);
      setExportedInfo(
        `Saved ${result.filename} (${result.triangleCount.toLocaleString()} triangles · ${sizeMB} MB)`
      );
      if (isElectron && saveRes.savedPath) {
        setSavedPath(saveRes.savedPath);
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        !exportGuardRef.current.isCurrent(token, targetModelId)
      ) {
        return;
      }
      setExportError(
        err instanceof Error ? err.message : 'Failed to export OBJ via Python backend.'
      );
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
      }
      if (exportGuardRef.current.isCurrent(token, targetModelId)) {
        setIsExporting(false);
      }
    }
  };

  const nonHumanComponents = !humanCompatible ? matchingDetail?.components ?? [] : [];
  const exportBlocked = !supportsExportObj || Boolean(activeSelectionError);
  const canSubmit = !isExporting && !exportBlocked && !schemaPending;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 px-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="export-modal-title"
    >
      <div
        className="w-full max-w-md rounded-xl border border-white/12 bg-[#1a1c21] shadow-[0_24px_80px_rgba(0,0,0,0.7)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-4">
          <div className="min-w-0">
            <h2
              id="export-modal-title"
              className="font-display text-base font-semibold text-[#eceef2]"
            >
              Export Wavefront OBJ
            </h2>
            <p className="mt-0.5 truncate text-[11px] text-[#89909e]">
              {matchingDetail
                ? `${matchingDetail.label} · v${matchingDetail.modelVersion}`
                : modelId}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close export dialog"
            className="rounded-md p-1 text-[#89909e] hover:text-[#eceef2] hover:bg-white/[0.06] transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleExport} className="flex flex-col gap-4 px-5 py-5">
          {activeSelectionError && (
            <div
              role="alert"
              className="rounded-lg border border-red-400/25 bg-red-500/10 px-3 py-2 text-xs text-red-200"
            >
              {activeSelectionError.message}
            </div>
          )}

          {!activeSelectionError && !supportsExportObj && (
            <div
              role="alert"
              className="rounded-lg border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
            >
              Wavefront OBJ export is not supported by {matchingDetail?.label || modelId}.
            </div>
          )}

          {schemaPending && (
            <div
              role="status"
              className="rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-[#9ea4b0]"
            >
              Loading model schema for {modelId}…
            </div>
          )}

          {/* File Name */}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="obj-filename" className="text-xs text-[#9ea4b0]">
              File name
            </label>
            <div className="flex items-center rounded-lg border border-white/12 bg-[#121418] focus-within:border-[#d98a5c]">
              <input
                id="obj-filename"
                type="text"
                value={filename}
                onChange={(e) => {
                  setExportError(null);
                  setFilename(e.target.value);
                }}
                disabled={exportBlocked}
                className="w-full bg-transparent px-3 py-2 text-sm text-[#eceef2] focus:outline-none disabled:opacity-50"
                placeholder={humanCompatible ? 'anatomia-character' : `anatomia-${modelId}`}
              />
              <span className="pr-3 text-xs font-mono text-[#7c8391]">.obj</span>
            </div>
          </div>

          {/* Export Scope (human full-body capability-gated) */}
          {supportsFullBody && (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-[#9ea4b0]">Export scope</span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={exportBlocked}
                  onClick={() => {
                    setExportError(null);
                    setIncludeBody(false);
                  }}
                  className={`flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer ${
                    !includeBody
                      ? 'border-[#d98a5c] bg-[#d98a5c]/12 text-[#eceef2]'
                      : 'border-white/[0.08] bg-white/[0.02] text-[#9ea4b0] hover:border-white/20 hover:text-[#eceef2]'
                  }`}
                >
                  <span className="text-xs font-medium">Head Bust</span>
                  <span className="text-[10px] text-[#7c8391]">Head, neck &amp; shoulders</span>
                </button>
                <button
                  type="button"
                  disabled={exportBlocked}
                  onClick={() => {
                    setExportError(null);
                    setIncludeBody(true);
                  }}
                  className={`flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-50 ${
                    includeBody
                      ? 'border-[#d98a5c] bg-[#d98a5c]/12 text-[#eceef2]'
                      : 'border-white/[0.08] bg-white/[0.02] text-[#9ea4b0] hover:border-white/20 hover:text-[#eceef2]'
                  }`}
                >
                  <span className="text-xs font-medium">Full Character</span>
                  <span className="text-[10px] text-[#7c8391]">Complete head &amp; body</span>
                </button>
              </div>
            </div>
          )}

          {/* Mesh Density (from model metadata) */}
          <div className="flex flex-col gap-1.5">
            <span className="text-xs text-[#9ea4b0]">Mesh density</span>
            <div
              className="grid gap-2"
              style={{
                gridTemplateColumns: `repeat(${Math.min(4, availableResolutions.length)}, minmax(0, 1fr))`,
              }}
            >
              {availableResolutions.map((resId) => {
                const meta = RESOLUTION_HINTS[resId] || { label: resId, hint: 'Preset' };
                const active = resolution === resId;
                return (
                  <button
                    key={resId}
                    type="button"
                    disabled={exportBlocked}
                    onClick={() => {
                      setExportError(null);
                      setResolution(resId);
                    }}
                    className={`flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-50 ${
                      active
                        ? 'border-[#d98a5c] bg-[#d98a5c]/12 text-[#eceef2]'
                        : 'border-white/[0.08] bg-white/[0.02] text-[#9ea4b0] hover:border-white/20 hover:text-[#eceef2]'
                    }`}
                  >
                    <span className="text-xs font-medium capitalize">{meta.label}</span>
                    <span className="text-[10px] text-[#7c8391]">{meta.hint}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Included Sub-meshes / Model Components (capability- & schema-driven) */}
          <div className="flex flex-col gap-2">
            <span className="text-xs text-[#9ea4b0]">
              {humanCompatible ? 'Included objects' : 'Included components'}
            </span>
            <div className="flex flex-col divide-y divide-white/[0.06] rounded-lg border border-white/[0.08] bg-white/[0.02]">
              {humanCompatible && supportsEars && (
                <label className="flex items-center justify-between px-3 py-2 text-xs text-[#eceef2] cursor-pointer">
                  <span>Ears (Ear_Left, Ear_Right)</span>
                  <input
                    type="checkbox"
                    checked={includeEars}
                    onChange={(e) => setIncludeEars(e.target.checked)}
                    className="accent-[#d98a5c] h-3.5 w-3.5"
                  />
                </label>
              )}
              {humanCompatible && supportsEyes && (
                <label className="flex items-center justify-between px-3 py-2 text-xs text-[#eceef2] cursor-pointer">
                  <span>Eyeballs (Eye_Left, Eye_Right)</span>
                  <input
                    type="checkbox"
                    checked={includeEyes}
                    onChange={(e) => setIncludeEyes(e.target.checked)}
                    className="accent-[#d98a5c] h-3.5 w-3.5"
                  />
                </label>
              )}
              {humanCompatible && supportsBrows && (
                <label className="flex items-center justify-between px-3 py-2 text-xs text-[#eceef2] cursor-pointer">
                  <span>Eyebrows (Eyebrow_Left, Eyebrow_Right)</span>
                  <input
                    type="checkbox"
                    checked={includeBrows}
                    onChange={(e) => setIncludeBrows(e.target.checked)}
                    className="accent-[#d98a5c] h-3.5 w-3.5"
                  />
                </label>
              )}
              {humanCompatible && supportsLashes && (
                <label className="flex items-center justify-between px-3 py-2 text-xs text-[#eceef2] cursor-pointer">
                  <span>Eyelashes (Eyelash_Left, Eyelash_Right)</span>
                  <input
                    type="checkbox"
                    checked={includeLashes}
                    onChange={(e) => setIncludeLashes(e.target.checked)}
                    className="accent-[#d98a5c] h-3.5 w-3.5"
                  />
                </label>
              )}

              {!humanCompatible &&
                nonHumanComponents.map((comp) => {
                  const checked = resolvedComponents.includes(comp.id);
                  const isRequired = !comp.optional;
                  return (
                    <label
                      key={comp.id}
                      className={`flex items-center justify-between px-3 py-2 text-xs text-[#eceef2] ${
                        isRequired ? 'opacity-80' : 'cursor-pointer'
                      }`}
                    >
                      <span className="flex items-center gap-2">
                        <span>{comp.label}</span>
                        {isRequired && (
                          <span className="text-[10px] text-[#7c8391]">Required</span>
                        )}
                      </span>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={isRequired || exportBlocked}
                        onChange={(e) => handleToggleComponent(comp.id, e.target.checked)}
                        className="accent-[#d98a5c] h-3.5 w-3.5"
                      />
                    </label>
                  );
                })}

              {supportsMtl && (
                <label className="flex items-center justify-between px-3 py-2 text-xs text-[#eceef2] cursor-pointer">
                  <span>Include companion .mtl material file</span>
                  <input
                    type="checkbox"
                    checked={includeMtl}
                    disabled={exportBlocked}
                    onChange={(e) => {
                      setExportError(null);
                      setIncludeMtl(e.target.checked);
                    }}
                    className="accent-[#d98a5c] h-3.5 w-3.5"
                  />
                </label>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-[#89909e] border-t border-white/[0.07] pt-3">
            <span>
              {exportBlocked
                ? 'Export unavailable'
                : estimate
                  ? `${estimate.vertices.toLocaleString()} verts · ${estimate.triangles.toLocaleString()} tris`
                  : estimateError
                    ? 'Mesh size estimate unavailable'
                    : 'Calculating mesh size…'}
            </span>
            <span>{estimate ? `~${estimate.approxMB.toFixed(2)} MB` : '—'}</span>
          </div>

          {exportError && (
            <div
              role="alert"
              className="rounded-lg border border-red-400/25 bg-red-500/10 px-3 py-2 text-xs text-red-200"
            >
              {exportError}
            </div>
          )}

          {exportedInfo && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-400/25 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
              <div className="flex items-center gap-2 min-w-0">
                <Check className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{exportedInfo}</span>
              </div>
              {savedPath && isElectron && (
                <button
                  type="button"
                  onClick={() => window.electronAPI?.revealFile(savedPath)}
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-emerald-100 hover:bg-emerald-400/15 shrink-0 cursor-pointer"
                >
                  <FolderOpen className="h-3 w-3" />
                  <span>Show</span>
                </button>
              )}
            </div>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg px-4 py-2 text-xs font-medium text-[#9ea4b0] hover:text-[#eceef2] hover:bg-white/[0.06] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="flex items-center gap-2 rounded-lg bg-[#d98a5c] px-4 py-2 text-xs font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed"
            >
              {isExporting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              <span>
                {isExporting ? 'Generating…' : isElectron ? 'Save OBJ…' : 'Download OBJ'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
