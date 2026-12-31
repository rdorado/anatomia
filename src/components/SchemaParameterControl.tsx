import type { ModelParameterValue, ParameterSchema } from '../api/backendClient';

function formatNumericValue(val: number, def: ParameterSchema): string {
  const min = def.min ?? 0;
  if (def.type === 'integer') {
    return `${Math.round(val)}${def.unit ? ` ${def.unit}` : ''}`;
  }
  if (def.unit) {
    return `${val.toFixed(2)} ${def.unit}`;
  }
  if (min < 0) {
    const n = Math.round(val * 100);
    return n > 0 ? `+${n}` : `${n}`;
  }
  return `${Math.round(val * 100)}%`;
}

export function isParameterVisible(
  def: ParameterSchema,
  allValues: Record<string, ModelParameterValue>
): boolean {
  if (!def.visibleWhen) return true;
  for (const [depKey, expected] of Object.entries(def.visibleWhen)) {
    const actual = allValues[depKey];
    if (Array.isArray(expected)) {
      if (!expected.includes(actual)) return false;
    } else if (expected !== null && typeof expected === 'object') {
      const rule = expected as Record<string, unknown>;
      if ('equals' in rule && actual !== rule.equals) return false;
      if ('not' in rule && actual === rule.not) return false;
      if ('in' in rule && Array.isArray(rule.in) && !rule.in.includes(actual)) return false;
      if ('min' in rule && typeof rule.min === 'number') {
        if (typeof actual !== 'number' || actual < rule.min) return false;
      }
      if ('max' in rule && typeof rule.max === 'number') {
        if (typeof actual !== 'number' || actual > rule.max) return false;
      }
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

function valuesEqual(a: ModelParameterValue, b: ModelParameterValue): boolean {
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) <= 0.005;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= 0.005);
  }
  return a === b;
}

export interface ParameterDeprecationNotice {
  badgeText: string;
  replacementId: string | null;
  replacementDisplay: string | null;
  shortText: string;
  helpText: string;
}

export function getParameterDeprecationNotice(
  def: Pick<ParameterSchema, 'deprecated' | 'replacementParameter'>,
  replacementLabel?: string | null
): ParameterDeprecationNotice | null {
  if (!def.deprecated) return null;
  const replacementId =
    typeof def.replacementParameter === 'string' && def.replacementParameter.trim().length > 0
      ? def.replacementParameter.trim()
      : null;
  const cleanLabel =
    typeof replacementLabel === 'string' && replacementLabel.trim().length > 0
      ? replacementLabel.trim()
      : null;
  const replacementDisplay = replacementId
    ? cleanLabel && cleanLabel !== replacementId
      ? `${cleanLabel} (${replacementId})`
      : replacementId
    : null;
  const shortText = replacementDisplay
    ? `Use ${replacementDisplay}`
    : 'Deprecated · kept for compatibility';
  const helpText = replacementDisplay
    ? `Deprecated parameter. Recommended replacement: ${replacementDisplay}. Current value, presets, and undo history remain active.`
    : 'Deprecated parameter. Current value, presets, and undo history remain active.';
  return {
    badgeText: 'Deprecated',
    replacementId,
    replacementDisplay,
    shortText,
    helpText,
  };
}

interface SchemaParameterControlProps {
  def: ParameterSchema;
  value: ModelParameterValue;
  onChange: (value: ModelParameterValue) => void;
  onReset: () => void;
  replacementLabel?: string | null;
}

export default function SchemaParameterControl({
  def,
  value,
  onChange,
  onReset,
  replacementLabel = null,
}: SchemaParameterControlProps) {
  const isModified = !valuesEqual(value, def.default);
  const deprecationNotice = getParameterDeprecationNotice(def, replacementLabel);
  const baseTooltip = def.description
    ? `${def.description} (double-click to reset)`
    : 'Double-click to reset';
  const tooltip = deprecationNotice
    ? `${deprecationNotice.helpText} ${baseTooltip}`
    : baseTooltip;

  const deprecationBadge = deprecationNotice ? (
    <span
      data-deprecated-indicator="true"
      title={deprecationNotice.helpText}
      className="shrink-0 rounded border border-amber-400/35 bg-amber-500/15 px-1 py-0 text-[9px] font-medium leading-tight text-amber-200"
    >
      {deprecationNotice.badgeText}
    </span>
  ) : null;

  const deprecationHelpLine = deprecationNotice ? (
    <span
      data-deprecated-help="true"
      title={deprecationNotice.helpText}
      className="text-[10px] leading-tight text-amber-200/80 truncate"
    >
      {deprecationNotice.shortText}
    </span>
  ) : null;

  if (def.type === 'boolean') {
    const checked = Boolean(value);
    return (
      <div className="flex flex-col gap-1 min-w-0 justify-end">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <button
              type="button"
              onDoubleClick={onReset}
              title={tooltip}
              className={`text-xs truncate text-left transition-colors ${
                isModified ? 'text-[#eceef2]' : 'text-[#9ea4b0] hover:text-[#dce0e8]'
              }`}
            >
              {def.label}
            </button>
            {deprecationBadge}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={def.label}
            onClick={() => onChange(!checked)}
            className={`rounded-md border px-2.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
              checked
                ? 'border-[#d98a5c] bg-[#d98a5c]/15 text-[#f0b48d]'
                : 'border-white/[0.1] bg-white/[0.03] text-[#7c8391] hover:text-[#eceef2]'
            }`}
          >
            {checked ? 'On' : 'Off'}
          </button>
        </div>
        {deprecationHelpLine}
      </div>
    );
  }

  if (def.type === 'enum' && Array.isArray(def.options) && def.options.length > 0) {
    const current = String(value ?? def.default ?? def.options[0].value);
    if (def.options.length <= 3) {
      return (
        <div className="flex flex-col gap-1 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              onDoubleClick={onReset}
              title={tooltip}
              className={`text-xs truncate ${isModified ? 'text-[#eceef2]' : 'text-[#9ea4b0]'}`}
            >
              {def.label}
            </span>
            {deprecationBadge}
          </div>
          <div className="flex items-center gap-0.5 rounded-md bg-[#111216] p-0.5 border border-white/[0.07]">
            {def.options.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => onChange(opt.value)}
                className={`flex-1 px-2 py-0.5 rounded text-[11px] font-medium truncate transition-colors cursor-pointer ${
                  current === opt.value
                    ? 'bg-white/[0.14] text-[#eceef2]'
                    : 'text-[#89909e] hover:text-[#dce0e8]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {deprecationHelpLine}
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-1 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <label
            htmlFor={`param-${def.id}`}
            title={tooltip}
            onDoubleClick={onReset}
            className={`text-xs truncate ${isModified ? 'text-[#eceef2]' : 'text-[#9ea4b0]'}`}
          >
            {def.label}
          </label>
          {deprecationBadge}
        </div>
        <select
          id={`param-${def.id}`}
          value={current}
          onChange={(e) => onChange(e.target.value)}
          className="rounded-md border border-white/12 bg-[#111216] px-2 py-1 text-[11px] text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
        >
          {def.options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        {deprecationHelpLine}
      </div>
    );
  }

  if (def.type === 'color') {
    const colorVal = typeof value === 'string' ? value : String(def.default || '#d98a5c');
    return (
      <div className="flex flex-col gap-1 min-w-0 justify-end">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              onDoubleClick={onReset}
              title={tooltip}
              className={`text-xs truncate ${isModified ? 'text-[#eceef2]' : 'text-[#9ea4b0]'}`}
            >
              {def.label}
            </span>
            {deprecationBadge}
          </div>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <span className="font-mono text-[10px] text-[#7c8391]">{colorVal}</span>
            <input
              type="color"
              aria-label={def.label}
              value={colorVal}
              onChange={(e) => onChange(e.target.value)}
              className="h-5 w-6 rounded border border-white/20 bg-transparent cursor-pointer"
            />
          </label>
        </div>
        {deprecationHelpLine}
      </div>
    );
  }

  if (def.type === 'vector') {
    const defaultArr = Array.isArray(def.default) ? def.default : [0, 0, 0];
    const targetSize =
      typeof def.vectorSize === 'number' && def.vectorSize > 0
        ? Math.floor(def.vectorSize)
        : defaultArr.length || 3;
    const rawArr = Array.isArray(value) ? value : defaultArr;
    const arr = Array.from({ length: targetSize }, (_, i) => {
      const v = rawArr[i];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
      const d = defaultArr[i];
      return typeof d === 'number' && Number.isFinite(d) ? d : 0;
    });
    const axisLabels = ['X', 'Y', 'Z', 'W'];
    const gridColsClass =
      targetSize === 2 ? 'grid-cols-2' : targetSize >= 4 ? 'grid-cols-4' : 'grid-cols-3';
    return (
      <div className="flex flex-col gap-1 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            onDoubleClick={onReset}
            title={tooltip}
            className={`text-xs truncate ${isModified ? 'text-[#eceef2]' : 'text-[#9ea4b0]'}`}
          >
            {def.label}
          </span>
          {deprecationBadge}
        </div>
        <div className={`grid ${gridColsClass} gap-1`}>
          {arr.map((comp, i) => (
            <label
              key={i}
              className="flex items-center gap-1 rounded bg-[#111216] border border-white/10 px-1.5 py-0.5"
            >
              <span className="text-[9px] text-[#6d7380]">{axisLabels[i] ?? i}</span>
              <input
                type="number"
                aria-label={`${def.label} ${axisLabels[i] ?? i}`}
                min={def.min}
                max={def.max}
                step={def.step ?? 0.01}
                value={comp}
                onChange={(e) => {
                  const next = [...arr];
                  let parsed = parseFloat(e.target.value);
                  if (!Number.isFinite(parsed)) parsed = 0;
                  if (typeof def.min === 'number') parsed = Math.max(def.min, parsed);
                  if (typeof def.max === 'number') parsed = Math.min(def.max, parsed);
                  next[i] = parsed;
                  onChange(next);
                }}
                className="w-full bg-transparent text-[11px] font-mono text-[#eceef2] focus:outline-none"
              />
            </label>
          ))}
        </div>
        {deprecationHelpLine}
      </div>
    );
  }

  if (def.type === 'string') {
    return (
      <div className="flex flex-col gap-1 min-w-0">
        <div className="flex items-center gap-1.5 min-w-0">
          <label
            htmlFor={`param-${def.id}`}
            title={tooltip}
            onDoubleClick={onReset}
            className={`text-xs truncate ${isModified ? 'text-[#eceef2]' : 'text-[#9ea4b0]'}`}
          >
            {def.label}
          </label>
          {deprecationBadge}
        </div>
        <input
          id={`param-${def.id}`}
          type="text"
          value={typeof value === 'string' ? value : String(def.default ?? '')}
          onChange={(e) => onChange(e.target.value)}
          className="rounded-md border border-white/12 bg-[#111216] px-2 py-1 text-[11px] text-[#eceef2] focus:border-[#d98a5c] focus:outline-none"
        />
        {deprecationHelpLine}
      </div>
    );
  }

  // float / integer slider (preserves exact existing StudioSlider design)
  const numVal = typeof value === 'number' ? value : Number(def.default ?? 0);
  const min = def.min ?? -1;
  const max = def.max ?? 1;
  const step = def.step ?? (def.type === 'integer' ? 1 : 0.01);

  return (
    <div className="flex flex-col gap-0.5 min-w-0">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            type="button"
            onDoubleClick={onReset}
            title={tooltip}
            className={`text-xs truncate text-left transition-colors ${
              isModified ? 'text-[#eceef2]' : 'text-[#9ea4b0] hover:text-[#dce0e8]'
            }`}
          >
            {def.label}
          </button>
          {deprecationBadge}
        </div>
        <span
          className={`font-mono text-[11px] tabular-nums shrink-0 ${
            isModified ? 'text-[#d98a5c]' : 'text-[#737985]'
          }`}
        >
          {formatNumericValue(numVal, def)}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={numVal}
        onChange={(e) =>
          onChange(def.type === 'integer' ? parseInt(e.target.value, 10) : parseFloat(e.target.value))
        }
        onDoubleClick={onReset}
        aria-label={def.label}
        className="studio-slider"
      />
      {(def.leftLabel || def.rightLabel) && (
        <div className="flex items-center justify-between text-[10px] text-[#6d7380] -mt-0.5">
          <span>{def.leftLabel}</span>
          <span>{def.rightLabel}</span>
        </div>
      )}
      {deprecationHelpLine}
    </div>
  );
}
