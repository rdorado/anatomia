import ControlDock from '../../components/ControlDock';
import ExportModal from '../../components/ExportModal';
import type { MeshStats } from '../../components/Viewport3D';
import type {
  BodyParams,
  CharacterParams,
  ControlCategory,
  FaceParams,
  MaterialAppearance,
  MeshResolution,
  SculptMode,
} from '../../types/faceParams';
import type {
  ModelDetail,
  ModelParameterValue,
  ModelPresetDTO,
} from '../../api/backendClient';

export interface SculptWorkspaceProps {
  dockOpen: boolean;
  onToggleDockOpen: () => void;
  exportOpen: boolean;
  onCloseExport: () => void;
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
  onCommitCharacter: (
    next: CharacterParams,
    extra?: Record<string, ModelParameterValue>
  ) => void;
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

export default function SculptWorkspace({
  dockOpen,
  onToggleDockOpen,
  exportOpen,
  onCloseExport,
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
}: SculptWorkspaceProps) {
  return (
    <>
      <ControlDock
        open={dockOpen}
        onToggleOpen={onToggleDockOpen}
        modelDetail={modelDetail}
        sculptMode={sculptMode}
        onSelectMode={onSelectMode}
        activeCategory={activeCategory}
        onSelectCategory={onSelectCategory}
        face={face}
        body={body}
        extraValues={extraValues}
        onChangeFaceParam={onChangeFaceParam}
        onChangeBodyParam={onChangeBodyParam}
        onChangeExtraParam={onChangeExtraParam}
        onCommitCharacter={onCommitCharacter}
        onResetCategory={onResetCategory}
        onResetAll={onResetAll}
        onRandomize={onRandomize}
        onUndo={onUndo}
        canUndo={canUndo}
        appearance={appearance}
        onChangeAppearance={onChangeAppearance}
        resolution={resolution}
        onChangeResolution={onChangeResolution}
        customPresets={customPresets}
        onSavePreset={onSavePreset}
        onDeletePreset={onDeletePreset}
        meshStats={meshStats}
      />

      <ExportModal
        open={exportOpen}
        onClose={onCloseExport}
        modelDetail={modelDetail}
        face={face}
        body={body}
        extraValues={extraValues}
        defaultResolution={resolution}
        defaultIncludeBody={appearance.showBody}
        defaultIncludeEars={appearance.showEars}
        defaultIncludeEyes={appearance.showEyes}
        defaultIncludeBrows={appearance.showBrows}
        defaultIncludeLashes={appearance.showLashes}
      />
    </>
  );
}
