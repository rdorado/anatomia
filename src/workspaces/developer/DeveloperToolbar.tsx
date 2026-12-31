import {
  Box,
  CircleDot,
  EyeOff,
  FolderGit2,
  GitBranch,
  Layers,
  MousePointer2,
  Move,
  Sliders,
  Upload,
} from 'lucide-react';
import type { ComponentType } from 'react';
import {
  DEFAULT_DEVELOPER_VISUALIZATION_MODE,
  DEVELOPER_VISUALIZATION_MODES,
  normalizeDeveloperVisualizationMode,
  type DeveloperVisualizationMode,
} from './developerTopology';
import {
  DEFAULT_GEOMETRY_ELEMENT_KIND,
  type GeometryElementKind,
} from './geometrySelection';

interface SelectionToolItem {
  id: string;
  kind: GeometryElementKind;
  label: string;
  icon: ComponentType<{ className?: string }>;
  enabledTitle: string;
}

const SELECTION_TOOLS: readonly SelectionToolItem[] = [
  {
    id: 'select-vertex',
    kind: 'vertex',
    label: 'Vertices',
    icon: MousePointer2,
    enabledTitle: 'Pick canonical source vertices (v:<index>) on the active imported OBJ preview',
  },
  {
    id: 'select-edge',
    kind: 'edge',
    label: 'Edges',
    icon: GitBranch,
    enabledTitle: 'Pick canonical source polygon edges (e:<index>) on the active imported OBJ preview',
  },
  {
    id: 'select-face',
    kind: 'face',
    label: 'Faces',
    icon: Box,
    enabledTitle: 'Pick canonical source polygon faces (f:<index>) on the active imported OBJ preview',
  },
] as const;

interface PlannedToolItem {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
}

const PLANNED_TOOLS: readonly PlannedToolItem[] = [
  { id: 'regions', label: 'Regions', icon: Layers },
  { id: 'parameters', label: 'Parameters', icon: Sliders },
  { id: 'deformers', label: 'Deformers', icon: Move },
] as const;

export interface DeveloperToolbarProps {
  visualizationMode?: DeveloperVisualizationMode;
  showVertices?: boolean;
  importMeshEnabled?: boolean;
  importMeshTitle?: string;
  onImportMeshClick?: () => void;
  bindingsEnabled?: boolean;
  bindingsActive?: boolean;
  bindingsTitle?: string;
  onBindingsClick?: () => void;
  selectionToolsEnabled?: boolean;
  selectionToolsDisabledReason?: string;
  activeSelectionKind?: GeometryElementKind;
  onSelectGeometryElementKind?: (kind: GeometryElementKind) => void;
  onChangeVisualizationMode?: (mode: DeveloperVisualizationMode) => void;
  onToggleShowVertices?: () => void;
}

export default function DeveloperToolbar({
  visualizationMode = DEFAULT_DEVELOPER_VISUALIZATION_MODE,
  showVertices = true,
  importMeshEnabled = false,
  importMeshTitle = 'Select or create an editable user-defined draft to import a Wavefront OBJ mesh.',
  onImportMeshClick,
  bindingsEnabled = false,
  bindingsActive = false,
  bindingsTitle = 'Select a model or editable draft to open Geometry Bindings.',
  onBindingsClick,
  selectionToolsEnabled = false,
  selectionToolsDisabledReason = 'Switch to Preview Imported Mesh in Mesh Assets to pick source vertices, edges, or faces.',
  activeSelectionKind = DEFAULT_GEOMETRY_ELEMENT_KIND,
  onSelectGeometryElementKind,
  onChangeVisualizationMode,
  onToggleShowVertices,
}: DeveloperToolbarProps) {
  const verticesActiveInMode = visualizationMode === 'wireframe-vertices' && showVertices;

  return (
    <div
      role="toolbar"
      aria-label="Developer Mode tools"
      className="pointer-events-auto flex flex-wrap items-center justify-between gap-3 border-y border-white/10 bg-[#191b1f]/95 px-6 py-2.5"
    >
      <div className="flex flex-wrap items-center gap-4 shrink-0">
        <div className="flex items-center gap-3 shrink-0">
          <h1 className="font-display text-sm font-semibold tracking-tight text-[#eceef2]">
            Developer Mode
          </h1>
          <span className="hidden lg:inline text-[11px] font-medium text-[#8c93a0]">
            Workspace shell · Mesh editing tools not implemented yet
          </span>
        </div>

        <div
          role="group"
          aria-label="Topology visualization"
          className="flex items-center gap-2 border-l border-white/10 pl-4"
        >
          <label
            htmlFor="developer-visualization-mode"
            className="text-[11px] font-medium text-[#949aa6] whitespace-nowrap"
          >
            Display
          </label>
          <select
            id="developer-visualization-mode"
            aria-label="Topology visualization mode"
            data-visualization-control="true"
            value={visualizationMode}
            onChange={(e) =>
              onChangeVisualizationMode?.(normalizeDeveloperVisualizationMode(e.target.value))
            }
            className="rounded-md border border-white/15 bg-[#121418] px-2.5 py-1 text-[11px] font-medium text-[#eceef2] focus:border-[#d98a5c] focus:outline-none cursor-pointer"
          >
            {DEVELOPER_VISUALIZATION_MODES.map((opt) => (
              <option key={opt.id} value={opt.id} className="bg-[#121418] text-[#eceef2]">
                {opt.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            data-visualization-control="true"
            aria-pressed={showVertices}
            aria-label={showVertices ? 'Hide vertices' : 'Show vertices'}
            onClick={() => onToggleShowVertices?.()}
            title={
              visualizationMode === 'wireframe-vertices'
                ? showVertices
                  ? 'Hide mesh vertex points (recommended for dense meshes)'
                  : 'Show mesh vertex points'
                : 'Vertex point visibility (applies in Wireframe + Vertices mode)'
            }
            className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
              verticesActiveInMode
                ? 'border-[#d98a5c]/50 bg-[#d98a5c]/15 text-[#f4cab0] hover:bg-[#d98a5c]/25'
                : showVertices
                  ? 'border-white/12 bg-white/[0.04] text-[#cfd4de] hover:bg-white/[0.08]'
                  : 'border-white/10 bg-white/[0.02] text-[#8c93a0] hover:text-[#cfd4de]'
            }`}
          >
            {showVertices ? (
              <CircleDot className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <EyeOff className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="whitespace-nowrap">
              {showVertices ? 'Hide Vertices' : 'Show Vertices'}
            </span>
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          data-toolbar-import-mesh="true"
          disabled={!importMeshEnabled}
          aria-disabled={!importMeshEnabled}
          onClick={() => {
            if (importMeshEnabled) {
              onImportMeshClick?.();
            }
          }}
          title={importMeshTitle}
          className={
            importMeshEnabled
              ? 'flex items-center gap-1.5 rounded-md border border-[#d98a5c]/45 bg-[#d98a5c]/15 px-2.5 py-1.5 text-[11px] font-medium text-[#f4cab0] hover:bg-[#d98a5c]/25 hover:text-[#eceef2] transition-colors cursor-pointer'
              : 'flex items-center gap-1.5 rounded-md border border-white/5 bg-white/[0.03] px-2.5 py-1.5 text-[11px] font-medium text-[#6f7682] cursor-not-allowed'
          }
        >
          <Upload className={`h-3.5 w-3.5 ${importMeshEnabled ? '' : 'opacity-60'}`} />
          <span>Import Mesh</span>
        </button>

        {SELECTION_TOOLS.map((tool) => {
          const Icon = tool.icon;
          const isSelected = selectionToolsEnabled && activeSelectionKind === tool.kind;
          return (
            <button
              key={tool.id}
              type="button"
              data-selection-tool={tool.kind}
              disabled={!selectionToolsEnabled}
              aria-disabled={!selectionToolsEnabled}
              aria-pressed={isSelected}
              onClick={() => {
                if (selectionToolsEnabled) {
                  onSelectGeometryElementKind?.(tool.kind);
                }
              }}
              title={selectionToolsEnabled ? tool.enabledTitle : selectionToolsDisabledReason}
              className={
                !selectionToolsEnabled
                  ? 'flex items-center gap-1.5 rounded-md border border-white/5 bg-white/[0.03] px-2.5 py-1.5 text-[11px] font-medium text-[#6f7682] cursor-not-allowed'
                  : isSelected
                    ? 'flex items-center gap-1.5 rounded-md border border-sky-400/60 bg-sky-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-sky-100 hover:bg-sky-500/28 transition-colors cursor-pointer'
                    : 'flex items-center gap-1.5 rounded-md border border-white/12 bg-white/[0.05] px-2.5 py-1.5 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.1] hover:text-[#eceef2] transition-colors cursor-pointer'
              }
            >
              <Icon className={`h-3.5 w-3.5 ${selectionToolsEnabled ? '' : 'opacity-60'}`} />
              <span>{tool.label}</span>
            </button>
          );
        })}

        <button
          type="button"
          data-toolbar-bindings="true"
          disabled={!bindingsEnabled}
          aria-disabled={!bindingsEnabled}
          aria-pressed={bindingsEnabled && bindingsActive}
          onClick={() => {
            if (bindingsEnabled) {
              onBindingsClick?.();
            }
          }}
          title={bindingsTitle}
          className={
            !bindingsEnabled
              ? 'flex items-center gap-1.5 rounded-md border border-white/5 bg-white/[0.03] px-2.5 py-1.5 text-[11px] font-medium text-[#6f7682] cursor-not-allowed'
              : bindingsActive
                ? 'flex items-center gap-1.5 rounded-md border border-[#d98a5c]/60 bg-[#d98a5c]/22 px-2.5 py-1.5 text-[11px] font-semibold text-[#f5d5c0] hover:bg-[#d98a5c]/30 transition-colors cursor-pointer'
                : 'flex items-center gap-1.5 rounded-md border border-white/12 bg-white/[0.05] px-2.5 py-1.5 text-[11px] font-medium text-[#cfd4de] hover:bg-white/[0.1] hover:text-[#eceef2] transition-colors cursor-pointer'
          }
        >
          <FolderGit2 className={`h-3.5 w-3.5 ${bindingsEnabled ? '' : 'opacity-60'}`} />
          <span>Bindings</span>
        </button>

        {PLANNED_TOOLS.map((tool) => {
          const Icon = tool.icon;
          return (
            <button
              key={tool.id}
              type="button"
              data-planned-tool="true"
              disabled
              aria-disabled="true"
              title={`${tool.label} — planned for a future milestone`}
              className="flex items-center gap-1.5 rounded-md border border-white/5 bg-white/[0.03] px-2.5 py-1.5 text-[11px] font-medium text-[#6f7682] cursor-not-allowed"
            >
              <Icon className="h-3.5 w-3.5 opacity-60" />
              <span>{tool.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
