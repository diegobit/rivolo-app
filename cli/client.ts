import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { CLI_VERSION, CliError, EXIT_CODE } from './types.js'

const DEFAULT_TIMEOUT_MS = 30_000

const PROVIDER_RECONNECT_PATTERNS = [
  /reconnect\s+.+\s+in\s+rivolo/i,
  /authorization\s+(failed|expired)/i,
  /enable agent access again/i,
  /agent access is temporarily unavailable/i,
]

export type RivoloCapabilities = {
  tools: ReadonlySet<string>
  hasListWorkspaces: boolean
  canRead: boolean
  canWrite: boolean
}

export type RivoloClient = {
  discoverCapabilities(): Promise<RivoloCapabilities>
  callTool<T>(name: string, args?: Record<string, unknown>): Promise<T>
  close(): Promise<void>
}

export type ConnectOptions = {
  endpoint: string
  token: string
  timeoutMs?: number
  fetchFn?: typeof fetch
}

const isProviderReconnectMessage = (message: string): boolean =>
  PROVIDER_RECONNECT_PATTERNS.some((pattern) => pattern.test(message))

const sanitizeErrorText = (text: string, token: string): string => {
  if (!token) return text
  return text.split(token).join('[REDACTED]')
}

const createBoundedFetch = (
  baseFetch: typeof fetch,
  timeoutMs: number,
  token: string,
): typeof fetch => {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)

    const upstreamSignal = init?.signal
    const onUpstreamAbort = () => controller.abort()
    if (upstreamSignal) {
      if (upstreamSignal.aborted) {
        controller.abort()
      } else {
        upstreamSignal.addEventListener('abort', onUpstreamAbort, { once: true })
      }
    }

    try {
      return await baseFetch(input, {
        ...init,
        redirect: 'error',
        signal: controller.signal,
      })
    } catch (error) {
      if (timedOut) {
        throw new CliError({
          exitCode: EXIT_CODE.TRANSPORT,
          code: 'transport',
          message: `Request to Rivolo timed out after ${Math.round(timeoutMs / 1000)}s.`,
          hint: 'Check your network connection and retry.',
          cause: error,
        })
      }
      const rawMessage = error instanceof Error ? error.message : String(error)
      const safeMessage = sanitizeErrorText(rawMessage, token)
      if (/redirect/i.test(safeMessage)) {
        throw new CliError({
          exitCode: EXIT_CODE.TRANSPORT,
          code: 'transport',
          message: 'Rivolo endpoint attempted an HTTP redirect, which is refused for security.',
          hint: 'Verify the endpoint URL points directly to the Rivolo MCP endpoint (e.g. https://mcp.rivolo.app/mcp).',
          cause: error,
        })
      }
      throw new CliError({
        exitCode: EXIT_CODE.TRANSPORT,
        code: 'transport',
        message: `Could not reach Rivolo endpoint: ${safeMessage}`,
        hint: 'Check your internet connection and endpoint URL.',
        cause: error,
      })
    } finally {
      clearTimeout(timer)
      if (upstreamSignal) {
        upstreamSignal.removeEventListener('abort', onUpstreamAbort)
      }
    }
  }
}

export const classifyTransportError = (error: unknown, token: string): CliError => {
  if (error instanceof CliError) return error

  if (error instanceof UnauthorizedError) {
    return new CliError({
      exitCode: EXIT_CODE.AUTH,
      code: 'auth_invalid',
      message: 'Authentication failed: token was rejected or revoked.',
      hint: 'Create a new personal token in Rivolo Settings -> Agent Access and run `rivolo login`.',
      cause: error,
    })
  }

  if (error instanceof StreamableHTTPError) {
    if (error.code === 401) {
      return new CliError({
        exitCode: EXIT_CODE.AUTH,
        code: 'auth_invalid',
        message: 'Authentication failed (HTTP 401): token is invalid, expired, or revoked.',
        hint: 'Create a new personal token in Rivolo Settings -> Agent Access and run `rivolo login`.',
        cause: error,
      })
    }
    if (error.code === 403) {
      return new CliError({
        exitCode: EXIT_CODE.AUTH,
        code: 'auth_forbidden',
        message: 'Access denied (HTTP 403): token lacks required permissions or origin is blocked.',
        hint: 'Check the token scopes and Agent Access settings in Rivolo.',
        cause: error,
      })
    }
    if (error.code === 503 || (error.code !== undefined && error.code >= 500)) {
      return new CliError({
        exitCode: EXIT_CODE.TRANSPORT,
        code: 'transport',
        message: `Rivolo service is temporarily unavailable (HTTP ${error.code}).`,
        hint: 'Retry the command in a moment.',
        cause: error,
      })
    }
    const safeMsg = sanitizeErrorText(error.message, token)
    return new CliError({
      exitCode: EXIT_CODE.TRANSPORT,
      code: 'transport',
      message: `Rivolo HTTP error${error.code ? ` (${error.code})` : ''}: ${safeMsg}`,
      cause: error,
    })
  }

  const rawMessage = error instanceof Error ? error.message : String(error)
  const safeMessage = sanitizeErrorText(rawMessage, token)
  return new CliError({
    exitCode: EXIT_CODE.TRANSPORT,
    code: 'transport',
    message: `Rivolo connection failed: ${safeMessage}`,
    hint: 'Check your internet connection and retry.',
    cause: error,
  })
}

const extractToolText = (content: unknown): string => {
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (item): item is { type: string; text: string } =>
        Boolean(item) &&
        typeof item === 'object' &&
        (item as { type?: unknown }).type === 'text' &&
        typeof (item as { text?: unknown }).text === 'string',
    )
    .map((item) => item.text)
    .join('\n')
    .trim()
}

export const connectRivoloClient = async (options: ConnectOptions): Promise<RivoloClient> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const baseFetch = options.fetchFn ?? globalThis.fetch
  const boundedFetch = createBoundedFetch(baseFetch, timeoutMs, options.token)

  const transport = new StreamableHTTPClientTransport(new URL(options.endpoint), {
    fetch: boundedFetch,
    requestInit: {
      headers: {
        Authorization: `Bearer ${options.token}`,
      },
    },
    reconnectionOptions: {
      initialReconnectionDelay: 500,
      maxReconnectionDelay: 2000,
      reconnectionDelayGrowFactor: 1.5,
      maxRetries: 0,
    },
  })

  const client = new Client(
    { name: 'rivolo-cli', version: CLI_VERSION },
    { capabilities: {} },
  )

  try {
    await client.connect(transport)
  } catch (error) {
    await client.close().catch(() => undefined)
    throw classifyTransportError(error, options.token)
  }

  return {
    async discoverCapabilities() {
      try {
        const listed = await client.listTools()
        const tools = new Set(listed.tools.map((tool) => tool.name))
        return {
          tools,
          hasListWorkspaces: tools.has('list_workspaces'),
          canRead:
            tools.has('get_day') ||
            tools.has('search_notes') ||
            tools.has('list_open_todos'),
          canWrite: tools.has('add_to_day') || tools.has('add_to_today'),
        }
      } catch (error) {
        throw classifyTransportError(error, options.token)
      }
    },

    async callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
      let result: Awaited<ReturnType<Client['callTool']>>
      try {
        result = await client.callTool({ name, arguments: args })
      } catch (error) {
        throw classifyTransportError(error, options.token)
      }

      const text = sanitizeErrorText(extractToolText(result.content), options.token)

      if (result.isError) {
        const message = text || `Rivolo tool "${name}" returned an error.`
        const reconnect = isProviderReconnectMessage(message)
        throw new CliError({
          exitCode: EXIT_CODE.TOOL,
          code: reconnect ? 'provider_reconnect' : 'tool_error',
          message,
          hint: reconnect
            ? 'Your Rivolo token is valid, but the cloud storage provider needs attention in Rivolo Settings.'
            : undefined,
          details: { tool: name },
        })
      }

      if (!text) {
        throw new CliError({
          exitCode: EXIT_CODE.INTERNAL,
          code: 'internal',
          message: `Rivolo tool "${name}" returned an empty response.`,
          details: { tool: name },
        })
      }

      try {
        return JSON.parse(text) as T
      } catch (error) {
        throw new CliError({
          exitCode: EXIT_CODE.INTERNAL,
          code: 'internal',
          message: `Rivolo tool "${name}" returned invalid JSON.`,
          details: { tool: name },
          cause: error,
        })
      }
    },

    async close() {
      await client.close().catch(() => undefined)
    },
  }
}

export const withRivoloClient = async <T>(
  options: ConnectOptions,
  fn: (client: RivoloClient) => Promise<T>,
  connect: (opts: ConnectOptions) => Promise<RivoloClient> = connectRivoloClient,
): Promise<T> => {
  const client = await connect(options)
  try {
    return await fn(client)
  } finally {
    await client.close().catch(() => undefined)
  }
}
