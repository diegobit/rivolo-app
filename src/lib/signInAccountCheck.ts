import { fixedWorkspacesEnabled } from './deploymentPolicy'

// Each workspace keeps its own provider sign-in, recorded with its account.
// Before a workspace first uses a refreshed credential in a session, the
// account behind it must be the one it recorded. A credential from another
// account (a concurrent sign-in elsewhere, an old shared sign-in) makes the
// workspace reconnect instead of syncing with someone else's files.
type AccountCheck = {
  label: string
  recordedAccount: () => Promise<string | null>
  accountOf: (accessToken: string) => Promise<string | null>
  disconnect: () => Promise<unknown>
}

export const createSignInAccountCheck = ({ label, recordedAccount, accountOf, disconnect }: AccountCheck) => {
  let verified = false
  return {
    // A sign-in that recorded its account from this same credential.
    trust: () => { verified = true },
    forget: () => { verified = false },
    check: async (accessToken: string) => {
      if (verified || !fixedWorkspacesEnabled()) return
      const recorded = await recordedAccount()
      if (recorded && (await accountOf(accessToken)) !== recorded) {
        await disconnect()
        throw new Error(`${label} is signed in with another account than this workspace uses. Reconnect ${label} to keep syncing.`)
      }
      verified = true
    },
  }
}
