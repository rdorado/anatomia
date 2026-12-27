/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import Viewport3D, { MeshStats } from './components/Viewport3D';
import ControlDock from './components/ControlDock';
import ExportModal from './components/ExportModal';
import {
  BODY_SLIDERS,
  BodyParams,
  CameraViewId,
  CharacterParams,
  CharacterPreset,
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
  createCustomPreset,
  fetchCustomPresets,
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
  const [face, setFace] = useState<FaceParams>(() => ({ ...DEFAULT_FACE_PARAMS }));
  const [body, setBody] = useState<BodyParams>(() => ({ ...DEFAULT_BODY_PARAMS }));
  const [history, setHistory] = useState<CharacterParams[]>([]);
  const [sculptMode, setSculptMode] = useState<SculptMode>('face');
  const [activeCategory, setActiveCategory] = useState<ControlCategory>('identity');
  const [dockOpen, setDockOpen] = useState(true);
  const [exportOpen, setExportOpen] = useState(false);
  const [cameraView, setCameraView] = useState<CameraViewId>('threeQuarter');
  const [cameraTrigger, setCameraTrigger] = useState(0);
  const [resolution, setResolution] = useState<MeshResolution>('medium');
  const [meshStats, setMeshStats] = useState<MeshStats | null>(null);
  const [customPresets, setCustomPresets] = useState<CharacterPreset[]>([]);

  useEffect(() => {
    let active = true;
    fetchCustomPresets()
      .then((presets) => {
        if (active) setCustomPresets(presets);
      })
      .catch(() => {
        // Keep empty list if backend isn't ready yet
      });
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
  const charRef = useRef<CharacterParams>({ face, body });
  charRef.current = { face, body };

  const pushHistory = useCallback((snapshot: CharacterParams) => {
    setHistory((prev) => [
      ...prev.slice(-24),
      { face: { ...snapshot.face }, body: { ...snapshot.body } },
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

  const handleCommitCharacter = useCallback(
    (next: CharacterParams) => {
      if (dragSnapshotTimer.current !== null) {
        window.clearTimeout(dragSnapshotTimer.current);
        dragSnapshotTimer.current = null;
      }
      pushHistory(charRef.current);
      setFace(next.face);
      setBody(next.body);
    },
    [pushHistory]
  );

  const handleResetCategory = useCallback(
    (cat: Exclude<ControlCategory, 'surface'>) => {
      pushHistory(charRef.current);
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
    [pushHistory]
  );

  const handleResetAll = useCallback(() => {
    pushHistory(charRef.current);
    setFace({ ...DEFAULT_FACE_PARAMS });
    setBody({ ...DEFAULT_BODY_PARAMS });
  }, [pushHistory]);

  const handleRandomize = useCallback(() => {
    void randomizeOnBackend()
      .then((next) => {
        pushHistory(charRef.current);
        setFace(next.face);
        setBody(next.body);
      })
      .catch(() => {
        // Ignore transient randomization failure
      });
  }, [pushHistory]);

  const handleUndo = useCallback(() => {
    setHistory((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setFace(last.face);
      setBody(last.body);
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

  const handleSavePreset = useCallback((name: string) => {
    void createCustomPreset(name, charRef.current.face, charRef.current.body)
      .then((created) => {
        setCustomPresets((prev) => [...prev, created]);
      })
      .catch(() => {
        // Ignore failed preset write
      });
  }, []);

  const handleDeletePreset = useCallback((id: string) => {
    void removeCustomPreset(id)
      .then(() => {
        setCustomPresets((prev) => prev.filter((p) => p.id !== id));
      })
      .catch(() => {
        // Ignore failed preset delete
      });
  }, []);

  // Studio keyboard shortcuts
  useEffect(() => {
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
  }, [exportOpen, handleSelectCamera, handleUndo]);

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-[#141518] text-[#eceef2]">
      {/* Full-Viewport 3D Studio Canvas */}
      <div className="fixed inset-0 z-0">
        <Viewport3D
          face={face}
          body={body}
          appearance={appearance}
          resolution={resolution}
          cameraView={cameraView}
          cameraTrigger={cameraTrigger}
          dockOpen={dockOpen}
          onStatsChange={setMeshStats}
        />
      </div>

      {/* Top Navigation Bar (Strict 3-zone contract: Wordmark | Camera Links | Export Action) */}
      <header className="pointer-events-none fixed inset-x-0 top-0 z-20 flex items-center justify-between gap-8 px-6 py-4">
        <div className="pointer-events-auto font-display text-base font-semibold tracking-tight text-[#eceef2] whitespace-nowrap shrink-0">
          Anatomia
        </div>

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

        <button
          type="button"
          onClick={() => setExportOpen(true)}
          className="pointer-events-auto flex items-center gap-2 rounded-lg bg-[#d98a5c] px-4 py-2 text-xs font-semibold text-[#141518] hover:bg-[#e59a6e] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Download className="h-3.5 w-3.5" />
          <span>Export OBJ</span>
        </button>
      </header>

      {/* Collapsible Bottom Sculpting Dock */}
      <ControlDock
        open={dockOpen}
        onToggleOpen={() => setDockOpen((o) => !o)}
        sculptMode={sculptMode}
        onSelectMode={handleSelectMode}
        activeCategory={activeCategory}
        onSelectCategory={setActiveCategory}
        face={face}
        body={body}
        onChangeFaceParam={handleChangeFaceParam}
        onChangeBodyParam={handleChangeBodyParam}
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

      {/* Export OBJ Dialog */}
      <ExportModal
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        face={face}
        body={body}
        defaultResolution={resolution}
        defaultIncludeBody={appearance.showBody}
        defaultIncludeEars={appearance.showEars}
        defaultIncludeEyes={appearance.showEyes}
        defaultIncludeBrows={appearance.showBrows}
        defaultIncludeLashes={appearance.showLashes}
      />
    </div>
  );
}
