import type { AgentConfig, ReasoningEffort } from '../../shared/config-schema'
import type { ProtocolEvent } from './agent-stream'

export type OutputStream = 'stdout' | 'stderr' | 'pty'

export interface AgentLaunchOptions {
  assignmentId: string
  agent: AgentConfig
  cwd: string
  prompt: string
  modelId: string
  reasoningEffort: ReasoningEffort
  environment: Record<string, string>
  argumentOverride?: string[]
  callbackDirectory?: string
  signal: AbortSignal
  onOutput(stream: OutputStream, text: string): void
  onProtocolEvent(event: ProtocolEvent): void
}

export interface AgentExit {
  exitCode: number | null
  signal: string | null
  error: string | null
}

export interface AgentRunHandle {
  pid: number | null
  finished: Promise<AgentExit>
  write(data: string): void
  resize(columns: number, rows: number): void
  terminate(): Promise<void>
}

export interface AgentAdapter {
  start(options: AgentLaunchOptions): Promise<AgentRunHandle>
}

export function buildAgentArguments(options: AgentLaunchOptions): string[] {
  // Purpose: Expand configured argument tokens without invoking a command shell.
  if (options.argumentOverride) return options.argumentOverride
  const values: Record<string, string> = {
    prompt: options.prompt,
    cwd: options.cwd,
    model: options.modelId,
    reasoningEffort: options.reasoningEffort
  }
  const argumentsList = options.agent.argsTemplate.map((argument) => {
    // Purpose: Replace only named template values while preserving argv boundaries.
    return argument.replace(/\{([a-zA-Z]+)\}/g, (placeholder, key: string) => values[key] ?? placeholder)
  })
  if (!options.agent.argsTemplate.some((argument) => argument.includes('{prompt}'))) argumentsList.push(options.prompt)
  if (options.agent.modelFlag) argumentsList.push(options.agent.modelFlag, options.modelId)
  if (options.agent.reasoningFlag) argumentsList.push(options.agent.reasoningFlag, options.reasoningEffort)
  return argumentsList
}

export function bindAbortSignal(signal: AbortSignal, handle: AgentRunHandle): void {
  // Purpose: Route assignment cancellation through the adapter's process-tree termination path.
  const terminate = (): void => {
    // Purpose: Stop the managed process and log only an actionable termination failure.
    void handle.terminate().catch((error: unknown) => {
      console.error('Baton could not terminate an agent process tree:', error)
    })
  }
  signal.addEventListener('abort', terminate, { once: true })
  if (signal.aborted) terminate()
}
