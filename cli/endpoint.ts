import { CliError, EXIT_CODE } from './types.js'

export const DEFAULT_MCP_ENDPOINT = 'https://mcp.rivolo.app/mcp'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

export const isLoopbackHost = (hostname: string): boolean =>
  LOOPBACK_HOSTS.has(hostname.toLowerCase())

export const normalizeEndpointUrl = (raw: string): string => {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: 'Endpoint URL must not be empty.',
    })
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: `Invalid endpoint URL: ${trimmed}`,
      hint: `Provide an HTTPS URL such as ${DEFAULT_MCP_ENDPOINT}.`,
    })
  }

  if (parsed.username || parsed.password) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: 'Endpoint URL must not contain embedded credentials.',
    })
  }

  if (parsed.search || parsed.hash) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: 'Endpoint URL must not contain query parameters or fragments.',
    })
  }

  const isHttps = parsed.protocol === 'https:'
  const isLocalHttp = parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)
  if (!isHttps && !isLocalHttp) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: `Endpoint URL must use https:// (got ${parsed.protocol}).`,
      hint: 'Plain http:// is allowed only for localhost / loopback testing.',
    })
  }

  // Preserve the path while stripping redundant trailing slashes on non-root paths
  // so https://mcp.rivolo.app/mcp and https://mcp.rivolo.app/mcp/ share one key.
  let pathname = parsed.pathname
  while (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1)
  }
  parsed.pathname = pathname

  return parsed.toString()
}

export const resolveEndpoint = (options: {
  flagUrl?: string
  env?: NodeJS.ProcessEnv
}): { endpoint: string; overridden: boolean; source: 'flag' | 'env' | 'default' } => {
  if (options.flagUrl !== undefined) {
    const endpoint = normalizeEndpointUrl(options.flagUrl)
    return {
      endpoint,
      overridden: endpoint !== DEFAULT_MCP_ENDPOINT,
      source: 'flag',
    }
  }
  const envUrl = options.env?.RIVOLO_MCP_URL?.trim()
  if (envUrl) {
    const endpoint = normalizeEndpointUrl(envUrl)
    return {
      endpoint,
      overridden: endpoint !== DEFAULT_MCP_ENDPOINT,
      source: 'env',
    }
  }
  return {
    endpoint: DEFAULT_MCP_ENDPOINT,
    overridden: false,
    source: 'default',
  }
}
