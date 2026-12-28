import { Box, FolderGit2, GitBranch, Layers, Move, MousePointer2, Sliders, Upload } from 'lucide-react';
import type { ComponentType } from 'react';

interface PlannedToolItem {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string }>;
}

const PLANNED_TOOLS: readonly PlannedToolItem[] = [
  { id: 'import', label: 'Import Mesh', icon: Upload },
  { id: 'select-vertex', label: 'Vertices', icon: MousePointer2 },
  { id: 'select-edge', label: 'Edges', icon: GitBranch },
  { id: 'select-face', label: 'Faces', icon: Box },
  { id: 'regions', label: 'Regions', icon: Layers },
  { id: 'bindings', label: 'Bindings', icon: FolderGit2 },
  { id: 'parameters', label: 'Parameters', icon: Sliders },
  { id: 'deformers', label: 'Deformers', icon: Move },
] as const;

export default function DeveloperToolbar() {
  return (
    <div
      role="toolbar"
      aria-label="Developer Mode tools (planned)"
      className="pointer-events-auto flex flex-wrap items-center justify-between gap-4 border-y border-white/10 bg-[#191b1f]/90 px-6 py-2.5 backdrop-blur-md"
    >
      <div className="flex items-center gap-3 shrink-0">
        <h1 className="font-display text-sm font-semibold tracking-tight text-[#eceef2]">
          Developer Mode
        </h1>
        <span className="text-[11px] font-medium text-[#8c93a0]">
          Workspace shell · Tools not implemented yet
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {PLANNED_TOOLS.map((tool) => {
          const Icon = tool.icon;
          return (
            <button
              key={tool.id}
              type="button"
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
