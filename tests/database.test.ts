import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { appendTicketCreatedEvent, createProject } from '../src/main/database/event-store'
import { getMigrationStatus, openDatabase } from '../src/main/database/database'
import { createConfigStore } from '../src/main/config/config-store'
import { AssignmentTokenStore } from '../src/main/gateway/assignment-token-store'
import { listRouterHistory, recordRouterHistory } from '../src/main/execution/router-history-store'
import {
  createAssignmentForSubtask,
  createExecution,
  listAgentEfficiency,
  listPendingSubtasks,
  readExecutionLaunchProfile,
  updateExecutionStatus
} from '../src/main/execution/assignment-store'
import { ExecutionService } from '../src/main/execution/execution-service'
import {
  createPendingPlaybook,
  decidePlaybook,
  deletePlaybook,
  editPlaybook,
  listApprovedPlaybookRules,
  listPlaybooks,
  setPlaybookPinned
} from '../src/main/execution/playbook-store'
import { WorktreeManager } from '../src/main/git/worktree-manager'

const temporaryPaths: string[] = []
const openHandles: ReturnType<typeof openDatabase>[] = []

afterEach(() => {
  // Purpose: Close native handles before removing temporary SQLite files.
  for (const handle of openHandles.splice(0)) handle.close()
  for (const path of temporaryPaths.splice(0)) rmSync(path, { recursive: true, force: true })
})

function createTemporaryDatabase(): ReturnType<typeof openDatabase> {
  // Purpose: Create an isolated on-disk database for native-module integration checks.
  const directory = mkdtempSync(join(tmpdir(), 'baton-db-test-'))
  temporaryPaths.push(directory)
  const db = openDatabase(join(directory, 'baton.sqlite'))
  openHandles.push(db)
  return db
}

describe('SQLite foundation', () => {
  // Purpose: Group real-file tests for database connection and event projection behavior.
  it('enables required connection pragmas and applies the complete schema', () => {
    // Purpose: Verify the production database initializer configures and migrates a real SQLite file.
    const db = createTemporaryDatabase()
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000)
    expect(getMigrationStatus(db)).toMatchObject({ currentVersion: 2, latestVersion: 2, isUpToDate: true })

    const assignmentColumns = db.prepare('PRAGMA table_info(assignments)').all() as Array<{ name: string }>
    expect(assignmentColumns.map((column) => {
      // Purpose: Project assignment metadata into the list asserted below.
      return column.name
    })).toEqual(expect.arrayContaining([
        'tier', 'agent_id', 'model_id', 'reasoning_effort', 'escalation_level', 'worktree_path',
        'external_session_id', 'config_snapshot_json', 'handoff_packet_json', 'cost_usd'
      ]))
    const subtaskColumns = db.prepare('PRAGMA table_info(subtasks)').all() as Array<{ name: string }>
    expect(subtaskColumns.map((column) => column.name)).toContain('tier')
  })

  it('commits domain events and projections together', () => {
    // Purpose: Verify successful projection updates and rollback on a foreign-key failure.
    const db = createTemporaryDatabase()
    const project = createProject(db, { name: 'Baton', repoPath: 'D:/Baton', authorizationMode: 'observe' })
    expect(project.name).toBe('Baton')
    expect(db.prepare('SELECT COUNT(*) AS count FROM domain_events').get()).toMatchObject({ count: 1 })

    expect(() => {
      // Purpose: Simulate a valid event whose projection violates its project foreign key.
      appendTicketCreatedEvent(db, { projectId: 'missing-project', title: 'Invalid projection', description: '' })
    }).toThrow()
    expect(db.prepare('SELECT COUNT(*) AS count FROM domain_events').get()).toMatchObject({ count: 1 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM tickets').get()).toMatchObject({ count: 0 })
    expect(() => {
      // Purpose: Confirm the immutable event ledger rejects direct deletion.
      db.prepare('DELETE FROM domain_events').run()
    }).toThrow(/append-only/)
  })

  it('persists routed subtasks, launch snapshots, retries and escalations', () => {
    // Purpose: Verify planned task projections and distinct assignment attempts in a real database.
    const db = createTemporaryDatabase()
    const project = createProject(db, { name: 'Baton Router', repoPath: 'D:/Baton-Router', authorizationMode: 'auto' })
    const agent = {
      id: 'test-agent',
      name: 'Test Agent',
      enabled: true,
      mode: 'headless' as const,
      command: 'node',
      argsTemplate: ['--version'],
      capabilities: ['code'],
      maxConcurrency: 1,
      timeoutMs: 10000,
      cooldownMs: 0,
      sandboxMode: 'worktree' as const
    }
    const first = createExecution(db, {
      projectId: project.id,
      title: 'Router task',
      instructions: 'Implement the feature.',
      planSummary: 'Two ordered implementation tasks.',
      plannedSubtasks: [
        { title: 'First step', instructions: 'Make the initial change.', tier: 'T1' },
        { title: 'Second step', instructions: 'Verify and finish.', tier: 'T2' }
      ],
      route: { tier: 'T1', agentId: agent.id, model: 'model-one', reasoningEffort: 'low', maxBudgetUsd: 25 },
      agent,
      configRevision: 1
    })
    expect(first).toMatchObject({ title: 'First step', attempt: 1, tier: 'T1', status: 'queued' })
    expect(readExecutionLaunchProfile(db, first.assignmentId)).toMatchObject({
      configRevision: 1,
      tier: 'T1',
      modelId: 'model-one',
      reasoningEffort: 'low',
      maxBudgetUsd: 25
    })

    const pending = listPendingSubtasks(db, first.ticketId, 1)
    expect(pending).toEqual([expect.objectContaining({ title: 'Second step', tier: 'T2' })])
    const second = createAssignmentForSubtask(db, pending[0]!.id, {
      tier: 'T2', agentId: agent.id, model: 'model-two', reasoningEffort: 'medium'
    }, agent, 2, 0)
    expect(second).toMatchObject({ title: 'Second step', attempt: 1, tier: 'T2' })

    updateExecutionStatus(db, second.assignmentId, 'failed', null, 'First attempt failed.')
    const retry = createAssignmentForSubtask(db, second.subtaskId, {
      tier: 'T3', agentId: agent.id, model: 'model-three', reasoningEffort: 'high'
    }, agent, 3, 1)
    expect(retry).toMatchObject({ attempt: 2, escalationLevel: 1, tier: 'T3', status: 'queued' })
    expect(readExecutionLaunchProfile(db, retry.assignmentId)).toMatchObject({
      tier: 'T3', modelId: 'model-three', reasoningEffort: 'high'
    })
  })

  it('keeps Router experience out of prompts until a person approves it', () => {
    // Purpose: Verify an experience suggestion is pending by default and enters context only after approval.
    const db = createTemporaryDatabase()
    const project = createProject(db, { name: 'Playbooks', repoPath: 'D:/Playbooks', authorizationMode: 'auto' })
    const ticketId = appendTicketCreatedEvent(db, { projectId: project.id, title: 'Source task', description: '' })
    const rule = createPendingPlaybook(db, {
      projectId: project.id,
      sourceTicketId: ticketId,
      ruleContent: 'Run the focused test before broad validation.'
    })
    expect(rule.status).toBe('pending')
    expect(listApprovedPlaybookRules(db, project.id)).toEqual([])
    expect(listPlaybooks(db, project.id)).toContainEqual(expect.objectContaining({ id: rule.id, status: 'pending' }))

    decidePlaybook(db, rule.id, 'approved')
    expect(listApprovedPlaybookRules(db, project.id)).toEqual([rule.ruleContent])
    expect(listPlaybooks(db, project.id)).toContainEqual(expect.objectContaining({ id: rule.id, status: 'approved' }))
    expect(() => decidePlaybook(db, rule.id, 'rejected')).toThrow(/Only pending/)
  })

  it('edits, pins and deletes approved experience rules through domain events', () => {
    // Purpose: Verify operator-managed playbooks retain approval and pinned injection order.
    const db = createTemporaryDatabase()
    const project = createProject(db, { name: 'Managed rules', repoPath: 'D:/ManagedRules', authorizationMode: 'auto' })
    const ticketId = appendTicketCreatedEvent(db, { projectId: project.id, title: 'Source task', description: '' })
    const first = createPendingPlaybook(db, {
      projectId: project.id,
      sourceTicketId: ticketId,
      ruleContent: 'Run the focused test.'
    })
    const second = createPendingPlaybook(db, {
      projectId: project.id,
      sourceTicketId: ticketId,
      ruleContent: 'Check formatting.'
    })
    decidePlaybook(db, first.id, 'approved')
    decidePlaybook(db, second.id, 'approved')

    const edited = editPlaybook(db, {
      ruleId: first.id,
      ruleContent: 'Run focused tests before broad validation.',
      scopeTags: ['testing', 'verification']
    })
    expect(edited).toMatchObject({
      id: first.id,
      status: 'approved',
      isPinned: false,
      ruleContent: 'Run focused tests before broad validation.',
      scopeTags: ['testing', 'verification']
    })

    setPlaybookPinned(db, first.id, true)
    expect(listApprovedPlaybookRules(db, project.id)).toEqual([
      'Run focused tests before broad validation.',
      'Check formatting.'
    ])
    expect(listPlaybooks(db, project.id)).toContainEqual(expect.objectContaining({ id: first.id, isPinned: true }))

    deletePlaybook(db, first.id)
    expect(listApprovedPlaybookRules(db, project.id)).toEqual(['Check formatting.'])
    expect(listPlaybooks(db, project.id)).not.toContainEqual(expect.objectContaining({ id: first.id }))
    expect((db.prepare('SELECT event_type FROM domain_events WHERE aggregate_id = ? ORDER BY aggregate_version')
      .all(first.id) as Array<{ event_type: string }>).map((row) => row.event_type)).toEqual([
      'repo_playbook.proposed',
      'repo_playbook.decided',
      'repo_playbook.edited',
      'repo_playbook.pin_changed',
      'repo_playbook.deleted'
    ])
  })

  it('lists bounded Router decisions and handoff corrections from the event ledger', () => {
    // Purpose: Verify Router history stays project-scoped and records decisions without prompt contents.
    const db = createTemporaryDatabase()
    const project = createProject(db, { name: 'Router history', repoPath: 'D:/RouterHistory', authorizationMode: 'auto' })
    const ticketId = appendTicketCreatedEvent(db, { projectId: project.id, title: 'History task', description: '' })
    recordRouterHistory(db, {
      projectId: project.id,
      ticketId,
      assignmentId: null,
      kind: 'triage',
      outcome: 'applied',
      summary: 'Split the request into implementation and verification.',
      subtasks: [{ title: 'Implement', tier: 'T2', changed: false }],
      playbookSuggested: false
    })
    recordRouterHistory(db, {
      projectId: project.id,
      ticketId,
      assignmentId: 'a481d6b2-dfb6-4b10-bb0d-9773ec8d3c39',
      kind: 'handoff-review',
      outcome: 'applied',
      summary: 'Adjusted one queued subtask; an experience rule was suggested.',
      subtasks: [{ title: 'Verify', tier: 'T3', changed: true }],
      playbookSuggested: true
    })

    expect(listRouterHistory(db, project.id)).toMatchObject([
      {
        kind: 'handoff-review',
        projectName: 'Router history',
        summary: 'Adjusted one queued subtask; an experience rule was suggested.',
        subtasks: [{ title: 'Verify', tier: 'T3', changed: true }],
        playbookSuggested: true
      },
      {
        kind: 'triage',
        subtasks: [{ title: 'Implement', tier: 'T2', changed: false }]
      }
    ])
    expect(listRouterHistory(db, '7b09fda2-1f9b-4687-9394-e9883d7b62a1')).toEqual([])
    expect(JSON.stringify(listRouterHistory(db, project.id))).not.toContain('instructions')
  })
})

describe('Git worktree lifecycle', () => {
  // Purpose: Verify that every attempt in one ticket continues in its original isolated checkout.
  it('reuses the ticket worktree for follow-up assignments and retries', async () => {
    // Purpose: Exercise the worktree manager against a real temporary Git repository.
    const repositoryPath = mkdtempSync(join(tmpdir(), 'baton-worktree-test-'))
    temporaryPaths.push(repositoryPath)
    execFileSync('git', ['init', '-b', 'main'], { cwd: repositoryPath, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Baton Test'], { cwd: repositoryPath, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'baton-test@example.invalid'], {
      cwd: repositoryPath,
      windowsHide: true
    })
    writeFileSync(join(repositoryPath, 'README.md'), 'test repository\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repositoryPath, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'Initialize test repository'], { cwd: repositoryPath, windowsHide: true, stdio: 'ignore' })

    const manager = new WorktreeManager()
    const first = await manager.create(repositoryPath, 'ticket-123')
    const followUp = await manager.create(repositoryPath, 'ticket-123')

    expect(followUp).toEqual(first)
    expect(await manager.list(repositoryPath)).toContainEqual(first)
  })

  it('reviews tracked and new files, then applies only while the project checkout is clean', async () => {
    // Purpose: Exercise the full patch preview and human-confirmed apply boundary in a real repository.
    const repositoryPath = mkdtempSync(join(tmpdir(), 'baton-diff-review-test-'))
    temporaryPaths.push(repositoryPath)
    execFileSync('git', ['init', '-b', 'main'], { cwd: repositoryPath, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Baton Test'], { cwd: repositoryPath, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'baton-test@example.invalid'], { cwd: repositoryPath, windowsHide: true })
    writeFileSync(join(repositoryPath, 'README.md'), 'before\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repositoryPath, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'Initialize review repository'], { cwd: repositoryPath, windowsHide: true, stdio: 'ignore' })

    const manager = new WorktreeManager()
    const ticketId = 'ticket-review'
    const worktree = await manager.create(repositoryPath, ticketId)
    writeFileSync(join(worktree.path, 'README.md'), 'after\n', 'utf8')
    writeFileSync(join(worktree.path, 'new-file.txt'), 'new content\n', 'utf8')

    const review = await manager.review('assignment-review', repositoryPath, worktree.path, ticketId)
    expect(review).toMatchObject({
      assignmentId: 'assignment-review',
      canApply: true,
      patchTruncated: false,
      files: [
        { path: 'README.md', additions: 1, deletions: 1 },
        { path: 'new-file.txt', additions: 1, deletions: 0 }
      ]
    })
    expect(review.patch).toContain('after')
    expect(await manager.apply(repositoryPath, worktree.path, ticketId)).toBe(2)
    expect(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repositoryPath, encoding: 'utf8' }).trim().split(/\r?\n/))
      .toEqual(['README.md', 'new-file.txt'])
    await expect(manager.apply(repositoryPath, worktree.path, ticketId)).rejects.toThrow(/working tree has changes/)
  })
})

describe('Execution routing loop', () => {
  it('approves queued work, streams terminal I/O, and cancels an active assignment', async () => {
    // Purpose: Exercise operator controls against a real CLI child and managed Git worktree.
    const repositoryPath = mkdtempSync(join(tmpdir(), 'baton-operator-test-'))
    temporaryPaths.push(repositoryPath)
    execFileSync('git', ['init', '-b', 'main'], { cwd: repositoryPath, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Baton Test'], { cwd: repositoryPath, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'baton-test@example.invalid'], { cwd: repositoryPath, windowsHide: true })
    writeFileSync(join(repositoryPath, 'README.md'), 'operator control test\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repositoryPath, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'Initialize operator test repository'], {
      cwd: repositoryPath,
      windowsHide: true,
      stdio: 'ignore'
    })

    const db = createTemporaryDatabase()
    const project = createProject(db, {
      name: 'Operator controls',
      repoPath: repositoryPath,
      authorizationMode: 'observe'
    })
    const configDirectory = mkdtempSync(join(tmpdir(), 'baton-config-test-'))
    temporaryPaths.push(configDirectory)
    const configStore = createConfigStore(join(configDirectory, 'baton-config.json'), () => {})
    const agent = {
      id: 'node-operator-test',
      name: 'Node operator test',
      enabled: true,
      mode: 'headless' as const,
      command: process.execPath,
      argsTemplate: [
        '-e',
        'process.stdout.write("terminal-ready\\n");process.stdin.on("data",data=>{' +
          'if(data.toString().trim()==="finish"){require("node:fs").writeFileSync(' +
          '"terminal-result.txt","completed\\n");process.stdout.write(' +
          'JSON.stringify({type:"result",summary:"terminal input received"})+"\\n");process.exit(0)}})'
      ],
      capabilities: ['code'],
      maxConcurrency: 1,
      timeoutMs: 30000,
      cooldownMs: 0,
      sandboxMode: 'worktree' as const
    }
    configStore.update({ operation: 'upsert-agent', agent })
    const routing = configStore.get().routing
    routing.tiers.T1 = {
      candidates: [{ agentId: agent.id, model: 'node-test', reasoningEffort: 'low' }],
      requireApproval: false
    }
    configStore.update({ operation: 'set-routing', value: routing })
    const service = new ExecutionService(
      db,
      configStore,
      new AssignmentTokenStore(),
      { directory: repositoryPath, entryPath: join(repositoryPath, 'sa-cli.cjs'), dockerDirectory: repositoryPath },
      { persistent: false, put: async () => 'unused', get: () => null, delete: async () => {} }
    )
    const outputByAssignment = new Map<string, string>()
    const unsubscribe = service.onEvent((event) => {
      // Purpose: Collect actual child output so the test waits for readiness before sending input.
      if (event.type !== 'output') return
      outputByAssignment.set(event.assignmentId, (outputByAssignment.get(event.assignmentId) ?? '') + event.text)
    })
    service.setGatewayUrl('http://127.0.0.1:1')

    try {
      const interactive = await service.start({
        projectId: project.id,
        title: 'Interactive terminal task',
        instructions: 'Wait for terminal input.',
        routingMode: 'manual',
        agentId: agent.id,
        tier: 'T1',
        modelId: 'node-test',
        reasoningEffort: 'low'
      })
      expect(interactive.status).toBe('queued')
      service.approve(interactive.assignmentId)
      await vi.waitFor(() => expect(outputByAssignment.get(interactive.assignmentId)).toContain('terminal-ready'))
      await service.writeInput(interactive.assignmentId, 'finish\n')
      await vi.waitFor(() => {
        expect(service.list(100).find((record) => record.assignmentId === interactive.assignmentId)?.status)
          .toBe('completed')
      }, { timeout: 30000 })
      expect(outputByAssignment.get(interactive.assignmentId)).toContain('terminal input received')
      const diff = await service.reviewDiff(interactive.assignmentId)
      expect(diff).toMatchObject({
        canApply: true,
        files: [{ path: 'terminal-result.txt', additions: 1, deletions: 0 }]
      })
      expect(await service.applyDiff(interactive.assignmentId)).toMatchObject({ appliedFiles: 1 })
      expect(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repositoryPath, encoding: 'utf8' }))
        .toContain('terminal-result.txt')

      const cancellable = await service.start({
        projectId: project.id,
        title: 'Cancellable terminal task',
        instructions: 'Wait until the operator cancels this task.',
        routingMode: 'manual',
        agentId: agent.id,
        tier: 'T1',
        modelId: 'node-test',
        reasoningEffort: 'low'
      })
      service.approve(cancellable.assignmentId)
      await vi.waitFor(() => expect(outputByAssignment.get(cancellable.assignmentId)).toContain('terminal-ready'))
      expect(await service.cancel(cancellable.assignmentId)).toMatchObject({ status: 'cancelled' })
    } finally {
      unsubscribe()
      await service.close()
      configStore.close()
    }
  }, 30_000)

  // Purpose: Verify tier escalation, sequential worktree reuse, handoff review, and approved guidance injection.
  it('escalates a failed attempt, completes reviewed subtasks, and injects approved guidance', async () => {
    // Purpose: Exercise the Phase 3 loop with real SQLite, Git, Node processes, and loopback HTTP.
    const repositoryPath = mkdtempSync(join(tmpdir(), 'baton-routing-test-'))
    temporaryPaths.push(repositoryPath)
    execFileSync('git', ['init', '-b', 'main'], { cwd: repositoryPath, windowsHide: true, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Baton Test'], { cwd: repositoryPath, windowsHide: true })
    execFileSync('git', ['config', 'user.email', 'baton-test@example.invalid'], { cwd: repositoryPath, windowsHide: true })
    writeFileSync(join(repositoryPath, 'README.md'), 'test repository\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repositoryPath, windowsHide: true })
    execFileSync('git', ['commit', '-m', 'Initialize test repository'], { cwd: repositoryPath, windowsHide: true, stdio: 'ignore' })

    const db = createTemporaryDatabase()
    const project = createProject(db, { name: 'Router loop', repoPath: repositoryPath, authorizationMode: 'auto' })
    const configDirectory = mkdtempSync(join(tmpdir(), 'baton-config-test-'))
    temporaryPaths.push(configDirectory)
    const configStore = createConfigStore(join(configDirectory, 'baton-config.json'), () => {})
    const attemptMarker = JSON.stringify(join(configDirectory, 'agent-attempt'))
    const agentScript = `const fs=require("node:fs");const marker=${attemptMarker};if(!fs.existsSync(marker)){fs.writeFileSync(marker,"failed");process.exit(1)}process.stdout.write(JSON.stringify({type:"result",summary:process.argv.at(-1)})+"\\n")`
    const agent = {
      id: 'node-test-agent',
      name: 'Node test agent',
      enabled: true,
      mode: 'headless' as const,
      command: process.execPath,
      argsTemplate: ['-e', agentScript],
      capabilities: ['code', 'test'],
      maxConcurrency: 1,
      timeoutMs: 30000,
      cooldownMs: 0,
      sandboxMode: 'worktree' as const
    }
    configStore.update({ operation: 'upsert-agent', agent })
    const escalationAgent = {
      ...agent,
      id: 'node-test-escalation-agent',
      name: 'Node test escalation agent',
      argsTemplate: [
        '-e',
        'require("node:fs").writeFileSync("escalation-agent.txt","handled by the T2 Agent\\n");' +
          'process.stdout.write(JSON.stringify({type:"result",summary:process.argv.at(-1)})+"\\n")'
      ]
    }
    configStore.update({ operation: 'upsert-agent', agent: escalationAgent })
    const ruleContent = 'Run the focused test before broad validation.'
    const routerResponses: unknown[] = [
      {
        summary: 'Implement, then verify.',
        subtasks: [
          { title: 'Implement', instructions: 'Implement the first change.', tier: 'T1' },
          { title: 'Verify', instructions: 'Verify the first change.', tier: 'T1' }
        ]
      },
      {
        pendingSubtasks: [{ title: 'Review revised', instructions: 'Run focused checks.', tier: 'T2' }],
        playbookRule: ruleContent
      },
      {
        pendingSubtasks: [{ title: 'Review revised', instructions: 'Run focused checks.', tier: 'T2' }],
        playbookRule: null
      },
      { pendingSubtasks: [], playbookRule: null },
      {
        summary: 'Apply approved guidance.',
        subtasks: [{ title: 'Next task', instructions: 'Use the repository guidance.', tier: 'T1' }]
      },
      { pendingSubtasks: [], playbookRule: null }
    ]
    const requests: Array<{ body: { messages: Array<{ content: string }> } }> = []
    const server = createServer((request, response) => {
      // Purpose: Record each Router prompt and return its matching OpenAI-compatible structured response.
      let requestBody = ''
      request.on('data', (chunk: Buffer) => {
        // Purpose: Collect the bounded test request for prompt assertions.
        requestBody += chunk.toString('utf8')
      })
      request.on('end', () => {
        // Purpose: Advance through the plan and handoff fixtures in request order.
        requests.push({ body: JSON.parse(requestBody) as { messages: Array<{ content: string }> } })
        const output = routerResponses[requests.length - 1]
        response.writeHead(output ? 200 : 500, { 'content-type': 'application/json' })
        response.end(JSON.stringify(output ? { choices: [{ message: { content: JSON.stringify(output) } }] } : {}))
      })
    })
    let service: ExecutionService | null = null
    try {
      await new Promise<void>((resolve) => {
        // Purpose: Bind the test Router to an ephemeral loopback-only port.
        server.listen(0, '127.0.0.1', resolve)
      })
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Router test server did not bind a TCP port.')
      configStore.update({
        operation: 'set-router',
        value: {
          ...configStore.get().router,
          llmConfig: {
            provider: 'ollama',
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            model: 'router-test',
            temperature: 0
          }
        }
      })
      const routing = configStore.get().routing
      for (const tier of ['T1', 'T2'] as const) {
        routing.tiers[tier] = {
          candidates: [{
            agentId: tier === 'T1' ? agent.id : escalationAgent.id,
            model: `${tier}-model`,
            reasoningEffort: 'low'
          }],
          requireApproval: false
        }
      }
      routing.escalationPolicy = { maxFailuresBeforeEscalate: 1, maxEscalations: 1 }
      configStore.update({ operation: 'set-routing', value: routing })
      service = new ExecutionService(
        db,
        configStore,
        new AssignmentTokenStore(),
        { directory: repositoryPath, entryPath: join(repositoryPath, 'sa-cli.cjs'), dockerDirectory: repositoryPath },
        { persistent: false, put: async () => 'unused', get: () => null, delete: async () => {} }
      )
      service.setGatewayUrl('http://127.0.0.1:1')

      const firstTicket = await service.start({
        projectId: project.id,
        title: 'First task',
        instructions: 'Implement and verify a change.',
        routingMode: 'automatic'
      })
      await vi.waitFor(() => {
        // Purpose: Wait for the first ticket's second reviewed subtask to reach terminal completion.
        expect(db.prepare('SELECT status FROM tickets WHERE id = ?').get(firstTicket.ticketId)).toMatchObject({ status: 'completed' })
      }, { timeout: 30000 })
      const firstRouterHistory = listRouterHistory(db, project.id).filter((entry) => entry.ticketId === firstTicket.ticketId)
      expect(firstRouterHistory.some((entry) => entry.kind === 'triage')).toBe(true)
      expect(firstRouterHistory.some((entry) => entry.kind === 'handoff-review' &&
        entry.subtasks.some((subtask) => subtask.title === 'Review revised' && subtask.changed))).toBe(true)
      const firstAssignments = db.prepare(`
        SELECT a.id AS assignmentId, a.agent_id AS agentId, s.sequence, s.title, a.attempt, a.status, a.tier,
          a.worktree_path AS worktreePath
        FROM assignments a JOIN subtasks s ON s.id = a.subtask_id
        WHERE s.ticket_id = ? ORDER BY s.sequence, a.attempt
      `).all(firstTicket.ticketId) as Array<{
        assignmentId: string
        agentId: string
        sequence: number
        title: string
        attempt: number
        status: string
        tier: string
        worktreePath: string | null
      }>
      expect(firstAssignments).toMatchObject([
        { sequence: 1, title: 'Implement', attempt: 1, status: 'failed', tier: 'T1', agentId: agent.id },
        { sequence: 1, title: 'Implement', attempt: 2, status: 'completed', tier: 'T2', agentId: escalationAgent.id },
        {
          sequence: 2,
          title: 'Review revised',
          attempt: 1,
          status: 'completed',
          tier: 'T2',
          agentId: escalationAgent.id
        }
      ])
      expect(firstAssignments[0]?.worktreePath).toBeTruthy()
      expect(new Set(firstAssignments.map((assignment) => assignment.worktreePath)).size).toBe(1)
      expect(readFileSync(join(firstAssignments[0]!.worktreePath!, 'escalation-agent.txt'), 'utf8'))
        .toContain('handled by the T2 Agent')
      const efficiency = listAgentEfficiency(db, project.id)
      expect(efficiency).toContainEqual(expect.objectContaining({
        tier: 'T1', agentId: agent.id, attempts: 1, finishedAttempts: 1, successfulAttempts: 0, unknownCostCount: 1
      }))
      expect(efficiency).toContainEqual(expect.objectContaining({
        tier: 'T2', agentId: escalationAgent.id, attempts: 2, finishedAttempts: 2, successfulAttempts: 2,
        firstPassSuccesses: 1, escalatedAttempts: 1, unknownCostCount: 2
      }))
      expect(() => service!.escalateToNextTier(firstAssignments[0]!.assignmentId)).toThrow(/newer attempt already exists/)
      const pendingRule = listPlaybooks(db, project.id).find((rule) => rule.ruleContent === ruleContent)
      expect(pendingRule?.status).toBe('pending')
      decidePlaybook(db, pendingRule!.id, 'approved')
      expect(listApprovedPlaybookRules(db, project.id)).toContain(ruleContent)

      const secondTicket = await service.start({
        projectId: project.id,
        title: 'Second task',
        instructions: 'Use prior repository guidance.',
        routingMode: 'automatic'
      })
      await vi.waitFor(() => {
        // Purpose: Wait for the later ticket to finish after approved guidance reaches its Agent prompt.
        expect(db.prepare('SELECT status FROM tickets WHERE id = ?').get(secondTicket.ticketId)).toMatchObject({ status: 'completed' })
      }, { timeout: 30000 })

      db.prepare("UPDATE projects SET authorization_mode = 'observe' WHERE id = ?").run(project.id)
      const manuallyFailed = await service.start({
        projectId: project.id,
        title: 'Manual escalation task',
        instructions: 'Create a manual escalation attempt.',
        routingMode: 'manual',
        agentId: agent.id,
        tier: 'T1',
        modelId: 'manual-test-model',
        reasoningEffort: 'low'
      })
      updateExecutionStatus(db, manuallyFailed.assignmentId, 'failed', null, 'Test failure before manual escalation.')
      const manuallyEscalated = service.escalateToNextTier(manuallyFailed.assignmentId)
      expect(manuallyEscalated).toMatchObject({
        status: 'queued', tier: 'T2', agentId: escalationAgent.id, escalationLevel: 1
      })
      expect(() => service!.escalateToNextTier(manuallyFailed.assignmentId)).toThrow(/newer attempt already exists/)

      expect(requests).toHaveLength(6)
      expect(requests[4]?.body.messages.at(-1)?.content).toContain(ruleContent)
      const secondHandoff = db.prepare(`
        SELECT a.handoff_packet_json AS packetJson
        FROM assignments a JOIN subtasks s ON s.id = a.subtask_id
        WHERE s.ticket_id = ? ORDER BY a.created_at DESC LIMIT 1
      `).get(secondTicket.ticketId) as { packetJson: string }
      expect(JSON.parse(secondHandoff.packetJson)).toMatchObject({
        summary: expect.stringContaining(ruleContent),
        metrics: { reportedCostUsd: null }
      })
    } finally {
      await service?.close()
      configStore.close()
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          // Purpose: Release the loopback server after the complete execution lifecycle.
          server.close((error) => error ? reject(error) : resolve())
        })
      }
    }
  })
})
