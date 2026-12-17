import { create } from 'zustand'
import {
  getActiveWorkspaceStorage,
  getWorkspaceStorage,
  useWorkspaceStore,
} from '../lib/workspaceRuntime'
import { debugLog, startDebugTimer } from '../lib/debugLogs'
import { addDays, getTodayId, isValidDayId } from '../lib/dates'
import type { Day } from '../lib/dayRepository'

type DaysState = {
  // The notebook these days were read from. Results for another notebook are
  // written to their own storage but never shown here.
  workspaceId: string
  days: Day[]
  activeDay: Day | null
  loaded: boolean
  loading: boolean
  loadingMore: boolean
  hasMorePast: boolean
  loadError: string | null
  remoteRefreshVersion: number
  loadTimeline: (options?: { preserveWindow?: boolean }) => Promise<void>
  loadOlderDays: () => Promise<void>
  loadDay: (dayId: string, workspaceId?: string) => Promise<{ created: boolean }>
  appendToToday: (line: string, workspaceId?: string) => Promise<void>
  patchDayContent: (dayId: string, content: string) => void
  updateDayContent: (dayId: string, content: string, generation?: number, workspaceId?: string) => Promise<boolean>
  moveDayDate: (fromDayId: string, toDayId: string, workspaceId?: string) => Promise<{ conflict: boolean; error?: string }>
  deleteDay: (dayId: string, workspaceId?: string) => Promise<void>
}

const storageFor = (workspaceId?: string) =>
  workspaceId ? getWorkspaceStorage(workspaceId) : getActiveWorkspaceStorage()

const RECENT_WINDOW_DAYS = 31
const INITIAL_MIN_DAYS = 15
const OLDER_PAGE_SIZE = 10
const LOG_SCOPE = 'DaysStorePerf'

const getErrorMessage = (error: unknown) => {
  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}

const sortDays = (days: Day[]) =>
  [...days].sort((a, b) => b.dayId.localeCompare(a.dayId))

const upsertDayInList = (days: Day[], day: Day) => {
  const existingIndex = days.findIndex((item) => item.dayId === day.dayId)
  if (existingIndex === -1) {
    return sortDays([day, ...days])
  }

  const next = [...days]
  next[existingIndex] = day
  return sortDays(next)
}

const mergeDays = (days: Day[], incoming: Day[]) => {
  if (!incoming.length) {
    return days
  }

  const byId = new Map(days.map((day) => [day.dayId, day]))
  for (const day of incoming) {
    byId.set(day.dayId, day)
  }

  return sortDays([...byId.values()])
}

export const useDaysStore = create<DaysState>((set, get) => ({
  workspaceId: useWorkspaceStore.getState().activeId,
  days: [],
  activeDay: null,
  loaded: false,
  loading: false,
  loadingMore: false,
  hasMorePast: false,
  loadError: null,
  remoteRefreshVersion: 0,

  loadTimeline: async (options) => {
    const loadTimer = startDebugTimer(LOG_SCOPE, 'loadTimeline', {
      recentWindowDays: RECENT_WINDOW_DAYS,
      initialMinDays: INITIAL_MIN_DAYS,
      olderPageSize: OLDER_PAGE_SIZE,
    })

    const workspace = getActiveWorkspaceStorage()
    const isCurrent = () => get().workspaceId === workspace.id
    if (!isCurrent()) return
    set({ ...(options?.preserveWindow ? {} : { loading: true }), loadError: null })
    try {
      const todayId = getTodayId()
      const oldestLoaded = get().days.at(-1)?.dayId
      const recentCutoff = addDays(todayId, -RECENT_WINDOW_DAYS)
      const cutoffDayId = options?.preserveWindow && oldestLoaded && oldestLoaded < recentCutoff
        ? oldestLoaded : recentCutoff

      const recentTimer = startDebugTimer(LOG_SCOPE, 'loadTimeline:queryRecent', {
        cutoffDayId,
      })
      const recentDays = await workspace.days.listDaysSince(cutoffDayId)
      recentTimer.end(undefined, {
        recentCount: recentDays.length,
      })

      debugLog(LOG_SCOPE, 'loadTimeline:recentWindow', {
        todayId,
        cutoffDayId,
        recentCount: recentDays.length,
      })

      let nextDays = recentDays
      if (nextDays.length < INITIAL_MIN_DAYS) {
        const oldestRecentDayId = nextDays[nextDays.length - 1]?.dayId
        const beforeDayId = oldestRecentDayId ?? addDays(todayId, 1)

        const backfillTimer = startDebugTimer(LOG_SCOPE, 'loadTimeline:queryBackfill', {
          beforeDayId,
          neededCount: INITIAL_MIN_DAYS - nextDays.length,
        })
        const backfillDays = await workspace.days.listDaysBefore(beforeDayId, INITIAL_MIN_DAYS - nextDays.length)
        backfillTimer.end(undefined, {
          fetchedCount: backfillDays.length,
        })

        nextDays = mergeDays(nextDays, backfillDays)

        debugLog(LOG_SCOPE, 'loadTimeline:backfillApplied', {
          beforeDayId,
          backfillCount: backfillDays.length,
          totalAfterBackfill: nextDays.length,
        })
      }

      const oldestLoadedDayId = nextDays[nextDays.length - 1]?.dayId

      const hasMoreTimer = startDebugTimer(LOG_SCOPE, 'loadTimeline:checkHasMore', {
        oldestLoadedDayId,
      })
      const hasMorePast = oldestLoadedDayId ? await workspace.days.hasDaysBefore(oldestLoadedDayId) : false
      hasMoreTimer.end(undefined, {
        hasMorePast,
      })

      if (!isCurrent()) return
      const pending = options?.preserveWindow ? workspace.editor.getPendingEditorDayIds() : new Set<string>()
      const current = get()
      const refreshedDays = mergeDays(nextDays, current.days.filter((day) => pending.has(day.dayId)))
      set({
        days: refreshedDays,
        remoteRefreshVersion: current.remoteRefreshVersion + (options?.preserveWindow ? 1 : 0),
        activeDay: current.activeDay ? refreshedDays.find((day) => day.dayId === current.activeDay?.dayId) ?? null : null,
        loaded: true,
        loading: false,
        loadingMore: false,
        hasMorePast,
      })

      loadTimer.end('loadTimeline:done', {
        loadedCount: nextDays.length,
        oldestLoadedDayId,
        hasMorePast,
      })
    } catch (error) {
      console.error('[DaysStore] loadTimeline:failed', { error })
      loadTimer.end('loadTimeline:failed', {
        error: getErrorMessage(error),
      })

      if (!isCurrent()) return
      set({ loaded: true, loading: false, loadingMore: false, loadError: getErrorMessage(error) })
    }
  },

  loadOlderDays: async () => {
    const state = get()
    if (state.loading || state.loadingMore || !state.hasMorePast) {
      debugLog(LOG_SCOPE, 'loadOlderDays:skipped', {
        loading: state.loading,
        loadingMore: state.loadingMore,
        hasMorePast: state.hasMorePast,
        loadedCount: state.days.length,
      })
      return
    }

    const oldestLoadedDayId = state.days[state.days.length - 1]?.dayId
    if (!oldestLoadedDayId) {
      debugLog(LOG_SCOPE, 'loadOlderDays:noCursor', {
        loadedCount: state.days.length,
      })

      set({ hasMorePast: false })
      return
    }

    const loadMoreTimer = startDebugTimer(LOG_SCOPE, 'loadOlderDays', {
      oldestLoadedDayId,
      pageSize: OLDER_PAGE_SIZE,
      loadedCountBefore: state.days.length,
    })

    const workspace = getWorkspaceStorage(state.workspaceId)
    const isCurrent = () => get().workspaceId === workspace.id
    set({ loadingMore: true })
    try {
      const olderDays = await workspace.days.listDaysBefore(oldestLoadedDayId, OLDER_PAGE_SIZE)
      if (!isCurrent()) return
      if (!olderDays.length) {
        loadMoreTimer.end('loadOlderDays:done', {
          fetchedCount: 0,
          loadedCountAfter: state.days.length,
          hasMorePast: false,
        })

        set({ loadingMore: false, hasMorePast: false })
        return
      }

      let nextOldestDayId: string | null = null
      set((currentState) => {
        const mergedDays = mergeDays(currentState.days, olderDays)
        nextOldestDayId = mergedDays[mergedDays.length - 1]?.dayId ?? null
        return {
          days: mergedDays,
        }
      })

      const hasMorePast = nextOldestDayId ? await workspace.days.hasDaysBefore(nextOldestDayId) : false
      if (!isCurrent()) return
      set({ loadingMore: false, hasMorePast })

      loadMoreTimer.end('loadOlderDays:done', {
        fetchedCount: olderDays.length,
        oldestLoadedDayId: nextOldestDayId,
        loadedCountAfter: get().days.length,
        hasMorePast,
      })
    } catch (error) {
      console.error('[DaysStore] loadOlderDays:failed', { error })
      loadMoreTimer.end('loadOlderDays:failed', {
        error: getErrorMessage(error),
      })

      if (isCurrent()) set({ loadingMore: false })
    }
  },

  loadDay: async (dayId: string, workspaceId?: string) => {
    const loadDayTimer = startDebugTimer(LOG_SCOPE, 'loadDay', { dayId })
    const workspace = storageFor(workspaceId)
    const isCurrent = () => get().workspaceId === workspace.id

    if (isCurrent()) set({ loading: true })
    try {
      const existing = await workspace.days.getDay(dayId)
      debugLog(LOG_SCOPE, 'loadDay:fetched', {
        dayId,
        found: Boolean(existing),
        contentLength: existing?.contentMd.length ?? 0,
      })

      const day = existing ?? (await workspace.days.ensureDay(dayId))
      const created = !existing
      debugLog(LOG_SCOPE, 'loadDay:resolved', {
        dayId,
        created,
        contentLength: day?.contentMd.length ?? 0,
      })
      if (isCurrent()) {
        set((state) => ({
          activeDay: day,
          days: upsertDayInList(state.days, day),
          loading: false,
        }))
      }

      loadDayTimer.end('loadDay:done', {
        dayId,
        created,
        loadedCountAfter: get().days.length,
      })

      return { created }
    } catch (error) {
      console.error('[DaysStore] loadDay:failed', { dayId, error })
      loadDayTimer.end('loadDay:failed', {
        dayId,
        error: getErrorMessage(error),
      })
      if (isCurrent()) set({ loading: false })
      return { created: false }
    }
  },

  appendToToday: async (line: string, workspaceId?: string) => {
    const text = line.trim()
    if (!text) return

    const workspace = storageFor(workspaceId)
    const todayId = getTodayId()
    const day = await workspace.days.appendLineToDay(todayId, text)
    if (!day || get().workspaceId !== workspace.id) return

    set((state) => ({
      days: upsertDayInList(state.days, day),
      activeDay: state.activeDay?.dayId === todayId ? day : state.activeDay,
    }))
  },

  patchDayContent: (dayId: string, content: string) => {
    set((state) => {
      const existing = state.days.find((item) => item.dayId === dayId)
      if (!existing || existing.contentMd === content) {
        return state
      }

      const patchedDay = {
        ...existing,
        contentMd: content,
        updatedAt: Date.now(),
      }

      return {
        days: upsertDayInList(state.days, patchedDay),
        activeDay: state.activeDay?.dayId === dayId ? patchedDay : state.activeDay,
      }
    })
  },

  updateDayContent: async (dayId: string, content: string, generation, workspaceId) => {
    const workspace = storageFor(workspaceId)
    const day = await workspace.days.saveDay(dayId, content, undefined, { draftGeneration: generation })
    if (!day) return false
    if (get().workspaceId !== workspace.id) return true
    // Typed while this save was being written: the editor is already ahead of it,
    // and showing the older text would take the newer typing away. That typing
    // may itself be stored by now; its own save shows the day.
    if (workspace.database.getPendingDayDraft(dayId) ||
      (generation !== undefined && workspace.database.getLatestDayDraftGeneration(dayId) > generation)) return true

    set((state) => ({
      days: upsertDayInList(state.days, day),
      activeDay: state.activeDay?.dayId === dayId ? day : state.activeDay,
    }))
    return true
  },

  moveDayDate: async (fromDayId: string, toDayId: string, workspaceId?: string) => {
    if (!isValidDayId(fromDayId) || !isValidDayId(toDayId)) {
      return { conflict: false, error: 'Choose a valid calendar date.' }
    }

    const workspace = storageFor(workspaceId)
    const result = await workspace.days.moveDay(fromDayId, toDayId)
    if (result.conflict || !result.day) {
      return { conflict: result.conflict }
    }
    if (get().workspaceId !== workspace.id) return { conflict: false }

    const movedDay = result.day

    set((state) => {
      const filtered = state.days.filter((day) => day.dayId !== fromDayId)
      const nextDays = upsertDayInList(filtered, movedDay)
      return {
        days: nextDays,
        activeDay: movedDay,
      }
    })

    return { conflict: false }
  },

  deleteDay: async (dayId: string, workspaceId?: string) => {
    const workspace = storageFor(workspaceId)
    await workspace.days.deleteDay(dayId)
    if (get().workspaceId !== workspace.id) return
    set((state) => ({
      days: state.days.filter((day) => day.dayId !== dayId),
      activeDay: state.activeDay?.dayId === dayId ? null : state.activeDay,
    }))
  },
}))

// A new notebook starts with an empty timeline; the remounted Timeline loads it.
useWorkspaceStore.subscribe((state, previous) => {
  if (state.activeId === previous.activeId) return
  useDaysStore.setState({
    workspaceId: state.activeId,
    days: [],
    activeDay: null,
    loaded: false,
    // The next Timeline loads immediately; it must not show the empty state.
    loading: true,
    loadingMore: false,
    hasMorePast: false,
    loadError: null,
  })
})
