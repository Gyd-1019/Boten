import { app, BrowserWindow, shell } from 'electron'
import { writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createConfigStore } from './config/config-store'
import { openDatabase } from './database/database'
import { IPC_CHANNELS } from '../shared/contracts'
import { registerIpcHandlers } from './ipc'
import { createCredentialVault } from './security/credential-vault'
import { AssignmentTokenStore } from './gateway/assignment-token-store'
import { CallbackServer } from './gateway/callback-server'
import { installAgentCli } from './gateway/cli-installer'
import { ExecutionService } from './execution/execution-service'
import { stopOrphanedDockerContainers } from './execution/docker-adapter'

const smokeTest = process.env.BATON_SMOKE_TEST === '1'
const smokeReadyFile = smokeTest ? process.env.BATON_SMOKE_READY_FILE : undefined
const smokeErrorFile = smokeTest ? process.env.BATON_SMOKE_ERROR_FILE : undefined
const smokeProgressFile = smokeTest ? process.env.BATON_SMOKE_PROGRESS_FILE : undefined

function reportSmokeProgress(stage: string): void {
  // Purpose: Record startup milestones only when the packaged desktop smoke check requests them.
  if (!smokeProgressFile) return
  writeFileSync(smokeProgressFile, stage, 'utf8')
}

if (process.env.ELECTRON_RENDERER_URL) {
  app.setPath('userData', join(process.cwd(), '.baton-dev', 'electron-user-data'))
}

let disposeServices: () => Promise<void> = async () => {
  // Purpose: Provide a no-op shutdown boundary until persistent services are initialized.
}
let shutdownStarted = false
let allowQuit = false

app.on('before-quit', (event) => {
  // Purpose: Keep Electron alive until child processes, callback services and SQLite close in order.
  if (allowQuit) return
  event.preventDefault()
  if (shutdownStarted) return
  shutdownStarted = true
  void disposeServices().catch((error: unknown) => {
    // Purpose: Report shutdown failure while still releasing the desktop process.
    console.error('Baton shutdown failed:', error)
  }).finally(() => {
    // Purpose: Allow the second quit request after service cleanup has settled.
    allowQuit = true
    app.quit()
  })
})

async function startApplication(): Promise<void> {
  // Purpose: Initialize persistent services and launch the isolated desktop window.
  const userDataPath = join(app.getPath('userData'), 'baton')
  reportSmokeProgress('opening-database')
  const database = openDatabase(join(userDataPath, 'baton.sqlite'))
  reportSmokeProgress('opening-configuration')
  const configStore = createConfigStore(join(userDataPath, 'config.json'), (config) => {
    // Purpose: Broadcast committed revisions to all renderer windows.
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send(IPC_CHANNELS.configRevision, config)
    }
  })
  let executionService: ExecutionService | null = null
  let callbackServer: CallbackServer | null = null
  let callbackStarted = false
  let servicesClosed = false
  disposeServices = async () => {
    // Purpose: Stop active work before closing callbacks and the single-writer database.
    if (servicesClosed) return
    servicesClosed = true
    if (executionService) {
      await executionService.close().catch((error: unknown) => {
        // Purpose: Continue closing durable services if an agent cleanup reports an error.
        console.error('Baton execution shutdown failed:', error)
      })
    }
    if (callbackStarted && callbackServer) {
      await callbackServer.close().catch((error: unknown) => {
        // Purpose: Continue shutdown after a callback listener close error.
        console.error('Baton callback gateway shutdown failed:', error)
      })
    }
    configStore.close()
    database.close()
  }

  try {
    // Purpose: Build the main-process service graph before opening any renderer IPC surface.
    reportSmokeProgress('opening-credentials')
    const credentialVault = await createCredentialVault(join(userDataPath, 'credentials.enc'))
    const tokens = new AssignmentTokenStore()
    reportSmokeProgress('installing-agent-cli')
    const cliRuntime = installAgentCli(join(userDataPath, 'bin'), app.getAppPath())
    reportSmokeProgress('checking-docker')
    await stopOrphanedDockerContainers()
    reportSmokeProgress('starting-callback-gateway')
    executionService = new ExecutionService(database, configStore, tokens, cliRuntime, credentialVault)
    callbackServer = new CallbackServer(tokens, executionService)
    executionService.setGatewayUrl(await callbackServer.start())
    callbackStarted = true
    executionService.onEvent((executionEvent) => {
      // Purpose: Stream throttled execution events to renderer windows without exposing service objects.
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send(IPC_CHANNELS.executionEvent, executionEvent)
      }
    })
    registerIpcHandlers({ database, configStore, credentialVault, executionService })
    reportSmokeProgress('creating-window')

    const createWindow = (): BrowserWindow => {
      // Purpose: Create a constrained renderer with context isolation and no Node integration.
      const window = new BrowserWindow({
        show: true,
        width: 1440,
        height: 960,
        minWidth: 1080,
        minHeight: 720,
        backgroundColor: '#101311',
        title: 'Baton',
        webPreferences: {
          preload: join(dirname(fileURLToPath(import.meta.url)), '../preload/index.cjs'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true
        }
      })
      reportSmokeProgress('window-created')
      window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        // Purpose: Surface a packaged renderer navigation failure to the desktop smoke diagnostic.
        if (!isMainFrame) return
        reportSmokeProgress(`renderer-load-failed:${errorCode}:${errorDescription}:${validatedURL}`)
      })
      window.webContents.once('did-finish-load', () => {
        // Purpose: Verify the workbench rendered configuration and migration state through IPC.
        reportSmokeProgress('renderer-loaded')
        if (!smokeReadyFile) return
        void window.webContents.executeJavaScript(`
          (async () => {
            // Purpose: Wait for initial config and migration IPC data, then visit every workbench.
            const deadline = Date.now() + 45_000
            let initialStatusReady = false
            while (!initialStatusReady && Date.now() < deadline) {
              const revision = document.querySelector('.revision-indicator strong')?.textContent?.trim() ?? ''
              const migration = document.querySelector('.migration-state')?.textContent ?? ''
              initialStatusReady = /^#\\d+$/.test(revision) && migration.includes('Schema ready')
              if (initialStatusReady) break
              await new Promise((resolve) => {
                // Purpose: Let asynchronous initial IPC reads update React before checking the next frame.
                setTimeout(resolve, 250)
              })
            }
            if (!initialStatusReady) return false
            // Purpose: Verify a renderer setting write crosses IPC and updates the visible revision.
            const revisionText = document.querySelector('.revision-indicator strong')?.textContent?.trim() ?? ''
            const revisionBefore = Number(revisionText.slice(1))
            const autoMode = Array.from(document.querySelectorAll('.mode-option')).find((button) => {
              return button.querySelector('.mode-copy strong')?.textContent?.trim() === 'Auto'
            })
            if (!revisionText.startsWith('#') || !autoMode) return false
            autoMode.click()
            let revisionUpdated = false
            const revisionDeadline = Date.now() + 10_000
            while (!revisionUpdated && Date.now() < revisionDeadline) {
              const revision = document.querySelector('.revision-indicator strong')?.textContent?.trim() ?? ''
              revisionUpdated = revision.startsWith('#') && Number(revision.slice(1)) > revisionBefore
              if (revisionUpdated) break
              await new Promise((resolve) => {
                // Purpose: Allow the main-process config commit and renderer subscription to update the revision.
                setTimeout(resolve, 100)
              })
            }
            if (!revisionUpdated) return false
            const workbenches = [
              ['Operations room', '.projects-section'],
              ['Router Studio', '.router-connection', '.router-history-panel'],
              ['Agents and routes', '.tier-matrix'],
              ['Experience and efficiency', '.experience-library', '.efficiency-charts']
            ]
            for (const [label, selector, secondarySelector] of workbenches) {
              const button = Array.from(document.querySelectorAll('.workbench-nav .nav-item')).find((candidate) => {
                // Purpose: Find the requested navigation control by its visible workbench label.
                return candidate.textContent?.trim() === label
              })
              if (!button) return false
              button.click()
              await new Promise((resolve) => {
                // Purpose: Allow React to commit the selected workbench before checking its content.
                setTimeout(resolve, 75)
              })
              if (!document.querySelector(selector) || (secondarySelector && !document.querySelector(secondarySelector))) return false
            }
            return true
          })()
        `).then((uiReady: unknown) => {
          // Purpose: Mark success only after all four workbench surfaces render following IPC hydration.
          if (uiReady !== true) {
            reportSmokeProgress('renderer-ipc-timeout')
            if (smokeErrorFile) writeFileSync(smokeErrorFile, 'The initial configuration or migration IPC result did not render.')
            return
          }
          reportSmokeProgress('renderer-ipc-ready')
          writeFileSync(smokeReadyFile, 'ready')
        }).catch((error: unknown) => {
          // Purpose: Preserve an executeJavaScript failure in the launch smoke diagnostics.
          reportSmokeProgress('renderer-ipc-error')
          if (smokeErrorFile) writeFileSync(smokeErrorFile, error instanceof Error ? error.stack ?? error.message : String(error))
        })
      })
      window.once('ready-to-show', () => {
        // Purpose: Reveal the desktop window only after its first renderer frame is ready.
        reportSmokeProgress('window-ready-to-show')
        window.show()
      })

      window.webContents.setWindowOpenHandler(({ url }) => {
        // Purpose: Keep renderer-created navigation outside the application window.
        if (url.startsWith('https://')) void shell.openExternal(url)
        return { action: 'deny' }
      })

      const rendererUrl = process.env.ELECTRON_RENDERER_URL
      if (rendererUrl) void window.loadURL(rendererUrl)
      if (!rendererUrl) void window.loadFile(join(dirname(fileURLToPath(import.meta.url)), '../renderer/index.html'))
      return window
    }

    app.on('activate', () => {
      // Purpose: Reopen the main window when the macOS dock icon is activated.
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
    app.on('second-instance', () => {
      // Purpose: Focus the existing desktop window when another launch is attempted.
      const window = BrowserWindow.getAllWindows()[0]
      if (!window) return
      if (window.isMinimized()) window.restore()
      window.show()
      window.focus()
    })
    createWindow()
  } catch (error) {
    // Purpose: Close any initialized services before propagating a startup failure.
    await disposeServices()
    throw error
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.whenReady().then(startApplication).catch((error: unknown) => {
    // Purpose: Report startup failures and exit instead of leaving a partial desktop process.
    if (smokeErrorFile) writeFileSync(smokeErrorFile, error instanceof Error ? error.stack ?? error.message : String(error))
    console.error('Baton failed to start:', error)
    app.quit()
  })
}
