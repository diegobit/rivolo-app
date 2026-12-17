import { expect, type Page } from 'playwright/test'

// Simulates only Google's sign-in script. The code exchange and cookie use the
// app's own handlers.
export const routeGoogleSignIn = async (page: Page) => {
  await page.context().route('https://accounts.google.com/gsi/client', (route) =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `window.google = {
        accounts: {
          oauth2: {
            initCodeClient: function (config) {
              return {
                requestCode: function () {
                  setTimeout(function () { config.callback({ code: 'fixture-google-code' }) }, 0)
                },
              }
            },
          },
        },
      }`,
    }),
  )
}

// Sign-in needs both Google's script and the app's client ID. Until it has them
// the app asks for another try and starts nothing, so only that answer repeats
// the click. Any other error is left for the caller to find.
export const connectGoogleDrive = async (page: Page) => {
  await expect(async () => {
    await page.getByRole('button', { name: 'Connect Google Drive', exact: true }).click()
    expect(await page.getByText('Google sign-in is still loading. Try again.', { exact: true }).count()).toBe(0)
  }).toPass({ timeout: 10_000 })
  await expect(page.getByText('Google Drive connected and activated.', { exact: true })).toBeVisible()
}
