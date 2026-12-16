import { createRequire } from 'node:module'
import type { IPty } from 'node-pty'
import { bindAbortSignal, buildAgentArguments, type AgentAdapter, type AgentExit, type AgentLaunchOptions, type AgentRunHandle } from './agent-adapter'
import { createAgentStreamParser } from './agent-stream'
import { terminateProcessTree } from './process-control'

const ptyRequire = createRequire(import.meta.url)

export class PtyAgentAdapter implements AgentAdapter {
  async start(options: AgentLaunchOptions): Promise<AgentRunHandle> {
    // Purpose: Launch a CLI in a pseudo-terminal for interactive and terminal-only agents.
    const ptyModule = ptyRequire('node-pty-electron') as typeof import('node-pty')
    const terminal: IPty = ptyModule.spawn(options.agent.command, buildAgentArguments(options), {
      cwd: options.cwd,
      env: options.environment,
      cols: 120,
      rows: 32,
      name: 'xterm-256color'
    })
    const parser = createAgentStreamParser({
      onOutput: options.onOutput,
      onProtocolEvent: options.onProtocolEvent,
      secret: options.environment.BATON_ASSIGNMENT_TOKEN ?? ''
    })
    let exit: AgentExit | null = null
    const finished = new Promise<AgentExit>((resolve) => {
      // Purpose: Resolve the process result once node-pty reports the terminal exit.
      terminal.onExit((event) => {
        parser.flush('pty')
        exit = { exitCode: event.exitCode, signal: event.signal === undefined ? null : String(event.signal), error: null }
        resolve(exit)
      })
    })
    terminal.onData((data) => parser.push('pty', data))

    const handle: AgentRunHandle = {
      pid: terminal.pid,
      finished,
      write: (data) => {
        // Purpose: Send user input through the pseudo-terminal to the interactive agent.
        terminal.write(data.replace(/\r?\n/g, '\r'))
      },
      resize: (columns, rows) => {
        // Purpose: Match the pseudo-terminal dimensions to the attached terminal view.
        terminal.resize(columns, rows)
      },
      terminate: async () => {
        // Purpose: Stop the complete CLI process tree, including commands started by the agent.
        if (exit !== null) return
        await terminateProcessTree(terminal.pid, () => exit === null, finished, () => terminal.kill())
        await finished
      }
    }
    bindAbortSignal(options.signal, handle)
    return handle
  }
}
