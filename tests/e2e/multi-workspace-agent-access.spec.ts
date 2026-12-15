import { expect, test, type Page } from 'playwright/test'
import { connectDropbox } from './helpers/dropbox'

test.use({ serviceWorkers: 'block' })

type McpRpcResponse = {
  result?: {
    isError?: boolean
    structuredContent?: Record<string, unknown>
    content?: Array<{ type: string; text?: string }>
  }
  error?: { code: number; message: string }
}

async function callMcp(page: Page, token: string, method: string, params?: Record<string, unknown>) {
  const response = await page.request.post('/mcp', {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method,
      ...(params ? { params } : {}),
    },
  })
  const text = await response.text()
  let payload: McpRpcResponse | null = null
  if (response.headers()['content-type']?.includes('text/event-stream')) {
    const dataLine = text
      .split('\n')
      .find((line) => line.startsWith('data: '))
    if (dataLine) payload = JSON.parse(dataLine.slice('data: '.length)) as McpRpcResponse
  } else if (text.trim()) {
    payload = JSON.parse(text) as McpRpcResponse
  }
  const firstText = payload?.result?.content?.[0]?.text
  let data: Record<string, unknown> | null = null
  if (!payload?.result?.isError && firstText) {
    try {
      data = JSON.parse(firstText) as Record<string, unknown>
    } catch {
      data = null
    }
  }
  return { status: response.status(), payload, data }
}

async function routeGoogleDrive(page: Page) {
  await page.context().route('https://accounts.google.com/gsi/client', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `window.google = {
        accounts: {
          oauth2: {
            initCodeClient: function (config) {
              return {
                requestCode: function () {
                  setTimeout(function () { config.callback({ code: 'fixture-google-code' }) }, 0)
                },
              }
            },
          },
        },
      }`,
    }),
  )

  const folder = {
    id: 'gdrive-fixture-folder',
    name: 'rivolo',
    mimeType: 'application/vnd.google-apps.folder',
    version: 'folder-v1',
    headRevisionId: 'folder-h1',
    modifiedTime: '2024-01-03T12:00:00Z',
    trashed: false,
    parents: ['root'],
    capabilities: { canDownload: true, canEdit: true, canModifyContent: true },
  }
  const file = {
    id: 'gdrive-fixture-file',
    name: 'inbox.md',
    mimeType: 'text/markdown',
    version: '1',
    headRevisionId: 'h1',
    modifiedTime: '2024-01-03T12:00:00Z',
    trashed: false,
    parents: ['gdrive-fixture-folder'],
    capabilities: { canDownload: true, canEdit: true, canModifyContent: true },
  }
  let fileContent = '<!-- day:2024-01-03 -->\nJanuary 3\n---\n\nGoogle fixture\n'
  let created = false

  await page.context().route('https://www.googleapis.com/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const method = request.method()
    if (url.pathname === '/drive/v3/about') {
      return route.fulfill({
        json: {
          user: {
            permissionId: 'browser-google-account',
            displayName: 'Google Fixture',
            emailAddress: 'google@example.test',
          },
        },
      })
    }
    if (method === 'GET' && url.pathname === '/drive/v3/files') {
      const query = url.searchParams.get('q') ?? ''
      const files =
        query.includes("value='folder'")
          ? [folder]
          : query.includes("value='primary'") && created
            ? [file]
            : []
      return route.fulfill({ json: { files } })
    }
    if (method === 'POST' && url.pathname === '/drive/v3/files') {
      const body = request.postDataJSON() as { name?: string }
      return route.fulfill({ json: { ...folder, name: body.name ?? 'rivolo' } })
    }
    if (method === 'POST' && url.pathname === '/upload/drive/v3/files') {
      created = true
      return route.fulfill({ json: file })
    }
    if (method === 'PATCH' && url.pathname === '/upload/drive/v3/files/gdrive-fixture-file') {
      fileContent = request.postData() ?? fileContent
      file.version = String(Number(file.version) + 1)
      file.headRevisionId = `h${file.version}`
      return route.fulfill({ json: file })
    }
    if (url.pathname === '/drive/v3/files/gdrive-fixture-file') {
      if (method === 'GET' && url.searchParams.get('alt') === 'media') {
        return route.fulfill({ body: fileContent })
      }
      return route.fulfill({ json: file })
    }
    if (url.pathname === '/drive/v3/files/gdrive-fixture-file/revisions') {
      return route.fulfill({
        json: {
          revisions: [
            { id: 'h0', modifiedTime: '2024-01-01T00:00:00Z' },
            { id: 'h1', modifiedTime: '2024-01-03T12:00:00Z' },
          ],
        },
      })
    }
    throw new Error(`Unexpected browser Google route: ${method} ${url.pathname}`)
  })
}

async function createCustomWorkspaces(page: Page) {
  await page.getByRole('button', { name: 'Customize Personal', exact: true }).click()
  const nameInput = page.getByLabel('Name', { exact: true })
  await nameInput.fill('Journal')
  await nameInput.press('Enter')
  await expect(page.getByRole('link', { name: /^Journal/ })).toBeVisible()
  await page.getByRole('button', { name: 'Customize Journal', exact: true }).click()

  await page.getByRole('button', { name: 'Add workspace', exact: true }).click()
  await page.getByLabel('Name', { exact: true }).fill('Studio')
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Customize Studio', exact: true })).toBeVisible()
  await page.getByRole('radio', { name: 'Purple', exact: true }).locator('..').click()
  await expect(page.getByRole('radio', { name: 'Purple', exact: true })).toBeChecked()
  await page.getByRole('radio', { name: 'Compass', exact: true }).locator('..').click()
  await expect(page.getByRole('radio', { name: 'Compass', exact: true })).toBeChecked()
  await page.getByRole('button', { name: 'Customize Studio', exact: true }).click()
}

async function setDropboxPath(page: Page, path: string) {
  const input = page.getByLabel('Dropbox path', { exact: true })
  if ((await input.inputValue()) !== path) {
    await input.fill(path)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(input).toHaveValue(path)
  }
}

async function connectGoogleDriveOnSelectedWorkspace(page: Page) {
  const configResponse = page.waitForResponse((response) =>
    response.url().endsWith('/api/google-drive/config'),
  )
  await page.getByRole('button', { name: /^Google Drive / }).click()
  expect((await configResponse).status()).toBe(200)
  await expect
    .poll(() => page.evaluate(() => Boolean(window.google?.accounts?.oauth2)))
    .toBe(true)
  const exchanged = page.waitForResponse((response) =>
    response.url().endsWith('/api/google-drive/exchange'),
  )
  await page.getByRole('button', { name: 'Connect Google Drive', exact: true }).click()
  expect((await exchanged).status()).toBe(200)
  await expect(
    page.getByText('Google Drive connected and activated.', { exact: true }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Push to Google Drive', exact: true }).click()
  await expect(page.getByText('Uploaded to Google Drive.', { exact: true })).toBeVisible()
}

async function openAssistant(page: Page) {
  await page.getByRole('link', { name: 'Assistant', exact: true }).click()
  await expect(page).toHaveURL(/\/settings\?tab=assistant$/)
  await expect(page.locator('#settings-agent-access')).toBeVisible()
}

test('custom workspaces: enable one MCP connection, create a token, remove one workspace and disable all', async ({ page }) => {
  await routeGoogleDrive(page)
  await connectDropbox(page)
  await setDropboxPath(page, '/rivolo/inbox.md')
  await createCustomWorkspaces(page)
  await connectGoogleDriveOnSelectedWorkspace(page)

  await openAssistant(page)
  const agentSection = page.locator('#settings-agent-access')
  await expect(agentSection.getByLabel('Include Journal in Agent access')).toBeChecked()
  await expect(agentSection.getByLabel('Include Studio in Agent access')).toBeChecked()

  const journalRow = agentSection
    .getByLabel('Include Journal in Agent access')
    .locator('..')
  const studioRow = agentSection
    .getByLabel('Include Studio in Agent access')
    .locator('..')
  await expect(journalRow.locator('.workspace-badge')).toHaveAttribute('data-tone', 'blue')
  await expect(journalRow.locator('.workspace-badge')).toHaveAttribute('data-icon', 'book')
  await expect(studioRow.locator('.workspace-badge')).toHaveAttribute('data-tone', 'purple')
  await expect(studioRow.locator('.workspace-badge')).toHaveAttribute('data-icon', 'compass')
  await expect(agentSection.getByText(/Dropbox · Browser Fixture · fixture@example\.test/)).toBeVisible()
  await expect(agentSection.getByText(/Google Drive · Google Fixture · google@example\.test/)).toBeVisible()

  await agentSection.getByRole('button', { name: 'Enable Agent access', exact: true }).click()
  await expect(agentSection.getByText('Journal & Studio', { exact: true })).toBeVisible()
  await expect(agentSection.getByRole('checkbox')).toHaveCount(0)
  await expect(agentSection.getByText('No access tokens yet.', { exact: true })).toBeVisible()

  const snapshot = await (await page.request.get('/__fixtures/snapshot')).json()
  expect(
    snapshot.profiles.filter((row: { revoked_at: string | null }) => !row.revoked_at),
  ).toHaveLength(2)
  expect(
    snapshot.connections.filter((row: { revoked_at: string | null }) => !row.revoked_at),
  ).toHaveLength(1)
  expect(
    snapshot.connectionMembers
      .filter((row: { revoked_at: string | null }) => !row.revoked_at)
      .map((row: { workspace_key: string; workspace_label: string; display_order: number }) => ({
        workspace_key: row.workspace_key,
        workspace_label: row.workspace_label,
        display_order: row.display_order,
      })),
  ).toEqual([
    { workspace_key: 'personal', workspace_label: 'Journal', display_order: 0 },
    { workspace_key: 'studio', workspace_label: 'Studio', display_order: 1 },
  ])
  for (const staged of snapshot.setupTargets as Array<{ encrypted_refresh_token: string }>) {
    expect(staged.encrypted_refresh_token).toBe('')
  }

  // Create one PAT covering both custom workspaces and verify MCP access.
  await agentSection.getByLabel('Token name', { exact: true }).fill('Combined desktop agent')
  await agentSection.getByRole('button', { name: 'Create token', exact: true }).click()
  const token = await agentSection.getByLabel('New access token', { exact: true }).inputValue()
  expect(token).toMatch(/^rvl_/)
  await expect(agentSection.getByText('Combined desktop agent', { exact: true })).toBeVisible()
  const listed = await callMcp(page, token, 'tools/call', {
    name: 'list_workspaces',
    arguments: {},
  })
  expect(listed.status).toBe(200)
  expect(listed.data).toMatchObject({
    workspaces: [
      { workspace: 'personal', provider: 'dropbox' },
      { workspace: 'studio', provider: 'google-drive' },
    ],
  })

  // Narrow layouts stay within the viewport with 44px touch targets.
  const viewport = page.viewportSize()!
  for (const width of [390, 320]) {
    await page.setViewportSize({ ...viewport, width })
    const metrics = await page.evaluate((targetWidth) => {
      const offenders = [...document.querySelectorAll('body *')]
        .map((element) => {
          const rect = element.getBoundingClientRect()
          return {
            tag: element.tagName,
            className: typeof element.className === 'string' ? element.className.slice(0, 120) : '',
            left: Math.round(rect.left),
            right: Math.round(rect.right),
            width: Math.round(rect.width),
          }
        })
        .filter(
          (entry) => entry.right > targetWidth + 0.5 || entry.left < -0.5,
        )
        .slice(0, 12)
      return {
        scroll: document.documentElement.scrollWidth,
        inner: window.innerWidth,
        offenders,
      }
    }, width)
    expect(metrics.scroll, JSON.stringify(metrics)).toBeLessThanOrEqual(metrics.inner)
    const remove = agentSection.getByRole('button', { name: 'Remove Studio', exact: true })
    const bounds = (await remove.boundingBox())!
    expect(bounds.height).toBeGreaterThanOrEqual(44)
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width)
  }
  await page.setViewportSize(viewport)

  // Remove Studio from Agent access; Journal stays enabled for existing tokens.
  page.once('dialog', (dialog) => dialog.accept())
  await agentSection.getByRole('button', { name: 'Remove Studio', exact: true }).click()
  await expect(agentSection.getByText('Journal only', { exact: true })).toBeVisible()
  const afterRemoval = await callMcp(page, token, 'tools/call', {
    name: 'list_workspaces',
    arguments: {},
  })
  expect(afterRemoval.status).toBe(200)
  expect(afterRemoval.data).toMatchObject({
    workspaces: [{ workspace: 'personal', provider: 'dropbox' }],
  })
  const status = await (await page.request.get('/api/mcp/status')).json()
  expect(status).toMatchObject({
    enabled: true,
    mode: 'connection',
    members: [expect.objectContaining({ workspaceKey: 'personal', workspaceLabel: 'Journal' })],
  })

  // Disable all Agent access; existing tokens stop working.
  page.once('dialog', (dialog) => dialog.accept())
  await agentSection.getByRole('button', { name: 'Disable Agent access', exact: true }).click()
  await expect(agentSection.getByRole('button', { name: 'Enable Agent access', exact: true })).toBeVisible()
  expect(await callMcpStatus(page, token)).toBe(401)
})

async function callMcpStatus(page: Page, token: string) {
  const response = await page.request.post('/mcp', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  })
  return response.status()
}

test('deleting a workspace included in Agent access removes its member cleanly', async ({ page }) => {
  await routeGoogleDrive(page)
  await connectDropbox(page)
  await setDropboxPath(page, '/rivolo/inbox.md')
  await createCustomWorkspaces(page)
  await connectGoogleDriveOnSelectedWorkspace(page)

  await openAssistant(page)
  const agentSection = page.locator('#settings-agent-access')
  await agentSection.getByRole('button', { name: 'Enable Agent access', exact: true }).click()
  await expect(agentSection.getByText('Journal & Studio', { exact: true })).toBeVisible()

  await page.getByRole('link', { name: 'Workspaces', exact: true }).click()
  const workspaces = page.getByRole('region', { name: 'Workspaces', exact: true })
  await workspaces.getByRole('link', { name: /^Studio/ }).click()
  await page.getByRole('button', { name: 'Customize Studio', exact: true }).click()
  await page.getByRole('button', { name: 'Delete workspace', exact: true }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('“Studio” is included in Agent access')
  await confirm.getByRole('button', { name: 'Delete from this device', exact: true }).click()
  await expect(workspaces.getByRole('link', { name: /^Studio/ })).toHaveCount(0)

  await openAssistant(page)
  await expect(agentSection).toContainText(
    'Journal: Let connected agents read and write this notebook through its cloud sync.',
  )
  await agentSection.getByText('Agent access', { exact: true }).click()
  await expect(agentSection.getByRole('button', { name: 'Disable Agent access', exact: true })).toBeVisible()
  const status = await (await page.request.get('/api/mcp/status')).json()
  expect(status).toMatchObject({
    enabled: true,
    mode: 'connection',
    members: [expect.objectContaining({ workspaceKey: 'personal', workspaceLabel: 'Journal' })],
  })
})
