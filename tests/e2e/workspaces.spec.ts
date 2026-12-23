import { expect, test, type Page } from 'playwright/test'
import { waitForPersistedContent } from './helpers/persisted'

test.use({ serviceWorkers: 'block' })

const note = (page: Page) => page.locator('.cm-content[contenteditable="true"]').first()
const isNarrow = (page: Page) => (page.viewportSize()?.width ?? 1440) < 700
const chooserTrigger = (page: Page) => page.getByRole('button', { name: /^Change workspace · / })
const chooserMenu = (page: Page) => isNarrow(page)
  ? page.getByRole('dialog', { name: 'Switch workspace' })
  : page.getByRole('menu', { name: 'Switch workspace' })

async function startToday(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Start Today', exact: true }).click()
  await expect(note(page)).toBeVisible()
}

async function openSettings(page: Page) {
  if (isNarrow(page)) await page.getByRole('button', { name: /^Menu(?:,|$)/ }).click()
  await page.getByRole('link', { name: 'Settings', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  await page.getByRole('link', { name: /^(Workspaces|Sync & Data)$/ }).click()
  await expect(page.getByRole('region', { name: /^(Workspaces|Sync & Data)$/ })).toBeVisible()
}

async function backToTimeline(page: Page) {
  await page.getByRole('link', { name: 'Back', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Home', exact: true })).toBeVisible()
}

async function addWorkspace(page: Page, name: string, color = 'Purple', icon = 'Compass') {
  await openSettings(page)
  await page.getByRole('button', { name: 'Add workspace', exact: true }).click()
  await page.getByLabel('Name', { exact: true }).fill(name)
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click()
  await expect(page.getByRole('button', { name: `Customize ${name}`, exact: true })).toBeVisible()
  await page.getByRole('radio', { name: color, exact: true }).locator('..').click()
  await expect(page.getByRole('radio', { name: color, exact: true })).toBeChecked()
  await page.getByRole('radio', { name: icon, exact: true }).locator('..').click()
  await expect(page.getByRole('radio', { name: icon, exact: true })).toBeChecked()
}

async function switchWithChooser(page: Page, name: string) {
  await chooserTrigger(page).click()
  const menu = chooserMenu(page)
  await expect(menu).toBeVisible()
  await menu.getByRole('menuitemradio', { name: new RegExp('^' + name) }).click()
  await expect(chooserTrigger(page)).toHaveAccessibleName(`Change workspace · ${name}`)
}

const workspaceChromeHidden = async (page: Page) => {
  await expect(chooserTrigger(page)).toHaveCount(0)
  expect(await page.getByRole('banner').textContent()).not.toContain('×')
  await expect(page.locator('.workspace-title')).toHaveCount(0)
}

test('single-notebook default keeps workspace chrome hidden until a custom second workspace exists', async ({ page }) => {
  await startToday(page)
  await workspaceChromeHidden(page)

  await openSettings(page)
  await expect(page.getByRole('link', { name: 'Sync & Data', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Customize Personal', exact: true })).toHaveCount(0)
  await page.getByRole('button', { name: 'Add workspace', exact: true }).click()
  await page.getByLabel('Name', { exact: true }).fill('Studio')
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click()
  await expect(page.getByRole('link', { name: 'Workspaces', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Customize Studio', exact: true })).toBeVisible()
  await page.getByRole('radio', { name: 'Purple', exact: true }).locator('..').click()
  await expect(page.getByRole('radio', { name: 'Purple', exact: true })).toBeChecked()
  await page.getByRole('radio', { name: 'Compass', exact: true }).locator('..').click()
  await expect(page.getByRole('radio', { name: 'Compass', exact: true })).toBeChecked()

  await backToTimeline(page)
  const header = page.getByRole('banner')
  if (!isNarrow(page)) await expect(header).toContainText('×')
  await expect(chooserTrigger(page)).toHaveAccessibleName('Change workspace · Personal')
  await expect(chooserTrigger(page)).toBeVisible()

  await chooserTrigger(page).click()
  const menu = chooserMenu(page)
  await expect(menu).toBeVisible()
  const studio = menu.getByRole('menuitemradio', { name: /^Studio/ })
  await expect(studio).toBeVisible()
  await expect(studio.locator('.workspace-badge').first()).toHaveAttribute('data-tone', 'purple')
  await expect(studio.locator('.workspace-badge').first()).toHaveAttribute('data-icon', 'compass')
  await expect(studio).not.toContainText('Notes')
  await expect(menu.getByRole('menuitemradio', { name: /^All/ })).toContainText('Read-only')
  const manage = menu.getByRole('menuitem', { name: 'Manage workspaces', exact: true })
  await expect(manage).toHaveAttribute('href', '/settings?tab=workspaces')
  const personalItem = menu.getByRole('menuitemradio', { name: /^Personal/ })
  await expect(personalItem).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitemradio', { name: /^Studio/ })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(menu.getByRole('menuitemradio', { name: /^All/ })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(manage).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(personalItem).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
})

test('workspaces keep independent notes and drafts, toggle by shortcut, and All opens a read-only day', async ({ page }) => {
  await startToday(page)
  const personalLines = Array.from({ length: 55 }, (_, index) => `Personal line ${index + 1}`)
  // Keep the marker within both the initial narrow mobile viewport and the
  // scrolled desktop viewport so CodeMirror virtualization never hides it.
  personalLines.splice(17, 0, 'UNIQUE Personal marker')
  const personalNote = personalLines.join('\n')
  await note(page).fill(personalNote)
  await waitForPersistedContent(page, (saved) => saved.days.some((day) => day.content_md.includes('UNIQUE Personal marker')))

  await addWorkspace(page, 'Studio')
  await backToTimeline(page)
  await expect(chooserTrigger(page)).toHaveAccessibleName('Change workspace · Personal')
  await expect(note(page)).toContainText('UNIQUE Personal marker')

  if (!isNarrow(page)) {
    await page.evaluate(() => window.scrollTo({ top: 380, behavior: 'instant' }))
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300)
  }

  // Switch before the editor blurs: the workspace leave hook still saves the draft.
  if (!isNarrow(page)) {
    await page.keyboard.press('ControlOrMeta+Shift+s')
  } else {
    await switchWithChooser(page, 'Studio')
  }
  await expect(chooserTrigger(page)).toHaveAccessibleName('Change workspace · Studio')
  await page.getByRole('button', { name: 'Start Today', exact: true }).click()
  await expect(note(page)).toBeVisible()
  await note(page).fill('UNIQUE Studio marker')
  await expect(note(page)).toContainText('UNIQUE Studio marker')
  await expect(note(page)).not.toContainText('UNIQUE Personal marker')

  await switchWithChooser(page, 'Personal')
  await expect(note(page)).toBeVisible()
  await expect(note(page)).toContainText('UNIQUE Personal marker')
  await expect(note(page)).not.toContainText('UNIQUE Studio marker')
  if (!isNarrow(page)) {
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(200)
    await page.keyboard.press('ControlOrMeta+Shift+s')
    await expect(chooserTrigger(page)).toHaveAccessibleName('Change workspace · Studio')
    await expect(note(page)).toContainText('UNIQUE Studio marker')
    await page.keyboard.press('ControlOrMeta+Shift+s')
    await expect(chooserTrigger(page)).toHaveAccessibleName('Change workspace · Personal')
  }

  await switchWithChooser(page, 'All')
  await expect(chooserTrigger(page)).toHaveAccessibleName('Change workspace · All')
  const all = page.getByRole('region', { name: 'All workspaces, read-only timeline' })
  await expect(all).toBeVisible()
  await expect(all.getByText('Read-only · tap a workspace tag to edit', { exact: true })).toBeVisible()
  await expect(all.getByText('UNIQUE Personal marker', { exact: true })).toBeVisible()
  await expect(all.getByText('UNIQUE Studio marker', { exact: true })).toBeVisible()
  await expect(all.locator('[contenteditable="true"]')).toHaveCount(0)
  await expect(page.getByPlaceholder('Ask Rivolo')).toHaveCount(0)

  const personalTag = all.getByRole('button', { name: /^Open Personal, Today/ })
  const studioTag = all.getByRole('button', { name: /^Open Studio, Today/ })
  await expect(personalTag.locator('.workspace-badge')).toHaveAttribute('data-tone', 'blue')
  await expect(studioTag.locator('.workspace-badge')).toHaveAttribute('data-tone', 'purple')
  await studioTag.click()
  await expect(chooserTrigger(page)).toHaveAccessibleName('Change workspace · Studio')
  await expect(note(page)).toContainText('UNIQUE Studio marker')
  await expect(note(page)).not.toContainText('UNIQUE Personal marker')
})

test('editing a hidden workspace, reordering, and deleting it keeps personal notes and theme', async ({ page }) => {
  await startToday(page)
  await note(page).fill('PERSONAL KEPT NOTE')
  await waitForPersistedContent(page, (saved) => saved.days.some((day) => day.content_md.includes('PERSONAL KEPT NOTE')))

  await addWorkspace(page, 'Studio')
  await backToTimeline(page)
  await expect(note(page)).toContainText('PERSONAL KEPT NOTE')

  // App-wide appearance lives with the app, not one notebook.
  await openSettings(page)
  await page.getByRole('link', { name: 'Appearance', exact: true }).click()
  const theme = page.getByRole('group', { name: 'Theme', exact: true })
  await theme.getByRole('button', { name: 'Dark', exact: true }).click()
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
  await waitForPersistedContent(page, (saved) => saved.settings['appearance.theme'] === 'dark')

  await page.getByRole('link', { name: 'Workspaces', exact: true }).click()
  const workspaces = page.getByRole('region', { name: 'Workspaces', exact: true })
  // Select and edit Studio while the Timeline stays on Personal.
  await workspaces.getByRole('link', { name: /^Studio/ }).click()
  await expect(page).toHaveURL(/workspace=studio/)
  await page.getByRole('button', { name: 'Customize Studio', exact: true }).click()
  const nameInput = page.getByLabel('Name', { exact: true })
  await nameInput.fill('Atlas')
  await nameInput.press('Enter')
  await expect(workspaces.getByRole('link', { name: /^Atlas/ })).toBeVisible()

  // Reorder so Atlas becomes the first workspace.
  await page.getByRole('button', { name: 'Move Atlas up', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Move Atlas up', exact: true })).toBeDisabled()

  await backToTimeline(page)
  await expect(chooserTrigger(page)).toHaveAccessibleName('Change workspace · Personal')
  await expect(note(page)).toContainText('PERSONAL KEPT NOTE')
  await chooserTrigger(page).click()
  const menu = chooserMenu(page)
  const labels = await menu.getByRole('menuitemradio').allTextContents()
  expect(labels[0]).toContain('Atlas')
  expect(labels[1]).toContain('Personal')
  expect(labels[2]).toContain('All')
  await page.keyboard.press('Escape')

  // Enter All, then delete the second workspace from Settings while All is open.
  await switchWithChooser(page, 'All')
  await expect(page.getByRole('region', { name: 'All workspaces, read-only timeline' })).toBeVisible()
  await openSettings(page)
  const allSettingsWorkspaces = page.getByRole('region', { name: 'Workspaces', exact: true })
  await allSettingsWorkspaces.getByRole('link', { name: /^Atlas/ }).click()
  await page.getByRole('button', { name: 'Customize Atlas', exact: true }).click()
  await page.getByRole('button', { name: 'Delete workspace', exact: true }).click()
  const confirm = page.getByRole('alertdialog')
  await expect(confirm).toContainText('Delete “Atlas”?')
  await confirm.getByRole('button', { name: 'Delete from this device', exact: true }).click()
  await expect(allSettingsWorkspaces.getByRole('link', { name: /^Atlas/ })).toHaveCount(0)

  await backToTimeline(page)
  await workspaceChromeHidden(page)
  await expect(page.getByRole('region', { name: 'All workspaces, read-only timeline' })).toHaveCount(0)
  await expect(note(page)).toContainText('PERSONAL KEPT NOTE')
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')

  await page.reload()
  await workspaceChromeHidden(page)
  await expect(note(page)).toContainText('PERSONAL KEPT NOTE')
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
})

test('narrow 390px workspace chooser and settings stay within the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await startToday(page)
  await addWorkspace(page, 'Studio')
  await backToTimeline(page)

  const noOverflow = async () => {
    const widths = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }))
    expect(widths.scroll).toBeLessThanOrEqual(widths.viewport)
  }
  await noOverflow()
  const trigger = chooserTrigger(page)
  await expect(trigger).toBeVisible()
  const triggerBox = (await trigger.boundingBox())!
  expect(triggerBox.x).toBeGreaterThanOrEqual(0)
  expect(triggerBox.x + triggerBox.width).toBeLessThanOrEqual(390)
  expect(triggerBox.width).toBeGreaterThanOrEqual(44)
  expect(triggerBox.height).toBeGreaterThanOrEqual(44)

  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Switch workspace' })
  await expect(dialog).toBeVisible()
  await noOverflow()
  const menuBox = (await dialog.boundingBox())!
  expect(menuBox.x).toBeGreaterThanOrEqual(0)
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(390)
  expect(menuBox.y).toBeGreaterThanOrEqual(0)
  expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(844)
  expect(menuBox.width).toBeLessThan(390 * 0.85)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  await openSettings(page)
  await noOverflow()
  await page.getByRole('button', { name: 'Customize Studio', exact: true }).click()
  await expect(page.getByRole('radio', { name: 'Purple', exact: true })).toBeVisible()
  await noOverflow()
})

test('workspace editor keeps controls live after rename and manages keyboard focus', async ({ page }) => {
  await startToday(page)
  await openSettings(page)
  const section = page.getByRole('region', { name: /^(Workspaces|Sync & Data)$/ })
  await section.getByRole('button', { name: 'Add workspace', exact: true }).click()
  const addName = page.getByLabel('Name', { exact: true })
  await expect(addName).toBeFocused()
  await addName.fill('Studio')
  await section.getByRole('button', { name: 'Create workspace', exact: true }).click()
  const workspaces = page.getByRole('region', { name: 'Workspaces', exact: true })
  await expect(workspaces.getByRole('button', { name: 'Customize Studio', exact: true })).toBeVisible()
  const nameInput = page.getByLabel('Name', { exact: true })
  await expect(nameInput).toBeFocused()
  await expect(
    workspaces.getByRole('status').filter({ hasText: 'Workspace “Studio” created.' }),
  ).toBeAttached()

  // M2: arrow keys cycle the color and icon radios without dropping focus.
  const green = page.getByRole('radio', { name: 'Green', exact: true })
  await green.focus()
  await expect(green).toBeFocused()
  await page.keyboard.press('ArrowRight')
  const yellow = page.getByRole('radio', { name: 'Yellow', exact: true })
  await expect(yellow).toBeFocused()
  await expect(yellow).toBeChecked()
  await expect(green).not.toBeChecked()
  await page.keyboard.press('ArrowLeft')
  await expect(green).toBeFocused()
  await expect(green).toBeChecked()

  const person = page.getByRole('radio', { name: 'Person', exact: true })
  await person.focus()
  await page.keyboard.press('ArrowRight')
  const team = page.getByRole('radio', { name: 'Team', exact: true })
  await expect(team).toBeFocused()
  await expect(team).toBeChecked()
  await page.keyboard.press('ArrowLeft')
  await expect(person).toBeFocused()
  await expect(person).toBeChecked()

  // M1: clicks immediately after editing and blurring the name still register.
  await nameInput.fill('Renamed')
  const orange = page.getByRole('radio', { name: 'Orange', exact: true })
  await orange.locator('..').click()
  await expect(orange).toBeChecked()
  await expect(workspaces.getByRole('link', { name: /^Renamed/ })).toBeVisible()

  await nameInput.fill('Renamed Again')
  await page.getByRole('button', { name: 'Delete workspace', exact: true }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toBeVisible()

  // M3: confirmation focuses Cancel; Escape restores Delete workspace.
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true })
  await expect(cancel).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  const deleteButton = page.getByRole('button', { name: 'Delete workspace', exact: true })
  await expect(deleteButton).toBeFocused()
  await deleteButton.click()
  await cancel.click()
  await expect(dialog).toHaveCount(0)
  await expect(deleteButton).toBeFocused()

  await expect(workspaces.getByRole('link', { name: /^Renamed Again/ })).toBeVisible()
  const moveUp = workspaces.getByRole('button', { name: 'Move Renamed Again up', exact: true })
  const moveDown = workspaces.getByRole('button', { name: 'Move Renamed Again down', exact: true })
  await moveUp.click()
  await expect(moveUp).toBeDisabled()
  await expect(moveDown).toBeFocused()
  await moveDown.click()
  await expect(moveDown).toBeDisabled()
  await expect(moveUp).toBeFocused()

  await deleteButton.click()
  await dialog.getByRole('button', { name: 'Delete from this device', exact: true }).click()
  const singleSection = page.getByRole('region', { name: 'Sync & Data', exact: true })
  await expect(singleSection.getByRole('button', { name: 'Add workspace', exact: true })).toBeFocused()
  await expect(page.getByRole('link', { name: 'Sync & Data', exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: /^Renamed Again/ })).toHaveCount(0)
  await expect(
    singleSection.getByRole('status').filter({ hasText: 'Workspace “Renamed Again” deleted.' }),
  ).toBeAttached()
})
