import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, type Page } from 'playwright/test'
import { createDailyCloud } from '../../../src/test/helpers/dailyCloud'
import { createGraphServer } from '../../../src/test/helpers/graphServer'
import { connectDropbox } from './dropbox'
import { routeGoogleSignIn } from './googleDrive'
import { connectOneDrive, routeOneDrive } from './oneDrive'

type Fetch = (url: string, init?: RequestInit) => Promise<Response>
export type LiveProvider = 'onedrive' | 'dropbox' | 'google-drive'

// One cloud notebook shared by several browsers, with live updates. Browsers
// reach it through routed provider requests, and the relay over local HTTP.
export async function createLiveCloud(provider: LiveProvider, { agents = false } = {}) {
  const graph = createGraphServer()
  const files = createDailyCloud(provider === 'google-drive' ? 'google-drive' : 'dropbox')
  const accounts: Fetch = async (url, init) => {
    if (url.endsWith('/users/get_current_account')) return Response.json({ account_id: 'browser-fixture-account', email: 'fixture@example.test', name: { display_name: 'Browser Fixture' } })
    if (url.includes('/drive/v3/about')) return Response.json({ user: { permissionId: 'browser-google-account', displayName: 'Google Fixture', emailAddress: 'google@example.test' } })
    if (url.includes('/drive/v3/files?') && new URL(url).searchParams.get('q')?.includes("value='folder'")) {
      return Response.json({ files: [await (await files.fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(files.root.id)}`)).json()] })
    }
    return files.fetch(url, init)
  }
  const fetch: Fetch = provider === 'onedrive' ? graph.fetch : accounts

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const method = request.headers['x-cloud-method'] as string
    const url = request.headers['x-cloud-url'] as string
    const body = Buffer.concat(chunks)
    const headers = new Headers()
    for (const name of ['authorization', 'if-match', 'if-none-match'] as const) {
      const value = request.headers[name]
      if (value) headers.set(name, value)
    }
    const answer = await fetch(url, {
      method, headers,
      ...(body.length ? { body: url.startsWith('https://upload.test/') ? new Uint8Array(body) : body.toString('utf8') } : {}),
    })
    response.writeHead(answer.status, { 'Content-Type': answer.headers.get('Content-Type') ?? 'text/plain' })
    response.end(Buffer.from(await answer.arrayBuffer()))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const fixture = `cloud=http://127.0.0.1:${(server.address() as AddressInfo).port}${agents ? '&agents' : ''}`

  const connect = async (page: Page) => {
    if (provider === 'onedrive') {
      await routeOneDrive(page, graph, `&${fixture}`)
      await page.goto('/settings?tab=workspaces#settings-sync')
      await connectOneDrive(page)
      return
    }
    const route = (pattern: RegExp) => page.context().route(pattern, async (call) => {
      const request = call.request()
      const answer = await accounts(request.url(), { method: request.method(), headers: await request.allHeaders(), body: request.postData() ?? undefined })
      await call.fulfill({ status: answer.status, contentType: answer.headers.get('Content-Type') ?? undefined, body: Buffer.from(await answer.arrayBuffer()) })
    })
    if (provider === 'dropbox') {
      await connectDropbox(page, undefined, fixture)
      await route(/https:\/\/(api|content)\.dropboxapi\.com\//)
    } else {
      expect((await page.request.post(`/__fixtures/new?${fixture}`)).ok()).toBe(true)
      await routeGoogleSignIn(page)
      await route(/https:\/\/www\.googleapis\.com\//)
      await page.goto('/settings?tab=workspaces#settings-sync')
      await page.getByRole('button', { name: /^Google Drive / }).click()
      await expect.poll(() => page.evaluate(() => 'google' in window)).toBe(true)
      await page.getByRole('button', { name: 'Connect Google Drive', exact: true }).click()
      await expect(page.getByText('Google Drive connected and activated.', { exact: true })).toBeVisible()
    }
    await page.getByRole('button', { name: 'Upgrade to daily sync' }).click()
    await expect(page.getByText('Daily sync is on. Each day has its own Markdown file.')).toBeVisible()
  }

  return {
    connect,
    graph,
    fixture,
    // Lost relay: every connection drops and nothing can be announced.
    setRelay: async (page: Page, up: boolean) => {
      expect((await page.request.post(`/__fixtures/live?${up ? 'up' : 'down'}`)).ok()).toBe(true)
    },
    addDay: (dayId: string, text: string) => { graph.addDay(dayId, text) },
    content: (dayId: string) => provider === 'onedrive' ? graph.texts.get(`file-${dayId}`) : files.current(dayId),
    uploads: (dayId: string) => provider === 'onedrive'
      ? graph.counters.commits.filter((name) => name === dayId).length
      : files.updates.filter((name) => name === `${dayId}.md`).length,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }),
  }
}
