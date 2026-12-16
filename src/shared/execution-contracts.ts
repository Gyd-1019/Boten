import { z } from 'zod'
import type { AgentConfig, ExecutionTier, ReasoningEffort } from './config-schema'

export type AssignmentStatus = 'queued' | 'starting' | 'running' | 'blocked' | 'completed' | 'failed' | 'cancelled'

const executionInputFields = {
  projectId: z.string().uuid(),
  title: z.string().trim().min(1).max(300),
  instructions: z.string().trim().min(1).max(40000)
}

export const createExecutionInputSchema = z.discriminatedUnion('routingMode', [
  z.object({ ...executionInputFields, routingMode: z.literal('automatic') }).strict(),
  z.object({
    ...executionInputFields,
    routingMode: z.literal('manual'),
    agentId: z.string().min(1).max(100),
    tier: z.enum(['T1', 'T2', 'T3', 'T4']),
    modelId: z.string().trim().min(1).max(200),
    reasoningEffort: z.enum(['low', 'medium', 'high', 'max'])
  }).strict()
])

export type CreateExecutionInput = z.infer<typeof createExecutionInputSchema>

export const plannedSubtaskSchema = z.object({
  title: z.string().trim().min(1).max(300),
  instructions: z.string().trim().min(1).max(40000),
  tier: z.enum(['T1', 'T2', 'T3', 'T4'])
}).strict()

export const routerPlanSchema = z.object({
  summary: z.string().trim().min(1).max(4000),
  subtasks: z.array(plannedSubtaskSchema).min(1).max(20)
}).strict()

export const routerReviewSchema = z.object({
  pendingSubtasks: z.array(plannedSubtaskSchema).max(20),
  playbookRule: z.string().trim().min(1).max(4000).nullable()
}).strict()

export type PlannedSubtask = z.infer<typeof plannedSubtaskSchema>
export type RouterPlan = z.infer<typeof routerPlanSchema>
export type RouterReview = z.infer<typeof routerReviewSchema>

export interface PlaybookRecord {
  id: string
  projectId: string
  scopeTags: string[]
  ruleContent: string
  sourceTicketId: string | null
  status: 'pending' | 'approved' | 'rejected'
  isPinned: boolean
  createdAt: string
  updatedAt: string
  decisionAt: string | null
}

export const editPlaybookSchema = z.object({
  ruleId: z.string().uuid(),
  ruleContent: z.string().trim().min(1).max(4000),
  scopeTags: z.array(z.string().trim().min(1).max(100)).max(20)
}).strict()

export type EditPlaybookInput = z.infer<typeof editPlaybookSchema>

export interface RouterHistoryRecord {
  id: string
  projectId: string
  projectName: string
  ticketId: string
  assignmentId: string | null
  kind: 'triage' | 'fast-path' | 'handoff-review'
  outcome: 'applied' | 'failed'
  summary: string
  subtasks: Array<{ title: string; tier: ExecutionTier; changed: boolean }>
  playbookSuggested: boolean
  createdAt: string
}

export const assignmentIdSchema = z.string().uuid()

export const executionEventInputSchemas = {
  terminalInput: z.object({ assignmentId: assignmentIdSchema, data: z.string().max(20000) }).strict(),
  resizeTerminal: z.object({
    assignmentId: assignmentIdSchema,
    columns: z.number().int().min(40).max(300),
    rows: z.number().int().min(10).max(100)
  }).strict(),
  replyToAsk: z.object({
    assignmentId: assignmentIdSchema,
    askId: assignmentIdSchema,
    answer: z.string().max(4000)
  }).strict()
}

export interface ExecutionRecord {
  assignmentId: string
  ticketId: string
  subtaskId: string
  projectId: string
  title: string
  instructions: string
  status: AssignmentStatus
  tier: ExecutionTier | null
  agentId: string | null
  modelId: string | null
  reasoningEffort: ReasoningEffort | null
  worktreePath: string | null
  attempt: number
  escalationLevel: number
  createdAt: string
  updatedAt: string
  handoffPacket: TaskHandoffPacket | null
}

export interface AssignmentDiffFile {
  path: string
  additions: number | null
  deletions: number | null
}

export interface AssignmentDiffReview {
  assignmentId: string
  files: AssignmentDiffFile[]
  patch: string
  patchTruncated: boolean
  canApply: boolean
  blockedReason: string | null
}

export interface AssignmentDiffResult {
  assignmentId: string
  appliedFiles: number
}

export interface AgentEfficiencyRecord {
  tier: ExecutionTier
  agentId: string
  modelId: string
  attempts: number
  finishedAttempts: number
  successfulAttempts: number
  firstPassSuccesses: number
  escalatedAttempts: number
  averageDurationMs: number | null
  reportedCostUsd: number | null
  reportedCostCount: number
  unknownCostCount: number
}

export interface AgentPreset {
  id: string
  name: string
  description: string
  agent: AgentConfig
}

export interface AgentProbeResult {
  agentId: string
  available: boolean
  commandPath: string | null
  version: string | null
  message: string
}

export interface AgentResult {
  summary: string
  discoveries: string[]
  unresolvedRisks: string[]
  costUsd: number | null
  sessionId: string | null
}

export interface VerificationStep {
  status: 'passed' | 'failed' | 'not-configured' | 'not-run'
  command: string | null
  exitCode: number | null
  output: string
}

export interface TaskHandoffPacket {
  summary: string
  discoveries: string[]
  unresolvedRisks: string[]
  gitDiffStat: string
  verification: {
    build: VerificationStep
    test: VerificationStep
  }
  metrics: {
    durationMs: number
    exitCode: number | null
    reportedCostUsd: number | null
  }
}

export type ExecutionEvent =
  | {
      type: 'state'
      assignmentId: string
      status: AssignmentStatus
      ticketId: string
      worktreePath: string | null
      message: string
    }
  | {
      type: 'output'
      assignmentId: string
      stream: 'stdout' | 'stderr' | 'pty'
      text: string
    }
  | {
      type: 'progress'
      assignmentId: string
      milestone: string
      percent: number | null
      message: string
      createdAt: string
    }
  | {
      type: 'ask'
      assignmentId: string
      askId: string
      question: string
    }
  | {
      type: 'handoff'
      assignmentId: string
      packet: TaskHandoffPacket
    }
  | {
      type: 'playbook'
      rule: PlaybookRecord
    }
