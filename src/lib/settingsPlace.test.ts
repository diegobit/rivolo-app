import { afterEach, expect, it } from 'vitest'
import { dropSettingsPlace, peekSettingsPlace, switchWorkspaceFromSettings } from './settingsPlace'

const place = { anchorId: 'settings-workspace-team', sectionId: 'settings-sync' }

afterEach(() => dropSettingsPlace())

// A kept place moves the next Settings page it reaches, so it must reach only
// the page of the workspace that was chosen.
it('keeps the place for the chosen workspace only', async () => {
  switchWorkspaceFromSettings(place, 'personal-id', 'team-id', async () => true)
  await Promise.resolve()
  expect(peekSettingsPlace('personal-id')).toBeNull()
  expect(peekSettingsPlace('team-id')).toMatchObject(place)
})

it('keeps no place when Settings will not remount', async () => {
  // Opening a workspace from All on the notebook already behind it.
  switchWorkspaceFromSettings(place, 'team-id', 'team-id', async () => true)
  await Promise.resolve()
  expect(peekSettingsPlace('team-id')).toBeNull()
})

it('drops the place when the switch does not happen', async () => {
  switchWorkspaceFromSettings(place, 'personal-id', 'team-id', async () => false)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(peekSettingsPlace('team-id')).toBeNull()
})
