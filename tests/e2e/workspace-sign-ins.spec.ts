import { expect, test } from 'playwright/test'
import { connectDropbox } from './helpers/dropbox'

// Provider HTTP is routed by the test; a service worker would bypass routing.
test.use({ serviceWorkers: 'block' })

// Each workspace keeps its own provider sign-in. Only Dropbox's external HTTP
// is simulated; the callback, code exchange and cookie writes use the actual
// Pages handlers, so the cookie names are the server's own.
test('Team signs in to Dropbox with its own credential and leaves Personal signed out', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Start Today' }).click()
  await page.goto('/settings')
  // Builds with one notebook (Rivolo) have no workspaces to keep apart.
  await expect(page.getByRole('heading', { name: /^(Workspaces|Cloud sync)$/ })).toBeVisible()
  test.skip(await page.getByRole('heading', { name: 'Workspaces', exact: true }).count() === 0, 'Single-notebook build')
  await page.locator('#settings-sync').getByRole('button', { name: /^Team/ }).click()
  await expect(page.locator('#settings-sync').getByRole('button', { name: /^Team/ })).toHaveAttribute('aria-expanded', 'true')

  await connectDropbox(page)
  await expect(page.locator('#settings-sync').getByRole('button', { name: /^Team/ })).toHaveAttribute('aria-expanded', 'true')
  const names = (await page.context().cookies()).map((cookie) => cookie.name).filter((name) => name.startsWith('rivolo_dropbox_refresh'))
  expect(names).toHaveLength(1)
  expect(names[0]).toMatch(/^rivolo_dropbox_refresh__[0-9a-f-]{36}$/)
  await page.getByRole('button', { name: 'Basic', exact: true }).click()
  await expect(page.getByRole('button', { name: /^Dropbox / })).toHaveCount(0)
  await page.getByRole('button', { name: 'Manage active sync provider in Advanced' }).click()
  await expect(page.getByRole('button', { name: /^Dropbox / })).toContainText('Connected')

  // Personal has no Dropbox sign-in of its own.
  await page.locator('#settings-sync').getByRole('button', { name: /^Personal/ }).click()
  await expect(page.locator('#settings-sync').getByRole('button', { name: /^Personal/ })).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('button', { name: /^Dropbox / })).toContainText('Not connected')
})
