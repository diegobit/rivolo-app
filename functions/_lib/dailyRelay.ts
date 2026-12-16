// The optional live updates relay holds one room per daily notebook. See
// workers/daily-events.
export class RelayUnreachable extends Error {}

export const reachRoom = async (rooms: DurableObjectNamespace, room: string, path: string, init?: RequestInit) => {
  let response: Response | null = null
  try { response = await rooms.get(rooms.idFromName(room)).fetch(`https://room${path}`, init) } catch { /* Reported below. */ }
  if (!response || response.status >= 500) throw new RelayUnreachable()
  return response
}

export const publishToRoom = (rooms: DurableObjectNamespace, room: string, event: object) =>
  reachRoom(rooms, room, '/publish', { method: 'POST', body: JSON.stringify(event) })
