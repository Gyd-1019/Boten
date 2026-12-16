import type { AppConfig, ConfigUpdate, CreateProjectInput } from './config-schema'
import type {
  AgentPreset,
  AgentProbeResult,
  CreateExecutionInput,
  ExecutionEvent,
  AssignmentDiffReview,
  AssignmentDiffResult,
  AgentEfficiencyRecord,
  ExecutionRecord,
  PlaybookRecord,
  RouterHistoryRecord,
  EditPlaybookInput
} from './execution-contracts'
import type { AgentConfig } from './config-schema'

export const IPC_CHANNELS = {
  configGet: 'config:get',
  configUpdate: 'config:update',
  configImport: 'config:import',
  configExport: 'config:export',
  configRevision: 'config:revision',
  migrationsStatus: 'database:migrations-status',
  projectsList: 'projects:list',
  projectsCreate: 'projects:create',
  credentialPut: 'credentials:put',
  credentialDelete: 'credentials:delete',
  agentsPresets: 'agents:presets',
  agentsSave: 'agents:save',
  agentsRemove: 'agents:remove',
  agentsProbe: 'agents:probe',
  executionsList: 'executions:list',
  executionsStart: 'executions:start',
  executionsApprove: 'executions:approve',
  executionsCancel: 'executions:cancel',
  executionsInput: 'executions:input',
  executionsResize: 'executions:resize',
  executionsAskReply: 'executions:ask-reply',
  executionsReviewDiff: 'executions:review-diff',
  executionsApplyDiff: 'executions:apply-diff',
  executionsEscalate: 'executions:escalate',
  playbooksList: 'playbooks:list',
  playbooksDecide: 'playbooks:decide',
  playbooksEdit: 'playbooks:edit',
  playbooksPin: 'playbooks:pin',
  playbooksDelete: 'playbooks:delete',
  routerHistoryList: 'router-history:list',
  efficiencyList: 'efficiency:list',
  executionEvent: 'executions:event'
} as const

export interface MigrationRecord {
  version: number
  name: string
  appliedAt: string
}

export interface MigrationStatus {
  currentVersion: number
  latestVersion: number
  isUpToDate: boolean
  appliedMigrations: MigrationRecord[]
}

export interface ProjectRecord {
  id: string
  name: string
  repoPath: string
  defaultTestCommand: string | null
  defaultBuildCommand: string | null
  authorizationMode: 'off' | 'observe' | 'auto'
  createdAt: string
  updatedAt: string
}

export interface BatonApi {
  getConfig(): Promise<AppConfig>
  updateConfig(input: ConfigUpdate): Promise<AppConfig>
  importConfig(json: string): Promise<AppConfig>
  exportConfig(): Promise<string>
  getMigrationStatus(): Promise<MigrationStatus>
  listProjects(): Promise<ProjectRecord[]>
  createProject(input: CreateProjectInput): Promise<ProjectRecord>
  putCredential(name: string, secret: string): Promise<string>
  deleteCredential(reference: string): Promise<void>
  getAgentPresets(): Promise<AgentPreset[]>
  saveAgent(agent: AgentConfig): Promise<AppConfig>
  removeAgent(agentId: string): Promise<AppConfig>
  probeAgent(agent: AgentConfig): Promise<AgentProbeResult>
  listExecutions(limit?: number): Promise<ExecutionRecord[]>
  startExecution(input: CreateExecutionInput): Promise<ExecutionRecord>
  approveExecution(assignmentId: string): Promise<ExecutionRecord>
  cancelExecution(assignmentId: string): Promise<ExecutionRecord>
  escalateExecution(assignmentId: string): Promise<ExecutionRecord>
  reviewExecutionDiff(assignmentId: string): Promise<AssignmentDiffReview>
  applyExecutionDiff(assignmentId: string): Promise<AssignmentDiffResult>
  writeAgentInput(assignmentId: string, data: string): Promise<void>
  resizeAgentTerminal(assignmentId: string, columns: number, rows: number): Promise<void>
  replyToAgentAsk(assignmentId: string, askId: string, answer: string): Promise<void>
  listPlaybooks(projectId?: string): Promise<PlaybookRecord[]>
  decidePlaybook(ruleId: string, decision: 'approved' | 'rejected'): Promise<void>
  editPlaybook(input: EditPlaybookInput): Promise<PlaybookRecord>
  setPlaybookPinned(ruleId: string, isPinned: boolean): Promise<PlaybookRecord>
  deletePlaybook(ruleId: string): Promise<void>
  listRouterHistory(projectId?: string): Promise<RouterHistoryRecord[]>
  listEfficiency(projectId?: string): Promise<AgentEfficiencyRecord[]>
  onConfigRevision(listener: (config: AppConfig) => void): () => void
  onExecutionEvent(listener: (event: ExecutionEvent) => void): () => void
}
