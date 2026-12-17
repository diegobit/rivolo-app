import { expect, type Locator } from 'playwright/test'

// Settings disables its sync buttons while a sync runs, and one can start at any
// moment. An ordinary click may find the button enabled and land just after it
// is disabled, where it does nothing. This checks and presses in one step in the
// page, so the button is pressed exactly once.
export const pressBetweenSyncs = async (button: Locator) => {
  await expect(async () => {
    // Still requires a button that a person could reach.
    await button.click({ trial: true, timeout: 5_000 })
    expect(await button.evaluate((element: HTMLButtonElement) => {
      if (element.disabled) return false
      element.click()
      return true
    })).toBe(true)
  }).toPass({ timeout: 10_000 })
}
