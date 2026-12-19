import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { DAILY_ANALYST_SYSTEM_PROMPT } from '../src/lib/llm/systemPrompts.js'
import {
  filterDays,
  listMentionsFromDays,
  listOpenTodosFromDays,
  listTagsFromDays,
  searchDaysInMemory,
  type Day,
  type DayFilterOptions,
  type SearchFilter,
} from '../src/lib/notesCore.js'

const DEFAULT_LIST_LIMIT = 30
const DEFAULT_SEARCH_LIMIT = 30
const DEFAULT_TOKEN_LIMIT = 100
const MAX_LIST_LIMIT = 200
const MAX_SEARCH_LIMIT = 100
const MAX_CONTENT_CHARS = 100_000
const DEFAULT_CONTENT_CHARS = 20_000
const MAX_COMBINED_DAILY_FILES_PER_WORKSPACE = 80
const MAX_COMBINED_CONTENT_BUDGET_CHARS = 100_000
const DAY_ID_PATTERN = /^\d{4}-\d{2}-\d{2}$/

const dayIdSchema = z.string().regex(DAY_ID_PATTERN, 'Use YYYY-MM-DD.')
const searchFilterSchema = z.enum(['open-todos', 'tags', 'mentions', 'headings'])
export type WorkspaceReadDescriptor = {
  workspace: string
  label: string
  provider: 'dropbox' | 'google-drive' | 'onedrive'
  daily: boolean
  time_zone?: string
}

export type WorkspaceReadOptions = DayFilterOptions & {
  includeBeforeDayId?: boolean
  maxFiles?: number
  concurrency?: number
}

export type WorkspaceReadRuntime = {
  workspaces: readonly WorkspaceReadDescriptor[]
  loadWorkspaceNotes: (
    workspace: string,
    options?: WorkspaceReadOptions,
  ) => Promise<NotesSnapshot>
}

type ToolHandler = () => Promise<CallToolResult> | CallToolResult

export type NotesSnapshot = {
  source: unknown
  warnings: string[]
  days: Day[]
  truncated?: boolean
  scannedThroughDayId?: string
}

export type LoadNotes = (options?: DayFilterOptions) => Promise<NotesSnapshot>

const jsonResult = (value: unknown): CallToolResult => ({
  content: [
    {
      type: 'text',
      text: JSON.stringify(value, null, 2),
    },
  ],
})

const errorResult = (error: unknown): CallToolResult => ({
  isError: true,
  content: [
    {
      type: 'text',
      text: error instanceof Error ? error.message : 'Unknown MCP server error.',
    },
  ],
})

const runTool = async (handler: ToolHandler) => {
  try {
    return await handler()
  } catch (error) {
    return errorResult(error)
  }
}

const clampLimit = (value: number | undefined, defaultValue: number, maxValue: number) =>
  Math.min(Math.max(value ?? defaultValue, 1), maxValue)

const validateDateRange = (dateFrom?: string, dateTo?: string) => {
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new Error('date_from must be earlier than or equal to date_to.')
  }
}

const truncate = (value: string, maxChars: number) => {
  if (value.length <= maxChars) {
    return { text: value, truncated: false }
  }

  return { text: value.slice(0, maxChars), truncated: true }
}

const toDaySummary = (day: Day, includeContent: boolean, maxContentChars: number) => {
  const content = includeContent ? truncate(day.contentMd, maxContentChars) : null

  return {
    day_id: day.dayId,
    human_title: day.humanTitle,
    content_chars: day.contentMd.length,
    is_empty: !day.contentMd.trim(),
    updated_at: new Date(day.updatedAt).toISOString(),
    ...(content
      ? {
          content_md: content.text,
          content_truncated: content.truncated,
        }
      : {}),
  }
}

const loadFilteredDays = async (loadNotes: LoadNotes, options: DayFilterOptions = {}) => {
  const notesFile = await loadNotes(options)
  return {
    ...notesFile,
    days: filterDays(notesFile.days, options),
  }
}

export const registerReadTools = (server: McpServer, loadNotes: LoadNotes) => {
  server.registerTool(
    'get_system_prompt',
    {
      title: 'Get Daily Analyst System Prompt',
      description: 'Return the Daily Notes Analyst system prompt used by Rivolo.',
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool(() =>
        jsonResult({
          name: 'Daily Notes Analyst',
          prompt: DAILY_ANALYST_SYSTEM_PROMPT,
        }),
      ),
  )

  server.registerTool(
    'list_days',
    {
      title: 'List Days',
      description: 'List Rivolo day entries from the configured notes source. Metadata only by default.',
      inputSchema: {
        date_from: dayIdSchema.optional(),
        date_to: dayIdSchema.optional(),
        before_day_id: dayIdSchema.optional(),
        limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
        include_empty: z.boolean().optional(),
        include_content: z.boolean().optional(),
        max_content_chars: z.number().int().min(1).max(MAX_CONTENT_CHARS).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        validateDateRange(args.date_from, args.date_to)
        const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT)
        const maxContentChars = clampLimit(args.max_content_chars, DEFAULT_CONTENT_CHARS, MAX_CONTENT_CHARS)
        const notesFile = await loadFilteredDays(loadNotes, {
          dateFrom: args.date_from,
          dateTo: args.date_to,
          beforeDayId: args.before_day_id,
          includeEmpty: args.include_empty ?? false,
        })
        const days = notesFile.days.slice(0, limit)

        return jsonResult({
          source: notesFile.source,
          warnings: notesFile.warnings,
          count: days.length,
          total_matches: notesFile.days.length,
          has_more: notesFile.days.length > days.length,
          days: days.map((day) => toDaySummary(day, Boolean(args.include_content), maxContentChars)),
        })
      }),
  )

  server.registerTool(
    'get_day',
    {
      title: 'Get Day',
      description: 'Return the full markdown content for one Rivolo day entry.',
      inputSchema: {
        day_id: dayIdSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const notesFile = await loadNotes({ dateFrom: args.day_id, dateTo: args.day_id })
        const day = notesFile.days.find((candidate) => candidate.dayId === args.day_id)

        if (!day) {
          return jsonResult({
            source: notesFile.source,
            warnings: notesFile.warnings,
            found: false,
            day_id: args.day_id,
          })
        }

        return jsonResult({
          source: notesFile.source,
          warnings: notesFile.warnings,
          found: true,
          day: toDaySummary(day, true, MAX_CONTENT_CHARS),
        })
      }),
  )

  server.registerTool(
    'search_notes',
    {
      title: 'Search Notes',
      description: 'Search Rivolo notes by text, open todos, tags, mentions, or headings.',
      inputSchema: {
        query: z.string().optional(),
        filter: searchFilterSchema.optional(),
        date_from: dayIdSchema.optional(),
        date_to: dayIdSchema.optional(),
        limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        validateDateRange(args.date_from, args.date_to)
        const limit = clampLimit(args.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)
        const notesFile = await loadFilteredDays(loadNotes, {
          dateFrom: args.date_from,
          dateTo: args.date_to,
          includeEmpty: false,
        })
        const results = searchDaysInMemory(
          notesFile.days,
          args.query ?? '',
          { filter: (args.filter as SearchFilter | undefined) ?? null },
          limit,
        )

        return jsonResult({
          source: notesFile.source,
          warnings: notesFile.warnings,
          count: results.length,
          results: results.map((result) => ({
            day: toDaySummary(result.day, false, DEFAULT_CONTENT_CHARS),
            block_kind: result.blockKind,
            matched_blocks: result.matchedBlocks,
          })),
        })
      }),
  )

  server.registerTool(
    'get_recent_days',
    {
      title: 'Get Recent Days',
      description: 'Return the most recent non-empty Rivolo days.',
      inputSchema: {
        limit: z.number().int().min(1).max(60).optional(),
        include_content: z.boolean().optional(),
        max_content_chars: z.number().int().min(1).max(MAX_CONTENT_CHARS).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const limit = clampLimit(args.limit, 7, 60)
        const maxContentChars = clampLimit(args.max_content_chars, DEFAULT_CONTENT_CHARS, MAX_CONTENT_CHARS)
        const notesFile = await loadFilteredDays(loadNotes, { includeEmpty: false })
        const days = notesFile.days.slice(0, limit)

        return jsonResult({
          source: notesFile.source,
          warnings: notesFile.warnings,
          count: days.length,
          days: days.map((day) => toDaySummary(day, Boolean(args.include_content), maxContentChars)),
        })
      }),
  )

  server.registerTool(
    'list_open_todos',
    {
      title: 'List Open Todos',
      description: 'List unchecked markdown todos across Rivolo notes.',
      inputSchema: {
        date_from: dayIdSchema.optional(),
        date_to: dayIdSchema.optional(),
        limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        validateDateRange(args.date_from, args.date_to)
        const limit = clampLimit(args.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)
        const notesFile = await loadFilteredDays(loadNotes, {
          dateFrom: args.date_from,
          dateTo: args.date_to,
          includeEmpty: false,
        })
        const todos = listOpenTodosFromDays(notesFile.days)

        return jsonResult({
          source: notesFile.source,
          warnings: notesFile.warnings,
          count: Math.min(todos.length, limit),
          total_matches: todos.length,
          todos: todos.slice(0, limit).map((todo) => ({
            day_id: todo.dayId,
            human_title: todo.humanTitle,
            line_number: todo.lineNumber,
            text: todo.text,
          })),
        })
      }),
  )

  server.registerTool(
    'list_tags',
    {
      title: 'List Tags',
      description: 'List hashtag tokens found in Rivolo notes.',
      inputSchema: {
        date_from: dayIdSchema.optional(),
        date_to: dayIdSchema.optional(),
        limit: z.number().int().min(1).max(DEFAULT_TOKEN_LIMIT).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        validateDateRange(args.date_from, args.date_to)
        const limit = clampLimit(args.limit, DEFAULT_TOKEN_LIMIT, DEFAULT_TOKEN_LIMIT)
        const notesFile = await loadFilteredDays(loadNotes, {
          dateFrom: args.date_from,
          dateTo: args.date_to,
          includeEmpty: false,
        })
        const tags = listTagsFromDays(notesFile.days)

        return jsonResult({
          source: notesFile.source,
          warnings: notesFile.warnings,
          count: Math.min(tags.length, limit),
          total_matches: tags.length,
          tags: tags.slice(0, limit),
        })
      }),
  )

  server.registerTool(
    'list_mentions',
    {
      title: 'List Mentions',
      description: 'List @mention tokens found in Rivolo notes.',
      inputSchema: {
        date_from: dayIdSchema.optional(),
        date_to: dayIdSchema.optional(),
        limit: z.number().int().min(1).max(DEFAULT_TOKEN_LIMIT).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        validateDateRange(args.date_from, args.date_to)
        const limit = clampLimit(args.limit, DEFAULT_TOKEN_LIMIT, DEFAULT_TOKEN_LIMIT)
        const notesFile = await loadFilteredDays(loadNotes, {
          dateFrom: args.date_from,
          dateTo: args.date_to,
          includeEmpty: false,
        })
        const mentions = listMentionsFromDays(notesFile.days)

        return jsonResult({
          source: notesFile.source,
          warnings: notesFile.warnings,
          count: Math.min(mentions.length, limit),
          total_matches: mentions.length,
          mentions: mentions.slice(0, limit),
        })
      }),
  )
}

const WORKSPACE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const workspaceKeySchema = z
  .string()
  .regex(WORKSPACE_KEY_PATTERN, 'Use a workspace key.')

const workspaceOrderMap = (workspaces: readonly WorkspaceReadDescriptor[]) =>
  new Map(workspaces.map((workspace, index) => [workspace.workspace, index]))

const workspaceOrderIndex = (
  order: ReadonlyMap<string, number>,
  workspace: string,
) => order.get(workspace) ?? Number.MAX_SAFE_INTEGER

const compareWorkspaceEntries = (
  order: ReadonlyMap<string, number>,
) => (
  left: { dayId: string; workspace: string },
  right: { dayId: string; workspace: string },
) =>
  right.dayId.localeCompare(left.dayId) ||
  workspaceOrderIndex(order, left.workspace) - workspaceOrderIndex(order, right.workspace)

const isAfterCursor = (
  entry: { dayId: string; workspace: string },
  beforeDayId: string | undefined,
  beforeWorkspace: string | undefined,
  order: ReadonlyMap<string, number>,
) => {
  if (!beforeDayId) return true
  if (entry.dayId < beforeDayId) return true
  if (!beforeWorkspace) return false
  return (
    entry.dayId === beforeDayId &&
    workspaceOrderIndex(order, entry.workspace) >
      workspaceOrderIndex(order, beforeWorkspace)
  )
}

const availableWorkspacesLabel = (workspaces: readonly WorkspaceReadDescriptor[]) =>
  workspaces.map((item) => item.workspace).join(', ')

const resolveReadTargets = (
  workspaces: readonly WorkspaceReadDescriptor[],
  requested: string | undefined,
): WorkspaceReadDescriptor[] => {
  if (!requested || requested === 'all') {
    if (workspaces.length === 0) {
      throw new Error('No notebooks are enabled on this connection.')
    }
    return [...workspaces]
  }
  const match = workspaces.find((item) => item.workspace === requested)
  if (!match) {
    throw new Error(
      `Workspace "${requested}" is not enabled on this connection. Available workspaces: ${availableWorkspacesLabel(workspaces)}.`,
    )
  }
  return [match]
}

const resolveSingleReadTarget = (
  workspaces: readonly WorkspaceReadDescriptor[],
  requested: string | undefined,
  toolName: string,
): WorkspaceReadDescriptor => {
  if (requested === undefined) {
    if (workspaces.length === 1) return workspaces[0]
    throw new Error(
      `Specify workspace (${workspaces.map((item) => `"${item.workspace}"`).join(' or ')}) when calling ${toolName} on a multi-workspace connection.`,
    )
  }
  const match = workspaces.find((item) => item.workspace === requested)
  if (!match) {
    throw new Error(
      `Workspace "${requested}" is not enabled on this connection. Available workspaces: ${availableWorkspacesLabel(workspaces)}.`,
    )
  }
  return match
}

const toLabeledDaySummary = (
  descriptor: WorkspaceReadDescriptor,
  day: Day,
  includeContent: boolean,
  maxContentChars: number,
  remainingBudget?: { chars: number; truncatedByBudget: boolean },
) => {
  if (!includeContent) {
    return {
      workspace: descriptor.workspace,
      workspace_label: descriptor.label,
      ...toDaySummary(day, false, maxContentChars),
    }
  }
  const effectiveMax = remainingBudget
    ? Math.max(0, Math.min(maxContentChars, remainingBudget.chars))
    : maxContentChars
  const content = truncate(day.contentMd, effectiveMax)
  if (remainingBudget) {
    remainingBudget.chars = Math.max(0, remainingBudget.chars - content.text.length)
    if (content.truncated && day.contentMd.length <= maxContentChars) {
      remainingBudget.truncatedByBudget = true
    }
  }
  return {
    workspace: descriptor.workspace,
    workspace_label: descriptor.label,
    day_id: day.dayId,
    human_title: day.humanTitle,
    content_chars: day.contentMd.length,
    is_empty: !day.contentMd.trim(),
    updated_at: new Date(day.updatedAt).toISOString(),
    content_md: content.text,
    content_truncated: content.truncated,
  }
}

const loadSelectedWorkspaces = async (
  runtime: WorkspaceReadRuntime,
  targets: readonly WorkspaceReadDescriptor[],
  options: WorkspaceReadOptions,
) => {
  const combined = targets.length > 1
  const loadOptions: WorkspaceReadOptions = {
    ...options,
    ...(combined
      ? {
          maxFiles: options.maxFiles ?? MAX_COMBINED_DAILY_FILES_PER_WORKSPACE,
          concurrency: options.concurrency ?? 2,
        }
      : {}),
  }

  const settled = await Promise.allSettled(
    targets.map(async (descriptor) => ({
      descriptor,
      snapshot: await runtime.loadWorkspaceNotes(descriptor.workspace, loadOptions),
    })),
  )

  const loaded: Array<{ descriptor: WorkspaceReadDescriptor; snapshot: NotesSnapshot }> = []
  const sources: Record<string, unknown> = {}
  const warnings: string[] = []
  const unavailable: Array<{ workspace: string; label: string; error: string }> = []

  settled.forEach((outcome, index) => {
    const descriptor = targets[index]
    if (outcome.status === 'fulfilled') {
      loaded.push(outcome.value)
      sources[descriptor.workspace] = outcome.value.snapshot.source
      for (const warning of outcome.value.snapshot.warnings) {
        warnings.push(combined ? `${descriptor.label}: ${warning}` : warning)
      }
    } else {
      const error =
        outcome.reason instanceof Error
          ? outcome.reason.message
          : `${descriptor.label} notebook is temporarily unavailable.`
      unavailable.push({
        workspace: descriptor.workspace,
        label: descriptor.label,
        error,
      })
    }
  })

  if (loaded.length === 0) {
    const detail = unavailable.map((item) => `${item.label}: ${item.error}`).join(' ')
    throw new Error(detail || 'Selected notebooks are temporarily unavailable.')
  }

  for (const item of unavailable) {
    warnings.push(`${item.label} notebook is temporarily unavailable: ${item.error}`)
  }

  return { loaded, sources, warnings, unavailable }
}

const mergeTokenSummaries = (
  perWorkspace: Array<{
    descriptor: WorkspaceReadDescriptor
    summaries: ReturnType<typeof listTagsFromDays>
  }>,
  order: ReadonlyMap<string, number>,
) => {
  const merged = new Map<
    string,
    {
      count: number
      days: Set<string>
      byWorkspace: Record<string, { count: number; days: string[] }>
    }
  >()

  for (const { descriptor, summaries } of perWorkspace) {
    for (const summary of summaries) {
      const entry = merged.get(summary.token) ?? {
        count: 0,
        days: new Set<string>(),
        byWorkspace: {},
      }
      entry.count += summary.count
      for (const dayId of summary.days) entry.days.add(dayId)
      entry.byWorkspace[descriptor.workspace] = {
        count: summary.count,
        days: summary.days,
      }
      merged.set(summary.token, entry)
    }
  }

  return [...merged.entries()]
    .map(([token, entry]) => {
      const workspaces = Object.keys(entry.byWorkspace).sort(
        (a, b) =>
          workspaceOrderIndex(order, a) - workspaceOrderIndex(order, b) ||
          a.localeCompare(b),
      )
      return {
        token,
        count: entry.count,
        days: [...entry.days].sort((a, b) => b.localeCompare(a)),
        workspaces,
        by_workspace: entry.byWorkspace,
      }
    })
    .sort((a, b) => b.count - a.count || a.token.localeCompare(b.token))
}

export type NotebookInfo = {
  provider: 'dropbox' | 'google-drive' | 'onedrive'
  daily: boolean
  time_zone?: string
}

// Single-notebook (profile) tokens have no list_workspaces, so this is how a
// client learns the notebook's time zone and resolves "today" the way the app does.
export const registerNotebookInfoTool = (server: McpServer, info: NotebookInfo) => {
  server.registerTool(
    'get_notebook',
    {
      title: 'Get Notebook',
      description:
        "Describe the connected Rivolo notebook: its storage provider, whether it uses daily files, and the IANA time zone that defines today's date.",
      annotations: { readOnlyHint: true },
    },
    async () => runTool(() => jsonResult(info)),
  )
}

export const registerWorkspaceReadTools = (
  server: McpServer,
  runtime: WorkspaceReadRuntime,
) => {
  const multiWorkspace = runtime.workspaces.length > 1
  const order = workspaceOrderMap(runtime.workspaces)
  const keysLabel = runtime.workspaces
    .map((workspace) => `"${workspace.workspace}"`)
    .join(', ')
  const scopeUsage = multiWorkspace
    ? `Use workspace ${keysLabel}, or "all".`
    : `Use workspace "${runtime.workspaces[0]?.workspace ?? ''}" or "all".`

  server.registerTool(
    'list_workspaces',
    {
      title: 'List Workspaces',
      description: 'List the Rivolo notebooks available to this connection.',
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool(() =>
        jsonResult({
          workspaces: runtime.workspaces,
        }),
      ),
  )

  server.registerTool(
    'get_system_prompt',
    {
      title: 'Get Daily Analyst System Prompt',
      description: 'Return the Daily Notes Analyst system prompt used by Rivolo.',
      annotations: { readOnlyHint: true },
    },
    async () =>
      runTool(() =>
        jsonResult({
          name: 'Daily Notes Analyst',
          prompt: DAILY_ANALYST_SYSTEM_PROMPT,
        }),
      ),
  )

  server.registerTool(
    'list_days',
    {
      title: 'List Days',
      description: `List Rivolo day entries across connected notebooks. Metadata only by default. ${scopeUsage}`,
      inputSchema: {
        workspace: workspaceKeySchema.optional(),
        date_from: dayIdSchema.optional(),
        date_to: dayIdSchema.optional(),
        before_day_id: dayIdSchema.optional(),
        before_workspace: workspaceKeySchema.optional(),
        limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
        include_empty: z.boolean().optional(),
        include_content: z.boolean().optional(),
        max_content_chars: z.number().int().min(1).max(MAX_CONTENT_CHARS).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        validateDateRange(args.date_from, args.date_to)
        if (args.before_workspace && !args.before_day_id) {
          throw new Error('before_workspace requires before_day_id.')
        }
        if (
          args.before_workspace &&
          !runtime.workspaces.some((workspace) => workspace.workspace === args.before_workspace)
        ) {
          throw new Error(
            `Workspace "${args.before_workspace}" is not enabled on this connection. Available workspaces: ${availableWorkspacesLabel(runtime.workspaces)}.`,
          )
        }
        const targets = resolveReadTargets(runtime.workspaces, args.workspace)
        const limit = clampLimit(args.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT)
        const maxContentChars = clampLimit(
          args.max_content_chars,
          DEFAULT_CONTENT_CHARS,
          MAX_CONTENT_CHARS,
        )
        const includeEmpty = args.include_empty ?? false
        const { loaded, sources, warnings, unavailable } = await loadSelectedWorkspaces(
          runtime,
          targets,
          {
            dateFrom: args.date_from,
            dateTo: args.date_to,
            beforeDayId: args.before_day_id,
            includeBeforeDayId: Boolean(args.before_workspace),
            includeEmpty,
          },
        )

        const allEntries = loaded
          .flatMap(({ descriptor, snapshot }) =>
            filterDays(snapshot.days, {
              dateFrom: args.date_from,
              dateTo: args.date_to,
              includeEmpty,
            })
              .filter((day) =>
                isAfterCursor(
                  { dayId: day.dayId, workspace: descriptor.workspace },
                  args.before_day_id,
                  args.before_workspace,
                  order,
                ),
              )
              .map((day) => ({
                dayId: day.dayId,
                workspace: descriptor.workspace,
                descriptor,
                day,
              })),
          )
          .sort(compareWorkspaceEntries(order))

        const truncatedBoundaries = loaded
          .filter(({ snapshot }) => snapshot.truncated && snapshot.scannedThroughDayId)
          .map(({ snapshot }) => snapshot.scannedThroughDayId!)
        const anyTruncated = loaded.some(({ snapshot }) => Boolean(snapshot.truncated))
        const safeFrontierDayId =
          truncatedBoundaries.length > 0
            ? truncatedBoundaries.reduce((newest, current) => (current > newest ? current : newest))
            : null

        const eligibleEntries = safeFrontierDayId
          ? allEntries.filter((entry) => entry.dayId >= safeFrontierDayId)
          : allEntries

        const page = eligibleEntries.slice(0, limit)
        const hitLimit = eligibleEntries.length > page.length
        const hasMore = hitLimit || anyTruncated
        const budget = args.include_content
          ? { chars: MAX_COMBINED_CONTENT_BUDGET_CHARS, truncatedByBudget: false }
          : undefined
        const days = page.map((entry) =>
          toLabeledDaySummary(
            entry.descriptor,
            entry.day,
            Boolean(args.include_content),
            maxContentChars,
            budget,
          ),
        )
        if (budget?.truncatedByBudget) {
          warnings.push(
            `Combined content was capped at ${MAX_COMBINED_CONTENT_BUDGET_CHARS} characters. Use get_day or narrow limit/date range for full entries.`,
          )
        }
        const last = page.at(-1)
        const nextCursor = !hasMore
          ? undefined
          : hitLimit && last
            ? {
                before_day_id: last.day.dayId,
                before_workspace: last.workspace,
              }
            : safeFrontierDayId
              ? {
                  before_day_id: safeFrontierDayId,
                }
              : last
                ? {
                    before_day_id: last.day.dayId,
                    before_workspace: last.workspace,
                  }
                : undefined

        return jsonResult({
          workspace: args.workspace ?? (targets.length > 1 ? 'all' : targets[0].workspace),
          sources,
          warnings,
          ...(unavailable.length ? { unavailable_workspaces: unavailable } : {}),
          count: days.length,
          total_matches: eligibleEntries.length,
          has_more: hasMore,
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
          days,
        })
      }),
  )

  server.registerTool(
    'get_day',
    {
      title: 'Get Day',
      description: multiWorkspace
        ? `Return the full markdown content for one Rivolo day entry in the specified workspace (${keysLabel}).`
        : 'Return the full markdown content for one Rivolo day entry.',
      inputSchema: {
        day_id: dayIdSchema,
        workspace: multiWorkspace ? workspaceKeySchema : workspaceKeySchema.optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const target = resolveSingleReadTarget(runtime.workspaces, args.workspace, 'get_day')
        const notesFile = await runtime.loadWorkspaceNotes(target.workspace, {
          dateFrom: args.day_id,
          dateTo: args.day_id,
        })
        const day = notesFile.days.find((candidate) => candidate.dayId === args.day_id)

        if (!day) {
          return jsonResult({
            workspace: target.workspace,
            workspace_label: target.label,
            source: notesFile.source,
            warnings: notesFile.warnings,
            found: false,
            day_id: args.day_id,
          })
        }

        return jsonResult({
          workspace: target.workspace,
          workspace_label: target.label,
          source: notesFile.source,
          warnings: notesFile.warnings,
          found: true,
          day: toLabeledDaySummary(target, day, true, MAX_CONTENT_CHARS),
        })
      }),
  )

  server.registerTool(
    'search_notes',
    {
      title: 'Search Notes',
      description: `Search Rivolo notes by text, open todos, tags, mentions, or headings. ${scopeUsage}`,
      inputSchema: {
        workspace: workspaceKeySchema.optional(),
        query: z.string().optional(),
        filter: searchFilterSchema.optional(),
        date_from: dayIdSchema.optional(),
        date_to: dayIdSchema.optional(),
        limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        validateDateRange(args.date_from, args.date_to)
        const targets = resolveReadTargets(runtime.workspaces, args.workspace)
        const limit = clampLimit(args.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)
        const { loaded, sources, warnings, unavailable } = await loadSelectedWorkspaces(
          runtime,
          targets,
          {
            dateFrom: args.date_from,
            dateTo: args.date_to,
            includeEmpty: false,
          },
        )

        const merged = loaded
          .flatMap(({ descriptor, snapshot }) => {
            const filteredDays = filterDays(snapshot.days, {
              dateFrom: args.date_from,
              dateTo: args.date_to,
              includeEmpty: false,
            })
            return searchDaysInMemory(
              filteredDays,
              args.query ?? '',
              { filter: (args.filter as SearchFilter | undefined) ?? null },
              limit,
            ).map((match) => ({
              dayId: match.day.dayId,
              workspace: descriptor.workspace,
              descriptor,
              match,
            }))
          })
          .sort(compareWorkspaceEntries(order))
          .slice(0, limit)

        return jsonResult({
          workspace: args.workspace ?? (targets.length > 1 ? 'all' : targets[0].workspace),
          sources,
          warnings,
          ...(unavailable.length ? { unavailable_workspaces: unavailable } : {}),
          count: merged.length,
          results: merged.map(({ descriptor, match }) => ({
            workspace: descriptor.workspace,
            workspace_label: descriptor.label,
            day: toLabeledDaySummary(descriptor, match.day, false, DEFAULT_CONTENT_CHARS),
            block_kind: match.blockKind,
            matched_blocks: match.matchedBlocks,
          })),
        })
      }),
  )

  server.registerTool(
    'get_recent_days',
    {
      title: 'Get Recent Days',
      description: `Return the most recent non-empty Rivolo days across connected notebooks. ${scopeUsage}`,
      inputSchema: {
        workspace: workspaceKeySchema.optional(),
        limit: z.number().int().min(1).max(60).optional(),
        include_content: z.boolean().optional(),
        max_content_chars: z.number().int().min(1).max(MAX_CONTENT_CHARS).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        const targets = resolveReadTargets(runtime.workspaces, args.workspace)
        const limit = clampLimit(args.limit, 7, 60)
        const maxContentChars = clampLimit(
          args.max_content_chars,
          DEFAULT_CONTENT_CHARS,
          MAX_CONTENT_CHARS,
        )
        const { loaded, sources, warnings, unavailable } = await loadSelectedWorkspaces(
          runtime,
          targets,
          { includeEmpty: false },
        )

        const merged = loaded
          .flatMap(({ descriptor, snapshot }) =>
            filterDays(snapshot.days, { includeEmpty: false }).map((day) => ({
              dayId: day.dayId,
              workspace: descriptor.workspace,
              descriptor,
              day,
            })),
          )
          .sort(compareWorkspaceEntries(order))
          .slice(0, limit)

        const budget = args.include_content
          ? { chars: MAX_COMBINED_CONTENT_BUDGET_CHARS, truncatedByBudget: false }
          : undefined
        const days = merged.map((entry) =>
          toLabeledDaySummary(
            entry.descriptor,
            entry.day,
            Boolean(args.include_content),
            maxContentChars,
            budget,
          ),
        )
        if (budget?.truncatedByBudget) {
          warnings.push(
            `Combined content was capped at ${MAX_COMBINED_CONTENT_BUDGET_CHARS} characters. Use get_day or reduce limit for full entries.`,
          )
        }

        return jsonResult({
          workspace: args.workspace ?? (targets.length > 1 ? 'all' : targets[0].workspace),
          sources,
          warnings,
          ...(unavailable.length ? { unavailable_workspaces: unavailable } : {}),
          count: days.length,
          days,
        })
      }),
  )

  server.registerTool(
    'list_open_todos',
    {
      title: 'List Open Todos',
      description: `List unchecked markdown todos across Rivolo notes. ${scopeUsage}`,
      inputSchema: {
        workspace: workspaceKeySchema.optional(),
        date_from: dayIdSchema.optional(),
        date_to: dayIdSchema.optional(),
        limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        validateDateRange(args.date_from, args.date_to)
        const targets = resolveReadTargets(runtime.workspaces, args.workspace)
        const limit = clampLimit(args.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)
        const { loaded, sources, warnings, unavailable } = await loadSelectedWorkspaces(
          runtime,
          targets,
          {
            dateFrom: args.date_from,
            dateTo: args.date_to,
            includeEmpty: false,
          },
        )

        const todos = loaded
          .flatMap(({ descriptor, snapshot }) => {
            const filtered = filterDays(snapshot.days, {
              dateFrom: args.date_from,
              dateTo: args.date_to,
              includeEmpty: false,
            })
            return listOpenTodosFromDays(filtered).map((todo) => ({
              dayId: todo.dayId,
              workspace: descriptor.workspace,
              descriptor,
              todo,
            }))
          })
          .sort(
            (a, b) =>
              compareWorkspaceEntries(order)(a, b) ||
              a.todo.lineNumber - b.todo.lineNumber,
          )

        return jsonResult({
          workspace: args.workspace ?? (targets.length > 1 ? 'all' : targets[0].workspace),
          sources,
          warnings,
          ...(unavailable.length ? { unavailable_workspaces: unavailable } : {}),
          count: Math.min(todos.length, limit),
          total_matches: todos.length,
          todos: todos.slice(0, limit).map(({ descriptor, todo }) => ({
            workspace: descriptor.workspace,
            workspace_label: descriptor.label,
            day_id: todo.dayId,
            human_title: todo.humanTitle,
            line_number: todo.lineNumber,
            text: todo.text,
          })),
        })
      }),
  )

  server.registerTool(
    'list_tags',
    {
      title: 'List Tags',
      description: `List hashtag tokens found in Rivolo notes. ${scopeUsage}`,
      inputSchema: {
        workspace: workspaceKeySchema.optional(),
        date_from: dayIdSchema.optional(),
        date_to: dayIdSchema.optional(),
        limit: z.number().int().min(1).max(DEFAULT_TOKEN_LIMIT).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        validateDateRange(args.date_from, args.date_to)
        const targets = resolveReadTargets(runtime.workspaces, args.workspace)
        const limit = clampLimit(args.limit, DEFAULT_TOKEN_LIMIT, DEFAULT_TOKEN_LIMIT)
        const { loaded, sources, warnings, unavailable } = await loadSelectedWorkspaces(
          runtime,
          targets,
          {
            dateFrom: args.date_from,
            dateTo: args.date_to,
            includeEmpty: false,
          },
        )
        const tags = mergeTokenSummaries(
          loaded.map(({ descriptor, snapshot }) => ({
            descriptor,
            summaries: listTagsFromDays(
              filterDays(snapshot.days, {
                dateFrom: args.date_from,
                dateTo: args.date_to,
                includeEmpty: false,
              }),
            ),
          })),
          order,
        )

        return jsonResult({
          workspace: args.workspace ?? (targets.length > 1 ? 'all' : targets[0].workspace),
          sources,
          warnings,
          ...(unavailable.length ? { unavailable_workspaces: unavailable } : {}),
          count: Math.min(tags.length, limit),
          total_matches: tags.length,
          tags: tags.slice(0, limit),
        })
      }),
  )

  server.registerTool(
    'list_mentions',
    {
      title: 'List Mentions',
      description: `List @mention tokens found in Rivolo notes. ${scopeUsage}`,
      inputSchema: {
        workspace: workspaceKeySchema.optional(),
        date_from: dayIdSchema.optional(),
        date_to: dayIdSchema.optional(),
        limit: z.number().int().min(1).max(DEFAULT_TOKEN_LIMIT).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      runTool(async () => {
        validateDateRange(args.date_from, args.date_to)
        const targets = resolveReadTargets(runtime.workspaces, args.workspace)
        const limit = clampLimit(args.limit, DEFAULT_TOKEN_LIMIT, DEFAULT_TOKEN_LIMIT)
        const { loaded, sources, warnings, unavailable } = await loadSelectedWorkspaces(
          runtime,
          targets,
          {
            dateFrom: args.date_from,
            dateTo: args.date_to,
            includeEmpty: false,
          },
        )
        const mentions = mergeTokenSummaries(
          loaded.map(({ descriptor, snapshot }) => ({
            descriptor,
            summaries: listMentionsFromDays(
              filterDays(snapshot.days, {
                dateFrom: args.date_from,
                dateTo: args.date_to,
                includeEmpty: false,
              }),
            ),
          })),
          order,
        )

        return jsonResult({
          workspace: args.workspace ?? (targets.length > 1 ? 'all' : targets[0].workspace),
          sources,
          warnings,
          ...(unavailable.length ? { unavailable_workspaces: unavailable } : {}),
          count: Math.min(mentions.length, limit),
          total_matches: mentions.length,
          mentions: mentions.slice(0, limit),
        })
      }),
  )
}
