import { listDays } from './dayRepository'
import type { Day } from './dayRepository'
import { lazy } from './lazy'

export const formatContext = (days: Day[]) => {
  return days
    .map((day) => {
      const content = day.contentMd.trim() || '(empty)'
      return `<!-- day:${day.dayId} -->\n${day.humanTitle}\n${'-'.repeat(Math.max(3, day.humanTitle.length))}\n\n${content}`
    })
    .join('\n\n')
}

export const createLlmContext = (days: { listDays: typeof listDays }) => {
  const buildContextDays = async (query: string) => {
    void query
    const allDays = await days.listDays(10000) // Get all days
    return allDays
  }
  return { buildContextDays, formatContext }
}

export const { buildContextDays } = createLlmContext({ listDays: lazy(() => listDays) })
