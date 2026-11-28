// Deployment-level product policy. App identity in Appearance is cosmetic, so
// features are selected by the build, never by the identity a user picked.
const env = import.meta.env as Record<string, string | undefined>

const workspaceFlag = env.VITE_WORKSPACES ?? (env.VITE_APP_IDENTITY === 'ait' ? 'fixed' : 'off')

// The AIT deployment provides two fixed workspaces: Personal and Team.
export const fixedWorkspacesEnabled = () => workspaceFlag === 'fixed'

export type TeamNotebookDefault = {
  provider: 'onedrive'
  label: string
  // A folder path in the signed-in account, or a sharing link that resolves
  // to the folder for people who already have access.
  folder: string
}

// Deployment default for the Team notebook. Unset on deployments that have not
// configured a shared folder yet; Settings then asks for a destination.
export const teamNotebookDefault = (): TeamNotebookDefault | null => {
  const folder = env.VITE_TEAM_ONEDRIVE_FOLDER?.trim()
  if (!folder) return null
  return {
    provider: 'onedrive',
    label: env.VITE_TEAM_NOTEBOOK_LABEL?.trim() || 'Team notebook',
    folder,
  }
}
