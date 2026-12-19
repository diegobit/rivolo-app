import { isValidDayId } from '../src/lib/dates.js'
import { isValidWriteOperationId } from '../src/lib/writeOperationId.js'
import { CliError, EXIT_CODE, type SearchFilter, type WritePosition } from './types.js'

const WORKSPACE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const SEARCH_FILTERS = new Set<SearchFilter>(['open-todos', 'tags', 'mentions', 'headings'])

export type GlobalOptions = {
  json: boolean
  url?: string
}

export type ParsedCommand =
  | { kind: 'help'; global: GlobalOptions }
  | { kind: 'version'; global: GlobalOptions }
  | { kind: 'login'; global: GlobalOptions; stdin: boolean }
  | { kind: 'logout'; global: GlobalOptions }
  | { kind: 'auth_status'; global: GlobalOptions }
  | { kind: 'workspaces'; global: GlobalOptions }
  | { kind: 'day'; global: GlobalOptions; dayId: string; workspace?: string }
  | { kind: 'today'; global: GlobalOptions; workspace?: string }
  | {
      kind: 'search'
      global: GlobalOptions
      query: string
      workspace?: string
      filter?: SearchFilter
      dateFrom?: string
      dateTo?: string
      limit?: number
    }
  | {
      kind: 'todos'
      global: GlobalOptions
      workspace?: string
      dateFrom?: string
      dateTo?: string
      limit?: number
    }
  | {
      kind: 'add'
      global: GlobalOptions
      text?: string
      stdin: boolean
      workspace?: string
      dayId?: string
      position: WritePosition
      operationId?: string
    }

export const HELP_TEXT = `Usage: rivolo <command> [options]

Commands:
  login [--stdin]                Validate and store a Rivolo personal token
  logout                         Remove the locally stored token
  auth status                    Check stored or RIVOLO_TOKEN authentication
  workspaces                     List notebooks available to this token
  today                          Read today's entry in the notebook time zone
  day <YYYY-MM-DD>               Read one day's Markdown entry
  search [query]                 Search notes across one or all workspaces
  todos                          List open Markdown todos
  add [text]                     Append (or prepend) Markdown to today or a day

Common options:
  -w, --workspace <key|all>      Target workspace key (or "all" for search/todos)
  -j, --json                     Print machine-readable JSON (errors on stderr)
      --url <https-url>          Override the Rivolo MCP endpoint URL
  -h, --help                     Show this help message
  -v, --version                  Print the CLI version

Search & todos options:
      --filter <kind>            Filter search: open-todos, tags, mentions, headings
      --from <YYYY-MM-DD>        Start date bound (inclusive)
      --to <YYYY-MM-DD>          End date bound (inclusive)
      --limit <1-100>            Maximum results to return

Add options:
      --stdin                    Read Markdown content from stdin
      --day <YYYY-MM-DD>         Target a specific calendar date instead of today
      --prepend                  Insert at the start of the day instead of appending
      --operation-id <id>        Explicit idempotency key (8-128 safe chars)

Environment:
  RIVOLO_TOKEN                   Personal token (takes precedence over OS keychain)
  RIVOLO_MCP_URL                 Override default endpoint (https://mcp.rivolo.app/mcp)
`

function usageError(message: string, hint?: string): never {
  throw new CliError({
    exitCode: EXIT_CODE.USAGE,
    code: 'usage',
    message,
    hint,
  })
}

const validateDateFlag = (flag: string, value: string): string => {
  if (!isValidDayId(value)) {
    usageError(`Invalid date for ${flag}: "${value}". Use a valid calendar date in YYYY-MM-DD format.`)
  }
  return value
}

const validateDateOrder = (dateFrom?: string, dateTo?: string) => {
  if (dateFrom && dateTo && dateFrom > dateTo) {
    usageError(`--from (${dateFrom}) must be earlier than or equal to --to (${dateTo}).`)
  }
}

const validateLimitFlag = (value: string): number => {
  if (!/^\d+$/.test(value)) {
    usageError(`Invalid --limit value "${value}". Use an integer between 1 and 100.`)
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
    usageError(`--limit must be between 1 and 100 (got ${value}).`)
  }
  return parsed
}

const validateWorkspaceFlag = (value: string, allowAll: boolean): string => {
  if (value === 'all') {
    if (!allowAll) {
      usageError('Workspace "all" is not allowed for this command. Specify a single workspace key.')
    }
    return 'all'
  }
  if (!WORKSPACE_KEY_PATTERN.test(value)) {
    usageError(
      `Invalid workspace key "${value}".`,
      'Run `rivolo workspaces` to see available workspace keys.',
    )
  }
  return value
}

type TokenizedArg = {
  flag?: string
  value?: string
  positional?: string
}

const tokenizeArgs = (argv: readonly string[]): TokenizedArg[] => {
  const tokens: TokenizedArg[] = []
  let afterDoubleDash = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (afterDoubleDash) {
      tokens.push({ positional: arg })
      continue
    }
    if (arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (arg.startsWith('--') && arg.length > 2) {
      const eq = arg.indexOf('=')
      if (eq !== -1) {
        tokens.push({ flag: arg.slice(0, eq), value: arg.slice(eq + 1) })
      } else {
        tokens.push({ flag: arg })
      }
      continue
    }
    if (arg.startsWith('-') && arg.length === 2) {
      tokens.push({ flag: arg })
      continue
    }
    tokens.push({ positional: arg })
  }
  return tokens
}

export const parseCliArgs = (argv: readonly string[]): ParsedCommand => {
  const tokens = tokenizeArgs(argv)
  const global: GlobalOptions = { json: false }
  const positionals: string[] = []
  const flags = new Map<string, string | boolean>()

  const takeValue = (index: number, flag: string): { value: string; nextIndex: number } => {
    const current = tokens[index]
    if (current.value !== undefined) {
      return { value: current.value, nextIndex: index }
    }
    const next = tokens[index + 1]
    if (!next || next.positional === undefined) {
      usageError(`Missing value for ${flag}.`)
    }
    return { value: next.positional, nextIndex: index + 1 }
  }

  let sawHelp = false
  let sawVersion = false

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token.positional !== undefined) {
      positionals.push(token.positional)
      continue
    }

    const flag = token.flag!
    switch (flag) {
      case '-h':
      case '--help':
        if (token.value !== undefined) usageError(`${flag} does not take a value.`)
        sawHelp = true
        break
      case '-v':
      case '--version':
        if (token.value !== undefined) usageError(`${flag} does not take a value.`)
        sawVersion = true
        break
      case '-j':
      case '--json':
        if (token.value !== undefined) usageError(`${flag} does not take a value.`)
        global.json = true
        break
      case '--url': {
        const res = takeValue(i, flag)
        global.url = res.value
        i = res.nextIndex
        break
      }
      case '--token':
        usageError(
          'Passing a token as a command argument is not supported.',
          'Run `rivolo login` (interactive prompt), `rivolo login --stdin`, or set RIVOLO_TOKEN.',
        )
        break
      case '-w':
      case '--workspace': {
        const res = takeValue(i, flag)
        flags.set('workspace', res.value)
        i = res.nextIndex
        break
      }
      case '--filter': {
        const res = takeValue(i, flag)
        flags.set('filter', res.value)
        i = res.nextIndex
        break
      }
      case '--from': {
        const res = takeValue(i, flag)
        flags.set('from', res.value)
        i = res.nextIndex
        break
      }
      case '--to': {
        const res = takeValue(i, flag)
        flags.set('to', res.value)
        i = res.nextIndex
        break
      }
      case '--limit': {
        const res = takeValue(i, flag)
        flags.set('limit', res.value)
        i = res.nextIndex
        break
      }
      case '--day': {
        const res = takeValue(i, flag)
        flags.set('day', res.value)
        i = res.nextIndex
        break
      }
      case '--operation-id': {
        const res = takeValue(i, flag)
        flags.set('operation-id', res.value)
        i = res.nextIndex
        break
      }
      case '--stdin':
        if (token.value !== undefined) usageError('--stdin does not take a value.')
        flags.set('stdin', true)
        break
      case '--prepend':
        if (token.value !== undefined) usageError('--prepend does not take a value.')
        flags.set('prepend', true)
        break
      default:
        usageError(`Unknown option: ${flag}`, 'Run `rivolo --help` for usage.')
    }
  }

  if (sawHelp || (positionals.length === 0 && !sawVersion)) {
    return { kind: 'help', global }
  }
  if (sawVersion && positionals.length === 0) {
    return { kind: 'version', global }
  }

  const assertOnlyFlags = (commandName: string, allowed: readonly string[]) => {
    const allowedSet = new Set(allowed)
    for (const key of flags.keys()) {
      if (!allowedSet.has(key)) {
        usageError(`Option --${key} is not valid for \`rivolo ${commandName}\`.`)
      }
    }
  }

  const [cmd, ...rest] = positionals

  switch (cmd) {
    case 'help':
      return { kind: 'help', global }

    case 'login': {
      assertOnlyFlags('login', ['stdin'])
      if (rest.length > 0) {
        usageError(
          'Do not pass a token as a command argument.',
          'Run `rivolo login` to enter it interactively, or pipe it with `rivolo login --stdin`.',
        )
      }
      return {
        kind: 'login',
        global,
        stdin: Boolean(flags.get('stdin')),
      }
    }

    case 'logout': {
      assertOnlyFlags('logout', [])
      if (rest.length > 0) {
        usageError(`Unexpected arguments for \`rivolo logout\`: ${rest.join(' ')}`)
      }
      return { kind: 'logout', global }
    }

    case 'auth': {
      assertOnlyFlags('auth', [])
      if (rest.length !== 1 || rest[0] !== 'status') {
        usageError('Unknown auth subcommand.', 'Use `rivolo auth status`.')
      }
      return { kind: 'auth_status', global }
    }

    case 'workspaces': {
      assertOnlyFlags('workspaces', [])
      if (rest.length > 0) {
        usageError(`Unexpected arguments for \`rivolo workspaces\`: ${rest.join(' ')}`)
      }
      return { kind: 'workspaces', global }
    }

    case 'day': {
      assertOnlyFlags('day', ['workspace'])
      if (rest.length !== 1) {
        usageError('`rivolo day` requires exactly one date argument in YYYY-MM-DD format.')
      }
      const dayId = validateDateFlag('day', rest[0])
      const rawWs = flags.get('workspace')
      const workspace =
        typeof rawWs === 'string' ? validateWorkspaceFlag(rawWs, false) : undefined
      return { kind: 'day', global, dayId, workspace }
    }

    case 'today': {
      assertOnlyFlags('today', ['workspace'])
      if (rest.length > 0) {
        usageError(`Unexpected arguments for \`rivolo today\`: ${rest.join(' ')}`)
      }
      const rawWs = flags.get('workspace')
      const workspace =
        typeof rawWs === 'string' ? validateWorkspaceFlag(rawWs, false) : undefined
      return { kind: 'today', global, workspace }
    }

    case 'search': {
      assertOnlyFlags('search', ['workspace', 'filter', 'from', 'to', 'limit'])
      if (rest.length > 1) {
        usageError(
          'Too many positional arguments for `rivolo search`. Quote multi-word queries.',
        )
      }
      const query = rest[0] ?? ''
      const rawFilter = flags.get('filter')
      let filter: SearchFilter | undefined
      if (typeof rawFilter === 'string') {
        if (!SEARCH_FILTERS.has(rawFilter as SearchFilter)) {
          usageError(
            `Invalid --filter "${rawFilter}". Use one of: open-todos, tags, mentions, headings.`,
          )
        }
        filter = rawFilter as SearchFilter
      }
      if (!query.trim() && !filter) {
        usageError('`rivolo search` requires a query or --filter.')
      }
      const rawWs = flags.get('workspace')
      const workspace =
        typeof rawWs === 'string' ? validateWorkspaceFlag(rawWs, true) : undefined
      const rawFrom = flags.get('from')
      const rawTo = flags.get('to')
      const dateFrom =
        typeof rawFrom === 'string' ? validateDateFlag('--from', rawFrom) : undefined
      const dateTo = typeof rawTo === 'string' ? validateDateFlag('--to', rawTo) : undefined
      validateDateOrder(dateFrom, dateTo)
      const rawLimit = flags.get('limit')
      const limit = typeof rawLimit === 'string' ? validateLimitFlag(rawLimit) : undefined
      return {
        kind: 'search',
        global,
        query,
        workspace,
        filter,
        dateFrom,
        dateTo,
        limit,
      }
    }

    case 'todos': {
      assertOnlyFlags('todos', ['workspace', 'from', 'to', 'limit'])
      if (rest.length > 0) {
        usageError(`Unexpected arguments for \`rivolo todos\`: ${rest.join(' ')}`)
      }
      const rawWs = flags.get('workspace')
      const workspace =
        typeof rawWs === 'string' ? validateWorkspaceFlag(rawWs, true) : undefined
      const rawFrom = flags.get('from')
      const rawTo = flags.get('to')
      const dateFrom =
        typeof rawFrom === 'string' ? validateDateFlag('--from', rawFrom) : undefined
      const dateTo = typeof rawTo === 'string' ? validateDateFlag('--to', rawTo) : undefined
      validateDateOrder(dateFrom, dateTo)
      const rawLimit = flags.get('limit')
      const limit = typeof rawLimit === 'string' ? validateLimitFlag(rawLimit) : undefined
      return {
        kind: 'todos',
        global,
        workspace,
        dateFrom,
        dateTo,
        limit,
      }
    }

    case 'add': {
      assertOnlyFlags('add', ['workspace', 'day', 'stdin', 'prepend', 'operation-id'])
      if (rest.length > 1) {
        usageError(
          'Too many positional arguments for `rivolo add`. Quote the note text or use --stdin.',
        )
      }
      const stdin = Boolean(flags.get('stdin'))
      const text = rest[0]
      if (stdin && text !== undefined) {
        usageError('Provide note text either as a positional argument or with --stdin, not both.')
      }
      if (!stdin && text === undefined) {
        usageError('`rivolo add` requires note text as an argument or via --stdin.')
      }
      const rawWs = flags.get('workspace')
      const workspace =
        typeof rawWs === 'string' ? validateWorkspaceFlag(rawWs, false) : undefined
      const rawDay = flags.get('day')
      const dayId = typeof rawDay === 'string' ? validateDateFlag('--day', rawDay) : undefined
      const rawOpId = flags.get('operation-id')
      let operationId: string | undefined
      if (typeof rawOpId === 'string') {
        if (!isValidWriteOperationId(rawOpId)) {
          usageError(
            'Invalid --operation-id. Use 8-128 characters starting with a letter or digit (letters, digits, ., _, :, -).',
          )
        }
        operationId = rawOpId
      }
      return {
        kind: 'add',
        global,
        text,
        stdin,
        workspace,
        dayId,
        position: flags.get('prepend') ? 'prepend' : 'append',
        operationId,
      }
    }

    default:
      usageError(`Unknown command: ${cmd}`, 'Run `rivolo --help` for available commands.')
  }
}
