import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  FolderOpen,
  Info,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  DraftValidationDiagnostic,
  DraftValidationReport,
  ModelCatalogError,
  ModelDetail,
  ModelSummary,
} from '../../api/backendClient';
import {
  formatSaveReadinessLabel,
  formatValidationStatusLabel,
  resolveDiagnosticEditorTarget,
} from './draftLifecycle';

export interface DraftLifecyclePanelProps {
  selectedModelId: string | null;
  lastClosedModelId?: string | null;
  summary: ModelSummary | null;
  detail: ModelDetail | null;
  catalogError: ModelCatalogError | null;
  isDirty: boolean;
  validationReport: DraftValidationReport | null;
  validating: boolean;
  validationError: string | null;
  onValidateDraft?: (modelId: string) => Promise<DraftValidationReport | null>;
  onReloadDraft?: (modelId: string) => Promise<ModelDetail | null>;
  onCloseDraft?: () => void;
  onReopenDraft?: (modelId: string) => Promise<void> | void;
  onNavigateToSection?: (anchorId: string) => void;
}

function jumpToEditorAnchor(anchorId: string, onNavigateToSection?: (id: string) => void): void {
  onNavigateToSection?.(anchorId);
  if (typeof document !== 'undefined') {
    const el = document.getElementById(anchorId);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
}

export default function DraftLifecyclePanel({
  selectedModelId,
  lastClosedModelId = null,
  summary,
  detail,
  catalogError,
  isDirty,
  validationReport,
  validating,
  validationError,
  onValidateDraft,
  onReloadDraft,
  onCloseDraft,
  onReopenDraft,
  onNavigateToSection,
}: DraftLifecyclePanelProps) {
  const [reloading, setReloading] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<'close' | 'reload' | null>(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    setPendingAction(null);
    setReloadError(null);
  }, [selectedModelId]);

  useEffect(() => {
    if (!isDirty) {
      setPendingAction(null);
    }
  }, [isDirty]);

  const handleValidateClick = useCallback(async () => {
    if (!selectedModelId || !onValidateDraft || validating || inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setReloadError(null);
    try {
      await onValidateDraft(selectedModelId);
    } finally {
      inFlightRef.current = false;
    }
  }, [onValidateDraft, selectedModelId, validating]);

  const executeReload = useCallback(async () => {
    if (!selectedModelId || !onReloadDraft || reloading || inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setReloading(true);
    setReloadError(null);
    setPendingAction(null);
    try {
      await onReloadDraft(selectedModelId);
      if (onValidateDraft) {
        await onValidateDraft(selectedModelId);
      }
    } catch (err: unknown) {
      setReloadError(
        err instanceof Error ? err.message : `Unable to reload '${selectedModelId}'.`
      );
    } finally {
      setReloading(false);
      inFlightRef.current = false;
    }
  }, [onReloadDraft, onValidateDraft, reloading, selectedModelId]);

  const handleReloadClick = useCallback(() => {
    if (!selectedModelId || !onReloadDraft || reloading) return;
    if (isDirty) {
      setPendingAction('reload');
      return;
    }
    void executeReload();
  }, [executeReload, isDirty, onReloadDraft, reloading, selectedModelId]);

  const handleCloseClick = useCallback(() => {
    if (!selectedModelId || !onCloseDraft) return;
    if (isDirty) {
      setPendingAction('close');
      return;
    }
    setPendingAction(null);
    onCloseDraft();
  }, [isDirty, onCloseDraft, selectedModelId]);

  const handleConfirmPendingAction = useCallback(() => {
    if (pendingAction === 'close') {
      setPendingAction(null);
      onCloseDraft?.();
    } else if (pendingAction === 'reload') {
      void executeReload();
    }
  }, [executeReload, onCloseDraft, pendingAction]);

  const handleReopenClick = useCallback(async () => {
    if (!lastClosedModelId || !onReopenDraft || reopening || inFlightRef.current) {
      return;
    }
    inFlightRef.current = true;
    setReopening(true);
    setReloadError(null);
    try {
      await onReopenDraft(lastClosedModelId);
    } catch (err: unknown) {
      setReloadError(
        err instanceof Error ? err.message : `Unable to reopen '${lastClosedModelId}'.`
      );
    } finally {
      setReopening(false);
      inFlightRef.current = false;
    }
  }, [lastClosedModelId, onReopenDraft, reopening]);

  const matchedReport =
    validationReport && selectedModelId && validationReport.modelId === selectedModelId
      ? validationReport
      : null;

  const isUserDraft =
    (detail?.origin ?? summary?.origin ?? catalogError?.origin) === 'user-defined' &&
    (detail?.status ?? summary?.status ?? 'draft') === 'draft';

  const recoveryInfo = matchedReport?.recovery ?? null;
  const hasCorruption = Boolean(catalogError || recoveryInfo?.corrupted);
  const recoveryCode =
    recoveryInfo?.code ?? catalogError?.recoveryCode ?? catalogError?.code ?? null;
  const recoveryGuidance =
    (recoveryInfo?.guidance && recoveryInfo.guidance.length > 0
      ? recoveryInfo.guidance
      : catalogError?.guidance) ?? [];
  const recoverySnapshots =
    (recoveryInfo?.availableSnapshots && recoveryInfo.availableSnapshots.length > 0
      ? recoveryInfo.availableSnapshots
      : catalogError?.availableSnapshots) ?? [];
  const recoveryStaging =
    (recoveryInfo?.orphanedStaging && recoveryInfo.orphanedStaging.length > 0
      ? recoveryInfo.orphanedStaging
      : catalogError?.orphanedStaging) ?? [];

  const renderDiagnosticRow = (diag: DraftValidationDiagnostic, idx: number) => {
    const target = resolveDiagnosticEditorTarget(diag);
    const borderCls =
      diag.severity === 'error'
        ? 'border-red-400/30 bg-red-500/10 text-red-100'
        : diag.severity === 'warning'
          ? 'border-amber-400/30 bg-amber-500/10 text-amber-100'
          : 'border-sky-400/25 bg-sky-500/10 text-sky-100';
    return (
      <li
        key={`${diag.severity}:${diag.code}:${diag.path ?? ''}:${idx}`}
        className={`rounded-md border p-2 text-[11px] leading-relaxed ${borderCls}`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-wide opacity-90">
                {diag.code}
              </span>
              {diag.path && (
                <span className="truncate font-mono text-[10px] opacity-75">
                  {diag.path}
                </span>
              )}
            </div>
            <p className="mt-0.5 break-words">{diag.message}</p>
          </div>
          {target && (
            <button
              type="button"
              onClick={() => jumpToEditorAnchor(target.anchorId, onNavigateToSection)}
              className="inline-flex shrink-0 items-center gap-0.5 rounded border border-white/15 bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-medium text-[#eceef2] hover:bg-white/[0.14] transition-colors cursor-pointer"
              title={`Jump to ${target.label}`}
            >
              <span>{target.label}</span>
              <ArrowUpRight className="h-2.5 w-2.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </li>
    );
  };

  return (
    <section
      id="developer-draft-lifecycle-panel"
      aria-label="Draft validation and lifecycle"
      data-draft-lifecycle-panel="true"
      className="mb-4 rounded-xl border border-white/10 bg-white/[0.02] p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {matchedReport?.valid ? (
            <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-300" aria-hidden="true" />
          ) : hasCorruption || (matchedReport && !matchedReport.valid) ? (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-red-300" aria-hidden="true" />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#d98a5c]" aria-hidden="true" />
          )}
          <h2 className="font-display text-xs font-semibold uppercase tracking-wider text-[#eceef2] truncate">
            Draft Validation &amp; Lifecycle
          </h2>
        </div>

        {selectedModelId && (
          <span
            data-lifecycle-publish-badge="true"
            className="shrink-0 rounded-full border border-white/15 bg-white/[0.05] px-2 py-0.5 text-[10px] font-medium text-[#cfd4de]"
          >
            {isUserDraft
              ? 'Draft — Not Published'
              : (detail?.status ?? summary?.status ?? 'model')}
          </span>
        )}
      </div>

      {!selectedModelId ? (
        <div className="mt-2.5 space-y-2.5">
          <p className="text-[11px] leading-relaxed text-[#949aa6]">
            No model or draft is currently open. Select a model above or reopen your previous draft.
          </p>
          {lastClosedModelId && onReopenDraft && (
            <button
              type="button"
              disabled={reopening}
              aria-busy={reopening}
              onClick={() => void handleReopenClick()}
              className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[#d98a5c]/40 bg-[#d98a5c]/12 px-3 py-1.5 text-xs font-medium text-[#f1c4a8] hover:bg-[#d98a5c]/20 disabled:opacity-50 transition-colors cursor-pointer"
            >
              <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{reopening ? 'Reopening…' : `Reopen ${lastClosedModelId}`}</span>
            </button>
          )}
          {reloadError && (
            <p role="alert" className="text-[11px] text-red-300">
              {reloadError}
            </p>
          )}
        </div>
      ) : (
        <div className="mt-2.5 space-y-2.5">
          {/* Unsaved local vs committed state distinction */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="text-[#949aa6]">
              State:{' '}
              <strong
                data-draft-dirty-state={isDirty ? 'unsaved' : 'committed'}
                className={isDirty ? 'text-amber-200' : 'text-emerald-200'}
              >
                {isDirty ? 'Unsaved local edits' : 'Matches committed snapshot'}
              </strong>
            </span>
            {detail?.modelRevision && (
              <span
                className="font-mono text-[10px] text-[#8c93a0]"
                title={detail.modelRevision}
              >
                {detail.modelRevision.slice(0, 19)}…
              </span>
            )}
          </div>

          {/* Explicit lifecycle actions: Validate, Reload Latest, Close */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
            <button
              type="button"
              disabled={!onValidateDraft || validating || reloading}
              aria-busy={validating}
              onClick={() => void handleValidateClick()}
              className="inline-flex items-center justify-center gap-1 rounded-md border border-[#d98a5c]/40 bg-[#d98a5c]/12 px-2 py-1.5 text-[11px] font-medium text-[#f1c4a8] hover:bg-[#d98a5c]/20 disabled:opacity-50 transition-colors cursor-pointer"
            >
              <ShieldCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{validating ? 'Validating…' : 'Validate'}</span>
            </button>

            <button
              type="button"
              disabled={!onReloadDraft || reloading || validating}
              aria-busy={reloading}
              onClick={handleReloadClick}
              className="inline-flex items-center justify-center gap-1 rounded-md border border-white/15 bg-white/[0.04] px-2 py-1.5 text-[11px] font-medium text-[#eceef2] hover:bg-white/[0.1] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <RefreshCw
                className={`h-3 w-3 shrink-0 ${reloading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{reloading ? 'Reloading…' : 'Reload Latest'}</span>
            </button>

            <button
              type="button"
              disabled={!onCloseDraft || reloading}
              onClick={handleCloseClick}
              className="inline-flex items-center justify-center gap-1 rounded-md border border-white/15 bg-white/[0.04] px-2 py-1.5 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.1] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <X className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>Close</span>
            </button>
          </div>

          {/* Dirty-state confirmation for Close or Reload Latest */}
          {pendingAction && (
            <div
              role="alert"
              aria-label="Unsaved changes lifecycle confirmation"
              className="rounded-lg border border-amber-400/35 bg-amber-500/10 p-2.5 text-[11px] leading-relaxed text-amber-100"
            >
              <p className="font-semibold text-amber-200">
                {pendingAction === 'close'
                  ? 'Unsaved edits will be discarded on close'
                  : 'Reloading will discard unsaved local edits'}
              </p>
              <p className="mt-0.5 text-amber-100/90">
                Save or discard your changes first, or confirm to continue.
              </p>
              <div className="mt-2 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPendingAction(null)}
                  className="flex-1 rounded-md border border-white/15 bg-white/[0.04] px-2 py-1 text-[11px] font-medium text-[#eceef2] hover:bg-white/[0.1] cursor-pointer"
                >
                  Keep editing
                </button>
                <button
                  type="button"
                  onClick={handleConfirmPendingAction}
                  className="flex-1 rounded-md bg-amber-400/90 px-2 py-1 text-[11px] font-semibold text-[#141518] hover:bg-amber-300 cursor-pointer"
                >
                  {pendingAction === 'close' ? 'Discard & close' : 'Discard & reload'}
                </button>
              </div>
            </div>
          )}

          {(validationError || reloadError) && (
            <div
              role="alert"
              className="rounded-md border border-red-400/35 bg-red-500/10 p-2 text-[11px] text-red-100"
            >
              {validationError || reloadError}
            </div>
          )}

          {/* Non-destructive recovery diagnostics card for corrupted/broken drafts */}
          {hasCorruption && (
            <div
              role="alert"
              data-recovery-diagnostics="true"
              className="space-y-2 rounded-lg border border-red-400/40 bg-red-500/10 p-2.5 text-[11px] leading-relaxed text-red-100"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-300"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <p className="font-semibold text-red-200">
                    Recovery Diagnostics{recoveryCode ? ` · ${recoveryCode}` : ''}
                  </p>
                  {catalogError?.error && (
                    <p className="mt-0.5 text-red-100/90">{catalogError.error}</p>
                  )}
                  <p className="mt-1 text-[10px] text-red-200/80">
                    Anatomia did not automatically modify CURRENT or delete snapshots.
                  </p>
                </div>
              </div>

              {recoverySnapshots.length > 0 && (
                <p className="font-mono text-[10px] text-red-100/85">
                  Preserved snapshots: {recoverySnapshots.join(', ')}
                </p>
              )}
              {recoveryStaging.length > 0 && (
                <p className="font-mono text-[10px] text-amber-100/85">
                  Orphaned staging: {recoveryStaging.join(', ')}
                </p>
              )}
              {recoveryGuidance.length > 0 && (
                <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-red-100/90">
                  {recoveryGuidance.map((step, i) => (
                    <li key={i}>{step}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {/* Complete Validation & Save Readiness Report */}
          {matchedReport && (
            <div
              role="status"
              aria-live="polite"
              data-validation-status={matchedReport.status}
              className="space-y-2 rounded-lg border border-white/10 bg-[#141518]/60 p-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    matchedReport.status === 'valid'
                      ? 'bg-emerald-500/20 text-emerald-200'
                      : matchedReport.status === 'valid_with_warnings'
                        ? 'bg-amber-500/20 text-amber-200'
                        : 'bg-red-500/20 text-red-200'
                  }`}
                >
                  {formatValidationStatusLabel(matchedReport.status)}
                </span>
                <span
                  data-save-readiness={matchedReport.readiness.saveStatus}
                  className="text-[10px] font-medium text-[#cfd4de]"
                >
                  {formatSaveReadinessLabel(matchedReport.readiness)}
                </span>
              </div>

              <div className="flex items-center gap-3 text-[10px] text-[#949aa6]">
                <span>Errors: {matchedReport.summary.errorCount}</span>
                <span>Warnings: {matchedReport.summary.warningCount}</span>
                <span>Info: {matchedReport.summary.infoCount}</span>
              </div>

              {matchedReport.errors.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-red-200">
                    Blocking Errors ({matchedReport.errors.length})
                  </p>
                  <ul aria-label="Validation errors" className="space-y-1.5">
                    {matchedReport.errors.map(renderDiagnosticRow)}
                  </ul>
                </div>
              )}

              {matchedReport.warnings.length > 0 && (
                <div className="space-y-1">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-amber-200">
                    Warnings ({matchedReport.warnings.length})
                  </p>
                  <ul aria-label="Validation warnings" className="space-y-1.5">
                    {matchedReport.warnings.map(renderDiagnosticRow)}
                  </ul>
                </div>
              )}

              {matchedReport.info.length > 0 && (
                <details className="text-[11px] text-[#949aa6]">
                  <summary className="flex cursor-pointer items-center gap-1 text-[10px] font-medium text-[#b5bcc8]">
                    <Info className="h-3 w-3" aria-hidden="true" />
                    <span>Info ({matchedReport.info.length})</span>
                  </summary>
                  <ul aria-label="Validation info" className="mt-1.5 space-y-1.5">
                    {matchedReport.info.map(renderDiagnosticRow)}
                  </ul>
                </details>
              )}

              <p className="border-t border-white/5 pt-1.5 text-[10px] leading-relaxed text-[#848b98]">
                {matchedReport.readiness.publishingNote}
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
