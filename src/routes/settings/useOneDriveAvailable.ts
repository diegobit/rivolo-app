import { useEffect, useState } from 'react'
import { readOneDriveClientId } from '../../lib/oneDriveAuth'

// Whether this deployment offers OneDrive sign-in. It stays hidden until the
// server says so, including while offline.
export const useOneDriveAvailable = (online: boolean) => {
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    if (!online || available) return
    let cancelled = false
    void readOneDriveClientId()
      .then((clientId) => { if (!cancelled) setAvailable(Boolean(clientId)) })
      .catch((error: unknown) => console.warn('[Settings] OneDrive availability check failed', error))
    return () => { cancelled = true }
  }, [available, online])
  return available
}
