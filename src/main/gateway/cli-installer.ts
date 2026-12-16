import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface AgentCliRuntime {
  directory: string
  entryPath: string
  dockerDirectory: string
}

export function installAgentCli(directory: string, appPath: string): AgentCliRuntime {
  // Purpose: Install the assignment callback CLI and platform launchers in the app data directory.
  const dockerDirectory = join(directory, 'container')
  const entryPath = join(directory, 'sa-cli.cjs')
  mkdirSync(dockerDirectory, { recursive: true })
  writeFileSync(entryPath, readFileSync(join(appPath, 'bin', 'sa-cli.cjs')), { mode: 0o700 })
  if (process.platform === 'win32') {
    writeFileSync(join(directory, 'sa-cli.cmd'), '@echo off\r\nset "ELECTRON_RUN_AS_NODE=1"\r\n"%BATON_ELECTRON_EXECUTABLE%" "%BATON_CLI_ENTRY%" %*\r\n', 'utf8')
  }
  if (process.platform !== 'win32') {
    const launcherPath = join(directory, 'sa-cli')
    writeFileSync(launcherPath, '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "$BATON_ELECTRON_EXECUTABLE" "$BATON_CLI_ENTRY" "$@"\n', { mode: 0o700 })
    chmodSync(launcherPath, 0o700)
  }
  const dockerLauncher = join(dockerDirectory, 'sa-cli')
  writeFileSync(dockerLauncher, '#!/bin/sh\nexec node /opt/baton/bin/sa-cli.cjs "$@"\n', { mode: 0o700 })
  chmodSync(dockerLauncher, 0o700)
  return { directory, entryPath, dockerDirectory }
}
