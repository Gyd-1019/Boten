import type { AgentConfig } from '../../shared/config-schema'
import type { AgentPreset } from '../../shared/execution-contracts'

function createPreset(
  id: string,
  name: string,
  description: string,
  command: string,
  argsTemplate: string[],
  modelFlag?: string,
  reasoningFlag?: string
): AgentPreset {
  // Purpose: Build an explicitly disabled, worktree-scoped CLI preset with bounded runtime.
  const agent: AgentConfig = {
    id,
    name,
    enabled: false,
    mode: 'headless',
    command,
    argsTemplate,
    ...(modelFlag ? { modelFlag } : {}),
    ...(reasoningFlag ? { reasoningFlag } : {}),
    capabilities: ['code', 'test', 'git'],
    maxConcurrency: 1,
    timeoutMs: 60 * 60 * 1000,
    cooldownMs: 3000,
    sandboxMode: 'worktree'
  }
  return { id, name, description, agent }
}

export const AGENT_PRESETS: AgentPreset[] = [
  createPreset('claude-code', 'Claude Code', 'Anthropic Claude Code CLI', 'claude', ['--print', '--output-format', 'stream-json', '--verbose', '{prompt}'], '--model', '--effort'),
  createPreset('codex-cli', 'Codex CLI', 'OpenAI Codex CLI in exec mode', 'codex', ['exec', '--json', '{prompt}'], '--model', '--reasoning'),
  createPreset('opencode', 'OpenCode', 'OpenCode CLI with JSON event output', 'opencode', ['run', '--format', 'json', '{prompt}'], '--model'),
  createPreset('aider', 'Aider', 'Aider command-line coding assistant', 'aider', ['--message', '{prompt}'], '--model'),
  createPreset('gemini-cli', 'Gemini CLI', 'Google Gemini CLI with stream output', 'gemini', ['--prompt', '{prompt}', '--output-format', 'stream-json'], '--model')
]

export function listAgentPresets(): AgentPreset[] {
  // Purpose: Return a detached preset catalog so callers cannot mutate shared templates.
  return structuredClone(AGENT_PRESETS)
}
