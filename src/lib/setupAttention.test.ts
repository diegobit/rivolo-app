import { expect, it } from 'vitest'
import { DEFAULT_DISMISSED_SETUP_NOTICES, getSetupNotices } from './setupAttention'

it('reminds AIT workspaces to connect the Team notebook instead of generic sync', () => {
  const [teamNotice] = getSetupNotices({
    aiNeedsSetup: false,
    syncNeedsSetup: true,
    dismissed: DEFAULT_DISMISSED_SETUP_NOTICES,
    syncNotice: 'team',
  })
  expect(teamNotice).toMatchObject({ id: 'sync', title: "Team notebook isn't connected", settingsSectionId: 'settings-sync' })

  const [defaultNotice] = getSetupNotices({ aiNeedsSetup: false, syncNeedsSetup: true, dismissed: DEFAULT_DISMISSED_SETUP_NOTICES })
  expect(defaultNotice.title).toBe('Cloud sync is off')
  expect(getSetupNotices({ aiNeedsSetup: false, syncNeedsSetup: true, dismissed: { ai: false, sync: true }, syncNotice: 'team' })).toEqual([])
})
