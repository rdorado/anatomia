import ControlDock from '../../components/ControlDock';
import ExportModal from '../../components/ExportModal';
import ModelSelector from '../../components/ModelSelector';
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
  ModelCatalogError,
  ModelDetail,
  ModelParameterValue,
  ModelPresetDTO,
  ModelSummary,
  ParameterSchema,
} from '../../api/backendClient';
import type { ModelSelectionError } from '../modelSelectionState';

export interface SculptWorkspaceProps {
  dockOpen: boolean;
  onToggleDockOpen: () => void;
  exportOpen: boolean;
  onCloseExport: () => void;
  modelDetail: ModelDetail | null;
  schemaLoading?: boolean;
  schemaError?: string | null;
  catalogModels?: ModelSummary[];
  catalogErrors?: ModelCatalogError[];
  catalogLoading?: boolean;
  catalogError?: string | null;
  selectedModelId?: string | null;
  selectionError?: ModelSelectionError | null;
  onSelectModel?: (modelId: string) => void;
  sculptMode: SculptMode;
  onSelectMode: (mode: SculptMode) => void;
  activeCategory: ControlCategory;
  onSelectCategory: (cat: ControlCategory) => void;
  face: FaceParams;
  body: BodyParams;
  extraValues: Record<string, ModelParameterValue>;
  parameterValues?: Record<string, ModelParameterValue>;
  onChangeFaceParam: (key: keyof FaceParams, value: number) => void;
  onChangeBodyParam: (key: keyof BodyParams, value: number) => void;
  onChangeExtraParam: (id: string, value: ModelParameterValue) => void;
  onChangeParam?: (def: ParameterSchema, value: ModelParameterValue) => void;
  onCommitCharacter: (
    next: CharacterParams,
    extra?: Record<string, ModelParameterValue>,
    values?: Record<string, ModelParameterValue>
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
  schemaLoading = false,
  schemaError = null,
  catalogModels = [],
  catalogErrors = [],
  catalogLoading = false,
  catalogError = null,
  selectedModelId = modelDetail?.modelId ?? null,
  selectionError = null,
  onSelectModel,
  sculptMode,
  onSelectMode,
  activeCategory,
  onSelectCategory,
  face,
  body,
  extraValues,
  parameterValues,
  onChangeFaceParam,
  onChangeBodyParam,
  onChangeExtraParam,
  onChangeParam,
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
      {onSelectModel && (
        <div
          aria-label="Sculpt model selection"
          className="pointer-events-auto fixed left-6 top-[68px] z-20 rounded-lg border border-white/10 bg-[#191b1f]/85 px-3 py-2 backdrop-blur-md shadow-[0_8px_24px_rgba(0,0,0,0.35)]"
        >
          <ModelSelector
            id="sculpt-model-selector"
            workspace="sculpt"
            models={catalogModels}
            catalogErrors={catalogErrors}
            selectedModelId={selectedModelId}
            onSelectModel={onSelectModel}
            loading={catalogLoading}
            error={catalogError}
            selectionError={selectionError}
            allowEmptySelection={false}
            compact
          />
        </div>
      )}

      <ControlDock
        open={dockOpen}
        onToggleOpen={onToggleDockOpen}
        modelDetail={modelDetail}
        selectedModelId={selectedModelId}
        schemaLoading={schemaLoading}
        schemaError={schemaError}
        sculptMode={sculptMode}
        onSelectMode={onSelectMode}
        activeCategory={activeCategory}
        onSelectCategory={onSelectCategory}
        face={face}
        body={body}
        extraValues={extraValues}
        parameterValues={parameterValues}
        onChangeFaceParam={onChangeFaceParam}
        onChangeBodyParam={onChangeBodyParam}
        onChangeExtraParam={onChangeExtraParam}
        onChangeParam={onChangeParam}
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
        selectedModelId={selectedModelId}
        selectionError={selectionError}
        modelDetail={modelDetail}
        face={face}
        body={body}
        extraValues={extraValues}
        parameterValues={parameterValues}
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
