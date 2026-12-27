import { useState } from 'react';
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
  CharacterPreset,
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
  SliderDefinition,
  getGenderLabel,
} from '../types/faceParams';
import type { MeshStats } from './Viewport3D';

interface ControlDockProps {
  open: boolean;
  onToggleOpen: () => void;
  sculptMode: SculptMode;
  onSelectMode: (mode: SculptMode) => void;
  activeCategory: ControlCategory;
  onSelectCategory: (cat: ControlCategory) => void;
  face: FaceParams;
  body: BodyParams;
  onChangeFaceParam: (key: keyof FaceParams, value: number) => void;
  onChangeBodyParam: (key: keyof BodyParams, value: number) => void;
  onCommitCharacter: (next: CharacterParams) => void;
  onResetCategory: (cat: Exclude<ControlCategory, 'surface'>) => void;
  onResetAll: () => void;
  onRandomize: () => void;
  onUndo: () => void;
  canUndo: boolean;
  appearance: MaterialAppearance;
  onChangeAppearance: (patch: Partial<MaterialAppearance>) => void;
  resolution: MeshResolution;
  onChangeResolution: (res: MeshResolution) => void;
  customPresets: CharacterPreset[];
  onSavePreset: (name: string) => void;
  onDeletePreset: (id: string) => void;
  meshStats: MeshStats | null;
}

const FACE_CATEGORIES: { id: FaceCategory; label: string }[] = [
  { id: 'identity', label: 'Identity' },
  { id: 'cranium', label: 'Cranium' },
  { id: 'eyes', label: 'Eyes' },
  { id: 'brows', label: 'Brows' },
  { id: 'nose', label: 'Nose' },
  { id: 'mouth', label: 'Mouth' },
  { id: 'ears', label: 'Ears' },
  { id: 'neck', label: 'Neck' },
];

const BODY_CATEGORIES: { id: BodyCategory; label: string }[] = [
  { id: 'build', label: 'Build' },
  { id: 'torso', label: 'Torso' },
  { id: 'arms', label: 'Arms' },
  { id: 'legs', label: 'Legs' },
];

const MODES: { id: SculptMode; label: string }[] = [
  { id: 'face', label: 'Face' },
  { id: 'body', label: 'Body' },
  { id: 'surface', label: 'Surface' },
];

function formatValue(val: number, min: number): string {
  if (min < 0) {
    const n = Math.round(val * 100);
    return n > 0 ? `+${n}` : `${n}`;
  }
  return `${Math.round(val * 100)}%`;
}

function StudioSlider<T>({
  def,
  value,
  onChange,
  onReset,
}: {
  def: SliderDefinition<T>;
  value: number;
  onChange: (v: number) => void;
  onReset: () => void;
}) {
  const isModified = Math.abs(value - def.defaultValue) > 0.005;

  return (
    <div className="flex flex-col gap-0.5 min-w-0">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onDoubleClick={onReset}
          title="Double-click to reset"
          className={`text-xs truncate text-left transition-colors ${
            isModified ? 'text-[#eceef2]' : 'text-[#9ea4b0] hover:text-[#dce0e8]'
          }`}
        >
          {def.label}
        </button>
        <span
          className={`font-mono text-[11px] tabular-nums shrink-0 ${
            isModified ? 'text-[#d98a5c]' : 'text-[#737985]'
          }`}
        >
          {formatValue(value, def.min)}
        </span>
      </div>
      <input
        type="range"
        min={def.min}
        max={def.max}
        step={def.step}
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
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
    </div>
  );
}

export default function ControlDock({
  open,
  onToggleOpen,
  sculptMode,
  onSelectMode,
  activeCategory,
  onSelectCategory,
  face,
  body,
  onChangeFaceParam,
  onChangeBodyParam,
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

  const activeGender = getGenderLabel(face.gender);

  const handleSetGender = (mode: 'feminine' | 'androgynous' | 'masculine') => {
    const targetVal = mode === 'feminine' ? -0.9 : mode === 'masculine' ? 0.9 : 0;
    onCommitCharacter({
      face: { ...face, gender: targetVal },
      body: { ...body },
    });
  };

  const handleSubmitPreset = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = presetName.trim();
    if (!trimmed) return;
    onSavePreset(trimmed);
    setPresetName('');
    setSavingPreset(false);
  };

  const allPresets = [...BUILT_IN_PRESETS, ...customPresets];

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
            onClick={() =>
              onCommitCharacter({
                face: { ...preset.face },
                body: { ...preset.body },
              })
            }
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

  const isFaceCat = (cat: ControlCategory): cat is FaceCategory =>
    cat in FACE_SLIDERS;
  const isBodyCat = (cat: ControlCategory): cat is BodyCategory =>
    cat in BODY_SLIDERS;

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
              {MODES.map((m) => {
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
                  {(sculptMode === 'face' ? FACE_CATEGORIES : BODY_CATEGORIES).map((cat) => {
                    const active = activeCategory === cat.id;
                    return (
                      <button
                        key={cat.id}
                        type="button"
                        onClick={() => onSelectCategory(cat.id)}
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
          {sculptMode === 'face' && activeCategory === 'identity' && (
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

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-x-5 gap-y-2.5">
                  {FACE_SLIDERS.identity.map((def) => (
                    <StudioSlider
                      key={String(def.key)}
                      def={def}
                      value={face[def.key]}
                      onChange={(v) => onChangeFaceParam(def.key, v)}
                      onReset={() => onChangeFaceParam(def.key, DEFAULT_FACE_PARAMS[def.key])}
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
                {FACE_SLIDERS.mouth.map((def) => (
                  <StudioSlider
                    key={String(def.key)}
                    def={def}
                    value={face[def.key]}
                    onChange={(v) => onChangeFaceParam(def.key, v)}
                    onReset={() => onChangeFaceParam(def.key, DEFAULT_FACE_PARAMS[def.key])}
                  />
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2 pt-2.5 border-t border-white/[0.06]">
                <div className="flex items-center gap-2.5">
                  <span className="text-[11px] text-[#89909e] whitespace-nowrap">
                    Lip color
                  </span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {LIP_COLORS.map((lip) => {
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
            </div>
          )}

          {sculptMode === 'face' &&
            activeCategory !== 'identity' &&
            activeCategory !== 'mouth' &&
            isFaceCat(activeCategory) && (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-x-6 gap-y-3">
                {FACE_SLIDERS[activeCategory].map((def) => (
                  <StudioSlider
                    key={String(def.key)}
                    def={def}
                    value={face[def.key]}
                    onChange={(v) => onChangeFaceParam(def.key, v)}
                    onReset={() => onChangeFaceParam(def.key, DEFAULT_FACE_PARAMS[def.key])}
                  />
                ))}
              </div>
            )}

          {sculptMode === 'body' && activeCategory === 'build' && (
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

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-6 gap-y-2.5">
                  {BODY_SLIDERS.build.map((def) => (
                    <StudioSlider
                      key={String(def.key)}
                      def={def}
                      value={body[def.key]}
                      onChange={(v) => onChangeBodyParam(def.key, v)}
                      onReset={() => onChangeBodyParam(def.key, DEFAULT_BODY_PARAMS[def.key])}
                    />
                  ))}
                </div>
              </div>
              {renderPresetsRow()}
            </div>
          )}

          {sculptMode === 'body' &&
            activeCategory !== 'build' &&
            isBodyCat(activeCategory) && (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-x-6 gap-y-3">
                {BODY_SLIDERS[activeCategory].map((def) => (
                  <StudioSlider
                    key={String(def.key)}
                    def={def}
                    value={body[def.key]}
                    onChange={(v) => onChangeBodyParam(def.key, v)}
                    onReset={() => onChangeBodyParam(def.key, DEFAULT_BODY_PARAMS[def.key])}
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
                    {MATERIAL_OPTIONS.map((opt) => {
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
                      {(['low', 'medium', 'high'] as MeshResolution[]).map((res) => (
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
                    {(
                      [
                        { key: 'wireframe', label: 'Wireframe', accent: true },
                        { key: 'showBody', label: 'Full Body', accent: true },
                        { key: 'showEyes', label: 'Eyes', accent: false },
                        { key: 'showBrows', label: 'Brows', accent: false },
                        { key: 'showLashes', label: 'Lashes', accent: false },
                        { key: 'showEars', label: 'Ears', accent: false },
                      ] as const
                    ).map((item) => {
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
                    {SKIN_TONES.map((tone) => (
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
                    {IRIS_COLORS.map((iris) => (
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
                    {HAIR_COLORS.map((hc) => (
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

                <div className="flex items-center gap-2.5">
                  <span className="text-[11px] text-[#89909e] whitespace-nowrap">
                    Lip color
                  </span>
                  <div className="flex items-center gap-1.5">
                    {LIP_COLORS.map((lip) => {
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
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
