// The app's Graph client: the shared implementation bound to the browser's
// OneDrive session.
import { authorizedOneDriveFetch } from './oneDriveAuth'
import { getOneDriveState } from './oneDriveState'
import { createOneDriveGraph } from './oneDriveGraphApi'
import { lazy } from './lazy'

export {
  GRAPH, DEFAULT_ONEDRIVE_PATH, GraphConflict, GraphError, childAtPath, itemAddress,
  requireFolder, validItemAddress, validateOneDriveTarget, type DriveItem,
} from './oneDriveGraphApi'

export type OneDriveGraphSession = {
  authorizedOneDriveFetch: typeof authorizedOneDriveFetch
  getOneDriveState: typeof getOneDriveState
}

// Each workspace keys its Graph caches by the account in its own OneDrive state.
export const createOneDriveGraphClient = (session: OneDriveGraphSession) => createOneDriveGraph({
  authorizedFetch: (input, init) => session.authorizedOneDriveFetch(input, init),
  accountKey: async () => (await session.getOneDriveState()).accountId,
})

export const {
  graphRequest, getItem, resolveTarget, downloadItem, ensureFolder, listChildren,
  inventoryDays, ensureDayParent, uploadDay, deleteItem,
} = createOneDriveGraphClient({
  authorizedOneDriveFetch: lazy(() => authorizedOneDriveFetch),
  getOneDriveState: lazy(() => getOneDriveState),
})
