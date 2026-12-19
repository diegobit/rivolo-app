import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const rootDir = fileURLToPath(new URL('../', import.meta.url))
const outDir = join(rootDir, 'dist-cli')
const entryPoint = join(rootDir, 'cli/bin.ts')
const bundlePath = join(outDir, 'rivolo.cjs')
const seaConfigPath = join(outDir, 'sea-config.json')
const seaBlobPath = join(outDir, 'sea-prep.blob')
const binaryName = process.platform === 'win32' ? 'rivolo.exe' : 'rivolo'
const binaryPath = join(outDir, binaryName)
const bundleOnly = process.argv.includes('--bundle-only')

const run = (cmd, args) => {
  execFileSync(cmd, args, { cwd: rootDir, stdio: 'inherit' })
}

await mkdir(outDir, { recursive: true })

await build({
  entryPoints: [entryPoint],
  outfile: bundlePath,
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  sourcemap: false,
  legalComments: 'none',
  define: {
    'process.env.NODE_ENV': '"production"',
  },
})

console.log(`Bundled Rivolo CLI to ${bundlePath}`)

if (bundleOnly) {
  process.exit(0)
}

await writeFile(
  seaConfigPath,
  JSON.stringify(
    {
      main: bundlePath,
      output: seaBlobPath,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
    },
    null,
    2,
  ),
)

run(process.execPath, ['--experimental-sea-config', seaConfigPath])
await copyFile(process.execPath, binaryPath)

if (process.platform === 'darwin') {
  run('codesign', ['--remove-signature', binaryPath])
}

const postjectBin = join(rootDir, 'node_modules/postject/dist/cli.js')
const postjectArgs = [
  postjectBin,
  binaryPath,
  'NODE_SEA_BLOB',
  seaBlobPath,
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
]
if (process.platform === 'darwin') {
  postjectArgs.push('--macho-segment-name', 'NODE_SEA')
}

run(process.execPath, postjectArgs)

if (process.platform === 'darwin') {
  run('codesign', ['--sign', '-', binaryPath])
} else if (process.platform !== 'win32') {
  await chmod(binaryPath, 0o755)
}

const bytes = await readFile(binaryPath)
const sha256 = createHash('sha256').update(bytes).digest('hex')
const artifactLabel = `rivolo-${process.platform}-${process.arch}`
const checksumPath = join(outDir, `${artifactLabel}.sha256`)
await writeFile(checksumPath, `${sha256}  ${binaryName}\n`, 'utf8')

await rm(seaConfigPath, { force: true })
await rm(seaBlobPath, { force: true })

console.log(`Packaged standalone binary: ${binaryPath}`)
console.log(`SHA-256 (${artifactLabel}): ${sha256}`)
