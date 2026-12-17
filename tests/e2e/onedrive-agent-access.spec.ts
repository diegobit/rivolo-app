import { expect, test, type Page } from 'playwright/test'
import { encodeNotebookDay } from '../../src/lib/notebookDays'
import { today as dayId } from '../../src/test/helpers/dailyCloud'
import { connectDropbox } from './helpers/dropbox'
import { createLiveCloud } from './helpers/liveCloud'
import { connectOneDrive, openProvider, routeOneDrive } from './helpers/oneDrive'
import { pressBetweenSyncs } from './helpers/syncControls'

test.use({ serviceWorkers: 'block' })
test.setTimeout(90_000)

// Owner: giving an agent a OneDrive notebook from Settings, and taking it back.
// Settings, the API, the MCP Worker, its database and the live updates relay are
// the app's own; only Microsoft and Dropbox are simulated.
const section = (page: Page) => page.locator('#settings-agent-access')
const note = (page: Page) => page.locator('.cm-content[contenteditable="true"]').filter({ hasText: 'First' })
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
// Set RIVOLO_ONEDRIVE_SCREENSHOTS to a directory to keep pull request images.
const capture = async (page: Page, name: string) => {
  const directory = process.env.RIVOLO_ONEDRIVE_SCREENSHOTS
  if (!directory) return
  await section(page).scrollIntoViewIfNeeded()
  await page.screenshot({ path: `${directory}/${page.viewportSize()!.width < 700 ? 'mobile' : 'desktop'}-agents-${name}.png` })
}
const openAssistant = async (page: Page) => {
  await page.goto('/settings?tab=assistant')
  await expect(section(page)).toBeVisible()
}
const createToken = async (page: Page) => {
  await section(page).getByLabel('Token name', { exact: true }).fill('Desk agent')
  await section(page).getByRole('button', { name: 'Create token', exact: true }).click()
  return section(page).getByLabel('New access token', { exact: true }).inputValue()
}
const callTool = async (page: Page, token: string, name: string, args: Record<string, unknown>) => {
  const response = await page.request.post('/mcp', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  if (response.status() !== 200) return { status: response.status(), failed: true, text: '' }
  const { result } = await response.json() as { result: { isError?: boolean; content: { text: string }[] } }
  return { status: 200, failed: Boolean(result.isError), text: result.content[0].text }
}
const day = (contentMd: string) => encodeNotebookDay({ dayId, humanTitle: 'Notebook', contentMd })

test('an agent adds to the OneDrive notebook a person has open, until its folder changes', async ({ page }) => {
  const cloud = await createLiveCloud('onedrive', { agents: true })
  try {
    cloud.addDay(dayId, day('First'))
    await cloud.connect(page)
    await openAssistant(page)
    await section(page).getByText('Agent access', { exact: true }).click()
    await capture(page, 'one-ready')
    await section(page).getByRole('button', { name: 'Enable for OneDrive', exact: true }).click()
    await expect(section(page).getByText('No access tokens yet.', { exact: true })).toBeVisible()
    await expect(section(page).getByText('OneDrive folder', { exact: true }).locator('..')).toContainText('Rivolo')
    expect(await fits(page)).toBe(true)
    await capture(page, 'one-enabled')
    const token = await createToken(page)

    const opened = new Promise<void>((resolve) => page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => {
      if (String(payload).includes('"ready"')) resolve()
    })))
    await page.goto('/')
    await expect(note(page)).toContainText('First')
    await opened
    const added = await callTool(page, token, 'add_to_day', { day_id: dayId, content_md: 'Added by the agent', operation_id: 'browser-1' })
    expect(added.text).toContain('"created": false')
    // Well under the three minutes between ordinary checks.
    await expect(note(page)).toContainText('Added by the agent', { timeout: 15_000 })
    await expect(note(page)).toContainText('First')

    // Another folder is another notebook: the agent must not follow, nor stay.
    cloud.graph.addFolder('other', 'Other', 'root')
    // Without the section's hash: Chromium drops clicks while it scrolls there.
    await page.goto('/settings?tab=workspaces')
    await openProvider(page, 'OneDrive')
    const target = page.getByLabel('OneDrive folder path or sharing link', { exact: true })
    await target.fill('/Other')
    const asked: string[] = []
    page.once('dialog', (dialog) => { asked.push(dialog.message()); void dialog.dismiss() })
    await pressBetweenSyncs(page.getByRole('button', { name: 'Disable Agent access & save', exact: true }))
    await expect.poll(() => asked.length).toBe(1)
    expect(asked[0]).toContain('Agent access')
    expect((await callTool(page, token, 'get_day', { day_id: dayId })).failed).toBe(false)
    page.once('dialog', (dialog) => dialog.accept())
    await pressBetweenSyncs(page.getByRole('button', { name: 'Disable Agent access & save', exact: true }))
    await expect.poll(async () => (await callTool(page, token, 'get_day', { day_id: dayId })).status).toBe(401)
    await openAssistant(page)
    await expect(section(page).getByText('Disabled', { exact: true })).toBeVisible()
  } finally {
    await cloud.close()
  }
})

test('agents reach OneDrive beside another workspace only once it is chosen, until it is removed', async ({ page }) => {
  const cloud = await createLiveCloud('onedrive', { agents: true })
  try {
    cloud.addDay(dayId, day('First'))
    await routeOneDrive(page, cloud.graph, `&${cloud.fixture}`)
    await connectDropbox(page, undefined, `onedrive&${cloud.fixture}`)
    // The path the simulated Dropbox reports for this file.
    await page.getByLabel('Dropbox path', { exact: true }).fill('/rivolo/inbox.md')
    await pressBetweenSyncs(page.getByRole('button', { name: 'Save', exact: true }))
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeDisabled()
    await page.goto('/settings?tab=workspaces')
    await page.getByRole('button', { name: 'Add workspace', exact: true }).click()
    await page.getByLabel('Name', { exact: true }).fill('Studio')
    await page.getByRole('button', { name: 'Create workspace', exact: true }).click()
    await page.getByRole('region', { name: 'Workspaces', exact: true }).getByRole('link', { name: /^Studio/ }).click()
    await connectOneDrive(page, /workspace=studio#settings-sync$/)

    // Nothing is offered before a sync has found or made the notebook's folder.
    await openAssistant(page)
    await expect(section(page).getByText('Sync OneDrive once so Rivolo can prepare the daily notebook folder.')).toBeVisible()
    await expect(section(page).getByLabel('Include Studio in Agent access')).toBeDisabled()
    await section(page).getByText('Open sync', { exact: true }).click()
    await openProvider(page, 'OneDrive')
    await pressBetweenSyncs(page.getByRole('button', { name: 'Pull from OneDrive', exact: true }))
    await expect(page.getByRole('button', { name: 'Pull from OneDrive', exact: true })).toBeEnabled()

    await openAssistant(page)
    const include = (name: string) => section(page).getByLabel(`Include ${name} in Agent access`)
    const enable = section(page).getByRole('button', { name: 'Enable Agent access', exact: true })
    await expect(section(page).getByText(/OneDrive · Alice/)).toBeVisible()
    await expect(include('Studio')).toBeEnabled()
    await expect(section(page).getByRole('checkbox', { checked: true })).toHaveCount(0)
    await expect(enable).toBeDisabled()
    expect(await fits(page)).toBe(true)
    await capture(page, 'two-ready')

    // Ready but not chosen: the agent gets only the other workspace.
    await include('Personal').check()
    await capture(page, 'two-one-chosen')
    await enable.click()
    await expect(section(page).getByText('Personal only', { exact: true })).toBeVisible()
    const personalToken = await createToken(page)
    const workspaces = async (token: string) =>
      (JSON.parse((await callTool(page, token, 'list_workspaces', {})).text) as { workspaces: { workspace: string }[] }).workspaces.map(({ workspace }) => workspace)
    expect(await workspaces(personalToken)).toEqual(['personal'])
    expect((await callTool(page, personalToken, 'get_day', { workspace: 'studio', day_id: dayId })).failed).toBe(true)
    expect((await callTool(page, personalToken, 'add_to_day', { workspace: 'studio', day_id: dayId, content_md: 'Not chosen', operation_id: 'browser-0' })).failed).toBe(true)
    expect(cloud.uploads(dayId)).toBe(0)
    page.once('dialog', (dialog) => dialog.accept())
    await section(page).getByRole('button', { name: 'Disable Agent access', exact: true }).click()

    // Starting over asks again, and choosing OneDrive gives it.
    await expect(enable).toBeDisabled()
    await include('Personal').check()
    await include('Studio').check()
    await capture(page, 'two-chosen')
    await enable.click()
    await expect(section(page).getByText('Personal & Studio', { exact: true })).toBeVisible()
    await expect(section(page).getByText('Enabled', { exact: true })).toHaveCount(2)
    for (const width of page.viewportSize()!.width < 700 ? [390, 320] : [1440]) {
      await page.setViewportSize({ ...page.viewportSize()!, width })
      expect(await fits(page)).toBe(true)
      expect((await section(page).getByRole('button', { name: 'Remove Studio', exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44)
    }
    await capture(page, 'two-enabled')
    const token = await createToken(page)
    const write = (workspace: string, operation_id: string) =>
      callTool(page, token, 'add_to_day', { workspace, day_id: dayId, content_md: 'Added by the agent', operation_id })
    expect((await write('studio', 'browser-1')).failed).toBe(false)
    expect(cloud.content(dayId)).toContain('Added by the agent')

    page.once('dialog', (dialog) => dialog.accept())
    await section(page).getByRole('button', { name: 'Remove Studio', exact: true }).click()
    await expect(section(page).getByText('Personal only', { exact: true })).toBeVisible()
    expect((await write('studio', 'browser-2')).failed).toBe(true)
    expect(cloud.uploads(dayId)).toBe(1)
    const listed = await callTool(page, token, 'list_workspaces', {})
    expect(JSON.parse(listed.text)).toMatchObject({ workspaces: [{ workspace: 'personal', provider: 'dropbox' }] })
  } finally {
    await cloud.close()
  }
})

test('OneDrive cannot be given to agents until the deployment allows it', async ({ page }) => {
  await routeOneDrive(page)
  await page.goto('/settings?tab=workspaces#settings-sync')
  await connectOneDrive(page)
  await openAssistant(page)
  await section(page).getByText('Agent access', { exact: true }).click()
  await expect(section(page).getByText('Agent access to OneDrive is not available on this site yet.', { exact: true })).toBeVisible()
  await expect(section(page).getByRole('button', { name: 'Enable for OneDrive', exact: true })).toBeDisabled()
  expect(await fits(page)).toBe(true)
  await capture(page, 'one-unavailable')
})
