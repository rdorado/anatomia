import { useId, useMemo } from 'react';
import { ChevronDown } from 'lucide-react';
import type {
  ModelCatalogError,
  ModelStatus,
  ModelSummary,
} from '../api/backendClient';
import {
  type ModelSelectionError,
  isModelSculptSupported,
} from '../workspaces/modelSelectionState';

export type ModelSelectorWorkspace = 'sculpt' | 'developer';

export interface ModelSelectorEntry {
  modelId: string;
  name: string;
  version: string | null;
  status: ModelStatus | null;
  selectable: boolean;
  unavailableReason: string | null;
  source: 'catalog' | 'error';
  errorCode?: string;
}

export interface ModelSelectorProps {
  workspace: ModelSelectorWorkspace;
  models: ModelSummary[];
  catalogErrors?: ModelCatalogError[];
  selectedModelId: string | null;
  onSelectModel: (modelId: string) => void;
  loading?: boolean;
  error?: string | null;
  selectionError?: ModelSelectionError | null;
  allowEmptySelection?: boolean;
  id?: string;
  label?: string;
  compact?: boolean;
  className?: string;
}

function humanizeErrorCode(code?: string): string {
  if (!code) return 'unavailable';
  return code.replace(/_/g, ' ');
}

function getDisplayName(summary: ModelSummary): string {
  const name = summary.name?.trim();
  if (name) return name;
  const label = summary.label?.trim();
  if (label) return label;
  return summary.modelId;
}

function getEffectiveStatus(summary: ModelSummary): ModelStatus {
  return summary.status ?? 'published';
}

/**
 * Derives workspace-appropriate selector entries strictly from backend catalog
 * responses without hardcoding model IDs or names.
 */
export function getModelSelectorEntries(
  workspace: ModelSelectorWorkspace,
  models: ModelSummary[],
  catalogErrors: ModelCatalogError[] = []
): ModelSelectorEntry[] {
  if (workspace === 'sculpt') {
    return models
      .filter(
        (m) =>
          getEffectiveStatus(m) === 'published' &&
          m.available !== false &&
          isModelSculptSupported(m)
      )
      .map((m) => ({
        modelId: m.modelId,
        name: getDisplayName(m),
        version: m.modelVersion || null,
        status: getEffectiveStatus(m),
        selectable: true,
        unavailableReason: null,
        source: 'catalog' as const,
      }));
  }

  const catalogEntries: ModelSelectorEntry[] = models.map((m) => {
    const status = getEffectiveStatus(m);
    const available = m.available !== false;
    return {
      modelId: m.modelId,
      name: getDisplayName(m),
      version: m.modelVersion || null,
      status,
      selectable: available,
      unavailableReason: available ? null : 'Unavailable',
      source: 'catalog' as const,
    };
  });

  const seenIds = new Set(catalogEntries.map((e) => e.modelId));
  const errorEntries: ModelSelectorEntry[] = [];
  for (const err of catalogErrors) {
    // Preserve distinct catalog error descriptors (e.g., plugin_unavailable, invalid_model)
    const key = seenIds.has(err.modelId) ? `${err.modelId}::${err.code}` : err.modelId;
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    errorEntries.push({
      modelId: err.modelId,
      name: err.modelId,
      version: null,
      status: null,
      selectable: false,
      unavailableReason: err.error || `Model ${humanizeErrorCode(err.code)}`,
      source: 'error',
      errorCode: err.code,
    });
  }

  return [...catalogEntries, ...errorEntries];
}

export function formatModelOptionLabel(
  entry: ModelSelectorEntry,
  workspace: ModelSelectorWorkspace
): string {
  const parts: string[] = [entry.name];
  if (entry.version) {
    parts.push(`v${entry.version}`);
  }
  if (workspace === 'developer' && entry.status) {
    parts.push(entry.status);
  }
  if (!entry.selectable) {
    const reason =
      entry.source === 'error'
        ? humanizeErrorCode(entry.errorCode)
        : 'unavailable';
    parts.push(reason);
  }
  return parts.join(' · ');
}

export default function ModelSelector({
  workspace,
  models,
  catalogErrors = [],
  selectedModelId,
  onSelectModel,
  loading = false,
  error = null,
  selectionError = null,
  allowEmptySelection = workspace === 'developer',
  id,
  label = 'Model',
  compact = false,
  className = '',
}: ModelSelectorProps) {
  const generatedId = useId();
  const selectId = id ?? generatedId;
  const helperId = `${selectId}-status`;

  const entries = useMemo(
    () => getModelSelectorEntries(workspace, models, catalogErrors),
    [workspace, models, catalogErrors]
  );

  const selectableEntries = useMemo(
    () => entries.filter((entry) => entry.selectable),
    [entries]
  );

  const hasValidSelection =
    selectedModelId === null
      ? allowEmptySelection
      : entries.some((entry) => entry.modelId === selectedModelId && entry.selectable);

  const selectedEntry = useMemo(
    () =>
      selectedModelId
        ? entries.find((entry) => entry.modelId === selectedModelId) ?? null
        : null,
    [entries, selectedModelId]
  );

  const showInvalidSelectedOption =
    !loading &&
    selectedModelId !== null &&
    !entries.some((entry) => entry.modelId === selectedModelId);

  const hasApiError = Boolean(error);
  const hasEmptyCatalog = !loading && !hasApiError && selectableEntries.length === 0;
  const isDisabled =
    loading || (hasApiError && entries.length === 0) || hasEmptyCatalog;

  const isInvalid = Boolean(
    selectionError || (selectedModelId !== null && !loading && !hasValidSelection)
  );

  let statusText: string | null = null;
  let statusTone: 'muted' | 'error' = 'muted';

  if (loading) {
    statusText = 'Loading models…';
  } else if (selectionError) {
    statusText = selectionError.message;
    statusTone = 'error';
  } else if (hasApiError) {
    statusText = error;
    statusTone = 'error';
  } else if (showInvalidSelectedOption && selectedModelId) {
    statusText = `Selected model '${selectedModelId}' is missing or unavailable.`;
    statusTone = 'error';
  } else if (selectedEntry && !selectedEntry.selectable) {
    statusText =
      selectedEntry.unavailableReason ??
      `Selected model '${selectedEntry.name}' is unavailable.`;
    statusTone = 'error';
  } else if (hasEmptyCatalog) {
    statusText =
      workspace === 'sculpt'
        ? 'No published models available.'
        : 'No models available in catalog.';
  } else if (workspace === 'developer' && catalogErrors.length > 0) {
    statusText = `${catalogErrors.length} catalog ${
      catalogErrors.length === 1 ? 'entry' : 'entries'
    } unavailable.`;
  }

  const metadataSummary = useMemo(() => {
    if (!selectedEntry || compact) return null;
    const parts: string[] = [];
    if (selectedEntry.version) parts.push(`v${selectedEntry.version}`);
    if (workspace === 'developer' && selectedEntry.status) {
      parts.push(selectedEntry.status);
    }
    if (!selectedEntry.selectable) {
      parts.push(humanizeErrorCode(selectedEntry.errorCode));
    }
    return parts.length > 0 ? parts.join(' · ') : null;
  }, [compact, selectedEntry, workspace]);

  const currentValue = selectedModelId ?? '';

  return (
    <div className={`flex flex-col gap-1 ${compact ? 'min-w-[180px]' : 'w-full'} ${className}`}>
      <div
        className={`flex ${
          compact ? 'items-center gap-2' : 'items-baseline justify-between gap-2'
        }`}
      >
        <label
          htmlFor={selectId}
          className={`${
            compact ? 'text-[11px]' : 'text-xs'
          } font-medium text-[#b5bbc6] whitespace-nowrap shrink-0`}
        >
          {label}
        </label>
        {metadataSummary && (
          <span className="text-[11px] text-[#8c93a0] truncate">{metadataSummary}</span>
        )}
      </div>

      <div className="relative">
        <select
          id={selectId}
          value={currentValue}
          disabled={isDisabled}
          aria-busy={loading}
          aria-invalid={isInvalid}
          aria-describedby={statusText ? helperId : undefined}
          onChange={(e) => {
            const nextValue = e.target.value;
            if (!nextValue) return;
            onSelectModel(nextValue);
          }}
          className={`w-full appearance-none rounded-lg border bg-[#141518] pr-8 text-xs font-medium text-[#eceef2] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#d98a5c] focus-visible:ring-offset-1 focus-visible:ring-offset-[#141518] ${
            compact ? 'py-1.5 pl-2.5' : 'py-2 pl-3'
          } ${
            isInvalid
              ? 'border-red-400/50'
              : 'border-white/10 hover:border-white/20'
          } ${isDisabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
        >
          {loading && (
            <option value={currentValue}>Loading models…</option>
          )}

          {!loading && allowEmptySelection && (
            <option value="" disabled={selectedModelId !== null}>
              Select a model…
            </option>
          )}

          {!loading && hasApiError && entries.length === 0 && (
            <option value={currentValue}>Unable to load catalog</option>
          )}

          {!loading && !hasApiError && entries.length === 0 && (
            <option value={currentValue}>
              {workspace === 'sculpt'
                ? 'No published models'
                : 'No models available'}
            </option>
          )}

          {showInvalidSelectedOption && selectedModelId && (
            <option value={selectedModelId} disabled>
              {`${selectedModelId} · unavailable`}
            </option>
          )}

          {!loading &&
            entries.map((entry, idx) => (
              <option
                key={`${entry.source}-${entry.modelId}-${entry.errorCode ?? idx}`}
                value={entry.modelId}
                disabled={!entry.selectable}
                title={entry.unavailableReason ?? undefined}
              >
                {formatModelOptionLabel(entry, workspace)}
              </option>
            ))}
        </select>

        <ChevronDown
          aria-hidden="true"
          className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8c93a0]"
        />
      </div>

      {statusText && (
        <p
          id={helperId}
          role={statusTone === 'error' ? 'alert' : 'status'}
          className={`text-[11px] leading-snug ${
            statusTone === 'error' ? 'text-red-300' : 'text-[#8c93a0]'
          }`}
        >
          {statusText}
        </p>
      )}
    </div>
  );
}
