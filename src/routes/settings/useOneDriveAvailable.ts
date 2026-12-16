import { useEffect, useState } from 'react'
import { readOneDriveConfig } from '../../lib/oneDriveAuth'

export type OneDriveAvailability = {
  // Whether this deployment offers OneDrive sign-in. It stays hidden until the
  // server says so, including while offline.
  signIn: boolean
  // Whether agents can use OneDrive notebooks here. Null until the server answers.
  agentAccess: boolean | null
}

export const useOneDriveAvailable = (online: boolean): OneDriveAvailability => {
  const [availability, setAvailability] = useState<OneDriveAvailability>({ signIn: false, agentAccess: null })
  const { signIn } = availability
  useEffect(() => {
    if (!online || signIn) return
    let cancelled = false
    void readOneDriveConfig()
      .then((config) => {
        if (!cancelled) setAvailability({ signIn: Boolean(config), agentAccess: config?.agentAccess ?? false })
      })
      .catch((error: unknown) => console.warn('[Settings] OneDrive availability check failed', error))
    return () => { cancelled = true }
  }, [signIn, online])
  return availability
}
