import { devices, test, expect, type Page, type Locator } from 'playwright/test'
import { waitForPersistedContent } from './helpers/persisted'

const note = (page: Page) => page.locator('.cm-content[contenteditable="true"]').first()
const mobile = (page: Page) => (page.viewportSize()?.width ?? 1440) < 640

async function start(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Start Today' }).click()
  await expect(note(page)).toBeVisible()
}

async function settings(page: Page, tab: 'workspaces' | 'appearance' | 'assistant' = 'workspaces') {
  if (mobile(page)) await page.getByRole('button', { name: /^Menu(?:,|$)/ }).click()
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  if (tab !== 'workspaces') {
    await page.getByRole('link', {
      name: tab === 'appearance' ? 'Appearance' : 'Assistant',
      exact: true,
    }).click()
  }
}

async function search(page: Page, query: string) {
  if (mobile(page)) {
    await page.getByRole('button', { name: /^Menu(?:,|$)/ }).click()
    await page.getByRole('button', { name: 'Search', exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Menu', exact: true })).toHaveCount(0)
    await expect(page.locator('main')).not.toHaveAttribute('inert')
    // Menu dismissal restores the page's scroll position on the next frame.
    // Finish that restoration before interacting with the unlocked page.
    await page.evaluate(() => new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    }))
  } else {
    await page.getByRole('button', { name: 'Search', exact: true }).click()
  }
  await page.getByPlaceholder('Search all days').fill(query)
}

async function insideViewport(page: Page, target: Locator, minimum = 0) {
  await expect(target).toBeVisible()
  await expect.poll(async () => {
    const bounds = await target.boundingBox()
    return Boolean(bounds && bounds.y >= -1 && bounds.y + bounds.height <= page.viewportSize()!.height + 1)
  }).toBe(true)
  const box = await target.boundingBox()
  expect(box).not.toBeNull()
  const size = page.viewportSize()!
  expect(box!.x).toBeGreaterThanOrEqual(-1)
  expect(box!.y).toBeGreaterThanOrEqual(-1)
  expect(box!.x + box!.width).toBeLessThanOrEqual(size.width + 1)
  expect(box!.y + box!.height).toBeLessThanOrEqual(size.height + 1)
  expect(box!.width).toBeGreaterThanOrEqual(minimum)
  expect(box!.height).toBeGreaterThanOrEqual(minimum)
}

test('keeps a letter typed while the text before it is being saved', async ({ page }) => {
  await start(page)
  await waitForPersistedContent(page, ({ days }) => days.length === 1)
  // Every text the editor shows once the letter is typed.
  const shown = await note(page).evaluateHandle((editor) => {
    const texts: string[] = []
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      IDBObjectStore.prototype.put = put
      queueMicrotask(() => {
        document.execCommand('insertText', false, 'B')
        new MutationObserver(() => { texts.push(editor.textContent!) }).observe(editor, { childList: true, characterData: true, subtree: true })
      })
      return put.apply(this, args)
    }
    return texts
  })
  await note(page).press('A')
  await expect(note(page)).toHaveText('AB')
  await waitForPersistedContent(page, ({ days }) => days.some((day) => day.content_md === 'AB'))
  // Nothing on screen announces that the editor has settled.
  await page.waitForTimeout(3_000)
  await page.keyboard.insertText('C')
  await expect(note(page)).toHaveText('ABC')
  await waitForPersistedContent(page, ({ days }) => days.some((day) => day.content_md === 'ABC'))
  expect((await shown.jsonValue()).filter((text) => !text.startsWith('AB'))).toEqual([])
})

test('J1: edit, flush through navigation, reopen, and search literal Unicode text', async ({ page }) => {
  await start(page)
  await note(page).fill('Meet @Renée #café for 100% planning\n[ ] buy tea')
  // Navigation uses the real editor flush and SQLite/IndexedDB owners. Reload
  // is the independent oracle: text held only in React cannot satisfy it.
  await settings(page)
  await page.goto('/')
  await page.reload()
  await expect(note(page)).toContainText('Meet @Renée #café for 100% planning')
  await search(page, '100%')
  await expect(page.getByText('Meet @Renée #café for 100% planning', { exact: false }).first()).toBeVisible()
  const lines = page.getByRole('button', { name: 'Lines', exact: true })
  if (mobile(page)) {
    const days = page.getByRole('button', { name: 'Days', exact: true })
    await expect(days).toHaveAttribute('aria-pressed', 'true')
    await expect(lines).toBeVisible()
    await expect(lines).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByRole('button', { name: 'Filter', exact: true })).toBeVisible()
    await lines.click()
    await expect(lines).toHaveAttribute('aria-pressed', 'true')
    await expect(days).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByText('Meet @Renée #café for 100% planning', { exact: false }).first()).toBeVisible()
    await days.click()
    await expect(lines).toHaveAttribute('aria-pressed', 'false')
    await expect(days).toHaveAttribute('aria-pressed', 'true')
    await expect(note(page)).toContainText('[ ] buy tea')
  } else {
    await expect(lines).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'TODOs', exact: true })).toBeVisible()
    await expect(note(page)).toBeVisible()
  }
})

test.describe('narrow desktop editor', () => {
  test.use({
    viewport: { width: 510, height: 940 },
    userAgent: devices['Desktop Safari'].userAgent,
    isMobile: false,
    hasTouch: false,
  })

  test('typing leaves untouched wrapped list items in place', async ({ page }) => {
    await start(page)
    const text = 'Some long text in the middle of a numbered list that wraps several times and keeps the hanging indent aligned with the start of its first line.'
    await note(page).fill(Array.from({ length: 40 }, (_, index) =>
      `${index + 1}. **Item heading**: ${text}\n   - ${text}`
    ).join('\n'))
    await page.evaluate(() => document.fonts.ready)
    // CodeMirror renders a window of the note around the viewport.
    await page.evaluate(() => window.scrollTo({ top: 850, behavior: 'instant' }))
    const activeLine = note(page).locator('.cm-line').filter({ hasText: /^10\. / }).first()
    const previousLine = note(page).locator('.cm-line').filter({ hasText: /^9\. / }).first()
    await activeLine.evaluate(element => element.scrollIntoView({ block: 'center', behavior: 'instant' }))
    await activeLine.click({ position: { x: 120, y: 9 } })
    await expect.poll(() => previousLine.evaluate(element =>
      Number.parseFloat(getComputedStyle(element).marginLeft)
    )).toBeGreaterThan(0)
    const bodyRows = await previousLine.evaluate(element => {
      const body = element.lastChild!
      const range = document.createRange()
      range.selectNodeContents(body)
      return new Set(Array.from(range.getClientRects(), rect => rect.top)).size
    })
    expect(bodyRows).toBeGreaterThan(1)

    const readPositions = () => previousLine.evaluate(element => new Promise<number[]>(resolve => {
      const positions: number[] = []
      const sample = () => {
        positions.push(element.getBoundingClientRect().left)
        if (positions.length < 8) requestAnimationFrame(sample)
        else resolve(positions)
      }
      requestAnimationFrame(sample)
    }))
    const initialText = await activeLine.innerText()
    const positions = await readPositions()
    for (let index = 0; index < 3; index++) {
      await page.keyboard.press('x')
      positions.push(...await readPositions())
      expect(await activeLine.innerText()).toHaveLength(initialText.length + 1)
      await page.keyboard.press('Backspace')
      positions.push(...await readPositions())
    }
    expect(Math.max(...positions) - Math.min(...positions)).toBeLessThan(0.2)
    await expect(activeLine).toHaveText(initialText)
  })
})

test('wrapped nested todo text aligns on a narrow touch layout', async ({ page }) => {
  test.skip(!mobile(page), 'Narrow viewport interaction contract')
  await start(page)
  await settings(page, 'appearance')
  await page.getByLabel('Body font', { exact: true }).selectOption('lato')
  await waitForPersistedContent(page, ({ settings: saved }) => saved['appearance.font'] === 'proportional')
  await page.goto('/')
  const body = 'This nested todo contains enough text to wrap across several rows in the narrow journal editor.'
  await note(page).fill(` - [ ] ${body}\nAnother line`)
  await note(page).locator('.cm-line').filter({ hasText: 'Another line' }).tap()
  await page.evaluate(() => document.fonts.ready)
  const todo = note(page).locator('.cm-line').filter({ hasText: body })
  await expect.poll(() => todo.evaluate(element => {
    const text = element.lastChild!
    const range = document.createRange()
    range.setStart(text, text.textContent!.indexOf('This'))
    range.setEnd(text, text.textContent!.length)
    const rows = Array.from(range.getClientRects())
    return rows.length > 1 ? Math.abs(rows[0].left - rows[1].left) : Infinity
  })).toBeLessThanOrEqual(1)
})

test('J4: appearance changes persist; fonts render; controls and preview stay contained', async ({ page }) => {
  await start(page)
  await settings(page)
  const openSyncReminder = page.getByRole('button', { name: 'Open Cloud sync is off', exact: true })
  await expect(openSyncReminder).toBeVisible()
  await openSyncReminder.click()
  await expect.poll(() => page.locator('#settings-sync').evaluate(element => {
    const offset =
      element.getBoundingClientRect().top -
      Number.parseFloat(getComputedStyle(element).scrollMarginTop)
    const atPageBottom =
      Math.abs(window.scrollY - (document.documentElement.scrollHeight - window.innerHeight)) <= 1
    return Math.abs(offset) <= 1 || (atPageBottom && offset >= 0)
  })).toBe(true)
  await insideViewport(page, page.getByRole('heading', { name: 'Cloud sync', exact: true }))
  await page.getByRole('button', { name: 'Dismiss Cloud sync is off', exact: true }).click()
  await page.getByRole('link', { name: 'Appearance', exact: true }).click()
  await expect(page.getByLabel('Body font', { exact: true })).toHaveValue('iawriter')
  const theme = page.getByRole('group', { name: 'Theme', exact: true })
  await theme.getByRole('button', { name: 'Dark', exact: true }).click()
  await page.getByLabel('Body font', { exact: true }).selectOption('google-sans-code')
  await page.getByRole('button', { name: 'Rivolo Strong', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Rivolo Strong', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(theme.getByRole('button', { name: 'Dark', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await waitForPersistedContent(page, ({ settings: saved }) =>
    saved['appearance.wallpaper'] === 'thoughts-high' &&
    saved['appearance.theme'] === 'dark' &&
    saved['appearance.font'] === 'monospace' &&
    saved['appearance.monospaceFont'] === 'google-sans-code' &&
    saved['setup.dismissedSync'] === 'true',
  )
  await page.reload()
  await expect(page.getByRole('button', { name: "Dismiss AI assistant isn't set up", exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Dismiss Cloud sync is off', exact: true })).toHaveCount(0)
  await expect(page.getByLabel('Body font', { exact: true })).toHaveValue('google-sans-code')
  await expect(theme.getByRole('button', { name: 'Dark', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.evaluate(() => document.fonts.ready)
  const sample = page.locator('.cm-scroller').first()
  expect(await sample.evaluate(element => getComputedStyle(element).fontFamily)).toContain('Google Sans Code')
  expect(await page.getByText('Today', { exact: true }).first().evaluate(element => getComputedStyle(element).fontFamily)).toContain('Handlee')
  const themeButtons = theme.getByRole('button')
  const widths = await themeButtons.evaluateAll(elements => elements.map(element => element.getBoundingClientRect().width))
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(1)
  const selected = await theme.getByRole('button', { name: 'Dark', exact: true }).boundingBox()
  const thumb = await theme.locator(':scope > [aria-hidden]').boundingBox()
  expect(thumb!.x).toBeCloseTo(selected!.x, 0)
  expect(thumb!.width).toBeCloseTo(selected!.width, 0)
  // One sample shows both choices at every width: the font sample sits on the
  // chosen background, framed only by a thin band of it (no second sample).
  const preview = page.getByRole('img', { name: 'Rivolo Strong background preview' })
  await preview.scrollIntoViewIfNeeded()
  await insideViewport(page, preview)
  const frame = await preview.evaluate(element => element.parentElement!.getBoundingClientRect().toJSON())
  const backdrop = await preview.boundingBox()
  // The backdrop fills the frame inside its 1px border.
  expect(backdrop!.height).toBeCloseTo(frame.height - 2, 0)
  // The sample's day card is the backdrop's sibling inside the frame.
  const card = await preview.evaluate(element => {
    const box = element.nextElementSibling!.getBoundingClientRect()
    return { top: box.top, bottom: box.bottom, height: box.height }
  })
  expect(await preview.evaluate((element, scroller) => element.nextElementSibling!.contains(scroller), await sample.elementHandle())).toBe(true)
  expect(card.top).toBeGreaterThan(frame.top)
  expect(card.bottom).toBeLessThan(frame.bottom)
  expect(frame.height - card.height).toBeLessThanOrEqual(34)
  await expect.poll(() => preview.evaluate(element => Number(getComputedStyle(element).opacity))).toBeCloseTo(0.2, 2)
  expect(await preview.evaluate(element => getComputedStyle(element).backgroundAttachment)).toBe('fixed')
  expect(await preview.evaluate(element => getComputedStyle(element).backgroundImage)).toContain('/bg-thoughts.jpg')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('J7: mobile menu preserves draft, restores focus, and exposes contained touch targets', async ({ page }) => {
  test.skip(!mobile(page), 'Narrow viewport interaction contract')
  await start(page)
  const draft = page.getByPlaceholder('Ask Rivolo')
  // Pace real key events so the test covers a user typing while the new day
  // editor finishes mounting and requesting focus.
  await draft.pressSequentially('Keep this unsent draft 🙂', { delay: 100 })
  await expect(draft).toHaveValue('Keep this unsent draft 🙂')
  await expect(draft).toBeFocused()
  const menu = page.getByRole('button', { name: /^Menu(?:,|$)/ })
  await insideViewport(page, menu, 44)
  await insideViewport(page, page.getByRole('button', { name: 'Send', exact: true }), 44)
  await menu.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const mode = dialog.getByRole('group', { name: 'Mode' })
  await insideViewport(page, mode.getByRole('button', { name: 'Search', exact: true }), 44)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Keep this unsent draft 🙂')
  await insideViewport(page, page.getByRole('button', { name: 'Tomorrow', exact: true }), 44)
  await expect(draft).toHaveValue('Keep this unsent draft 🙂')
})

test('J3: import, export, malformed import, and reopen preserve actual notes', async ({ page }) => {
  // Exercise the download branch rather than the host OS share sheet, whose
  // completion is outside browser automation. App export/serialization is real.
  await page.addInitScript(() => Object.defineProperty(navigator, 'canShare', { value: () => false }))
  await start(page)
  const todayNote = 'J3 Today merge marker: Archive remains searchable'
  const todayCard = page.locator('[data-scroll-target="today"]')
  await expect(todayCard).toBeVisible()
  const todayDayId = await todayCard.locator('input[type="date"]').inputValue()
  await note(page).fill(todayNote)
  await waitForPersistedContent(page, ({ days }) =>
    days.some(({ day_id, content_md }) => day_id === todayDayId && content_md === todayNote),
  )
  await settings(page)
  const input = page.locator('input[type="file"]')
  const archiveNote = 'Archive café 100%\n[ ] keep me'
  const markdown = '<!-- day:2024-01-03 -->\nJanuary 3\n---\n\n' + archiveNote + '\n'
  await input.setInputFiles({ name: 'archive.md', mimeType: 'text/markdown', buffer: Buffer.from(markdown) })
  await expect(page.getByText(/Imported 1 day/)).toBeVisible()
  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: /^Export .*\.md$/ }).click()
  const download = await downloadPromise
  const stream = await download.createReadStream()
  const chunks: Buffer[] = []
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk))
  const exported = Buffer.concat(chunks).toString('utf8')
  expect(exported).toContain('Archive café 100%')
  expect(exported).toContain('2024-01-03')
  await input.setInputFiles({ name: 'bad.md', mimeType: 'text/markdown', buffer: Buffer.from('not a day archive') })
  await expect(page.getByText(/Imported 0 day\(s\)/)).toBeVisible()
  await page.goto('/')
  await page.reload()
  await waitForPersistedContent(page, ({ days }) =>
    days.some(({ day_id, content_md }) => day_id === todayDayId && content_md === todayNote) &&
    days.some(({ day_id, content_md }) => day_id === '2024-01-03' && content_md.trim() === archiveNote),
  )
  await expect(page.getByText('Archive café 100%', { exact: false }).first()).toBeVisible()
})

test('Scroll to Today stays reachable in the timeline and mobile search', async ({ page }) => {
  await start(page)
  const todayCard = page.locator('[data-scroll-target="today"]')
  const todayText = 'Anchor fixture for today'
  await note(page).fill(todayText)
  await settings(page)
  const archive = Array.from({ length: 24 }, (_, index) => {
    const day = String(index + 1).padStart(2, '0')
    const body = Array.from({ length: 15 }, (_, line) => 'Anchor fixture day ' + day + ', line ' + (line + 1))
    return ['<!-- day:2024-01-' + day + ' -->', 'January ' + (index + 1), '---', '', ...body, ''].join('\n')
  }).join('\n')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'timeline.md', mimeType: 'text/markdown', buffer: Buffer.from(archive),
  })
  await expect(page.getByText(/Imported 24 day/)).toBeVisible()
  await page.goto('/')
  await expect(todayCard).toContainText(todayText)
  await expect(page.getByText('Anchor fixture day 24, line 1', { exact: true })).toBeVisible()

  const returnToToday = page.getByRole('button', { name: 'Scroll to Today', exact: true })
  const checkReturnGeometry = async () => {
    await expect.poll(() => todayCard.evaluate(element => {
      // The timeline can grow as its notes come into view.
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' })
      return element.getBoundingClientRect().bottom <= 0
    })).toBe(true)
    await insideViewport(page, returnToToday, mobile(page) ? 44 : 40)
    const button = await returnToToday.boundingBox()
    const icon = await returnToToday.locator('img').boundingBox()
    expect(icon!.width).toBeCloseTo(20, 0)
    expect(icon!.height).toBeCloseTo(20, 0)
    if (mobile(page)) {
      expect(button!.x + button!.width / 2).toBeCloseTo(page.viewportSize()!.width / 2, 0)
      const tray = await page.locator('#bottom-tray').boundingBox()
      expect(button!.y + button!.height).toBeLessThanOrEqual(tray!.y)
    } else {
      const capsule = await page.locator('.bottom-tray-launchers').boundingBox()
      expect(button!.x + button!.width / 2).toBeCloseTo(capsule!.x + capsule!.width / 2, 0)
      expect(button!.y + button!.height).toBeLessThanOrEqual(capsule!.y - 9)
    }
  }
  if (!mobile(page)) await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await checkReturnGeometry()
  await returnToToday.click()
  await expect.poll(() => page.locator('[data-scroll-target="today"]').evaluate(element => {
    const bounds = element.getBoundingClientRect()
    return bounds.top >= -1 && bounds.top < window.innerHeight / 2
  })).toBe(true)
  if (mobile(page)) {
    await search(page, 'Anchor fixture')
    await expect(page.getByRole('status')).toHaveText('25 days')
    await expect(todayCard).toContainText(todayText)
    await checkReturnGeometry()
    await returnToToday.tap()
    await expect(todayCard).toBeInViewport()
  }
})

test('J2: search toggles the intended todo occurrence and preserves cancelled/other notes', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'canShare', { value: () => false }))
  await page.goto('/settings')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'occurrences.md', mimeType: 'text/markdown',
    buffer: Buffer.from('<!-- day:2024-01-03 -->\nJanuary 3\n---\n\n- [ ] tea #café\n- [ ] tea #café\n- [-] cancelled tea #café\n<!-- day:2024-01-02 -->\nJanuary 2\n---\n\n- [ ] other #café\n'),
  })
  await expect(page.getByText(/Imported 2 day/)).toBeVisible()
  await page.goto('/')
  await search(page, 'tea')
  if (mobile(page)) {
    await page.getByRole('button', { name: 'Lines', exact: true }).click()
    await page.getByRole('button', { name: 'Filter', exact: true }).click()
    await page.getByRole('menuitemradio', { name: 'TODOs', exact: true }).click()
  } else {
    await page.getByRole('button', { name: 'TODOs', exact: true }).click()
  }
  await expect(page.getByRole('button', { name: 'Toggle todo', exact: true })).toHaveCount(2)
  await page.getByRole('button', { name: 'Toggle todo', exact: true }).nth(1).click()
  // Export reads the independent persisted owner after route navigation flushes.
  await settings(page)
  await page.reload()
  const pending = page.waitForEvent('download')
  await page.getByRole('button', { name: /^Export .*\.md$/ }).click()
  const download = await pending
  const stream = await download.createReadStream()
  const chunks: Buffer[] = []
  for await (const chunk of stream!) chunks.push(Buffer.from(chunk))
  const archive = Buffer.concat(chunks).toString('utf8')
  expect(archive).toContain('- [ ] tea #café\n- [x] tea #café\n- [-] cancelled tea #café')
  expect(archive).toContain('[ ] other #café')
  await page.goto('/')
  await search(page, '#café')
  await expect(page.getByText('other #café', { exact: false }).first()).toBeVisible()
})

