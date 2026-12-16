import { expect, test, type Page } from 'playwright/test'
import { encodeNotebookDay } from '../../src/lib/notebookDays'
import { today as dayId } from '../../src/test/helpers/dailyCloud'
import { createLiveCloud, type LiveProvider } from './helpers/liveCloud'

test.use({ serviceWorkers: 'block' })
test.setTimeout(120_000)

const note = (page: Page) => page.locator('.cm-content[contenteditable="true"]').filter({ hasText: 'First' })
// Well under the three minutes between ordinary checks.
const live = { timeout: 15_000 }

// Resolves when this page hears that its connection is open.
const connected = (page: Page) => new Promise<void>((resolve) => {
  page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => { if (String(payload).includes('"ready"')) resolve() }))
})
const setVisibility = (page: Page, state: 'visible' | 'hidden') => page.evaluate((value) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value })
  document.dispatchEvent(new Event('visibilitychange'))
}, state)

for (const provider of ['onedrive', 'dropbox', 'google-drive'] as LiveProvider[]) {
  test(`${provider}: an edit reaches another open browser, and catches up after an outage`, async ({ browser }) => {
    const cloud = await createLiveCloud(provider)
    if (provider === 'onedrive') cloud.addDay(dayId, encodeNotebookDay({ dayId, humanTitle: 'Notebook', contentMd: 'First' }))
    const [writerContext, readerContext] = [await browser.newContext(), await browser.newContext()]
    const [writer, reader] = [await writerContext.newPage(), await readerContext.newPage()]
    try {
      for (const page of [writer, reader]) {
        await cloud.connect(page)
        const ready = connected(page)
        await page.goto('/')
        await expect(note(page)).toContainText('First')
        await ready
      }

      let uploads = cloud.uploads(dayId)
      await note(writer).fill('First\nSent live')
      await expect.poll(() => cloud.content(dayId), live).toContain('Sent live')
      await expect(note(reader)).toContainText('Sent live', live)
      expect(cloud.uploads(dayId)).toBe(uploads + 1)

      // The relay disappears while both browsers edit different lines.
      await cloud.setRelay(writer, false)
      uploads = cloud.uploads(dayId)
      await note(writer).fill('First\nSent live\nWritten during the outage')
      await expect.poll(() => cloud.content(dayId), live).toContain('Written during the outage')
      await writer.waitForTimeout(3_000)
      await expect(note(reader)).not.toContainText('Written during the outage')
      expect(cloud.uploads(dayId)).toBe(uploads + 1)
      for (const page of [writer, reader]) await expect(page.getByRole('alert')).toHaveCount(0)

      const back = connected(reader)
      await cloud.setRelay(writer, true)
      await expect(note(reader)).toContainText('Written during the outage', { timeout: 40_000 })
      await back
      await note(reader).fill('First\nSent live\nWritten during the outage\nAnswered')
      await expect(note(writer)).toContainText('Answered', { timeout: 40_000 })
      // One upload per edit: a late announcement never repeats an upload.
      expect(cloud.uploads(dayId)).toBe(uploads + 2)
      expect(await note(writer).innerText()).toBe(await note(reader).innerText())

      // An app returning from the background connects again and catches up.
      await setVisibility(reader, 'hidden')
      await note(writer).fill('First\nSent live\nWritten during the outage\nAnswered\nWhile away')
      await expect.poll(() => cloud.content(dayId), live).toContain('While away')
      await expect(note(reader)).not.toContainText('While away')
      const resumed = connected(reader)
      await setVisibility(reader, 'visible')
      await expect(note(reader)).toContainText('While away', live)
      await resumed
    } finally {
      await Promise.all([writerContext.close(), readerContext.close()])
      await cloud.close()
    }
  })
}
