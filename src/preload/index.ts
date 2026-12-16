import { contextBridge, ipcRenderer } from 'electron'
import { IPC_CHANNELS, type BatonApi } from '../shared/contracts'
import type { AppConfig, ConfigUpdate, CreateProjectInput } from '../shared/config-schema'
import type { AgentConfig } from '../shared/config-schema'
import type { CreateExecutionInput, EditPlaybookInput, ExecutionEvent } from '../shared/execution-contracts'

const baton: BatonApi = {
  getConfig: () => {
    // Purpose: Read the active configuration through the typed main-process channel.
    return ipcRenderer.invoke(IPC_CHANNELS.configGet) as Promise<AppConfig>
  },
  updateConfig: (input: ConfigUpdate) => {
    // Purpose: Submit one schema-backed configuration update to the main process.
    return ipcRenderer.invoke(IPC_CHANNELS.configUpdate, input) as Promise<AppConfig>
  },
  importConfig: (json: string) => {
    // Purpose: Import configuration text for main-process validation and activation.
    return ipcRenderer.invoke(IPC_CHANNELS.configImport, json) as Promise<AppConfig>
  },
  exportConfig: () => {
    // Purpose: Request a credential-redacted configuration export.
    return ipcRenderer.invoke(IPC_CHANNELS.configExport) as Promise<string>
  },
  getMigrationStatus: () => {
    // Purpose: Read database migration state without exposing SQLite to the renderer.
    return ipcRenderer.invoke(IPC_CHANNELS.migrationsStatus)
  },
  listProjects: () => {
    // Purpose: Read the current project projections through the main process.
    return ipcRenderer.invoke(IPC_CHANNELS.projectsList)
  },
  createProject: (input: CreateProjectInput) => {
    // Purpose: Record a new project through the validated project IPC channel.
    return ipcRenderer.invoke(IPC_CHANNELS.projectsCreate, input)
  },
  putCredential: (name: string, secret: string) => {
    // Purpose: Send a secret to the main-process vault and receive only its reference.
    return ipcRenderer.invoke(IPC_CHANNELS.credentialPut, { name, secret })
  },
  deleteCredential: (reference: string) => {
    // Purpose: Remove a vault entry using its opaque reference.
    return ipcRenderer.invoke(IPC_CHANNELS.credentialDelete, reference)
  },
  getAgentPresets: () => {
    // Purpose: Retrieve built-in CLI profiles through the narrow preload contract.
    return ipcRenderer.invoke(IPC_CHANNELS.agentsPresets)
  },
  saveAgent: (agent: AgentConfig) => {
    // Purpose: Save a Zod-validated agent profile and return its committed config revision.
    return ipcRenderer.invoke(IPC_CHANNELS.agentsSave, agent) as Promise<AppConfig>
  },
  removeAgent: (agentId: string) => {
    // Purpose: Remove one configured agent by its opaque profile identifier.
    return ipcRenderer.invoke(IPC_CHANNELS.agentsRemove, agentId) as Promise<AppConfig>
  },
  probeAgent: (agent: AgentConfig) => {
    // Purpose: Check the selected CLI or container image without exposing child processes.
    return ipcRenderer.invoke(IPC_CHANNELS.agentsProbe, agent)
  },
  listExecutions: (limit = 100) => {
    // Purpose: Load recent assignments for renderer reconnects after application startup.
    return ipcRenderer.invoke(IPC_CHANNELS.executionsList, limit)
  },
  startExecution: (input: CreateExecutionInput) => {
    // Purpose: Create a task assignment through the main-process policy and persistence boundary.
    return ipcRenderer.invoke(IPC_CHANNELS.executionsStart, input)
  },
  approveExecution: (assignmentId: string) => {
    // Purpose: Approve a queued assignment without exposing scheduler internals.
    return ipcRenderer.invoke(IPC_CHANNELS.executionsApprove, assignmentId)
  },
  cancelExecution: (assignmentId: string) => {
    // Purpose: Stop one assignment and wait for its durable final state.
    return ipcRenderer.invoke(IPC_CHANNELS.executionsCancel, assignmentId)
  },
  escalateExecution: (assignmentId: string) => {
    // Purpose: Queue an operator-requested next-tier attempt for a failed assignment.
    return ipcRenderer.invoke(IPC_CHANNELS.executionsEscalate, assignmentId)
  },
  reviewExecutionDiff: (assignmentId: string) => {
    // Purpose: Request a bounded Git diff preview for one persisted assignment.
    return ipcRenderer.invoke(IPC_CHANNELS.executionsReviewDiff, assignmentId)
  },
  applyExecutionDiff: (assignmentId: string) => {
    // Purpose: Apply the reviewed assignment changes after main-process safety checks.
    return ipcRenderer.invoke(IPC_CHANNELS.executionsApplyDiff, assignmentId)
  },
  writeAgentInput: (assignmentId: string, data: string) => {
    // Purpose: Forward user input to the selected assignment's private process stream.
    return ipcRenderer.invoke(IPC_CHANNELS.executionsInput, { assignmentId, data })
  },
  resizeAgentTerminal: (assignmentId: string, columns: number, rows: number) => {
    // Purpose: Resize the active PTY through bounded main-process IPC.
    return ipcRenderer.invoke(IPC_CHANNELS.executionsResize, { assignmentId, columns, rows })
  },
  replyToAgentAsk: (assignmentId: string, askId: string, answer: string) => {
    // Purpose: Deliver one response to the matching assignment question.
    return ipcRenderer.invoke(IPC_CHANNELS.executionsAskReply, { assignmentId, askId, answer })
  },
  listPlaybooks: (projectId?: string) => {
    // Purpose: Load approved and pending experience rules through the main-process store.
    return ipcRenderer.invoke(IPC_CHANNELS.playbooksList, projectId)
  },
  decidePlaybook: (ruleId: string, decision: 'approved' | 'rejected') => {
    // Purpose: Submit an explicit approval or rejection for one pending playbook rule.
    return ipcRenderer.invoke(IPC_CHANNELS.playbooksDecide, { ruleId, decision })
  },
  editPlaybook: (input: EditPlaybookInput) => {
    // Purpose: Save reviewed playbook text and tags through the main-process validator.
    return ipcRenderer.invoke(IPC_CHANNELS.playbooksEdit, input)
  },
  setPlaybookPinned: (ruleId: string, isPinned: boolean) => {
    // Purpose: Change pinned ordering without exposing SQLite to the renderer.
    return ipcRenderer.invoke(IPC_CHANNELS.playbooksPin, { ruleId, isPinned })
  },
  deletePlaybook: (ruleId: string) => {
    // Purpose: Delete an experience projection after the renderer confirms the action.
    return ipcRenderer.invoke(IPC_CHANNELS.playbooksDelete, ruleId)
  },
  listRouterHistory: (projectId?: string) => {
    // Purpose: Read compact Router decision history through the narrow typed bridge.
    return ipcRenderer.invoke(IPC_CHANNELS.routerHistoryList, projectId)
  },
  listEfficiency: (projectId?: string) => {
    // Purpose: Load outcome metrics aggregated from persisted assignment handoffs.
    return ipcRenderer.invoke(IPC_CHANNELS.efficiencyList, projectId)
  },
  onConfigRevision: (listener) => {
    // Purpose: Subscribe to live config revisions and return an exact listener cleanup.
    const handler = (_event: Electron.IpcRendererEvent, config: AppConfig): void => {
      // Purpose: Forward a committed revision without exposing raw IPC events.
      listener(config)
    }
    ipcRenderer.on(IPC_CHANNELS.configRevision, handler)
    return () => {
      // Purpose: Remove the exact event handler registered by this subscription.
      ipcRenderer.removeListener(IPC_CHANNELS.configRevision, handler)
    }
  },
  onExecutionEvent: (listener) => {
    // Purpose: Subscribe to throttled assignment output and lifecycle events.
    const handler = (_event: Electron.IpcRendererEvent, event: ExecutionEvent): void => {
      // Purpose: Forward typed execution events without exposing the IPC event object.
      listener(event)
    }
    ipcRenderer.on(IPC_CHANNELS.executionEvent, handler)
    return () => {
      // Purpose: Remove exactly the event subscription created by this renderer.
      ipcRenderer.removeListener(IPC_CHANNELS.executionEvent, handler)
    }
  }
}

contextBridge.exposeInMainWorld('baton', baton)
