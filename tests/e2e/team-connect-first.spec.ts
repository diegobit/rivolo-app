import { expect, test } from 'playwright/test'

// Team notes are shared, so an unconnected Team notebook takes no new notes:
// its empty screen offers only the connection, and Settings leads with
// OneDrive while the other providers are available in Advanced.
test('an unconnected Team notebook connects before anyone writes in it', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Start Today' }).click()
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: /^(Workspaces|Cloud sync)$/ })).toBeVisible()
  test.skip(await page.getByRole('heading', { name: 'Workspaces', exact: true }).count() === 0, 'Single-notebook build')

  // Workspaces is the first card in Settings.
  const headings = await page.locator('main h2').allTextContents()
  expect(headings[0]).toBe('Workspaces')

  // Choosing a workspace inside Settings keeps the tapped row under the
  // finger, with focus on it, even when the open row above it was tall and
  // has scrolled off the top. Each check starts with the row high enough on
  // screen that the page can scroll to keep it there.
  const row = (name: string) => page.locator('#settings-sync').getByRole('button', { name: new RegExp(`^${name}`) })
  const rowTop = (name: string) => row(name).evaluate((element) => Math.round(element.getBoundingClientRect().top))
  // Waits out any smooth scroll still running, such as the one that brings a
  // link's section into view.
  const scrollSettled = () => page.evaluate(() => new Promise<void>((resolve) => {
    let last = window.scrollY
    let still = 0
    const check = () => {
      still = window.scrollY === last ? still + 1 : 0
      last = window.scrollY
      if (still >= 10) resolve()
      else requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  }))
  const chooseInPlace = async (name: string) => {
    await scrollSettled()
    await row(name).evaluate((element) => window.scrollBy(0, element.getBoundingClientRect().top - 200))
    const before = await rowTop(name)
    expect(before).toBeLessThan(300)
    await row(name).click()
    await expect(row(name)).toHaveAttribute('aria-expanded', 'true')
    await expect(row(name)).toBeFocused()
    // A banner that loads a moment after the switch, where Settings shows its
    // banners: below the page heading and above the cards.
    await page.evaluate(() => {
      const late = document.createElement('div')
      late.id = 'late-banner'
      late.style.height = '80px'
      document.querySelector('main h1')!.closest('header')!.after(late)
    })
    await expect.poll(() => rowTop(name)).toBeCloseTo(before, -1)
    await page.evaluate(() => document.getElementById('late-banner')?.remove())
  }
  // The open Personal row is tall enough to push the card's top off screen.
  await row('Team').evaluate((element) => window.scrollBy(0, element.getBoundingClientRect().top - 200))
  expect(await page.locator('#settings-sync').evaluate((element) => element.getBoundingClientRect().top)).toBeLessThan(0)
  await chooseInPlace('Team')
  await page.goto('/')
  await expect(page.getByRole('link', { name: 'Connect the Team notebook' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Start Today/ })).toHaveCount(0)

  await page.getByRole('link', { name: 'Connect the Team notebook' }).click()
  await expect(page).toHaveURL(/\/settings/)

  // Arriving through a link to the sync section, switching still keeps the
  // tapped row in place once the banners have loaded.
  await expect(page.getByText("Team notebook isn't connected")).toBeVisible()
  await chooseInPlace('Personal')
  await chooseInPlace('Team')

  // Importing would create local-only Team notes, so it waits for the connection.
  await page.locator('input[type="file"]').first().setInputFiles({
    name: 'team.md', mimeType: 'text/markdown', buffer: Buffer.from('<!-- day:2026-11-29 -->\nImported team note\n'),
  })
  await expect(page.getByText('Connect the Team notebook before importing notes into it.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Connect Team OneDrive' })).toBeDisabled()
  await page.getByLabel('OneDrive folder link or path').fill('/Team notebook')
  await page.getByRole('button', { name: 'Use this folder' }).click()
  await expect(page.getByRole('button', { name: 'Connect Team OneDrive' })).toBeEnabled()
  await expect(page.getByRole('button', { name: /^Dropbox / })).toBeHidden()
  await expect(page.getByRole('button', { name: /^Google Drive / })).toHaveCount(0)
  await page.getByRole('button', { name: 'Advanced', exact: true }).click()
  await expect(page.getByRole('button', { name: /^Dropbox / })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Google Drive / })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Connect Team OneDrive' })).toBeEnabled()
})
