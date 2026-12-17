import { test, expect, type Page } from 'playwright/test'
import { connectDropbox } from './helpers/dropbox'
import { pressBetweenSyncs } from './helpers/syncControls'

// A refused token refresh disconnects the provider without deselecting it and
// records no lasting error. Only Dropbox's HTTP and the refused refresh are
// routed; the auth client, stored state, stores and shell are real.
test.use({ serviceWorkers: 'block' })

const openAttention = async (page: Page, isMobile: boolean) => {
  if (isMobile) await page.getByRole('button', { name: /^Menu/ }).click()
  else await page.getByRole('button', { name: /needs? attention$/ }).click()
  return page.getByRole('link', { name: /is disconnected/ })
}

test('a lost sign-in warns on the Timeline until the provider reconnects', async ({ page, isMobile }, testInfo) => {
  await page.goto('/settings#settings-data')
  await page.locator('input[type="file"]').setInputFiles({
    name: 'local.md', mimeType: 'text/markdown',
    buffer: Buffer.from('<!-- day:2024-01-03 -->\nJanuary 3\n---\n\nLocal note\n'),
  })
  await expect(page.getByText(/Imported 1 day/)).toBeVisible()
  await connectDropbox(page, { content: '<!-- day:2024-01-03 -->\nJanuary 3\n---\n\nLocal note\n', rev: 'rev-1' })

  // The refresh cookie is refused from now on; a reload drops the in-memory token.
  await page.route('**/api/dropbox/token', (route) =>
    route.fulfill({ status: 401, json: { error: 'Sign in to Dropbox again.', code: 'AUTH_RECONNECT' } }))
  await page.reload()
  await pressBetweenSyncs(page.getByRole('button', { name: 'Push to Dropbox', exact: true }))
  await expect(page.locator('#settings-sync').getByText('Not connected', { exact: true }).first()).toBeVisible()

  await page.goto('/')
  const warning = await openAttention(page, isMobile)
  await expect(warning).toBeVisible()
  await expect(warning).toContainText('Sign in to Dropbox again to sync. Until then, notes stay on this device.')
  await expect(warning).toHaveAttribute('href', '/settings?tab=workspaces&syncProvider=dropbox#settings-sync')
  if (isMobile) {
    // Neither direction runs without a sign-in, so the warning takes their place.
    await expect(page.getByRole('button', { name: /^Pull,/ })).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^Push,/ })).toHaveCount(0)
  }
  await testInfo.attach('disconnected-warning', { body: await page.screenshot(), contentType: 'image/png' })

  // Nothing about it lives in memory: the warning is back after a reload.
  await page.reload()
  await expect(await openAttention(page, isMobile)).toBeVisible()

  await warning.click()
  await expect(page).toHaveURL(/\/settings\?tab=workspaces&syncProvider=dropbox#settings-sync$/)
  await expect(page.getByRole('button', { name: 'Connect Dropbox', exact: true })).toBeVisible()
})
