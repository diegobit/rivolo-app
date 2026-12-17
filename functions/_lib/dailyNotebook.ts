import { isValidDayId } from '../../src/lib/dates'

// Proves, with the caller's own provider access, that it can open a daily
// notebook folder and which file that folder holds for a day. Live updates use
// the answer, never what the browser claims.
export type DailyProvider = 'dropbox' | 'google-drive' | 'onedrive'
export type DayFile = { item: string; revision: string }
export type DailyNotebook = {
  // The same for every device and account that can open the folder.
  identity: string
  // Null when the folder no longer holds the day.
  findDay(dayId: string, item: string): Promise<DayFile | null>
}

// A request that can never succeed, so repeating it is pointless.
export class RejectedEvent extends Error {}

// Sends the request with the caller's provider token.
export type AuthorizedFetch = (url: string, init?: RequestInit) => Promise<Response>

type GraphItem = { id?: string; name?: string; eTag?: string; file?: object; folder?: object; parentReference?: { driveId?: string } }
type DropboxEntry = { '.tag'?: string; id?: string; path_lower?: string; rev?: string; shared_folder_id?: string; sharing_info?: { shared_folder_id?: string } }
type DriveFile = { id?: string; name?: string; mimeType?: string; parents?: string[]; headRevisionId?: string; trashed?: boolean; appProperties?: Record<string, string> }

const REFERENCE: Record<DailyProvider, RegExp> = {
  dropbox: /^id:[A-Za-z0-9_-]+$/,
  'google-drive': /^[A-Za-z0-9_-]+$/,
  onedrive: /^\/drives\/[A-Za-z0-9!_%.-]+\/items\/[A-Za-z0-9!_%.-]+$/,
}
export const isDailyProvider = (value: unknown): value is DailyProvider =>
  typeof value === 'string' && Object.hasOwn(REFERENCE, value)
export const isReference = (value: unknown, provider: DailyProvider): value is string =>
  typeof value === 'string' && value.length <= 1024 && REFERENCE[provider].test(value)

// Null for "not found", so a caller can tell a removed file from lost access.
const read = async <T>(send: AuthorizedFetch, url: string, init?: RequestInit): Promise<T | null> => {
  const response = await send(url, init)
  if (response.ok) return await response.json() as T
  if (response.status === 404) return null
  if (response.status === 409 && (await response.text()).includes('not_found')) return null
  throw response
}
const dayPath = (dayId: string) => `${dayId.slice(0, 4)}/${dayId.slice(5, 7)}/${dayId}.md`
const notFound = () => new Response(null, { status: 404 })

const openOneDrive = async (folder: string, send: AuthorizedFetch): Promise<DailyNotebook> => {
  const item = (path: string) =>
    read<GraphItem>(send, `https://graph.microsoft.com/v1.0${path}?$select=id,name,eTag,file,folder,parentReference`)
  const address = ({ id, parentReference }: GraphItem) => {
    if (!id || !parentReference?.driveId) throw new Response(null, { status: 502 })
    return `/drives/${encodeURIComponent(parentReference.driveId)}/items/${encodeURIComponent(id)}`
  }
  const root = await item(folder)
  if (!root) throw notFound()
  if (!root.folder) throw new RejectedEvent()
  const canonical = address(root)
  return {
    // Graph spells the same drive in different cases depending on how the
    // folder was reached.
    identity: canonical.toLowerCase(),
    findDay: async (dayId) => {
      // Reading the day through the folder proves both membership and its path.
      const file = await item(`${canonical}:/${dayPath(dayId)}`)
      return file?.file && file.eTag ? { item: address(file), revision: file.eTag } : null
    },
  }
}

const openDropbox = async (folder: string, send: AuthorizedFetch): Promise<DailyNotebook> => {
  const entry = (path: string) => read<DropboxEntry>(send, 'https://api.dropboxapi.com/2/files/get_metadata', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }),
  })
  const root = await entry(folder)
  if (!root) throw notFound()
  if (root['.tag'] !== 'folder' || !root.id || !root.path_lower) throw new RejectedEvent()
  const shared = root.sharing_info?.shared_folder_id ?? root.shared_folder_id
  return {
    identity: shared ? `shared:${shared}` : root.id,
    findDay: async (dayId) => {
      const path = `${root.path_lower}/${dayPath(dayId)}`
      const file = await entry(path)
      return file?.['.tag'] === 'file' && file.id && file.rev && file.path_lower === path ? { item: file.id, revision: file.rev } : null
    },
  }
}

const openGoogleDrive = async (folder: string, send: AuthorizedFetch): Promise<DailyNotebook> => {
  const file = (id: string) => read<DriveFile>(
    send, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=id,name,mimeType,parents,headRevisionId,trashed,appProperties`)
  const root = await file(folder)
  if (!root || root.trashed) throw notFound()
  if (root.id !== folder || root.mimeType !== 'application/vnd.google-apps.folder' || !root.appProperties?.rivoloDailySource) throw new RejectedEvent()
  return {
    identity: folder,
    findDay: async (dayId, item) => {
      // Drive has no paths: the file itself says which notebook and day it is.
      const day = await file(item)
      if (!day || day.trashed) return null
      if (!day.id || !day.headRevisionId || day.name !== `${dayId}.md` || !day.parents?.includes(folder) ||
          day.appProperties?.rivoloNotebook !== folder || day.appProperties.rivoloDay !== dayId) throw new RejectedEvent()
      return { item: day.id, revision: day.headRevisionId }
    },
  }
}

export const openDailyNotebook = (provider: DailyProvider, folder: string, send: AuthorizedFetch) =>
  (provider === 'onedrive' ? openOneDrive : provider === 'dropbox' ? openDropbox : openGoogleDrive)(folder, send)

export const isDayId = (value: unknown): value is string => typeof value === 'string' && isValidDayId(value)

const sha256 = async (text: string) => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export const roomName = (provider: DailyProvider, notebook: DailyNotebook) => sha256(`daily:${provider}:${notebook.identity}`)

// Stands for one report of a missing day. The cloud cannot confirm the
// reported item or revision, so only this hash of them leaves the Function: a
// retry gives the same one, a later deletion another.
export const missingDayRevision = async (dayId: string, item: string, revision: string) =>
  `missing:${await sha256(JSON.stringify([dayId, item, revision]))}`
