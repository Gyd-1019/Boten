import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type Database from 'better-sqlite3-electron'
import type { AgentConfig, ConfigUpdate } from '../../shared/config-schema'
import type {
  AgentProbeResult,
  AgentResult,
  AssignmentDiffResult,
  AssignmentDiffReview,
  CreateExecutionInput,
  ExecutionEvent,
  ExecutionRecord,
  PlannedSubtask
} from '../../shared/execution-contracts'
import type { ConfigStore } from '../config/config-store'
import type { CredentialVault } from '../security/credential-vault'
import { readProjectExecutionContext } from './assignment-store'
import {
  adjustPendingSubtasks,
  appendExecutionProgress,
  completeTicketIfReady,
  createAssignmentForSubtask,
  createExecution,
  hasNewerAssignment,
  listPendingSubtasks,
  listExecutions,
  readAssignmentReviewContext,
  readExecution,
  readExecutionLaunchProfile,
  readRetryContext,
  recoverInterruptedExecutions,
  saveExternalSessionId,
  saveTaskHandoff,
  updateExecutionStatus
} from './assignment-store'
import { createPendingPlaybook, listApprovedPlaybookRules } from './playbook-store'
import { recordRouterHistory } from './router-history-store'
import { createRouterDriver } from '../router/router-driver'
import { matchFastPath, nextEscalationTier, requiresTierApproval, resolveRetryRoute, selectRouteCandidate } from './routing-policy'
import { HeadlessAgentAdapter } from './headless-adapter'
import { HandoffCollector } from './handoff-collector'
import { probeAgent } from './agent-registry'
import { listAgentPresets } from './agent-presets'
import { PtyAgentAdapter } from './pty-adapter'
import type { AgentExit, AgentLaunchOptions, OutputStream } from './agent-adapter'
import type { AgentCliRuntime } from '../gateway/cli-installer'
import type { AssignmentTokenStore } from '../gateway/assignment-token-store'
import type { CallbackHandlers } from '../gateway/callback-server'
import { CallbackSpool } from '../gateway/callback-spool'
import { AssignmentWatchdog, type WatchdogReason } from './watchdog'
import { WorktreeManager } from '../git/worktree-manager'
import { DockerAgentAdapter } from './docker-adapter'

interface PendingAsk {
  resolve(answer: string): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

interface AssignmentRuntime {
  record: ExecutionRecord
  agent: AgentConfig
  project: ReturnType<typeof readProjectExecutionContext>
  startedAt: number
  controller: AbortController
  handle: import('./agent-adapter').AgentRunHandle | null
  token: string | null
  callbackSpool: CallbackSpool | null
  agentResult: AgentResult | null
  finalStatus: 'completed' | 'failed' | 'cancelled' | 'blocked' | null
  stopReason: string | null
  skipVerification: boolean
  lastProgressAt: number
  pendingAsks: Map<string, PendingAsk>
  pendingOutput: Map<OutputStream, string>
  outputTimer: NodeJS.Timeout | null
  done: Promise<void> | null
}

export class ExecutionService implements CallbackHandlers {
  private readonly runtimes = new Map<string, AssignmentRuntime>()
  private readonly approvedQueue = new Set<string>()
  private readonly listeners = new Set<(event: ExecutionEvent) => void>()
  private readonly watchdog = new AssignmentWatchdog()
  private readonly worktrees = new WorktreeManager()
  private readonly handoffCollector = new HandoffCollector()
  private readonly headlessAdapter = new HeadlessAgentAdapter()
  private readonly ptyAdapter = new PtyAgentAdapter()
  private readonly dockerAdapter: DockerAgentAdapter
  private gatewayUrl = ''
  private closing = false

  constructor(
    private readonly db: Database.Database,
    private readonly configStore: ConfigStore,
    private readonly tokens: AssignmentTokenStore,
    private readonly cliRuntime: AgentCliRuntime,
    private readonly credentialVault: CredentialVault
  ) {
    // Purpose: Bind persistent execution state to the main-process config and runtime services.
    this.dockerAdapter = new DockerAgentAdapter(cliRuntime.entryPath, join(cliRuntime.dockerDirectory, 'sa-cli'))
    recoverInterruptedExecutions(db)
  }

  setGatewayUrl(gatewayUrl: string): void {
    // Purpose: Set the loopback address injected into newly launched assignments.
    this.gatewayUrl = gatewayUrl
  }

  getAgentPresets(): ReturnType<typeof listAgentPresets> {
    // Purpose: Return built-in CLI templates for the renderer's agent setup controls.
    return listAgentPresets()
  }

  saveAgent(agent: AgentConfig): ReturnType<ConfigStore['update']> {
    // Purpose: Persist one schema-validated CLI configuration through hot config revisions.
    const update: ConfigUpdate = { operation: 'upsert-agent', agent }
    return this.configStore.update(update)
  }

  removeAgent(agentId: string): ReturnType<ConfigStore['update']> {
    // Purpose: Remove a CLI profile without altering snapshots on queued assignments.
    return this.configStore.update({ operation: 'remove-agent', agentId })
  }

  probe(agent: AgentConfig): Promise<AgentProbeResult> {
    // Purpose: Check one CLI profile using its configured executable and a bounded version probe.
    return probeAgent(agent)
  }

  async start(input: CreateExecutionInput): Promise<ExecutionRecord> {
    // Purpose: Route a task, persist its plan, and enforce project and tier approval policy.
    const config = this.configStore.get()
    const project = readProjectExecutionContext(this.db, input.projectId)
    if (project.authorizationMode === 'off') throw new Error('This project is in planning-only mode.')
    const approvedRules = listApprovedPlaybookRules(this.db, input.projectId)
    const plan = input.routingMode === 'manual'
      ? { kind: 'manual' as const, summary: input.instructions, subtasks: [{ title: input.title, instructions: input.instructions, tier: input.tier }] }
      : await this.planTask(config, input.title, input.instructions, approvedRules)
    const plannedSubtasks = plan.subtasks.map((subtask) => ({
      ...subtask,
      instructions: injectApprovedRules(subtask.instructions, approvedRules)
    }))
    if (input.routingMode === 'automatic') {
      for (const subtask of plannedSubtasks) selectRouteCandidate(config, subtask.tier)
    }
    const firstTask = plannedSubtasks[0]!
    const candidate = input.routingMode === 'manual'
      ? {
          agentId: input.agentId,
          model: input.modelId,
          reasoningEffort: input.reasoningEffort
        }
      : selectRouteCandidate(config, firstTask.tier)
    const agent = config.agents.find((profile) => profile.id === candidate.agentId && profile.enabled)
    if (!agent) throw new Error('Configure and enable the selected route candidate before creating an assignment.')
    const route = { ...candidate, tier: firstTask.tier }
    const record = createExecution(this.db, {
      projectId: input.projectId,
      title: input.title,
      instructions: input.instructions,
      planSummary: plan.summary,
      plannedSubtasks,
      route,
      agent,
      configRevision: config.revision
    })
    if (plan.kind !== 'manual') {
      recordRouterHistory(this.db, {
        projectId: input.projectId,
        ticketId: record.ticketId,
        assignmentId: record.assignmentId,
        kind: plan.kind,
        outcome: 'applied',
        summary: plan.summary,
        subtasks: plannedSubtasks.map((subtask) => ({ title: subtask.title, tier: subtask.tier, changed: false })),
        playbookSuggested: false
      })
    }
    if (project.authorizationMode === 'auto' && !requiresTierApproval(config, route.tier)) {
      this.approvedQueue.add(record.assignmentId)
      this.emitState(record, 'Queued for an execution slot.')
      this.drainQueue()
      return readExecution(this.db, record.assignmentId)
    }
    this.emitState(record, 'Waiting for human approval before agent execution.')
    return record
  }

  private async planTask(config: ReturnType<ConfigStore['get']>, title: string, instructions: string, approvedRules: string[]): Promise<{
    kind: 'triage' | 'fast-path'
    summary: string
    subtasks: PlannedSubtask[]
  }> {
    // Purpose: Use a configured fast path or invoke the selected Router driver for task decomposition.
    const fastTier = matchFastPath(config, `${title}\n${instructions}`)
    if (fastTier) return { kind: 'fast-path', summary: 'Matched an enabled Fast-Path rule.', subtasks: [{ title, instructions, tier: fastTier }] }
    return { kind: 'triage', ...await createRouterDriver(config, this.credentialVault).triage({ title, instructions, approvedRules }) }
  }

  private async reviewHandoff(runtime: AssignmentRuntime, packet: import('../../shared/execution-contracts').TaskHandoffPacket): Promise<void> {
    // Purpose: Re-evaluate only pending tasks and collect a proposed rule after durable handoff storage.
    if (this.closing || runtime.record.status === 'cancelled') return
    const config = this.configStore.get()
    const context = readRetryContext(this.db, runtime.record.assignmentId)
    const pending = listPendingSubtasks(this.db, context.ticketId, context.sequence)
    try {
      const review = await createRouterDriver(config, this.credentialVault).review({
        title: runtime.record.title,
        instructions: runtime.record.instructions,
        handoff: packet,
        pendingSubtasks: pending.map((subtask) => ({
          title: subtask.title,
          instructions: subtask.instructions,
          tier: subtask.tier
        }))
      })
      for (const subtask of review.pendingSubtasks) selectRouteCandidate(config, subtask.tier)
      adjustPendingSubtasks(this.db, context.ticketId, context.sequence, review.pendingSubtasks)
      if (review.playbookRule) {
        const rule = createPendingPlaybook(this.db, {
          projectId: runtime.record.projectId,
          sourceTicketId: runtime.record.ticketId,
          ruleContent: review.playbookRule
        })
        this.publish({ type: 'playbook', rule })
      }
      const changedSubtasks = review.pendingSubtasks.map((subtask, index) => ({
        title: subtask.title,
        tier: subtask.tier,
        changed: pending[index]?.title !== subtask.title || pending[index]?.instructions !== subtask.instructions ||
          pending[index]?.tier !== subtask.tier
      }))
      const changedCount = changedSubtasks.filter((subtask) => subtask.changed).length
      recordRouterHistory(this.db, {
        projectId: runtime.record.projectId,
        ticketId: runtime.record.ticketId,
        assignmentId: runtime.record.assignmentId,
        kind: 'handoff-review',
        outcome: 'applied',
        summary: `Adjusted ${changedCount} of ${pending.length} queued subtasks; ${review.playbookRule
          ? 'an experience rule was suggested.'
          : 'no experience rule was suggested.'}`,
        subtasks: changedSubtasks,
        playbookSuggested: review.playbookRule !== null
      })
    } catch (error) {
      // Purpose: Preserve the persisted plan and handoff if the optional Router review is unavailable.
      console.error('Baton Router handoff review failed; pending tasks remain unchanged:', error)
    }

    if (runtime.record.status === 'failed') {
      this.scheduleRetry(runtime, config)
      return
    }
    if (runtime.record.status !== 'completed') return
    const nextTask = listPendingSubtasks(this.db, context.ticketId, 0)[0]
    if (!nextTask) {
      completeTicketIfReady(this.db, context.ticketId)
      return
    }
    const candidate = selectRouteCandidate(config, nextTask.tier)
    const agent = config.agents.find((profile) => profile.id === candidate.agentId && profile.enabled)
    if (!agent) throw new Error('The selected route candidate is not enabled.')
    const record = createAssignmentForSubtask(
      this.db,
      nextTask.id,
      { ...candidate, tier: nextTask.tier },
      agent,
      config.revision,
      0
    )
    this.enqueueByApproval(record, runtime.project, config)
  }

  private scheduleRetry(runtime: AssignmentRuntime, config: ReturnType<ConfigStore['get']>): void {
    // Purpose: Retry within the configured tier threshold, then escalate one tier up to bounded limits.
    if (this.closing) return
    const retry = readRetryContext(this.db, runtime.record.assignmentId)
    const next = resolveRetryRoute({ ...retry, ...config.routing.escalationPolicy })
    if (!next) {
      this.emitState(runtime.record, retry.tier === 'T4'
        ? 'Tier T4 failed; no higher route is available and the worktree is preserved.'
        : 'Retry limit reached; the failed worktree is preserved for review.')
      return
    }
    try {
      const candidate = selectRouteCandidate(config, next.tier)
      const agent = config.agents.find((profile) => profile.id === candidate.agentId && profile.enabled)
      if (!agent) throw new Error(`No enabled Agent is configured for ${next.tier}.`)
      const record = createAssignmentForSubtask(
        this.db,
        retry.subtaskId,
        { ...candidate, tier: next.tier },
        agent,
        config.revision,
        next.escalationLevel
      )
      this.enqueueByApproval(record, runtime.project, config)
    } catch (error) {
      // Purpose: Keep the failed attempt reviewable when no usable escalation candidate exists.
      this.emitState(runtime.record, `Retry not scheduled: ${errorMessage(error)}`)
    }
  }

  private enqueueByApproval(
    record: ExecutionRecord,
    project: ReturnType<typeof readProjectExecutionContext>,
    config: ReturnType<ConfigStore['get']>
  ): void {
    // Purpose: Start policy-approved follow-up assignments and expose all others for human approval.
    if (project.authorizationMode === 'auto' && record.tier && !requiresTierApproval(config, record.tier)) {
      this.approvedQueue.add(record.assignmentId)
      this.emitState(record, `Approved route ${record.tier}; queued for an execution slot.`)
      this.drainQueue()
      return
    }
    this.emitState(record, `Route ${record.tier ?? 'unknown'} requires human approval.`)
  }

  approve(assignmentId: string): ExecutionRecord {
    // Purpose: Approve one observe-mode assignment and enqueue it within configured concurrency.
    const record = readExecution(this.db, assignmentId)
    if (record.status !== 'queued') throw new Error('Only queued assignments can be approved.')
    const project = readProjectExecutionContext(this.db, record.projectId)
    if (project.authorizationMode === 'off') throw new Error('This project is in planning-only mode.')
    this.approvedQueue.add(assignmentId)
    this.emitState(record, 'Approved; waiting for an execution slot.')
    this.drainQueue()
    return readExecution(this.db, assignmentId)
  }

  list(limit: number): ExecutionRecord[] {
    // Purpose: Read recent persisted assignments for reconnecting the renderer.
    return listExecutions(this.db, limit)
  }

  escalateToNextTier(assignmentId: string): ExecutionRecord {
    // Purpose: Create one operator-requested next-tier attempt within configured escalation limits.
    const previous = readExecution(this.db, assignmentId)
    if (previous.status !== 'failed' && previous.status !== 'blocked') {
      throw new Error('Only failed or blocked assignments can be escalated manually.')
    }
    if (hasNewerAssignment(this.db, assignmentId)) throw new Error('A newer attempt already exists for this task.')
    const config = this.configStore.get()
    const retry = readRetryContext(this.db, assignmentId)
    if (retry.escalationLevel >= config.routing.escalationPolicy.maxEscalations) {
      throw new Error('The configured escalation limit has been reached.')
    }
    const tier = nextEscalationTier(retry.tier)
    if (!tier) throw new Error('Tier T4 is the highest available route.')
    const candidate = selectRouteCandidate(config, tier)
    const agent = config.agents.find((profile) => profile.id === candidate.agentId && profile.enabled)
    if (!agent) throw new Error(`No enabled Agent is configured for ${tier}.`)
    const record = createAssignmentForSubtask(
      this.db,
      retry.subtaskId,
      { ...candidate, tier },
      agent,
      config.revision,
      retry.escalationLevel + 1
    )
    this.enqueueByApproval(record, readProjectExecutionContext(this.db, record.projectId), config)
    return readExecution(this.db, record.assignmentId)
  }

  async reviewDiff(assignmentId: string): Promise<AssignmentDiffReview> {
    // Purpose: Return a persisted assignment's diff from its database-bound project worktree.
    const { assignment, project } = readAssignmentReviewContext(this.db, assignmentId)
    if (assignment.status === 'queued' || assignment.status === 'starting' || assignment.status === 'running') {
      throw new Error('Wait until the assignment stops before reviewing its diff.')
    }
    if (!assignment.worktreePath) throw new Error('This assignment has no managed worktree to review.')
    return this.worktrees.review(assignmentId, project.repoPath, assignment.worktreePath, assignment.ticketId)
  }

  async applyDiff(assignmentId: string): Promise<AssignmentDiffResult> {
    // Purpose: Apply only a finished assignment's current reviewed patch after a fresh Git preflight.
    const { assignment, project } = readAssignmentReviewContext(this.db, assignmentId)
    if (assignment.status === 'queued' || assignment.status === 'starting' || assignment.status === 'running') {
      throw new Error('Wait until the assignment stops before applying its diff.')
    }
    if (!assignment.worktreePath) throw new Error('This assignment has no managed worktree to apply.')
    const appliedFiles = await this.worktrees.apply(project.repoPath, assignment.worktreePath, assignment.ticketId)
    return { assignmentId, appliedFiles }
  }

  onEvent(listener: (event: ExecutionEvent) => void): () => void {
    // Purpose: Subscribe to live assignment events and return a precise cleanup function.
    this.listeners.add(listener)
    return () => {
      // Purpose: Remove only the listener registered by this renderer subscription.
      this.listeners.delete(listener)
    }
  }

  async cancel(assignmentId: string): Promise<ExecutionRecord> {
    // Purpose: Cancel a queued assignment or abort a running process tree and collect its handoff.
    const runtime = this.runtimes.get(assignmentId)
    if (!runtime) {
      const record = readExecution(this.db, assignmentId)
      if (record.status !== 'queued') throw new Error('Assignment is not running.')
      this.approvedQueue.delete(assignmentId)
      const cancelled = updateExecutionStatus(this.db, assignmentId, 'cancelled', null, 'Cancelled before execution.')
      this.emitState(cancelled, 'Cancelled before execution.')
      return cancelled
    }
    runtime.finalStatus = 'cancelled'
    runtime.stopReason = 'Cancelled by the user.'
    runtime.skipVerification = true
    this.setStatus(runtime, 'blocked', 'Stopping the agent process tree.')
    this.rejectPendingAsks(runtime, runtime.stopReason)
    runtime.controller.abort()
    await runtime.done
    return readExecution(this.db, assignmentId)
  }

  async writeInput(assignmentId: string, data: string): Promise<void> {
    // Purpose: Send bounded user input to the active headless stdin or pseudo-terminal.
    const runtime = this.requireRuntime(assignmentId)
    if (!runtime.handle) throw new Error('Agent process is still starting.')
    runtime.handle.write(data)
  }

  async resizeTerminal(assignmentId: string, columns: number, rows: number): Promise<void> {
    // Purpose: Resize the active pseudo-terminal without exposing process handles to the renderer.
    const runtime = this.requireRuntime(assignmentId)
    if (!runtime.handle) throw new Error('Agent process is still starting.')
    runtime.handle.resize(columns, rows)
  }

  replyToAsk(assignmentId: string, askId: string, answer: string): void {
    // Purpose: Resolve exactly one pending CLI question and resume inactivity monitoring.
    const runtime = this.requireRuntime(assignmentId)
    const pending = runtime.pendingAsks.get(askId)
    if (!pending) throw new Error('This assignment is not waiting for that response.')
    clearTimeout(pending.timer)
    runtime.pendingAsks.delete(askId)
    this.watchdog.setWaitingForReply(assignmentId, runtime.pendingAsks.size > 0)
    pending.resolve(answer)
  }

  progress(assignmentId: string, input: { milestone: string; percent: number | null; message: string }): void {
    // Purpose: Persist and publish bounded assignment progress without waking a Router.
    const runtime = this.requireRuntime(assignmentId)
    this.watchdog.touch(assignmentId)
    const now = Date.now()
    if (now - runtime.lastProgressAt < 1000) return
    runtime.lastProgressAt = now
    const createdAt = appendExecutionProgress(this.db, assignmentId, input.milestone, input.percent, input.message)
    this.publish({ type: 'progress', assignmentId, ...input, createdAt })
  }

  ask(assignmentId: string, question: string): Promise<string> {
    // Purpose: Forward one assignment question to the renderer and await a bounded human reply.
    const runtime = this.requireRuntime(assignmentId)
    const askId = randomUUID()
    this.watchdog.setWaitingForReply(assignmentId, true)
    this.publish({ type: 'ask', assignmentId, askId, question })
    return new Promise((resolve, reject) => {
      // Purpose: Keep the question pending for at most five minutes and release its timer on reply.
      const timer = setTimeout(() => {
        runtime.pendingAsks.delete(askId)
        this.watchdog.setWaitingForReply(assignmentId, runtime.pendingAsks.size > 0)
        reject(new Error('No response was received within five minutes.'))
      }, 5 * 60 * 1000)
      runtime.pendingAsks.set(askId, { resolve, reject, timer })
    })
  }

  result(assignmentId: string, input: AgentResult): void {
    // Purpose: Accept structured agent findings and only explicitly reported costs.
    const runtime = this.requireRuntime(assignmentId)
    this.watchdog.touch(assignmentId)
    runtime.agentResult = input
    if (input.sessionId) saveExternalSessionId(this.db, assignmentId, input.sessionId)
  }

  escalate(assignmentId: string, reason: string): void {
    // Purpose: Stop an assignment on explicit escalation and preserve the reason for handoff.
    const runtime = this.requireRuntime(assignmentId)
    runtime.stopReason = reason
    runtime.finalStatus = 'blocked'
    runtime.agentResult = {
      summary: runtime.agentResult?.summary ?? 'Agent requested escalation.',
      discoveries: runtime.agentResult?.discoveries ?? [],
      unresolvedRisks: [...(runtime.agentResult?.unresolvedRisks ?? []), reason].slice(0, 50),
      costUsd: runtime.agentResult?.costUsd ?? null,
      sessionId: runtime.agentResult?.sessionId ?? null
    }
    this.setStatus(runtime, 'blocked', reason)
    runtime.controller.abort()
  }

  async close(): Promise<void> {
    // Purpose: Stop active assignment trees and persist shutdown handoffs before database closure.
    this.closing = true
    this.approvedQueue.clear()
    const runtimes = [...this.runtimes.values()]
    for (const runtime of runtimes) {
      // Purpose: Mark each active run for a bounded shutdown and skip long project checks.
      runtime.finalStatus = 'cancelled'
      runtime.stopReason = 'Application is shutting down.'
      runtime.skipVerification = true
      this.rejectPendingAsks(runtime, runtime.stopReason)
      runtime.controller.abort()
    }
    await Promise.all(runtimes.map((runtime) => runtime.done))
    this.watchdog.close()
    this.tokens.clear()
    this.listeners.clear()
  }

  private drainQueue(): void {
    // Purpose: Start approved assignments while honoring global and per-agent concurrency limits.
    if (this.closing) return
    while (true) {
      const queuedIds = [...this.approvedQueue]
      const config = this.configStore.get()
      const assignmentId = queuedIds.find((id) => {
        // Purpose: Select the first approved assignment with an available execution slot.
        const profile = readExecutionLaunchProfile(this.db, id)
        return this.hasCapacity(profile.agent, config.governance.maxParallelAssignments)
      })
      if (!assignmentId) return
      this.approvedQueue.delete(assignmentId)
      const record = readExecution(this.db, assignmentId)
      const profile = readExecutionLaunchProfile(this.db, assignmentId)
      const runtime: AssignmentRuntime = {
        record,
        agent: profile.agent,
        project: readProjectExecutionContext(this.db, record.projectId),
        startedAt: Date.now(),
        controller: new AbortController(),
        handle: null,
        token: null,
        callbackSpool: null,
        agentResult: null,
        finalStatus: null,
        stopReason: null,
        skipVerification: false,
        lastProgressAt: 0,
        pendingAsks: new Map(),
        pendingOutput: new Map(),
        outputTimer: null,
        done: null
      }
      this.runtimes.set(assignmentId, runtime)
      runtime.done = this.runAssignment(runtime)
      void runtime.done.catch((error: unknown) => {
        // Purpose: Report a persistence failure without leaving an unhandled service promise.
        console.error('Baton assignment finalization failed:', error)
      })
    }
  }

  private hasCapacity(agent: AgentConfig, maxParallelAssignments: number): boolean {
    // Purpose: Enforce global assignment concurrency and each agent's own parallel limit.
    if (this.runtimes.size >= maxParallelAssignments) return false
    const agentRuns = [...this.runtimes.values()].filter((runtime) => runtime.agent.id === agent.id).length
    return agentRuns < agent.maxConcurrency
  }

  private async runAssignment(runtime: AssignmentRuntime): Promise<void> {
    // Purpose: Create the worktree, execute the selected adapter and persist one final handoff.
    let agentExit: AgentExit = { exitCode: null, signal: null, error: null }
    try {
      agentExit = await this.executeChild(runtime)
    } catch (error) {
      agentExit = { exitCode: null, signal: null, error: errorMessage(error) }
    }
    try {
      await this.finishAssignment(runtime, agentExit)
    } finally {
      this.watchdog.stop(runtime.record.assignmentId)
      try {
        await runtime.callbackSpool?.close()
      } catch (error) {
        console.error('Baton could not remove an assignment callback directory:', error)
      }
      this.tokens.revoke(runtime.record.assignmentId)
      this.rejectPendingAsks(runtime, 'Assignment has finished.')
      this.flushOutput(runtime)
      this.runtimes.delete(runtime.record.assignmentId)
      this.drainQueue()
    }
  }

  private async executeChild(runtime: AssignmentRuntime): Promise<AgentExit> {
    // Purpose: Start one CLI only inside its ticket worktree and bind its callback capabilities.
    const assignmentId = runtime.record.assignmentId
    this.setStatus(runtime, 'starting', 'Preparing isolated Git worktree.')
    const worktree = await this.worktrees.create(runtime.project.repoPath, runtime.record.ticketId)
    runtime.record = updateExecutionStatus(this.db, assignmentId, 'starting', worktree.path, 'Worktree created.')
    this.emitState(runtime.record, 'Worktree created; preparing the agent process.')
    if (runtime.controller.signal.aborted) return { exitCode: null, signal: 'SIGTERM', error: runtime.stopReason }
    const dockerMode = runtime.agent.sandboxMode === 'docker'
    if (!dockerMode && !this.gatewayUrl) throw new Error('Callback gateway is not ready.')
    const callbackSpool = dockerMode ? await CallbackSpool.create(assignmentId, this) : null
    callbackSpool?.start()
    runtime.callbackSpool = callbackSpool
    const token = dockerMode ? null : this.tokens.issue(
      assignmentId,
      Math.min(runtime.agent.timeoutMs + 60000, 24 * 60 * 60 * 1000)
    )
    runtime.token = token
    const options: AgentLaunchOptions = {
      assignmentId,
      agent: runtime.agent,
      cwd: worktree.path,
      prompt: runtime.record.instructions,
      modelId: runtime.record.modelId ?? 'default',
      reasoningEffort: runtime.record.reasoningEffort ?? 'medium',
      environment: this.agentEnvironment(runtime, worktree.path, token, callbackSpool?.directory ?? null),
      ...(callbackSpool ? { callbackDirectory: callbackSpool.directory } : {}),
      signal: runtime.controller.signal,
      onOutput: (stream, text) => this.handleOutput(runtime, stream, text),
      onProtocolEvent: (event) => this.handleProtocolEvent(runtime, event)
    }
    const adapter = dockerMode
      ? this.dockerAdapter
      : runtime.agent.mode === 'pty' ? this.ptyAdapter : this.headlessAdapter
    runtime.handle = await adapter.start(options)
    this.watchdog.start(assignmentId, runtime.agent.timeoutMs, 10 * 60 * 1000, (reason) => {
      // Purpose: Turn an execution deadline into a blocked state and terminate all descendants.
      this.handleWatchdogTimeout(runtime, reason)
    })
    this.setStatus(runtime, 'running', `Agent started with PID ${runtime.handle.pid ?? 'unknown'}.`)
    if (runtime.controller.signal.aborted) await runtime.handle.terminate()
    return runtime.handle.finished
  }

  private async finishAssignment(runtime: AssignmentRuntime, agentExit: AgentExit): Promise<void> {
    // Purpose: Collect objective evidence, persist the structured handoff and publish final state.
    this.watchdog.stop(runtime.record.assignmentId)
    this.flushOutput(runtime)
    const packet = await this.handoffCollector.collect({
      project: runtime.project,
      worktreePath: runtime.record.worktreePath,
      agentExit,
      agentResult: runtime.agentResult,
      startedAt: runtime.startedAt,
      skipVerification: runtime.skipVerification
    })
    if (runtime.stopReason) packet.unresolvedRisks = [...packet.unresolvedRisks, runtime.stopReason].slice(0, 50)
    const finalStatus = runtime.finalStatus ?? (agentExit.exitCode === 0 && agentExit.error === null ? 'completed' : 'failed')
    runtime.record = saveTaskHandoff(this.db, runtime.record.assignmentId, packet, finalStatus)
    this.publish({ type: 'handoff', assignmentId: runtime.record.assignmentId, packet })
    this.emitState(runtime.record, `Assignment ${finalStatus}; handoff packet saved.`)
    await this.reviewHandoff(runtime, packet)
  }

  private agentEnvironment(
    runtime: AssignmentRuntime,
    worktreePath: string,
    token: string | null,
    callbackDirectory: string | null
  ): Record<string, string> {
    // Purpose: Add assignment-scoped callback context and the installed sa-cli to the child environment.
    const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => {
      // Purpose: Keep only string-valued environment entries accepted by Node child processes.
      return typeof entry[1] === 'string'
    }))
    const electronRunAsNodeKey = Object.keys(environment).find((key) => key.toLowerCase() === 'electron_run_as_node')
    if (electronRunAsNodeKey) delete environment[electronRunAsNodeKey]
    const pathKey = Object.keys(environment).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    environment[pathKey] = `${this.cliRuntime.directory}${process.platform === 'win32' ? ';' : ':'}${environment[pathKey] ?? ''}`
    Object.assign(environment, {
      BATON_GATEWAY_URL: this.gatewayUrl,
      BATON_ASSIGNMENT_ID: runtime.record.assignmentId,
      ...(token ? { BATON_ASSIGNMENT_TOKEN: token } : {}),
      ...(callbackDirectory ? { BATON_CALLBACK_DIR: callbackDirectory } : {}),
      BATON_PROJECT_ID: runtime.record.projectId,
      BATON_WORKTREE_PATH: worktreePath,
      BATON_AGENT_ID: runtime.agent.id,
      BATON_MODEL: runtime.record.modelId ?? 'default',
      BATON_REASONING_EFFORT: runtime.record.reasoningEffort ?? 'medium',
      BATON_ELECTRON_EXECUTABLE: process.execPath,
      BATON_CLI_ENTRY: this.cliRuntime.entryPath
    })
    return environment
  }

  private handleOutput(runtime: AssignmentRuntime, stream: OutputStream, text: string): void {
    // Purpose: Throttle terminal forwarding and refresh the watchdog without persisting raw logs.
    if (!text) return
    this.watchdog.touch(runtime.record.assignmentId)
    const previous = runtime.pendingOutput.get(stream) ?? ''
    runtime.pendingOutput.set(stream, `${previous}${text}`.slice(-12000))
    if (runtime.outputTimer) return
    runtime.outputTimer = setTimeout(() => this.flushOutput(runtime), 100)
  }

  private flushOutput(runtime: AssignmentRuntime): void {
    // Purpose: Publish bounded output chunks at most once per throttle window.
    if (runtime.outputTimer) clearTimeout(runtime.outputTimer)
    runtime.outputTimer = null
    for (const [stream, text] of runtime.pendingOutput) {
      if (!text) continue
      this.publish({ type: 'output', assignmentId: runtime.record.assignmentId, stream, text })
    }
    runtime.pendingOutput.clear()
  }

  private handleProtocolEvent(runtime: AssignmentRuntime, event: import('./agent-stream').ProtocolEvent): void {
    // Purpose: Translate recognized CLI JSONL records into progress, result and session projections.
    if (event.type === 'progress') {
      this.progress(runtime.record.assignmentId, {
        milestone: event.milestone,
        percent: event.percent ?? null,
        message: event.message ?? ''
      })
    }
    if (event.type === 'result') {
      this.result(runtime.record.assignmentId, {
        summary: event.summary,
        discoveries: event.discoveries ?? [],
        unresolvedRisks: event.unresolvedRisks ?? [],
        costUsd: event.costUsd ?? null,
        sessionId: event.sessionId ?? null
      })
    }
    if (event.type === 'session') saveExternalSessionId(this.db, runtime.record.assignmentId, event.sessionId)
  }

  private handleWatchdogTimeout(runtime: AssignmentRuntime, reason: WatchdogReason): void {
    // Purpose: Record a bounded timeout reason and abort the assignment process tree.
    runtime.finalStatus = 'failed'
    runtime.skipVerification = true
    runtime.stopReason = reason === 'execution-timeout'
      ? 'Agent exceeded its configured execution timeout.'
      : 'Agent produced no output for ten minutes.'
    try {
      this.setStatus(runtime, 'blocked', runtime.stopReason)
    } catch (error) {
      console.error('Baton could not persist the watchdog state:', error)
    }
    runtime.controller.abort()
  }

  private setStatus(runtime: AssignmentRuntime, status: ExecutionRecord['status'], message: string): void {
    // Purpose: Persist an assignment lifecycle transition before notifying renderer listeners.
    runtime.record = updateExecutionStatus(
      this.db,
      runtime.record.assignmentId,
      status,
      runtime.record.worktreePath,
      message
    )
    this.emitState(runtime.record, message)
  }

  private emitState(record: ExecutionRecord, message: string): void {
    // Purpose: Publish one stable lifecycle event without exposing database or process objects.
    this.publish({
      type: 'state',
      assignmentId: record.assignmentId,
      status: record.status,
      ticketId: record.ticketId,
      worktreePath: record.worktreePath,
      message
    })
  }

  private publish(event: ExecutionEvent): void {
    // Purpose: Deliver one typed execution event to current renderer subscribers.
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('Baton renderer execution listener failed:', error)
      }
    }
  }

  private requireRuntime(assignmentId: string): AssignmentRuntime {
    // Purpose: Resolve an active assignment for terminal and callback operations.
    const runtime = this.runtimes.get(assignmentId)
    if (!runtime) throw new Error('Assignment is not active.')
    return runtime
  }

  private rejectPendingAsks(runtime: AssignmentRuntime, reason: string): void {
    // Purpose: Reject and release every outstanding question when an assignment closes.
    for (const pending of runtime.pendingAsks.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(reason))
    }
    runtime.pendingAsks.clear()
    this.watchdog.setWaitingForReply(runtime.record.assignmentId, false)
  }
}

function errorMessage(error: unknown): string {
  // Purpose: Preserve concise subprocess and Git failures in the assignment handoff.
  return error instanceof Error ? error.message.slice(0, 2000) : 'Agent execution failed.'
}

function injectApprovedRules(instructions: string, rules: string[]): string {
  // Purpose: Prefix future Agent work with only approved guidance while preserving its input limit.
  if (!rules.length) return instructions
  const guidance = `Approved repository playbooks:\n${rules.join('\n').slice(0, 8000)}\n\n`
  return `${guidance}${instructions.slice(0, Math.max(0, 40000 - guidance.length))}`
}
