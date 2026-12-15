import { describe, expect, it } from 'vitest'
import { buildAttentionItems, getAttentionSettingsHref } from './attention'

describe('buildAttentionItems', () => {
  // A lost sign-in leaves the provider chosen, and nothing else reports it.
  it('warns when the chosen provider is no longer signed in, keeping the reason beside it', () => {
    const items = buildAttentionItems({
      persistFailureMessage: null,
      syncAttentionMessage: 'Dropbox authorization failed.',
      setupNotices: [],
      activeSyncProvider: 'dropbox',
      syncConnected: false,
    })
    expect(items.map((item) => [item.id, item.title, item.description])).toEqual([
      ['sync-disconnected', 'Dropbox is disconnected', 'Sign in to Dropbox again to sync. Until then, notes stay on this device.'],
      ['sync-attention', 'Sync needs attention', 'Dropbox authorization failed.'],
    ])
    expect(items.map(getAttentionSettingsHref)).toEqual([
      '/settings?tab=workspaces&syncProvider=dropbox#settings-sync',
      '/settings?tab=workspaces&syncProvider=dropbox#settings-sync',
    ])
  })

  it('names the provider, and says nothing once connected or without an active provider', () => {
    const [item] = buildAttentionItems({
      persistFailureMessage: null,
      syncAttentionMessage: null,
      setupNotices: [],
      activeSyncProvider: 'google-drive',
      syncConnected: false,
    })
    expect(item.title).toBe('Google Drive is disconnected')
    expect(buildAttentionItems({
      persistFailureMessage: null,
      syncAttentionMessage: null,
      setupNotices: [],
      activeSyncProvider: 'google-drive',
      syncConnected: true,
    })).toEqual([])
    expect(buildAttentionItems({
      persistFailureMessage: null,
      syncAttentionMessage: null,
      setupNotices: [],
      activeSyncProvider: null,
      syncConnected: false,
    })).toEqual([])
  })

  it('names the workspace in the Cloud sync is off setup reminder when workspaces exist', () => {
    const items = buildAttentionItems({
      persistFailureMessage: null,
      syncAttentionMessage: null,
      setupNotices: [{
        id: 'sync',
        title: 'Cloud sync is off',
        description: 'Everything stays on this device.',
        settingsSectionId: 'settings-sync',
      }],
      activeSyncProvider: null,
      workspaceKey: 'work',
      workspaceName: 'Work',
    })
    expect(items).toEqual([
      expect.objectContaining({
        id: 'sync',
        title: 'Work: Cloud sync is off',
        workspaceKey: 'work',
      }),
    ])
    expect(getAttentionSettingsHref(items[0])).toBe(
      '/settings?tab=workspaces&workspace=work#settings-sync',
    )
  })

  it('links a named workspace to its Settings workspace tab and names it in the warning', () => {
    const items = buildAttentionItems({
      persistFailureMessage: null,
      syncAttentionMessage: 'Dropbox authorization failed.',
      setupNotices: [],
      activeSyncProvider: 'dropbox',
      syncConnected: false,
      workspaceKey: 'work',
      workspaceName: 'Work',
    })
    expect(items.map((item) => [item.id, item.title, item.description])).toEqual([
      ['sync-disconnected', 'Work notebook is disconnected', 'Sign in to Dropbox again to sync. Until then, notes stay on this device.'],
      ['sync-attention', 'Sync needs attention', 'Work: Dropbox authorization failed.'],
    ])
    expect(items.map(getAttentionSettingsHref)).toEqual([
      '/settings?tab=workspaces&workspace=work&syncProvider=dropbox#settings-sync',
      '/settings?tab=workspaces&workspace=work&syncProvider=dropbox#settings-sync',
    ])
  })
})
