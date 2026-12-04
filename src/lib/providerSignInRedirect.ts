import { flushDatabaseSave } from './db'
import { releasePrimaryTab } from './tabSyncCoordinator'

export async function redirectToProviderSignIn(url: string) {
  await flushDatabaseSave()
  window.location.assign(url)
  // WebKit can reach the OAuth callback without delivering pagehide to the
  // departing document. Release its lease now that its writes are durable.
  releasePrimaryTab()
}
