import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import type { AgentConfig } from '../../shared/config-schema'
import type { AgentProbeResult } from '../../shared/execution-contracts'

type DockerAgentConfig = Extract<AgentConfig, { sandboxMode: 'docker' }>

export async function probeAgent(agent: AgentConfig): Promise<AgentProbeResult> {
  // Purpose: Resolve a CLI executable and verify its version without invoking a shell.
  if (agent.sandboxMode === 'docker') return probeDockerAgent(agent)
  const commandPath = isAbsolute(agent.command) ? agent.command : await locateCommand(agent.command)
  if (commandPath === null) {
    return { agentId: agent.id, available: false, commandPath: null, version: null, message: 'Command was not found on PATH.' }
  }
  return probeVersion(agent, commandPath)
}

function probeDockerAgent(agent: DockerAgentConfig): Promise<AgentProbeResult> {
  // Purpose: Confirm the Docker daemon can inspect the configured image before assignment.
  return new Promise((resolve) => {
    const child = spawn('docker', ['image', 'inspect', agent.dockerImage], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    })
    let errorText = ''
    let settled = false
    const timeout = setTimeout(() => {
      child.kill()
      finish({
        agentId: agent.id,
        available: false,
        commandPath: null,
        version: null,
        message: 'Docker image check timed out.'
      })
    }, 10000)
    child.stderr?.on('data', (chunk: Buffer) => {
      // Purpose: Retain only concise diagnostics from the Docker image lookup.
      if (errorText.length < 2000) errorText += chunk.toString('utf8')
    })
    child.once('error', (error) => {
      finish({
        agentId: agent.id,
        available: false,
        commandPath: null,
        version: null,
        message: error.message.slice(0, 1000)
      })
    })
    child.once('close', (exitCode) => {
      finish({
        agentId: agent.id,
        available: exitCode === 0,
        commandPath: 'docker',
        version: null,
        message: exitCode === 0
          ? 'Docker image is available; the configured CLI must be installed inside it.'
          : (errorText.trim() || `Docker image check exited with code ${exitCode}.`).slice(0, 1000)
      })
    })

    function finish(result: AgentProbeResult): void {
      // Purpose: Settle the image check once and release its timeout.
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }
  })
}

function locateCommand(command: string): Promise<string | null> {
  // Purpose: Resolve a configured executable using the platform command locator.
  return new Promise((resolve) => {
    const locator = process.platform === 'win32' ? 'where.exe' : 'which'
    const child = spawn(locator, [command], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    let output = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      // Purpose: Keep only the first bounded path returned by the command locator.
      if (output.length < 4096) output += chunk.toString('utf8')
    })
    child.once('error', () => resolve(null))
    child.once('close', (exitCode) => resolve(exitCode === 0 ? output.split(/\r?\n/)[0] || null : null))
  })
}

function probeVersion(agent: AgentConfig, commandPath: string): Promise<AgentProbeResult> {
  // Purpose: Run a bounded non-interactive version check and return concise environment status.
  return new Promise((resolve) => {
    const child = spawn(commandPath, ['--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let settled = false
    const timeout = setTimeout(() => {
      child.kill()
      finish({ agentId: agent.id, available: false, commandPath, version: null, message: 'Version check timed out.' })
    }, 5000)
    child.stdout?.on('data', (chunk: Buffer) => {
      // Purpose: Capture a short version string without retaining arbitrary CLI output.
      if (output.length < 4096) output += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      // Purpose: Include concise diagnostics when a CLI reports its version on stderr.
      if (output.length < 4096) output += chunk.toString('utf8')
    })
    child.once('error', (error) => {
      finish({ agentId: agent.id, available: false, commandPath, version: null, message: error.message })
    })
    child.once('close', (exitCode) => {
      const version = output.trim().split(/\r?\n/)[0] ?? ''
      finish({
        agentId: agent.id,
        available: exitCode === 0,
        commandPath,
        version: exitCode === 0 && version ? version.slice(0, 300) : null,
        message: exitCode === 0 ? 'CLI is available.' : `Version check exited with code ${exitCode}.`
      })
    })

    function finish(result: AgentProbeResult): void {
      // Purpose: Settle the probe once and release its timeout regardless of child event order.
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(result)
    }
  })
}
