// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { onRequestPost } from '../../functions/api/dropbox/exchange'
import { closeStorage, createStorage } from './helpers/storage'

const exchange = async () => {
  const request = new Request('https://rivolo.app/api/dropbox/exchange', {
    method: 'POST',
    headers: { Origin: 'https://rivolo.app', 'X-Requested-With': 'XmlHttpRequest' },
    body: JSON.stringify({ code: 'code', codeVerifier: 'verifier' }),
  })
  const env = { DROPBOX_CLIENT_ID: 'client', DROPBOX_TOKEN_ENCRYPTION_KEY: 'test-encryption-key' }
  return await onRequestPost({ request, env } as never) as Response
}

const grant = { access_token: 'access', refresh_token: 'refresh', expires_in: 3600 }
afterEach(() => vi.unstubAllGlobals())

describe('Dropbox code exchange', () => {
  it.each([undefined, '   '])('rejects account ID %j before setting a cookie', async (account_id) => {
    vi.stubGlobal('fetch', async () => Response.json({ ...grant, account_id }))
    const response = await exchange()
    expect(response.status).toBe(502)
    expect(response.headers.has('Set-Cookie')).toBe(false)
  })
})

describe('Dropbox reconnect', () => {
  const target = { provider: 'dropbox', account: 'dbid:A', folder: 'id:daily-A', generation: 1 }
  const email = 'shared@example.test'

  it.each([
    { accountId: 'dbid:A', disconnect: false, lookup: 503 },
    { accountId: 'dbid:A', disconnect: true, lookup: 503 },
    { accountId: 'dbid:B', disconnect: false, lookup: 503 },
    { accountId: 'dbid:B', disconnect: false, lookup: 200 },
    // The profile answers for someone else: the sign-in keeps its own identity.
    { accountId: 'dbid:B', disconnect: false, lookup: 200, profile: 'dbid:C' },
  ])('selects $accountId after disconnect=$disconnect, lookup=$lookup and profile=$profile', async ({ accountId, disconnect, lookup, profile = accountId }) => {
    const storage = await createStorage()
    try {
      vi.stubGlobal('sessionStorage', window.sessionStorage)
      const { completeDropboxAuth, disconnectDropbox, getDropboxDailyTarget, pushToDropbox } = await import('../lib/dropbox')
      const { getDropboxState, updateDropboxState } = await import('../lib/dropboxState')
      await storage.settings.setJsonSetting('dropbox.dailyNotebook', { target, sourceKey: '/inbox.md' })
      await updateDropboxState({
        connected: disconnect, accountId: target.account, accountEmail: email, accountName: 'A',
        filePath: '/inbox.md', lastRemoteRev: 'rev-A', localDirty: true,
      })
      const requests: string[] = []
      vi.stubGlobal('fetch', async (url: string) => {
        requests.push(url)
        switch (url) {
          case '/api/dropbox/disconnect': return Response.json({})
          case '/api/dropbox/exchange': return exchange()
          case 'https://api.dropboxapi.com/oauth2/token': return Response.json({ ...grant, account_id: accountId })
          case 'https://api.dropboxapi.com/2/users/get_current_account':
            return Response.json({ account_id: profile, email, name: { display_name: 'B' } }, { status: lookup })
          case 'https://api.dropboxapi.com/2/files/get_metadata':
            return Response.json({ error_summary: 'path/not_found/' }, { status: 409 })
          default: throw new Error('Unexpected request ' + url)
        }
      })
      if (disconnect) await disconnectDropbox()
      sessionStorage.setItem('dropbox.oauth', JSON.stringify({ state: 'state', codeVerifier: 'verifier' }))
      await completeDropboxAuth('code', 'state')
      expect(await getDropboxState()).toMatchObject({ connected: true, accountId })
      if (accountId === target.account) {
        expect(await getDropboxDailyTarget()).toEqual(target)
      } else {
        expect(await getDropboxDailyTarget()).toBeNull()
        const labelled = lookup === 200 && profile === accountId
        expect(await getDropboxState()).toMatchObject({
          accountName: labelled ? 'B' : null,
          accountEmail: labelled ? email : null,
        })
        expect(await pushToDropbox()).toMatchObject({ status: 'blocked', reason: 'remote_missing' })
        expect(requests).not.toContain('https://content.dropboxapi.com/2/files/upload')
      }
    } finally {
      closeStorage(storage)
    }
  })
})
