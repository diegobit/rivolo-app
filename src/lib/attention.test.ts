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
      '/settings?syncProvider=dropbox#settings-sync',
      '/settings?syncProvider=dropbox#settings-sync',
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
})
