import { useMemo, useState } from 'react';
import {
  Bookmark,
  ChevronDown,
  ChevronUp,
  RotateCcw,
  Shuffle,
  Trash2,
  Undo2,
} from 'lucide-react';
import {
  BODY_SLIDERS,
  BUILT_IN_PRESETS,
  BodyCategory,
  BodyParams,
  CharacterParams,
  ControlCategory,
  DEFAULT_BODY_PARAMS,
  DEFAULT_FACE_PARAMS,
  FACE_SLIDERS,
  FaceCategory,
  FaceParams,
  HAIR_COLORS,
  IRIS_COLORS,
  LIP_COLORS,
  MATERIAL_OPTIONS,
  MaterialAppearance,
  MeshResolution,
  SKIN_TONES,
  SculptMode,
  getGenderLabel,
} from '../types/faceParams';
import type {
  ModelDetail,
  ModelParameterValue,
  ModelPresetDTO,
  ParameterSchema,
} from '../api/backendClient';
import SchemaParameterControl, { isParameterVisible } from './SchemaParameterControl';
import type { MeshStats } from './Viewport3D';

interface ControlDockProps {
  open: boolean;
  onToggleOpen: () => void;
  modelDetail: ModelDetail | null;
  sculptMode: SculptMode;
  onSelectMode: (mode: SculptMode) => void;
  activeCategory: ControlCategory;
  onSelectCategory: (cat: ControlCategory) => void;
  face: FaceParams;
  body: BodyParams;
  extraValues: Record<string, ModelParameterValue>;
  onChangeFaceParam: (key: keyof FaceParams, value: number) => void;
  onChangeBodyParam: (key: keyof BodyParams, value: number) => void;
  onChangeExtraParam: (id: string, value: ModelParameterValue) => void;
  onCommitCharacter: (next: CharacterParams, extra?: Record<string, ModelParameterValue>) => void;
  onResetCategory: (cat: string) => void;
  onResetAll: () => void;
  onRandomize: () => void;
  onUndo: () => void;
  canUndo: boolean;
  appearance: MaterialAppearance;
  onChangeAppearance: (patch: Partial<MaterialAppearance>) => void;
  resolution: MeshResolution;
  onChangeResolution: (res: MeshResolution) => void;
  customPresets: ModelPresetDTO[];
  onSavePreset: (name: string) => void;
  onDeletePreset: (id: string) => void;
  meshStats: MeshStats | null;
}

const FALLBACK_FACE_CATEGORIES: { id: string; label: string; description?: string }[] = [
  { id: 'identity', label: 'Identity' },
  { id: 'cranium', label: 'Cranium' },
  { id: 'eyes', label: 'Eyes' },
  { id: 'brows', label: 'Brows' },
  { id: 'nose', label: 'Nose' },
  { id: 'mouth', label: 'Mouth' },
  { id: 'ears', label: 'Ears' },
  { id: 'neck', label: 'Neck' },
];

const FALLBACK_BODY_CATEGORIES: { id: string; label: string; description?: string }[] = [
  { id: 'build', label: 'Build' },
  { id: 'torso', label: 'Torso' },
  { id: 'arms', label: 'Arms' },
  { id: 'legs', label: 'Legs' },
];

const FALLBACK_MODES: { id: SculptMode; label: string }[] = [
  { id: 'face', label: 'Face' },
  { id: 'body', label: 'Body' },
  { id: 'surface', label: 'Surface' },
];

function staticToSchema(): ParameterSchema[] {
  const out: ParameterSchema[] = [];
  for (const [cat, defs] of Object.entries(FACE_SLIDERS)) {
    defs.forEach((d, idx) => {
      out.push({
        id: String(d.key),
        type: 'float',
        scope: 'component',
        group: 'face',
        component: 'head',
        affectsComponents: ['head'],
        category: cat,
        order: idx,
        label: d.label,
        default: d.defaultValue,
        min: d.min,
        max: d.max,
        step: d.step,
        leftLabel: d.leftLabel,
        rightLabel: d.rightLabel,
      });
    });
  }
  for (const [cat, defs] of Object.entries(BODY_SLIDERS)) {
    defs.forEach((d, idx) => {
      out.push({
        id: String(d.key),
        type: 'float',
        scope: 'component',
        group: 'body',
        component: 'body',
        affectsComponents: ['body'],
        category: cat,
        order: idx,
        label: d.label,
        default: d.defaultValue,
        min: d.min,
        max: d.max,
        step: d.step,
        leftLabel: d.leftLabel,
        rightLabel: d.rightLabel,
      });
    });
  }
  return out;
}

const STATIC_PARAM_SCHEMAS = staticToSchema();

export default function ControlDock({
  open,
  onToggleOpen,
  modelDetail,
  sculptMode,
  onSelectMode,
  activeCategory,
  onSelectCategory,
  face,
  body,
  extraValues,
  onChangeFaceParam,
  onChangeBodyParam,
  onChangeExtraParam,
  onCommitCharacter,
  onResetCategory,
  onResetAll,
  onRandomize,
  onUndo,
  canUndo,
  appearance,
  onChangeAppearance,
  resolution,
  onChangeResolution,
  customPresets,
  onSavePreset,
  onDeletePreset,
  meshStats,
}: ControlDockProps) {
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetName, setPresetName] = useState('');

  const modes = useMemo(() => {
    if (modelDetail && modelDetail.modes.length > 0) {
      return modelDetail.modes.filter(
        (m) => m.id === 'face' || m.id === 'body' || m.id === 'surface'
      ) as { id: SculptMode; label: string }[];
    }
    return FALLBACK_MODES;
  }, [modelDetail]);

  const categoriesByMode = useMemo(() => {
    if (modelDetail && modelDetail.categories.length > 0) {
      const sorted = [...modelDetail.categories].sort((a, b) => a.order - b.order);
      return {
        face: sorted.filter((c) => c.group === 'face'),
        body: sorted.filter((c) => c.group === 'body'),
      };
    }
    return {
      face: FALLBACK_FACE_CATEGORIES,
      body: FALLBACK_BODY_CATEGORIES,
    };
  }, [modelDetail]);

  const allParamSchemas = useMemo(() => {
    if (modelDetail && modelDetail.parameters.length > 0) {
      return [...modelDetail.parameters].sort((a, b) => a.order - b.order);
    }
    return STATIC_PARAM_SCHEMAS;
  }, [modelDetail]);

  const allValues = useMemo<Record<string, ModelParameterValue>>(
    () => ({ ...face, ...body, ...extraValues }),
    [face, body, extraValues]
  );

  const visibleCategoryParams = useMemo(() => {
    if (sculptMode === 'surface') return [];
    return allParamSchemas.filter(
      (p) =>
        p.group === sculptMode &&
        p.category === activeCategory &&
        isParameterVisible(p, allValues)
    );
  }, [allParamSchemas, sculptMode, activeCategory, allValues]);

  const materialFinishes =
    modelDetail?.materials?.finishes && modelDetail.materials.finishes.length > 0
      ? modelDetail.materials.finishes
      : MATERIAL_OPTIONS;
  const skinTones =
    modelDetail?.materials?.skinTones && modelDetail.materials.skinTones.length > 0
      ? modelDetail.materials.skinTones
      : SKIN_TONES;
  const irisColors =
    modelDetail?.materials?.irisColors && modelDetail.materials.irisColors.length > 0
      ? modelDetail.materials.irisColors
      : IRIS_COLORS;
  const hairColors =
    modelDetail?.materials?.hairColors && modelDetail.materials.hairColors.length > 0
      ? modelDetail.materials.hairColors
      : HAIR_COLORS;
  const lipColors =
    modelDetail?.materials?.lipColors && modelDetail.materials.lipColors.length > 0
      ? modelDetail.materials.lipColors
      : LIP_COLORS;
  const resolutions: MeshResolution[] =
    modelDetail?.resolutions && modelDetail.resolutions.length > 0
      ? modelDetail.resolutions
      : ['low', 'medium', 'high'];

  const headCaps = modelDetail?.components.find((c) => c.id === 'head')?.capabilities || {};
  const supportsFullBody = modelDetail
    ? modelDetail.componentIds.includes('body') && modelDetail.capabilities?.fullBody !== false
    : true;
  const supportsLipTint = modelDetail ? headCaps.lipTint !== false : true;

  const builtInPresets: ModelPresetDTO[] =
    modelDetail?.presets && modelDetail.presets.length > 0
      ? modelDetail.presets
      : BUILT_IN_PRESETS;
  const allPresets = useMemo(
    () => [...builtInPresets, ...customPresets.filter((p) => p.custom)],
    [builtInPresets, customPresets]
  );

  const activeGender = getGenderLabel(face.gender);

  const handleSetGender = (mode: 'feminine' | 'androgynous' | 'masculine') => {
    const targetVal = mode === 'feminine' ? -0.9 : mode === 'masculine' ? 0.9 : 0;
    onCommitCharacter(
      {
        face: { ...face, gender: targetVal },
        body: { ...body },
      },
      extraValues
    );
  };

  const handleApplyPreset = (preset: ModelPresetDTO) => {
    const nextExtra: Record<string, ModelParameterValue> = {};
    if (modelDetail && preset.values) {
      for (const pdef of modelDetail.parameters) {
        if (!(pdef.id in DEFAULT_FACE_PARAMS) && !(pdef.id in DEFAULT_BODY_PARAMS)) {
          nextExtra[pdef.id] =
            pdef.id in preset.values ? preset.values[pdef.id] : pdef.default;
        }
      }
    }
    onCommitCharacter(
      {
        face: { ...DEFAULT_FACE_PARAMS, ...preset.face },
        body: { ...DEFAULT_BODY_PARAMS, ...preset.body },
      },
      nextExtra
    );
  };

  const handleParamChange = (def: ParameterSchema, value: ModelParameterValue) => {
    if (def.id in DEFAULT_FACE_PARAMS && typeof value === 'number') {
      onChangeFaceParam(def.id as keyof FaceParams, value);
    } else if (def.id in DEFAULT_BODY_PARAMS && typeof value === 'number') {
      onChangeBodyParam(def.id as keyof BodyParams, value);
    } else {
      onChangeExtraParam(def.id, value);
    }
  };

  const handleParamReset = (def: ParameterSchema) => {
    if (def.id in DEFAULT_FACE_PARAMS) {
      onChangeFaceParam(
        def.id as keyof FaceParams,
        DEFAULT_FACE_PARAMS[def.id as keyof FaceParams]
      );
    } else if (def.id in DEFAULT_BODY_PARAMS) {
      onChangeBodyParam(
        def.id as keyof BodyParams,
        DEFAULT_BODY_PARAMS[def.id as keyof BodyParams]
      );
    } else {
      onChangeExtraParam(def.id, def.default);
    }
  };

  const handleSubmitPreset = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = presetName.trim();
    if (!trimmed) return;
    onSavePreset(trimmed);
    setPresetName('');
    setSavingPreset(false);
  };

  const renderPresetsRow = () => (
    <div className="flex items-center gap-2 pt-2 border-t border-white/[0.06] overflow-x-auto studio-scroll">
      <span className="text-[11px] text-[#7c8391] whitespace-nowrap shrink-0 mr-1">
        Presets
      </span>
      {allPresets.map((preset) => (
        <div
          key={preset.id}
          className="flex items-center rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] transition-colors shrink-0"
        >
          <button
            type="button"
            onClick={() => handleApplyPreset(preset)}
            title={preset.subtitle}
            className="px-2.5 py-1 text-[11px] text-[#dce0e8] whitespace-nowrap shrink-0 cursor-pointer"
          >
            {preset.name}
          </button>
          {preset.custom && (
            <button
              type="button"
              onClick={() => onDeletePreset(preset.id)}
              title={`Delete ${preset.name}`}
              className="pr-2 pl-0.5 py-1 text-[#737985] hover:text-[#e57373] transition-colors cursor-pointer"
            >
              <Trash2 className="h-3 w-3" />
            </button>
          )}
        </div>
      ))}

      {savingPreset ? (
        <form onSubmit={handleSubmitPreset} className="flex items-center gap-1.5 shrink-0 ml-1">
          <input
            type="text"
            value={presetName}
            onChange={(e) => setPresetName(e.target.value)}
            placeholder="Preset name"
            maxLength={24}
            autoFocus
            className="w-28 rounded border border-white/15 bg-[#111216] px-2 py-1 text-[11px] text-[#eceef2] placeholder:text-[#6d7380] focus:border-[#d98a5c] focus:outline-none"
          />
          <button
            type="submit"
            className="rounded bg-[#d98a5c] px-2.5 py-1 text-[11px] font-medium text-[#141518] whitespace-nowrap shrink-0 cursor-pointer"
          >
            Save
          </button>
          <button
            type="button"
            onClick={() => setSavingPreset(false)}
            className="rounded px-2 py-1 text-[11px] text-[#8f96a3] hover:text-[#eceef2] whitespace-nowrap shrink-0 cursor-pointer"
          >
            Cancel
          </button>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setSavingPreset(true)}
          className="flex items-center gap-1 rounded-md border border-dashed border-white/15 px-2.5 py-1 text-[11px] text-[#9ea4b0] hover:text-[#eceef2] hover:border-white/30 transition-colors whitespace-nowrap shrink-0 cursor-pointer ml-1"
        >
          <Bookmark className="h-3 w-3" />
          <span>Save preset</span>
        </button>
      )}
    </div>
  );

  const surfaceToggles = useMemo(() => {
    const items: { key: 'wireframe' | 'showBody' | 'showEyes' | 'showBrows' | 'showLashes' | 'showEars'; label: string; accent: boolean }[] = [
      { key: 'wireframe', label: 'Wireframe', accent: true },
    ];
    if (supportsFullBody) items.push({ key: 'showBody', label: 'Full Body', accent: true });
    if (!modelDetail || headCaps.eyes !== false) items.push({ key: 'showEyes', label: 'Eyes', accent: false });
    if (!modelDetail || headCaps.brows !== false) items.push({ key: 'showBrows', label: 'Brows', accent: false });
    if (!modelDetail || headCaps.lashes !== false) items.push({ key: 'showLashes', label: 'Lashes', accent: false });
    if (!modelDetail || headCaps.ears !== false) items.push({ key: 'showEars', label: 'Ears', accent: false });
    return items;
  }, [modelDetail, supportsFullBody, headCaps]);

  const showGenderPicker =
    (sculptMode === 'face' && activeCategory === 'identity') ||
    (sculptMode === 'body' && activeCategory === 'build');

  return (
    <div
      className={`pointer-events-none fixed inset-x-0 bottom-0 z-20 flex flex-col items-center px-3 pb-4 transition-transform duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ${
        open ? 'translate-y-0' : 'translate-y-[calc(100%-36px)]'
      }`}
    >
      {/* Attached Collapse / Expand Handle */}
      <button
        type="button"
        onClick={onToggleOpen}
        aria-expanded={open}
        aria-label={open ? 'Hide sculpting controls' : 'Show sculpting controls'}
        className="pointer-events-auto flex items-center gap-1.5 rounded-t-lg border border-b-0 border-white/10 bg-[#181a1f]/95 px-4 py-1.5 text-[11px] font-medium text-[#b5bbc6] hover:text-[#eceef2] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
      >
        {open ? (
          <>
            <ChevronDown className="h-3.5 w-3.5" />
            <span>Hide Controls</span>
          </>
        ) : (
          <>
            <ChevronUp className="h-3.5 w-3.5" />
            <span>Show Controls</span>
          </>
        )}
      </button>

      {/* Main Dock Panel — solid translucent graphite (no backdrop-blur over WebGL) */}
      <section
        aria-label="Sculpting controls"
        className="pointer-events-auto w-full max-w-[1040px] rounded-xl border border-white/10 bg-[#181a1f]/95 shadow-[0_18px_50px_rgba(0,0,0,0.55)]"
      >
        {/* Top Row: Mode Switcher | Sub-category Tabs | Stats + Quick Actions */}
        <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] px-4 py-2">
          <div className="flex items-center gap-3 min-w-0 overflow-x-auto studio-scroll">
            {/* Primary Sculpt Mode Switcher */}
            <div
              role="tablist"
              aria-label="Sculpt mode"
              className="flex items-center gap-0.5 rounded-lg bg-[#111216] p-0.5 border border-white/[0.07] shrink-0"
            >
              {modes.map((m) => {
                const active = sculptMode === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => onSelectMode(m.id)}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                      active
                        ? 'bg-[#d98a5c] text-[#141518]'
                        : 'text-[#8c93a0] hover:text-[#eceef2]'
                    }`}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>

            {sculptMode !== 'surface' && (
              <>
                <span className="h-4 w-px bg-white/10 shrink-0" aria-hidden="true" />
                <nav
                  aria-label="Sculpting categories"
                  className="flex items-center gap-1 min-w-0"
                >
                  {(sculptMode === 'face' ? categoriesByMode.face : categoriesByMode.body).map((cat) => {
                    const active = activeCategory === cat.id;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        title={cat.description}
                        onClick={() => onSelectCategory(cat.id as FaceCategory | BodyCategory)}
                        className={`px-2.5 py-1 rounded-md text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                          active
                            ? 'bg-white/[0.12] text-[#eceef2]'
                            : 'text-[#9ea4b0] hover:text-[#eceef2] hover:bg-white/[0.05]'
                        }`}
                      >
                        {cat.label}
                      </button>
                    );
                  })}
                </nav>
              </>
            )}
          </div>

          <div className="hidden sm:flex items-center gap-2.5 shrink-0">
            {meshStats && (
              <div className="hidden xl:flex items-center gap-1.5 text-[11px] font-mono tabular-nums text-[#787f8c] whitespace-nowrap shrink-0 pr-1">
                <span>{meshStats.vertices.toLocaleString()} verts</span>
                <span aria-hidden="true">·</span>
                <span>{meshStats.triangles.toLocaleString()} tris</span>
              </div>
            )}

            <button
              type="button"
              onClick={onUndo}
              disabled={!canUndo}
              title="Undo (Ctrl+Z)"
              className="flex items-center gap-1 px-2 py-1 rounded text-[11px] text-[#9ea4b0] hover:text-[#eceef2] hover:bg-white/[0.06] disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-[#9ea4b0] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-default"
            >
              <Undo2 className="h-3.5 w-3.5" />
              <span>Undo</span>
            </button>

            <button
              type="button"
              onClick={onRandomize}
              title="Randomize character"
              className="flex items-center gap-1 px-2 py-1 rounded text-[11px] text-[#9ea4b0] hover:text-[#eceef2] hover:bg-white/[0.06] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Shuffle className="h-3.5 w-3.5" />
              <span>Random</span>
            </button>

            <button
              type="button"
              onClick={
                activeCategory !== 'surface'
                  ? () => onResetCategory(activeCategory)
                  : onResetAll
              }
              title={
                activeCategory !== 'surface'
                  ? `Reset ${activeCategory}`
                  : 'Reset entire character'
              }
              className="flex items-center gap-1 px-2 py-1 rounded text-[11px] text-[#9ea4b0] hover:text-[#eceef2] hover:bg-white/[0.06] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset</span>
            </button>
          </div>
        </div>

        {/* Dock Body */}
        <div className="px-5 py-3.5 max-h-[214px] overflow-y-auto studio-scroll">
          {sculptMode !== 'surface' && showGenderPicker && (
            <div className="flex flex-col gap-3.5">
              <div className="grid grid-cols-1 md:grid-cols-[auto_1fr] gap-x-6 gap-y-3 items-end">
                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] text-[#9ea4b0]">Gender</span>
                  <div className="flex items-center gap-1 rounded-lg bg-[#111216] p-1 border border-white/[0.06]">
                    {(['feminine', 'androgynous', 'masculine'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => handleSetGender(mode)}
                        className={`px-3 py-1 rounded text-xs font-medium capitalize transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          activeGender === mode
                            ? 'bg-white/[0.12] text-[#eceef2]'
                            : 'text-[#89909e] hover:text-[#dce0e8]'
                        }`}
                      >
                        {mode}
                      </button>
                    ))}
                  </div>
                </div>

                <div
                  className={`grid grid-cols-2 sm:grid-cols-3 ${
                    sculptMode === 'face' ? 'lg:grid-cols-5 gap-x-5 gap-y-2.5' : 'gap-x-6 gap-y-2.5'
                  }`}
                >
                  {visibleCategoryParams.map((def) => (
                    <SchemaParameterControl
                      key={def.id}
                      def={def}
                      value={allValues[def.id] ?? def.default}
                      onChange={(v) => handleParamChange(def, v)}
                      onReset={() => handleParamReset(def)}
                    />
                  ))}
                </div>
              </div>
              {renderPresetsRow()}
            </div>
          )}

          {sculptMode === 'face' && activeCategory === 'mouth' && (
            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-x-5 gap-y-2.5">
                {visibleCategoryParams.map((def) => (
                  <SchemaParameterControl
                    key={def.id}
                    def={def}
                    value={allValues[def.id] ?? def.default}
                    onChange={(v) => handleParamChange(def, v)}
                    onReset={() => handleParamReset(def)}
                  />
                ))}
              </div>
              {supportsLipTint && (
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2 pt-2.5 border-t border-white/[0.06]">
                  <div className="flex items-center gap-2.5">
                    <span className="text-[11px] text-[#89909e] whitespace-nowrap">
                      Lip color
                    </span>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {lipColors.map((lip) => {
                        const active =
                          appearance.finish === 'skin' &&
                          appearance.lipColor.toLowerCase() === lip.hex.toLowerCase();
                        return (
                          <button
                            key={lip.id}
                            type="button"
                            title={lip.label}
                            onClick={() =>
                              onChangeAppearance({ finish: 'skin', lipColor: lip.hex })
                            }
                            className={`h-5 w-5 rounded-full border transition-transform cursor-pointer hover:scale-110 ${
                              active
                                ? 'border-[#d98a5c] scale-110 ring-2 ring-[#d98a5c]/30'
                                : 'border-white/20'
                            }`}
                            style={{ backgroundColor: lip.hex }}
                          />
                        );
                      })}
                      <label
                        title="Custom lip color"
                        className="relative h-5 w-5 rounded-full border border-dashed border-white/35 overflow-hidden cursor-pointer hover:scale-110 transition-transform"
                        style={{
                          background:
                            'conic-gradient(from 0deg, #d64550, #d98a5c, #b56576, #6d3b47, #d64550)',
                        }}
                      >
                        <input
                          type="color"
                          aria-label="Custom lip color"
                          value={appearance.lipColor}
                          onChange={(e) =>
                            onChangeAppearance({ finish: 'skin', lipColor: e.target.value })
                          }
                          className="absolute inset-0 opacity-0 cursor-pointer"
                        />
                      </label>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 min-w-[180px] flex-1 max-w-[260px]">
                    <span className="text-[11px] text-[#89909e] whitespace-nowrap shrink-0">
                      Lip tint
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.01}
                      value={appearance.lipIntensity}
                      onChange={(e) =>
                        onChangeAppearance({
                          finish: 'skin',
                          lipIntensity: parseFloat(e.target.value),
                        })
                      }
                      aria-label="Lip tint intensity"
                      className="studio-slider"
                    />
                    <span className="font-mono text-[11px] tabular-nums text-[#d98a5c] shrink-0 w-8 text-right">
                      {Math.round(appearance.lipIntensity * 100)}%
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}

          {sculptMode !== 'surface' && !showGenderPicker && !(sculptMode === 'face' && activeCategory === 'mouth') && (
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-x-6 gap-y-3">
              {visibleCategoryParams.map((def) => (
                <SchemaParameterControl
                  key={def.id}
                  def={def}
                  value={allValues[def.id] ?? def.default}
                  onChange={(v) => handleParamChange(def, v)}
                  onReset={() => handleParamReset(def)}
                />
              ))}
            </div>
          )}

          {sculptMode === 'surface' && (
            <div className="flex flex-col gap-3.5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-col gap-1.5">
                  <span className="text-[11px] text-[#9ea4b0]">Studio Finish</span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {materialFinishes.map((opt) => {
                      const active = appearance.finish === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => onChangeAppearance({ finish: opt.id })}
                          className={`flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            active
                              ? 'border-[#d98a5c] bg-white/[0.08] text-[#eceef2]'
                              : 'border-white/[0.08] bg-white/[0.02] text-[#9ea4b0] hover:text-[#eceef2] hover:border-white/20'
                          }`}
                        >
                          <span
                            className="h-3 w-3 rounded-full shrink-0 border border-white/20"
                            style={{ background: opt.swatch }}
                          />
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-wrap items-end gap-3.5">
                  <div className="flex flex-col gap-1.5">
                    <span className="text-[11px] text-[#9ea4b0]">Preview Density</span>
                    <div className="flex items-center gap-1 rounded-lg bg-[#111216] p-1 border border-white/[0.06]">
                      {resolutions.map((res) => (
                        <button
                          key={res}
                          type="button"
                          onClick={() => onChangeResolution(res)}
                          className={`px-2.5 py-1 rounded text-[11px] font-medium capitalize transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            resolution === res
                              ? 'bg-white/[0.12] text-[#eceef2]'
                              : 'text-[#89909e] hover:text-[#dce0e8]'
                          }`}
                        >
                          {res}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {surfaceToggles.map((item) => {
                      const on = appearance[item.key];
                      return (
                        <button
                          key={item.key}
                          type="button"
                          onClick={() => onChangeAppearance({ [item.key]: !on })}
                          className={`rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            on
                              ? item.accent
                                ? 'border-[#d98a5c] bg-[#d98a5c]/15 text-[#f0b48d]'
                                : 'border-white/25 bg-white/[0.08] text-[#eceef2]'
                              : 'border-white/[0.08] bg-white/[0.02] text-[#7c8391] hover:text-[#eceef2]'
                          }`}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-6 pt-2.5 border-t border-white/[0.06]">
                <div className="flex items-center gap-2.5">
                  <span className="text-[11px] text-[#89909e] whitespace-nowrap">
                    Skin tone
                  </span>
                  <div className="flex items-center gap-1.5">
                    {skinTones.map((tone) => (
                      <button
                        key={tone.id}
                        type="button"
                        title={tone.label}
                        onClick={() =>
                          onChangeAppearance({ finish: 'skin', skinTone: tone.hex })
                        }
                        className={`h-5 w-5 rounded-full border transition-transform cursor-pointer hover:scale-110 ${
                          appearance.finish === 'skin' && appearance.skinTone === tone.hex
                            ? 'border-[#d98a5c] scale-110 ring-2 ring-[#d98a5c]/30'
                            : 'border-white/20'
                        }`}
                        style={{ backgroundColor: tone.hex }}
                      />
                    ))}
                  </div>
                </div>

                <div className="flex items-center gap-2.5">
                  <span className="text-[11px] text-[#89909e] whitespace-nowrap">
                    Iris color
                  </span>
                  <div className="flex items-center gap-1.5">
                    {irisColors.map((iris) => (
                      <button
                        key={iris.id}
                        type="button"
                        title={iris.label}
                        onClick={() =>
                          onChangeAppearance({ finish: 'skin', irisColor: iris.hex })
                        }
                        className={`h-5 w-5 rounded-full border transition-transform cursor-pointer hover:scale-110 ${
                          appearance.finish === 'skin' && appearance.irisColor === iris.hex
                            ? 'border-[#d98a5c] scale-110 ring-2 ring-[#d98a5c]/30'
                            : 'border-white/20'
                        }`}
                        style={{ backgroundColor: iris.hex }}
                      />
                    ))}
                  </div>
                </div>

                <div className="flex items-center gap-2.5">
                  <span className="text-[11px] text-[#89909e] whitespace-nowrap">
                    Brow / lash
                  </span>
                  <div className="flex items-center gap-1.5">
                    {hairColors.map((hc) => (
                      <button
                        key={hc.id}
                        type="button"
                        title={hc.label}
                        onClick={() => onChangeAppearance({ hairColor: hc.hex })}
                        className={`h-5 w-5 rounded-full border transition-transform cursor-pointer hover:scale-110 ${
                          appearance.hairColor === hc.hex
                            ? 'border-[#d98a5c] scale-110 ring-2 ring-[#d98a5c]/30'
                            : 'border-white/20'
                        }`}
                        style={{ backgroundColor: hc.hex }}
                      />
                    ))}
                  </div>
                </div>

                {supportsLipTint && (
                  <div className="flex items-center gap-2.5">
                    <span className="text-[11px] text-[#89909e] whitespace-nowrap">
                      Lip color
                    </span>
                    <div className="flex items-center gap-1.5">
                      {lipColors.map((lip) => {
                        const active =
                          appearance.finish === 'skin' &&
                          appearance.lipColor.toLowerCase() === lip.hex.toLowerCase();
                        return (
                          <button
                            key={lip.id}
                            type="button"
                            title={lip.label}
                            onClick={() =>
                              onChangeAppearance({ finish: 'skin', lipColor: lip.hex })
                            }
                            className={`h-5 w-5 rounded-full border transition-transform cursor-pointer hover:scale-110 ${
                              active
                                ? 'border-[#d98a5c] scale-110 ring-2 ring-[#d98a5c]/30'
                                : 'border-white/20'
                            }`}
                            style={{ backgroundColor: lip.hex }}
                          />
                        );
                      })}
                      <label
                        title="Custom lip color"
                        className="relative h-5 w-5 rounded-full border border-dashed border-white/35 overflow-hidden cursor-pointer hover:scale-110 transition-transform"
                        style={{
                          background:
                            'conic-gradient(from 0deg, #d64550, #d98a5c, #b56576, #6d3b47, #d64550)',
                        }}
                      >
                        <input
                          type="color"
                          aria-label="Custom lip color"
                          value={appearance.lipColor}
                          onChange={(e) =>
                            onChangeAppearance({ finish: 'skin', lipColor: e.target.value })
                          }
                          className="absolute inset-0 opacity-0 cursor-pointer"
                        />
                      </label>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
