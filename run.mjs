import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const mode = process.argv[2] ?? 'bundle'

if (mode === 'test') {
  const testDir = resolve(here, 'test')
  const testFiles = existsSync(testDir)
    ? readdirSync(testDir).filter(f => f.endsWith('.test.mjs')).sort().map(f => join('test', f))
    : []
  if (testFiles.length === 0) {
    console.error('No test files found in test/')
    process.exit(1)
  }
  const res = spawnSync(process.execPath, ['--test', ...testFiles], { cwd: here, stdio: 'inherit' })
  if (res.error) throw res.error
  process.exit(res.status ?? 0)
}

const commands = {
  typecheck: [['tsc', '--noEmit', '-p', 'tsconfig.json']],
  bundle: [['tsc', '--noEmit', '-p', 'tsconfig.json'], ['tsdown']],
}
if (!(mode in commands)) throw new Error(`Unknown task: ${mode}`)

if (mode === 'bundle') {
  rmSync(resolve(here, 'lib'), { recursive: true, force: true })
}

for (const [tool, ...args] of commands[mode]) {
  const result = spawnSync(resolve(here, 'node_modules/.bin', tool), args, { cwd: here, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
if (mode === 'bundle') {
  mkdirSync(resolve(here, 'lib'), { recursive: true })
  copyFileSync(resolve(here, 'src/index.js'), resolve(here, 'lib/index.js'))
  cpSync(resolve(here, 'src/tools'), resolve(here, 'lib/tools'), { recursive: true })
  cpSync(resolve(here, 'src/generator'), resolve(here, 'lib/generator'), { recursive: true })
  cpSync(resolve(here, 'src/lib'), resolve(here, 'lib/lib'), { recursive: true })
  mkdirSync(resolve(here, 'dist-web/assets'), { recursive: true })
  copyFileSync(
    resolve(here, '../packages/dsh-ui/dist/dsh-ui.css'),
    resolve(here, 'dist-web/assets/dsh-ui.css'),
  )
}
