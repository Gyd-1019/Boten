import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3-electron'
import { z } from 'zod'
import { agentConfigSchema, type AgentConfig, type ExecutionTier, type ReasoningEffort, type RouteCandidate } from '../../shared/config-schema'
import type {
  AgentEfficiencyRecord,
  AssignmentStatus,
  CreateExecutionInput,
  ExecutionRecord,
  PlannedSubtask,
  TaskHandoffPacket
} from '../../shared/execution-contracts'
import { appendProjectionEvent } from '../database/event-store'

export interface ProjectExecutionContext {
  id: string
  name: string
  repoPath: string
  defaultTestCommand: string | null
  defaultBuildCommand: string | null
  authorizationMode: 'off' | 'observe' | 'auto'
}

export interface AssignmentReviewContext {
  assignment: ExecutionRecord
  project: ProjectExecutionContext
}

interface ExecutionRow extends Omit<ExecutionRecord, 'handoffPacket'> {
  handoffPacketJson: string | null
}

interface CreateExecutionOptions extends Pick<CreateExecutionInput, 'projectId' | 'title' | 'instructions'> {
  plannedSubtasks: PlannedSubtask[]
  planSummary: string
  route: RouteCandidate & { tier: ExecutionTier }
  agent: AgentConfig
  configRevision: number
}

export interface PendingSubtaskRecord extends PlannedSubtask {
  id: string
  sequence: number
}

export interface RetryContext {
  subtaskId: string
  ticketId: string
  sequence: number
  tier: ExecutionTier
  attempt: number
  escalationLevel: number
  failuresAtTier: number
}

const launchProfileSchema = z.object({
  configRevision: z.number().int().positive(),
  agent: agentConfigSchema,
  tier: z.enum(['T1', 'T2', 'T3', 'T4']),
  modelId: z.string().min(1).max(200),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'max']),
  maxBudgetUsd: z.number().positive().max(100000).optional()
}).strict()

export interface ExecutionLaunchProfile {
  configRevision: number
  agent: AgentConfig
  tier: ExecutionTier
  modelId: string
  reasoningEffort: ReasoningEffort
  maxBudgetUsd?: number | undefined
}

interface AssignmentRoute extends RouteCandidate {
  tier: ExecutionTier
}

export function readProjectExecutionContext(db: Database.Database, projectId: string): ProjectExecutionContext {
  // Purpose: Load only the registered repository fields required by the executor.
  const project = db.prepare(`
    SELECT id, name, repo_path AS repoPath, default_test_command AS defaultTestCommand,
      default_build_command AS defaultBuildCommand, authorization_mode AS authorizationMode
    FROM projects WHERE id = ?
  `).get(projectId) as ProjectExecutionContext | undefined
  if (!project) throw new Error('Project was not found.')
  return project
}

export function createExecution(db: Database.Database, input: CreateExecutionOptions): ExecutionRecord {
  // Purpose: Persist an ordered Router plan and its first assignment atomically.
  readProjectExecutionContext(db, input.projectId)
  const ticketId = randomUUID()
  const createdAt = new Date().toISOString()
  let firstSubtaskId = ''

  db.transaction(() => {
    appendProjectionEvent(db, {
      aggregateType: 'ticket',
      aggregateId: ticketId,
      eventType: 'ticket.created',
      payload: {
        id: ticketId,
        projectId: input.projectId,
        title: input.title,
        description: input.instructions,
        planSummary: input.planSummary,
        plannedSubtasks: input.plannedSubtasks
      },
      occurredAt: createdAt
    }, () => {
      // Purpose: Persist the ticket projection that owns this execution request.
      db.prepare(`
        INSERT INTO tickets(id, project_id, title, description, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'queued', ?, ?)
      `).run(ticketId, input.projectId, input.title, input.instructions, createdAt, createdAt)
    })
    input.plannedSubtasks.forEach((planned, index) => {
      // Purpose: Persist each ordered Router subtask before dispatch begins.
      const subtaskId = randomUUID()
      if (index === 0) firstSubtaskId = subtaskId
      appendProjectionEvent(db, {
        aggregateType: 'subtask',
        aggregateId: subtaskId,
        eventType: 'subtask.created',
        payload: { id: subtaskId, ticketId, sequence: index + 1, ...planned },
        occurredAt: createdAt
      }, () => {
        // Purpose: Store the bounded task brief and its initial routing tier.
        db.prepare(`
          INSERT INTO subtasks(id, ticket_id, sequence, title, instructions, tier, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)
        `).run(subtaskId, ticketId, index + 1, planned.title, planned.instructions, planned.tier, createdAt, createdAt)
      })
    })
    createAssignmentForSubtask(db, firstSubtaskId, input.route, input.agent, input.configRevision, 0)
  }).immediate()

  const firstAssignment = db.prepare('SELECT id FROM assignments WHERE subtask_id = ? AND attempt = 1')
    .get(firstSubtaskId) as { id: string }
  return readExecution(db, firstAssignment.id)
}

export function createAssignmentForSubtask(
  db: Database.Database,
  subtaskId: string,
  route: AssignmentRoute,
  agent: AgentConfig,
  configRevision: number,
  escalationLevel: number
): ExecutionRecord {
  // Purpose: Create an auditable first attempt or retry for a planned subtask.
  const subtask = db.prepare('SELECT ticket_id AS ticketId FROM subtasks WHERE id = ?')
    .get(subtaskId) as { ticketId: string } | undefined
  if (!subtask) throw new Error('Subtask was not found.')
  const attemptRow = db.prepare('SELECT COALESCE(MAX(attempt), 0) AS attempt FROM assignments WHERE subtask_id = ?')
    .get(subtaskId) as { attempt: number }
  const assignmentId = randomUUID()
  const createdAt = new Date().toISOString()
  const configSnapshot = JSON.stringify({
    configRevision,
    agent,
    tier: route.tier,
    modelId: route.model,
    reasoningEffort: route.reasoningEffort,
    ...(route.maxBudgetUsd === undefined ? {} : { maxBudgetUsd: route.maxBudgetUsd })
  })
  appendProjectionEvent(db, {
    aggregateType: 'assignment',
    aggregateId: assignmentId,
    eventType: 'assignment.queued',
    payload: {
      id: assignmentId,
      subtaskId,
      attempt: attemptRow.attempt + 1,
      escalationLevel,
      ...route,
      agentId: agent.id,
      configSnapshot
    },
    occurredAt: createdAt
  }, () => {
    // Purpose: Persist the route snapshot and reopen the task and ticket queue projections.
    db.prepare(`
      INSERT INTO assignments(
        id, subtask_id, attempt, status, tier, agent_id, model_id, reasoning_effort,
        escalation_level, config_snapshot_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      assignmentId,
      subtaskId,
      attemptRow.attempt + 1,
      route.tier,
      agent.id,
      route.model,
      route.reasoningEffort,
      escalationLevel,
      configSnapshot,
      createdAt,
      createdAt
    )
    db.prepare("UPDATE subtasks SET status = 'queued', tier = ?, updated_at = ? WHERE id = ?")
      .run(route.tier, createdAt, subtaskId)
    db.prepare("UPDATE tickets SET status = 'queued', updated_at = ? WHERE id = ?")
      .run(createdAt, subtask.ticketId)
  })
  return readExecution(db, assignmentId)
}

export function readExecution(db: Database.Database, assignmentId: string): ExecutionRecord {
  // Purpose: Read the assignment and its ticket context as one renderer-facing record.
  const record = db.prepare(`
    SELECT a.id AS assignmentId, t.id AS ticketId, s.id AS subtaskId, t.project_id AS projectId,
      s.title AS title, s.instructions AS instructions, a.status AS status, a.tier AS tier,
      a.agent_id AS agentId, a.model_id AS modelId, a.reasoning_effort AS reasoningEffort,
      a.worktree_path AS worktreePath, a.attempt AS attempt, a.escalation_level AS escalationLevel,
      a.created_at AS createdAt, a.updated_at AS updatedAt,
      a.handoff_packet_json AS handoffPacketJson
    FROM assignments a
    JOIN subtasks s ON s.id = a.subtask_id
    JOIN tickets t ON t.id = s.ticket_id
    WHERE a.id = ?
  `).get(assignmentId) as ExecutionRow | undefined
  if (!record) throw new Error('Assignment was not found.')
  return mapExecutionRow(record)
}

export function readAssignmentReviewContext(db: Database.Database, assignmentId: string): AssignmentReviewContext {
  // Purpose: Resolve a persisted assignment to its trusted project and worktree records.
  const assignment = readExecution(db, assignmentId)
  return { assignment, project: readProjectExecutionContext(db, assignment.projectId) }
}

export function hasNewerAssignment(db: Database.Database, assignmentId: string): boolean {
  // Purpose: Prevent a stale failed attempt from creating a duplicate manual escalation.
  const current = db.prepare('SELECT subtask_id AS subtaskId, attempt FROM assignments WHERE id = ?')
    .get(assignmentId) as { subtaskId: string; attempt: number } | undefined
  if (!current) throw new Error('Assignment was not found.')
  return db.prepare('SELECT 1 FROM assignments WHERE subtask_id = ? AND attempt > ? LIMIT 1')
    .get(current.subtaskId, current.attempt) !== undefined
}

export function readExecutionLaunchProfile(db: Database.Database, assignmentId: string): ExecutionLaunchProfile {
  // Purpose: Restore the immutable agent profile captured when the assignment was created.
  const row = db.prepare('SELECT config_snapshot_json AS configSnapshot FROM assignments WHERE id = ?')
    .get(assignmentId) as { configSnapshot: string | null } | undefined
  if (!row?.configSnapshot) throw new Error('Assignment execution profile was not found.')
  return launchProfileSchema.parse(JSON.parse(row.configSnapshot))
}

export function saveExternalSessionId(db: Database.Database, assignmentId: string, sessionId: string): void {
  // Purpose: Persist the CLI session identifier without storing it in terminal output.
  const updatedAt = new Date().toISOString()
  appendProjectionEvent(db, {
    aggregateType: 'assignment',
    aggregateId: assignmentId,
    eventType: 'assignment.session_attached',
    payload: { sessionId, updatedAt },
    occurredAt: updatedAt
  }, () => {
    // Purpose: Update only the session reference and assignment activity projection.
    db.prepare('UPDATE assignments SET external_session_id = ?, updated_at = ? WHERE id = ?')
      .run(sessionId, updatedAt, assignmentId)
  })
}

export function listExecutions(db: Database.Database, limit: number): ExecutionRecord[] {
  // Purpose: Return recent assignments for reconnecting the workbench to persisted state.
  const records = db.prepare(`
    SELECT a.id AS assignmentId, t.id AS ticketId, s.id AS subtaskId, t.project_id AS projectId,
      s.title AS title, s.instructions AS instructions, a.status AS status, a.tier AS tier,
      a.agent_id AS agentId, a.model_id AS modelId, a.reasoning_effort AS reasoningEffort,
      a.worktree_path AS worktreePath, a.attempt AS attempt, a.escalation_level AS escalationLevel,
      a.created_at AS createdAt, a.updated_at AS updatedAt,
      a.handoff_packet_json AS handoffPacketJson
    FROM assignments a
    JOIN subtasks s ON s.id = a.subtask_id
    JOIN tickets t ON t.id = s.ticket_id
    ORDER BY a.created_at DESC, a.id DESC
    LIMIT ?
  `).all(limit) as ExecutionRow[]
  return records.map(mapExecutionRow)
}

export function listAgentEfficiency(db: Database.Database, projectId?: string): AgentEfficiencyRecord[] {
  // Purpose: Aggregate measured outcomes and explicitly reported costs from saved assignments.
  return db.prepare(`
    SELECT a.tier AS tier, a.agent_id AS agentId, a.model_id AS modelId,
      COUNT(*) AS attempts,
      SUM(CASE WHEN a.handoff_packet_json IS NOT NULL THEN 1 ELSE 0 END) AS finishedAttempts,
      SUM(CASE WHEN a.status = 'completed' THEN 1 ELSE 0 END) AS successfulAttempts,
      SUM(CASE WHEN a.attempt = 1 AND a.status = 'completed' THEN 1 ELSE 0 END) AS firstPassSuccesses,
      SUM(CASE WHEN a.escalation_level > 0 THEN 1 ELSE 0 END) AS escalatedAttempts,
      AVG(CAST(json_extract(a.handoff_packet_json, '$.metrics.durationMs') AS REAL)) AS averageDurationMs,
      SUM(a.cost_usd) AS reportedCostUsd,
      COUNT(a.cost_usd) AS reportedCostCount,
      SUM(CASE WHEN a.handoff_packet_json IS NOT NULL AND a.cost_usd IS NULL THEN 1 ELSE 0 END) AS unknownCostCount
    FROM assignments a
    JOIN subtasks s ON s.id = a.subtask_id
    JOIN tickets t ON t.id = s.ticket_id
    WHERE a.tier IS NOT NULL AND a.agent_id IS NOT NULL AND a.model_id IS NOT NULL
      AND (? IS NULL OR t.project_id = ?)
    GROUP BY a.tier, a.agent_id, a.model_id
    ORDER BY a.tier, a.agent_id, a.model_id
  `).all(projectId ?? null, projectId ?? null) as AgentEfficiencyRecord[]
}

export function recoverInterruptedExecutions(db: Database.Database): void {
  // Purpose: Mark persisted process states as failed while preserving their reviewable worktrees.
  const interrupted = db.prepare(`
    SELECT id AS assignmentId, worktree_path AS worktreePath
    FROM assignments WHERE status IN ('starting', 'running')
  `).all() as Array<{ assignmentId: string; worktreePath: string | null }>
  for (const record of interrupted) {
    // Purpose: Record that the app stopped before this assignment produced a final handoff.
    updateExecutionStatus(
      db,
      record.assignmentId,
      'failed',
      record.worktreePath,
      'Application stopped before this assignment reported completion; the worktree is preserved for review.'
    )
  }
}

export function updateExecutionStatus(
  db: Database.Database,
  assignmentId: string,
  status: AssignmentStatus,
  worktreePath: string | null,
  message: string
): ExecutionRecord {
  // Purpose: Record an assignment lifecycle transition and update its task projections atomically.
  const current = readExecution(db, assignmentId)
  const updatedAt = new Date().toISOString()
  const subtaskStatus = statusToSubtask(status)
  const ticketStatus = statusToTicket(status)
  appendProjectionEvent(db, {
    aggregateType: 'assignment',
    aggregateId: assignmentId,
    eventType: 'assignment.status_changed',
    payload: { status, worktreePath, message, updatedAt },
    occurredAt: updatedAt
  }, () => {
    // Purpose: Update assignment, subtask and ticket projections in the event transaction.
    db.prepare(`
      UPDATE assignments
      SET status = ?, worktree_path = COALESCE(?, worktree_path),
        started_at = CASE WHEN ? IN ('starting', 'running') THEN COALESCE(started_at, ?) ELSE started_at END,
        finished_at = CASE WHEN ? IN ('completed', 'failed', 'cancelled') THEN ? ELSE finished_at END,
        updated_at = ?
      WHERE id = ?
    `).run(status, worktreePath, status, updatedAt, status, updatedAt, updatedAt, assignmentId)
    db.prepare('UPDATE subtasks SET status = ?, updated_at = ? WHERE id = ?')
      .run(subtaskStatus, updatedAt, current.subtaskId)
    db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?')
      .run(ticketStatus, updatedAt, current.ticketId)
  })
  return readExecution(db, assignmentId)
}

export function appendExecutionProgress(
  db: Database.Database,
  assignmentId: string,
  milestone: string,
  percent: number | null,
  message: string
): string {
  // Purpose: Append a progress event and its ordered assignment_progress projection.
  const progressId = randomUUID()
  const createdAt = new Date().toISOString()
  appendProjectionEvent(db, {
    aggregateType: 'assignment',
    aggregateId: assignmentId,
    eventType: 'assignment.progress',
    payload: { milestone, percent, message, createdAt },
    occurredAt: createdAt
  }, () => {
    // Purpose: Persist one validated progress update and refresh assignment activity time.
    db.prepare(`
      INSERT INTO assignment_progress(id, assignment_id, milestone, percent, message, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(progressId, assignmentId, milestone, percent, message, createdAt)
    db.prepare('UPDATE assignments SET updated_at = ? WHERE id = ?').run(createdAt, assignmentId)
  })
  return createdAt
}

export function listPendingSubtasks(
  db: Database.Database,
  ticketId: string,
  afterSequence: number
): PendingSubtaskRecord[] {
  // Purpose: Read only queued later tasks that a handoff review is allowed to adjust.
  return db.prepare(`
    SELECT id, sequence, title, instructions, COALESCE(tier, 'T2') AS tier
    FROM subtasks WHERE ticket_id = ? AND sequence > ? AND status = 'queued'
    ORDER BY sequence
  `).all(ticketId, afterSequence) as PendingSubtaskRecord[]
}

export function adjustPendingSubtasks(
  db: Database.Database,
  ticketId: string,
  afterSequence: number,
  plannedSubtasks: PlannedSubtask[]
): void {
  // Purpose: Apply Router edits only when they map one-to-one to still-queued subtasks.
  const pending = listPendingSubtasks(db, ticketId, afterSequence)
  if (pending.length !== plannedSubtasks.length) throw new Error('Router review changed the pending task count.')
  plannedSubtasks.forEach((planned, index) => {
    // Purpose: Persist the approved review output against the matching pending task sequence.
    const current = pending[index]!
    const updatedAt = new Date().toISOString()
    appendProjectionEvent(db, {
      aggregateType: 'subtask',
      aggregateId: current.id,
      eventType: 'subtask.router_adjusted',
      payload: { ...planned, updatedAt },
      occurredAt: updatedAt
    }, () => {
      // Purpose: Keep the subtask projection aligned with its Router adjustment event.
      db.prepare('UPDATE subtasks SET title = ?, instructions = ?, tier = ?, updated_at = ? WHERE id = ?')
        .run(planned.title, planned.instructions, planned.tier, updatedAt, current.id)
    })
  })
}

export function readRetryContext(db: Database.Database, assignmentId: string): RetryContext {
  // Purpose: Resolve the failed attempt and its same-tier failure count for bounded escalation.
  const context = db.prepare(`
    SELECT a.subtask_id AS subtaskId, t.id AS ticketId, s.sequence, a.tier AS tier,
      a.attempt AS attempt, a.escalation_level AS escalationLevel
    FROM assignments a JOIN subtasks s ON s.id = a.subtask_id JOIN tickets t ON t.id = s.ticket_id
    WHERE a.id = ?
  `).get(assignmentId) as Omit<RetryContext, 'failuresAtTier'> | undefined
  if (!context) throw new Error('Assignment was not found.')
  const failures = db.prepare(`
    SELECT COUNT(*) AS count FROM assignments WHERE subtask_id = ? AND tier = ? AND status = 'failed'
  `).get(context.subtaskId, context.tier) as { count: number }
  return { ...context, failuresAtTier: failures.count }
}

export function completeTicketIfReady(db: Database.Database, ticketId: string): boolean {
  // Purpose: Mark a ticket complete only after every planned subtask has completed.
  const unfinished = db.prepare("SELECT COUNT(*) AS count FROM subtasks WHERE ticket_id = ? AND status != 'completed'")
    .get(ticketId) as { count: number }
  if (unfinished.count > 0) return false
  const completedAt = new Date().toISOString()
  appendProjectionEvent(db, {
    aggregateType: 'ticket',
    aggregateId: ticketId,
    eventType: 'ticket.completed',
    payload: { completedAt },
    occurredAt: completedAt
  }, () => {
    // Purpose: Update the ticket projection after its final planned subtask succeeds.
    db.prepare("UPDATE tickets SET status = 'completed', updated_at = ? WHERE id = ?").run(completedAt, ticketId)
  })
  return true
}

export function saveTaskHandoff(
  db: Database.Database,
  assignmentId: string,
  packet: TaskHandoffPacket,
  finalStatus: 'completed' | 'failed' | 'cancelled' | 'blocked'
): ExecutionRecord {
  // Purpose: Store the compact objective handoff and close the assignment projections.
  const current = readExecution(db, assignmentId)
  const finishedAt = new Date().toISOString()
  appendProjectionEvent(db, {
    aggregateType: 'assignment',
    aggregateId: assignmentId,
    eventType: 'assignment.handoff_created',
    payload: { packet, finalStatus, finishedAt },
    occurredAt: finishedAt
  }, () => {
    // Purpose: Persist the handoff packet, reported cost and final ticket review state.
    db.prepare(`
      UPDATE assignments
      SET status = ?, handoff_packet_json = ?, cost_usd = ?, finished_at = ?, updated_at = ?
      WHERE id = ?
    `).run(finalStatus, JSON.stringify(packet), packet.metrics.reportedCostUsd, finishedAt, finishedAt, assignmentId)
    db.prepare('UPDATE subtasks SET status = ?, updated_at = ? WHERE id = ?')
      .run(finalStatus, finishedAt, current.subtaskId)
    db.prepare('UPDATE tickets SET status = ?, updated_at = ? WHERE id = ?')
      .run(finalStatus === 'completed' ? 'review' : finalStatus === 'blocked' ? 'planning' : finalStatus, finishedAt, current.ticketId)
  })
  return readExecution(db, assignmentId)
}

function mapExecutionRow(record: ExecutionRow): ExecutionRecord {
  // Purpose: Restore the persisted handoff packet for review after an application restart.
  const { handoffPacketJson, ...execution } = record
  return {
    ...execution,
    handoffPacket: handoffPacketJson ? JSON.parse(handoffPacketJson) as TaskHandoffPacket : null
  }
}

function statusToSubtask(status: AssignmentStatus): 'queued' | 'assigned' | 'running' | 'blocked' | 'completed' | 'failed' | 'cancelled' {
  // Purpose: Map the assignment lifecycle onto the existing subtask projection states.
  if (status === 'starting') return 'assigned'
  if (status === 'running') return 'running'
  return status
}

function statusToTicket(status: AssignmentStatus): 'queued' | 'planning' | 'running' | 'review' | 'failed' | 'cancelled' {
  // Purpose: Map assignment progress to the coarser ticket lifecycle projection.
  if (status === 'queued' || status === 'starting') return 'queued'
  if (status === 'running') return 'running'
  if (status === 'blocked') return 'planning'
  if (status === 'completed') return 'review'
  return status
}
