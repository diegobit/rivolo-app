import { expect, test } from 'playwright/test'

// Team notes are shared, so an unconnected Team notebook takes no new notes:
// its empty screen offers only the connection, and Settings leads with
// OneDrive while the other providers stay one tap away.
test('an unconnected Team notebook connects before anyone writes in it', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Start Today' }).click()
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: /^(Workspaces|Cloud sync)$/ })).toBeVisible()
  test.skip(await page.getByRole('heading', { name: 'Workspaces', exact: true }).count() === 0, 'Single-notebook build')

  // Workspaces is the first card in Settings.
  const headings = await page.locator('main h2').allTextContents()
  expect(headings[0]).toBe('Workspaces')

  // Choosing Team inside Settings keeps the Workspaces card where it was.
  const teamRow = page.locator('#settings-sync').getByRole('button', { name: /^Team/ })
  await page.evaluate(() => window.scrollTo(0, 0))
  await teamRow.scrollIntoViewIfNeeded()
  const before = await page.locator('#settings-sync').evaluate((element) => element.getBoundingClientRect().top)
  await teamRow.click()
  await expect(page.locator('#settings-sync').getByRole('button', { name: /^Team/ })).toHaveAttribute('aria-expanded', 'true')
  await expect.poll(() => page.locator('#settings-sync').evaluate((element) => Math.round(element.getBoundingClientRect().top))).toBeCloseTo(before, -1)
  await page.goto('/')
  await expect(page.getByRole('link', { name: 'Connect the Team notebook' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Start Today/ })).toHaveCount(0)

  await page.getByRole('link', { name: 'Connect the Team notebook' }).click()
  await expect(page).toHaveURL(/\/settings/)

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
  await page.getByText('Other options: Dropbox, Google Drive', { exact: true }).click()
  await expect(page.getByRole('button', { name: /^Dropbox / })).toBeVisible()
})
