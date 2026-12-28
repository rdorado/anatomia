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
  createInitialDeveloperState,
  type DeveloperWorkspaceState,
} from './workspaces/developer/DeveloperWorkspaceState';
import {
  DEFAULT_SCULPT_MODEL_ID,
  type ModelCatalogState,
  type SculptHistorySnapshot,
  type SculptModelSelectionState,
  createInitialCatalogState,
  createInitialSculptSelectionState,
  extractExtraDefaults,
  getActiveSculptCustomization,
  mergeMissingExtraDefaults,
  pushSculptHistory,
  redoSculptHistory,
  selectDeveloperModel,
  selectSculptModel,
  undoSculptHistory,
  updateSculptCustomizationForModel,
} from './workspaces/modelSelectionState';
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
  ModelDetail,
  ModelParameterValue,
  createCustomPreset,
  fetchCustomPresets,
  fetchModelCatalog,
  fetchModelDetail,
  randomizeOnBackend,
  removeCustomPreset,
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
  const [sculptSelection, setSculptSelection] = useState<SculptModelSelectionState>(() =>
    createInitialSculptSelectionState(DEFAULT_SCULPT_MODEL_ID)
  );
  const [developerState, setDeveloperState] = useState<DeveloperWorkspaceState>(() =>
    createInitialDeveloperState()
  );
  const [modelDetailsById, setModelDetailsById] = useState<Record<string, ModelDetail>>({});
  const [dockOpen, setDockOpen] = useState(true);
  const [exportOpen, setExportOpen] = useState(false);
  const [cameraView, setCameraView] = useState<CameraViewId>('threeQuarter');
  const [cameraTrigger, setCameraTrigger] = useState(0);

  const activeModelId = sculptSelection.selectedModelId;
  const activeSculpt = getActiveSculptCustomization(sculptSelection);
  const modelDetail = modelDetailsById[activeModelId] ?? null;

  const {
    face,
    body,
    extraValues,
    history,
    sculptMode,
    activeCategory,
    appearance,
    resolution,
    customPresets,
    meshStats,
  } = activeSculpt;

  // Load model catalog from backend (ANAT-201) without blocking initial human sculpt
  useEffect(() => {
    let active = true;
    fetchModelCatalog()
      .then((catalog) => {
        if (!active) return;
        setCatalogState({
          models: catalog.models,
          errors: catalog.errors,
          loaded: true,
        });
      })
      .catch(() => {
        // Keep unloaded catalog state so default human workflow remains resilient
      });
    return () => {
      active = false;
    };
  }, []);

  // Load model detail and presets for the selected Sculpt model (cached per modelId)
  const loadedPresetsRef = useRef<Record<string, boolean>>({});
  useEffect(() => {
    const targetModelId = activeModelId;
    if (modelDetailsById[targetModelId] && loadedPresetsRef.current[targetModelId]) {
      return;
    }
    let active = true;
    const needsDetail = !modelDetailsById[targetModelId];
    const needsPresets = !loadedPresetsRef.current[targetModelId];
    Promise.allSettled([
      needsDetail ? fetchModelDetail(targetModelId) : Promise.resolve(modelDetailsById[targetModelId]),
      needsPresets ? fetchCustomPresets(targetModelId) : Promise.resolve(null),
    ]).then(([detailRes, presetsRes]) => {
      if (!active) return;
      if (detailRes.status === 'fulfilled' && needsDetail) {
        const detail = detailRes.value;
        setModelDetailsById((prev) =>
          prev[targetModelId] ? prev : { ...prev, [targetModelId]: detail }
        );
        const defaults = extractExtraDefaults(detail);
        setSculptSelection((prev) =>
          updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
            const merged = mergeMissingExtraDefaults(curr.extraValues, defaults);
            return merged === curr.extraValues ? curr : { ...curr, extraValues: merged };
          })
        );
      } else if (detailRes.status === 'rejected' && needsDetail) {
        const message =
          detailRes.reason instanceof Error
            ? detailRes.reason.message
            : `Unable to load model '${targetModelId}'.`;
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
    return () => {
      active = false;
    };
  }, [activeModelId, modelDetailsById]);

  // Coalesce continuous slider drags into a single undo snapshot scoped to active model
  const dragSnapshotTimer = useRef<number | null>(null);
  const charRef = useRef<{ modelId: string } & SculptHistorySnapshot>({
    modelId: activeModelId,
    face,
    body,
    extra: extraValues,
  });
  const activeModelIdRef = useRef(activeModelId);
  activeModelIdRef.current = activeModelId;
  charRef.current = { modelId: activeModelId, face, body, extra: extraValues };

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

  // Independent workspace model selection handlers (wired for ANAT-203/204/207)
  const handleSelectSculptModel = useCallback(
    (nextModelId: string) => {
      clearDragSnapshotTimer();
      setSculptSelection((prev) => selectSculptModel(prev, nextModelId, catalogState));
    },
    [catalogState, clearDragSnapshotTimer]
  );

  const handleSelectDeveloperModel = useCallback(
    (nextModelId: string | null) => {
      setDeveloperState((prev) => selectDeveloperModel(prev, nextModelId, catalogState));
    },
    [catalogState]
  );

  // Prevent unused-local noise until ANAT-203/204 attach selector UI
  void handleSelectSculptModel;
  void handleSelectDeveloperModel;

  const handleChangeFaceParam = useCallback(
    (key: keyof FaceParams, value: number) => {
      const targetModelId = activeModelIdRef.current;
      scheduleDragSnapshot();
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) => ({
          ...curr,
          face: { ...curr.face, [key]: value },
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
        }))
      );
    },
    [scheduleDragSnapshot]
  );

  const handleCommitCharacter = useCallback(
    (next: CharacterParams, extra?: Record<string, ModelParameterValue>) => {
      clearDragSnapshotTimer();
      const targetModelId = activeModelIdRef.current;
      const snapshot: SculptHistorySnapshot = {
        face: charRef.current.face,
        body: charRef.current.body,
        extra: charRef.current.extra,
      };
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
          const withHistory = pushSculptHistory(curr, snapshot);
          return {
            ...withHistory,
            face: next.face,
            body: next.body,
            extraValues: extra ?? withHistory.extraValues,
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
      const detail = modelDetailsById[targetModelId] ?? null;
      const snapshot: SculptHistorySnapshot = {
        face: charRef.current.face,
        body: charRef.current.body,
        extra: charRef.current.extra,
      };
      setSculptSelection((prev) =>
        updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
          const withHistory = pushSculptHistory(curr, snapshot);
          if (detail) {
            const defs = detail.parameters.filter((p) => p.category === cat);
            const nextFace = { ...withHistory.face };
            const nextBody = { ...withHistory.body };
            const nextExtra = { ...withHistory.extraValues };
            for (const d of defs) {
              if (d.id in DEFAULT_FACE_PARAMS && typeof d.default === 'number') {
                nextFace[d.id as keyof FaceParams] = d.default;
              } else if (d.id in DEFAULT_BODY_PARAMS && typeof d.default === 'number') {
                nextBody[d.id as keyof BodyParams] = d.default;
              } else {
                nextExtra[d.id] = d.default;
              }
            }
            return {
              ...withHistory,
              face: nextFace,
              body: nextBody,
              extraValues: nextExtra,
            };
          }
          if (cat in FACE_SLIDERS) {
            const defs = FACE_SLIDERS[cat as keyof typeof FACE_SLIDERS];
            const nextFace = { ...withHistory.face };
            for (const d of defs) {
              nextFace[d.key] = DEFAULT_FACE_PARAMS[d.key];
            }
            return { ...withHistory, face: nextFace };
          }
          if (cat in BODY_SLIDERS) {
            const defs = BODY_SLIDERS[cat as keyof typeof BODY_SLIDERS];
            const nextBody = { ...withHistory.body };
            for (const d of defs) {
              nextBody[d.key] = DEFAULT_BODY_PARAMS[d.key];
            }
            return { ...withHistory, body: nextBody };
          }
          return withHistory;
        })
      );
    },
    [clearDragSnapshotTimer, modelDetailsById]
  );

  const handleResetAll = useCallback(() => {
    clearDragSnapshotTimer();
    const targetModelId = activeModelIdRef.current;
    const detail = modelDetailsById[targetModelId] ?? null;
    const snapshot: SculptHistorySnapshot = {
      face: charRef.current.face,
      body: charRef.current.body,
      extra: charRef.current.extra,
    };
    setSculptSelection((prev) =>
      updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
        const withHistory = pushSculptHistory(curr, snapshot);
        return {
          ...withHistory,
          face: { ...DEFAULT_FACE_PARAMS },
          body: { ...DEFAULT_BODY_PARAMS },
          extraValues: detail ? extractExtraDefaults(detail) : {},
        };
      })
    );
  }, [clearDragSnapshotTimer, modelDetailsById]);

  const handleRandomize = useCallback(() => {
    const targetModelId = activeModelIdRef.current;
    const detail = modelDetailsById[targetModelId] ?? null;
    void randomizeOnBackend(undefined, targetModelId)
      .then((next) => {
        setSculptSelection((prev) =>
          updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
            const withHistory = pushSculptHistory(curr, {
              face: curr.face,
              body: curr.body,
              extra: curr.extraValues,
            });
            let nextExtra = withHistory.extraValues;
            if (next.values && detail) {
              nextExtra = {};
              for (const pdef of detail.parameters) {
                if (!(pdef.id in DEFAULT_FACE_PARAMS) && !(pdef.id in DEFAULT_BODY_PARAMS)) {
                  nextExtra[pdef.id] =
                    pdef.id in next.values ? next.values[pdef.id] : pdef.default;
                }
              }
            }
            return {
              ...withHistory,
              face: next.face,
              body: next.body,
              extraValues: nextExtra,
            };
          })
        );
      })
      .catch(() => {
        // Ignore transient randomization failure
      });
  }, [modelDetailsById]);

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
    setSculptSelection((prev) =>
      updateSculptCustomizationForModel(prev, targetModelId, (curr) => {
        if (mode === 'face') {
          return {
            ...curr,
            sculptMode: mode,
            activeCategory: 'identity',
            appearance: curr.appearance.showBody
              ? { ...curr.appearance, showBody: false }
              : curr.appearance,
          };
        }
        if (mode === 'body') {
          return {
            ...curr,
            sculptMode: mode,
            activeCategory: 'build',
            appearance: !curr.appearance.showBody
              ? { ...curr.appearance, showBody: true }
              : curr.appearance,
          };
        }
        return {
          ...curr,
          sculptMode: mode,
          activeCategory: 'surface',
        };
      })
    );
  }, []);

  const handleStatsChange = useCallback((stats: MeshStats) => {
    const targetModelId = activeModelIdRef.current;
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

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-[#141518] text-[#eceef2]">
      {/* Shared Full-Viewport 3D Studio Canvas */}
      <div className="fixed inset-0 z-0">
        <Viewport3D
          modelId={activeModelId}
          face={face}
          body={body}
          extraValues={extraValues}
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
            sculptMode={sculptMode}
            onSelectMode={handleSelectMode}
            activeCategory={activeCategory}
            onSelectCategory={handleSelectCategory}
            face={face}
            body={body}
            extraValues={extraValues}
            onChangeFaceParam={handleChangeFaceParam}
            onChangeBodyParam={handleChangeBodyParam}
            onChangeExtraParam={handleChangeExtraParam}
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
            onUpdateState={setDeveloperState}
          />
        }
      />
    </div>
  );
}
