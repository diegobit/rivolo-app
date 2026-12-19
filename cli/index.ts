#!/usr/bin/env node
import { parseCliArgs } from './args.js'
import { executeCommand, type CommandContext } from './commands.js'
import { createSystemCredentialStore } from './credentials.js'
import { formatCommandError, formatCommandResult } from './format.js'
import { CliError, EXIT_CODE } from './types.js'

const readStreamText = async (stream: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

const promptSecretToken = async (): Promise<string> => {
  const stdin = process.stdin
  const stderr = process.stderr

  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    throw new CliError({
      exitCode: EXIT_CODE.USAGE,
      code: 'usage',
      message: 'Interactive terminal required to prompt for a token.',
      hint: 'Pipe a token with `rivolo login --stdin` or set RIVOLO_TOKEN.',
    })
  }

  stderr.write('Rivolo personal token (rvl_...): ')
  const previousRaw = stdin.isRaw
  stdin.setRawMode(true)
  stdin.resume()
  stdin.setEncoding('utf8')

  return await new Promise<string>((resolve, reject) => {
    let buffer = ''

    const cleanup = () => {
      stdin.off('data', onData)
      try {
        stdin.setRawMode(Boolean(previousRaw))
      } catch {
        // Ignore raw mode restoration errors on closed TTYs.
      }
      stdin.pause()
      stderr.write('\n')
    }

    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          cleanup()
          resolve(buffer)
          return
        }
        if (char === '\u0003') {
          // Ctrl+C
          cleanup()
          reject(
            new CliError({
              exitCode: EXIT_CODE.USAGE,
              code: 'usage',
              message: 'Login cancelled.',
            }),
          )
          return
        }
        if (char === '\u0004') {
          // Ctrl+D
          cleanup()
          resolve(buffer)
          return
        }
        if (char === '\u007f' || char === '\b') {
          if (buffer.length > 0) buffer = buffer.slice(0, -1)
          continue
        }
        if (char >= ' ') {
          buffer += char
        }
      }
    }

    stdin.on('data', onData)
  })
}

export type RunCliIo = {
  stdout: (text: string) => void
  stderr: (text: string) => void
  context?: Partial<CommandContext>
}

const wantsJsonFromArgv = (argv: readonly string[]): boolean => {
  for (const arg of argv) {
    if (arg === '--') break
    if (arg === '--json' || arg === '-j') return true
  }
  return false
}

export const runCli = async (
  argv: readonly string[],
  io: RunCliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<number> => {
  let jsonMode = wantsJsonFromArgv(argv)

  try {
    const command = parseCliArgs(argv)
    jsonMode = command.global.json

    const ctx: CommandContext = {
      env: process.env,
      store: createSystemCredentialStore(),
      isInteractive: Boolean(process.stdin.isTTY && process.stderr.isTTY),
      promptToken: promptSecretToken,
      readStdin: () => readStreamText(process.stdin),
      ...io.context,
    }

    const result = await executeCommand(command, ctx)
    const formatted = formatCommandResult(result, jsonMode)
    if (formatted.stdout) io.stdout(formatted.stdout)
    if (formatted.stderr) io.stderr(formatted.stderr)
    return EXIT_CODE.OK
  } catch (error) {
    const cliError =
      error instanceof CliError
        ? error
        : new CliError({
            exitCode: EXIT_CODE.INTERNAL,
            code: 'internal',
            message: error instanceof Error ? error.message : String(error),
            cause: error,
          })
    io.stderr(formatCommandError(cliError, jsonMode))
    return cliError.exitCode
  }
}
