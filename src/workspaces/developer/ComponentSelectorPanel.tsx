import {
  AlertTriangle,
  Crosshair,
  Eye,
  EyeOff,
  Focus,
  Layers,
  Loader2,
} from 'lucide-react';
import type {
  ModelCatalogError,
  ModelDetail,
  ModelSummary,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';
import {
  discoverModelComponents,
  resolveComponentGenerationPlan,
} from './developerComponents';

export interface ComponentSelectorPanelProps {
  selectedModelId: string | null;
  summary: ModelSummary | null;
  detail: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
  loading?: boolean;
  error?: string | null;
  visibleComponentIds: readonly string[];
  activeComponentId: string | null;
  componentError?: string | null;
  onToggleVisibility?: (componentId: string) => void;
  onShowAll?: () => void;
  onHideAll?: () => void;
  onSoloComponent?: (componentId: string) => void;
  onSelectActiveComponent?: (componentId: string) => void;
  onReframePreview?: () => void;
}

export default function ComponentSelectorPanel({
  selectedModelId,
  summary,
  detail,
  catalogError = null,
  selectionError = null,
  loading = false,
  error = null,
  visibleComponentIds,
  activeComponentId,
  componentError = null,
  onToggleVisibility,
  onShowAll,
  onHideAll,
  onSoloComponent,
  onSelectActiveComponent,
  onReframePreview,
}: ComponentSelectorPanelProps) {
  const components = discoverModelComponents(detail, summary);
  const labelById = new Map(components.map((c) => [c.id, c.label || c.id]));
  const plan = resolveComponentGenerationPlan(components, visibleComponentIds);
  const visibleSet = new Set(plan.requestedVisibleIds);
  const dependencyOnlySet = new Set(plan.dependencyOnlyComponentIds);

  const blockingModelError =
    catalogError?.error ?? selectionError?.message ?? error ?? null;

  const allVisible =
    components.length > 0 && visibleSet.size === components.length;
  const noneVisible = visibleSet.size === 0;

  return (
    <section
      aria-label="Developer Mode component selector"
      className="mb-4 border-b border-white/10 pb-4"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Layers className="h-3.5 w-3.5 text-[#d98a5c]" />
          <h2 className="font-display text-xs font-semibold uppercase tracking-wider text-[#d98a5c]">
            Components
          </h2>
        </div>
        {selectedModelId && components.length > 0 && (
          <span className="font-mono text-[10px] text-[#949aa6]">
            {visibleSet.size} / {components.length} visible
          </span>
        )}
      </div>

      {!selectedModelId ? (
        <p className="rounded-lg border border-white/5 bg-white/[0.02] px-3 py-2.5 text-[11px] leading-relaxed text-[#8c93a0]">
          Select a model to inspect and preview its components.
        </p>
      ) : blockingModelError ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-500/10 px-3 py-2.5 text-[11px] text-red-200"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-300" />
          <span>{blockingModelError}</span>
        </div>
      ) : loading && components.length === 0 ? (
        <div
          aria-busy="true"
          className="flex items-center gap-2 rounded-lg border border-white/5 bg-white/[0.02] px-3 py-2.5 text-[11px] text-[#9aa1ad]"
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin text-[#d98a5c]" />
          <span>Loading model components...</span>
        </div>
      ) : components.length === 0 ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-amber-400/25 bg-amber-500/10 px-3 py-2.5 text-[11px] text-amber-200"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
          <span>
            {componentError ||
              'This model defines no previewable components.'}
          </span>
        </div>
      ) : (
        <>
          <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={allVisible}
              onClick={() => onShowAll?.()}
              className="flex flex-1 min-w-[76px] items-center justify-center gap-1 rounded-md border border-white/10 bg-white/[0.03] px-2 py-1.5 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-40 transition-colors cursor-pointer"
            >
              <Eye className="h-3 w-3 shrink-0" />
              <span>Show All</span>
            </button>
            <button
              type="button"
              disabled={noneVisible}
              onClick={() => onHideAll?.()}
              className="flex flex-1 min-w-[76px] items-center justify-center gap-1 rounded-md border border-white/10 bg-white/[0.03] px-2 py-1.5 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-40 transition-colors cursor-pointer"
            >
              <EyeOff className="h-3 w-3 shrink-0" />
              <span>Hide All</span>
            </button>
            <button
              type="button"
              disabled={noneVisible}
              onClick={() => onReframePreview?.()}
              title="Frame visible components in the 3D viewport"
              aria-label="Frame visible components"
              className="flex min-w-[72px] items-center justify-center gap-1 rounded-md border border-white/10 bg-white/[0.03] px-2.5 py-1.5 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-40 transition-colors cursor-pointer"
            >
              <Focus className="h-3 w-3 shrink-0" />
              <span>Frame</span>
            </button>
          </div>

          {componentError && (
            <div
              role="alert"
              className="mb-2.5 flex items-start gap-2 rounded-lg border border-red-400/25 bg-red-500/10 px-3 py-2 text-[11px] text-red-200"
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-300" />
              <span>{componentError}</span>
            </div>
          )}

          <div
            role="list"
            aria-label="Model components"
            className="space-y-1.5"
          >
            {components.map((comp) => {
              const isVisible = visibleSet.has(comp.id);
              const isActive = activeComponentId === comp.id;
              const isDependencyOnly = dependencyOnlySet.has(comp.id);
              const displayLabel = comp.label || comp.id;

              return (
                <div
                  key={comp.id}
                  role="listitem"
                  data-component-id={comp.id}
                  data-visible={isVisible ? 'true' : 'false'}
                  data-active={isActive ? 'true' : 'false'}
                  className={`rounded-lg border px-2.5 py-2 transition-colors ${
                    isActive
                      ? 'border-[#d98a5c]/55 bg-[#d98a5c]/10'
                      : 'border-white/8 bg-white/[0.025] hover:border-white/15'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isVisible}
                        aria-label={`Toggle visibility for ${displayLabel}`}
                        onChange={() => onToggleVisibility?.(comp.id)}
                        className="h-3.5 w-3.5 shrink-0 accent-[#d98a5c] cursor-pointer"
                      />
                      <span className="min-w-0 truncate text-xs font-medium text-[#e4e7ee]">
                        {displayLabel}
                      </span>
                      {comp.label && comp.label !== comp.id && (
                        <span className="shrink-0 font-mono text-[10px] text-[#7c8390]">
                          {comp.id}
                        </span>
                      )}
                    </label>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onSoloComponent?.(comp.id)}
                        aria-label={`Show only ${displayLabel}`}
                        title={`Show only ${displayLabel}`}
                        className="rounded border border-white/10 bg-white/[0.03] px-1.5 py-0.5 text-[10px] font-medium text-[#aeb5c2] hover:bg-white/[0.09] hover:text-white transition-colors cursor-pointer"
                      >
                        Only
                      </button>
                      <button
                        type="button"
                        aria-pressed={isActive}
                        aria-label={`Set ${displayLabel} as active component`}
                        title={
                          isActive
                            ? `${displayLabel} is the active component`
                            : `Set ${displayLabel} as active component without hiding other visible components`
                        }
                        onClick={() => onSelectActiveComponent?.(comp.id)}
                        className={`flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium transition-colors cursor-pointer ${
                          isActive
                            ? 'border-[#d98a5c]/60 bg-[#d98a5c]/20 text-[#f5cbb2]'
                            : 'border-white/10 bg-white/[0.03] text-[#aeb5c2] hover:bg-white/[0.09] hover:text-white'
                        }`}
                      >
                        <Crosshair className="h-2.5 w-2.5 shrink-0" />
                        <span>{isActive ? 'Active' : 'Target'}</span>
                      </button>
                    </div>
                  </div>

                  <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 pl-5 text-[10px] text-[#8c93a0]">
                    <span>{comp.optional ? 'Optional' : 'Required'}</span>
                    {comp.dependencies.length > 0 && (
                      <span className="truncate">
                        Depends on:{' '}
                        <span className="font-mono text-[#aeb5c2]">
                          {comp.dependencies
                            .map((depId) => labelById.get(depId) || depId)
                            .join(', ')}
                        </span>
                      </span>
                    )}
                    {isDependencyOnly && (
                      <span className="text-[#d98a5c]">
                        Resolved internally
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {noneVisible && (
            <p className="mt-2.5 rounded-lg border border-white/5 bg-white/[0.02] px-3 py-2 text-[11px] text-[#8c93a0]">
              All components are hidden. Enable one or more components to preview in the 3D viewport.
            </p>
          )}
        </>
      )}
    </section>
  );
}
