import type { ReactNode } from 'react';
import { WORKSPACE_ITEMS, type WorkspaceId } from './WorkspaceTypes';

interface WorkspaceSelectorProps {
  activeWorkspace: WorkspaceId;
  onSelectWorkspace: (workspace: WorkspaceId) => void;
}

export function WorkspaceSelector({
  activeWorkspace,
  onSelectWorkspace,
}: WorkspaceSelectorProps) {
  return (
    <div
      role="tablist"
      aria-label="Workspace selector"
      className="pointer-events-auto flex items-center rounded-lg border border-white/10 bg-[#191b1f]/80 p-0.5 backdrop-blur-md"
    >
      {WORKSPACE_ITEMS.map((item) => {
        const active = activeWorkspace === item.id;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            title={item.description}
            onClick={() => onSelectWorkspace(item.id)}
            className={`rounded-md px-3 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              active
                ? 'bg-[#d98a5c] text-[#141518] font-semibold'
                : 'text-[#8c93a0] hover:text-[#eceef2]'
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

interface WorkspaceManagerProps {
  activeWorkspace: WorkspaceId;
  sculptWorkspace: ReactNode;
  developerWorkspace: ReactNode;
}

/**
 * Renders both workspaces while keeping Sculpt mounted (hidden when inactive)
 * so local UI state, dock selections, and references survive workspace switching.
 */
export default function WorkspaceManager({
  activeWorkspace,
  sculptWorkspace,
  developerWorkspace,
}: WorkspaceManagerProps) {
  const isSculpt = activeWorkspace === 'sculpt';
  const isDeveloper = activeWorkspace === 'developer';

  return (
    <>
      <div className={isSculpt ? 'contents' : 'hidden'} aria-hidden={!isSculpt}>
        {sculptWorkspace}
      </div>
      {isDeveloper && developerWorkspace}
    </>
  );
}
