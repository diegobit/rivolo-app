import { spawn } from 'node:child_process'
import { CliError, EXIT_CODE } from './types.js'

const SERVICE_NAME = 'rivolo-cli'
const TOKEN_CHAR_PATTERN = /^[A-Za-z0-9._:-]+$/

export type CredentialStore = {
  readonly backendName: string
  get(endpoint: string): Promise<string | null>
  set(endpoint: string, token: string): Promise<void>
  delete(endpoint: string): Promise<boolean>
}

export type ExecResult = {
  code: number | null
  stdout: string
  stderr: string
  error?: NodeJS.ErrnoException
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  input?: string,
) => Promise<ExecResult>

export const defaultCommandRunner: CommandRunner = (command, args, input) =>
  new Promise((resolve) => {
    const child = spawn(command, [...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      resolve({ code: null, stdout, stderr, error })
    })
    child.once('close', (code) => {
      resolve({ code, stdout, stderr })
    })
    if (input !== undefined) {
      child.stdin.write(input)
    }
    child.stdin.end()
  })

export const validateTokenFormat = (raw: string): string => {
  const token = raw.trim()
  if (!token) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: 'Token must not be empty.',
    })
  }
  if (!TOKEN_CHAR_PATTERN.test(token)) {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: 'Token contains unsupported characters or whitespace.',
      hint: 'Paste the Rivolo personal token (rvl_...) created in Settings -> Agent Access.',
    })
  }
  return token
}

const escapeSecurityInteractiveArg = (value: string): string =>
  `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

const credentialStoreUnavailable = (backend: string, detail?: string): CliError =>
  new CliError({
    exitCode: EXIT_CODE.AUTH,
    code: 'credential_store',
    message: detail ? `${backend} is unavailable: ${detail}` : `${backend} is unavailable.`,
    hint: 'Set the RIVOLO_TOKEN environment variable for headless or non-keyring environments.',
  })

export const createLinuxSecretServiceStore = (
  run: CommandRunner = defaultCommandRunner,
): CredentialStore => ({
  backendName: 'Linux Secret Service (secret-tool)',

  async get(endpoint) {
    const result = await run('secret-tool', [
      'lookup',
      'service',
      SERVICE_NAME,
      'endpoint',
      endpoint,
    ])
    if (result.error?.code === 'ENOENT') {
      throw credentialStoreUnavailable(
        'Linux Secret Service (secret-tool)',
        '`secret-tool` is not installed',
      )
    }
    if (result.error) {
      throw credentialStoreUnavailable('Linux Secret Service', result.error.message)
    }
    if (result.code === 0) {
      const value = result.stdout.trim()
      return value || null
    }
    const errText = result.stderr.trim()
    // secret-tool exits 1 with empty stderr when no matching item exists.
    if (result.code === 1 && !errText) {
      return null
    }
    throw credentialStoreUnavailable('Linux Secret Service', errText || `exit code ${result.code}`)
  },

  async set(endpoint, token) {
    const safeToken = validateTokenFormat(token)
    const host = new URL(endpoint).host
    // Pass the token strictly over stdin, never in argv.
    const result = await run(
      'secret-tool',
      [
        'store',
        `--label=Rivolo CLI (${host})`,
        'service',
        SERVICE_NAME,
        'endpoint',
        endpoint,
      ],
      safeToken,
    )
    if (result.error?.code === 'ENOENT') {
      throw credentialStoreUnavailable(
        'Linux Secret Service (secret-tool)',
        '`secret-tool` is not installed',
      )
    }
    if (result.error) {
      throw credentialStoreUnavailable('Linux Secret Service', result.error.message)
    }
    if (result.code !== 0) {
      throw credentialStoreUnavailable(
        'Linux Secret Service',
        result.stderr.trim() || `exit code ${result.code}`,
      )
    }
  },

  async delete(endpoint) {
    const existing = await this.get(endpoint)
    if (!existing) return false
    const result = await run('secret-tool', [
      'clear',
      'service',
      SERVICE_NAME,
      'endpoint',
      endpoint,
    ])
    if (result.error?.code === 'ENOENT') {
      throw credentialStoreUnavailable(
        'Linux Secret Service (secret-tool)',
        '`secret-tool` is not installed',
      )
    }
    if (result.error || result.code !== 0) {
      throw credentialStoreUnavailable(
        'Linux Secret Service',
        result.error?.message || result.stderr.trim() || `exit code ${result.code}`,
      )
    }
    return true
  },
})

export const createMacOsKeychainStore = (
  run: CommandRunner = defaultCommandRunner,
): CredentialStore => ({
  backendName: 'macOS Keychain',

  async get(endpoint) {
    const result = await run('security', [
      'find-generic-password',
      '-s',
      SERVICE_NAME,
      '-a',
      endpoint,
      '-w',
    ])
    if (result.error) {
      throw credentialStoreUnavailable('macOS Keychain', result.error.message)
    }
    if (result.code === 0) {
      const value = result.stdout.trim()
      return value || null
    }
    // Exit 44 is errSecItemNotFound on macOS `security`.
    if (result.code === 44) {
      return null
    }
    throw credentialStoreUnavailable(
      'macOS Keychain',
      result.stderr.trim() || `exit code ${result.code}`,
    )
  },

  async set(endpoint, token) {
    const safeToken = validateTokenFormat(token)
    // Use `security -i` so the token is sent over stdin and never exposed in argv/ps.
    const commandLine = [
      'add-generic-password',
      '-U',
      '-s',
      escapeSecurityInteractiveArg(SERVICE_NAME),
      '-a',
      escapeSecurityInteractiveArg(endpoint),
      '-w',
      escapeSecurityInteractiveArg(safeToken),
    ].join(' ')
    const result = await run('security', ['-i'], `${commandLine}\n`)
    if (result.error) {
      throw credentialStoreUnavailable('macOS Keychain', result.error.message)
    }
    const stderr = result.stderr.trim()
    if (result.code !== 0 || /security: SecKeychain/i.test(stderr) || /execution error/i.test(stderr)) {
      throw credentialStoreUnavailable('macOS Keychain', stderr || `exit code ${result.code}`)
    }
  },

  async delete(endpoint) {
    const result = await run('security', [
      'delete-generic-password',
      '-s',
      SERVICE_NAME,
      '-a',
      endpoint,
    ])
    if (result.error) {
      throw credentialStoreUnavailable('macOS Keychain', result.error.message)
    }
    if (result.code === 0) return true
    if (result.code === 44) return false
    throw credentialStoreUnavailable(
      'macOS Keychain',
      result.stderr.trim() || `exit code ${result.code}`,
    )
  },
})

export const createSystemCredentialStore = (
  platform: NodeJS.Platform = process.platform,
  run: CommandRunner = defaultCommandRunner,
): CredentialStore => {
  if (platform === 'darwin') return createMacOsKeychainStore(run)
  if (platform === 'linux') return createLinuxSecretServiceStore(run)
  return {
    backendName: `Unsupported platform (${platform})`,
    async get() {
      throw credentialStoreUnavailable(`OS credential storage on ${platform}`)
    },
    async set() {
      throw credentialStoreUnavailable(`OS credential storage on ${platform}`)
    },
    async delete() {
      throw credentialStoreUnavailable(`OS credential storage on ${platform}`)
    },
  }
}

export type ResolvedCredential = {
  token: string
  source: 'env' | 'store'
  backend?: string
}

export const resolveAuthToken = async (options: {
  endpoint: string
  env?: NodeJS.ProcessEnv
  store: CredentialStore
}): Promise<ResolvedCredential> => {
  const envToken = options.env?.RIVOLO_TOKEN
  if (envToken !== undefined && envToken.trim().length > 0) {
    return {
      token: validateTokenFormat(envToken),
      source: 'env',
    }
  }

  let stored: string | null
  try {
    stored = await options.store.get(options.endpoint)
  } catch (error) {
    if (error instanceof CliError) throw error
    throw credentialStoreUnavailable(options.store.backendName)
  }

  if (!stored) {
    throw new CliError({
      exitCode: EXIT_CODE.AUTH,
      code: 'auth_missing',
      message: `No Rivolo token found for ${options.endpoint}.`,
      hint: 'Run `rivolo login` or set the RIVOLO_TOKEN environment variable.',
    })
  }

  return {
    token: validateTokenFormat(stored),
    source: 'store',
    backend: options.store.backendName,
  }
}
