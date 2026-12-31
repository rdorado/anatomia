/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import Viewport3D, { MeshStats } from './components/Viewport3D';
import WorkspaceManager, { WorkspaceSelector } from './workspaces/WorkspaceManager';
import {
  DEFAULT_WORKSPACE,
  getViewportConfigForWorkspace,
  type WorkspaceId,
} from './workspaces/WorkspaceTypes';
import SculptWorkspace from './workspaces/sculpt/SculptWorkspace';
import DeveloperWorkspace from './workspaces/developer/DeveloperWorkspace';
import {
  applyDeveloperGeometryPick,
  clearDeveloperGeometrySelection,
  clearDeveloperGeometrySelectionKind,
  createInitialDeveloperState,
  getDeveloperGeometrySelection,
  setDeveloperActiveSection,
  setDeveloperDirty,
  setDeveloperGeometryElementKind,
  setDeveloperGeometrySelectionScope,
  setDeveloperVisualizationMode,
  toggleDeveloperShowVertices,
  type DeveloperSectionId,
  type DeveloperWorkspaceState,
} from './workspaces/developer/DeveloperWorkspaceState';
import type {
  GeometryElementKind,
  GeometrySelectionScope,
} from './workspaces/developer/geometrySelection';
import {
  resolveGeometryPickingEligibility,
  type GeometryPickResult,
  type GeometrySelectionModifierMode,
} from './workspaces/developer/geometryPicking';
import type { DeveloperVisualizationMode } from './workspaces/developer/developerTopology';
import {
  discoverModelComponents,
  hideAllDeveloperComponents,
  reconcileDeveloperComponentsForModel,
  setDeveloperActiveComponent,
  showAllDeveloperComponents,
  soloDeveloperComponent,
  toggleDeveloperComponentVisibility,
} from './workspaces/developer/developerComponents';
import { selectCreatedDraftInDeveloper } from './workspaces/developer/createDraftWorkflow';
import {
  closeDeveloperDraft,
  createDraftAsyncOperationGuard,
  reopenDeveloperDraft,
} from './workspaces/developer/draftLifecycle';
import { createConfigurationPreviewGuard } from './workspaces/developer/developerPreview';
import type { ActiveConfigurationPreviewInfo } from './workspaces/developer/DraftConfigurationEditor';
import {
  DEFAULT_IMPORTED_MESH_VIS_OPTIONS,
  createImportedMeshPreviewGuard,
  loadImportedMeshPreview,
  type DecodedImportedMeshPreview,
  type DeveloperPreviewSource,
  type ImportedMeshVisualizationOptions,
} from './workspaces/developer/importedMeshPreview';
import {
  DEFAULT_SCULPT_MODEL_ID,
  type ModelCatalogState,
  type SculptHistorySnapshot,
  type SculptModelSelectionState,
  applySchemaToSculptCustomization,
  createInitialCatalogState,
  createInitialSculptSelectionState,
  extractExtraDefaults,
  getActiveSculptCustomization,
  pushSculptHistory,
  reconcileDeveloperSelectionWithCatalog,
  reconcileSculptSelectionWithCatalog,
  redoSculptHistory,
  selectDeveloperModel,
  selectSculptModel,
  setSculptParameterValue,
  undoSculptHistory,
  updateSculptCustomizationForModel,
  validateModelSelection,
} from './workspaces/modelSelectionState';
import {
  createAsyncRequestGuard,
  getCategoriesForMode,
  initializeModelParameterValues,
  validateParameterValue,
} from './workspaces/sculpt/modelParameters';
import {
  BODY_SLIDERS,
  BodyParams,
  CameraViewId,
  CharacterParams,
  ControlCategory,
  DEFAULT_BODY_PARAMS,
  DEFAULT_FACE_PARAMS,
  FACE_SLIDERS,
  FaceParams,
  MaterialAppearance,
  MeshResolution,
  SculptMode,
} from './types/faceParams';
import {
  CreateDraftParameterRequest,
  CreateDraftParameterResponse,
  CreateDraftResponse,
  DecodedModelMesh,
  DeleteDraftParameterRequest,
  DeleteDraftParameterResponse,
  DraftValidationReport,
  GeometryBindingMutationResponse,
  ImportMeshAssetRequest,
  MeshAssetImportResponse,
  MeshAssetRecord,
  MeshTopologySummaryResponse,
  ModelDetail,
  ModelParameterValue,
  ModelSummary,
  ParameterSchema,
  SemanticRegionMutationResponse,
  UpdateDraftConfigurationRequest,
  UpdateDraftConfigurationResponse,
  UpdateDraftMetadataRequest,
  UpdateDraftParameterLifecycleRequest,
  UpdateDraftParameterLifecycleResponse,
  UpdateDraftParameterRequest,
  UpdateDraftParameterResponse,
  createCustomPreset,
  createDraftParameter,
  createModelDraft,
  deleteDraftParameter,
  fetchCustomPresets,
  fetchModelCatalog,
  fetchModelDetail,
  fetchParameterDependencies,
  importDraftMeshAsset,
  previewDraftConfiguration,
  randomizeOnBackend,
  removeCustomPreset,
  updateDraftConfiguration,
  updateDraftMetadata,
  updateDraftParameter,
  updateDraftParameterLifecycle,
  validateModelDraft,
} from './api/backendClient';

const CAMERA_NAV_ITEMS: { id: CameraViewId; label: string; key: string }[] = [
  { id: 'threeQuarter', label: '3/4 View', key: '1' },
  { id: 'front', label: 'Front', key: '2' },
  { id: 'profile', label: 'Profile', key: '3' },
  { id: 'back', label: 'Back', key: '4' },
  { id: 'top', label: 'Top', key: '5' },
];

export default function App() {
  const [activeWorkspace, setActiveWorkspace] = useState<WorkspaceId>(DEFAULT_WORKSPACE);
  const [catalogState, setCatalogState] = useState<ModelCatalogState>(() =>
    createInitialCatalogState()
  );
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [sculptSelection, setSculptSelection] = useState<SculptModelSelectionState>(() =>
    createInitialSculptSelectionState(DEFAULT_SCULPT_MODEL_ID)
  );
  const [developerState, setDeveloperState] = useState<DeveloperWorkspaceState>(() =>
    createInitialDeveloperState()
  );
  const [modelDetailsById, setModelDetailsById] = useState<Record<string, ModelDetail>>({});
  const [sculptDetailLoading, setSculptDetailLoading] = useState(false);
  const [sculptDetailError, setSculptDetailError] = useState<string | null>(null);
  const [developerDetailsById, setDeveloperDetailsById] = useState<Record<string, ModelDetail>>(
    {}
  );
  const [developerDetailLoading, setDeveloperDetailLoading] = useState(false);
  const [developerDetailError, setDeveloperDetailError] = useState<string | null>(null);
  const [dockOpen, setDockOpen] = useState(true);
  const [exportOpen, setExportOpen] = useState(false);
  const [cameraView, setCameraView] = useState<CameraViewId>('threeQuarter');
  const [cameraTrigger, setCameraTrigger] = useState(0);
  const [devFrameTrigger, setDevFrameTrigger] = useState(0);
  const [devPreserveCameraModelId, setDevPreserveCameraModelId] = useState<string | null>(null);

  const activeModelId = sculptSelection.selectedModelId;
  const activeSculpt = getActiveSculptCustomization(sculptSelection);
  const modelDetail = modelDetailsById[activeModelId] ?? null;
  const developerModelId = developerState.selectedModelId;
  const developerModelDetail = developerModelId
    ? developerDetailsById[developerModelId] ?? null
    : null;

  const {
    face,
    body,
    extraValues,
    values: parameterValues,
    history,
    sculptMode,
    activeCategory,
    appearance,
    resolution,
    customPresets,
    meshStats,
  } = activeSculpt;

  const catalogRequestSeqRef = useRef(0);

  const refreshModelCatalog = useCallback(async (): Promise<ModelCatalogState> => {
    const seq = ++catalogRequestSeqRef.current;
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const catalog = await fetchModelCatalog();
      const nextState: ModelCatalogState = {
        models: catalog.models,
        errors: catalog.errors,
        loaded: true,
      };
      if (catalogRequestSeqRef.current === seq) {
        setCatalogState(nextState);
        setCatalogLoading(false);
      }
      return nextState;
    } catch (err: unknown) {
      if (catalogRequestSeqRef.current === seq) {
        setCatalogError(
          err instanceof Error ? err.message : 'Unable to load model catalog.'
        );
        setCatalogLoading(false);
      }
      throw err;
    }
  }, []);

  // Load model catalog from backend (ANAT-201) without blocking initial human sculpt
  useEffect(() => {
    void refreshModelCatalog().catch(() => {
      // Error state is already recorded by refreshModelCatalog
    });
  }, [refreshModelCatalog]);

  // Reconcile active Sculpt & Developer selections whenever the catalog updates
  useEffect(() => {
    if (!catalogState.loaded) return;
    setSculptSelection((prev) => reconcileSculptSelectionWithCatalog(prev, catalogState));
    setDeveloperState((prev) => reconcileDeveloperSelectionWithCatalog(prev, catalogState));
  }, [catalogState]);

  // Load model detail and presets for the selected Sculpt model (cached & race-safe per modelId)
  const loadedPresetsRef = useRef<Record<string, boolean>>({});
  const sculptLoadGuardRef = useRef(createAsyncRequestGuard());
  const modelDetailsRef = useRef(modelDetailsById);
  modelDetailsRef.current = modelDetailsById;

  useEffect(() => {
    const targetModelId = activeModelId;
    const token = sculptLoadGuardRef.current.begin(targetModelId);

    // If the catalog is loaded and the currently selected model is missing/unavailable,
    // surface the availability error cleanly instead of issuing doomed backend calls.
    if (catalogState.loaded) {
      const availabilityErr = validateModelSelection(
        targetModelId,
        catalogState.models,
        catalogState.errors,
        catalogState.loaded,
        { requirePublished: true }
      );
      if (availabilityErr) {
        setSculptDetailLoading(false);
        setSculptDetailError(
          availabilityErr.reason === 'missing'
            ? `Selected model '${targetModelId}' was removed or is no longer available. Select an available model to continue.`
            : availabilityErr.message
        );
        return;
      }
    }

    const cachedDetail = modelDetail;
    const needsDetail = !cachedDetail;
    const needsPresets = !loadedPresetsRef.current[targetModelId];

    if (cachedDetail) {
      setSculptDetailLoading(false);
      setSculptDetailError(null);
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) =>
          applySchemaToSculptCustomization(curr, cachedDetail)
        )
      );
      if (!needsPresets) {
        return;
      }
    } else {
      setSculptDetailLoading(true);
      setSculptDetailError(null);
    }

    Promise.allSettled([
      needsDetail ? fetchModelDetail(targetModelId) : Promise.resolve(cachedDetail),
      needsPresets ? fetchCustomPresets(targetModelId) : Promise.resolve(null),
    ]).then(([detailRes, presetsRes]) => {
      const isCurrent = sculptLoadGuardRef.current.isCurrent(token, targetModelId);
      if (detailRes.status === 'fulfilled' && needsDetail && detailRes.value) {
        const detail = detailRes.value;
        setModelDetailsById((prev) =>
          prev[targetModelId] ? prev : { ...prev, [targetModelId]: detail }
        );
        setSculptSelection((prev) =>
          updateSculptCustomizationForModel(prev, targetModelId, (curr) =>
            applySchemaToSculptCustomization(curr, detail)
          )
        );
        if (isCurrent) {
          setSculptDetailLoading(false);
          setSculptDetailError(null);
        }
      } else if (detailRes.status === 'rejected' && needsDetail) {
        if (isCurrent) {
          const message =
            detailRes.reason instanceof Error
              ? detailRes.reason.message
              : `Unable to load model '${targetModelId}'.`;
          setSculptDetailLoading(false);
          setSculptDetailError(message);
          setSculptSelection((prev) =>
            prev.selectedModelId === targetModelId
              ? {
                  ...prev,
                  error: {
                    modelId: targetModelId,
                    reason: 'unavailable',
                    message,
                  },
                }
              : prev
          );
        }
      } else if (isCurrent) {
        setSculptDetailLoading(false);
      }

      if (presetsRes.status === 'fulfilled' && presetsRes.value !== null) {
        loadedPresetsRef.current[targetModelId] = true;
        const presets = presetsRes.value;
        setSculptSelection((prev) =>
          updateSculptCustomizationForModel(prev, targetModelId, (curr) => ({
            ...curr,
            customPresets: presets,
          }))
        );
      }
    });
  }, [activeModelId, modelDetail, catalogState]);

  const developerDetailGuardRef = useRef(createDraftAsyncOperationGuard());

  // Load read-only model detail for Developer Mode inspector (strictly isolated from Sculpt)
  useEffect(() => {
    const targetModelId = developerModelId;
    if (!targetModelId) {
      developerDetailGuardRef.current.invalidate();
      setDeveloperDetailLoading(false);
      setDeveloperDetailError(null);
      return;
    }
    if (developerDetailsById[targetModelId]) {
      setDeveloperDetailLoading(false);
      setDeveloperDetailError(null);
      return;
    }
    const knownCatalogError = catalogState.errors.find((e) => e.modelId === targetModelId);
    if (
      knownCatalogError &&
      (knownCatalogError.code === 'invalid_model' ||
        knownCatalogError.code === 'duplicate_model_id')
    ) {
      developerDetailGuardRef.current.invalidate();
      setDeveloperDetailLoading(false);
      setDeveloperDetailError(null);
      return;
    }

    const handle = developerDetailGuardRef.current.begin(targetModelId);
    setDeveloperDetailLoading(true);
    setDeveloperDetailError(null);
    fetchModelDetail(targetModelId, handle.signal)
      .then((detail) => {
        if (!developerDetailGuardRef.current.isCurrent(handle.seq, targetModelId)) {
          return;
        }
        setDeveloperDetailsById((prev) => ({ ...prev, [targetModelId]: detail }));
        setDeveloperDetailLoading(false);
      })
      .catch((err: unknown) => {
        if (!developerDetailGuardRef.current.isCurrent(handle.seq, targetModelId)) {
          return;
        }
        setDeveloperDetailError(
          err instanceof Error
            ? err.message
            : `Unable to load metadata for '${targetModelId}'.`
        );
        setDeveloperDetailLoading(false);
      });
    return () => {
      if (developerDetailGuardRef.current.isCurrent(handle.seq, targetModelId)) {
        developerDetailGuardRef.current.invalidate();
      }
    };
  }, [developerModelId, developerDetailsById, catalogState.errors]);

  // Reconcile Developer Mode component visibility & active target whenever model detail loads
  useEffect(() => {
    if (!developerModelDetail) return;
    setDeveloperState((prev) =>
      reconcileDeveloperComponentsForModel(prev, developerModelDetail)
    );
  }, [developerModelDetail]);

  // Coalesce continuous slider drags into a single undo snapshot scoped to active model
  const dragSnapshotTimer = useRef<number | null>(null);
  const charRef = useRef<{ modelId: string } & SculptHistorySnapshot>({
    modelId: activeModelId,
    face,
    body,
    extra: extraValues,
    values: parameterValues,
  });
  const activeModelIdRef = useRef(activeModelId);
  activeModelIdRef.current = activeModelId;
  charRef.current = {
    modelId: activeModelId,
    face,
    body,
    extra: extraValues,
    values: parameterValues,
  };

  const clearDragSnapshotTimer = useCallback(() => {
    if (dragSnapshotTimer.current !== null) {
      window.clearTimeout(dragSnapshotTimer.current);
      dragSnapshotTimer.current = null;
    }
  }, []);

  useEffect(() => {
    clearDragSnapshotTimer();
  }, [activeModelId, clearDragSnapshotTimer]);

  const scheduleDragSnapshot = useCallback(() => {
    const targetModelId = charRef.current.modelId;
    if (dragSnapshotTimer.current === null) {
      const snapshot: SculptHistorySnapshot = {
        face: charRef.current.face,
        body: charRef.current.body,
        extra: charRef.current.extra,
        values: charRef.current.values,
      };
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) =>
          pushSculptHistory(curr, snapshot)
        )
      );
    } else {
      window.clearTimeout(dragSnapshotTimer.current);
    }
    dragSnapshotTimer.current = window.setTimeout(() => {
      dragSnapshotTimer.current = null;
    }, 450);
  }, []);

  // Independent workspace model selection handlers
  const handleSelectSculptModel = useCallback(
    (nextModelId: string) => {
      clearDragSnapshotTimer();
      setSculptSelection((prev) => selectSculptModel(prev, nextModelId, catalogState));
    },
    [catalogState, clearDragSnapshotTimer]
  );

  const handleSelectDeveloperModel = useCallback(
    (nextModelId: string | null) => {
      const normalizedNext = nextModelId ? nextModelId.trim() : null;
      developerDetailGuardRef.current.invalidate();
      setDevPreserveCameraModelId(null);
      if (!normalizedNext) {
        if (developerModelId) {
          setDeveloperDetailsById((prev) => {
            if (!(developerModelId in prev)) return prev;
            const copy = { ...prev };
            delete copy[developerModelId];
            return copy;
          });
        }
        setDeveloperState((prev) => closeDeveloperDraft(prev));
        return;
      }
      // Evict any cached detail for the newly opened target so reopen always reads
      // authoritative committed state from the backend's CURRENT snapshot.
      setDeveloperDetailsById((prev) => {
        const needsEvictNext = normalizedNext in prev;
        const needsEvictPrev = Boolean(developerModelId && developerModelId in prev && developerModelId !== normalizedNext);
        if (!needsEvictNext && !needsEvictPrev) return prev;
        const copy = { ...prev };
        delete copy[normalizedNext];
        if (developerModelId && developerModelId !== normalizedNext) {
          delete copy[developerModelId];
        }
        return copy;
      });
      setDeveloperState((prev) => selectDeveloperModel(prev, normalizedNext, catalogState));
    },
    [catalogState, developerModelId]
  );

  const handleCloseDeveloperDraft = useCallback(() => {
    developerDetailGuardRef.current.invalidate();
    setDevPreserveCameraModelId(null);
    if (developerModelId) {
      setDeveloperDetailsById((prev) => {
        if (!(developerModelId in prev)) return prev;
        const copy = { ...prev };
        delete copy[developerModelId];
        return copy;
      });
    }
    setDeveloperState((prev) => closeDeveloperDraft(prev));
  }, [developerModelId]);

  const handleReopenDeveloperDraft = useCallback(
    async (targetModelId: string) => {
      const trimmed = targetModelId.trim();
      if (!trimmed) return;
      developerDetailGuardRef.current.invalidate();
      setDeveloperDetailsById((prev) => {
        if (!(trimmed in prev)) return prev;
        const copy = { ...prev };
        delete copy[trimmed];
        return copy;
      });
      const freshCatalog = await refreshModelCatalog();
      setDevPreserveCameraModelId(trimmed);
      setDeveloperState((prev) => reopenDeveloperDraft(prev, trimmed, freshCatalog));
    },
    [refreshModelCatalog]
  );

  // Isolated Developer Mode component visibility & active target handlers
  const getCurrentDeveloperComponents = useCallback(() => {
    const summary = developerModelId
      ? catalogState.models.find((m) => m.modelId === developerModelId) ?? null
      : null;
    return discoverModelComponents(developerModelDetail, summary);
  }, [catalogState.models, developerModelDetail, developerModelId]);

  const handleToggleDeveloperComponentVisibility = useCallback(
    (componentId: string) => {
      const components = getCurrentDeveloperComponents();
      setDeveloperState((prev) =>
        toggleDeveloperComponentVisibility(prev, componentId, components)
      );
    },
    [getCurrentDeveloperComponents]
  );

  const handleShowAllDeveloperComponents = useCallback(() => {
    const components = getCurrentDeveloperComponents();
    setDeveloperState((prev) => showAllDeveloperComponents(prev, components));
  }, [getCurrentDeveloperComponents]);

  const handleHideAllDeveloperComponents = useCallback(() => {
    const components = getCurrentDeveloperComponents();
    setDeveloperState((prev) => hideAllDeveloperComponents(prev, components));
  }, [getCurrentDeveloperComponents]);

  const handleSoloDeveloperComponent = useCallback(
    (componentId: string) => {
      const components = getCurrentDeveloperComponents();
      setDeveloperState((prev) =>
        soloDeveloperComponent(prev, componentId, components)
      );
    },
    [getCurrentDeveloperComponents]
  );

  const handleSelectDeveloperActiveComponent = useCallback(
    (componentId: string) => {
      const components = getCurrentDeveloperComponents();
      setDeveloperState((prev) =>
        setDeveloperActiveComponent(prev, componentId, components)
      );
    },
    [getCurrentDeveloperComponents]
  );

  const handleReframeDeveloperPreview = useCallback(() => {
    setDevFrameTrigger((n) => n + 1);
  }, []);

  const handleChangeDeveloperVisualizationMode = useCallback(
    (mode: DeveloperVisualizationMode) => {
      setDeveloperState((prev) => setDeveloperVisualizationMode(prev, mode));
    },
    []
  );

  const handleToggleDeveloperShowVertices = useCallback(() => {
    setDeveloperState((prev) => toggleDeveloperShowVertices(prev));
  }, []);

  const handleSelectDeveloperSection = useCallback((section: DeveloperSectionId) => {
    setDeveloperState((prev) => setDeveloperActiveSection(prev, section));
  }, []);

  const handleSyncDeveloperGeometrySelectionScope = useCallback(
    (scope: GeometrySelectionScope | null) => {
      setDeveloperState((prev) => setDeveloperGeometrySelectionScope(prev, scope));
    },
    []
  );

  const handleSelectDeveloperGeometryElementKind = useCallback(
    (kind: GeometryElementKind) => {
      setDeveloperState((prev) => setDeveloperGeometryElementKind(prev, kind));
    },
    []
  );

  const handleDeveloperGeometryPickResult = useCallback(
    (
      result: GeometryPickResult,
      modifierMode: GeometrySelectionModifierMode = 'replace'
    ) => {
      setDeveloperState((prev) =>
        applyDeveloperGeometryPick(prev, result, modifierMode)
      );
    },
    []
  );

  const handleClearDeveloperGeometrySelectionKind = useCallback(() => {
    setDeveloperState((prev) => clearDeveloperGeometrySelectionKind(prev));
  }, []);

  const handleClearDeveloperGeometrySelectionAll = useCallback(() => {
    setDeveloperState((prev) => clearDeveloperGeometrySelection(prev));
  }, []);

  // Create an independent user draft in Developer Mode, refresh catalog, and select it
  // while preserving compatible component visibility, active component, and camera pose,
  // strictly without altering Sculpt workspace selection or customization state.
  const handleCreateDraft = useCallback(
    async (sourceModelId: string, name: string): Promise<CreateDraftResponse> => {
      const created = await createModelDraft(sourceModelId, name);
      const nextCatalog = await refreshModelCatalog();
      setDeveloperDetailsById((prev) => {
        if (!(created.modelId in prev)) return prev;
        const copy = { ...prev };
        delete copy[created.modelId];
        return copy;
      });
      setDevPreserveCameraModelId(
        developerModelId === sourceModelId ? created.modelId : null
      );
      setDeveloperState((prev) =>
        selectCreatedDraftInDeveloper(prev, sourceModelId, created.modelId, nextCatalog)
      );
      return created;
    },
    [developerModelId, refreshModelCatalog]
  );

  const handleDeveloperDirtyChange = useCallback((isDirty: boolean) => {
    setDeveloperState((prev) => setDeveloperDirty(prev, isDirty));
  }, []);

  // Save editable metadata for a user-defined draft, refresh catalog and detail metadata
  // in place without triggering 3D regeneration, moving the camera, or touching Sculpt Mode.
  const handleSaveDraftMetadata = useCallback(
    async (
      modelId: string,
      payload: UpdateDraftMetadataRequest
    ): Promise<ModelSummary> => {
      const updated = await updateDraftMetadata(modelId, payload);
      setDeveloperDetailsById((prev) => {
        const existing = prev[modelId];
        if (!existing) return prev;
        return {
          ...prev,
          [modelId]: {
            ...existing,
            name: updated.name ?? updated.label,
            label: updated.label,
            description: updated.description,
            tags: updated.tags ?? [],
            updatedAt: updated.updatedAt ?? existing.updatedAt,
            revision: updated.revision ?? existing.revision,
            manifestRevision: updated.manifestRevision ?? existing.manifestRevision,
            modelRevision: updated.modelRevision ?? existing.modelRevision,
          },
        };
      });
      setCatalogState((prev) => ({
        ...prev,
        models: prev.models.map((item) =>
          item.modelId === modelId
            ? {
                ...item,
                name: updated.name ?? updated.label,
                label: updated.label,
                description: updated.description,
                tags: updated.tags ?? [],
                updatedAt: updated.updatedAt ?? item.updatedAt,
                revision: updated.revision ?? item.revision,
                manifestRevision: updated.manifestRevision ?? item.manifestRevision,
                modelRevision: updated.modelRevision ?? item.modelRevision,
              }
            : item
        ),
      }));
      await refreshModelCatalog();
      setDeveloperState((prev) =>
        prev.selectedModelId === modelId ? setDeveloperDirty(prev, false) : prev
      );
      return updated;
    },
    [refreshModelCatalog]
  );

  // Save an edited parameter definition for a user-defined draft transactionally.
  // Refreshes the Developer Mode schema and catalog revision tokens in place while
  // preserving Developer selection, component visibility, camera, visualization mode,
  // and keeping Sculpt Mode completely isolated.
  const handleSaveDraftParameter = useCallback(
    async (
      modelId: string,
      parameterId: string,
      payload: UpdateDraftParameterRequest
    ): Promise<UpdateDraftParameterResponse> => {
      const updated = await updateDraftParameter(modelId, parameterId, payload);
      setDeveloperDetailsById((prev) => ({
        ...prev,
        [modelId]: updated.model,
      }));
      setCatalogState((prev) => ({
        ...prev,
        models: prev.models.map((item) =>
          item.modelId === modelId
            ? {
                ...item,
                updatedAt: updated.updatedAt ?? item.updatedAt,
                revision: updated.revision ?? item.revision,
                manifestRevision: updated.manifestRevision ?? item.manifestRevision,
                modelRevision: updated.modelRevision ?? item.modelRevision,
              }
            : item
        ),
      }));
      await refreshModelCatalog();
      return updated;
    },
    [refreshModelCatalog]
  );

  // Create a new unbound parameter definition for a user-defined draft transactionally.
  // Refreshes the Developer Mode schema and catalog revision tokens in place while
  // preserving Developer selection, component visibility, camera, visualization mode,
  // avoiding unnecessary 3D preview regeneration, and keeping Sculpt Mode isolated.
  const handleCreateDraftParameter = useCallback(
    async (
      modelId: string,
      payload: CreateDraftParameterRequest
    ): Promise<CreateDraftParameterResponse> => {
      const created = await createDraftParameter(modelId, payload);
      setDeveloperDetailsById((prev) => ({
        ...prev,
        [modelId]: created.model,
      }));
      setCatalogState((prev) => ({
        ...prev,
        models: prev.models.map((item) =>
          item.modelId === modelId
            ? {
                ...item,
                updatedAt: created.updatedAt ?? item.updatedAt,
                revision: created.revision ?? item.revision,
                manifestRevision: created.manifestRevision ?? item.manifestRevision,
                modelRevision: created.modelRevision ?? item.modelRevision,
              }
            : item
        ),
      }));
      await refreshModelCatalog();
      return created;
    },
    [refreshModelCatalog]
  );

  // Safely and transactionally delete an unused, unbound parameter from a user draft.
  // Refreshes Developer Mode schema and catalog revision tokens in place while preserving
  // Developer selection, component visibility, camera, visualization mode, avoiding
  // unnecessary 3D regeneration, and keeping Sculpt Mode isolated.
  const handleDeleteDraftParameter = useCallback(
    async (
      modelId: string,
      parameterId: string,
      payload: DeleteDraftParameterRequest
    ): Promise<DeleteDraftParameterResponse> => {
      const deleted = await deleteDraftParameter(modelId, parameterId, payload);
      setDeveloperDetailsById((prev) => ({
        ...prev,
        [modelId]: deleted.model,
      }));
      setCatalogState((prev) => ({
        ...prev,
        models: prev.models.map((item) =>
          item.modelId === modelId
            ? {
                ...item,
                updatedAt: deleted.updatedAt ?? item.updatedAt,
                revision: deleted.revision ?? item.revision,
                manifestRevision: deleted.manifestRevision ?? item.manifestRevision,
                modelRevision: deleted.modelRevision ?? item.modelRevision,
              }
            : item
        ),
      }));
      await refreshModelCatalog();
      return deleted;
    },
    [refreshModelCatalog]
  );

  // Transactionally update parameter lifecycle metadata (deprecated / replacementParameter)
  // for a user-defined draft. Respects backend noOp responses without triggering unnecessary
  // refreshes or geometry regeneration, preserves Developer selection/component visibility/
  // camera/visualization mode, and keeps Sculpt Mode isolated.
  const handleUpdateDraftParameterLifecycle = useCallback(
    async (
      modelId: string,
      parameterId: string,
      payload: UpdateDraftParameterLifecycleRequest
    ): Promise<UpdateDraftParameterLifecycleResponse> => {
      const updated = await updateDraftParameterLifecycle(modelId, parameterId, payload);
      if (updated.noOp) {
        return updated;
      }
      setDeveloperDetailsById((prev) => ({
        ...prev,
        [modelId]: updated.model,
      }));
      setCatalogState((prev) => ({
        ...prev,
        models: prev.models.map((item) =>
          item.modelId === modelId
            ? {
                ...item,
                updatedAt: updated.updatedAt ?? item.updatedAt,
                revision: updated.revision ?? item.revision,
                manifestRevision: updated.manifestRevision ?? item.manifestRevision,
                modelRevision: updated.modelRevision ?? item.modelRevision,
              }
            : item
        ),
      }));
      await refreshModelCatalog();
      return updated;
    },
    [refreshModelCatalog]
  );

  // Transactionally import an unbound Wavefront OBJ asset into a user-defined draft.
  // Refreshes authoritative model details and catalog modelRevision without altering
  // geometryConfigRevision, camera, visualization mode, component visibility, dirty
  // configuration edits, candidate preview meshes, or Sculpt Mode state.
  const handleImportDraftMeshAsset = useCallback(
    async (
      modelId: string,
      request: ImportMeshAssetRequest,
      signal?: AbortSignal
    ): Promise<MeshAssetImportResponse> => {
      const imported = await importDraftMeshAsset(modelId, request, signal);
      if (imported.noOp) {
        return imported;
      }

      setCatalogState((prev) => ({
        ...prev,
        models: prev.models.map((item) =>
          item.modelId === modelId
            ? {
                ...item,
                updatedAt: imported.updatedAt ?? item.updatedAt,
                revision: imported.revision ?? item.revision,
                manifestRevision: imported.manifestRevision ?? item.manifestRevision,
                modelRevision: imported.modelRevision ?? item.modelRevision,
                geometryConfigRevision:
                  imported.geometryConfigRevision ?? item.geometryConfigRevision,
              }
            : item
        ),
      }));

      const handle = developerDetailGuardRef.current.begin(modelId);
      const [detailRes] = await Promise.allSettled([
        fetchModelDetail(modelId, handle.signal),
        refreshModelCatalog(),
      ]);
      if (
        detailRes.status === 'fulfilled' &&
        developerDetailGuardRef.current.isCurrent(handle.seq, modelId)
      ) {
        setDeveloperDetailsById((prev) => ({
          ...prev,
          [modelId]: detailRes.value,
        }));
      } else {
        setDeveloperDetailsById((prev) => {
          const existing = prev[modelId];
          if (!existing) return prev;
          return {
            ...prev,
            [modelId]: {
              ...existing,
              updatedAt: imported.updatedAt ?? existing.updatedAt,
              revision: imported.revision ?? existing.revision,
              manifestRevision: imported.manifestRevision ?? existing.manifestRevision,
              modelRevision: imported.modelRevision ?? existing.modelRevision,
              geometryConfigRevision:
                imported.geometryConfigRevision ?? existing.geometryConfigRevision,
            },
          };
        });
      }
      return imported;
    },
    [refreshModelCatalog]
  );

  // Reload latest authoritative ModelDetail & catalog revision for Mesh Assets / Regions
  // (e.g. after HTTP 409) without clearing unrelated dirty configuration edits or Sculpt state.
  const handleReloadDraftForAssets = useCallback(
    async (modelId: string): Promise<ModelDetail | null> => {
      const handle = developerDetailGuardRef.current.begin(modelId);
      const [detailRes] = await Promise.allSettled([
        fetchModelDetail(modelId, handle.signal),
        refreshModelCatalog(),
      ]);
      if (!developerDetailGuardRef.current.isCurrent(handle.seq, modelId)) {
        return null;
      }
      if (detailRes.status === 'rejected') {
        throw detailRes.reason;
      }
      const freshDetail = detailRes.value;
      setDeveloperDetailsById((prev) => ({
        ...prev,
        [modelId]: freshDetail,
      }));
      return freshDetail;
    },
    [refreshModelCatalog]
  );

  // Synchronize modelRevision/manifestRevision/updatedAt after a semantic region mutation
  // without touching geometryConfigRevision, procedural/imported previews, geometry selection,
  // camera pose, or unrelated dirty editor state.
  const handleSyncDraftRevisionForRegions = useCallback(
    async (
      modelId: string,
      response: SemanticRegionMutationResponse
    ): Promise<void> => {
      if (response.noOp) return;
      setCatalogState((prev) => ({
        ...prev,
        models: prev.models.map((item) =>
          item.modelId === modelId
            ? {
                ...item,
                updatedAt: response.updatedAt ?? item.updatedAt,
                revision: response.revision ?? item.revision,
                manifestRevision: response.manifestRevision ?? item.manifestRevision,
                modelRevision: response.modelRevision ?? item.modelRevision,
                geometryConfigRevision:
                  response.geometryConfigRevision ?? item.geometryConfigRevision,
              }
            : item
        ),
      }));
      setDeveloperDetailsById((prev) => {
        const existing = prev[modelId];
        if (!existing) return prev;
        return {
          ...prev,
          [modelId]: {
            ...existing,
            updatedAt: response.updatedAt ?? existing.updatedAt,
            revision: response.revision ?? existing.revision,
            manifestRevision: response.manifestRevision ?? existing.manifestRevision,
            modelRevision: response.modelRevision ?? existing.modelRevision,
            geometryConfigRevision:
              response.geometryConfigRevision ?? existing.geometryConfigRevision,
          },
        };
      });
    },
    []
  );

  // Synchronize modelRevision/manifestRevision/updatedAt after a geometry binding mutation
  // without touching geometryConfigRevision, procedural/imported previews, geometry selection,
  // camera pose, or unrelated dirty editor state.
  const handleSyncDraftRevisionForBindings = useCallback(
    async (
      modelId: string,
      response: GeometryBindingMutationResponse
    ): Promise<void> => {
      if (response.noOp) return;
      setCatalogState((prev) => ({
        ...prev,
        models: prev.models.map((item) =>
          item.modelId === modelId
            ? {
                ...item,
                updatedAt: response.updatedAt ?? item.updatedAt,
                revision: response.revision ?? item.revision,
                manifestRevision: response.manifestRevision ?? item.manifestRevision,
                modelRevision: response.modelRevision ?? item.modelRevision,
                geometryConfigRevision:
                  response.geometryConfigRevision ?? item.geometryConfigRevision,
              }
            : item
        ),
      }));
      setDeveloperDetailsById((prev) => {
        const existing = prev[modelId];
        if (!existing) return prev;
        return {
          ...prev,
          [modelId]: {
            ...existing,
            updatedAt: response.updatedAt ?? existing.updatedAt,
            revision: response.revision ?? existing.revision,
            manifestRevision: response.manifestRevision ?? existing.manifestRevision,
            modelRevision: response.modelRevision ?? existing.modelRevision,
            geometryConfigRevision:
              response.geometryConfigRevision ?? existing.geometryConfigRevision,
          },
        };
      });
    },
    []
  );

  const [devCandidatePreview, setDevCandidatePreview] = useState<
    (ActiveConfigurationPreviewInfo & { mesh: DecodedModelMesh }) | null
  >(null);
  const configPreviewGuardRef = useRef(createConfigurationPreviewGuard());

  // Isolated read-only imported OBJ preview state & GPU lifecycle (ANAT-302C)
  const [devPreviewSource, setDevPreviewSource] =
    useState<DeveloperPreviewSource>('procedural');
  const [devImportedPreview, setDevImportedPreview] =
    useState<DecodedImportedMeshPreview | null>(null);
  const [devImportedPreviewLoading, setDevImportedPreviewLoading] = useState(false);
  const [devImportedPreviewError, setDevImportedPreviewError] = useState<string | null>(
    null
  );
  const [devImportedVisOptions, setDevImportedVisOptions] =
    useState<ImportedMeshVisualizationOptions>(DEFAULT_IMPORTED_MESH_VIS_OPTIONS);
  const [devImportedFrameTrigger, setDevImportedFrameTrigger] = useState(0);
  const importedPreviewGuardRef = useRef(createImportedMeshPreviewGuard());

  const clearDevImportedPreview = useCallback(() => {
    importedPreviewGuardRef.current.invalidate();
    setDevPreviewSource('procedural');
    setDevImportedPreviewLoading(false);
    setDevImportedPreviewError(null);
    setDevImportedPreview((prev) => {
      if (prev) {
        prev.dispose();
      }
      return null;
    });
  }, []);

  // Dispose imported OBJ preview cleanly on Developer model switch or unmount
  useEffect(() => {
    clearDevImportedPreview();
  }, [developerModelId, clearDevImportedPreview]);

  useEffect(() => {
    return () => {
      importedPreviewGuardRef.current.invalidate();
      setDevImportedPreview((prev) => {
        if (prev) {
          prev.dispose();
        }
        return null;
      });
    };
  }, []);

  const handlePreviewImportedAsset = useCallback(
    async (
      modelId: string,
      asset: MeshAssetRecord,
      existingSummary?: MeshTopologySummaryResponse | null
    ): Promise<void> => {
      const handle = importedPreviewGuardRef.current.begin(modelId, asset.assetId);
      setDevImportedPreviewLoading(true);
      setDevImportedPreviewError(null);
      try {
        const decoded = await loadImportedMeshPreview(modelId, asset.assetId, {
          existingSummary,
          originalFilename: asset.originalFilename,
          signal: handle.signal,
        });
        if (
          handle.signal.aborted ||
          !importedPreviewGuardRef.current.isCurrent(handle.seq, modelId, asset.assetId)
        ) {
          decoded.dispose();
          return;
        }
        setDevImportedPreview((prev) => {
          if (prev && prev !== decoded) {
            prev.dispose();
          }
          return decoded;
        });
        setDevPreviewSource('imported');
        setDevImportedPreviewLoading(false);
      } catch (err: unknown) {
        if (
          handle.signal.aborted ||
          !importedPreviewGuardRef.current.isCurrent(handle.seq, modelId, asset.assetId)
        ) {
          return;
        }
        const msg =
          err instanceof Error
            ? err.message
            : `Failed to preview imported mesh '${asset.assetId}'.`;
        setDevImportedPreviewError(msg);
        setDevImportedPreviewLoading(false);
      }
    },
    []
  );

  const handleSwitchDevPreviewSource = useCallback((source: DeveloperPreviewSource) => {
    setDevPreviewSource(source);
  }, []);

  const handleFitImportedMesh = useCallback(() => {
    setDevImportedFrameTrigger((n) => n + 1);
  }, []);

  const handleChangeImportedVisOptions = useCallback(
    (patch: Partial<ImportedMeshVisualizationOptions>) => {
      setDevImportedVisOptions((prev) => ({ ...prev, ...patch }));
    },
    []
  );

  const [draftValidationReport, setDraftValidationReport] =
    useState<DraftValidationReport | null>(null);
  const [draftValidationLoading, setDraftValidationLoading] = useState(false);
  const [draftValidationError, setDraftValidationError] = useState<string | null>(null);
  const draftValidationGuardRef = useRef(createDraftAsyncOperationGuard());

  const clearDraftValidation = useCallback(() => {
    draftValidationGuardRef.current.invalidate();
    setDraftValidationReport(null);
    setDraftValidationLoading(false);
    setDraftValidationError(null);
  }, []);

  useEffect(() => {
    clearDraftValidation();
  }, [developerModelId, clearDraftValidation]);

  const handleValidateDraft = useCallback(
    async (modelId: string): Promise<DraftValidationReport | null> => {
      const handle = draftValidationGuardRef.current.begin(modelId);
      setDraftValidationLoading(true);
      setDraftValidationError(null);
      try {
        const report = await validateModelDraft(modelId, {
          includeGeometry: true,
          signal: handle.signal,
        });
        if (!draftValidationGuardRef.current.isCurrent(handle.seq, modelId)) {
          return null;
        }
        setDraftValidationReport(report);
        setDraftValidationLoading(false);
        return report;
      } catch (err: unknown) {
        if (!draftValidationGuardRef.current.isCurrent(handle.seq, modelId)) {
          return null;
        }
        const msg =
          err instanceof Error
            ? err.message
            : `Failed to validate draft '${modelId}'.`;
        setDraftValidationError(msg);
        setDraftValidationLoading(false);
        return null;
      }
    },
    []
  );

  const clearDevCandidatePreviewForModel = useCallback((targetModelId?: string) => {
    setDevCandidatePreview((prev) => {
      if (!prev) return null;
      if (targetModelId && prev.modelId !== targetModelId) {
        return prev;
      }
      configPreviewGuardRef.current.invalidate();
      prev.mesh.dispose();
      return null;
    });
  }, []);

  // Reload the latest draft metadata/schema and revision token from the backend after a conflict
  // or external repair without altering Sculpt Mode or leaking stale preview meshes.
  const handleReloadDraftMetadata = useCallback(
    async (modelId: string): Promise<ModelDetail | null> => {
      clearDevCandidatePreviewForModel(modelId);
      const handle = developerDetailGuardRef.current.begin(modelId);
      const [detailRes] = await Promise.allSettled([
        fetchModelDetail(modelId, handle.signal),
        refreshModelCatalog(),
      ]);
      if (!developerDetailGuardRef.current.isCurrent(handle.seq, modelId)) {
        return null;
      }
      if (detailRes.status === 'rejected') {
        throw detailRes.reason;
      }
      const freshDetail = detailRes.value;
      setDeveloperDetailsById((prev) => ({
        ...prev,
        [modelId]: freshDetail,
      }));
      setDeveloperState((prev) =>
        prev.selectedModelId === modelId ? setDeveloperDirty(prev, false) : prev
      );
      return freshDetail;
    },
    [clearDevCandidatePreviewForModel, refreshModelCatalog]
  );

  const clearDevCandidatePreview = useCallback(() => {
    configPreviewGuardRef.current.invalidate();
    setDevCandidatePreview((prev) => {
      if (prev) {
        prev.mesh.dispose();
      }
      return null;
    });
  }, []);

  // Dispose any active candidate preview mesh when switching Developer models or unmounting
  useEffect(() => {
    clearDevCandidatePreview();
  }, [developerModelId, clearDevCandidatePreview]);

  useEffect(() => {
    return () => {
      configPreviewGuardRef.current.invalidate();
      setDevCandidatePreview((prev) => {
        if (prev) {
          prev.mesh.dispose();
        }
        return null;
      });
    };
  }, []);

  const handlePreviewDraftConfiguration = useCallback(
    async (
      modelId: string,
      payload: {
        expectedModelRevision: string;
        changes: Record<string, Record<string, unknown>>;
      }
    ): Promise<ActiveConfigurationPreviewInfo | null> => {
      const detail = developerDetailsById[modelId] ?? null;
      const scope = {
        modelId,
        draftId: detail?.draftId ?? null,
        expectedModelRevision: payload.expectedModelRevision,
      };
      const handle = configPreviewGuardRef.current.begin(scope);
      const visibleComponents =
        developerState.selectedModelId === modelId &&
        developerState.visibleComponentIds.length > 0
          ? [...developerState.visibleComponentIds]
          : undefined;

      const decoded = await previewDraftConfiguration(
        modelId,
        {
          expectedModelRevision: payload.expectedModelRevision,
          changes: payload.changes,
          requestSeq: handle.requestSeq,
          components: visibleComponents,
        },
        handle.signal
      );

      const accepted = configPreviewGuardRef.current.acceptOrDispose(decoded);
      if (!accepted) {
        return null;
      }

      const nextInfo: ActiveConfigurationPreviewInfo & { mesh: DecodedModelMesh } = {
        modelId: accepted.modelId,
        draftId: accepted.draftId,
        expectedModelRevision: accepted.expectedModelRevision,
        candidateGeometryConfigRevision: accepted.candidateGeometryConfigRevision,
        validation: accepted.validation,
        mesh: accepted.mesh,
      };

      setDevCandidatePreview((prev) => {
        if (prev && prev.mesh !== accepted.mesh) {
          prev.mesh.dispose();
        }
        return nextInfo;
      });

      return {
        modelId: nextInfo.modelId,
        draftId: nextInfo.draftId,
        expectedModelRevision: nextInfo.expectedModelRevision,
        candidateGeometryConfigRevision: nextInfo.candidateGeometryConfigRevision,
        validation: nextInfo.validation,
      };
    },
    [developerDetailsById, developerState.selectedModelId, developerState.visibleComponentIds]
  );

  // Transactionally save bounded numeric anatomical coefficients on a user-defined draft.
  // Clears any ephemeral candidate preview, refreshes Developer Mode model detail and
  // catalog revisions (including geometryConfigRevision so Viewport3D mounts the committed
  // geometry while preserving camera/component visibility/visualization mode), and keeps
  // Sculpt Mode completely isolated.
  const handleSaveDraftConfiguration = useCallback(
    async (
      modelId: string,
      payload: UpdateDraftConfigurationRequest
    ): Promise<UpdateDraftConfigurationResponse> => {
      const saved = await updateDraftConfiguration(modelId, payload);
      clearDevCandidatePreviewForModel(modelId);
      if (saved.noOp) {
        return saved;
      }
      setDeveloperDetailsById((prev) => ({
        ...prev,
        [modelId]: saved.model,
      }));
      setCatalogState((prev) => ({
        ...prev,
        models: prev.models.map((item) =>
          item.modelId === modelId
            ? {
                ...item,
                updatedAt: saved.updatedAt ?? item.updatedAt,
                revision: saved.revision ?? item.revision,
                manifestRevision: saved.manifestRevision ?? item.manifestRevision,
                modelRevision: saved.modelRevision ?? item.modelRevision,
                geometryConfigRevision:
                  saved.geometryConfigRevision ?? item.geometryConfigRevision,
              }
            : item
        ),
      }));
      await refreshModelCatalog();
      return saved;
    },
    [clearDevCandidatePreviewForModel, refreshModelCatalog]
  );

  const handleChangeParam = useCallback(
    (def: ParameterSchema, value: ModelParameterValue) => {
      const targetModelId = activeModelIdRef.current;
      const detail = modelDetailsRef.current[targetModelId] ?? null;
      scheduleDragSnapshot();
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) =>
          setSculptParameterValue(curr, def, value, detail)
        )
      );
    },
    [scheduleDragSnapshot]
  );

  const handleChangeFaceParam = useCallback(
    (key: keyof FaceParams, value: number) => {
      const targetModelId = activeModelIdRef.current;
      scheduleDragSnapshot();
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) => ({
          ...curr,
          face: { ...curr.face, [key]: value },
          values: { ...curr.values, [key]: value },
        }))
      );
    },
    [scheduleDragSnapshot]
  );

  const handleChangeBodyParam = useCallback(
    (key: keyof BodyParams, value: number) => {
      const targetModelId = activeModelIdRef.current;
      scheduleDragSnapshot();
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) => ({
          ...curr,
          body: { ...curr.body, [key]: value },
          values: { ...curr.values, [key]: value },
        }))
      );
    },
    [scheduleDragSnapshot]
  );

  const handleChangeExtraParam = useCallback(
    (id: string, value: ModelParameterValue) => {
      const targetModelId = activeModelIdRef.current;
      scheduleDragSnapshot();
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) => ({
          ...curr,
          extraValues: { ...curr.extraValues, [id]: value },
          values: { ...curr.values, [id]: value },
        }))
      );
    },
    [scheduleDragSnapshot]
  );

  const handleCommitCharacter = useCallback(
    (
      next: CharacterParams,
      extra?: Record<string, ModelParameterValue>,
      nextValues?: Record<string, ModelParameterValue>
    ) => {
      clearDragSnapshotTimer();
      const targetModelId = activeModelIdRef.current;
      const detail = modelDetailsRef.current[targetModelId] ?? null;
      const snapshot: SculptHistorySnapshot = {
        face: charRef.current.face,
        body: charRef.current.body,
        extra: charRef.current.extra,
        values: charRef.current.values,
      };
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
          const withHistory = pushSculptHistory(curr, snapshot);
          const resolvedExtra = extra ?? withHistory.extraValues;
          const isHumanCompatible =
            !detail || detail.family === 'human' || detail.modelId === DEFAULT_SCULPT_MODEL_ID;
          const resolvedValues = nextValues
            ? detail
              ? initializeModelParameterValues(detail, nextValues)
              : nextValues
            : detail
              ? initializeModelParameterValues(detail, {
                  ...withHistory.values,
                  ...(isHumanCompatible ? { ...next.face, ...next.body } : {}),
                  ...resolvedExtra,
                })
              : withHistory.values;
          return {
            ...withHistory,
            face: next.face,
            body: next.body,
            extraValues: resolvedExtra,
            values: resolvedValues,
          };
        })
      );
    },
    [clearDragSnapshotTimer]
  );

  const handleResetCategory = useCallback(
    (cat: string) => {
      clearDragSnapshotTimer();
      const targetModelId = activeModelIdRef.current;
      const detail = modelDetailsRef.current[targetModelId] ?? null;
      const snapshot: SculptHistorySnapshot = {
        face: charRef.current.face,
        body: charRef.current.body,
        extra: charRef.current.extra,
        values: charRef.current.values,
      };
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
          const withHistory = pushSculptHistory(curr, snapshot);
          if (detail) {
            const defs = detail.parameters.filter((p) => p.category === cat);
            const isHumanCompatible =
              detail.family === 'human' || detail.modelId === DEFAULT_SCULPT_MODEL_ID;
            const nextFace = isHumanCompatible ? { ...withHistory.face } : withHistory.face;
            const nextBody = isHumanCompatible ? { ...withHistory.body } : withHistory.body;
            const nextExtra = { ...withHistory.extraValues };
            const nextValues = { ...withHistory.values };
            for (const d of defs) {
              const defVal = validateParameterValue(d, d.default);
              nextValues[d.id] = defVal;
              if (isHumanCompatible && d.id in DEFAULT_FACE_PARAMS && typeof defVal === 'number') {
                nextFace[d.id as keyof FaceParams] = defVal;
              } else if (
                isHumanCompatible &&
                d.id in DEFAULT_BODY_PARAMS &&
                typeof defVal === 'number'
              ) {
                nextBody[d.id as keyof BodyParams] = defVal;
              } else {
                nextExtra[d.id] = defVal;
              }
            }
            return {
              ...withHistory,
              face: nextFace,
              body: nextBody,
              extraValues: nextExtra,
              values: nextValues,
            };
          }
          if (cat in FACE_SLIDERS) {
            const defs = FACE_SLIDERS[cat as keyof typeof FACE_SLIDERS];
            const nextFace = { ...withHistory.face };
            const nextValues = { ...withHistory.values };
            for (const d of defs) {
              nextFace[d.key] = DEFAULT_FACE_PARAMS[d.key];
              nextValues[d.key] = DEFAULT_FACE_PARAMS[d.key];
            }
            return { ...withHistory, face: nextFace, values: nextValues };
          }
          if (cat in BODY_SLIDERS) {
            const defs = BODY_SLIDERS[cat as keyof typeof BODY_SLIDERS];
            const nextBody = { ...withHistory.body };
            const nextValues = { ...withHistory.values };
            for (const d of defs) {
              nextBody[d.key] = DEFAULT_BODY_PARAMS[d.key];
              nextValues[d.key] = DEFAULT_BODY_PARAMS[d.key];
            }
            return { ...withHistory, body: nextBody, values: nextValues };
          }
          return withHistory;
        })
      );
    },
    [clearDragSnapshotTimer]
  );

  const handleResetAll = useCallback(() => {
    clearDragSnapshotTimer();
    const targetModelId = activeModelIdRef.current;
    const detail = modelDetailsRef.current[targetModelId] ?? null;
    const snapshot: SculptHistorySnapshot = {
      face: charRef.current.face,
      body: charRef.current.body,
      extra: charRef.current.extra,
      values: charRef.current.values,
    };
    setSculptSelection((prev) =>
      updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
        const withHistory = pushSculptHistory(curr, snapshot);
        const isHumanCompatible =
          !detail || detail.family === 'human' || detail.modelId === DEFAULT_SCULPT_MODEL_ID;
        const resetValues = detail ? initializeModelParameterValues(detail) : {};
        return {
          ...withHistory,
          face: isHumanCompatible ? { ...DEFAULT_FACE_PARAMS } : withHistory.face,
          body: isHumanCompatible ? { ...DEFAULT_BODY_PARAMS } : withHistory.body,
          extraValues: detail
            ? isHumanCompatible
              ? extractExtraDefaults(detail)
              : resetValues
            : {},
          values: resetValues,
        };
      })
    );
  }, [clearDragSnapshotTimer]);

  const handleRandomize = useCallback(() => {
    const targetModelId = activeModelIdRef.current;
    const detail = modelDetailsRef.current[targetModelId] ?? null;
    void randomizeOnBackend(undefined, targetModelId)
      .then((next) => {
        // Ignore stale randomize responses if the user already switched models
        if (activeModelIdRef.current !== targetModelId) {
          return;
        }
        setSculptSelection((prev) =>
          updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
            const withHistory = pushSculptHistory(curr, {
              face: curr.face,
              body: curr.body,
              extra: curr.extraValues,
              values: curr.values,
            });
            const isHumanCompatible =
              !detail || detail.family === 'human' || detail.modelId === DEFAULT_SCULPT_MODEL_ID;
            let nextExtra = withHistory.extraValues;
            let nextValues = withHistory.values;
            if (detail) {
              const mergedSource: Record<string, ModelParameterValue> = {
                ...(isHumanCompatible ? { ...next.face, ...next.body } : {}),
                ...(next.values ?? {}),
              };
              nextValues = initializeModelParameterValues(detail, mergedSource);
              if (next.values) {
                nextExtra = {};
                for (const pdef of detail.parameters) {
                  if (
                    !isHumanCompatible ||
                    (!(pdef.id in DEFAULT_FACE_PARAMS) && !(pdef.id in DEFAULT_BODY_PARAMS))
                  ) {
                    nextExtra[pdef.id] = nextValues[pdef.id];
                  }
                }
              }
            }
            return {
              ...withHistory,
              face: isHumanCompatible ? next.face : withHistory.face,
              body: isHumanCompatible ? next.body : withHistory.body,
              extraValues: nextExtra,
              values: nextValues,
            };
          })
        );
      })
      .catch(() => {
        // Ignore transient randomization failure
      });
  }, []);

  const handleUndo = useCallback(() => {
    clearDragSnapshotTimer();
    const targetModelId = activeModelIdRef.current;
    setSculptSelection((prev) =>
      updateSculptCustomizationForModel(prev, targetModelId, undoSculptHistory)
    );
  }, [clearDragSnapshotTimer]);

  const handleRedo = useCallback(() => {
    clearDragSnapshotTimer();
    const targetModelId = activeModelIdRef.current;
    setSculptSelection((prev) =>
      updateSculptCustomizationForModel(prev, targetModelId, redoSculptHistory)
    );
  }, [clearDragSnapshotTimer]);

  const handleChangeAppearance = useCallback((patch: Partial<MaterialAppearance>) => {
    const targetModelId = activeModelIdRef.current;
    setSculptSelection((prev) =>
      updateSculptCustomizationForModel(prev, targetModelId, (curr) => ({
        ...curr,
        appearance: { ...curr.appearance, ...patch },
      }))
    );
  }, []);

  const handleChangeResolution = useCallback((nextResolution: MeshResolution) => {
    const targetModelId = activeModelIdRef.current;
    setSculptSelection((prev) =>
      updateSculptCustomizationForModel(prev, targetModelId, (curr) =>
        curr.resolution === nextResolution ? curr : { ...curr, resolution: nextResolution }
      )
    );
  }, []);

  const handleSelectCategory = useCallback((nextCategory: ControlCategory) => {
    const targetModelId = activeModelIdRef.current;
    setSculptSelection((prev) =>
      updateSculptCustomizationForModel(prev, targetModelId, (curr) =>
        curr.activeCategory === nextCategory ? curr : { ...curr, activeCategory: nextCategory }
      )
    );
  }, []);

  const handleSelectMode = useCallback((mode: SculptMode) => {
    const targetModelId = activeModelIdRef.current;
    const detail = modelDetailsRef.current[targetModelId] ?? null;
    setSculptSelection((prev) =>
      updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
        if (mode === 'surface') {
          return {
            ...curr,
            sculptMode: mode,
            activeCategory: 'surface',
          };
        }
        const modeDef = detail?.modes.find((m) => m.id === mode);
        const allowHumanFallback = !detail && targetModelId === DEFAULT_SCULPT_MODEL_ID;
        const categories = getCategoriesForMode(detail, mode, allowHumanFallback);
        const preferredCategory =
          modeDef?.defaultCategory &&
          (categories.length === 0 || categories.some((c) => c.id === modeDef.defaultCategory))
            ? modeDef.defaultCategory
            : categories[0]?.id ??
              (mode === 'face' ? 'identity' : mode === 'body' ? 'build' : mode);
        const desiredShowBody =
          typeof modeDef?.showBody === 'boolean'
            ? modeDef.showBody
            : mode === 'face'
              ? false
              : mode === 'body'
                ? true
                : undefined;
        const nextAppearance =
          typeof desiredShowBody === 'boolean' && curr.appearance.showBody !== desiredShowBody
            ? { ...curr.appearance, showBody: desiredShowBody }
            : curr.appearance;
        return {
          ...curr,
          sculptMode: mode,
          activeCategory: preferredCategory,
          appearance: nextAppearance,
        };
      })
    );
  }, []);

  const handleStatsChange = useCallback((stats: MeshStats, statsModelId?: string) => {
    const targetModelId = statsModelId ?? activeModelIdRef.current;
    if (statsModelId && statsModelId !== activeModelIdRef.current) {
      return;
    }
    setSculptSelection((prev) =>
      updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
        if (
          curr.meshStats &&
          curr.meshStats.vertices === stats.vertices &&
          curr.meshStats.triangles === stats.triangles
        ) {
          return curr;
        }
        return { ...curr, meshStats: stats };
      })
    );
  }, []);

  const handleSelectCamera = useCallback((view: CameraViewId) => {
    setCameraView(view);
    setCameraTrigger((n) => n + 1);
  }, []);

  const handleSavePreset = useCallback((name: string) => {
    const targetModelId = activeModelIdRef.current;
    void createCustomPreset(
      name,
      charRef.current.face,
      charRef.current.body,
      charRef.current.extra,
      targetModelId
    )
      .then((created) => {
        setSculptSelection((prev) =>
          updateSculptCustomizationForModel(prev, targetModelId, (curr) => ({
            ...curr,
            customPresets: [...curr.customPresets, created],
          }))
        );
      })
      .catch(() => {
        // Ignore failed preset write
      });
  }, []);

  const handleDeletePreset = useCallback((id: string) => {
    const targetModelId = activeModelIdRef.current;
    void removeCustomPreset(id, targetModelId)
      .then(() => {
        setSculptSelection((prev) =>
          updateSculptCustomizationForModel(prev, targetModelId, (curr) => ({
            ...curr,
            customPresets: curr.customPresets.filter((p) => p.id !== id),
          }))
        );
      })
      .catch(() => {
        // Ignore failed preset delete
      });
  }, []);

  // Studio keyboard shortcuts (scoped strictly to Sculpt Mode)
  useEffect(() => {
    if (activeWorkspace !== 'sculpt') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        if (e.key === 'Escape' && exportOpen) setExportOpen(false);
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          handleRedo();
        } else {
          handleUndo();
        }
        return;
      }
      if (e.key === 'Escape' && exportOpen) {
        setExportOpen(false);
        return;
      }
      if (e.key.toLowerCase() === 'h' && !exportOpen) {
        setDockOpen((o) => !o);
        return;
      }
      const match = CAMERA_NAV_ITEMS.find((item) => item.key === e.key);
      if (match && !exportOpen) {
        handleSelectCamera(match.id);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeWorkspace, exportOpen, handleRedo, handleSelectCamera, handleUndo]);

  const viewportConfig = getViewportConfigForWorkspace(activeWorkspace);
  const isSculptWorkspace = activeWorkspace === 'sculpt';
  const activeModelSelectionError =
    sculptSelection.error && sculptSelection.error.modelId === activeModelId
      ? sculptSelection.error
      : null;
  const activeDevImportedPreview =
    devImportedPreview && devImportedPreview.modelId === developerModelId
      ? devImportedPreview
      : null;
  const devGeometrySelection = getDeveloperGeometrySelection(developerState);
  const devGeometryPickingEligibility = resolveGeometryPickingEligibility({
    workspace: activeWorkspace,
    previewSource: devPreviewSource,
    selectedModelId: developerModelId,
    importedAssetPreview: activeDevImportedPreview,
    selectionScope: devGeometrySelection.scope,
  });

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-[#141518] text-[#eceef2]">
      {/* Shared Full-Viewport 3D Studio Canvas */}
      <div className="fixed inset-0 z-0">
        <Viewport3D
          modelId={activeModelId}
          modelDetail={modelDetail}
          selectionError={activeModelSelectionError}
          previewModelId={developerModelId}
          previewModelDetail={developerModelDetail}
          previewOverrideMesh={
            devCandidatePreview && devCandidatePreview.modelId === developerModelId
              ? devCandidatePreview.mesh
              : null
          }
          previewSelectionError={developerState.selectionError}
          previewVisibleComponentIds={developerState.visibleComponentIds}
          previewActiveComponentId={developerState.activeComponentId}
          previewComponentError={developerState.componentError}
          previewFrameTrigger={devFrameTrigger}
          previewPreserveCameraModelId={devPreserveCameraModelId}
          previewVisualizationMode={developerState.visualizationMode}
          previewShowVertices={developerState.showVertices}
          previewSource={devPreviewSource}
          importedAssetPreview={activeDevImportedPreview}
          importedVisualizationOptions={devImportedVisOptions}
          importedFrameTrigger={devImportedFrameTrigger}
          geometrySelection={devGeometrySelection}
          geometryPickingEnabled={devGeometryPickingEligibility.enabled}
          onGeometryPickResult={handleDeveloperGeometryPickResult}
          face={face}
          body={body}
          extraValues={extraValues}
          parameterValues={parameterValues}
          appearance={appearance}
          resolution={resolution}
          cameraView={cameraView}
          cameraTrigger={cameraTrigger}
          dockOpen={dockOpen}
          viewportConfig={viewportConfig}
          onStatsChange={handleStatsChange}
        />
      </div>

      {/* Top Navigation Bar (Wordmark + Workspace Selector | Context Links | Primary Action) */}
      <header className="pointer-events-none fixed inset-x-0 top-0 z-20 flex h-[60px] items-center justify-between gap-6 px-6">
        <div className="pointer-events-auto flex items-center gap-4 shrink-0">
          <div className="font-display text-base font-semibold tracking-tight text-[#eceef2] whitespace-nowrap shrink-0">
            Anatomia
          </div>
          <WorkspaceSelector
            activeWorkspace={activeWorkspace}
            onSelectWorkspace={setActiveWorkspace}
          />
        </div>

        {isSculptWorkspace ? (
          <nav
            aria-label="Camera views"
            className="pointer-events-auto hidden sm:flex items-center gap-5 text-xs font-medium"
          >
            {CAMERA_NAV_ITEMS.map((item) => {
              const active = cameraView === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectCamera(item.id)}
                  className={`relative py-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    active ? 'text-[#eceef2]' : 'text-[#8c93a0] hover:text-[#dce0e8]'
                  }`}
                >
                  {item.label}
                  {active && (
                    <span className="absolute inset-x-0 -bottom-0.5 h-[1.5px] bg-[#d98a5c]" />
                  )}
                </button>
              );
            })}
          </nav>
        ) : (
          <div className="hidden sm:block text-xs font-medium text-[#8c93a0] whitespace-nowrap">
            Authoring Shell · Read-only Preview
          </div>
        )}

        {isSculptWorkspace ? (
          <button
            type="button"
            onClick={() => setExportOpen(true)}
            className="pointer-events-auto flex items-center gap-2 rounded-lg bg-[#d98a5c] px-4 py-2 text-xs font-semibold text-[#141518] hover:bg-[#e59a6e] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export OBJ</span>
          </button>
        ) : (
          <div className="w-[108px] shrink-0" aria-hidden="true" />
        )}
      </header>

      <WorkspaceManager
        activeWorkspace={activeWorkspace}
        sculptWorkspace={
          <SculptWorkspace
            dockOpen={dockOpen}
            onToggleDockOpen={() => setDockOpen((o) => !o)}
            exportOpen={exportOpen}
            onCloseExport={() => setExportOpen(false)}
            modelDetail={modelDetail}
            schemaLoading={sculptDetailLoading}
            schemaError={sculptDetailError}
            catalogModels={catalogState.models}
            catalogErrors={catalogState.errors}
            catalogLoading={catalogLoading}
            catalogError={catalogError}
            selectedModelId={sculptSelection.selectedModelId}
            selectionError={sculptSelection.error}
            onSelectModel={handleSelectSculptModel}
            sculptMode={sculptMode}
            onSelectMode={handleSelectMode}
            activeCategory={activeCategory}
            onSelectCategory={handleSelectCategory}
            face={face}
            body={body}
            extraValues={extraValues}
            parameterValues={parameterValues}
            onChangeFaceParam={handleChangeFaceParam}
            onChangeBodyParam={handleChangeBodyParam}
            onChangeExtraParam={handleChangeExtraParam}
            onChangeParam={handleChangeParam}
            onCommitCharacter={handleCommitCharacter}
            onResetCategory={handleResetCategory}
            onResetAll={handleResetAll}
            onRandomize={handleRandomize}
            onUndo={handleUndo}
            canUndo={history.length > 0}
            appearance={appearance}
            onChangeAppearance={handleChangeAppearance}
            resolution={resolution}
            onChangeResolution={handleChangeResolution}
            customPresets={customPresets}
            onSavePreset={handleSavePreset}
            onDeletePreset={handleDeletePreset}
            meshStats={meshStats}
          />
        }
        developerWorkspace={
          <DeveloperWorkspace
            state={developerState}
            catalogModels={catalogState.models}
            catalogErrors={catalogState.errors}
            catalogLoading={catalogLoading}
            catalogError={catalogError}
            selectedModelDetail={developerModelDetail}
            selectedModelLoading={developerDetailLoading}
            selectedModelError={developerDetailError}
            onSelectModel={handleSelectDeveloperModel}
            onCreateDraft={handleCreateDraft}
            onSaveDraftMetadata={handleSaveDraftMetadata}
            onSaveDraftParameter={handleSaveDraftParameter}
            onCreateDraftParameter={handleCreateDraftParameter}
            onDeleteDraftParameter={handleDeleteDraftParameter}
            onUpdateDraftParameterLifecycle={handleUpdateDraftParameterLifecycle}
            onFetchParameterDependencies={fetchParameterDependencies}
            activeConfigurationPreview={
              devCandidatePreview && devCandidatePreview.modelId === developerModelId
                ? {
                    modelId: devCandidatePreview.modelId,
                    draftId: devCandidatePreview.draftId,
                    expectedModelRevision: devCandidatePreview.expectedModelRevision,
                    candidateGeometryConfigRevision:
                      devCandidatePreview.candidateGeometryConfigRevision,
                    validation: devCandidatePreview.validation,
                  }
                : null
            }
            onPreviewDraftConfiguration={handlePreviewDraftConfiguration}
            onClearDraftConfigurationPreview={clearDevCandidatePreview}
            onSaveDraftConfiguration={handleSaveDraftConfiguration}
            onImportMeshAsset={handleImportDraftMeshAsset}
            onReloadDraftForAssets={handleReloadDraftForAssets}
            onSemanticRegionCommitted={handleSyncDraftRevisionForRegions}
            onReloadDraftForRegions={handleReloadDraftForAssets}
            onGeometryBindingCommitted={handleSyncDraftRevisionForBindings}
            onReloadDraftForBindings={handleReloadDraftForAssets}
            previewSource={devPreviewSource}
            activeImportedPreview={
              devImportedPreview && devImportedPreview.modelId === developerModelId
                ? devImportedPreview
                : null
            }
            importedPreviewLoading={devImportedPreviewLoading}
            importedPreviewError={devImportedPreviewError}
            importedVisualizationOptions={devImportedVisOptions}
            onPreviewImportedAsset={handlePreviewImportedAsset}
            onSwitchPreviewSource={handleSwitchDevPreviewSource}
            onFitImportedMesh={handleFitImportedMesh}
            onChangeImportedVisualizationOptions={handleChangeImportedVisOptions}
            onReloadDraftMetadata={handleReloadDraftMetadata}
            draftValidationReport={draftValidationReport}
            draftValidationLoading={draftValidationLoading}
            draftValidationError={draftValidationError}
            onValidateDraft={handleValidateDraft}
            onCloseDraft={handleCloseDeveloperDraft}
            onReopenDraft={handleReopenDeveloperDraft}
            onMetadataDirtyChange={handleDeveloperDirtyChange}
            onToggleComponentVisibility={handleToggleDeveloperComponentVisibility}
            onShowAllComponents={handleShowAllDeveloperComponents}
            onHideAllComponents={handleHideAllDeveloperComponents}
            onSoloComponent={handleSoloDeveloperComponent}
            onSelectActiveComponent={handleSelectDeveloperActiveComponent}
            onReframePreview={handleReframeDeveloperPreview}
            onChangeVisualizationMode={handleChangeDeveloperVisualizationMode}
            onToggleShowVertices={handleToggleDeveloperShowVertices}
            onSelectSection={handleSelectDeveloperSection}
            onSyncGeometrySelectionScope={handleSyncDeveloperGeometrySelectionScope}
            onSelectGeometryElementKind={handleSelectDeveloperGeometryElementKind}
            onClearActiveGeometrySelection={handleClearDeveloperGeometrySelectionKind}
            onClearAllGeometrySelection={handleClearDeveloperGeometrySelectionAll}
            onUpdateState={setDeveloperState}
          />
        }
      />
    </div>
  );
}
