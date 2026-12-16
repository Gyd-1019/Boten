import { ipcMain } from 'electron'
import { z } from 'zod'
import { agentConfigSchema, configUpdateSchema, createProjectSchema } from '../shared/config-schema'
import { IPC_CHANNELS } from '../shared/contracts'
import {
  assignmentIdSchema,
  createExecutionInputSchema,
  editPlaybookSchema,
  executionEventInputSchemas
} from '../shared/execution-contracts'
import { createProject, listProjects } from './database/event-store'
import { getMigrationStatus } from './database/database'
import type Database from 'better-sqlite3-electron'
import type { ConfigStore } from './config/config-store'
import type { CredentialVault } from './security/credential-vault'
import type { ExecutionService } from './execution/execution-service'
import { deletePlaybook, decidePlaybook, editPlaybook, listPlaybooks, setPlaybookPinned } from './execution/playbook-store'
import { listRouterHistory } from './execution/router-history-store'
import { listAgentEfficiency } from './execution/assignment-store'

interface IpcDependencies {
  database: Database.Database
  configStore: ConfigStore
  credentialVault: CredentialVault
  executionService: ExecutionService
}

const credentialInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  secret: z.string().min(1).max(100000)
}).strict()

export function registerIpcHandlers(dependencies: IpcDependencies): void {
  // Purpose: Register the narrow, schema-validated bridge between the renderer and privileged services.
  ipcMain.handle(IPC_CHANNELS.configGet, () => {
    // Purpose: Return the current versioned application settings.
    return dependencies.configStore.get()
  })
  ipcMain.handle(IPC_CHANNELS.configUpdate, (_event, input: unknown) => {
    // Purpose: Validate a settings operation before changing the live configuration.
    return dependencies.configStore.update(configUpdateSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.configImport, (_event, json: unknown) => {
    // Purpose: Validate imported JSON and replace the active configuration.
    return dependencies.configStore.importJson(z.string().max(1000000).parse(json))
  })
  ipcMain.handle(IPC_CHANNELS.configExport, () => {
    // Purpose: Export the redacted configuration snapshot.
    return dependencies.configStore.exportJson()
  })
  ipcMain.handle(IPC_CHANNELS.migrationsStatus, () => {
    // Purpose: Expose migration readiness without exposing the database connection.
    return getMigrationStatus(dependencies.database)
  })
  ipcMain.handle(IPC_CHANNELS.projectsList, () => {
    // Purpose: Return the current project projections.
    return listProjects(dependencies.database)
  })
  ipcMain.handle(IPC_CHANNELS.projectsCreate, (_event, input: unknown) => {
    // Purpose: Validate project input before recording its creation event.
    return createProject(dependencies.database, createProjectSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.credentialPut, async (_event, input: unknown) => {
    // Purpose: Accept a secret only through the main-process credential vault.
    const credential = credentialInputSchema.parse(input)
    return dependencies.credentialVault.put(credential.name, credential.secret)
  })
  ipcMain.handle(IPC_CHANNELS.credentialDelete, async (_event, reference: unknown) => {
    // Purpose: Delete a secret by opaque reference without returning its value.
    await dependencies.credentialVault.delete(z.string().min(1).max(300).parse(reference))
  })
  ipcMain.handle(IPC_CHANNELS.agentsPresets, () => {
    // Purpose: Return the built-in adapter templates for renderer-side agent configuration.
    return dependencies.executionService.getAgentPresets()
  })
  ipcMain.handle(IPC_CHANNELS.agentsSave, (_event, input: unknown) => {
    // Purpose: Validate an agent profile before persisting a new config revision.
    return dependencies.executionService.saveAgent(agentConfigSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.agentsRemove, (_event, input: unknown) => {
    // Purpose: Validate an agent identifier before removing the active profile.
    return dependencies.executionService.removeAgent(z.string().min(1).max(100).parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.agentsProbe, (_event, input: unknown) => {
    // Purpose: Probe only the configured executable or Docker image without exposing process handles.
    return dependencies.executionService.probe(agentConfigSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.executionsList, (_event, input: unknown) => {
    // Purpose: Return a bounded recent assignment list for renderer reconnects.
    return dependencies.executionService.list(z.number().int().min(1).max(500).parse(input ?? 100))
  })
  ipcMain.handle(IPC_CHANNELS.executionsStart, (_event, input: unknown) => {
    // Purpose: Validate a user-created task before opening its event-backed assignment.
    return dependencies.executionService.start(createExecutionInputSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.executionsApprove, (_event, input: unknown) => {
    // Purpose: Approve one queued assignment through the service's concurrency governor.
    return dependencies.executionService.approve(assignmentIdSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.executionsCancel, (_event, input: unknown) => {
    // Purpose: Cancel a queued or running assignment and await process-tree shutdown.
    return dependencies.executionService.cancel(assignmentIdSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.executionsEscalate, (_event, input: unknown) => {
    // Purpose: Validate a manual next-tier request before applying route policy and approval rules.
    return dependencies.executionService.escalateToNextTier(assignmentIdSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.executionsReviewDiff, (_event, input: unknown) => {
    // Purpose: Return a bounded patch for one known assignment without accepting renderer paths.
    return dependencies.executionService.reviewDiff(assignmentIdSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.executionsApplyDiff, (_event, input: unknown) => {
    // Purpose: Apply one assignment diff only after the main-process Git safety preflight.
    return dependencies.executionService.applyDiff(assignmentIdSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.executionsInput, async (_event, input: unknown) => {
    // Purpose: Validate bounded terminal input before forwarding it to an active adapter.
    const terminalInput = executionEventInputSchemas.terminalInput.parse(input)
    await dependencies.executionService.writeInput(terminalInput.assignmentId, terminalInput.data)
  })
  ipcMain.handle(IPC_CHANNELS.executionsResize, async (_event, input: unknown) => {
    // Purpose: Validate terminal dimensions before forwarding a PTY resize request.
    const resize = executionEventInputSchemas.resizeTerminal.parse(input)
    await dependencies.executionService.resizeTerminal(resize.assignmentId, resize.columns, resize.rows)
  })
  ipcMain.handle(IPC_CHANNELS.executionsAskReply, (_event, input: unknown) => {
    // Purpose: Validate a human response before resolving an assignment's pending ask callback.
    const reply = executionEventInputSchemas.replyToAsk.parse(input)
    dependencies.executionService.replyToAsk(reply.assignmentId, reply.askId, reply.answer)
  })
  ipcMain.handle(IPC_CHANNELS.playbooksList, (_event, input: unknown) => {
    // Purpose: Return project-scoped experience rules for approval and future Router context.
    return listPlaybooks(dependencies.database, z.string().uuid().optional().parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.playbooksDecide, (_event, input: unknown) => {
    // Purpose: Validate and record the user's explicit experience-rule decision.
    const decision = z.object({
      ruleId: z.string().uuid(),
      decision: z.enum(['approved', 'rejected'])
    }).strict().parse(input)
    decidePlaybook(dependencies.database, decision.ruleId, decision.decision)
  })
  ipcMain.handle(IPC_CHANNELS.playbooksEdit, (_event, input: unknown) => {
    // Purpose: Validate human-edited content and scope tags before updating a rule.
    return editPlaybook(dependencies.database, editPlaybookSchema.parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.playbooksPin, (_event, input: unknown) => {
    // Purpose: Validate a pin-state change before updating approved rule ordering.
    const pin = z.object({ ruleId: z.string().uuid(), isPinned: z.boolean() }).strict().parse(input)
    return setPlaybookPinned(dependencies.database, pin.ruleId, pin.isPinned)
  })
  ipcMain.handle(IPC_CHANNELS.playbooksDelete, (_event, input: unknown) => {
    // Purpose: Validate and remove one experience rule through its event-backed store.
    deletePlaybook(dependencies.database, z.string().uuid().parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.routerHistoryList, (_event, input: unknown) => {
    // Purpose: Return recent Router decisions, optionally scoped to one validated project.
    return listRouterHistory(dependencies.database, z.string().uuid().optional().parse(input))
  })
  ipcMain.handle(IPC_CHANNELS.efficiencyList, (_event, input: unknown) => {
    // Purpose: Return assignment-derived metrics, optionally scoped to one validated project.
    return listAgentEfficiency(dependencies.database, z.string().uuid().optional().parse(input))
  })
}
