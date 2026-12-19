import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = fileURLToPath(new URL('../', import.meta.url))
const binaryPath = join(rootDir, 'dist-cli', process.platform === 'win32' ? 'rivolo.exe' : 'rivolo')

await access(binaryPath)

const TEST_TOKEN = 'rvl_smoke_secret_token_never_leak_1234567890'

// Minimal stub MCP Streamable HTTP server for standalone binary smoke testing.
const server = createServer(async (req, res) => {
  if (req.url !== '/mcp') {
    res.writeHead(404).end('Not found')
    return
  }
  if (req.method === 'GET') {
    res.writeHead(405, { Allow: 'POST' }).end('Method not allowed.')
    return
  }
  const auth = req.headers.authorization
  if (auth !== `Bearer ${TEST_TOKEN}`) {
    res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Unauthorized' }))
    return
  }

  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))

  const sendJson = (result) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
  }

  if (msg.method === 'initialize') {
    sendJson({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'rivolo', version: '0.2.1' },
    })
    return
  }
  if (msg.method === 'notifications/initialized') {
    res.writeHead(202).end()
    return
  }
  if (msg.method === 'tools/list') {
    sendJson({
      tools: [
        { name: 'list_workspaces', inputSchema: { type: 'object', properties: {} } },
        { name: 'get_day', inputSchema: { type: 'object', properties: {} } },
        { name: 'add_to_day', inputSchema: { type: 'object', properties: {} } },
      ],
    })
    return
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params
    if (name === 'list_workspaces') {
      sendJson({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              workspaces: [
                { workspace: 'personal', label: 'Personal', provider: 'dropbox', daily: true, time_zone: 'Europe/Rome' },
              ],
            }),
          },
        ],
      })
      return
    }
    if (name === 'get_day') {
      sendJson({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              workspace: 'personal',
              workspace_label: 'Personal',
              found: true,
              warnings: [],
              day: {
                day_id: args.day_id,
                human_title: 'Dec 19, 2026',
                content_chars: 18,
                is_empty: false,
                updated_at: '2026-12-19T09:00:00.000Z',
                content_md: '- Smoke test entry',
                content_truncated: false,
              },
            }),
          },
        ],
      })
      return
    }
    if (name === 'add_to_day') {
      sendJson({
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              workspace: 'personal',
              workspace_label: 'Personal',
              day_id: args.day_id,
              created: false,
              position: args.position ?? 'append',
              operation_id: args.operation_id,
              content_chars: String(args.content_md).length,
            }),
          },
        ],
      })
      return
    }
  }
  res.writeHead(400).end(JSON.stringify({ error: 'Unhandled method' }))
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
const endpoint = `http://127.0.0.1:${address.port}/mcp`

// Run the binary with a minimal PATH so Node cannot be invoked externally.
const runBinary = (args, extraEnv = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(binaryPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: '/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        RIVOLO_MCP_URL: endpoint,
        RIVOLO_TOKEN: TEST_TOKEN,
        ...extraEnv,
      },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Binary timed out for args: ${args.join(' ')}`))
    }, 15_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (status, signal) => {
      clearTimeout(timer)
      resolve({ status, signal, stdout, stderr })
    })
  })

try {
  const versionRes = await runBinary(['--version'], { RIVOLO_TOKEN: '' })
  assert.equal(versionRes.status, 0, versionRes.stderr)
  assert.match(versionRes.stdout, /^rivolo \d+\.\d+\.\d+/)

  const wsRes = await runBinary(['workspaces', '--json'])
  assert.equal(wsRes.status, 0, wsRes.stderr)
  assert.equal(wsRes.stderr, '')
  const wsJson = JSON.parse(wsRes.stdout)
  assert.equal(wsJson.workspaces[0].workspace, 'personal')
  assert.equal(wsJson.workspaces[0].time_zone, 'Europe/Rome')
  assert.doesNotMatch(wsRes.stdout + wsRes.stderr, new RegExp(TEST_TOKEN))

  const dayRes = await runBinary(['day', '2026-12-19'])
  assert.equal(dayRes.status, 0, dayRes.stderr)
  assert.equal(dayRes.stdout, '- Smoke test entry\n')

  const addRes = await runBinary(['add', 'New standalone note', '--json'])
  assert.equal(addRes.status, 0, addRes.stderr)
  const addJson = JSON.parse(addRes.stdout)
  assert.equal(addJson.workspace, 'personal')
  assert.equal(addJson.position, 'append')
  assert.match(addJson.operation_id, /^rvl-cli-/)
  assert.doesNotMatch(addRes.stdout + addRes.stderr, new RegExp(TEST_TOKEN))

  const badAuthRes = await runBinary(['workspaces', '--json'], { RIVOLO_TOKEN: 'rvl_invalid_token_999' })
  assert.equal(badAuthRes.status, 3)
  assert.equal(badAuthRes.stdout, '')
  const errJson = JSON.parse(badAuthRes.stderr)
  assert.equal(errJson.error.code, 'auth_invalid')
  assert.doesNotMatch(badAuthRes.stderr, /rvl_invalid_token_999/)

  console.log('Standalone Rivolo CLI binary smoke test passed without Node on PATH.')
} finally {
  await new Promise((resolve) => server.close(resolve))
}
