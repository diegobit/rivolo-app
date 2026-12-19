// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { parseCliArgs } from '../../cli/args.js'
import {
  createLinuxSecretServiceStore,
  createMacOsKeychainStore,
  createSystemCredentialStore,
  resolveAuthToken,
  type CommandRunner,
  type CredentialStore,
  type ExecResult,
} from '../../cli/credentials.js'
import {
  DEFAULT_MCP_ENDPOINT,
  isLoopbackHost,
  normalizeEndpointUrl,
  resolveEndpoint,
} from '../../cli/endpoint.js'
import { formatCommandError, formatCommandResult } from '../../cli/format.js'
import {
  CLI_VERSION,
  CliError,
  EXIT_CODE,
  type CliCommandResult,
  type SearchMatchItem,
  type WorkspaceDescriptor,
} from '../../cli/types.js'

const cliErrorFromSync = (run: () => unknown): CliError => {
  try {
    run()
  } catch (error) {
    if (error instanceof CliError) return error
    throw error
  }
  throw new Error('Expected a CliError to be thrown.')
}

const cliErrorFromAsync = async (run: Promise<unknown>): Promise<CliError> => {
  try {
    await run
  } catch (error) {
    if (error instanceof CliError) return error
    throw error
  }
  throw new Error('Expected a CliError to be rejected.')
}

const workWorkspace: WorkspaceDescriptor = {
  workspace: 'work',
  label: 'Work Notebook',
  provider: 'dropbox',
  daily: true,
  time_zone: 'Europe/Rome',
}

const personalWorkspace: WorkspaceDescriptor = {
  workspace: 'personal',
  label: 'Personal',
  provider: 'google-drive',
  daily: false,
}

const searchMatch = (
  workspace: string,
  workspaceLabel: string,
  dayId: string,
  blockKind: string,
  matchedBlocks: string[],
): SearchMatchItem => ({
  workspace,
  workspace_label: workspaceLabel,
  day: {
    day_id: dayId,
    human_title: dayId,
    content_chars: 120,
    is_empty: false,
    updated_at: `${dayId}T10:00:00Z`,
  },
  block_kind: blockKind,
  matched_blocks: matchedBlocks,
})

type RecordedCall = {
  command: string
  args: readonly string[]
  input?: string
}

const recordingRunner = (result: ExecResult, calls: RecordedCall[]): CommandRunner =>
  async (command, args, input) => {
    calls.push({ command, args: [...args], input })
    return result
  }

const storeResultingIn = (token: string | null): CredentialStore & { getCalls: () => number } => {
  let getCalls = 0
  return {
    backendName: 'Test Credential Store',
    getCalls: () => getCalls,
    async get() {
      getCalls += 1
      return token
    },
    async set() {
      throw new Error('set should not be called')
    },
    async delete() {
      return false
    },
  }
}

describe('CLI endpoint URL policy', () => {
  it('normalizes HTTPS endpoints and strips trailing slashes', () => {
    expect(normalizeEndpointUrl('  https://mcp.rivolo.app/mcp/  ')).toBe(
      'https://mcp.rivolo.app/mcp',
    )
    expect(normalizeEndpointUrl('https://mcp.rivolo.app/mcp///')).toBe(
      'https://mcp.rivolo.app/mcp',
    )
    expect(normalizeEndpointUrl('https://mcp.rivolo.app/')).toBe('https://mcp.rivolo.app/')
  })

  it('allows plain HTTP only for loopback hosts', () => {
    expect(normalizeEndpointUrl('http://localhost:8787/mcp/')).toBe(
      'http://localhost:8787/mcp',
    )
    expect(normalizeEndpointUrl('http://127.0.0.1:8787/mcp')).toBe(
      'http://127.0.0.1:8787/mcp',
    )
    expect(normalizeEndpointUrl('http://[::1]:8787/mcp')).toBe('http://[::1]:8787/mcp')
    expect(isLoopbackHost('LOCALHOST')).toBe(true)

    const error = cliErrorFromSync(() =>
      normalizeEndpointUrl('http://mcp.rivolo.app/mcp'),
    )
    expect(error.code).toBe('usage')
    expect(error.exitCode).toBe(EXIT_CODE.USAGE)
    expect(error.message).toMatch(/https:\/\//)
    expect(error.hint).toMatch(/localhost/i)
  })

  it('rejects embedded credentials and query strings or fragments', () => {
    const credentialsError = cliErrorFromSync(() =>
      normalizeEndpointUrl('https://user:secret@mcp.rivolo.app/mcp'),
    )
    expect(credentialsError.code).toBe('usage')
    expect(credentialsError.message).toMatch(/embedded credentials/)
    expect(credentialsError.message).not.toContain('secret')

    for (const raw of [
      'https://mcp.rivolo.app/mcp?token=secret',
      'https://mcp.rivolo.app/mcp#fragment',
    ]) {
      const error = cliErrorFromSync(() => normalizeEndpointUrl(raw))
      expect(error.code).toBe('usage')
      expect(error.message).toMatch(/query parameters or fragments/)
    }
  })

  it('resolves endpoint overrides with flag, environment, and default precedence', () => {
    expect(
      resolveEndpoint({
        flagUrl: 'https://example.test/mcp/',
        env: { RIVOLO_MCP_URL: 'https://env.test/mcp' },
      }),
    ).toEqual({
      endpoint: 'https://example.test/mcp',
      overridden: true,
      source: 'flag',
    })
    expect(
      resolveEndpoint({
        env: { RIVOLO_MCP_URL: 'https://env.test/mcp/' },
      }),
    ).toEqual({
      endpoint: 'https://env.test/mcp',
      overridden: true,
      source: 'env',
    })
    expect(resolveEndpoint({ env: {} })).toEqual({
      endpoint: DEFAULT_MCP_ENDPOINT,
      overridden: false,
      source: 'default',
    })
  })
})

describe('CLI argument parsing', () => {
  it('parses every command and its supported flags', () => {
    expect(parseCliArgs([])).toMatchObject({ kind: 'help' })
    expect(parseCliArgs(['--help'])).toMatchObject({ kind: 'help' })
    expect(parseCliArgs(['-v'])).toMatchObject({ kind: 'version', global: { json: false } })
    expect(parseCliArgs(['login', '--stdin'])).toMatchObject({
      kind: 'login',
      stdin: true,
    })
    expect(parseCliArgs(['logout'])).toMatchObject({ kind: 'logout' })
    expect(parseCliArgs(['auth', 'status'])).toMatchObject({ kind: 'auth_status' })
    expect(parseCliArgs(['workspaces', '-j'])).toMatchObject({
      kind: 'workspaces',
      global: { json: true },
    })
    expect(
      parseCliArgs(['day', '2024-02-29', '--workspace=work']),
    ).toMatchObject({
      kind: 'day',
      dayId: '2024-02-29',
      workspace: 'work',
    })
    expect(parseCliArgs(['today', '-w', 'personal'])).toMatchObject({
      kind: 'today',
      workspace: 'personal',
    })
    expect(
      parseCliArgs([
        'search',
        'quarterly plan',
        '--workspace',
        'all',
        '--filter',
        'tags',
        '--from',
        '2026-01-01',
        '--to',
        '2026-01-31',
        '--limit',
        '100',
        '--url',
        'https://example.test/mcp',
        '--json',
      ]),
    ).toMatchObject({
      kind: 'search',
      query: 'quarterly plan',
      workspace: 'all',
      filter: 'tags',
      dateFrom: '2026-01-01',
      dateTo: '2026-01-31',
      limit: 100,
      global: { json: true, url: 'https://example.test/mcp' },
    })
    expect(
      parseCliArgs([
        'todos',
        '--workspace',
        'all',
        '--from',
        '2026-01-01',
        '--to',
        '2026-12-31',
        '--limit',
        '1',
      ]),
    ).toMatchObject({
      kind: 'todos',
      workspace: 'all',
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
      limit: 1,
    })
    expect(
      parseCliArgs([
        'add',
        'note text',
        '--workspace',
        'work',
        '--day',
        '2026-01-02',
        '--prepend',
        '--operation-id',
        'op-123456',
      ]),
    ).toMatchObject({
      kind: 'add',
      text: 'note text',
      stdin: false,
      workspace: 'work',
      dayId: '2026-01-02',
      position: 'prepend',
      operationId: 'op-123456',
    })
    expect(parseCliArgs(['add', '--stdin'])).toMatchObject({
      kind: 'add',
      stdin: true,
      position: 'append',
    })
  })

  it('rejects tokens passed as flags or positional login arguments without echoing them', () => {
    for (const argv of [
      ['login', '--token', 'rvl_secret_token'],
      ['login', '--token=rvl_secret_token'],
      ['login', 'rvl_secret_token'],
    ]) {
      const error = cliErrorFromSync(() => parseCliArgs(argv))
      expect(error.code).toBe('usage')
      expect(error.exitCode).toBe(EXIT_CODE.USAGE)
      expect(error.message).toMatch(/token/i)
      expect(error.message).not.toContain('rvl_secret_token')
    }
  })

  it('rejects workspace "all" where a single workspace is required and accepts it for multi-workspace reads', () => {
    for (const argv of [
      ['day', '2026-01-02', '--workspace', 'all'],
      ['today', '--workspace', 'all'],
      ['add', 'hello', '--workspace', 'all'],
    ]) {
      const error = cliErrorFromSync(() => parseCliArgs(argv))
      expect(error.code).toBe('usage')
      expect(error.message).toMatch(/Workspace "all" is not allowed/)
    }

    expect(parseCliArgs(['search', 'hello', '--workspace', 'all'])).toMatchObject({
      kind: 'search',
      workspace: 'all',
    })
    expect(parseCliArgs(['todos', '--workspace', 'all'])).toMatchObject({
      kind: 'todos',
      workspace: 'all',
    })
  })

  it('validates calendar dates and date-range ordering', () => {
    for (const argv of [
      ['day', '2026-02-30'],
      ['search', 'hello', '--from', '2026-02-30'],
      ['todos', '--from', '2026-02-30'],
      ['add', 'hello', '--day', '2026-02-30'],
    ]) {
      const error = cliErrorFromSync(() => parseCliArgs(argv))
      expect(error.code).toBe('usage')
      expect(error.message).toMatch(/Invalid date/)
    }

    for (const argv of [
      ['search', 'hello', '--from', '2026-03-02', '--to', '2026-03-01'],
      ['todos', '--from', '2026-03-02', '--to', '2026-03-01'],
    ]) {
      const error = cliErrorFromSync(() => parseCliArgs(argv))
      expect(error.code).toBe('usage')
      expect(error.message).toMatch(/must be earlier than or equal to --to/)
    }
  })

  it('enforces --limit bounds between 1 and 100', () => {
    for (const argv of [
      ['search', 'hello', '--limit', '0'],
      ['search', 'hello', '--limit', '101'],
      ['todos', '--limit', '0'],
      ['todos', '--limit', '101'],
      ['todos', '--limit', 'abc'],
    ]) {
      const error = cliErrorFromSync(() => parseCliArgs(argv))
      expect(error.code).toBe('usage')
      expect(error.message).toMatch(/limit/i)
    }

    expect(parseCliArgs(['search', 'hello', '--limit', '1'])).toMatchObject({ limit: 1 })
    expect(parseCliArgs(['todos', '--limit', '100'])).toMatchObject({ limit: 100 })
  })

  it('rejects combining positional add text with --stdin or omitting both', () => {
    const both = cliErrorFromSync(() => parseCliArgs(['add', 'hello', '--stdin']))
    expect(both.code).toBe('usage')
    expect(both.message).toMatch(/either as a positional argument or with --stdin/)

    const neither = cliErrorFromSync(() => parseCliArgs(['add']))
    expect(neither.code).toBe('usage')
    expect(neither.message).toMatch(/requires note text/)
  })

  it('validates --operation-id format', () => {
    for (const opId of ['short', '-bad-start-123', 'a'.repeat(129), 'bad id with spaces']) {
      const error = cliErrorFromSync(() =>
        parseCliArgs(['add', 'hello', `--operation-id=${opId}`]),
      )
      expect(error.code).toBe('usage')
      expect(error.message).toMatch(/Invalid --operation-id/)
    }

    expect(parseCliArgs(['add', 'hello', '--operation-id', 'a'.repeat(128)])).toMatchObject({
      operationId: 'a'.repeat(128),
    })
  })
})

describe('CLI credential storage', () => {
  it('prefers RIVOLO_TOKEN over the credential store', async () => {
    const store = storeResultingIn('rvl_stored_token')
    const resolved = await resolveAuthToken({
      endpoint: DEFAULT_MCP_ENDPOINT,
      env: { RIVOLO_TOKEN: 'rvl_env_token' },
      store,
    })
    expect(resolved).toEqual({ token: 'rvl_env_token', source: 'env' })
    expect(store.getCalls()).toBe(0)
  })

  it('sends Linux secret-tool tokens over stdin and never in argv', async () => {
    const calls: RecordedCall[] = []
    const store = createLinuxSecretServiceStore(
      recordingRunner({ code: 0, stdout: '', stderr: '' }, calls),
    )
    const token = 'rvl_linux_secret_token'
    await store.set(DEFAULT_MCP_ENDPOINT, token)

    expect(calls).toHaveLength(1)
    const [call] = calls
    expect(call.command).toBe('secret-tool')
    expect(call.args).toContain('store')
    expect(call.args).toContain(DEFAULT_MCP_ENDPOINT)
    expect(call.args.join(' ')).not.toContain(token)
    expect(call.input).toBe(token)
  })

  it('sends macOS keychain writes through security -i on stdin and never in argv', async () => {
    const calls: RecordedCall[] = []
    const store = createMacOsKeychainStore(
      recordingRunner({ code: 0, stdout: '', stderr: '' }, calls),
    )
    const token = 'rvl_macos_secret_token'
    await store.set(DEFAULT_MCP_ENDPOINT, token)

    expect(calls).toHaveLength(1)
    const [call] = calls
    expect(call.command).toBe('security')
    expect(call.args).toEqual(['-i'])
    expect(call.args.join(' ')).not.toContain(token)
    expect(call.input).toContain('add-generic-password')
    expect(call.input).toContain(token)
    expect(call.input?.endsWith('\n')).toBe(true)
  })

  it('throws credential_store with a RIVOLO_TOKEN hint when the store is unavailable', async () => {
    const enoent: NodeJS.ErrnoException = Object.assign(
      new Error('spawn secret-tool ENOENT'),
      { code: 'ENOENT' },
    )
    const linuxStore = createLinuxSecretServiceStore(async () => ({
      code: null,
      stdout: '',
      stderr: '',
      error: enoent,
    }))
    const linuxError = await cliErrorFromAsync(linuxStore.get(DEFAULT_MCP_ENDPOINT))
    expect(linuxError.code).toBe('credential_store')
    expect(linuxError.exitCode).toBe(EXIT_CODE.AUTH)
    expect(linuxError.message).toContain('secret-tool')
    expect(linuxError.hint).toContain('RIVOLO_TOKEN')

    const unsupportedStore = createSystemCredentialStore('win32')
    const unsupportedError = await cliErrorFromAsync(
      resolveAuthToken({ endpoint: DEFAULT_MCP_ENDPOINT, env: {}, store: unsupportedStore }),
    )
    expect(unsupportedError.code).toBe('credential_store')
    expect(unsupportedError.exitCode).toBe(EXIT_CODE.AUTH)
    expect(unsupportedError.hint).toContain('RIVOLO_TOKEN')
  })

  it('throws auth_missing when neither the environment nor the store has a token', async () => {
    const store = storeResultingIn(null)
    const error = await cliErrorFromAsync(
      resolveAuthToken({ endpoint: DEFAULT_MCP_ENDPOINT, env: {}, store }),
    )
    expect(error.code).toBe('auth_missing')
    expect(error.exitCode).toBe(EXIT_CODE.AUTH)
    expect(error.message).toContain(DEFAULT_MCP_ENDPOINT)
    expect(error.hint).toContain('rivolo login')
    expect(error.hint).toContain('RIVOLO_TOKEN')
    expect(store.getCalls()).toBe(1)
  })
})

describe('CLI output formatting', () => {
  it('prints help and version in human and JSON modes', () => {
    expect(formatCommandResult({ kind: 'help', text: 'Usage: rivolo' }, false)).toEqual({
      stdout: 'Usage: rivolo\n',
      stderr: '',
    })
    expect(formatCommandResult({ kind: 'version', version: CLI_VERSION }, false)).toEqual({
      stdout: `rivolo ${CLI_VERSION}\n`,
      stderr: '',
    })
    expect(
      JSON.parse(formatCommandResult({ kind: 'help', text: 'Usage: rivolo' }, true).stdout),
    ).toEqual({ help: 'Usage: rivolo' })
    expect(
      JSON.parse(formatCommandResult({ kind: 'version', version: CLI_VERSION }, true).stdout),
    ).toEqual({ version: CLI_VERSION })
  })

  it('confirms login details without printing any token', () => {
    const result: CliCommandResult = {
      kind: 'login',
      endpoint: DEFAULT_MCP_ENDPOINT,
      backend: 'macOS Keychain',
      mode: 'connection',
      canRead: true,
      canWrite: true,
      workspaces: [workWorkspace, personalWorkspace],
      warnings: [],
    }
    const formatted = formatCommandResult(result, false)
    expect(formatted.stdout).toContain(DEFAULT_MCP_ENDPOINT)
    expect(formatted.stdout).toContain('macOS Keychain')
    expect(formatted.stdout).toContain('Mode: connection')
    expect(formatted.stdout).toContain('Permissions: read, write')
    expect(formatted.stdout).toContain('work, personal')
    expect(formatted.stderr).toBe('')
  })

  it('explains local-only logout and the Settings revocation path in both removal states', () => {
    const base: CliCommandResult = {
      kind: 'logout',
      endpoint: DEFAULT_MCP_ENDPOINT,
      backend: 'Linux Secret Service (secret-tool)',
      removed: true,
      warnings: [],
    }
    const removed = formatCommandResult(base, false)
    expect(removed.stdout).toContain(
      `Removed the local credential for ${DEFAULT_MCP_ENDPOINT}`,
    )
    expect(removed.stdout).toContain('Linux Secret Service (secret-tool)')
    expect(removed.stdout).toContain('only the local credential')
    expect(removed.stdout).toContain('Rivolo Settings -> Agent Access')
    expect(removed.stdout).toMatch(/revoke/i)

    const notRemoved = formatCommandResult({ ...base, removed: false }, false)
    expect(notRemoved.stdout).toContain('No local credential was stored')
    expect(notRemoved.stdout).toContain('Rivolo Settings -> Agent Access')
  })

  it('shows auth status details from the environment without ever printing a token', () => {
    const leakedToken = 'rvl_super_secret_token'
    const result = {
      kind: 'auth_status',
      authenticated: true,
      endpoint: DEFAULT_MCP_ENDPOINT,
      endpointOverridden: false,
      tokenSource: 'env',
      mode: 'connection',
      canRead: true,
      canWrite: false,
      workspaces: [workWorkspace],
      warnings: [],
      token: leakedToken,
      access_token: leakedToken,
    } as CliCommandResult

    const human = formatCommandResult(result, false)
    expect(human.stdout).toContain('Authenticated: yes')
    expect(human.stdout).toContain(`Endpoint: ${DEFAULT_MCP_ENDPOINT}`)
    expect(human.stdout).toContain('Token source: RIVOLO_TOKEN environment variable')
    expect(human.stdout).toContain('Mode: connection')
    expect(human.stdout).toContain('Permissions: read')
    expect(human.stdout).not.toContain('write')
    expect(human.stdout).toContain('work')
    expect(human.stdout).not.toContain(leakedToken)
    expect(human.stderr).not.toContain(leakedToken)

    const json = formatCommandResult(result, true)
    expect(json.stdout).not.toContain(leakedToken)
    expect(json.stderr).toBe('')

    const stored = formatCommandResult(
      {
        kind: 'auth_status',
        authenticated: true,
        endpoint: DEFAULT_MCP_ENDPOINT,
        endpointOverridden: true,
        tokenSource: 'store',
        backend: 'Linux Secret Service (secret-tool)',
        mode: 'legacy',
        canRead: true,
        canWrite: true,
        workspaces: [],
        warnings: ['Using overridden endpoint.'],
      },
      false,
    )
    expect(stored.stdout).toContain('Token source: Linux Secret Service (secret-tool)')
    expect(stored.stdout).toContain('Mode: legacy')
    expect(stored.stdout).toContain('Permissions: read, write')
    expect(stored.stdout).toContain('Workspaces: none')
    expect(stored.stderr).toContain('Warning: Using overridden endpoint.')
  })

  it('lists workspace metadata and explains legacy single-notebook tokens', () => {
    const connection = formatCommandResult(
      {
        kind: 'workspaces',
        mode: 'connection',
        workspaces: [workWorkspace, personalWorkspace],
        warnings: [],
      },
      false,
    )
    expect(connection.stdout).toContain('work')
    expect(connection.stdout).toContain('Work Notebook')
    expect(connection.stdout).toContain('dropbox')
    expect(connection.stdout).toContain('daily')
    expect(connection.stdout).toContain('time_zone=Europe/Rome')
    expect(connection.stdout).toContain('personal')
    expect(connection.stdout).toContain('Personal')
    expect(connection.stdout).toContain('google-drive')
    expect(connection.stdout).toContain('single-file')

    const legacy = formatCommandResult(
      { kind: 'workspaces', mode: 'legacy', workspaces: [], warnings: [] },
      false,
    )
    expect(legacy.stdout).toMatch(/legacy single-notebook/i)
  })

  it('preserves raw Markdown for day output and reports missing entries on stderr', () => {
    const markdown = '# Saturday\n\n- [ ] First task\n\n`code` and *emphasis*  \nno trailing newline'
    const found = formatCommandResult(
      {
        kind: 'day',
        requestedToday: false,
        day_id: '2026-12-19',
        found: true,
        workspace: 'work',
        workspace_label: 'Work Notebook',
        day: {
          day_id: '2026-12-19',
          human_title: 'Sat, Dec 19, 2026',
          content_chars: markdown.length,
          is_empty: false,
          updated_at: '2026-12-19T10:00:00Z',
          content_md: markdown,
        },
        warnings: [],
      },
      false,
    )
    expect(found).toEqual({ stdout: `${markdown}\n`, stderr: '' })

    const alreadyNewline = formatCommandResult(
      {
        kind: 'day',
        requestedToday: false,
        day_id: '2026-12-19',
        found: true,
        day: {
          day_id: '2026-12-19',
          human_title: 'Sat, Dec 19, 2026',
          content_chars: 4,
          is_empty: false,
          updated_at: '2026-12-19T10:00:00Z',
          content_md: '# A\n',
          content_truncated: true,
        },
        warnings: ['Server truncated output.'],
      },
      false,
    )
    expect(alreadyNewline.stdout).toBe('# A\n')
    expect(alreadyNewline.stderr).toContain('Warning: Entry content was truncated.')
    expect(alreadyNewline.stderr).toContain('Warning: Server truncated output.')

    const missing = formatCommandResult(
      {
        kind: 'day',
        requestedToday: true,
        day_id: '2026-12-19',
        time_zone: 'Europe/Rome',
        found: false,
        workspace: 'work',
        workspace_label: 'Work Notebook',
        warnings: ['Note: legacy payload.'],
      },
      false,
    )
    expect(missing.stdout).toBe('')
    expect(missing.stderr).toContain('No entry found for 2026-12-19 (work).')
    expect(missing.stderr).toContain('Warning: Note: legacy payload.')
  })

  it('labels multi-workspace search and todo results and handles empty results', () => {
    const search = formatCommandResult(
      {
        kind: 'search',
        query: 'plan',
        workspace: 'all',
        count: 2,
        results: [
          searchMatch('work', 'Work Notebook', '2026-01-02', 'heading', [
            '# Plan\nShip the CLI',
          ]),
          searchMatch('personal', 'Personal', '2026-01-05', 'paragraph', [
            'Personal plan details',
          ]),
        ],
        unavailable_workspaces: [
          { workspace: 'archive', label: 'Archive', error: 'token expired' },
          { workspace: 'team', label: 'Team', error: 'network down' },
        ],
        warnings: ['Archive notebook is temporarily unavailable: token expired'],
      },
      false,
    )
    expect(search.stdout).toContain('[Work Notebook (work)] 2026-01-02')
    expect(search.stdout).toContain('  # Plan')
    expect(search.stdout).toContain('[Personal (personal)] 2026-01-05')
    expect(search.stdout).toContain('Personal plan details')
    expect(search.stderr).toContain(
      'Warning: Archive notebook is temporarily unavailable: token expired',
    )
    expect(search.stderr).not.toContain('Archive (archive) is unavailable')
    expect(search.stderr).toContain('Warning: Team (team) is unavailable: network down')

    const emptySearch = formatCommandResult(
      {
        kind: 'search',
        query: 'nothing',
        count: 0,
        results: [],
        unavailable_workspaces: [],
        warnings: [],
      },
      false,
    )
    expect(emptySearch).toEqual({ stdout: 'No matches found.\n', stderr: '' })

    const todos = formatCommandResult(
      {
        kind: 'todos',
        workspace: 'all',
        count: 2,
        total_matches: 3,
        todos: [
          {
            workspace: 'work',
            workspace_label: 'Work Notebook',
            day_id: '2026-01-02',
            human_title: '2026-01-02',
            line_number: 4,
            text: '- [ ] Ship CLI',
          },
          {
            workspace: 'personal',
            workspace_label: 'Personal',
            day_id: '2026-01-03',
            human_title: '2026-01-03',
            line_number: 9,
            text: '- [ ] Renew passport',
          },
        ],
        unavailable_workspaces: [],
        warnings: [],
      },
      false,
    )
    expect(todos.stdout).toContain('[Work Notebook (work)] 2026-01-02:4 - [ ] Ship CLI')
    expect(todos.stdout).toContain('[Personal (personal)] 2026-01-03:9 - [ ] Renew passport')

    const emptyTodos = formatCommandResult(
      {
        kind: 'todos',
        workspace: 'all',
        count: 0,
        total_matches: 0,
        todos: [],
        unavailable_workspaces: [],
        warnings: [],
      },
      false,
    )
    expect(emptyTodos).toEqual({ stdout: 'No open todos.\n', stderr: '' })
  })

  it('prints add confirmations including created state, recovery, attention, and warnings', () => {
    const base: CliCommandResult = {
      kind: 'add',
      workspace: 'work',
      workspace_label: 'Work Notebook',
      day_id: '2026-12-19',
      time_zone: 'Europe/Rome',
      created: true,
      position: 'append',
      operation_id: 'op-12345678',
      content_chars: 42,
      status: 'attention',
      recovered: true,
      attention: 'The write may be duplicated.',
      warnings: ['Server retried once.'],
    }
    const formatted = formatCommandResult(base, false)
    expect(formatted.stdout).toContain('workspace "work" day 2026-12-19')
    expect(formatted.stdout).toContain('append')
    expect(formatted.stdout).toContain('new day created')
    expect(formatted.stdout).toContain('Operation ID: op-12345678')
    expect(formatted.stdout).toMatch(/recovered/i)
    expect(formatted.stdout).toMatch(/attention/i)
    expect(formatted.stdout).toContain('The write may be duplicated.')
    expect(formatted.stderr).toContain('Warning: Server retried once.')

    const updated = formatCommandResult(
      {
        kind: 'add',
        day_id: '2026-12-19',
        created: false,
        position: 'prepend',
        operation_id: 'op-87654321',
        content_chars: 7,
        warnings: [],
      },
      false,
    )
    expect(updated.stdout).toContain('day 2026-12-19')
    expect(updated.stdout).toContain('prepend')
    expect(updated.stdout).toContain('existing day updated')
    expect(updated.stdout).not.toMatch(/recovered/i)
  })

  it('emits one pretty JSON object on stdout with warnings inside the payload', () => {
    const result: CliCommandResult = {
      kind: 'search',
      query: 'plan',
      filter: 'open-todos',
      workspace: 'all',
      count: 0,
      results: [],
      unavailable_workspaces: [{ workspace: 'team', label: 'Team', error: 'offline' }],
      warnings: ['Partial results returned.'],
    }
    const formatted = formatCommandResult(result, true)
    expect(formatted.stderr).toBe('')
    expect(formatted.stdout.endsWith('\n')).toBe(true)
    expect(formatted.stdout.trim().startsWith('{')).toBe(true)
    expect(formatted.stdout.trim().endsWith('}')).toBe(true)

    const parsed = JSON.parse(formatted.stdout) as Record<string, unknown>
    expect(parsed).toMatchObject({
      query: 'plan',
      filter: 'open-todos',
      workspace: 'all',
      count: 0,
      results: [],
      unavailable_workspaces: [{ workspace: 'team', label: 'Team', error: 'offline' }],
      warnings: ['Partial results returned.'],
    })
    expect(parsed).not.toHaveProperty('kind')
  })

  it('formats structured JSON errors and readable human errors', () => {
    const missing = new CliError({
      exitCode: EXIT_CODE.AUTH,
      code: 'auth_missing',
      message: `No Rivolo token found for ${DEFAULT_MCP_ENDPOINT}.`,
      hint: 'Run `rivolo login` or set the RIVOLO_TOKEN environment variable.',
      details: { endpoint: DEFAULT_MCP_ENDPOINT },
    })

    const json = formatCommandError(missing, true)
    expect(json.endsWith('\n')).toBe(true)
    expect(JSON.parse(json)).toEqual({
      error: {
        code: 'auth_missing',
        message: `No Rivolo token found for ${DEFAULT_MCP_ENDPOINT}.`,
        exit_code: EXIT_CODE.AUTH,
        hint: 'Run `rivolo login` or set the RIVOLO_TOKEN environment variable.',
        details: { endpoint: DEFAULT_MCP_ENDPOINT },
      },
    })

    const human = formatCommandError(missing, false)
    expect(human).toContain('Error: No Rivolo token found')
    expect(human).toContain('Hint: Run `rivolo login`')

    const bare = new CliError({
      exitCode: EXIT_CODE.INTERNAL,
      code: 'internal',
      message: 'Unexpected failure.',
    })
    expect(formatCommandError(bare, false)).toBe('Error: Unexpected failure.\n')
  })

  it('preserves uncertain_write operation details and replay hint', () => {
    const error = new CliError({
      exitCode: EXIT_CODE.UNCERTAIN_WRITE,
      code: 'uncertain_write',
      message: 'Write delivery could not be confirmed (socket closed).',
      hint: 'The note may already have been saved. Reuse the same operation ID to retry safely: rivolo add --workspace work --day 2026-12-19 --operation-id op-12345678 <text>',
      details: {
        operation_id: 'op-12345678',
        workspace: 'work',
        day_id: '2026-12-19',
        position: 'append',
      },
    })

    const human = formatCommandError(error, false)
    expect(human).toContain('Error: Write delivery could not be confirmed (socket closed).')
    expect(human).toContain('Hint: The note may already have been saved.')
    expect(human).toContain('--operation-id op-12345678')
    expect(human).toContain('Operation ID: op-12345678')
    expect(human).toContain('Workspace: work')
    expect(human).toContain('Day ID: 2026-12-19')

    const json = JSON.parse(formatCommandError(error, true)) as {
      error: {
        code: string
        exit_code: number
        hint: string
        details: Record<string, unknown>
      }
    }
    expect(json.error.code).toBe('uncertain_write')
    expect(json.error.exit_code).toBe(EXIT_CODE.UNCERTAIN_WRITE)
    expect(json.error.hint).toContain('--operation-id op-12345678')
    expect(json.error.details).toEqual({
      operation_id: 'op-12345678',
      workspace: 'work',
      day_id: '2026-12-19',
      position: 'append',
    })
  })
})
