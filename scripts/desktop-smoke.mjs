import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

const executableName = process.platform === 'win32' ? 'Baton.exe' : process.platform === 'darwin' ? 'Baton' : 'baton'
const releasePath = join(process.cwd(), 'release')
const appImagePath = process.platform === 'linux' ? await findAppImage(releasePath) : null
const executablePath = appImagePath ?? await findExecutable(releasePath, executableName)
if (!executablePath) throw new Error(`Packaged application executable was not found: ${executableName}`)

const userDataPath = await mkdtemp(join(tmpdir(), 'baton-desktop-smoke-'))
const readyFilePath = join(userDataPath, 'window-ready')
const errorFilePath = join(userDataPath, 'startup-error')
const progressFilePath = join(userDataPath, 'startup-progress')
const electronLogPath = join(userDataPath, 'electron.log')
const child = spawn(executablePath, [
  ...(appImagePath ? ['--appimage-extract-and-run'] : []),
  `--user-data-dir=${userDataPath}`,
  '--enable-logging=file',
  `--log-file=${electronLogPath}`
], {
  cwd: process.cwd(),
  detached: process.platform !== 'win32',
  env: {
    ...process.env,
    BATON_SMOKE_ERROR_FILE: errorFilePath,
    BATON_SMOKE_PROGRESS_FILE: progressFilePath,
    BATON_SMOKE_READY_FILE: readyFilePath,
    BATON_SMOKE_TEST: '1'
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true
})
let processOutput = ''
let launchError = null

const capture = (chunk) => {
  // Purpose: Retain bounded process output for a clear failure report.
  processOutput = `${processOutput}${chunk}`.slice(-12_000)
}
child.stdout.on('data', capture)
child.stderr.on('data', capture)
child.once('error', (error) => {
  // Purpose: Record an operating-system launch failure for the bounded readiness loop.
  launchError = error
})

try {
  // Purpose: Poll the file signal because Windows GUI applications may not forward standard output.
  const deadline = Date.now() + 60_000
  while (!existsSync(readyFilePath) && Date.now() < deadline) {
    if (launchError) throw launchError
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Packaged application exited before window readiness.\n${processOutput}`)
    }
    await delay(250)
  }
  if (!existsSync(readyFilePath)) {
    const startupError = existsSync(errorFilePath) ? await readFile(errorFilePath, 'utf8') : ''
    const startupProgress = existsSync(progressFilePath) ? await readFile(progressFilePath, 'utf8') : ''
    const electronLog = existsSync(electronLogPath) ? (await readFile(electronLogPath, 'utf8')).slice(-12_000) : ''
    throw new Error(`Packaged renderer IPC did not become ready within 60 seconds (stage=${startupProgress}).\n${startupError}\n${electronLog}\n${processOutput}`)
  }
  process.stdout.write(`Desktop startup smoke passed: ${executablePath}\n`)
} finally {
  if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
    // Purpose: Stop the smoke-test application and all renderer processes after first-frame validation.
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    }
    if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM')
    await Promise.race([once(child, 'exit'), delay(5_000)])
  }
  await rm(userDataPath, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
}

async function findExecutable(directory, name) {
  // Purpose: Locate the native app executable inside electron-builder's platform-specific output folder.
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    const entryPath = join(directory, entry.name)
    if (entry.isFile() && entry.name === name) return entryPath
    if (!entry.isDirectory()) continue
    const foundPath = await findExecutable(entryPath, name)
    if (foundPath) return foundPath
  }
  return null
}

async function findAppImage(directory) {
  // Purpose: Prefer smoke-testing the distributable Linux AppImage over its unpacked build directory.
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    const entryPath = join(directory, entry.name)
    if (entry.isFile() && entry.name.toLowerCase().endsWith('.appimage')) return entryPath
    if (!entry.isDirectory()) continue
    const foundPath = await findAppImage(entryPath)
    if (foundPath) return foundPath
  }
  return null
}
