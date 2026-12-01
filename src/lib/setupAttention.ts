export type SetupNoticeId = 'ai' | 'sync'

export type DismissedSetupNotices = Record<SetupNoticeId, boolean>

export type SetupNotice = {
  id: SetupNoticeId
  title: string
  description: string
  settingsSectionId: 'settings-ai' | 'settings-sync'
}

export const DEFAULT_DISMISSED_SETUP_NOTICES: DismissedSetupNotices = {
  ai: false,
  sync: false,
}

const SETUP_NOTICES: Record<SetupNoticeId, SetupNotice> = {
  ai: {
    id: 'ai',
    title: "AI assistant isn't set up",
    description: 'Open a provider and add an API key.',
    settingsSectionId: 'settings-ai',
  },
  sync: {
    id: 'sync',
    title: 'Cloud sync is off',
    description: 'Everything stays on this device.',
    settingsSectionId: 'settings-sync',
  },
}

// Personal stays on the device by default, so the AIT workspaces only remind
// people to connect the shared Team notebook.
const TEAM_SYNC_NOTICE: SetupNotice = {
  id: 'sync',
  title: "Team notebook isn't connected",
  description: 'Connect it to share notes with your team.',
  settingsSectionId: 'settings-sync',
}

type GetSetupNoticesOptions = {
  aiNeedsSetup: boolean
  aiSetup?: 'onedrive' | 'advanced'
  syncNeedsSetup: boolean
  dismissed: DismissedSetupNotices
  syncNotice?: 'default' | 'team'
}

export const getSetupNotices = ({
  aiNeedsSetup,
  aiSetup,
  syncNeedsSetup,
  dismissed,
  syncNotice = 'default',
}: GetSetupNoticesOptions): SetupNotice[] => {
  const notices: SetupNotice[] = []
  if (aiNeedsSetup && !dismissed.ai) {
    const notice = SETUP_NOTICES.ai
    const description = aiSetup === 'onedrive' ? 'Connect OneDrive with your AIT work email to use AIT OpenAI.'
      : aiSetup === 'advanced' ? 'Open Advanced to configure an LLM provider.' : notice.description
    notices.push({ ...notice, description })
  }
  if (syncNeedsSetup && !dismissed.sync) notices.push(syncNotice === 'team' ? TEAM_SYNC_NOTICE : SETUP_NOTICES.sync)
  return notices
}
