export const CLI_VERSION = '0.8.0'

export const EXIT_CODE = {
  OK: 0,
  INTERNAL: 1,
  USAGE: 2,
  AUTH: 3,
  TRANSPORT: 4,
  TOOL: 5,
  UNCERTAIN_WRITE: 6,
} as const

export type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE]

export type CliErrorCode =
  | 'usage'
  | 'auth_missing'
  | 'auth_invalid'
  | 'auth_forbidden'
  | 'credential_store'
  | 'transport'
  | 'tool_error'
  | 'provider_reconnect'
  | 'uncertain_write'
  | 'internal'

export class CliError extends Error {
  readonly exitCode: ExitCode
  readonly code: CliErrorCode
  readonly hint?: string
  readonly details?: Record<string, unknown>

  constructor(options: {
    exitCode: ExitCode
    code: CliErrorCode
    message: string
    hint?: string
    details?: Record<string, unknown>
    cause?: unknown
  }) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'CliError'
    this.exitCode = options.exitCode
    this.code = options.code
    this.hint = options.hint
    this.details = options.details
  }
}

export type WorkspaceDescriptor = {
  workspace: string
  label: string
  provider: 'dropbox' | 'google-drive' | 'onedrive'
  daily: boolean
  time_zone?: string
}

export type UnavailableWorkspace = {
  workspace: string
  label: string
  error: string
}

export type DaySummary = {
  day_id: string
  human_title: string
  content_chars: number
  is_empty: boolean
  updated_at: string
  content_md?: string
  content_truncated?: boolean
  workspace?: string
  workspace_label?: string
}

export type GetDayPayload = {
  workspace?: string
  workspace_label?: string
  source?: unknown
  warnings?: string[]
  found: boolean
  day_id?: string
  day?: DaySummary
}

export type SearchMatchItem = {
  workspace?: string
  workspace_label?: string
  day: DaySummary
  block_kind: string
  matched_blocks: string[]
}

export type SearchNotesPayload = {
  workspace?: string
  sources?: Record<string, unknown>
  source?: unknown
  warnings?: string[]
  unavailable_workspaces?: UnavailableWorkspace[]
  count: number
  results: SearchMatchItem[]
}

export type OpenTodoItem = {
  workspace?: string
  workspace_label?: string
  day_id: string
  human_title: string
  line_number: number
  text: string
}

export type OpenTodosPayload = {
  workspace?: string
  sources?: Record<string, unknown>
  source?: unknown
  warnings?: string[]
  unavailable_workspaces?: UnavailableWorkspace[]
  count: number
  total_matches: number
  todos: OpenTodoItem[]
}

export type AddNotePayload = {
  workspace?: string
  workspace_label?: string
  day_id: string
  time_zone?: string
  created: boolean
  position: 'append' | 'prepend'
  operation_id: string
  content_chars: number
  warnings?: string[]
  status?: 'written' | 'attention'
  recovered?: boolean
  attention?: string
}

export type SearchFilter = 'open-todos' | 'tags' | 'mentions' | 'headings'
export type WritePosition = 'append' | 'prepend'

export type CliCommandResult =
  | {
      kind: 'help'
      text: string
    }
  | {
      kind: 'version'
      version: string
    }
  | {
      kind: 'login'
      endpoint: string
      backend: string
      mode: 'connection' | 'legacy'
      canRead: boolean
      canWrite: boolean
      workspaces: WorkspaceDescriptor[]
      warnings: string[]
    }
  | {
      kind: 'logout'
      endpoint: string
      backend: string
      removed: boolean
      warnings: string[]
    }
  | {
      kind: 'auth_status'
      authenticated: true
      endpoint: string
      endpointOverridden: boolean
      tokenSource: 'env' | 'store'
      backend?: string
      mode: 'connection' | 'legacy'
      canRead: boolean
      canWrite: boolean
      workspaces: WorkspaceDescriptor[]
      warnings: string[]
    }
  | {
      kind: 'workspaces'
      mode: 'connection' | 'legacy'
      workspaces: WorkspaceDescriptor[]
      warnings: string[]
    }
  | {
      kind: 'day'
      requestedToday: boolean
      day_id: string
      time_zone?: string
      found: boolean
      workspace?: string
      workspace_label?: string
      day?: DaySummary
      warnings: string[]
    }
  | {
      kind: 'search'
      query: string
      filter?: SearchFilter
      workspace?: string
      count: number
      results: SearchMatchItem[]
      unavailable_workspaces: UnavailableWorkspace[]
      warnings: string[]
    }
  | {
      kind: 'todos'
      workspace?: string
      count: number
      total_matches: number
      todos: OpenTodoItem[]
      unavailable_workspaces: UnavailableWorkspace[]
      warnings: string[]
    }
  | {
      kind: 'add'
      workspace?: string
      workspace_label?: string
      day_id: string
      time_zone?: string
      created: boolean
      position: WritePosition
      operation_id: string
      content_chars: number
      status?: 'written' | 'attention'
      recovered?: boolean
      attention?: string
      warnings: string[]
    }
