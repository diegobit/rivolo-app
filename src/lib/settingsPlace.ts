// Settings remounts for each workspace. A workspace chosen from inside
// Settings keeps the section it was chosen from exactly where it was on screen,
// with focus there, instead of jumping. Choosing the workspace that is
// already open remounts nothing, so the request expires on its own.
const PLACE_TTL_MS = 3000
let pending: { sectionId: string; top: number; at: number } | null = null

export const keepSettingsPlace = (sectionId: string) => {
  const top = document.getElementById(sectionId)?.getBoundingClientRect().top ?? 0
  pending = { sectionId, top, at: Date.now() }
}

export const takeSettingsPlace = () => {
  const place = pending
  pending = null
  return place && Date.now() - place.at < PLACE_TTL_MS ? place : null
}
