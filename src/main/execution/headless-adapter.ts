import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { bindAbortSignal, buildAgentArguments, type AgentAdapter, type AgentExit, type AgentLaunchOptions, type AgentRunHandle } from './agent-adapter'
import { createAgentStreamParser } from './agent-stream'
import { terminateProcessTree } from './process-control'

export class HeadlessAgentAdapter implements AgentAdapter {
  async start(options: AgentLaunchOptions): Promise<AgentRunHandle> {
    // Purpose: Launch a non-interactive CLI with streamed stdout, stderr and structured events.
    const child = spawn(options.agent.command, buildAgentArguments(options), {
      cwd: options.cwd,
      env: options.environment,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe']
    })
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')
    const parser = createAgentStreamParser({
      onOutput: options.onOutput,
      onProtocolEvent: options.onProtocolEvent,
      secret: options.environment.BATON_ASSIGNMENT_TOKEN ?? ''
    })
    let launchError: string | null = null
    const finished = new Promise<AgentExit>((resolve) => {
      // Purpose: Resolve the process result once Node reports the final close event.
      child.once('error', (error) => {
        launchError = error.message
      })
      child.once('close', (exitCode, signal) => {
        parser.push('stdout', stdoutDecoder.end())
        parser.push('stderr', stderrDecoder.end())
        parser.flush('stdout')
        parser.flush('stderr')
        resolve({ exitCode, signal, error: launchError })
      })
    })
    child.stdout?.on('data', (chunk: Buffer) => parser.push('stdout', stdoutDecoder.write(chunk)))
    child.stderr?.on('data', (chunk: Buffer) => parser.push('stderr', stderrDecoder.write(chunk)))

    const handle: AgentRunHandle = {
      pid: child.pid ?? null,
      finished,
      write: (data) => {
        // Purpose: Deliver approved terminal input to the CLI stdin stream.
        child.stdin?.write(data)
      },
      resize: () => {
        // Purpose: Keep the adapter contract stable when no pseudo-terminal exists.
      },
      terminate: async () => {
        // Purpose: Terminate the process tree and await the bounded shutdown result.
        if (child.pid === undefined) return
        await terminateProcessTree(
          child.pid,
          () => child.exitCode === null && child.signalCode === null,
          finished,
          () => child.kill('SIGTERM')
        )
        await finished
      }
    }
    bindAbortSignal(options.signal, handle)
    return handle
  }
}
