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

// The editor, its save queue and the merge are the same for every provider.
test('dropbox: typing around a sync is kept and reaches the other browser', async ({ browser }) => {
  const cloud = await createLiveCloud('dropbox')
  const [writerContext, readerContext] = [await browser.newContext(), await browser.newContext()]
  // Short timers run late on a device that saves power, well after a note is saved.
  await readerContext.addInitScript(() => {
    const start = window.setInterval.bind(window)
    window.setInterval = ((run: TimerHandler, ms = 0, ...args: unknown[]) => start(run, Math.max(100, ms), ...args)) as typeof setInterval
  })
  const [writer, reader] = [await writerContext.newPage(), await readerContext.newPage()]
  const type = async (text: string) => {
    await note(reader).press('ControlOrMeta+End')
    await reader.keyboard.insertText(text)
  }
  try {
    for (const page of [writer, reader]) {
      await cloud.connect(page)
      await page.goto('/')
      await expect(note(page)).toContainText('First')
    }

    // Leaving the app at once stores the draft before the editor saves it, as
    // the end of a pull does.
    await note(reader).evaluate((editor) => editor.addEventListener('input', () => setTimeout(() => {
      for (const state of ['hidden', 'visible']) {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
        document.dispatchEvent(new Event('visibilitychange'))
      }
    }), { once: true }))
    await type(' stored early')
    await expect.poll(() => cloud.content(dayId), live).toContain('First stored early')
    await expect(note(writer)).toContainText('First stored early', live)

    // Both edit. The merged note arrives after the reader's text was saved,
    // and is shown before more is typed on it.
    await Promise.all([note(writer).fill('From the writer\nFirst stored early'), type(' A')])
    await expect(note(reader)).toContainText('From the writer', live)
    await type(' B')
    await expect.poll(() => cloud.content(dayId), live).toContain('From the writer\nFirst stored early A B')
    for (const page of [writer, reader]) {
      await expect.poll(() => note(page).innerText(), live).toBe('From the writer\nFirst stored early A B')
    }
  } finally {
    await Promise.all([writerContext.close(), readerContext.close()])
    await cloud.close()
  }
})

// A download is in the database a moment before the editor shows it. Typing in
// that moment starts from the older text and must not take the download away.
for (const storedBy of ['the editor save', 'leaving the app'] as const) {
  test(`dropbox: typing just before a download is shown keeps both edits, stored by ${storedBy}`, async ({ browser }) => {
    const cloud = await createLiveCloud('dropbox')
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
      await note(reader).press('ControlOrMeta+End')

      // Types once, as the snapshot holding the download starts to be written.
      await note(reader).evaluate((editor, leave) => {
        const put = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (...args) {
          if (ArrayBuffer.isView(args[0]) && new TextDecoder().decode(args[0]).includes('RemoteXYZ\nFirst')) {
            IDBObjectStore.prototype.put = put
            queueMicrotask(() => {
              editor.setAttribute('data-shown-before-typing', (editor as HTMLElement).innerText)
              document.execCommand('insertText', false, ' LocalXYZ')
              if (leave) setTimeout(() => {
                for (const state of ['hidden', 'visible']) {
                  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
                  document.dispatchEvent(new Event('visibilitychange'))
                }
              })
            })
          }
          return put.apply(this, args)
        }
      }, storedBy === 'leaving the app')

      await note(writer).fill('RemoteXYZ\nFirst')
      await expect(note(reader)).toContainText('LocalXYZ', live)
      await expect(note(reader)).toHaveAttribute('data-shown-before-typing', 'First')
      const both = 'RemoteXYZ\nFirst LocalXYZ'
      await expect.poll(() => cloud.content(dayId), live).toContain('LocalXYZ')
      expect(cloud.content(dayId)).toContain(both)
      for (const page of [reader, writer]) await expect.poll(() => note(page).innerText(), live).toBe(both)

      // The editor now shows the download, so more typing builds on it, from
      // where the cursor was.
      await reader.keyboard.insertText(' and more')
      await expect.poll(() => cloud.content(dayId), live).toContain(`${both} and more`)
      await expect.poll(() => note(writer).innerText(), live).toBe(`${both} and more`)

      // A line the reader can see is still theirs to delete.
      await note(reader).fill('First LocalXYZ and more')
      await expect.poll(() => cloud.content(dayId), live).not.toContain('RemoteXYZ')
      await expect.poll(() => note(writer).innerText(), live).toBe('First LocalXYZ and more')
      await note(writer).fill(`${both} and more`)
      await expect.poll(() => note(reader).innerText(), live).toBe(`${both} and more`)

      await reader.reload()
      await expect.poll(() => note(reader).innerText(), live).toBe(`${both} and more`)
      expect(cloud.content(dayId)).toContain(`${both} and more`)
    } finally {
      await Promise.all([writerContext.close(), readerContext.close()])
      await cloud.close()
    }
  })
}

// The other browser edits the same line and adds lines around it. The edit made
// here wins on that line, and the cursor stays on it, wherever it was.
for (const [place, keys, typed] of [
  ['the end', [], 'First local and more'],
  ['the middle', Array<string>(' local'.length).fill('ArrowLeft'), 'First and more local'],
  ['the start', ['Home'], ' and moreFirst local'],
] as const) {
  test(`dropbox: lines arriving around the edited line leave the cursor at ${place} of it`, async ({ browser }) => {
    const cloud = await createLiveCloud('dropbox')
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
      // Without the relay, the reader hears of the download only as it uploads.
      await cloud.setRelay(writer, false)
      await note(writer).fill('RemoteXYZ\nFirst remote\nLast')
      await expect.poll(() => cloud.content(dayId), live).toContain('First remote')

      await note(reader).press('ControlOrMeta+End')
      await expect(note(reader)).toHaveText('First')
      await reader.keyboard.insertText(' local')
      for (const key of keys) await reader.keyboard.press(key)
      await expect.poll(() => note(reader).innerText(), live).toBe('RemoteXYZ\nFirst local\nLast')
      await expect.poll(() => cloud.content(dayId), live).toContain('RemoteXYZ\nFirst local\nLast')

      await reader.keyboard.insertText(' and more')
      expect(await note(reader).innerText()).toBe(`RemoteXYZ\n${typed}\nLast`)
      await expect.poll(() => cloud.content(dayId), live).toContain(`RemoteXYZ\n${typed}\nLast`)
      expect(await note(reader).innerText()).toBe(`RemoteXYZ\n${typed}\nLast`)
    } finally {
      await Promise.all([writerContext.close(), readerContext.close()])
      await cloud.close()
    }
  })
}
