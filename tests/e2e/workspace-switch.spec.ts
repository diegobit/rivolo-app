import { expect, test, type Page } from 'playwright/test'
import { writeNotebookAttribution } from '../../src/lib/oneDriveBlame'
import { waitForPersistedContent } from './helpers/persisted'

test.use({ serviceWorkers: 'block' })

// Switching between two connected OneDrive workspaces. Only Microsoft's
// sign-in, Graph and the relay socket are simulated; the app, its stores,
// the exchange and the cookies are real.
const folders = {
  '/v1.0/me/drive/root:/Rivolo': { id: 'personal-folder', name: 'Rivolo' },
  '/v1.0/me/drive/root:/Team': { id: 'team-folder', name: 'Team' },
} as const

// Each workspace's relay socket, the days edited remotely, and a download
// held open to switch while it is in flight.
type Remote = { sockets: Map<string, { send: (message: string) => void }>; edits: Map<string, string>; hold: Promise<void> | null }

const routeOneDrive = async (page: Page, graphCalls: string[], remote: Remote) => {
  // The relay's ticket comes from Pages, which checks the folder with Graph on
  // the server side; the socket itself is simulated below.
  await page.route('**/api/onedrive/daily-events', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const { folder } = route.request().postDataJSON() as { folder: string }
    return route.fulfill({ json: { ticket: `ticket-${folder.split('/').pop()}` } })
  })
  await page.routeWebSocket('wss://**/api/onedrive/daily-events?**', (socket) => {
    remote.sockets.set(new URL(socket.url()).searchParams.get('ticket')!.replace('ticket-', ''), socket)
    socket.send(JSON.stringify({ type: 'ready' }))
    socket.onMessage((message) => { if (message === 'ping') socket.send('pong') })
  })
  await page.context().route('https://login.microsoftonline.com/common/oauth2/v2.0/authorize?**', (route) => {
    // The full-page sign-in replaces the document and its relay sockets.
    remote.sockets.clear()
    const url = new URL(route.request().url())
    const callback = new URL(url.searchParams.get('redirect_uri')!)
    callback.searchParams.set('state', url.searchParams.get('state')!)
    callback.searchParams.set('code', 'fixture-onedrive-code')
    return route.fulfill({ contentType: 'text/html', body: `<script>location.replace(${JSON.stringify(callback.href)})</script>` })
  })
  // Each notebook holds eleven months with four days each, in year/month
  // folders like a real daily notebook. A day edited remotely gets a new eTag.
  const months = Array.from({ length: 11 }, (_, index) => String(index + 1).padStart(2, '0'))
  const item = (id: string, name: string, parent: string, extra: object = {}) =>
    ({ id, name, eTag: `${id}-${remote.edits.has(id) ? 'v2' : 'v1'}`, parentReference: { driveId: 'fixture-drive', id: parent }, ...extra })
  const dayItem = (folder: string, day: string) => item(`${folder}-${day}`, `${day}.md`, `${folder}-${day.slice(0, 7)}`,
    { file: {}, '@microsoft.graph.downloadUrl': `https://fixture-download.test/${folder}/${day}` })
  const listing = (id: string) => {
    for (const { id: folder } of Object.values(folders)) {
      if (id === folder) return [item(`${folder}-2026`, '2026', folder, { folder: {} })]
      if (id === `${folder}-2026`) return months.map((month) => item(`${folder}-2026-${month}`, month, `${folder}-2026`, { folder: {} }))
      const month = id.startsWith(`${folder}-2026-`) ? id.slice(`${folder}-2026-`.length) : null
      if (month && months.includes(month)) return ['03', '10', '17', '24'].map((day) => dayItem(folder, `2026-${month}-${day}`))
    }
    return null
  }
  await page.context().route('https://fixture-download.test/**', async (route) => {
    const [, folder, day] = new URL(route.request().url()).pathname.split('/')
    if (remote.edits.has(`${folder}-${day}`) && remote.hold) await remote.hold
    const text = remote.edits.get(`${folder}-${day}`) ?? `${folder === 'team-folder' ? 'Team' : 'Personal'} note on ${day}`
    const markdown = `<!-- day:${day} -->\n${day}\n---\n\n${text}\n`
    const body = day === '2026-11-24' && !remote.edits.has(`${folder}-${day}`)
      ? await writeNotebookAttribution(markdown, new Map([[day, [{
        author: folder === 'team-folder' ? 'Casey Teammate' : 'Alex Personal', date: '2026-11-25',
      }]]]))
      : markdown
    return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, body })
  })
  await page.context().route('https://graph.microsoft.com/**', async (route) => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname)
    graphCalls.push(path)
    // Microsoft Graph answers in roughly this time from a browser.
    await new Promise((resolve) => setTimeout(resolve, 150))
    if (path === '/v1.0/me') return route.fulfill({ json: { id: 'browser-onedrive-account', displayName: 'Ari Fixture', mail: 'ari@example.test' } })
    const named = folders[path as keyof typeof folders]
    if (named) return route.fulfill({ json: { ...named, eTag: 'e', folder: {}, parentReference: { driveId: 'fixture-drive', id: 'root' } } })
    for (const { id, name } of Object.values(folders)) {
      if (path === `/v1.0/drives/fixture-drive/items/${id}`) return route.fulfill({ json: { id, name, eTag: 'e', folder: {}, parentReference: { driveId: 'fixture-drive', id: 'root' } } })
    }
    const listed = path.match(/^\/v1\.0\/drives\/fixture-drive\/items\/([^/]+)\/children$/)
    const children = listed ? listing(listed[1]) : null
    if (children) return route.fulfill({ json: { value: children } })
    const byPath = path.match(/^\/v1\.0\/drives\/fixture-drive\/items\/([^/:]+):\/\d{4}\/\d{2}\/(\d{4}-\d{2}-\d{2})\.md$/)
    if (byPath) return route.fulfill({ json: dayItem(byPath[1], byPath[2]) })
    if (path === '/v1.0/drives/fixture-drive/items/root') return route.fulfill({ json: { id: 'root', name: 'root', folder: {}, parentReference: { driveId: 'fixture-drive' } } })
    return route.fulfill({ status: 404, json: { error: { code: 'itemNotFound' } } })
  })
}

const connectWorkspaces = async (page: Page, { waitForPersonalSync = false } = {}) => {
  // Personal connects from its Workspaces row; Team from its own row.
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: /^(Workspaces|Cloud sync)$/ })).toBeVisible()
  test.skip(await page.getByRole('heading', { name: 'Workspaces', exact: true }).count() === 0, 'Single-notebook build')
  await page.locator('#settings-sync').getByRole('button', { name: /^OneDrive / }).click()
  await page.getByRole('button', { name: 'Connect OneDrive', exact: true }).click()
  await expect(page).toHaveURL(/\/settings$/)
  if (waitForPersonalSync) {
    // Team sign-in unloads the page. Finish Personal's first sync so its
    // verified folder can reconnect to the relay after the redirect.
    await expect(page.locator('#settings-sync').getByRole('button', { name: /^Personal/ })).toContainText('synced just now')
  }
  await page.locator('#settings-sync').getByRole('button', { name: /^Team/ }).click()
  await page.getByLabel('OneDrive folder link or path').fill('/Team')
  await page.getByRole('button', { name: 'Connect Team OneDrive' }).click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.locator('#settings-sync').getByRole('button', { name: /^Team/ })).toContainText('OneDrive')
  // Keep the new connection's first sync alive while leaving Settings.
  await page.getByRole('link', { name: 'Back', exact: true }).click()
}

test('switching between two connected OneDrive workspaces', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'Measured on the desktop chooser')
  test.setTimeout(60_000)
  const graphCalls: string[] = []
  const pulls: string[] = []
  const remote: Remote = { sockets: new Map(), edits: new Map(), hold: null }
  page.on('console', (message) => {
    if (message.text().includes('auto-pull:trigger')) pulls.push(message.text())
    if (message.text().startsWith('PERF')) console.log(message.text())
  })
  await routeOneDrive(page, graphCalls, remote)
  await connectWorkspaces(page, { waitForPersonalSync: true })

  await expect(page.locator('.cm-content').filter({ hasText: 'Team note on 2026-11-24' })).toBeVisible({ timeout: 20000 })
  await expect.poll(() => [...remote.sockets.keys()].sort()).toEqual(['personal-folder', 'team-folder'])
  await page.waitForTimeout(3000)
  const results: string[] = []
  // Editors torn down while a switch settles: each reload of the timeline
  // rebuilds them, which is the flicker of the line authors.
  await page.evaluate(() => {
    const counter = window as unknown as { editorsRemoved: number }
    counter.editorsRemoved = 0
    new MutationObserver((records) => {
      for (const record of records) for (const node of record.removedNodes) {
        if (node instanceof HTMLElement && (node.matches('.cm-editor') || node.querySelector('.cm-editor'))) counter.editorsRemoved += 1
      }
    }).observe(document.body, { childList: true, subtree: true })
  })
  for (const target of ['Personal', 'Team', 'Personal', 'Team']) {
    graphCalls.length = 0
    pulls.length = 0
    await page.evaluate(() => { (window as unknown as { editorsRemoved: number }).editorsRemoved = 0 })
    await page.getByRole('button', { name: /^Change workspace/ }).click()
    const choice = page.getByRole('menuitemradio', { name: new RegExp(`^${target}`) })
    await choice.waitFor()
    await page.waitForTimeout(400)
    await page.evaluate(() => {
      const w = window as unknown as { longTasks: number[] }
      w.longTasks = []
      new PerformanceObserver((list) => { for (const entry of list.getEntries()) w.longTasks.push(Math.round(entry.duration)) }).observe({ type: 'longtask' })
    })
    const started = Date.now()
    await choice.click()
    await expect(page.getByRole('button', { name: `Change workspace · ${target}` })).toBeVisible()
    const switched = Date.now() - started
    await expect(page.locator('.cm-content').filter({ hasText: `${target} note on 2026-11-24` })).toBeVisible()
    const shown = Date.now() - started
    // Author badges disappearing and returning while the switch settles.
    const blinks = await page.evaluate(async () => {
      let drops = 0
      let last = document.querySelectorAll('.cm-blame-start').length
      for (let index = 0; index < 60; index++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        const now = document.querySelectorAll('.cm-blame-start').length
        if (now < last) drops += 1
        last = now
      }
      return { drops, badges: last }
    })
    const rebuilt = await page.evaluate(() => (window as unknown as { editorsRemoved: number }).editorsRemoved)
    results.push(`${target}: switched in ${switched} ms, shown in ${shown} ms, ${rebuilt} editors rebuilt`)
    // Both workspaces stay current: a switch asks OneDrive nothing, runs no
    // sync pass, and the line authors never disappear.
    expect(graphCalls, `Graph requests switching to ${target}`).toEqual([])
    expect(pulls, `sync passes switching to ${target}`).toEqual([])
    expect(blinks.drops, `author badges dropping after switching to ${target}`).toBe(0)
    // Personal notes have a single author, so only Team shows line authors.
    if (target === 'Team') expect(blinks.badges, 'author badges shown in Team').toBeGreaterThan(0)
    else expect(blinks.badges, 'author badges shown in Personal').toBe(0)
    await expect(page.getByRole('button', { name: 'Authors', exact: true })).toHaveCount(target === 'Team' ? 1 : 0)
  }
  // Switching back right after arriving, while the arrival's sync runs.
  for (const [first, back] of [['Personal', 'Team'], ['Team', 'Personal']]) {
    await page.getByRole('button', { name: /^Change workspace/ }).click()
    await page.getByRole('menuitemradio', { name: new RegExp(`^${first}`) }).click()
    await expect(page.locator('.cm-content').filter({ hasText: `${first} note on 2026-11-24` })).toBeVisible()
    pulls.length = 0
    const started = Date.now()
    await page.getByRole('button', { name: /^Change workspace/ }).click()
    await page.getByRole('menuitemradio', { name: new RegExp(`^${back}`) }).click()
    await expect(page.locator('.cm-content').filter({ hasText: `${back} note on 2026-11-24` })).toBeVisible()
    results.push(`back to ${back} right away: shown in ${Date.now() - started} ms`)
    await page.waitForTimeout(3000)
    expect(pulls, `sync passes switching back to ${back}`).toEqual([])
  }
  testInfo.annotations.push({ type: 'switch timings', description: results.join(' | ') })
  console.log(`SWITCH ${results.join(' | ')}`)

  // A teammate edits a Team day while Personal is shown. Team's live updates
  // stay connected in the background and pull the change. The person opens
  // Team while that download is still in flight: the change appears once it
  // lands, with no catch-up pass.
  await expect(page.getByRole('button', { name: 'Change workspace · Personal' })).toBeVisible()
  remote.edits.set('team-folder-2026-11-24', 'Team note edited by a teammate')
  let release!: () => void
  remote.hold = new Promise((resolve) => { release = resolve })
  remote.sockets.get('team-folder')!.send(JSON.stringify({ type: 'day-changed', item: '/drives/fixture-drive/items/team-folder-2026-11-24', dayId: '2026-11-24', revision: 'v2', sender: 'teammate' }))
  await page.waitForTimeout(1500)
  pulls.length = 0
  await page.getByRole('button', { name: /^Change workspace/ }).click()
  await page.getByRole('menuitemradio', { name: /^Team/ }).click()
  await expect(page.locator('.cm-content').filter({ hasText: 'Team note on 2026-11-24' })).toBeVisible()
  release()
  await expect(page.locator('.cm-content').filter({ hasText: 'Team note edited by a teammate' })).toBeVisible()
  await page.waitForTimeout(1000)
  expect(pulls).toEqual([])
})

test('All shows Team authors on demand after switching from Personal', async ({ page, isMobile }) => {
  if (!isMobile) await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }))
  await routeOneDrive(page, [], { sockets: new Map(), edits: new Map(), hold: null })
  await connectWorkspaces(page)

  const chooser = page.getByRole('button', { name: /^Change workspace/ })
  const switchTo = async (name: string, shortcut: string) => {
    if (isMobile) {
      await chooser.tap()
      await page.getByRole('menuitemradio', { name: new RegExp(`^${name}`) }).tap()
    } else {
      await page.keyboard.press('Meta+Shift+s')
      // The shortcut must still work if the panel has not received focus.
      await page.getByRole('menu', { name: 'Switch workspace' }).waitFor()
      await expect(page.getByRole('menuitemradio', { name: new RegExp(`^${name}`) })).toHaveAttribute('aria-keyshortcuts', shortcut.toUpperCase())
      await page.getByRole('link', { name: 'Home', exact: true }).focus()
      await page.keyboard.press(shortcut)
    }
    await expect(chooser).toHaveAccessibleName(`Change workspace · ${name}`)
  }
  await expect(page.getByText('Team note on 2026-11-24', { exact: true })).toBeVisible()
  await switchTo('Personal', 'p')
  await expect(page.getByText('Personal note on 2026-11-24', { exact: true })).toBeVisible()
  await switchTo('All', 'a')

  const all = page.getByRole('region', { name: 'All workspaces, read-only timeline' })
  await expect(all.getByText('Personal note on 2026-11-24')).toBeVisible()
  await expect(all.getByText('Team note on 2026-11-24')).toBeVisible()
  const teamAuthor = all.getByRole('button', { name: /^Casey Teammate/ }).first()
  const authors = page.getByRole('button', { name: /^Authors/ })
  const openMobileMenu = () => page.getByRole('button', { name: 'Menu', exact: true }).tap()
  const closeMobileMenu = () => page.locator('.mobile-menu-scrim').tap({ position: { x: 20, y: 100 } })
  if (isMobile) {
    await expect(teamAuthor).toHaveCount(0)
    await openMobileMenu()
    await authors.tap()
    await closeMobileMenu()
  }
  await expect(teamAuthor).toBeVisible()
  await expect(all.getByRole('button', { name: /^Alex Personal/ })).toHaveCount(0)
  await teamAuthor[isMobile ? 'tap' : 'click']()
  await expect(all.getByRole('dialog', { name: 'Line author details' })).toContainText('Nov 25, 2026')
  await page.getByRole('button', { name: 'Close author details' })[isMobile ? 'tap' : 'click']()
  if (isMobile) {
    await page.setViewportSize({ width: 320, height: 650 })
    await expect(teamAuthor).toBeVisible()
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  }
  if (isMobile) await openMobileMenu()
  await expect(authors).toHaveAttribute('aria-pressed', 'true')
  await authors[isMobile ? 'tap' : 'click']()
  await expect(authors).toHaveAttribute('aria-pressed', 'false')
  if (isMobile) await closeMobileMenu()
  await expect(teamAuthor).toHaveCount(0)
  await switchTo('Team', 't')
})

test('AIT OpenAI keeps managed settings in Basic and asks before sending Personal context', async ({ page, isMobile }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: /^(Workspaces|Cloud sync)$/ })).toBeVisible()
  test.skip(await page.getByRole('heading', { name: 'Workspaces', exact: true }).count() === 0, 'Single-notebook build')
  const assistantSettings = page.locator('#settings-ai')
  expect((await page.request.post('/__fixtures/new?ait=1')).ok()).toBe(true)
  await routeOneDrive(page, [], { sockets: new Map(), edits: new Map(), hold: null })
  await page.goto('/')
  await page.getByRole('button', { name: /Start Today$/ })[isMobile ? 'tap' : 'click']()
  const personalNote = page.locator('.cm-content[contenteditable="true"]').first()
  await personalNote.fill('Synthetic Personal note for the assistant')
  await personalNote.blur()
  await waitForPersistedContent(page, saved => saved.days.some(day => day.content_md.includes('Synthetic Personal note')))
  await page.goto('/settings')
  const assistant = assistantSettings.getByRole('button', { name: /^AIT OpenAI/ })
  const model = assistantSettings.getByRole('textbox', { name: 'Model ID', exact: true })
  const thinking = assistantSettings.getByRole('combobox', { name: 'Thinking', exact: true })
  const activate = isMobile ? 'tap' : 'click'
  if (isMobile) await page.setViewportSize({ width: 320, height: 650 })
  await expect(assistant).toContainText('Sign-in needed')
  await assistant[activate]()
  await expect(assistantSettings.getByRole('link', { name: 'Connect OneDrive with your AIT work email' })).toBeVisible()
  await expect(model).toHaveCount(0)
  await page.locator('#settings-sync').getByRole('button', { name: /^OneDrive / }).click()
  await page.getByRole('button', { name: 'Connect OneDrive', exact: true }).click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(assistant).toContainText('GPT-6.1 Terra · Model default')
  await expect(assistantSettings.getByRole('heading', { name: 'LLM Provider', exact: true })).toBeVisible()
  const layout = await assistant.getByText('GPT-6.1 Terra · Model default', { exact: true }).evaluate((element) => {
    // A sync notice can move the row. Measure all three elements together.
    const row = element.closest('button')
    const label = Array.from(row?.querySelectorAll('span') ?? []).find((span) => span.textContent === 'AIT OpenAI')
    if (!row || !label) throw new Error('AIT OpenAI row label is missing')
    const text = document.createRange()
    text.selectNodeContents(element)
    const summary = text.getBoundingClientRect()
    const title = label.getBoundingClientRect()
    return { summaryTop: summary.top, summaryRight: summary.right, labelTop: title.top, labelBottom: title.bottom, rowRight: row.getBoundingClientRect().right }
  })
  if (isMobile) expect(layout.summaryTop).toBeGreaterThanOrEqual(layout.labelBottom)
  else {
    expect(Math.abs(layout.summaryTop - layout.labelTop)).toBeLessThan(8)
    expect(layout.rowRight - layout.summaryRight).toBeLessThan(52)
  }
  const directProviders = assistantSettings.getByRole('button', { name: /^(Gemini|Claude|OpenAI|OpenAI-compatible) / })
  await expect(directProviders).toHaveCount(0)
  const syncSettings = page.locator('#settings-sync')
  const otherSyncProviders = syncSettings.getByRole('button', { name: /^(Dropbox|Google Drive) / })
  await expect(otherSyncProviders).toHaveCount(0)
  await syncSettings.getByRole('button', { name: /^OneDrive / })[activate]()
  await page.getByRole('button', { name: 'Advanced', exact: true })[activate]()
  await expect(directProviders).toHaveCount(4)
  await expect(otherSyncProviders).toHaveCount(2)
  await page.getByRole('button', { name: 'Basic', exact: true })[activate]()
  await expect(directProviders).toHaveCount(0)
  await expect(otherSyncProviders).toHaveCount(0)
  if (isMobile) {
    await assistant.tap()
  } else {
    await assistant.focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await expect(model).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(thinking).toBeFocused()
  }
  await expect(model).toHaveValue('')
  await expect(model).toHaveAttribute('placeholder', 'gpt-6.1-terra')
  await expect(thinking).toHaveValue('default')
  await expect(assistantSettings.getByRole('button', { name: 'Use AIT OpenAI', exact: true })).toHaveCount(0)
  if (isMobile) {
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
    const modelBounds = (await model.boundingBox())!
    const thinkingBounds = (await thinking.boundingBox())!
    expect(modelBounds.height).toBeGreaterThanOrEqual(44)
    expect(thinkingBounds.height).toBeGreaterThanOrEqual(44)
    expect(thinkingBounds.y).toBeGreaterThanOrEqual(modelBounds.y + modelBounds.height)
    await thinking.tap()
  }

  await thinking.selectOption('none')
  await expect(assistant).toContainText('GPT-6.1 Terra · Off')
  await model[activate]()
  await model.fill('gpt-6.2-sol')
  await model.press('Enter')
  await expect(assistant).toContainText('GPT-6.2 Sol · Model default')
  await expect(thinking.locator('option[value="none"]')).toHaveCount(0)
  await thinking.selectOption('low')
  await expect(assistant).toContainText('GPT-6.2 Sol · Low')

  await page.reload()
  await expect(assistant).toContainText('GPT-6.2 Sol · Low')
  await assistant[activate]()
  await expect(model).toHaveValue('gpt-6.2-sol')
  await expect(thinking).toHaveValue('low')
  await model.fill('')
  await assistant[activate]()
  await expect(assistant).toContainText('GPT-6.1 Terra · Low')
  await assistant[activate]()
  await expect(model).toHaveValue('')
  await model.fill('  gpt-4.1-mini  ')
  await model.press('Tab')
  await expect(assistant).toContainText('gpt-4.1-mini')
  await expect(thinking).toHaveCount(0)
  await page.reload()
  await assistant[activate]()
  await expect(model).toHaveValue('gpt-4.1-mini')

  await page.goto('/')
  await expect(page.locator('.cm-content').first()).toBeVisible()
  if (!isMobile) await page.getByRole('button', { name: 'Chat', exact: true }).click()
  const composer = page.getByPlaceholder('Ask Rivolo')
  await composer.fill('Summarize my notebook')
  const send = () => page.getByRole('button', { name: 'Send', exact: true })[isMobile ? 'tap' : 'click']()
  const requests: string[] = []
  page.on('request', request => { if (request.url().endsWith('/api/ait-assistant/responses')) requests.push(request.headers().authorization ?? '') })
  page.once('dialog', async (dialog) => {
    expect(dialog.message()).toContain('Personal notes')
    await dialog.dismiss()
  })
  await send()
  await expect(composer).toHaveValue('Summarize my notebook')
  expect(requests).toEqual([])
  page.once('dialog', dialog => dialog.accept())
  await send()
  await expect(page.getByText('AIT fixture answer from gpt-4.1-mini with default thinking.', { exact: true })).toBeVisible()
  expect(requests).toEqual([''])
})
