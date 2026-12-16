import type { Page } from 'playwright/test'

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
