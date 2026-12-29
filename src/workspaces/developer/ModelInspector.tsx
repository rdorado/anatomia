import type {
  CategorySchema,
  ComponentDescriptorSchema,
  ModelCatalogError,
  ModelDetail,
  ModelSummary,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';

export interface ModelInspectorProps {
  selectedModelId: string | null;
  summary?: ModelSummary | null;
  detail?: ModelDetail | null;
  catalogError?: ModelCatalogError | null;
  selectionError?: ModelSelectionError | null;
  loading?: boolean;
  error?: string | null;
}

export interface CapabilityEntry {
  key: string;
  label: string;
  value: string;
  enabled: boolean;
}

export function formatCapabilityLabel(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function extractCapabilityEntries(
  capabilities: Record<string, unknown> | undefined | null
): CapabilityEntry[] {
  if (!capabilities || typeof capabilities !== 'object') return [];
  return Object.entries(capabilities)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, raw]) => {
      if (typeof raw === 'boolean') {
        return {
          key,
          label: formatCapabilityLabel(key),
          value: raw ? 'Supported' : 'Unsupported',
          enabled: raw,
        };
      }
      const strVal =
        raw === null || raw === undefined
          ? 'None'
          : Array.isArray(raw)
            ? raw.join(', ')
            : String(raw);
      return {
        key,
        label: formatCapabilityLabel(key),
        value: strVal,
        enabled: Boolean(raw),
      };
    });
}

export function formatOriginLabel(origin?: string | null): string | null {
  if (!origin || !origin.trim()) return null;
  const normalized = origin.trim().toLowerCase();
  if (normalized === 'packaged') return 'Packaged';
  if (normalized === 'user-defined' || normalized === 'user_defined' || normalized === 'user') {
    return 'User-defined';
  }
  return origin.trim();
}

function getSortedCategories(detail?: ModelDetail | null): CategorySchema[] {
  if (!detail?.categories || !Array.isArray(detail.categories)) return [];
  return [...detail.categories].sort((a, b) => {
    if (a.group !== b.group) return a.group.localeCompare(b.group);
    if (a.order !== b.order) return a.order - b.order;
    return a.id.localeCompare(b.id);
  });
}

function getParameterCountsByCategory(detail?: ModelDetail | null): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!detail?.parameters || !Array.isArray(detail.parameters)) return counts;
  for (const param of detail.parameters) {
    counts[param.category] = (counts[param.category] ?? 0) + 1;
  }
  return counts;
}

export default function ModelInspector({
  selectedModelId,
  summary = null,
  detail = null,
  catalogError = null,
  selectionError = null,
  loading = false,
  error = null,
}: ModelInspectorProps) {
  const isPluginUnavailable =
    catalogError?.code === 'plugin_unavailable' ||
    summary?.available === false;

  const isInvalidModel =
    catalogError?.code === 'invalid_model' ||
    catalogError?.code === 'duplicate_model_id' ||
    selectionError?.reason === 'invalid' ||
    selectionError?.reason === 'missing';

  const alertMessages: string[] = [];
  if (selectionError?.message) {
    alertMessages.push(selectionError.message);
  }
  if (catalogError?.error && !alertMessages.includes(catalogError.error)) {
    alertMessages.push(catalogError.error);
  } else if (summary?.available === false) {
    const unavailableMsg = `Model '${summary.modelId}' is marked unavailable (plugin or runtime dependency missing).`;
    if (!alertMessages.includes(unavailableMsg)) {
      alertMessages.push(unavailableMsg);
    }
  }
  if (error && !alertMessages.includes(error)) {
    alertMessages.push(error);
  }

  const hasMetadata = Boolean(detail || summary);
  const modelName =
    detail?.name?.trim() ||
    detail?.label?.trim() ||
    summary?.name?.trim() ||
    summary?.label?.trim() ||
    selectedModelId ||
    'Unknown model';
  const modelId = detail?.modelId || summary?.modelId || selectedModelId || '';
  const modelVersion = detail?.modelVersion || summary?.modelVersion || null;
  const description = detail?.description?.trim() || summary?.description?.trim() || null;
  const status = detail?.status || summary?.status || null;
  const originLabel = formatOriginLabel(detail?.origin ?? summary?.origin);
  const pluginId = detail?.plugin || summary?.plugin || null;
  const derivedFrom = detail?.derivedFrom ?? summary?.derivedFrom ?? null;
  const sourceModelId =
    derivedFrom?.modelId ?? detail?.sourceModelId ?? summary?.sourceModelId ?? null;
  const sourceModelVersion =
    derivedFrom?.modelVersion ??
    detail?.sourceModelVersion ??
    summary?.sourceModelVersion ??
    null;
  const sourceDraftId =
    derivedFrom?.draftId ?? detail?.sourceDraftId ?? summary?.sourceDraftId ?? null;
  const tags: string[] = Array.isArray(detail?.tags)
    ? detail.tags
    : Array.isArray(summary?.tags)
      ? summary.tags
      : [];

  const components: ComponentDescriptorSchema[] =
    detail?.components && detail.components.length > 0
      ? detail.components
      : summary?.components && summary.components.length > 0
        ? summary.components
        : [];
  const componentIds = detail?.componentIds ?? summary?.componentIds ?? [];
  const categories = getSortedCategories(detail);
  const paramCounts = getParameterCountsByCategory(detail);
  const modelCapabilities = extractCapabilityEntries(
    detail?.capabilities ?? summary?.capabilities
  );
  const enabledModelCaps = modelCapabilities.filter((c) => c.enabled);

  return (
    <section
      aria-label="Model inspector"
      aria-busy={loading}
      className="border-b border-white/10 pb-4 mb-4"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="font-display text-xs font-semibold tracking-wide text-[#d98a5c]">
          Model Inspector
        </h2>
        <span className="text-[11px] text-[#8c93a0]">Read-only</span>
      </div>

      {!selectedModelId && alertMessages.length === 0 && (
        <p role="status" className="mt-2.5 text-xs leading-relaxed text-[#949aa6]">
          No model selected. Choose a model above to inspect its metadata, components, parameter
          categories, and capabilities.
        </p>
      )}

      {alertMessages.length > 0 && (
        <div
          role="alert"
          className="mt-2.5 rounded-lg border border-red-400/30 bg-[#26181b]/80 px-3 py-2 text-[11px] leading-relaxed text-red-200"
        >
          <p className="font-medium text-red-100">
            {isPluginUnavailable
              ? 'Unavailable plugin'
              : isInvalidModel
                ? 'Invalid or missing model'
                : 'Unable to load model metadata'}
          </p>
          {alertMessages.map((msg, idx) => (
            <p key={idx} className="mt-1">
              {msg}
            </p>
          ))}
        </div>
      )}

      {selectedModelId && loading && (
        <p role="status" className="mt-2.5 text-xs text-[#949aa6]">
          Loading metadata for <span className="font-mono text-[#cfd4de]">{selectedModelId}</span>…
        </p>
      )}

      {selectedModelId && !loading && !hasMetadata && alertMessages.length === 0 && (
        <p role="status" className="mt-2.5 text-xs leading-relaxed text-[#949aa6]">
          Metadata for <span className="font-mono text-[#cfd4de]">{selectedModelId}</span> is
          currently unavailable.
        </p>
      )}

      {selectedModelId && hasMetadata && (
        <div className="mt-3 space-y-4">
          {/* Primary Identity & Summary */}
          <div>
            <h3 className="text-sm font-semibold text-[#eceef2]">{modelName}</h3>
            <p className="mt-0.5 text-[11px] text-[#8c93a0]">
              <span className="font-mono">{modelId}</span>
              <span aria-hidden="true"> · </span>
              <span className="font-mono tabular-nums">
                {modelVersion ? `v${modelVersion}` : 'Version unavailable'}
              </span>
              <span aria-hidden="true"> · </span>
              <span>{status ? status : 'Status unknown'}</span>
            </p>
            <p className="mt-2 text-xs leading-relaxed text-[#a8aeb9]">
              {description ?? 'No description provided.'}
            </p>
          </div>

          {/* Core Metadata Definition List */}
          <dl className="space-y-1.5 border-t border-white/[0.07] pt-3 text-[11px]">
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[#8c93a0]">Model ID</dt>
              <dd className="font-mono text-[#cfd4de] truncate">{modelId}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[#8c93a0]">Version</dt>
              <dd className="font-mono tabular-nums text-[#cfd4de]">
                {modelVersion ?? 'Unavailable'}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <dt className="text-[#8c93a0]">Status</dt>
              <dd className="text-[#cfd4de] capitalize">{status ?? 'Unknown'}</dd>
            </div>
            {pluginId && (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-[#8c93a0]">Family plugin</dt>
                <dd className="font-mono text-[#cfd4de] truncate">{pluginId}</dd>
              </div>
            )}
            {originLabel && (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-[#8c93a0]">Origin</dt>
                <dd className="text-[#cfd4de]">{originLabel}</dd>
              </div>
            )}
            {sourceModelId && (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-[#8c93a0]">Based on</dt>
                <dd className="font-mono text-[#cfd4de] truncate">
                  {sourceModelVersion ? `${sourceModelId} · v${sourceModelVersion}` : sourceModelId}
                  {sourceDraftId ? ` (${sourceDraftId})` : ''}
                </dd>
              </div>
            )}
            {tags.length > 0 && (
              <div className="flex items-baseline justify-between gap-3">
                <dt className="text-[#8c93a0] shrink-0">Tags</dt>
                <dd className="text-[#cfd4de] text-right">{tags.join(' · ')}</dd>
              </div>
            )}
          </dl>

          {/* Components */}
          <div className="border-t border-white/[0.07] pt-3">
            <div className="flex items-baseline justify-between gap-2">
              <h4 className="text-xs font-medium text-[#dce0e8]">Components</h4>
              <span className="font-mono tabular-nums text-[11px] text-[#8c93a0]">
                {components.length > 0 ? components.length : componentIds.length}
              </span>
            </div>

            {components.length > 0 ? (
              <ul className="mt-2 space-y-2.5">
                {components.map((comp) => {
                  const compCaps = extractCapabilityEntries(comp.capabilities).filter(
                    (c) => c.enabled
                  );
                  return (
                    <li
                      key={comp.id}
                      className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-2.5"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-xs font-medium text-[#eceef2]">{comp.label}</span>
                        <span className="font-mono text-[10px] text-[#8c93a0]">{comp.id}</span>
                      </div>
                      <dl className="mt-1.5 space-y-1 text-[11px]">
                        <div className="flex items-baseline justify-between gap-2">
                          <dt className="text-[#8c93a0]">Plugin</dt>
                          <dd className="font-mono text-[#cfd4de] truncate">{comp.plugin}</dd>
                        </div>
                        <div className="flex items-baseline justify-between gap-2">
                          <dt className="text-[#8c93a0]">Dependencies</dt>
                          <dd className="font-mono text-[#cfd4de] text-right">
                            {comp.dependencies.length > 0
                              ? comp.dependencies.join(', ')
                              : 'None'}
                          </dd>
                        </div>
                        <div className="flex items-baseline justify-between gap-2">
                          <dt className="text-[#8c93a0] shrink-0">Capabilities</dt>
                          <dd className="text-[#cfd4de] text-right">
                            {compCaps.length > 0
                              ? compCaps.map((c) => c.label).join(' · ')
                              : 'None'}
                          </dd>
                        </div>
                      </dl>
                    </li>
                  );
                })}
              </ul>
            ) : componentIds.length > 0 ? (
              <p className="mt-1.5 font-mono text-[11px] text-[#cfd4de]">
                {componentIds.join(' · ')}
              </p>
            ) : (
              <p className="mt-1.5 text-[11px] text-[#8c93a0]">
                No component metadata available.
              </p>
            )}
          </div>

          {/* Parameter Categories */}
          <div className="border-t border-white/[0.07] pt-3">
            <div className="flex items-baseline justify-between gap-2">
              <h4 className="text-xs font-medium text-[#dce0e8]">Parameter Categories</h4>
              <span className="font-mono tabular-nums text-[11px] text-[#8c93a0]">
                {categories.length}
              </span>
            </div>

            {loading && !detail ? (
              <p className="mt-1.5 text-[11px] text-[#8c93a0]">Loading categories…</p>
            ) : categories.length > 0 ? (
              <ul className="mt-2 space-y-1">
                {categories.map((cat) => {
                  const count = paramCounts[cat.id] ?? 0;
                  return (
                    <li
                      key={`${cat.group}-${cat.id}`}
                      className="flex items-baseline justify-between gap-2 text-[11px]"
                    >
                      <span className="text-[#cfd4de] truncate">
                        {cat.label}
                        <span className="text-[#7c8390]"> · {cat.component}</span>
                      </span>
                      <span className="font-mono tabular-nums text-[#8c93a0] shrink-0">
                        {count}
                      </span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="mt-1.5 text-[11px] text-[#8c93a0]">
                No parameter categories declared.
              </p>
            )}
          </div>

          {/* Model Capabilities */}
          <div className="border-t border-white/[0.07] pt-3">
            <div className="flex items-baseline justify-between gap-2">
              <h4 className="text-xs font-medium text-[#dce0e8]">Model Capabilities</h4>
              <span className="font-mono tabular-nums text-[11px] text-[#8c93a0]">
                {enabledModelCaps.length}/{modelCapabilities.length}
              </span>
            </div>

            {modelCapabilities.length > 0 ? (
              <p className="mt-1.5 text-[11px] leading-relaxed text-[#cfd4de]">
                {enabledModelCaps.length > 0
                  ? enabledModelCaps.map((c) => c.label).join(' · ')
                  : 'No enabled capabilities.'}
              </p>
            ) : (
              <p className="mt-1.5 text-[11px] text-[#8c93a0]">
                No capabilities declared.
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
