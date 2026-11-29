// Settings remounts for each workspace. A workspace chosen from inside
// Settings returns to the section it was chosen from, with focus there,
// instead of jumping to the top of the page. Choosing the workspace that is
// already open remounts nothing, so the request expires on its own.
const PLACE_TTL_MS = 3000
let pending: { sectionId: string; at: number } | null = null

export const keepSettingsPlace = (sectionId: string) => { pending = { sectionId, at: Date.now() } }

export const takeSettingsPlace = () => {
  const place = pending
  pending = null
  return place && Date.now() - place.at < PLACE_TTL_MS ? place.sectionId : null
}
