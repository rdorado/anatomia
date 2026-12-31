import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  AlertTriangle,
  Box,
  CopyPlus,
  FileText,
  FolderGit2,
  FolderTree,
  Layers,
  ShieldCheck,
  Sliders,
  SlidersHorizontal,
  type LucideIcon,
} from 'lucide-react';
import ModelSelector from '../../components/ModelSelector';
import type {
  CreateDraftParameterRequest,
  CreateDraftParameterResponse,
  CreateDraftResponse,
  DeleteDraftParameterRequest,
  DeleteDraftParameterResponse,
  DraftValidationReport,
  GeometryBindingDocumentResponse,
  GeometryBindingMutationResponse,
  ImportMeshAssetRequest,
  MeshAssetImportResponse,
  MeshAssetRecord,
  MeshTopologySummaryResponse,
  ModelCatalogError,
  ModelDetail,
  ModelSummary,
  ParameterDependencyReport,
  SemanticRegionDocumentResponse,
  SemanticRegionMutationResponse,
  UpdateDraftConfigurationRequest,
  UpdateDraftConfigurationResponse,
  UpdateDraftMetadataRequest,
  UpdateDraftParameterLifecycleRequest,
  UpdateDraftParameterLifecycleResponse,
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
import DraftConfigurationEditor, {
  type ActiveConfigurationPreviewInfo,
} from './DraftConfigurationEditor';
import DraftLifecyclePanel from './DraftLifecyclePanel';
import DraftMeshAssetsPanel from './DraftMeshAssetsPanel';
import DraftMetadataEditor from './DraftMetadataEditor';
import DraftParameterEditor from './DraftParameterEditor';
import { resolveImportMeshToolbarState } from './draftMeshAssets';
import type {
  DecodedImportedMeshPreview,
  DeveloperPreviewSource,
  ImportedMeshVisualizationOptions,
} from './importedMeshPreview';
import ModelInspector from './ModelInspector';
import GeometryBindingsPanel from './GeometryBindingsPanel';
import SemanticRegionsPanel from './SemanticRegionsPanel';
import { resolveBindingsToolbarState } from './geometryBindings';
import {
  DEVELOPER_SECTIONS,
  getDeveloperActiveSection,
  getDeveloperGeometrySelection,
  getDeveloperSectionMeta,
  normalizeDeveloperSectionId,
  resolveDeveloperNavigationTargetForAnchor,
  resolveNextDeveloperSectionKey,
  setDeveloperActiveSection,
  transferFocusOutOfHiddenPanels,
  type ConfigurationSubSectionId,
  type DeveloperSectionId,
  type DeveloperWorkspaceState,
} from './DeveloperWorkspaceState';
import type {
  GeometryElementKind,
  GeometrySelectionScope,
} from './geometrySelection';
import { resolveGeometryPickingEligibility } from './geometryPicking';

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
  onDeleteDraftParameter?: (
    modelId: string,
    parameterId: string,
    payload: DeleteDraftParameterRequest
  ) => Promise<DeleteDraftParameterResponse>;
  onUpdateDraftParameterLifecycle?: (
    modelId: string,
    parameterId: string,
    payload: UpdateDraftParameterLifecycleRequest
  ) => Promise<UpdateDraftParameterLifecycleResponse>;
  onFetchParameterDependencies?: (
    modelId: string,
    parameterId: string,
    signal?: AbortSignal
  ) => Promise<ParameterDependencyReport>;
  activeConfigurationPreview?: ActiveConfigurationPreviewInfo | null;
  onPreviewDraftConfiguration?: (
    modelId: string,
    payload: {
      expectedModelRevision: string;
      changes: Record<string, Record<string, unknown>>;
    }
  ) => Promise<ActiveConfigurationPreviewInfo | null>;
  onClearDraftConfigurationPreview?: () => void;
  onSaveDraftConfiguration?: (
    modelId: string,
    payload: UpdateDraftConfigurationRequest
  ) => Promise<UpdateDraftConfigurationResponse>;
  onImportMeshAsset?: (
    modelId: string,
    request: ImportMeshAssetRequest,
    signal?: AbortSignal
  ) => Promise<MeshAssetImportResponse>;
  onReloadDraftForAssets?: (modelId: string) => Promise<ModelDetail | null>;
  onSemanticRegionCommitted?: (
    modelId: string,
    response: SemanticRegionMutationResponse
  ) => Promise<void> | void;
  onReloadDraftForRegions?: (modelId: string) => Promise<ModelDetail | null>;
  initialSemanticRegionDocument?: SemanticRegionDocumentResponse | null;
  initialSelectedRegionId?: string | null;
  onGeometryBindingCommitted?: (
    modelId: string,
    response: GeometryBindingMutationResponse
  ) => Promise<void> | void;
  onReloadDraftForBindings?: (modelId: string) => Promise<ModelDetail | null>;
  initialGeometryBindingsDocument?: GeometryBindingDocumentResponse | null;
  initialGeometryBindingAssets?: MeshAssetRecord[] | null;
  initialSelectedBindingId?: string | null;
  previewSource?: DeveloperPreviewSource;
  activeImportedPreview?: DecodedImportedMeshPreview | null;
  importedPreviewLoading?: boolean;
  importedPreviewError?: string | null;
  importedVisualizationOptions?: ImportedMeshVisualizationOptions;
  onPreviewImportedAsset?: (
    modelId: string,
    asset: MeshAssetRecord,
    existingSummary?: MeshTopologySummaryResponse | null
  ) => Promise<void> | void;
  onSwitchPreviewSource?: (source: DeveloperPreviewSource) => void;
  onFitImportedMesh?: () => void;
  onChangeImportedVisualizationOptions?: (
    patch: Partial<ImportedMeshVisualizationOptions>
  ) => void;
  onReloadDraftMetadata?: (modelId: string) => Promise<ModelDetail | null>;
  draftValidationReport?: DraftValidationReport | null;
  draftValidationLoading?: boolean;
  draftValidationError?: string | null;
  onValidateDraft?: (modelId: string) => Promise<DraftValidationReport | null>;
  onCloseDraft?: () => void;
  onReopenDraft?: (modelId: string) => Promise<void> | void;
  onMetadataDirtyChange?: (isDirty: boolean) => void;
  onToggleComponentVisibility?: (componentId: string) => void;
  onShowAllComponents?: () => void;
  onHideAllComponents?: () => void;
  onSoloComponent?: (componentId: string) => void;
  onSelectActiveComponent?: (componentId: string) => void;
  onReframePreview?: () => void;
  onChangeVisualizationMode?: (mode: DeveloperVisualizationMode) => void;
  onToggleShowVertices?: () => void;
  onSelectSection?: (section: DeveloperSectionId) => void;
  onSyncGeometrySelectionScope?: (scope: GeometrySelectionScope | null) => void;
  onSelectGeometryElementKind?: (kind: GeometryElementKind) => void;
  onClearActiveGeometrySelection?: () => void;
  onClearAllGeometrySelection?: () => void;
  onUpdateState?: (next: DeveloperWorkspaceState) => void;
}

const SECTION_ICONS: Record<DeveloperSectionId, LucideIcon> = {
  overview: FileText,
  'mesh-assets': Box,
  components: Layers,
  parameters: Sliders,
  configuration: SlidersHorizontal,
  regions: FolderTree,
  bindings: FolderGit2,
  validation: ShieldCheck,
};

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
  onDeleteDraftParameter,
  onUpdateDraftParameterLifecycle,
  onFetchParameterDependencies,
  activeConfigurationPreview = null,
  onPreviewDraftConfiguration,
  onClearDraftConfigurationPreview,
  onSaveDraftConfiguration,
  onImportMeshAsset,
  onReloadDraftForAssets,
  onSemanticRegionCommitted,
  onReloadDraftForRegions,
  initialSemanticRegionDocument = null,
  initialSelectedRegionId = null,
  onGeometryBindingCommitted,
  onReloadDraftForBindings,
  initialGeometryBindingsDocument = null,
  initialGeometryBindingAssets = null,
  initialSelectedBindingId = null,
  previewSource = 'procedural',
  activeImportedPreview = null,
  importedPreviewLoading = false,
  importedPreviewError = null,
  importedVisualizationOptions,
  onPreviewImportedAsset,
  onSwitchPreviewSource,
  onFitImportedMesh,
  onChangeImportedVisualizationOptions,
  onReloadDraftMetadata,
  draftValidationReport = null,
  draftValidationLoading = false,
  draftValidationError = null,
  onValidateDraft,
  onCloseDraft,
  onReopenDraft,
  onMetadataDirtyChange,
  onToggleComponentVisibility,
  onShowAllComponents,
  onHideAllComponents,
  onSoloComponent,
  onSelectActiveComponent,
  onReframePreview,
  onChangeVisualizationMode,
  onToggleShowVertices,
  onSelectSection,
  onSyncGeometrySelectionScope,
  onSelectGeometryElementKind,
  onClearActiveGeometrySelection,
  onClearAllGeometrySelection,
  onUpdateState,
}: DeveloperWorkspaceProps) {
  const [createDraftOpen, setCreateDraftOpen] = useState(false);
  const [importFocusTrigger, setImportFocusTrigger] = useState(0);
  const [requestedConfigSubSection, setRequestedConfigSubSection] =
    useState<ConfigurationSubSectionId | null>(null);
  const [requestedConfigSubSectionSeq, setRequestedConfigSubSectionSeq] = useState(0);
  const [pendingModelSwitchId, setPendingModelSwitchId] = useState<string | undefined>(
    undefined
  );
  const [localSection, setLocalSection] = useState<DeveloperSectionId>(() =>
    getDeveloperActiveSection(state)
  );
  const [dirtySections, setDirtySections] = useState<{
    overview: boolean;
    parameters: boolean;
    configuration: boolean;
    'mesh-assets': boolean;
    regions: boolean;
    bindings: boolean;
  }>({
    overview: false,
    parameters: false,
    configuration: false,
    'mesh-assets': false,
    regions: false,
    bindings: false,
  });
  const metadataDirtyRef = useRef(false);
  const parameterDirtyRef = useRef(false);
  const configDirtyRef = useRef(false);
  const meshAssetsDirtyRef = useRef(false);
  const regionsDirtyRef = useRef(false);
  const bindingsDirtyRef = useRef(false);

  const isSectionControlled = Boolean(onSelectSection || onUpdateState);
  const activeSection = isSectionControlled
    ? getDeveloperActiveSection(state)
    : localSection;
  const activeSectionMeta = getDeveloperSectionMeta(activeSection);

  useEffect(() => {
    setLocalSection(getDeveloperActiveSection(state));
  }, [state.activeSection, state.selectedModelId]);

  // Prevent focus from remaining inside a newly hidden workspace tabpanel
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const inactivePanels = DEVELOPER_SECTIONS.filter((s) => s.id !== activeSection).map(
      (s) => document.getElementById(`developer-nav-panel-${s.id}`)
    );
    const activeTab = document.getElementById(`developer-nav-tab-${activeSection}`);
    transferFocusOutOfHiddenPanels(inactivePanels, activeTab, document.activeElement);
  }, [activeSection]);

  useEffect(() => {
    metadataDirtyRef.current = false;
    parameterDirtyRef.current = false;
    configDirtyRef.current = false;
    meshAssetsDirtyRef.current = false;
    regionsDirtyRef.current = false;
    bindingsDirtyRef.current = false;
    setDirtySections({
      overview: false,
      parameters: false,
      configuration: false,
      'mesh-assets': false,
      regions: false,
      bindings: false,
    });
  }, [state.selectedModelId]);

  const handleSelectSection = useCallback(
    (nextSection: DeveloperSectionId) => {
      const normalized = normalizeDeveloperSectionId(nextSection);
      setLocalSection(normalized);
      if (onSelectSection) {
        onSelectSection(normalized);
      } else if (onUpdateState) {
        onUpdateState(setDeveloperActiveSection(state, normalized));
      }
    },
    [onSelectSection, onUpdateState, state]
  );

  const handleNavTabKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>, currentId: DeveloperSectionId) => {
      const nextId = resolveNextDeveloperSectionKey(currentId, e.key);
      if (!nextId) return;
      e.preventDefault();
      handleSelectSection(nextId);
      if (typeof document !== 'undefined') {
        document.getElementById(`developer-nav-tab-${nextId}`)?.focus();
      }
    },
    [handleSelectSection]
  );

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

  const emitCombinedDirty = useCallback(() => {
    onMetadataDirtyChange?.(
      metadataDirtyRef.current ||
        parameterDirtyRef.current ||
        configDirtyRef.current ||
        meshAssetsDirtyRef.current ||
        regionsDirtyRef.current ||
        bindingsDirtyRef.current
    );
  }, [onMetadataDirtyChange]);

  const handleMetadataDirty = useCallback(
    (dirty: boolean) => {
      metadataDirtyRef.current = dirty;
      setDirtySections((prev) =>
        prev.overview === dirty ? prev : { ...prev, overview: dirty }
      );
      emitCombinedDirty();
    },
    [emitCombinedDirty]
  );

  const handleParameterDirty = useCallback(
    (dirty: boolean) => {
      parameterDirtyRef.current = dirty;
      setDirtySections((prev) =>
        prev.parameters === dirty ? prev : { ...prev, parameters: dirty }
      );
      emitCombinedDirty();
    },
    [emitCombinedDirty]
  );

  const handleConfigurationDirty = useCallback(
    (dirty: boolean) => {
      configDirtyRef.current = dirty;
      setDirtySections((prev) =>
        prev.configuration === dirty ? prev : { ...prev, configuration: dirty }
      );
      emitCombinedDirty();
    },
    [emitCombinedDirty]
  );

  const handleMeshAssetsDirty = useCallback(
    (dirty: boolean) => {
      meshAssetsDirtyRef.current = dirty;
      setDirtySections((prev) =>
        prev['mesh-assets'] === dirty ? prev : { ...prev, 'mesh-assets': dirty }
      );
      emitCombinedDirty();
    },
    [emitCombinedDirty]
  );

  const handleRegionsDirty = useCallback(
    (dirty: boolean) => {
      regionsDirtyRef.current = dirty;
      setDirtySections((prev) =>
        prev.regions === dirty ? prev : { ...prev, regions: dirty }
      );
      emitCombinedDirty();
    },
    [emitCombinedDirty]
  );

  const handleBindingsDirty = useCallback(
    (dirty: boolean) => {
      bindingsDirtyRef.current = dirty;
      setDirtySections((prev) =>
        prev.bindings === dirty ? prev : { ...prev, bindings: dirty }
      );
      emitCombinedDirty();
    },
    [emitCombinedDirty]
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

  const importToolbarState = resolveImportMeshToolbarState({
    selectedModelId: state.selectedModelId,
    summary: selectedSummary,
    detail: selectedModelDetail,
    catalogError: selectedCatalogError,
    selectionError: state.selectionError,
  });

  const bindingsToolbarState = resolveBindingsToolbarState({
    selectedModelId: state.selectedModelId,
    summary: selectedSummary,
    detail: selectedModelDetail,
    catalogError: selectedCatalogError,
    selectionError: state.selectionError,
  });

  const geometrySelection = getDeveloperGeometrySelection(state);
  const geometryPickingEligibility = resolveGeometryPickingEligibility({
    workspace: 'developer',
    previewSource,
    selectedModelId: state.selectedModelId,
    importedAssetPreview: activeImportedPreview,
    selectionScope: geometrySelection.scope,
  });

  const handleToolbarImportMeshClick = useCallback(() => {
    if (!importToolbarState.enabled) return;
    handleSelectSection('mesh-assets');
    setImportFocusTrigger((n) => n + 1);
  }, [handleSelectSection, importToolbarState.enabled]);

  const handleToolbarBindingsClick = useCallback(() => {
    if (!bindingsToolbarState.enabled) return;
    handleSelectSection('bindings');
  }, [bindingsToolbarState.enabled, handleSelectSection]);

  const handleNavigateToAnchor = useCallback(
    (anchorId: string) => {
      const target = resolveDeveloperNavigationTargetForAnchor(anchorId);
      handleSelectSection(target.section);
      if (target.configurationSubSection) {
        setRequestedConfigSubSection(target.configurationSubSection);
        setRequestedConfigSubSectionSeq((n) => n + 1);
      }
      if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        const scrollToAnchor = () => {
          const el = document.getElementById(anchorId);
          if (el && typeof el.scrollIntoView === 'function') {
            el.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        };
        if (typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(scrollToAnchor);
        } else {
          scrollToAnchor();
        }
      }
    },
    [handleSelectSection]
  );

  const handleFocusModelSelector = useCallback(() => {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('developer-model-selector');
    if (el) {
      el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      el.focus();
    }
  }, []);

  return (
    <section
      aria-label="Developer Mode workspace"
      className="pointer-events-none fixed inset-x-0 bottom-0 top-[60px] z-10 flex flex-col"
    >
      <DeveloperToolbar
        visualizationMode={state.visualizationMode}
        showVertices={state.showVertices}
        importMeshEnabled={importToolbarState.enabled}
        importMeshTitle={importToolbarState.reason}
        onImportMeshClick={handleToolbarImportMeshClick}
        bindingsEnabled={bindingsToolbarState.enabled}
        bindingsActive={activeSection === 'bindings'}
        bindingsTitle={bindingsToolbarState.reason}
        onBindingsClick={handleToolbarBindingsClick}
        selectionToolsEnabled={geometryPickingEligibility.enabled}
        selectionToolsDisabledReason={geometryPickingEligibility.reason}
        activeSelectionKind={geometrySelection.activeKind}
        onSelectGeometryElementKind={onSelectGeometryElementKind}
        onChangeVisualizationMode={onChangeVisualizationMode}
        onToggleShowVertices={onToggleShowVertices}
      />

      <div className="relative flex min-h-0 flex-1">
        {/* Main Viewport Area (transparent so the shared 3D canvas remains interactive) */}
        <div
          aria-label="Developer Mode 3D viewport area"
          className="pointer-events-none relative flex min-w-0 flex-1 items-end justify-center p-3 sm:p-6"
        >
          <div className="pointer-events-auto max-w-full rounded-lg border border-white/10 bg-[#191b1f]/80 px-3 py-2 sm:px-4 sm:py-2.5 text-center backdrop-blur-md">
            {previewSource === 'imported' &&
            activeImportedPreview &&
            activeImportedPreview.modelId === state.selectedModelId &&
            !activeImportedPreview.isDisposed() ? (
              <div data-imported-viewport-banner="true">
                <p className="text-xs font-medium text-sky-200">
                  Imported OBJ Preview: {activeImportedPreview.originalFilename}
                  {activeImportedPreview.isPartial ? ' · Partial Inspection Mode' : ''}
                </p>
                <p className="mt-0.5 text-[11px] text-[#949aa6]">
                  {activeImportedPreview.sourceCounts.vertices.toLocaleString()} source verts ·{' '}
                  {activeImportedPreview.sourceCounts.faces.toLocaleString()} source polys ·{' '}
                  {activeImportedPreview.sourceCounts.edges.toLocaleString()} canonical edges ·{' '}
                  {activeImportedPreview.sourceCounts.triangles.toLocaleString()} derived tris (read-only)
                </p>
                <div className="mt-2 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => onFitImportedMesh?.()}
                    className="rounded border border-[#d98a5c]/45 bg-[#d98a5c]/15 px-2.5 py-0.5 text-[10px] font-semibold text-[#f1c4a8] hover:bg-[#d98a5c]/25 transition-colors cursor-pointer"
                  >
                    Fit Imported Mesh
                  </button>
                  <button
                    type="button"
                    onClick={() => onSwitchPreviewSource?.('procedural')}
                    className="rounded border border-white/15 bg-white/[0.06] px-2.5 py-0.5 text-[10px] font-medium text-[#dce0e8] hover:bg-white/[0.12] transition-colors cursor-pointer"
                  >
                    Return to Procedural Preview
                  </button>
                </div>
              </div>
            ) : (
              <>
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
                  {activeConfigurationPreview &&
                  activeConfigurationPreview.modelId === state.selectedModelId
                    ? 'Previewing unsaved anatomical coefficient changes (low-res). Original saved draft is untouched.'
                    : state.selectedModelId
                      ? activeComponentLabel
                        ? `Active target: ${activeComponentLabel} · Read-only 3D preview.`
                        : 'Read-only 3D model preview. Mesh editing tools are not implemented yet.'
                      : 'Select a model to preview it in the 3D viewport. Mesh editing tools are not implemented yet.'}
                </p>
              </>
            )}
          </div>
        </div>

        {/* Bounded Developer Mode Workspace Shell: Navigation Rail/Tabs + Contextual Editor Panel */}
        <aside
          aria-label="Developer workspace navigation and editors"
          data-developer-workspace-dock="true"
          className="pointer-events-auto flex w-[320px] sm:w-[390px] lg:w-[560px] xl:w-[680px] 2xl:w-[740px] max-w-[94vw] shrink-0 flex-col lg:flex-row min-h-0 overflow-hidden border-l border-white/10 bg-[#191b1f]/92 backdrop-blur-md"
        >
          {/* Compact Workspace Navigation Rail (lg+) / Wrapping Tab Bar (< lg) */}
          <nav
            aria-label="Developer workspace sections"
            data-developer-nav="true"
            className="shrink-0 border-b border-white/10 bg-[#14161a]/75 p-2 lg:w-[148px] lg:border-b-0 lg:border-r lg:border-white/10 lg:p-2.5"
          >
            <div
              role="tablist"
              aria-label="Developer Mode sections"
              className="flex flex-row flex-wrap gap-1 lg:flex-col lg:flex-nowrap lg:gap-1"
            >
              {DEVELOPER_SECTIONS.map((section) => {
                const isActive = activeSection === section.id;
                const Icon = SECTION_ICONS[section.id];
                const isDirtySection =
                  section.id === 'overview'
                    ? dirtySections.overview
                    : section.id === 'parameters'
                      ? dirtySections.parameters
                      : section.id === 'configuration'
                        ? dirtySections.configuration
                        : section.id === 'mesh-assets'
                          ? dirtySections['mesh-assets']
                          : section.id === 'regions'
                            ? dirtySections.regions
                            : section.id === 'bindings'
                              ? dirtySections.bindings
                              : false;
                const validationStatusBadge =
                  section.id === 'validation' &&
                  state.selectedModelId &&
                  draftValidationReport?.modelId === state.selectedModelId
                    ? !draftValidationReport.valid
                      ? { tone: 'bg-red-400', symbol: '!', label: 'validation errors' }
                      : draftValidationReport.status === 'valid_with_warnings'
                        ? { tone: 'bg-amber-300', symbol: '!', label: 'validation warnings' }
                        : { tone: 'bg-emerald-400', symbol: '✓', label: 'validation passed' }
                    : null;

                return (
                  <button
                    key={section.id}
                    id={`developer-nav-tab-${section.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-controls={`developer-nav-panel-${section.id}`}
                    tabIndex={isActive ? 0 : -1}
                    data-developer-nav-tab={section.id}
                    data-section-dirty={isDirtySection ? 'true' : undefined}
                    title={section.description}
                    onClick={() => handleSelectSection(section.id)}
                    onKeyDown={(e) => handleNavTabKeyDown(e, section.id)}
                    className={`group flex items-center justify-between gap-1.5 rounded-lg border px-2.5 py-1.5 text-left text-[11px] font-medium transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-[#d98a5c] lg:w-full lg:px-2.5 lg:py-2 ${
                      isActive
                        ? 'border-[#d98a5c]/50 bg-[#d98a5c]/16 text-[#f5d5c0]'
                        : 'border-transparent bg-transparent text-[#9aa1ae] hover:bg-white/[0.05] hover:text-[#eceef2]'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Icon
                        className={`h-3.5 w-3.5 shrink-0 ${
                          isActive
                            ? 'text-[#d98a5c]'
                            : 'text-[#7c8390] group-hover:text-[#cfd4de]'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="truncate">{section.label}</span>
                    </span>
                    {isDirtySection ? (
                      <span
                        title="Unsaved changes"
                        className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10px] font-semibold text-amber-200"
                      >
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 rounded-full bg-amber-300"
                        />
                        <span aria-hidden="true">*</span>
                        <span className="sr-only"> (unsaved changes)</span>
                      </span>
                    ) : validationStatusBadge ? (
                      <span
                        title={validationStatusBadge.label}
                        className="inline-flex shrink-0 items-center gap-1 font-mono text-[9px] font-semibold text-[#cfd4de]"
                      >
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 rounded-full ${validationStatusBadge.tone}`}
                        />
                        <span aria-hidden="true">{validationStatusBadge.symbol}</span>
                        <span className="sr-only"> ({validationStatusBadge.label})</span>
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </nav>

          {/* Contextual Editor Column: Pinned Model Header + Active Tabpanel + Compact Footer */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="shrink-0 border-b border-white/10 px-4 py-3">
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
                        Switching models will discard unsaved metadata, parameter, configuration, semantic region, or geometry binding edits.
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

              <div className="mt-2.5 flex items-center justify-between gap-2">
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
                  className="flex w-full items-center justify-center gap-2 rounded-lg border border-[#d98a5c]/40 bg-[#d98a5c]/12 px-3 py-1.5 text-xs font-medium text-[#f1c4a8] hover:bg-[#d98a5c]/20 hover:text-[#eceef2] disabled:border-white/10 disabled:bg-white/[0.03] disabled:text-[#6f7682] transition-colors cursor-pointer disabled:cursor-not-allowed"
                >
                  <CopyPlus className="h-3.5 w-3.5 shrink-0" />
                  <span>Create Draft</span>
                </button>
              </div>
            </div>

            {/* Active Destination Context Bar */}
            <div className="shrink-0 border-b border-white/10 bg-white/[0.02] px-4 py-2">
              <div className="flex items-center justify-between gap-2">
                <h2
                  data-active-section-heading="true"
                  className="font-display text-xs font-semibold uppercase tracking-wider text-[#d98a5c]"
                >
                  {activeSectionMeta.label}
                </h2>
                {state.isDirty && (
                  <span className="rounded-full border border-amber-400/35 bg-amber-500/12 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                    Unsaved
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[11px] leading-snug text-[#8c93a0]">
                {activeSectionMeta.description}
              </p>
            </div>

            {/* Single Bounded Scrollable Editor Container (all 6 tabpanels mounted; inactive hidden to preserve local edits) */}
            <div className="studio-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
              {/* 1. Overview: Editable Draft Metadata vs. Read-only Model Specification */}
              <div
                id="developer-nav-panel-overview"
                role="tabpanel"
                aria-labelledby="developer-nav-tab-overview"
                data-developer-nav-panel="overview"
                hidden={activeSection !== 'overview'}
                aria-hidden={activeSection !== 'overview'}
                className={activeSection === 'overview' ? 'block space-y-4' : 'hidden'}
              >
                <div
                  id="developer-metadata-editor"
                  data-overview-editable-card="true"
                  className="rounded-xl border border-white/10 bg-white/[0.02] p-3"
                >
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
                </div>

                <div
                  data-overview-readonly-card="true"
                  className="rounded-xl border border-white/8 bg-[#14161a]/65 p-3"
                >
                  <div className="mb-2 flex items-center justify-between gap-2 border-b border-white/10 pb-2">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-[#949aa6]">
                      Model Specification
                    </span>
                    <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-[#949aa6]">
                      Read-only
                    </span>
                  </div>
                  <ModelInspector
                    selectedModelId={state.selectedModelId}
                    summary={selectedSummary}
                    detail={selectedModelDetail}
                    catalogError={selectedCatalogError}
                    selectionError={state.selectionError}
                    loading={selectedModelLoading}
                    error={selectedModelError}
                  />
                </div>
              </div>

              {/* 2. Mesh Assets: OBJ Import, Registered Assets, Topology Summary, Imported Preview Controls */}
              <div
                id="developer-nav-panel-mesh-assets"
                role="tabpanel"
                aria-labelledby="developer-nav-tab-mesh-assets"
                data-developer-nav-panel="mesh-assets"
                hidden={activeSection !== 'mesh-assets'}
                aria-hidden={activeSection !== 'mesh-assets'}
                className={activeSection === 'mesh-assets' ? 'block' : 'hidden'}
              >
                <DraftMeshAssetsPanel
                  selectedModelId={state.selectedModelId}
                  summary={selectedSummary}
                  detail={selectedModelDetail}
                  catalogError={selectedCatalogError}
                  selectionError={state.selectionError}
                  loading={selectedModelLoading}
                  isActive={activeSection === 'mesh-assets'}
                  onImportMeshAsset={onImportMeshAsset}
                  onReloadDraft={onReloadDraftForAssets ?? onReloadDraftMetadata}
                  onDirtyChange={handleMeshAssetsDirty}
                  importFocusTrigger={importFocusTrigger}
                  canCreateDraftFromSelected={canCreateDraft}
                  onRequestCreateDraft={() => {
                    if (canCreateDraft) setCreateDraftOpen(true);
                  }}
                  onFocusModelSelector={handleFocusModelSelector}
                  previewSource={previewSource}
                  activeImportedPreview={activeImportedPreview}
                  importedPreviewLoading={importedPreviewLoading}
                  importedPreviewError={importedPreviewError}
                  importedVisualizationOptions={importedVisualizationOptions}
                  onPreviewImportedAsset={onPreviewImportedAsset}
                  onSwitchPreviewSource={onSwitchPreviewSource}
                  onFitImportedMesh={onFitImportedMesh}
                  onChangeImportedVisualizationOptions={onChangeImportedVisualizationOptions}
                  geometrySelection={geometrySelection}
                  geometryPickingEnabled={geometryPickingEligibility.enabled}
                  geometryPickingReason={geometryPickingEligibility.reason}
                  onSyncGeometrySelectionScope={onSyncGeometrySelectionScope}
                  onClearActiveGeometrySelection={onClearActiveGeometrySelection}
                  onClearAllGeometrySelection={onClearAllGeometrySelection}
                />
              </div>

              {/* 3. Components: Procedural Component Selector, Visibility, Soloing, Framing */}
              <div
                id="developer-nav-panel-components"
                role="tabpanel"
                aria-labelledby="developer-nav-tab-components"
                data-developer-nav-panel="components"
                hidden={activeSection !== 'components'}
                aria-hidden={activeSection !== 'components'}
                className={activeSection === 'components' ? 'block' : 'hidden'}
              >
                <div id="developer-component-selector">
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
                </div>
              </div>

              {/* 4. Parameters: Parameter Definitions, Creation, Lifecycle, Safe Deletion */}
              <div
                id="developer-nav-panel-parameters"
                role="tabpanel"
                aria-labelledby="developer-nav-tab-parameters"
                data-developer-nav-panel="parameters"
                hidden={activeSection !== 'parameters'}
                aria-hidden={activeSection !== 'parameters'}
                className={activeSection === 'parameters' ? 'block' : 'hidden'}
              >
                <div id="developer-parameter-editor">
                  <DraftParameterEditor
                    selectedModelId={state.selectedModelId}
                    summary={selectedSummary}
                    detail={selectedModelDetail}
                    catalogError={selectedCatalogError}
                    selectionError={state.selectionError}
                    loading={selectedModelLoading}
                    isActive={activeSection === 'parameters'}
                    onSaveParameter={onSaveDraftParameter}
                    onCreateParameter={onCreateDraftParameter}
                    onDeleteParameter={onDeleteDraftParameter}
                    onUpdateParameterLifecycle={onUpdateDraftParameterLifecycle}
                    onFetchParameterDependencies={onFetchParameterDependencies}
                    onReloadDraft={onReloadDraftMetadata}
                    onDirtyChange={handleParameterDirty}
                  />
                </div>
              </div>

              {/* 5. Configuration: Anatomical Coefficients, Derived Expressions, Profile Stations */}
              <div
                id="developer-nav-panel-configuration"
                role="tabpanel"
                aria-labelledby="developer-nav-tab-configuration"
                data-developer-nav-panel="configuration"
                hidden={activeSection !== 'configuration'}
                aria-hidden={activeSection !== 'configuration'}
                className={activeSection === 'configuration' ? 'block' : 'hidden'}
              >
                <div id="developer-configuration-editor">
                  <DraftConfigurationEditor
                    selectedModelId={state.selectedModelId}
                    summary={selectedSummary}
                    detail={selectedModelDetail}
                    catalogError={selectedCatalogError}
                    selectionError={state.selectionError}
                    loading={selectedModelLoading}
                    activePreview={activeConfigurationPreview}
                    onPreviewConfiguration={onPreviewDraftConfiguration}
                    onClearConfigurationPreview={onClearDraftConfigurationPreview}
                    onSaveConfiguration={onSaveDraftConfiguration}
                    onReloadDraft={onReloadDraftMetadata}
                    onDirtyChange={handleConfigurationDirty}
                    requestedSubSection={requestedConfigSubSection}
                    requestedSubSectionSeq={requestedConfigSubSectionSeq}
                  />
                </div>
              </div>

              {/* 6. Regions: Persistent Semantic Region Hierarchy Editor (ANAT-304C) */}
              <div
                id="developer-nav-panel-regions"
                role="tabpanel"
                aria-labelledby="developer-nav-tab-regions"
                data-developer-nav-panel="regions"
                hidden={activeSection !== 'regions'}
                aria-hidden={activeSection !== 'regions'}
                className={activeSection === 'regions' ? 'block' : 'hidden'}
              >
                <SemanticRegionsPanel
                  selectedModelId={state.selectedModelId}
                  summary={selectedSummary}
                  detail={selectedModelDetail}
                  catalogError={selectedCatalogError}
                  selectionError={state.selectionError}
                  loading={selectedModelLoading}
                  isActive={activeSection === 'regions'}
                  initialDocument={initialSemanticRegionDocument}
                  initialSelectedRegionId={initialSelectedRegionId}
                  onMutationCommitted={onSemanticRegionCommitted}
                  onReloadDraft={
                    onReloadDraftForRegions ??
                    onReloadDraftForAssets ??
                    onReloadDraftMetadata
                  }
                  onDirtyChange={handleRegionsDirty}
                />
              </div>

              {/* 7. Bindings: Persistent Geometry Binding Editor (ANAT-305C) */}
              <div
                id="developer-nav-panel-bindings"
                role="tabpanel"
                aria-labelledby="developer-nav-tab-bindings"
                data-developer-nav-panel="bindings"
                hidden={activeSection !== 'bindings'}
                aria-hidden={activeSection !== 'bindings'}
                className={activeSection === 'bindings' ? 'block' : 'hidden'}
              >
                <GeometryBindingsPanel
                  selectedModelId={state.selectedModelId}
                  summary={selectedSummary}
                  detail={selectedModelDetail}
                  catalogError={selectedCatalogError}
                  selectionError={state.selectionError}
                  loading={selectedModelLoading}
                  isActive={activeSection === 'bindings'}
                  previewSource={previewSource}
                  activeImportedPreview={activeImportedPreview}
                  geometrySelection={geometrySelection}
                  onSelectGeometryElementKind={onSelectGeometryElementKind}
                  initialBindingsDocument={initialGeometryBindingsDocument}
                  initialRegionsDocument={initialSemanticRegionDocument}
                  initialAssets={initialGeometryBindingAssets}
                  initialSelectedBindingId={initialSelectedBindingId}
                  initialSelectedRegionId={initialSelectedRegionId}
                  onMutationCommitted={onGeometryBindingCommitted}
                  onReloadDraft={
                    onReloadDraftForBindings ??
                    onReloadDraftForRegions ??
                    onReloadDraftForAssets ??
                    onReloadDraftMetadata
                  }
                  onDirtyChange={handleBindingsDirty}
                />
              </div>

              {/* 8. Validation: Draft Readiness, Diagnostics, Recovery, Close/Reopen */}
              <div
                id="developer-nav-panel-validation"
                role="tabpanel"
                aria-labelledby="developer-nav-tab-validation"
                data-developer-nav-panel="validation"
                hidden={activeSection !== 'validation'}
                aria-hidden={activeSection !== 'validation'}
                className={activeSection === 'validation' ? 'block' : 'hidden'}
              >
                <DraftLifecyclePanel
                  selectedModelId={state.selectedModelId}
                  lastClosedModelId={state.lastClosedModelId ?? null}
                  summary={selectedSummary}
                  detail={selectedModelDetail}
                  catalogError={selectedCatalogError}
                  isDirty={state.isDirty}
                  validationReport={draftValidationReport}
                  validating={draftValidationLoading}
                  validationError={draftValidationError}
                  onValidateDraft={onValidateDraft}
                  onReloadDraft={onReloadDraftMetadata}
                  onCloseDraft={onCloseDraft}
                  onReopenDraft={onReopenDraft}
                  onNavigateToSection={handleNavigateToAnchor}
                />
              </div>
            </div>

            {/* Compact Pinned Workspace Status Footer */}
            <div className="shrink-0 border-t border-white/10 bg-[#14161a]/65 px-4 py-2 text-[11px] text-[#8c93a0]">
              <div className="flex items-center justify-between gap-2">
                <span>Display mode</span>
                <span className="truncate font-mono text-[#cfd4de]">
                  {getVisualizationModeLabel(state.visualizationMode)}
                  {state.visualizationMode === 'wireframe-vertices' && !state.showVertices
                    ? ' (verts hidden)'
                    : ''}
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-2">
                <span>Active component</span>
                <span className="truncate font-mono text-[#cfd4de]">
                  {state.activeComponentId ?? 'none'}
                </span>
              </div>
              <div className="mt-1 flex items-center justify-between gap-2">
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


