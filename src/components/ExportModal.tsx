import { useEffect, useState } from 'react';
import { Check, Download, FolderOpen, Loader2, X } from 'lucide-react';
import {
  BodyParams,
  FaceParams,
  MeshResolution,
  getGenderLabel,
} from '../types/faceParams';
import {
  ExportStats,
  ModelDetail,
  ModelParameterValue,
  estimateExportOnBackend,
  exportObjOnBackend,
  saveExportResult,
} from '../api/backendClient';

interface ExportModalProps {
  open: boolean;
  onClose: () => void;
  modelDetail: ModelDetail | null;
  face: FaceParams;
  body: BodyParams;
  extraValues: Record<string, ModelParameterValue>;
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

export default function ExportModal({
  open,
  onClose,
  modelDetail,
  face,
  body,
  extraValues,
  defaultResolution,
  defaultIncludeBody,
  defaultIncludeEars,
  defaultIncludeEyes,
  defaultIncludeBrows,
  defaultIncludeLashes,
}: ExportModalProps) {
  const modelId = modelDetail?.modelId || 'human';
  const availableResolutions: MeshResolution[] =
    modelDetail && modelDetail.resolutions.length > 0
      ? modelDetail.resolutions
      : ['low', 'medium', 'high'];

  const supportsFullBody = modelDetail
    ? modelDetail.componentIds.includes('body') && modelDetail.capabilities?.fullBody !== false
    : true;
  const headCaps = modelDetail?.components.find((c) => c.id === 'head')?.capabilities || {};
  const supportsEars = headCaps.ears !== false;
  const supportsEyes = headCaps.eyes !== false;
  const supportsBrows = headCaps.brows !== false;
  const supportsLashes = headCaps.lashes !== false;
  const supportsMtl = modelDetail?.capabilities?.exportMtl !== false;

  const [resolution, setResolution] = useState<MeshResolution>(defaultResolution);
  const [includeBody, setIncludeBody] = useState(defaultIncludeBody);
  const [includeEars, setIncludeEars] = useState(defaultIncludeEars);
  const [includeEyes, setIncludeEyes] = useState(defaultIncludeEyes);
  const [includeBrows, setIncludeBrows] = useState(defaultIncludeBrows);
  const [includeLashes, setIncludeLashes] = useState(defaultIncludeLashes);
  const [includeMtl, setIncludeMtl] = useState(false);
  const [filename, setFilename] = useState(
    `anatomia-${getGenderLabel(face.gender)}`
  );
  const [exportedInfo, setExportedInfo] = useState<string | null>(null);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [estimate, setEstimate] = useState<ExportStats | null>(null);

  useEffect(() => {
    if (!open) return;
    setResolution(availableResolutions.includes(defaultResolution) ? defaultResolution : availableResolutions[0]);
    setIncludeBody(supportsFullBody ? defaultIncludeBody : false);
    setIncludeEars(supportsEars ? defaultIncludeEars : false);
    setIncludeEyes(supportsEyes ? defaultIncludeEyes : false);
    setIncludeBrows(supportsBrows ? defaultIncludeBrows : false);
    setIncludeLashes(supportsLashes ? defaultIncludeLashes : false);
    setFilename(
      `anatomia-${getGenderLabel(face.gender)}-${supportsFullBody && defaultIncludeBody ? 'character' : 'bust'}`
    );
    setExportedInfo(null);
    setSavedPath(null);
    setExportError(null);
  }, [
    open,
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
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    estimateExportOnBackend(
      {
        modelId,
        resolution,
        includeBody: supportsFullBody && includeBody,
        includeEars: supportsEars && includeEars,
        includeEyes: supportsEyes && includeEyes,
        includeBrows: supportsBrows && includeBrows,
        includeLashes: supportsLashes && includeLashes,
      },
      controller.signal
    )
      .then((stats) => {
        if (!controller.signal.aborted) {
          setEstimate(stats);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setEstimate(null);
        }
      });
    return () => controller.abort();
  }, [
    open,
    modelId,
    resolution,
    includeBody,
    includeEars,
    includeEyes,
    includeBrows,
    includeLashes,
    supportsFullBody,
    supportsEars,
    supportsEyes,
    supportsBrows,
    supportsLashes,
  ]);

  if (!open) return null;

  const isElectron = typeof window !== 'undefined' && Boolean(window.electronAPI?.isElectron);

  const handleExport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isExporting) return;

    const safeName = (filename.trim() || 'anatomia-character')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase();
    const objName = `${safeName}.obj`;

    setIsExporting(true);
    setExportError(null);
    setExportedInfo(null);
    setSavedPath(null);

    try {
      const result = await exportObjOnBackend({
        modelId,
        face,
        body,
        values: { ...face, ...body, ...extraValues },
        resolution,
        includeBody: supportsFullBody && includeBody,
        includeEars: supportsEars && includeEars,
        includeEyes: supportsEyes && includeEyes,
        includeBrows: supportsBrows && includeBrows,
        includeLashes: supportsLashes && includeLashes,
        includeMtl: supportsMtl && includeMtl,
        filename: objName,
      });

      const saveRes = await saveExportResult(result);
      if (saveRes.canceled) {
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
      setExportError(
        err instanceof Error ? err.message : 'Failed to export OBJ via Python backend.'
      );
    } finally {
      setIsExporting(false);
    }
  };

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
          <h2
            id="export-modal-title"
            className="font-display text-base font-semibold text-[#eceef2]"
          >
            Export Wavefront OBJ
          </h2>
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
                onChange={(e) => setFilename(e.target.value)}
                className="w-full bg-transparent px-3 py-2 text-sm text-[#eceef2] focus:outline-none"
                placeholder="anatomia-character"
              />
              <span className="pr-3 text-xs font-mono text-[#7c8391]">.obj</span>
            </div>
          </div>

          {/* Export Scope (capability-gated) */}
          {supportsFullBody && (
            <div className="flex flex-col gap-1.5">
              <span className="text-xs text-[#9ea4b0]">Export scope</span>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setIncludeBody(false)}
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
                  onClick={() => setIncludeBody(true)}
                  className={`flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer ${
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
              style={{ gridTemplateColumns: `repeat(${Math.min(4, availableResolutions.length)}, minmax(0, 1fr))` }}
            >
              {availableResolutions.map((resId) => {
                const meta = RESOLUTION_HINTS[resId] || { label: resId, hint: 'Preset' };
                const active = resolution === resId;
                return (
                  <button
                    key={resId}
                    type="button"
                    onClick={() => setResolution(resId)}
                    className={`flex flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer ${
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

          {/* Included Sub-meshes (capability-gated) */}
          <div className="flex flex-col gap-2">
            <span className="text-xs text-[#9ea4b0]">Included objects</span>
            <div className="flex flex-col divide-y divide-white/[0.06] rounded-lg border border-white/[0.08] bg-white/[0.02]">
              {supportsEars && (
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
              {supportsEyes && (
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
              {supportsBrows && (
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
              {supportsLashes && (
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
              {supportsMtl && (
                <label className="flex items-center justify-between px-3 py-2 text-xs text-[#eceef2] cursor-pointer">
                  <span>Include companion .mtl material file</span>
                  <input
                    type="checkbox"
                    checked={includeMtl}
                    onChange={(e) => setIncludeMtl(e.target.checked)}
                    className="accent-[#d98a5c] h-3.5 w-3.5"
                  />
                </label>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-[#89909e] border-t border-white/[0.07] pt-3">
            <span>
              {estimate
                ? `${estimate.vertices.toLocaleString()} verts · ${estimate.triangles.toLocaleString()} tris`
                : 'Calculating mesh size…'}
            </span>
            <span>{estimate ? `~${estimate.approxMB.toFixed(2)} MB` : '—'}</span>
          </div>

          {exportError && (
            <div className="rounded-lg border border-red-400/25 bg-red-500/10 px-3 py-2 text-xs text-red-200">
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
              disabled={isExporting}
              className="flex items-center gap-2 rounded-lg bg-[#d98a5c] px-4 py-2 text-xs font-semibold text-[#141518] hover:bg-[#e59a6e] disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-wait"
            >
              {isExporting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              <span>{isExporting ? 'Generating…' : isElectron ? 'Save OBJ…' : 'Download OBJ'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
