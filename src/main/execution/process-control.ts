import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

export async function terminateProcessTree(
  processId: number,
  isRunning: () => boolean,
  finished: Promise<unknown>,
  fallbackTerminate: () => void
): Promise<void> {
  // Purpose: Stop the assignment process and descendants with bounded graceful shutdown.
  if (!isRunning()) return
  if (process.platform === 'win32') {
    try {
      await runTaskkill(processId, isRunning)
    } catch {
      if (isRunning()) fallbackTerminate()
    }
    await Promise.race([finished, delay(1500)])
    if (isRunning()) {
      try {
        await runTaskkill(processId, isRunning)
      } catch {
        if (isRunning()) fallbackTerminate()
      }
    }
    return
  }
  signalProcessGroup(processId, 'SIGTERM', fallbackTerminate)
  await Promise.race([finished, delay(1500)])
  if (isRunning()) signalProcessGroup(processId, 'SIGKILL', fallbackTerminate)
}

function runTaskkill(processId: number, isRunning: () => boolean): Promise<void> {
  // Purpose: Use Windows process-tree termination instead of leaving CLI descendants behind.
  return new Promise((resolve, reject) => {
    const taskkill = spawn('taskkill.exe', ['/PID', String(processId), '/T', '/F'], { windowsHide: true })
    taskkill.once('error', reject)
    taskkill.once('close', (exitCode) => {
      if (exitCode === 0 || !isRunning()) {
        resolve()
        return
      }
      reject(new Error(`taskkill exited with code ${exitCode}`))
    })
  })
}

function signalProcessGroup(processId: number, signal: NodeJS.Signals, fallbackTerminate: () => void): void {
  // Purpose: Signal a detached POSIX process group and use the adapter handle if no group exists.
  try {
    process.kill(-processId, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    fallbackTerminate()
  }
}
