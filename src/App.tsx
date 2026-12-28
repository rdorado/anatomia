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
  BODY_SLIDERS,
  BodyParams,
  CameraViewId,
  CharacterParams,
  ControlCategory,
  DEFAULT_BODY_PARAMS,
  DEFAULT_FACE_PARAMS,
  FACE_SLIDERS,
  FaceParams,
  HAIR_COLORS,
  IRIS_COLORS,
  LIP_COLORS,
  MaterialAppearance,
  MeshResolution,
  SKIN_TONES,
  SculptMode,
} from './types/faceParams';
import {
  ModelDetail,
  ModelParameterValue,
  ModelPresetDTO,
  createCustomPreset,
  fetchCustomPresets,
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

interface HistorySnapshot extends CharacterParams {
  extra: Record<string, ModelParameterValue>;
}

export default function App() {
  const [activeWorkspace, setActiveWorkspace] = useState<WorkspaceId>(DEFAULT_WORKSPACE);
  const [developerState, setDeveloperState] = useState<DeveloperWorkspaceState>(() =>
    createInitialDeveloperState()
  );
  const [modelDetail, setModelDetail] = useState<ModelDetail | null>(null);
  const [face, setFace] = useState<FaceParams>(() => ({ ...DEFAULT_FACE_PARAMS }));
  const [body, setBody] = useState<BodyParams>(() => ({ ...DEFAULT_BODY_PARAMS }));
  const [extraValues, setExtraValues] = useState<Record<string, ModelParameterValue>>({});
  const [history, setHistory] = useState<HistorySnapshot[]>([]);
  const [sculptMode, setSculptMode] = useState<SculptMode>('face');
  const [activeCategory, setActiveCategory] = useState<ControlCategory>('identity');
  const [dockOpen, setDockOpen] = useState(true);
  const [exportOpen, setExportOpen] = useState(false);
  const [cameraView, setCameraView] = useState<CameraViewId>('threeQuarter');
  const [cameraTrigger, setCameraTrigger] = useState(0);
  const [resolution, setResolution] = useState<MeshResolution>('medium');
  const [meshStats, setMeshStats] = useState<MeshStats | null>(null);
  const [customPresets, setCustomPresets] = useState<ModelPresetDTO[]>([]);

  useEffect(() => {
    let active = true;
    Promise.allSettled([fetchModelDetail('human'), fetchCustomPresets('human')]).then(
      ([detailRes, presetsRes]) => {
        if (!active) return;
        if (detailRes.status === 'fulfilled') {
          const detail = detailRes.value;
          setModelDetail(detail);
          const nextExtra: Record<string, ModelParameterValue> = {};
          for (const pdef of detail.parameters) {
            if (!(pdef.id in DEFAULT_FACE_PARAMS) && !(pdef.id in DEFAULT_BODY_PARAMS)) {
              nextExtra[pdef.id] = pdef.default;
            }
          }
          setExtraValues(nextExtra);
        }
        if (presetsRes.status === 'fulfilled') {
          setCustomPresets(presetsRes.value);
        }
      }
    );
    return () => {
      active = false;
    };
  }, []);

  const [appearance, setAppearance] = useState<MaterialAppearance>({
    finish: 'clay',
    skinTone: SKIN_TONES[1].hex,
    irisColor: IRIS_COLORS[0].hex,
    hairColor: HAIR_COLORS[1].hex,
    lipColor: LIP_COLORS[0].hex,
    lipIntensity: 0.72,
    wireframe: false,
    showEyes: true,
    showEars: true,
    showBrows: true,
    showLashes: true,
    showBody: false,
  });

  // Coalesce continuous slider drags into a single undo snapshot
  const dragSnapshotTimer = useRef<number | null>(null);
  const charRef = useRef<HistorySnapshot>({ face, body, extra: extraValues });
  charRef.current = { face, body, extra: extraValues };

  const pushHistory = useCallback((snapshot: HistorySnapshot) => {
    setHistory((prev) => [
      ...prev.slice(-24),
      {
        face: { ...snapshot.face },
        body: { ...snapshot.body },
        extra: { ...snapshot.extra },
      },
    ]);
  }, []);

  const scheduleDragSnapshot = useCallback(() => {
    if (dragSnapshotTimer.current === null) {
      pushHistory(charRef.current);
    } else {
      window.clearTimeout(dragSnapshotTimer.current);
    }
    dragSnapshotTimer.current = window.setTimeout(() => {
      dragSnapshotTimer.current = null;
    }, 450);
  }, [pushHistory]);

  const handleChangeFaceParam = useCallback(
    (key: keyof FaceParams, value: number) => {
      scheduleDragSnapshot();
      setFace((prev) => ({ ...prev, [key]: value }));
    },
    [scheduleDragSnapshot]
  );

  const handleChangeBodyParam = useCallback(
    (key: keyof BodyParams, value: number) => {
      scheduleDragSnapshot();
      setBody((prev) => ({ ...prev, [key]: value }));
    },
    [scheduleDragSnapshot]
  );

  const handleChangeExtraParam = useCallback(
    (id: string, value: ModelParameterValue) => {
      scheduleDragSnapshot();
      setExtraValues((prev) => ({ ...prev, [id]: value }));
    },
    [scheduleDragSnapshot]
  );

  const handleCommitCharacter = useCallback(
    (next: CharacterParams, extra?: Record<string, ModelParameterValue>) => {
      if (dragSnapshotTimer.current !== null) {
        window.clearTimeout(dragSnapshotTimer.current);
        dragSnapshotTimer.current = null;
      }
      pushHistory(charRef.current);
      setFace(next.face);
      setBody(next.body);
      if (extra) {
        setExtraValues(extra);
      }
    },
    [pushHistory]
  );

  const handleResetCategory = useCallback(
    (cat: string) => {
      pushHistory(charRef.current);
      if (modelDetail) {
        const defs = modelDetail.parameters.filter((p) => p.category === cat);
        setFace((prev) => {
          const next = { ...prev };
          for (const d of defs) {
            if (d.id in DEFAULT_FACE_PARAMS && typeof d.default === 'number') {
              next[d.id as keyof FaceParams] = d.default;
            }
          }
          return next;
        });
        setBody((prev) => {
          const next = { ...prev };
          for (const d of defs) {
            if (d.id in DEFAULT_BODY_PARAMS && typeof d.default === 'number') {
              next[d.id as keyof BodyParams] = d.default;
            }
          }
          return next;
        });
        setExtraValues((prev) => {
          const next = { ...prev };
          for (const d of defs) {
            if (!(d.id in DEFAULT_FACE_PARAMS) && !(d.id in DEFAULT_BODY_PARAMS)) {
              next[d.id] = d.default;
            }
          }
          return next;
        });
        return;
      }
      if (cat in FACE_SLIDERS) {
        const defs = FACE_SLIDERS[cat as keyof typeof FACE_SLIDERS];
        setFace((prev) => {
          const next = { ...prev };
          for (const d of defs) {
            next[d.key] = DEFAULT_FACE_PARAMS[d.key];
          }
          return next;
        });
      } else if (cat in BODY_SLIDERS) {
        const defs = BODY_SLIDERS[cat as keyof typeof BODY_SLIDERS];
        setBody((prev) => {
          const next = { ...prev };
          for (const d of defs) {
            next[d.key] = DEFAULT_BODY_PARAMS[d.key];
          }
          return next;
        });
      }
    },
    [modelDetail, pushHistory]
  );

  const handleResetAll = useCallback(() => {
    pushHistory(charRef.current);
    setFace({ ...DEFAULT_FACE_PARAMS });
    setBody({ ...DEFAULT_BODY_PARAMS });
    if (modelDetail) {
      const nextExtra: Record<string, ModelParameterValue> = {};
      for (const pdef of modelDetail.parameters) {
        if (!(pdef.id in DEFAULT_FACE_PARAMS) && !(pdef.id in DEFAULT_BODY_PARAMS)) {
          nextExtra[pdef.id] = pdef.default;
        }
      }
      setExtraValues(nextExtra);
    } else {
      setExtraValues({});
    }
  }, [modelDetail, pushHistory]);

  const handleRandomize = useCallback(() => {
    const modelId = modelDetail?.modelId || 'human';
    void randomizeOnBackend(undefined, modelId)
      .then((next) => {
        pushHistory(charRef.current);
        setFace(next.face);
        setBody(next.body);
        if (next.values && modelDetail) {
          const nextExtra: Record<string, ModelParameterValue> = {};
          for (const pdef of modelDetail.parameters) {
            if (!(pdef.id in DEFAULT_FACE_PARAMS) && !(pdef.id in DEFAULT_BODY_PARAMS)) {
              nextExtra[pdef.id] =
                pdef.id in next.values ? next.values[pdef.id] : pdef.default;
            }
          }
          setExtraValues(nextExtra);
        }
      })
      .catch(() => {
        // Ignore transient randomization failure
      });
  }, [modelDetail, pushHistory]);

  const handleUndo = useCallback(() => {
    setHistory((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setFace(last.face);
      setBody(last.body);
      setExtraValues(last.extra);
      return prev.slice(0, -1);
    });
  }, []);

  const handleChangeAppearance = useCallback((patch: Partial<MaterialAppearance>) => {
    setAppearance((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleSelectMode = useCallback((mode: SculptMode) => {
    setSculptMode(mode);
    if (mode === 'face') {
      setActiveCategory('identity');
      setAppearance((prev) => (prev.showBody ? { ...prev, showBody: false } : prev));
    } else if (mode === 'body') {
      setActiveCategory('build');
      setAppearance((prev) => (!prev.showBody ? { ...prev, showBody: true } : prev));
    } else {
      setActiveCategory('surface');
    }
  }, []);

  const handleSelectCamera = useCallback((view: CameraViewId) => {
    setCameraView(view);
    setCameraTrigger((n) => n + 1);
  }, []);

  const handleSavePreset = useCallback(
    (name: string) => {
      const modelId = modelDetail?.modelId || 'human';
      void createCustomPreset(
        name,
        charRef.current.face,
        charRef.current.body,
        charRef.current.extra,
        modelId
      )
        .then((created) => {
          setCustomPresets((prev) => [...prev, created]);
        })
        .catch(() => {
          // Ignore failed preset write
        });
    },
    [modelDetail]
  );

  const handleDeletePreset = useCallback(
    (id: string) => {
      const modelId = modelDetail?.modelId || 'human';
      void removeCustomPreset(id, modelId)
        .then(() => {
          setCustomPresets((prev) => prev.filter((p) => p.id !== id));
        })
        .catch(() => {
          // Ignore failed preset delete
        });
    },
    [modelDetail]
  );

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
        handleUndo();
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
  }, [activeWorkspace, exportOpen, handleSelectCamera, handleUndo]);

  const viewportConfig = getViewportConfigForWorkspace(activeWorkspace);
  const isSculptWorkspace = activeWorkspace === 'sculpt';

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-[#141518] text-[#eceef2]">
      {/* Shared Full-Viewport 3D Studio Canvas */}
      <div className="fixed inset-0 z-0">
        <Viewport3D
          modelId={modelDetail?.modelId || 'human'}
          face={face}
          body={body}
          extraValues={extraValues}
          appearance={appearance}
          resolution={resolution}
          cameraView={cameraView}
          cameraTrigger={cameraTrigger}
          dockOpen={dockOpen}
          viewportConfig={viewportConfig}
          onStatsChange={setMeshStats}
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
            onSelectCategory={setActiveCategory}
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
            onChangeResolution={setResolution}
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
