import { expect, test, type Page } from 'playwright/test'
import { encodeNotebookDay } from '../../src/lib/notebookDays'
import { readNotebookAuthors, writeNotebookAuthors } from '../../src/lib/oneDriveBlame'
import { connectOneDrive, openProvider, routeOneDrive } from './helpers/oneDrive'

test.use({ serviceWorkers: 'block' })

const dayId = '2024-01-03'
const doc = (contentMd: string) => encodeNotebookDay({ dayId, humanTitle: 'January 3', contentMd })
const note = (page: Page) => page.locator('.cm-content[contenteditable="true"]').first()
const isNarrow = (page: Page) => (page.viewportSize()?.width ?? 1440) < 700
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
const badge = (page: Page, name: string) => page.locator('.cm-blame-badge').and(page.getByRole('button', { name: new RegExp(`^${name}`) })).first()

const importNote = async (page: Page, contentMd: string) => {
  await page.goto('/settings#settings-data')
  await page.locator('input[type="file"]').setInputFiles({ name: 'local.md', mimeType: 'text/markdown', buffer: Buffer.from(doc(contentMd)) })
  await expect(page.getByText(/Imported 1 day/)).toBeVisible()
}
// Set RIVOLO_ONEDRIVE_SCREENSHOTS to a directory to keep pull request images.
const capture = async (page: Page, name: string) => {
  const directory = process.env.RIVOLO_ONEDRIVE_SCREENSHOTS
  if (directory) await page.screenshot({ path: `${directory}/${isNarrow(page) ? 'mobile' : 'desktop'}-${name}.png` })
}

test('a shared OneDrive day shows who wrote each line and merges another person’s edit', async ({ page }) => {
  const { graph, as } = await routeOneDrive(page)
  as('alice', 'Alice Rossi')
  graph.addDay(dayId, await writeNotebookAuthors(doc('Line from Bob\nAnother line from Bob'), new Map([[dayId, ['Bob Bianchi', 'Bob Bianchi']]])))
  await page.goto('/settings?tab=workspaces#settings-sync')
  await connectOneDrive(page)
  await expect(page.getByText('Everyone with access to the folder can see them.')).toBeVisible()
  expect(await fits(page)).toBe(true)
  await page.locator('#settings-sync').scrollIntoViewIfNeeded()
  await capture(page, 'settings-after')

  if (isNarrow(page)) {
    // Authors take room from every line, so phones show them only on request.
    await page.goto('/')
    await expect(note(page)).toContainText('Line from Bob')
    await expect(page.locator('.cm-blame-badge')).toHaveCount(0)
    await page.goto('/settings?tab=appearance')
    await page.getByText('Line authors in OneDrive notebooks', { exact: true }).click()
  }
  await page.goto('/')
  await expect(note(page)).toContainText('Another line from Bob')
  await expect(badge(page, 'Bob Bianchi')).toBeVisible()
  await badge(page, 'Bob Bianchi').click()
  const details = page.getByRole('dialog', { name: 'Line author details' })
  await expect(details).toContainText('Bob Bianchi')
  await expect(details).toBeInViewport({ ratio: 1 })
  await capture(page, 'authors-after')
  await page.keyboard.press('Escape')
  await expect(details).toHaveCount(0)
  if (!isNarrow(page)) {
    await badge(page, 'Bob Bianchi').focus()
    await page.keyboard.press('Enter')
    await expect(details.getByRole('button', { name: 'Close author details' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(badge(page, 'Bob Bianchi')).toBeFocused()
  }

  // Bob saves from another device while Alice types.
  graph.addDay(dayId, await writeNotebookAuthors(doc('Line from Bob, edited\nAnother line from Bob'), new Map([[dayId, ['Bob Bianchi', 'Bob Bianchi']]])), 'v2')
  await note(page).fill('Line from Bob\nAnother line from Bob\nAlice adds a line')
  await expect.poll(() => graph.texts.get(`file-${dayId}`)).toContain('Line from Bob, edited\nAnother line from Bob\nAlice adds a line')
  expect((await readNotebookAuthors(graph.texts.get(`file-${dayId}`)!)).get(dayId)).toEqual(['Bob Bianchi', 'Bob Bianchi', 'Alice Rossi'])
  await expect(note(page)).toContainText('Line from Bob, edited')
  await expect(badge(page, 'Alice Rossi')).toBeVisible()
  expect(await fits(page)).toBe(true)
})

test('different notes for one day stay in both places until someone chooses', async ({ page }) => {
  const { graph, as } = await routeOneDrive(page)
  as('alice', 'Alice Rossi')
  graph.addDay(dayId, doc('Already in OneDrive'))
  await importNote(page, 'Written on this device')
  await page.goto('/settings?tab=workspaces#settings-sync')
  await connectOneDrive(page)

  const alert = page.locator('#settings-sync').getByRole('alert')
  await expect(alert).toContainText('different notes')
  expect(graph.texts.get(`file-${dayId}`)).toContain('Already in OneDrive')
  expect(graph.counters.commits).toEqual([])
  expect(await fits(page)).toBe(true)
  await alert.scrollIntoViewIfNeeded()
  await capture(page, 'choice-after')
  await page.reload()
  await openProvider(page, 'OneDrive')
  await alert.getByRole('button', { name: /Keep this device’s days/ }).click()
  expect(graph.counters.commits).toEqual([])
  await alert.getByRole('button', { name: /^Confirm/ }).click()
  await expect.poll(() => graph.texts.get(`file-${dayId}`)).toContain('Written on this device')
  await expect(alert).toHaveCount(0)
})

test('connecting OneDrive from another workspace’s Settings leaves this notebook alone', async ({ page }) => {
  const { graph, as } = await routeOneDrive(page)
  as('bob', 'Bob Bianchi')
  await importNote(page, 'Personal only')
  graph.addDay(dayId, await writeNotebookAuthors(doc('Team line'), new Map([[dayId, ['Bob Bianchi']]])))
  await page.goto('/settings?tab=workspaces')
  await page.getByRole('button', { name: 'Add workspace', exact: true }).click()
  await page.getByLabel('Name', { exact: true }).fill('Studio')
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click()
  await page.getByRole('region', { name: 'Workspaces', exact: true }).getByRole('link', { name: /^Studio/ }).click()
  await expect(page).toHaveURL(/workspace=studio/)
  await connectOneDrive(page, /workspace=studio#settings-sync$/)
  await expect(page.locator('#settings-sync').getByText('Bob Bianchi', { exact: false }).first()).toBeVisible()

  // The Timeline still shows Personal, which has no provider and no authors.
  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Change workspace · Personal' })).toBeVisible()
  await expect(note(page)).toContainText('Personal only')
  await expect(page.locator('.cm-blame-badge')).toHaveCount(0)
  expect([...graph.texts.values()].join()).not.toContain('Personal only')

  await page.getByRole('button', { name: /^Change workspace · / }).click()
  await page.getByRole('menuitemradio', { name: /^All/ }).click()
  const all = page.getByRole('region', { name: 'All workspaces, read-only timeline' })
  await expect(all.getByText('Personal only')).toBeVisible()
  await expect(all.getByText('Team line')).toBeVisible()
  if (!isNarrow(page)) await expect(all.getByText('BB', { exact: true })).toBeVisible()
  expect(await fits(page)).toBe(true)
  await capture(page, 'all-after')
})

test('a deployment without a Microsoft app never mentions OneDrive', async ({ page }) => {
  const asked = page.waitForResponse('**/api/onedrive/config')
  await page.goto('/settings?tab=workspaces#settings-sync')
  expect((await asked).status()).toBe(503)
  const sync = page.locator('#settings-sync')
  await expect(sync.getByRole('button', { name: /^Dropbox / })).toBeVisible()
  await expect(sync.getByRole('button', { name: /^Google Drive / })).toBeVisible()
  await expect(sync.getByText('OneDrive')).toHaveCount(0)
  await capture(page, 'settings-unconfigured')
  await page.goto('/settings?tab=appearance')
  await expect(page.getByText('Autocorrection')).toBeVisible()
  await expect(page.getByText(/Line authors/)).toHaveCount(0)
})
