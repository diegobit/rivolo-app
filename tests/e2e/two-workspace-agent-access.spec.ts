import { createHash } from 'node:crypto'
import { expect, test, type Page, type TestInfo } from 'playwright/test'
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

async function callMcp(
  page: Page,
  token: string,
  method: string,
  params?: Record<string, unknown>,
) {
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
  let data: Record<string, unknown> | null = null
  const firstText = payload?.result?.content?.[0]?.text
  if (!payload?.result?.isError && firstText) {
    try {
      data = JSON.parse(firstText) as Record<string, unknown>
    } catch {
      data = null
    }
  }
  return { status: response.status(), payload, data }
}

async function routeOneDriveBrowserAuthAndGraph(page: Page) {
  await page.routeWebSocket('wss://**/api/onedrive/daily-events?**', (socket) => {
    socket.send(JSON.stringify({ type: 'ready' }))
    socket.onMessage((message) => {
      if (message === 'ping') socket.send('pong')
    })
  })
  await page.context().route('https://login.microsoftonline.com/common/oauth2/v2.0/authorize?**', (route) => {
    const url = new URL(route.request().url())
    const callback = new URL(url.searchParams.get('redirect_uri')!)
    callback.searchParams.set('state', url.searchParams.get('state')!)
    callback.searchParams.set('code', 'fixture-onedrive-code')
    return route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace(${JSON.stringify(callback.href)})</script>`,
    })
  })

  const folders: Record<string, { id: string; name: string }> = {
    Rivolo: { id: 'personal-fixture-folder', name: 'Personal test notebook' },
    'Personal test notebook': { id: 'personal-fixture-folder', name: 'Personal test notebook' },
    'Team test notebook': { id: 'team-fixture-folder', name: 'Team test notebook' },
  }
  const byId = new Map(Object.values(folders).map((folder) => [folder.id, folder]))

  await page.context().route('https://graph.microsoft.com/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/v1.0/me') {
      return route.fulfill({
        json: { id: 'browser-onedrive-account', displayName: 'Ari Fixture', mail: 'ari@aitechnologies.it' },
      })
    }
    if (path === '/v1.0/drives/fixture-drive/items/root') {
      return route.fulfill({
        json: { id: 'root', name: 'root', folder: {}, parentReference: { driveId: 'fixture-drive' } },
      })
    }
    for (const [name, info] of Object.entries(folders)) {
      const encoded = encodeURIComponent(name)
      const address = `/v1.0/drives/fixture-drive/items/${info.id}`
      if (path === `/v1.0/me/drive/root:/${encoded}` || path === address) {
        return route.fulfill({
          json: {
            id: info.id,
            name: info.name,
            folder: {},
            parentReference: { driveId: 'fixture-drive', id: 'root' },
          },
        })
      }
      if (path === `${address}/children`) {
        return route.fulfill({ json: { value: [] } })
      }
    }
    const itemMatch = path.match(/^\/v1\.0\/drives\/fixture-drive\/items\/([^/]+)$/)
    if (itemMatch && byId.has(itemMatch[1])) {
      const info = byId.get(itemMatch[1])!
      return route.fulfill({
        json: {
          id: info.id,
          name: info.name,
          folder: {},
          parentReference: { driveId: 'fixture-drive', id: 'root' },
        },
      })
    }
    if (path === '/v1.0/me/drive/root:/Another%20team%20folder') {
      return route.fulfill({ status: 403 })
    }
    throw new Error(`Unexpected browser Graph route: ${path}`)
  })
}

async function activateButton(page: Page, testInfo: TestInfo, name: string | RegExp, scope = page.locator('body')) {
  const button = scope.getByRole('button', { name, exact: typeof name === 'string' })
  await button.scrollIntoViewIfNeeded()
  if (testInfo.project.name === 'webkit-mobile') {
    await button.tap()
  } else {
    await button.focus()
    await page.keyboard.press('Enter')
  }
}

async function checkNoHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
}

test('Personal Dropbox + Team OneDrive: one setup, OAuth consent, single PAT, and independent Team removal', async ({ page }, testInfo) => {
  await routeOneDriveBrowserAuthAndGraph(page)
  await connectDropbox(page)

  // Skip on single-notebook Rivolo builds where fixed workspaces are off.
  test.skip((await page.locator('#settings-agent-access').count()) === 0, 'Single-notebook build')

  // Use the canonical path that the Dropbox HTTP fixture returns.
  const personalSync = page.locator('#settings-sync')
  const saveDropboxPath = personalSync.getByRole('button', { name: 'Save', exact: true })
  await personalSync.getByLabel('Dropbox path', { exact: true }).fill('/rivolo/inbox.md')
  await saveDropboxPath.click()
  await expect(saveDropboxPath).toBeDisabled()

  // Switch to Team and connect its OneDrive folder.
  await page.locator('#settings-sync').getByRole('button', { name: /^Team/ }).click()
  await page.getByLabel('OneDrive folder link or path').fill('/Team test notebook')
  await page.getByRole('button', { name: 'Connect Team OneDrive', exact: true }).click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.locator('#settings-sync').getByRole('button', { name: /^Team/ })).toHaveAttribute('aria-expanded', 'true')

  // Switch back to Basic settings: Agent access stays visible and ready for both notebooks.
  await page.getByRole('button', { name: 'Basic', exact: true }).click()
  const agentSection = page.locator('#settings-agent-access')
  const headerBadge = agentSection.locator('> div').first().locator('span').last()
  await expect(agentSection).toBeVisible()
  await expect(agentSection.getByLabel('Include Personal in Agent access')).toBeChecked()
  await expect(agentSection.getByLabel('Include Team in Agent access')).toBeChecked()

  const screenshotDir = process.env.RIVOLO_TWO_WORKSPACE_SCREENSHOTS
  if (screenshotDir) {
    await agentSection.scrollIntoViewIfNeeded()
    await page.screenshot({ path: `${screenshotDir}/${testInfo.project.name}-mixed-before.png`, scale: 'css' })
  }

  // Enable both notebooks in one step (keyboard on desktop, tap on mobile).
  await activateButton(page, testInfo, 'Enable Agent access', agentSection)
  await expect(headerBadge).toHaveText('Personal & Team')
  await expect(agentSection.getByRole('checkbox')).toHaveCount(0)
  await expect(agentSection.getByText('No access tokens yet.', { exact: true })).toBeVisible()

  // Verify D1 state: 2 active profiles, 1 active connection with 2 members, and staged secrets wiped.
  const snapshot = await (await page.request.get('/__fixtures/snapshot', { maxRetries: 1 })).json()
  expect(snapshot.profiles.filter((row: { revoked_at: string | null }) => !row.revoked_at)).toHaveLength(2)
  expect(snapshot.connections.filter((row: { revoked_at: string | null }) => !row.revoked_at)).toHaveLength(1)
  expect(snapshot.connectionMembers.filter((row: { revoked_at: string | null }) => !row.revoked_at)).toHaveLength(2)
  for (const staged of snapshot.setupTargets as Array<{ encrypted_refresh_token: string }>) {
    expect(staged.encrypted_refresh_token).toBe('')
  }

  // Check responsive layout at narrow mobile widths and desktop width.
  const initialViewport = page.viewportSize()!
  for (const width of testInfo.project.name === 'webkit-mobile' ? [320, 375] : [1280]) {
    await page.setViewportSize({ ...initialViewport, width })
    await checkNoHorizontalOverflow(page)
    const remove = agentSection.getByRole('button', { name: 'Remove Personal' })
    const buttonBounds = (await remove.boundingBox())!
    const rowBounds = (await remove.locator('..').boundingBox())!
    expect(buttonBounds.height).toBeGreaterThanOrEqual(44)
    expect(rowBounds.x + rowBounds.width - buttonBounds.x - buttonBounds.width).toBeLessThan(2)
  }
  await page.setViewportSize(initialViewport)

  if (screenshotDir) {
    await agentSection.scrollIntoViewIfNeeded()
    await page.screenshot({ path: `${screenshotDir}/${testInfo.project.name}-mixed-after.png`, scale: 'css' })
  }

  // Create one PAT covering both notebooks.
  await agentSection.getByLabel('Token name', { exact: true }).fill('Combined desktop agent')
  await activateButton(page, testInfo, 'Create token', agentSection)
  const pat = await agentSection.getByLabel('New access token', { exact: true }).inputValue()
  expect(pat).toMatch(/^rvl_/)
  await expect(agentSection.getByText('Combined desktop agent', { exact: true })).toBeVisible()

  // Call MCP tools over the combined PAT.
  const workspaces = await callMcp(page, pat, 'tools/call', { name: 'list_workspaces', arguments: {} })
  expect(workspaces.status).toBe(200)
  expect(workspaces.data).toMatchObject({
    workspaces: [
      { workspace: 'personal', provider: 'dropbox' },
      { workspace: 'team', provider: 'onedrive' },
    ],
  })

  const listed = await callMcp(page, pat, 'tools/call', { name: 'list_days', arguments: { workspace: 'all' } })
  expect(listed.status).toBe(200)
  expect(listed.payload?.result?.isError, JSON.stringify(listed.payload)).not.toBe(true)
  const days = (listed.data?.days ?? []) as Array<{ workspace: string; day_id: string }>
  expect(days, JSON.stringify(listed.data)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ workspace: 'personal', day_id: '2024-01-03' }),
      expect.objectContaining({ workspace: 'team', day_id: '2026-11-20' }),
    ]),
  )

  // Write without workspace is rejected on a two-notebook connection.
  const missingDest = await callMcp(page, pat, 'tools/call', {
    name: 'add_to_day',
    arguments: { day_id: '2026-11-20', content_md: 'Should be rejected' },
  })
  expect(missingDest.status).toBe(200)
  expect(missingDest.payload?.result?.isError).toBe(true)
  expect(missingDest.payload?.result?.content?.[0]?.text ?? '').toMatch(/workspace/i)

  // Explicit Team write succeeds.
  const writeDayId = testInfo.project.name === 'webkit-mobile' ? '2026-11-22' : '2026-11-21'
  const teamWrite = await callMcp(page, pat, 'tools/call', {
    name: 'add_to_day',
    arguments: {
      workspace: 'team',
      day_id: writeDayId,
      content_md: 'Added via combined PAT',
      operation_id: `e2e-team-${testInfo.project.name}-${Date.now()}`,
    },
  })
  expect(teamWrite.status).toBe(200)
  expect(teamWrite.payload?.result?.isError, JSON.stringify(teamWrite.payload)).not.toBe(true)
  expect(teamWrite.data).toMatchObject({
    workspace: 'team',
    day_id: writeDayId,
  })

  // OAuth consent names both notebooks, and the issued token accesses both.
  const base = new URL(page.url()).origin
  const redirect = `http://127.0.0.1:${Number(new URL(base).port) + 1}/callback`
  const registered = await page.request.post('/api/mcp/oauth/register', {
    data: { client_name: 'Two-workspace OAuth client', redirect_uris: [redirect], token_endpoint_auth_method: 'none' },
  })
  expect(registered.status()).toBe(201)
  const { client_id: clientId } = await registered.json()
  const verifier = 'two-workspace-oauth-verifier-with-enough-entropy-1234567890'
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirect,
    state: 'two-ws-state',
    scope: 'notes:read notes:write',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: `${base}/mcp`,
  })
  await page.goto(`/api/mcp/oauth/authorize?${params}`)
  await expect(page.getByRole('heading', { name: 'Allow Two-workspace OAuth client?' })).toBeVisible()
  await expect(page.getByText(/Dropbox · fixture@example\.test/)).toBeVisible()
  await expect(page.getByText(/OneDrive · ari@aitechnologies\.it · Team test notebook/)).toBeVisible()
  await checkNoHorizontalOverflow(page)
  await page.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(page).toHaveURL(/\/callback\?/, { timeout: 5000 })
  const code = new URL(page.url()).searchParams.get('code')!
  const tokenResponse = await page.request.post(`${base}/api/mcp/oauth/token`, {
    form: {
      grant_type: 'authorization_code',
      client_id: clientId,
      redirect_uri: redirect,
      code,
      code_verifier: verifier,
      resource: `${base}/mcp`,
    },
  })
  expect(tokenResponse.status()).toBe(200)
  const oauth = await tokenResponse.json()
  const oauthWorkspaces = await callMcp(page, oauth.access_token, 'tools/call', {
    name: 'list_workspaces',
    arguments: {},
  })
  expect(oauthWorkspaces.status).toBe(200)
  expect((oauthWorkspaces.data?.workspaces as unknown[]).length).toBe(2)

  // Return to Settings and remove Team independently: Personal stays active on both PAT and OAuth.
  await page.goto('/settings')
  page.once('dialog', (dialog) => dialog.accept())
  await activateButton(page, testInfo, 'Remove Team', agentSection)
  await expect(headerBadge).toHaveText('Personal only')
  const combinedTokenRow = agentSection.getByRole('listitem').filter({ hasText: 'Combined desktop agent' })
  await expect(combinedTokenRow.getByText('Personal only', { exact: true })).toBeVisible()

  const patAfterRemoval = await callMcp(page, pat, 'tools/call', { name: 'list_workspaces', arguments: {} })
  expect(patAfterRemoval.status).toBe(200)
  expect(patAfterRemoval.data).toMatchObject({
    workspaces: [{ workspace: 'personal', provider: 'dropbox' }],
  })

  const rejectedTeamRead = await callMcp(page, pat, 'tools/call', {
    name: 'get_day',
    arguments: { workspace: 'team', day_id: '2026-11-20' },
  })
  expect(rejectedTeamRead.status).toBe(200)
  expect(rejectedTeamRead.payload?.result?.isError).toBe(true)

  const oauthAfterRemoval = await callMcp(page, oauth.access_token, 'tools/call', {
    name: 'list_workspaces',
    arguments: {},
  })
  expect(oauthAfterRemoval.status).toBe(200)
  expect(oauthAfterRemoval.data).toMatchObject({
    workspaces: [{ workspace: 'personal', provider: 'dropbox' }],
  })

  // Re-enabling Team creates a new connection and never revives Team on the old PAT.
  await activateButton(page, testInfo, 'Add Team', agentSection)
  await expect(headerBadge).toHaveText('Personal & Team')
  const oldPatStillPersonalOnly = await callMcp(page, pat, 'tools/call', { name: 'list_workspaces', arguments: {} })
  expect(oldPatStillPersonalOnly.status).toBe(200)
  expect(oldPatStillPersonalOnly.data).toMatchObject({
    workspaces: [{ workspace: 'personal', provider: 'dropbox' }],
  })

  // The new connection's token also loses Team access when Team is removed.
  await agentSection.getByLabel('Token name', { exact: true }).fill('Before removing Team again')
  await activateButton(page, testInfo, 'Create token', agentSection)
  const newPat = await agentSection.getByLabel('New access token', { exact: true }).inputValue()
  page.once('dialog', (dialog) => dialog.accept())
  await activateButton(page, testInfo, 'Remove Team', agentSection)
  await expect(headerBadge).toHaveText('Personal only')
  const newPatAfterRemoval = await callMcp(page, newPat, 'tools/call', {
    name: 'list_workspaces',
    arguments: {},
  })
  expect(newPatAfterRemoval.status).toBe(200)
  expect(newPatAfterRemoval.data).toMatchObject({
    workspaces: [{ workspace: 'personal', provider: 'dropbox' }],
  })
})

test('Same-account OneDrive folders: two distinct profiles, same-date reads, and scoped Team target change', async ({ page }, testInfo) => {
  expect((await page.request.post('/__fixtures/new')).ok()).toBe(true)
  await routeOneDriveBrowserAuthAndGraph(page)

  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: /^(Workspaces|Cloud sync)$/ })).toBeVisible()
  test.skip((await page.locator('#settings-agent-access').count()) === 0, 'Single-notebook build')

  // Connect Personal to OneDrive (/Rivolo -> personal-fixture-folder).
  await page.getByRole('button', { name: /^OneDrive / }).click()
  await page.getByRole('button', { name: 'Connect OneDrive', exact: true }).click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.locator('#settings-agent-access').getByLabel('Include Personal in Agent access')).toBeChecked()

  // Switch to Team and connect to OneDrive (/Team test notebook) under the same Microsoft account.
  await page.evaluate(() => {
    // Focus the folder field as soon as it opens, before the next paint.
    const observer = new MutationObserver(() => {
      const field = document.querySelector<HTMLInputElement>('#settings-sync form input[inputmode="url"]')
      if (!field) return
      observer.disconnect()
      field.focus()
    })
    observer.observe(document.body, { childList: true, subtree: true })
  })
  await page.locator('#settings-sync').getByRole('button', { name: /^Team/ }).click()
  const teamFolder = page.getByLabel('OneDrive folder link or path')
  await expect(teamFolder).toBeVisible()
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  }))
  await expect(teamFolder).toBeFocused()
  await teamFolder.fill('/Team test notebook')
  await expect(teamFolder).toHaveValue('/Team test notebook')
  await page.getByRole('button', { name: 'Connect Team OneDrive', exact: true }).click()
  await expect(page).toHaveURL(/\/settings$/)

  const agentSection = page.locator('#settings-agent-access')
  const headerBadge = agentSection.locator('> div').first().locator('span').last()
  await expect(agentSection.getByLabel('Include Personal in Agent access')).toBeChecked()
  await expect(agentSection.getByLabel('Include Team in Agent access')).toBeChecked()
  await activateButton(page, testInfo, 'Enable Agent access', agentSection)
  await expect(headerBadge).toHaveText('Personal & Team')
  const workspaces = page.getByRole('region', { name: 'Workspaces' })
  await expect(workspaces.getByText('Agent access is enabled for Team.')).toHaveCount(0)
  const tokenName = agentSection.getByRole('textbox', { name: 'Token name', exact: true })
  await expect(agentSection.getByText('No access tokens yet.')).toBeVisible()
  await tokenName.fill('Same-account OneDrive PAT')
  const agentReloads: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === 'GET' && ['/api/mcp/status', '/api/mcp/tokens'].includes(path)) {
      agentReloads.push(path)
    }
  })

  const teamRow = workspaces.getByRole('button', { name: /^Team/ })
  await activateButton(page, testInfo, /^Team/, workspaces)
  await expect(teamRow).toHaveAttribute('aria-expanded', 'false')
  await activateButton(page, testInfo, /^Team/, workspaces)
  await expect(teamRow).toHaveAttribute('aria-expanded', 'true')
  await activateButton(page, testInfo, /^Personal/, workspaces)
  await expect(workspaces.getByRole('button', { name: /^Personal/ })).toHaveAttribute('aria-expanded', 'true')
  await expect(workspaces.getByText('Agent access is enabled for Personal.')).toHaveCount(0)
  await expect(tokenName).toHaveValue('Same-account OneDrive PAT')
  await activateButton(page, testInfo, /^Team/, workspaces)
  await expect(teamRow).toHaveAttribute('aria-expanded', 'true')
  await expect(tokenName).toHaveValue('Same-account OneDrive PAT')
  expect(agentReloads).toEqual([])

  // Two distinct OneDrive profiles exist under one Microsoft account.
  const snapshot = await (await page.request.get('/__fixtures/snapshot')).json()
  const activeOneDrive = (snapshot.profiles as Array<{ provider: string; revoked_at: string | null }>).filter(
    (row) => row.provider === 'onedrive' && !row.revoked_at,
  )
  expect(activeOneDrive).toHaveLength(2)

  // Single PAT reads same-date notes from both folders without collision.
  await activateButton(page, testInfo, 'Create token', agentSection)
  const pat = await agentSection.getByLabel('New access token', { exact: true }).inputValue()
  const listed = await callMcp(page, pat, 'tools/call', { name: 'list_days', arguments: { workspace: 'all' } })
  expect(listed.status).toBe(200)
  expect(listed.payload?.result?.isError, JSON.stringify(listed.payload)).not.toBe(true)
  const sameDate = ((listed.data?.days ?? []) as Array<{ workspace: string; day_id: string }>).filter(
    (day) => day.day_id === '2026-11-20',
  )
  expect(sameDate.map((day) => day.workspace).sort(), JSON.stringify(listed.data)).toEqual(['personal', 'team'])

  // Changing Team's OneDrive folder removes only Team from Agent access; Personal keeps working.
  await page.getByRole('button', { name: /^OneDrive / }).click()
  await page.getByLabel('Shared folder link or OneDrive folder path').fill('/Another team folder')
  const removeAndSave = page.getByRole('button', { name: 'Remove Team from Agent access & save', exact: true })
  await expect(removeAndSave).toBeVisible()
  page.once('dialog', (dialog) => dialog.accept())
  await removeAndSave.click()

  await expect(headerBadge).toHaveText('Personal only')
  const afterTeamChange = await callMcp(page, pat, 'tools/call', { name: 'list_workspaces', arguments: {} })
  expect(afterTeamChange.status).toBe(200)
  expect(afterTeamChange.data).toMatchObject({
    workspaces: [{ workspace: 'personal', provider: 'onedrive' }],
  })
  await checkNoHorizontalOverflow(page)
})
