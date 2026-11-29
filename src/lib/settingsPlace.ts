// Settings remounts for each workspace. A workspace chosen from inside
// Settings keeps what was tapped where it was on screen, with focus there,
// instead of jumping. Only the Settings page of the chosen workspace uses the
// request, and only shortly after it was made.
const PLACE_TTL_MS = 3000

export type SettingsPlace = {
  // The element that stays put: the tapped workspace row, or a whole section.
  anchorId: string
  // The section the anchor sits in. Its scroll margin clears the page header.
  sectionId: string
  top: number
  workspaceId: string
  at: number
}

let pending: SettingsPlace | null = null

export const keepSettingsPlace = (place: Pick<SettingsPlace, 'anchorId' | 'sectionId' | 'workspaceId'>) => {
  const top = document.getElementById(place.anchorId)?.getBoundingClientRect().top ?? 0
  pending = { ...place, top, at: Date.now() }
}

export const peekSettingsPlace = (workspaceId: string) =>
  pending && pending.workspaceId === workspaceId && Date.now() - pending.at < PLACE_TTL_MS ? pending : null

export const dropSettingsPlace = () => {
  pending = null
}

// Switches workspace from inside Settings, keeping the place only when the
// switch remounts Settings.
export const switchWorkspaceFromSettings = (
  place: Pick<SettingsPlace, 'anchorId' | 'sectionId'>,
  from: string,
  to: string | null,
  select: () => Promise<boolean>,
) => {
  if (to && to !== from) keepSettingsPlace({ ...place, workspaceId: to })
  void select().then((switched) => {
    if (!switched) dropSettingsPlace()
  }, dropSettingsPlace)
}
