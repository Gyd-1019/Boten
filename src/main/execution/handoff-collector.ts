import { execFile } from 'node:child_process'
import type { AgentExit } from './agent-adapter'
import type { AgentResult, TaskHandoffPacket, VerificationStep } from '../../shared/execution-contracts'
import type { ProjectExecutionContext } from './assignment-store'

const VERIFICATION_TIMEOUT_MS = 10 * 60 * 1000
const VERIFICATION_OUTPUT_LIMIT = 8000

export interface HandoffCollectionInput {
  project: ProjectExecutionContext
  worktreePath: string | null
  agentExit: AgentExit
  agentResult: AgentResult | null
  startedAt: number
  skipVerification: boolean
}

export class HandoffCollector {
  async collect(input: HandoffCollectionInput): Promise<TaskHandoffPacket> {
    // Purpose: Collect a bounded Git diff and configured checks into a structured assignment handoff.
    const gitDiffStat = input.worktreePath
      ? await collectGitDiffStat(input.worktreePath)
      : 'Git diff stat not collected because no worktree was created.'
    const build = await runVerification(input.project.defaultBuildCommand, input.worktreePath, input.skipVerification)
    const test = await runVerification(input.project.defaultTestCommand, input.worktreePath, input.skipVerification)
    const unresolvedRisks = [...(input.agentResult?.unresolvedRisks ?? [])]
    if (input.agentExit.error) unresolvedRisks.push(input.agentExit.error.slice(0, 2000))
    if (input.agentExit.exitCode !== 0) unresolvedRisks.push(`Agent exited with code ${input.agentExit.exitCode ?? 'unknown'}.`)
    if (build.status === 'failed') unresolvedRisks.push('Configured build verification failed.')
    if (test.status === 'failed') unresolvedRisks.push('Configured test verification failed.')
    if (gitDiffStat.startsWith('Git diff stat failed:')) unresolvedRisks.push(gitDiffStat)
    return {
      summary: input.agentResult?.summary || defaultSummary(input.agentExit),
      discoveries: input.agentResult?.discoveries ?? [],
      unresolvedRisks: unresolvedRisks.slice(0, 50),
      gitDiffStat,
      verification: { build, test },
      metrics: {
        durationMs: Math.max(0, Date.now() - input.startedAt),
        exitCode: input.agentExit.exitCode,
        reportedCostUsd: input.agentResult?.costUsd ?? null
      }
    }
  }
}

function collectGitDiffStat(worktreePath: string): Promise<string> {
  // Purpose: Collect tracked diff statistics and file status, including newly created paths.
  return Promise.all([
    runGitSummaryCommand(worktreePath, ['diff', '--stat', 'HEAD']),
    runGitSummaryCommand(worktreePath, ['status', '--short', '--untracked-files=all'])
  ]).then(([diff, status]) => {
    if (diff.error) {
      return `Git diff stat failed: ${(diff.stderr.trim() || diff.error.message).slice(0, VERIFICATION_OUTPUT_LIMIT)}`
    }
    if (status.error) {
      return `Git diff stat failed: ${(status.stderr.trim() || status.error.message).slice(0, VERIFICATION_OUTPUT_LIMIT)}`
    }
    const diffStat = diff.stdout.trim() || 'No tracked changes.'
    const workingTree = status.stdout.trim() || 'Clean working tree.'
    return `${diffStat}\n\nWorking tree status:\n${workingTree}`.slice(-VERIFICATION_OUTPUT_LIMIT)
  })
}

function runGitSummaryCommand(
  worktreePath: string,
  args: string[]
): Promise<{ error: Error | null; stdout: string; stderr: string }> {
  // Purpose: Run one bounded Git summary command without retaining patch contents.
  return new Promise((resolve) => {
    execFile('git', args, {
      cwd: worktreePath,
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 128 * 1024,
      encoding: 'utf8'
    }, (error, stdout, stderr) => resolve({ error, stdout, stderr }))
  })
}

function runVerification(command: string | null, cwd: string | null, skipVerification: boolean): Promise<VerificationStep> {
  // Purpose: Run one configured project check with a time limit and bounded captured output.
  if (skipVerification) {
    return Promise.resolve({
      status: 'not-run',
      command: command?.trim() || null,
      exitCode: null,
      output: 'Verification skipped because the assignment was stopped.'
    })
  }
  if (!command?.trim()) {
    return Promise.resolve({ status: 'not-configured', command: null, exitCode: null, output: '' })
  }
  if (!cwd) return Promise.resolve({ status: 'not-run', command, exitCode: null, output: 'No worktree was created.' })
  const executable = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-lc', command]
  return new Promise((resolve) => {
    execFile(executable, args, {
      cwd,
      windowsHide: true,
      timeout: VERIFICATION_TIMEOUT_MS,
      maxBuffer: VERIFICATION_OUTPUT_LIMIT * 4,
      encoding: 'utf8'
    }, (error, stdout, stderr) => {
      const exitCode = error ? typeof error.code === 'number' ? error.code : null : 0
      const output = `${stdout}${stderr ? `\n${stderr}` : ''}`.trim().slice(-VERIFICATION_OUTPUT_LIMIT)
      resolve({
        status: error ? 'failed' : 'passed',
        command,
        exitCode,
        output: error?.killed ? `${output}\nVerification timed out.`.trim().slice(-VERIFICATION_OUTPUT_LIMIT) : output
      })
    })
  })
}

function defaultSummary(exit: AgentExit): string {
  // Purpose: Produce an honest concise summary when the agent supplied no structured result.
  if (exit.error) return `Agent could not start: ${exit.error.slice(0, 1000)}`
  if (exit.exitCode === 0) return 'Agent process completed; review the verification and diff summary.'
  return `Agent process exited with code ${exit.exitCode ?? 'unknown'}.`
}
