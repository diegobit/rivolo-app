import { randomUUID } from 'node:crypto'
import { resolveDayIdInTimeZone } from '../src/lib/dates.js'
import { HELP_TEXT, type ParsedCommand } from './args.js'
import {
  connectRivoloClient,
  withRivoloClient,
  type ConnectOptions,
  type RivoloCapabilities,
  type RivoloClient,
} from './client.js'
import {
  resolveAuthToken,
  validateTokenFormat,
  type CredentialStore,
} from './credentials.js'
import { resolveEndpoint } from './endpoint.js'
import {
  CLI_VERSION,
  CliError,
  EXIT_CODE,
  type AddNotePayload,
  type CliCommandResult,
  type GetDayPayload,
  type OpenTodosPayload,
  type SearchNotesPayload,
  type WorkspaceDescriptor,
} from './types.js'

export type CommandContext = {
  env: NodeJS.ProcessEnv
  store: CredentialStore
  connect?: (options: ConnectOptions) => Promise<RivoloClient>
  isInteractive: boolean
  promptToken: () => Promise<string>
  readStdin: () => Promise<string>
  now?: () => Date
  generateOperationId?: () => string
  retryDelayMs?: number
}

const defaultGenerateOperationId = () => `rvl-cli-${randomUUID()}`

const sleep = (ms: number) =>
  ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve()

const formatWorkspaceKeys = (workspaces: readonly WorkspaceDescriptor[]) =>
  workspaces.map((ws) => `"${ws.workspace}"`).join(', ')

const listWorkspaces = async (client: RivoloClient): Promise<WorkspaceDescriptor[]> => {
  const payload = await client.callTool<{ workspaces?: WorkspaceDescriptor[] }>('list_workspaces', {})
  return Array.isArray(payload.workspaces) ? payload.workspaces : []
}

// Single-notebook tokens have no list_workspaces. Newer Workers expose the
// notebook time zone through get_notebook instead; older ones return undefined.
const getLegacyNotebookTimeZone = async (
  client: RivoloClient,
  caps: RivoloCapabilities,
): Promise<string | undefined> => {
  if (!caps.tools.has('get_notebook')) return undefined
  const payload = await client.callTool<{ time_zone?: unknown }>('get_notebook', {})
  return typeof payload.time_zone === 'string' && payload.time_zone ? payload.time_zone : undefined
}

const assertCanRead = (caps: RivoloCapabilities) => {
  if (!caps.canRead) {
    throw new CliError({
      exitCode: EXIT_CODE.AUTH,
      code: 'auth_forbidden',
      message: 'This token does not have read access (notes:read).',
      hint: 'Create a token with notes:read permission in Rivolo Settings -> Agent Access.',
    })
  }
}

const assertCanWrite = (caps: RivoloCapabilities) => {
  if (!caps.canWrite) {
    throw new CliError({
      exitCode: EXIT_CODE.AUTH,
      code: 'auth_forbidden',
      message: 'This token does not have write access (notes:write).',
      hint: 'Create a token with notes:write permission in Rivolo Settings -> Agent Access.',
    })
  }
}

const resolveSingleWorkspace = (
  workspaces: readonly WorkspaceDescriptor[],
  requested: string | undefined,
  commandName: string,
): WorkspaceDescriptor => {
  if (workspaces.length === 0) {
    throw new CliError({
      exitCode: EXIT_CODE.TOOL,
      code: 'tool_error',
      message: 'No notebooks are enabled on this connection.',
      hint: 'Enable at least one notebook in Rivolo Settings -> Agent Access.',
    })
  }

  if (requested === undefined) {
    if (workspaces.length === 1) return workspaces[0]
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: `Multiple workspaces are connected. Specify --workspace for \`rivolo ${commandName}\`.`,
      hint: `Available workspaces: ${formatWorkspaceKeys(workspaces)}.`,
      details: { available_workspaces: workspaces.map((ws) => ws.workspace) },
    })
  }

  const match = workspaces.find((ws) => ws.workspace === requested)
  if (!match) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: `Workspace "${requested}" is not enabled on this connection.`,
      hint: `Available workspaces: ${formatWorkspaceKeys(workspaces)}.`,
      details: { available_workspaces: workspaces.map((ws) => ws.workspace) },
    })
  }

  return match
}

const rejectExplicitWorkspaceOnLegacy = (requested: string | undefined) => {
  if (requested !== undefined) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: 'This token uses a legacy single-notebook connection and does not support --workspace.',
      hint: 'Omit --workspace or create a new multi-workspace token in Rivolo Settings -> Agent Access.',
    })
  }
}

const endpointOverrideWarnings = (options: {
  overridden: boolean
  endpoint: string
  tokenSource: 'env' | 'store'
}): string[] => {
  if (options.overridden && options.tokenSource === 'env') {
    return [
      `Using overridden endpoint ${options.endpoint} with RIVOLO_TOKEN from the environment.`,
    ]
  }
  return []
}

const PENDING_OR_AMBIGUOUS_WRITE_PATTERNS = [
  /operation (is still|remains) pending/i,
  /outcome is (ambiguous|unknown)/i,
  /idempotency claim could not be released/i,
]

const isPendingOrAmbiguousWriteError = (error: unknown): error is CliError =>
  error instanceof CliError &&
  error.exitCode === EXIT_CODE.TOOL &&
  PENDING_OR_AMBIGUOUS_WRITE_PATTERNS.some((pattern) => pattern.test(error.message))

const buildUncertainWriteError = (options: {
  cause: CliError
  operationId: string
  workspace?: string
  dayId?: string
  position: 'append' | 'prepend'
  endpoint?: string
  reconcileFirst?: boolean
}): CliError => {
  const replayParts = ['rivolo add']
  if (options.endpoint) replayParts.push(`--url ${options.endpoint}`)
  if (options.workspace) replayParts.push(`--workspace ${options.workspace}`)
  if (options.dayId) replayParts.push(`--day ${options.dayId}`)
  if (options.position === 'prepend') replayParts.push('--prepend')
  replayParts.push(`--operation-id ${options.operationId}`)

  const targetSummary = [
    options.workspace ? `workspace "${options.workspace}"` : 'connected notebook',
    options.dayId ? `day ${options.dayId}` : 'today',
  ].join(', ')

  const hint = options.reconcileFirst
    ? `This operation is pending on the server to prevent duplicates. Inspect the notebook first and do not generate a new operation ID. Operation ID: ${options.operationId} (${replayParts.join(' ')} <text>).`
    : `The note may already have been saved. Reuse the same operation ID to retry safely without duplicating: ${replayParts.join(' ')} <text>`

  return new CliError({
    exitCode: EXIT_CODE.UNCERTAIN_WRITE,
    code: 'uncertain_write',
    message: `Write delivery to ${targetSummary} could not be confirmed (${options.cause.message}).`,
    hint,
    details: {
      operation_id: options.operationId,
      ...(options.workspace ? { workspace: options.workspace } : {}),
      ...(options.dayId ? { day_id: options.dayId } : {}),
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      position: options.position,
    },
    cause: options.cause,
  })
}

export const executeCommand = async (
  command: ParsedCommand,
  ctx: CommandContext,
): Promise<CliCommandResult> => {
  if (command.kind === 'help') {
    return { kind: 'help', text: HELP_TEXT }
  }
  if (command.kind === 'version') {
    return { kind: 'version', version: CLI_VERSION }
  }

  const connect = ctx.connect ?? connectRivoloClient
  const now = ctx.now ?? (() => new Date())
  const generateOperationId = ctx.generateOperationId ?? defaultGenerateOperationId
  const retryDelayMs = ctx.retryDelayMs ?? 300
  const { endpoint, overridden } = resolveEndpoint({
    flagUrl: command.global.url,
    env: ctx.env,
  })

  switch (command.kind) {
    case 'login': {
      let rawToken: string
      if (command.stdin) {
        rawToken = await ctx.readStdin()
      } else {
        if (!ctx.isInteractive) {
          throw new CliError({
            exitCode: EXIT_CODE.USAGE,
            code: 'usage',
            message: 'Cannot prompt for a token in non-interactive mode.',
            hint: 'Pipe a token into `rivolo login --stdin` or set the RIVOLO_TOKEN environment variable.',
          })
        }
        rawToken = await ctx.promptToken()
      }

      const token = validateTokenFormat(rawToken)

      // Validate the candidate token before replacing any existing working credential.
      const verified = await withRivoloClient(
        { endpoint, token },
        async (client) => {
          const caps = await client.discoverCapabilities()
          const workspaces = caps.hasListWorkspaces ? await listWorkspaces(client) : []
          return { caps, workspaces }
        },
        connect,
      )

      await ctx.store.set(endpoint, token)

      const warnings: string[] = []
      if (ctx.env.RIVOLO_TOKEN?.trim()) {
        warnings.push(
          'RIVOLO_TOKEN is set in your environment and will take precedence over the stored credential.',
        )
      }

      return {
        kind: 'login',
        endpoint,
        backend: ctx.store.backendName,
        mode: verified.caps.hasListWorkspaces ? 'connection' : 'legacy',
        canRead: verified.caps.canRead,
        canWrite: verified.caps.canWrite,
        workspaces: verified.workspaces,
        warnings,
      }
    }

    case 'logout': {
      const removed = await ctx.store.delete(endpoint)
      const warnings: string[] = []
      if (ctx.env.RIVOLO_TOKEN?.trim()) {
        warnings.push(
          'RIVOLO_TOKEN is still set in your environment; unset it to stop authenticating with it.',
        )
      }
      return {
        kind: 'logout',
        endpoint,
        backend: ctx.store.backendName,
        removed,
        warnings,
      }
    }

    case 'auth_status': {
      const auth = await resolveAuthToken({ endpoint, env: ctx.env, store: ctx.store })
      const warnings = endpointOverrideWarnings({
        overridden,
        endpoint,
        tokenSource: auth.source,
      })

      const verified = await withRivoloClient(
        { endpoint, token: auth.token },
        async (client) => {
          const caps = await client.discoverCapabilities()
          const workspaces = caps.hasListWorkspaces ? await listWorkspaces(client) : []
          return { caps, workspaces }
        },
        connect,
      )

      return {
        kind: 'auth_status',
        authenticated: true,
        endpoint,
        endpointOverridden: overridden,
        tokenSource: auth.source,
        backend: auth.backend,
        mode: verified.caps.hasListWorkspaces ? 'connection' : 'legacy',
        canRead: verified.caps.canRead,
        canWrite: verified.caps.canWrite,
        workspaces: verified.workspaces,
        warnings,
      }
    }

    case 'workspaces': {
      const auth = await resolveAuthToken({ endpoint, env: ctx.env, store: ctx.store })
      const warnings = endpointOverrideWarnings({
        overridden,
        endpoint,
        tokenSource: auth.source,
      })

      return await withRivoloClient(
        { endpoint, token: auth.token },
        async (client) => {
          const caps = await client.discoverCapabilities()
          if (!caps.hasListWorkspaces) {
            return {
              kind: 'workspaces',
              mode: 'legacy',
              workspaces: [],
              warnings,
            }
          }
          const workspaces = await listWorkspaces(client)
          return {
            kind: 'workspaces',
            mode: 'connection',
            workspaces,
            warnings,
          }
        },
        connect,
      )
    }

    case 'day': {
      const auth = await resolveAuthToken({ endpoint, env: ctx.env, store: ctx.store })
      const warnings = endpointOverrideWarnings({
        overridden,
        endpoint,
        tokenSource: auth.source,
      })

      return await withRivoloClient(
        { endpoint, token: auth.token },
        async (client) => {
          const caps = await client.discoverCapabilities()
          assertCanRead(caps)

          let targetWorkspace: WorkspaceDescriptor | undefined
          if (caps.hasListWorkspaces) {
            const workspaces = await listWorkspaces(client)
            targetWorkspace = resolveSingleWorkspace(workspaces, command.workspace, 'day')
          } else {
            rejectExplicitWorkspaceOnLegacy(command.workspace)
          }

          const payload = await client.callTool<GetDayPayload>('get_day', {
            day_id: command.dayId,
            ...(targetWorkspace ? { workspace: targetWorkspace.workspace } : {}),
          })

          return {
            kind: 'day',
            requestedToday: false,
            day_id: payload.day?.day_id ?? payload.day_id ?? command.dayId,
            found: payload.found,
            workspace: payload.workspace ?? targetWorkspace?.workspace,
            workspace_label: payload.workspace_label ?? targetWorkspace?.label,
            day: payload.day,
            warnings: [...warnings, ...(payload.warnings ?? [])],
          }
        },
        connect,
      )
    }

    case 'today': {
      const auth = await resolveAuthToken({ endpoint, env: ctx.env, store: ctx.store })
      const warnings = endpointOverrideWarnings({
        overridden,
        endpoint,
        tokenSource: auth.source,
      })

      return await withRivoloClient(
        { endpoint, token: auth.token },
        async (client) => {
          const caps = await client.discoverCapabilities()
          assertCanRead(caps)

          if (!caps.hasListWorkspaces) {
            rejectExplicitWorkspaceOnLegacy(command.workspace)
            const timeZone = await getLegacyNotebookTimeZone(client, caps)
            if (!timeZone) {
              throw new CliError({
                exitCode: EXIT_CODE.TOOL,
                code: 'tool_error',
                message:
                  'Cannot determine today\'s date because this single-notebook token does not expose a notebook time zone.',
                hint: 'Use `rivolo day YYYY-MM-DD` with an explicit date.',
              })
            }
            let resolved: { day_id: string; time_zone: string }
            try {
              resolved = resolveDayIdInTimeZone(timeZone, now())
            } catch (error) {
              throw new CliError({
                exitCode: EXIT_CODE.TOOL,
                code: 'tool_error',
                message: `The notebook reported an invalid time zone (${timeZone}).`,
                hint: 'Use `rivolo day YYYY-MM-DD` with an explicit date.',
                cause: error,
              })
            }
            const payload = await client.callTool<GetDayPayload>('get_day', {
              day_id: resolved.day_id,
            })
            return {
              kind: 'day',
              requestedToday: true,
              day_id: payload.day?.day_id ?? payload.day_id ?? resolved.day_id,
              time_zone: resolved.time_zone,
              found: payload.found,
              day: payload.day,
              warnings: [...warnings, ...(payload.warnings ?? [])],
            }
          }

          const workspaces = await listWorkspaces(client)
          const target = resolveSingleWorkspace(workspaces, command.workspace, 'today')

          if (!target.time_zone) {
            throw new CliError({
              exitCode: EXIT_CODE.TOOL,
              code: 'tool_error',
              message: `Cannot determine today's date because workspace "${target.workspace}" did not report a time zone.`,
              hint: `Use \`rivolo day YYYY-MM-DD --workspace ${target.workspace}\` until the server exposes notebook time zones.`,
            })
          }

          let resolved: { day_id: string; time_zone: string }
          try {
            resolved = resolveDayIdInTimeZone(target.time_zone, now())
          } catch (error) {
            throw new CliError({
              exitCode: EXIT_CODE.TOOL,
              code: 'tool_error',
              message: `Workspace "${target.workspace}" reported an invalid time zone (${target.time_zone}).`,
              hint: `Use \`rivolo day YYYY-MM-DD --workspace ${target.workspace}\`.`,
              cause: error,
            })
          }

          const payload = await client.callTool<GetDayPayload>('get_day', {
            day_id: resolved.day_id,
            workspace: target.workspace,
          })

          return {
            kind: 'day',
            requestedToday: true,
            day_id: payload.day?.day_id ?? payload.day_id ?? resolved.day_id,
            time_zone: resolved.time_zone,
            found: payload.found,
            workspace: payload.workspace ?? target.workspace,
            workspace_label: payload.workspace_label ?? target.label,
            day: payload.day,
            warnings: [...warnings, ...(payload.warnings ?? [])],
          }
        },
        connect,
      )
    }

    case 'search': {
      const auth = await resolveAuthToken({ endpoint, env: ctx.env, store: ctx.store })
      const warnings = endpointOverrideWarnings({
        overridden,
        endpoint,
        tokenSource: auth.source,
      })

      return await withRivoloClient(
        { endpoint, token: auth.token },
        async (client) => {
          const caps = await client.discoverCapabilities()
          assertCanRead(caps)

          if (!caps.hasListWorkspaces) {
            rejectExplicitWorkspaceOnLegacy(command.workspace)
          } else if (command.workspace && command.workspace !== 'all') {
            const workspaces = await listWorkspaces(client)
            resolveSingleWorkspace(workspaces, command.workspace, 'search')
          }

          const args: Record<string, unknown> = {}
          if (command.workspace && caps.hasListWorkspaces) args.workspace = command.workspace
          if (command.query) args.query = command.query
          if (command.filter) args.filter = command.filter
          if (command.dateFrom) args.date_from = command.dateFrom
          if (command.dateTo) args.date_to = command.dateTo
          if (command.limit !== undefined) args.limit = command.limit

          const payload = await client.callTool<SearchNotesPayload>('search_notes', args)

          return {
            kind: 'search',
            query: command.query,
            filter: command.filter,
            workspace: payload.workspace ?? command.workspace,
            count: payload.count,
            results: payload.results ?? [],
            unavailable_workspaces: payload.unavailable_workspaces ?? [],
            warnings: [...warnings, ...(payload.warnings ?? [])],
          }
        },
        connect,
      )
    }

    case 'todos': {
      const auth = await resolveAuthToken({ endpoint, env: ctx.env, store: ctx.store })
      const warnings = endpointOverrideWarnings({
        overridden,
        endpoint,
        tokenSource: auth.source,
      })

      return await withRivoloClient(
        { endpoint, token: auth.token },
        async (client) => {
          const caps = await client.discoverCapabilities()
          assertCanRead(caps)

          if (!caps.hasListWorkspaces) {
            rejectExplicitWorkspaceOnLegacy(command.workspace)
          } else if (command.workspace && command.workspace !== 'all') {
            const workspaces = await listWorkspaces(client)
            resolveSingleWorkspace(workspaces, command.workspace, 'todos')
          }

          const args: Record<string, unknown> = {}
          if (command.workspace && caps.hasListWorkspaces) args.workspace = command.workspace
          if (command.dateFrom) args.date_from = command.dateFrom
          if (command.dateTo) args.date_to = command.dateTo
          if (command.limit !== undefined) args.limit = command.limit

          const payload = await client.callTool<OpenTodosPayload>('list_open_todos', args)

          return {
            kind: 'todos',
            workspace: payload.workspace ?? command.workspace,
            count: payload.count,
            total_matches: payload.total_matches,
            todos: payload.todos ?? [],
            unavailable_workspaces: payload.unavailable_workspaces ?? [],
            warnings: [...warnings, ...(payload.warnings ?? [])],
          }
        },
        connect,
      )
    }

    case 'add': {
      const contentMd = command.stdin ? await ctx.readStdin() : (command.text ?? '')
      if (!contentMd.trim()) {
        throw new CliError({
          exitCode: EXIT_CODE.USAGE,
          code: 'usage',
          message: 'Note content must not be empty.',
        })
      }

      const auth = await resolveAuthToken({ endpoint, env: ctx.env, store: ctx.store })
      const warnings = endpointOverrideWarnings({
        overridden,
        endpoint,
        tokenSource: auth.source,
      })
      const operationId = command.operationId ?? generateOperationId()

      // Resolve capabilities and perform the first write attempt in a single MCP
      // session to avoid an extra handshake round-trip on the happy path.
      let prep!: {
        workspace?: WorkspaceDescriptor
        dayId?: string
        timeZone?: string
        toolName: 'add_to_day' | 'add_to_today'
        allowAutoRetry: boolean
      }
      let toolArgs!: Record<string, unknown>

      const toAddResult = (payload: AddNotePayload): CliCommandResult => ({
        kind: 'add',
        workspace: payload.workspace ?? prep.workspace?.workspace,
        workspace_label: payload.workspace_label ?? prep.workspace?.label,
        day_id: payload.day_id ?? prep.dayId ?? '',
        time_zone: payload.time_zone ?? prep.timeZone,
        created: payload.created,
        position: payload.position ?? command.position,
        operation_id: payload.operation_id ?? operationId,
        content_chars: payload.content_chars,
        status: payload.status,
        recovered: payload.recovered,
        attention: payload.attention,
        warnings: [...warnings, ...(payload.warnings ?? [])],
      })

      let writeDispatched = false
      try {
        const firstPayload = await withRivoloClient(
          { endpoint, token: auth.token },
          async (client) => {
            const caps = await client.discoverCapabilities()
            assertCanWrite(caps)

            if (!caps.hasListWorkspaces) {
              rejectExplicitWorkspaceOnLegacy(command.workspace)
              // Pin today's date when the Worker exposes the notebook time zone, so a
              // retry across midnight replays the same day_id.
              let pinnedDay: { day_id: string; time_zone: string } | undefined
              if (!command.dayId) {
                const timeZone = await getLegacyNotebookTimeZone(client, caps)
                if (timeZone) {
                  try {
                    pinnedDay = resolveDayIdInTimeZone(timeZone, now())
                  } catch {
                    pinnedDay = undefined
                  }
                }
              }
              const dayId = command.dayId ?? pinnedDay?.day_id
              prep = {
                dayId,
                ...(pinnedDay ? { timeZone: pinnedDay.time_zone } : {}),
                toolName: dayId ? 'add_to_day' : 'add_to_today',
                allowAutoRetry: Boolean(dayId),
              }
            } else {
              const workspaces = await listWorkspaces(client)
              const target = resolveSingleWorkspace(workspaces, command.workspace, 'add')

              if (command.dayId) {
                prep = {
                  workspace: target,
                  dayId: command.dayId,
                  timeZone: target.time_zone,
                  toolName: 'add_to_day',
                  allowAutoRetry: true,
                }
              } else if (target.time_zone) {
                // Pin the notebook calendar date once before submission so a transient
                // retry across midnight sends the exact same [day_id, content_md, position]
                // tuple to the durable idempotency ledger.
                let resolved: { day_id: string; time_zone: string }
                try {
                  resolved = resolveDayIdInTimeZone(target.time_zone, now())
                } catch (error) {
                  throw new CliError({
                    exitCode: EXIT_CODE.TOOL,
                    code: 'tool_error',
                    message: `Workspace "${target.workspace}" reported an invalid time zone (${target.time_zone}).`,
                    hint: `Specify an explicit date with \`rivolo add --workspace ${target.workspace} --day YYYY-MM-DD ...\`.`,
                    cause: error,
                  })
                }
                prep = {
                  workspace: target,
                  dayId: resolved.day_id,
                  timeZone: resolved.time_zone,
                  toolName: 'add_to_day',
                  allowAutoRetry: true,
                }
              } else {
                prep = {
                  workspace: target,
                  toolName: 'add_to_today',
                  allowAutoRetry: false,
                }
              }
            }

            toolArgs = {
              content_md: contentMd,
              operation_id: operationId,
              position: command.position,
              ...(prep.workspace ? { workspace: prep.workspace.workspace } : {}),
              ...(prep.toolName === 'add_to_day' && prep.dayId ? { day_id: prep.dayId } : {}),
            }

            writeDispatched = true
            return await client.callTool<AddNotePayload>(prep.toolName, toolArgs)
          },
          connect,
        )

        return toAddResult(firstPayload)
      } catch (error) {
        if (!writeDispatched) {
          throw error
        }

        const recoveryEndpoint = overridden ? endpoint : undefined

        if (isPendingOrAmbiguousWriteError(error)) {
          throw buildUncertainWriteError({
            cause: error,
            operationId,
            workspace: prep.workspace?.workspace,
            dayId: prep.dayId,
            position: command.position,
            endpoint: recoveryEndpoint,
            reconcileFirst: true,
          })
        }

        if (!(error instanceof CliError) || error.exitCode !== EXIT_CODE.TRANSPORT) {
          throw error
        }

        if (!prep.allowAutoRetry) {
          throw buildUncertainWriteError({
            cause: error,
            operationId,
            workspace: prep.workspace?.workspace,
            dayId: prep.dayId,
            position: command.position,
            endpoint: recoveryEndpoint,
          })
        }

        // One bounded transient retry with identical arguments and operation_id.
        await sleep(retryDelayMs)
        try {
          const retryPayload = await withRivoloClient(
            { endpoint, token: auth.token },
            (client) => client.callTool<AddNotePayload>(prep.toolName, toolArgs),
            connect,
          )
          return toAddResult(retryPayload)
        } catch (retryError) {
          const retryCause =
            retryError instanceof CliError
              ? retryError
              : new CliError({
                  exitCode: EXIT_CODE.INTERNAL,
                  code: 'internal',
                  message: retryError instanceof Error ? retryError.message : String(retryError),
                  cause: retryError,
                })
          // Once the first write attempt was dispatched and its response was lost,
          // any retry failure leaves delivery unconfirmed and must preserve recovery details.
          throw buildUncertainWriteError({
            cause: retryCause,
            operationId,
            workspace: prep.workspace?.workspace,
            dayId: prep.dayId,
            position: command.position,
            endpoint: recoveryEndpoint,
            reconcileFirst: isPendingOrAmbiguousWriteError(retryCause),
          })
        }
      }
    }
  }
}
