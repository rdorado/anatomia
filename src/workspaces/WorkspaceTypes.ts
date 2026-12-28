export type WorkspaceId = 'sculpt' | 'developer';

export interface WorkspaceDescriptor {
  id: WorkspaceId;
  label: string;
  description: string;
}

export interface ViewportConfiguration {
  workspace: WorkspaceId;
  showGrid?: boolean;
  showAxes?: boolean;
}

export const DEFAULT_WORKSPACE: WorkspaceId = 'sculpt';

export const WORKSPACE_ITEMS: readonly WorkspaceDescriptor[] = [
  {
    id: 'sculpt',
    label: 'Sculpt',
    description: 'Procedural character sculpting, materials, presets, and OBJ export',
  },
  {
    id: 'developer',
    label: 'Developer',
    description: 'Authoring workspace shell for future mesh import, regions, bindings, and deformers',
  },
] as const;

export const DEFAULT_SCULPT_VIEWPORT_CONFIG: ViewportConfiguration = {
  workspace: 'sculpt',
  showGrid: false,
  showAxes: false,
};

export const DEFAULT_DEVELOPER_VIEWPORT_CONFIG: ViewportConfiguration = {
  workspace: 'developer',
  showGrid: true,
  showAxes: true,
};

export function getViewportConfigForWorkspace(workspace: WorkspaceId): ViewportConfiguration {
  return workspace === 'developer'
    ? DEFAULT_DEVELOPER_VIEWPORT_CONFIG
    : DEFAULT_SCULPT_VIEWPORT_CONFIG;
}

export function normalizeWorkspaceId(value: string | null | undefined): WorkspaceId {
  return value === 'developer' ? 'developer' : 'sculpt';
}
