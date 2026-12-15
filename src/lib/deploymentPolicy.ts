// Deployment-level workspace policy. Upstream builds support customizable
// workspaces; downstream deployments can select fixed workspaces instead.
export type WorkspaceMode = 'custom' | 'fixed'

export const WORKSPACE_COLORS = ['blue', 'green', 'yellow', 'orange', 'purple', 'teal', 'slate'] as const
export type WorkspaceColor = (typeof WORKSPACE_COLORS)[number]

export const MAX_CUSTOM_WORKSPACES = 2

export const workspaceMode = (): WorkspaceMode =>
  import.meta.env.VITE_WORKSPACES === 'fixed' ? 'fixed' : 'custom'

export const fixedWorkspacesEnabled = () => workspaceMode() === 'fixed'
export const customWorkspacesEnabled = () => workspaceMode() === 'custom'

export const canManageWorkspaces = () => workspaceMode() === 'custom'
export const canRenameOrReorderWorkspaces = () => workspaceMode() === 'custom'

// Fixed deployments keep their workspace chrome, even with one workspace.
// Custom deployments only need workspace controls once a second exists.
export const showWorkspaceChrome = (workspaceCount: number) =>
  workspaceMode() === 'fixed' ? workspaceCount > 0 : workspaceCount >= 2

export const allowedColorsForWorkspace = (workspaceKey: string): readonly WorkspaceColor[] =>
  workspaceMode() === 'custom'
    ? WORKSPACE_COLORS
    : workspaceKey === 'team'
      ? ['blue']
      : WORKSPACE_COLORS.filter((color) => color !== 'blue')

// Deployment-specific artwork identifiers are supplied by downstream builds.
export type WorkspaceArtwork = string

export const customArtworkForWorkspace = (workspaceKey: string): WorkspaceArtwork | null => {
  void workspaceKey
  return null
}
