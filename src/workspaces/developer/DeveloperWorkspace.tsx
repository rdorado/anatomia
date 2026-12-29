import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CopyPlus } from 'lucide-react';
import ModelSelector from '../../components/ModelSelector';
import type {
  CreateDraftParameterRequest,
  CreateDraftParameterResponse,
  CreateDraftResponse,
  ModelCatalogError,
  ModelDetail,
  ModelSummary,
  UpdateDraftMetadataRequest,
  UpdateDraftParameterRequest,
  UpdateDraftParameterResponse,
} from '../../api/backendClient';
import ComponentSelectorPanel from './ComponentSelectorPanel';
import CreateDraftModal from './CreateDraftModal';
import { canCreateDraftFromSelection } from './createDraftWorkflow';
import { discoverModelComponents } from './developerComponents';
import DeveloperToolbar from './DeveloperToolbar';
import {
  getVisualizationModeLabel,
  type DeveloperVisualizationMode,
} from './developerTopology';
import DraftMetadataEditor from './DraftMetadataEditor';
import DraftParameterEditor from './DraftParameterEditor';
import ModelInspector from './ModelInspector';
import type { DeveloperWorkspaceState } from './DeveloperWorkspaceState';

interface DeveloperWorkspaceProps {
  state: DeveloperWorkspaceState;
  catalogModels?: ModelSummary[];
  catalogErrors?: ModelCatalogError[];
  catalogLoading?: boolean;
  catalogError?: string | null;
  selectedModelDetail?: ModelDetail | null;
  selectedModelLoading?: boolean;
  selectedModelError?: string | null;
  onSelectModel?: (modelId: string) => void;
  onCreateDraft?: (sourceModelId: string, name: string) => Promise<CreateDraftResponse>;
  onSaveDraftMetadata?: (
    modelId: string,
    payload: UpdateDraftMetadataRequest
  ) => Promise<ModelSummary>;
  onSaveDraftParameter?: (
    modelId: string,
    parameterId: string,
    payload: UpdateDraftParameterRequest
  ) => Promise<UpdateDraftParameterResponse>;
  onCreateDraftParameter?: (
    modelId: string,
    payload: CreateDraftParameterRequest
  ) => Promise<CreateDraftParameterResponse>;
  onReloadDraftMetadata?: (modelId: string) => Promise<ModelDetail | null>;
  onMetadataDirtyChange?: (isDirty: boolean) => void;
  onToggleComponentVisibility?: (componentId: string) => void;
  onShowAllComponents?: () => void;
  onHideAllComponents?: () => void;
  onSoloComponent?: (componentId: string) => void;
  onSelectActiveComponent?: (componentId: string) => void;
  onReframePreview?: () => void;
  onChangeVisualizationMode?: (mode: DeveloperVisualizationMode) => void;
  onToggleShowVertices?: () => void;
  onUpdateState?: (next: DeveloperWorkspaceState) => void;
}

interface PlannedModuleItem {
  id: string;
  title: string;
  description: string;
}

const PLANNED_MODULES: readonly PlannedModuleItem[] = [
  {
    id: 'mesh-import',
    title: 'Mesh Import',
    description: 'Load external reference meshes into an isolated authoring document.',
  },
  {
    id: 'selection',
    title: 'Geometry Selection',
    description: 'Inspect and select vertices, edges, and faces.',
  },
  {
    id: 'regions',
    title: 'Semantic Regions',
    description: 'Organize hierarchical anatomical regions on imported meshes.',
  },
  {
    id: 'bindings',
    title: 'Custom Bindings',
    description: 'Bind parameter drivers directly to target geometry regions.',
  },
  {
    id: 'parameters',
    title: 'Dynamic Parameters',
    description: 'Author schema-validated parameter definitions and bounds.',
  },
  {
    id: 'deformers',
    title: 'Deformation Operators',
    description: 'Configure procedural deformation stacks and export definitions.',
  },
  {
    id: 'library',
    title: 'Model Library',
    description: 'Manage packaged and custom YAML model families.',
  },
] as const;

export default function DeveloperWorkspace({
  state,
  catalogModels = [],
  catalogErrors = [],
  catalogLoading = false,
  catalogError = null,
  selectedModelDetail = null,
  selectedModelLoading = false,
  selectedModelError = null,
  onSelectModel,
  onCreateDraft,
  onSaveDraftMetadata,
  onSaveDraftParameter,
  onCreateDraftParameter,
  onReloadDraftMetadata,
  onMetadataDirtyChange,
  onToggleComponentVisibility,
  onShowAllComponents,
  onHideAllComponents,
  onSoloComponent,
  onSelectActiveComponent,
  onReframePreview,
  onChangeVisualizationMode,
  onToggleShowVertices,
}: DeveloperWorkspaceProps) {
  const [createDraftOpen, setCreateDraftOpen] = useState(false);
  const [pendingModelSwitchId, setPendingModelSwitchId] = useState<string | undefined>(
    undefined
  );
  const metadataDirtyRef = useRef(false);
  const parameterDirtyRef = useRef(false);

  useEffect(() => {
    if (!state.isDirty) {
      setPendingModelSwitchId(undefined);
    }
  }, [state.isDirty, state.selectedModelId]);

  const handleRequestSelectModel = useCallback(
    (nextModelId: string) => {
      const currentId = state.selectedModelId ?? '';
      if (nextModelId === currentId) {
        setPendingModelSwitchId(undefined);
        return;
      }
      if (state.isDirty) {
        setPendingModelSwitchId(nextModelId);
        return;
      }
      onSelectModel?.(nextModelId);
    },
    [onSelectModel, state.isDirty, state.selectedModelId]
  );

  const handleConfirmModelSwitch = useCallback(() => {
    if (pendingModelSwitchId === undefined) return;
    const target = pendingModelSwitchId;
    setPendingModelSwitchId(undefined);
    onSelectModel?.(target);
  }, [onSelectModel, pendingModelSwitchId]);

  const handleCancelModelSwitch = useCallback(() => {
    setPendingModelSwitchId(undefined);
  }, []);

  const handleMetadataDirty = useCallback(
    (dirty: boolean) => {
      metadataDirtyRef.current = dirty;
      onMetadataDirtyChange?.(metadataDirtyRef.current || parameterDirtyRef.current);
    },
    [onMetadataDirtyChange]
  );

  const handleParameterDirty = useCallback(
    (dirty: boolean) => {
      parameterDirtyRef.current = dirty;
      onMetadataDirtyChange?.(metadataDirtyRef.current || parameterDirtyRef.current);
    },
    [onMetadataDirtyChange]
  );

  const selectedSummary = state.selectedModelId
    ? catalogModels.find((m) => m.modelId === state.selectedModelId) ?? null
    : null;
  const selectedCatalogError = state.selectedModelId
    ? catalogErrors.find((e) => e.modelId === state.selectedModelId) ?? null
    : null;
  const discoveredComponents = discoverModelComponents(
    selectedModelDetail,
    selectedSummary
  );
  const labelById = new Map(
    discoveredComponents.map((comp) => [comp.id, comp.label || comp.id])
  );
  const visibleLabels = state.visibleComponentIds
    .map((id) => labelById.get(id) || id);
  const activeComponentLabel = state.activeComponentId
    ? labelById.get(state.activeComponentId) || state.activeComponentId
    : null;

  const canCreateDraft = canCreateDraftFromSelection({
    selectedModelId: state.selectedModelId,
    summary: selectedSummary,
    catalogError: selectedCatalogError,
    selectionError: state.selectionError,
    catalogLoading,
  });

  return (
    <section
      aria-label="Developer Mode workspace"
      className="pointer-events-none fixed inset-x-0 bottom-0 top-[60px] z-10 flex flex-col"
    >
      <DeveloperToolbar
        visualizationMode={state.visualizationMode}
        showVertices={state.showVertices}
        onChangeVisualizationMode={onChangeVisualizationMode}
        onToggleShowVertices={onToggleShowVertices}
      />

      <div className="relative flex min-h-0 flex-1">
        {/* Main Viewport Area (transparent so the shared 3D canvas remains interactive) */}
        <div
          aria-label="Developer Mode 3D viewport area"
          className="pointer-events-none relative flex min-w-0 flex-1 items-end justify-center p-6"
        >
          <div className="rounded-lg border border-white/10 bg-[#191b1f]/80 px-4 py-2.5 text-center backdrop-blur-md">
            <p className="text-xs font-medium text-[#dce0e8]">
              {state.selectedDocumentId
                ? `Document: ${state.selectedDocumentId}`
                : state.selectedModelId
                  ? `Previewing: ${
                      selectedSummary?.name || selectedSummary?.label || state.selectedModelId
                    }${
                      visibleLabels.length > 0
                        ? ` · ${visibleLabels.join(', ')}`
                        : ' · All hidden'
                    }`
                  : 'No authoring mesh document loaded'}
            </p>
            <p className="mt-0.5 text-[11px] text-[#8c93a0]">
              {state.selectedModelId
                ? activeComponentLabel
                  ? `Active target: ${activeComponentLabel} · Read-only 3D preview.`
                  : 'Read-only 3D model preview. Mesh editing tools are not implemented yet.'
                : 'Select a model to preview it in the 3D viewport. Mesh editing tools are not implemented yet.'}
            </p>
          </div>
        </div>

        {/* Side Panel: Model Selector, Draft Creation, Component Selector, Model Inspector & Planned Developer Tools */}
        <aside
          aria-label="Planned developer modules"
          className="pointer-events-auto studio-scroll flex w-80 sm:w-96 max-w-[90vw] shrink-0 flex-col overflow-y-auto border-l border-white/10 bg-[#191b1f]/90 p-5 backdrop-blur-md"
        >
          <div className="border-b border-white/10 pb-4 mb-4">
            <ModelSelector
              id="developer-model-selector"
              workspace="developer"
              models={catalogModels}
              catalogErrors={catalogErrors}
              selectedModelId={state.selectedModelId}
              onSelectModel={handleRequestSelectModel}
              loading={catalogLoading}
              error={catalogError}
              selectionError={state.selectionError}
              allowEmptySelection
            />

            {pendingModelSwitchId !== undefined && (
              <div
                role="alert"
                aria-label="Unsaved draft changes warning"
                className="mt-2.5 rounded-lg border border-amber-400/35 bg-amber-500/10 p-2.5 text-[11px] leading-relaxed text-amber-100"
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-amber-200">Unsaved draft changes</p>
                    <p className="mt-0.5 text-amber-100/90">
                      Switching models will discard unsaved parameter or metadata edits.
                    </p>
                  </div>
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCancelModelSwitch}
                    className="flex-1 rounded-md border border-white/15 bg-white/[0.04] px-2 py-1 text-[11px] font-medium text-[#eceef2] hover:bg-white/[0.1] transition-colors cursor-pointer"
                  >
                    Keep editing
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmModelSwitch}
                    className="flex-1 rounded-md bg-amber-400/90 px-2 py-1 text-[11px] font-semibold text-[#141518] hover:bg-amber-300 transition-colors cursor-pointer"
                  >
                    Discard &amp; switch
                  </button>
                </div>
              </div>
            )}

            <div className="mt-3 flex items-center justify-between gap-2">
              <button
                type="button"
                disabled={!canCreateDraft}
                aria-disabled={!canCreateDraft}
                onClick={() => {
                  if (canCreateDraft) setCreateDraftOpen(true);
                }}
                title={
                  canCreateDraft
                    ? `Create an independent editable draft from ${selectedSummary?.label || state.selectedModelId}`
                    : 'Select a valid available model to create a draft'
                }
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-[#d98a5c]/40 bg-[#d98a5c]/12 px-3 py-2 text-xs font-medium text-[#f1c4a8] hover:bg-[#d98a5c]/20 hover:text-[#eceef2] disabled:border-white/10 disabled:bg-white/[0.03] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
              >
                <CopyPlus className="h-3.5 w-3.5 shrink-0" />
                <span>Create Draft</span>
              </button>
            </div>
          </div>

          <ComponentSelectorPanel
            selectedModelId={state.selectedModelId}
            summary={selectedSummary}
            detail={selectedModelDetail}
            catalogError={selectedCatalogError}
            selectionError={state.selectionError}
            loading={selectedModelLoading}
            error={selectedModelError}
            visibleComponentIds={state.visibleComponentIds}
            activeComponentId={state.activeComponentId}
            componentError={state.componentError}
            onToggleVisibility={onToggleComponentVisibility}
            onShowAll={onShowAllComponents}
            onHideAll={onHideAllComponents}
            onSoloComponent={onSoloComponent}
            onSelectActiveComponent={onSelectActiveComponent}
            onReframePreview={onReframePreview}
          />

          <DraftMetadataEditor
            selectedModelId={state.selectedModelId}
            summary={selectedSummary}
            detail={selectedModelDetail}
            catalogError={selectedCatalogError}
            selectionError={state.selectionError}
            loading={selectedModelLoading}
            onSaveMetadata={onSaveDraftMetadata}
            onReloadDraft={onReloadDraftMetadata}
            onDirtyChange={handleMetadataDirty}
          />

          <DraftParameterEditor
            selectedModelId={state.selectedModelId}
            summary={selectedSummary}
            detail={selectedModelDetail}
            catalogError={selectedCatalogError}
            selectionError={state.selectionError}
            loading={selectedModelLoading}
            onSaveParameter={onSaveDraftParameter}
            onCreateParameter={onCreateDraftParameter}
            onReloadDraft={onReloadDraftMetadata}
            onDirtyChange={handleParameterDirty}
          />

          <ModelInspector
            selectedModelId={state.selectedModelId}
            summary={selectedSummary}
            detail={selectedModelDetail}
            catalogError={selectedCatalogError}
            selectionError={state.selectionError}
            loading={selectedModelLoading}
            error={selectedModelError}
          />

          <div className="border-b border-white/10 pb-3">
            <h2 className="font-display text-xs font-semibold uppercase tracking-wider text-[#d98a5c]">
              Planned Tools
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[#949aa6]">
              Mesh import, selection, region authoring, bindings, and deformation tools are not implemented yet.
            </p>
          </div>

          <div className="mt-4 space-y-2.5">
            {PLANNED_MODULES.map((mod) => (
              <div
                key={mod.id}
                className="rounded-lg border border-white/5 bg-white/[0.02] p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[#cfd4de]">{mod.title}</span>
                  <span className="text-[10px] font-medium uppercase tracking-wide text-[#7c8390]">
                    Planned
                  </span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-[#848b98]">
                  {mod.description}
                </p>
              </div>
            ))}
          </div>

          <div className="mt-auto pt-4">
            <div className="rounded-lg border border-white/5 bg-white/[0.02] px-3 py-2 text-[11px] text-[#8c93a0]">
              <div className="flex items-center justify-between">
                <span>Display mode</span>
                <span className="font-mono text-[#cfd4de]">
                  {getVisualizationModeLabel(state.visualizationMode)}
                  {state.visualizationMode === 'wireframe-vertices' && !state.showVertices
                    ? ' (verts hidden)'
                    : ''}
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between">
                <span>Active component</span>
                <span className="font-mono text-[#cfd4de]">
                  {state.activeComponentId ?? 'none'}
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between">
                <span>Active tool</span>
                <span className="font-mono text-[#cfd4de]">{state.activeTool}</span>
              </div>
              <div className="mt-1 flex items-center justify-between">
                <span>Document state</span>
                <span className="font-mono text-[#cfd4de]">
                  {state.isDirty ? 'modified' : 'clean'}
                </span>
              </div>
            </div>
          </div>
        </aside>
      </div>

      {onCreateDraft && (
        <CreateDraftModal
          open={createDraftOpen && canCreateDraft}
          sourceModelId={state.selectedModelId}
          sourceSummary={selectedSummary}
          onClose={() => setCreateDraftOpen(false)}
          onCreateDraft={onCreateDraft}
        />
      )}
    </section>
  );
}


