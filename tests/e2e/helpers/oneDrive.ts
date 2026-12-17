import { expect, type Page } from 'playwright/test'
import { createGraphServer } from '../../../src/test/helpers/graphServer'

export type Graph = ReturnType<typeof createGraphServer>

// Simulates Microsoft's sign-in page and Graph. The callback, code exchange,
// cookie encryption, folder checks and sync are the app's own.
export async function routeOneDrive(page: Page, graph: Graph = createGraphServer(), fixture = '') {
  expect((await page.request.post(`/__fixtures/new?onedrive${fixture}`)).ok()).toBe(true)
  let account = 'alice'
  await page.context().route('https://login.microsoftonline.com/**', (route) => {
    const url = new URL(route.request().url())
    const callback = new URL(url.searchParams.get('redirect_uri')!)
    callback.searchParams.set('state', url.searchParams.get('state')!)
    callback.searchParams.set('code', `fixture-onedrive-${account}`)
    return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(callback.href)})</script>` })
  })
  await page.context().route(/https:\/\/(graph\.microsoft\.com|upload\.test|download\.test)\//, async (route) => {
    const request = route.request()
    const bytes = request.postDataBuffer()
    const response = await graph.fetch(request.url(), {
      method: request.method(), headers: await request.allHeaders(),
      ...(bytes ? { body: request.url().startsWith('https://upload.test/') ? new Uint8Array(bytes) : bytes.toString('utf8') } : {}),
    })
    await route.fulfill({ status: response.status, contentType: response.headers.get('Content-Type') ?? undefined,
      body: Buffer.from(await response.arrayBuffer()) })
  })
  return {
    graph,
    as: (id: string, name: string) => { account = id; graph.signIn('', id, name) },
  }
}

export const openProvider = async (page: Page, name: string) => {
  const row = page.locator('#settings-sync').getByRole('button', { name: new RegExp(`^${name} `) })
  if ((await row.getAttribute('aria-expanded')) !== 'true') await row.click()
}

// Starts from the Settings of the workspace that should own the sign-in.
export async function connectOneDrive(page: Page, settingsUrl = /\/settings\?tab=workspaces&workspace=personal#settings-sync$/) {
  await openProvider(page, 'OneDrive')
  await page.getByRole('button', { name: 'Connect OneDrive', exact: true }).click()
  await expect(page).toHaveURL(settingsUrl)
  await openProvider(page, 'OneDrive')
  await expect(page.locator('#settings-sync').getByText('Connected', { exact: true })).toBeVisible()
}
