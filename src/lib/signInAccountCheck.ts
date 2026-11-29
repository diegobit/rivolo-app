import { fixedWorkspacesEnabled } from './deploymentPolicy'

// Each workspace keeps its own provider sign-in, recorded with its account.
// Every refreshed credential must belong to that account before the workspace
// uses it: a credential from another account (a concurrent sign-in elsewhere,
// an old shared sign-in, a late response) makes the workspace reconnect
// instead of syncing with someone else's files. Refreshes happen about once
// an hour, so each costs one account lookup.
type AccountCheck = {
  label: string
  recordedAccount: () => Promise<string | null>
  accountOf: (accessToken: string) => Promise<string | null>
  disconnect: () => Promise<unknown>
}

export const createSignInAccountCheck = ({ label, recordedAccount, accountOf, disconnect }: AccountCheck) =>
  async (accessToken: string) => {
    if (!fixedWorkspacesEnabled()) return
    const recorded = await recordedAccount()
    if (!recorded) return
    const actual = await accountOf(accessToken)
    // An answer without an account cannot decide; sync retries later.
    if (!actual) throw new Error(`Rivolo could not confirm the ${label} account. Sync will retry.`)
    if (actual !== recorded) {
      await disconnect()
      throw new Error(`${label} is signed in to a different account than this workspace uses. Reconnect ${label} with this workspace's account to keep syncing.`)
    }
  }
