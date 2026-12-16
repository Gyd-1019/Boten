import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  Activity,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  CircleAlert,
  Database,
  FolderGit2,
  GitBranch,
  Gauge,
  Play,
  Save,
  Send,
  TerminalSquare,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  X,
  Workflow
} from 'lucide-react'
import type { AgentConfig, AppConfig, ExecutionTier, GovernanceMode, ReasoningEffort } from '../shared/config-schema'
import type { MigrationStatus, ProjectRecord } from '../shared/contracts'
import type { AgentPreset, AgentProbeResult, AssignmentDiffReview, ExecutionEvent, ExecutionRecord } from '../shared/execution-contracts'
import RouterStudio from './RouterStudio'
import ExperienceEfficiency from './ExperienceEfficiency'

type WorkbenchId = 'operations' | 'router' | 'agents' | 'experience'

const workbenchCopy: Record<WorkbenchId, { label: string; eyebrow: string; description: string }> = {
  operations: {
    label: 'Operations room',
    eyebrow: 'CONTROL PLANE / OPERATIONS',
    description: 'Plan work, approve dispatch, follow live Agent output, and review completed changes.'
  },
  router: {
    label: 'Router Studio',
    eyebrow: 'CONTROL PLANE / ROUTER',
    description: 'Configure Router transport, credentials, model, and planning instructions.'
  },
  agents: {
    label: 'Agents and routes',
    eyebrow: 'CONTROL PLANE / ROUTING',
    description: 'Manage local Agent adapters and the T1–T4 route matrix.'
  },
  experience: {
    label: 'Experience and efficiency',
    eyebrow: 'CONTROL PLANE / EXPERIENCE',
    description: 'Review repository guidance and compare measured Agent outcomes.'
  }
}

const modes: Array<{ id: GovernanceMode; title: string; description: string }> = [
  { id: 'off', title: 'Off', description: 'Planning only. No agent execution.' },
  { id: 'observe', title: 'Observe', description: 'Require approval before execution.' },
  { id: 'auto', title: 'Auto', description: 'Allow approved workflows to run.' }
]

function App() {
  // Purpose: Coordinate four desktop workbenches and their main-process data subscriptions.
  const [activeWorkbench, setActiveWorkbench] = useState<WorkbenchId>('operations')
  const [config, setConfig] = useState<AppConfig | null>(null)
  const [migration, setMigration] = useState<MigrationStatus | null>(null)
  const [projects, setProjects] = useState<ProjectRecord[]>([])
  const [presets, setPresets] = useState<AgentPreset[]>([])
  const [executions, setExecutions] = useState<ExecutionRecord[]>([])
  const [executionEvents, setExecutionEvents] = useState<ExecutionEvent[]>([])
  const [selectedProjectId, setSelectedProjectId] = useState('')
  const [selectedAgentId, setSelectedAgentId] = useState('')
  const [routingMode, setRoutingMode] = useState<'automatic' | 'manual'>('automatic')
  const [selectedExecutionId, setSelectedExecutionId] = useState('')
  const [diffReview, setDiffReview] = useState<AssignmentDiffReview | null>(null)
  const [diffPending, setDiffPending] = useState(false)
  const [pendingAsk, setPendingAsk] = useState<Extract<ExecutionEvent, { type: 'ask' }> | null>(null)
  const [askAnswer, setAskAnswer] = useState('')
  const [agentPresetId, setAgentPresetId] = useState('codex-cli')
  const [agentName, setAgentName] = useState('Codex CLI')
  const [agentCommand, setAgentCommand] = useState('codex')
  const [agentArgsTemplate, setAgentArgsTemplate] = useState('exec\n--json\n{prompt}')
  const [agentModelFlag, setAgentModelFlag] = useState('--model')
  const [agentReasoningFlag, setAgentReasoningFlag] = useState('--reasoning')
  const [agentMode, setAgentMode] = useState<'headless' | 'pty'>('headless')
  const [agentSandbox, setAgentSandbox] = useState<'worktree' | 'docker'>('worktree')
  const [dockerImage, setDockerImage] = useState('')
  const [agentEnabled, setAgentEnabled] = useState(true)
  const [probeResult, setProbeResult] = useState<AgentProbeResult | null>(null)
  const [taskTitle, setTaskTitle] = useState('')
  const [taskInstructions, setTaskInstructions] = useState('')
  const [taskModel, setTaskModel] = useState('gpt-5-codex')
  const [taskTier, setTaskTier] = useState<ExecutionTier>('T2')
  const [taskReasoning, setTaskReasoning] = useState<ReasoningEffort>('high')
  const [terminalInput, setTerminalInput] = useState('')
  const [projectName, setProjectName] = useState('')
  const [repoPath, setRepoPath] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const importInput = useRef<HTMLInputElement>(null)
  const selectedExecution = executions.find((execution) => execution.assignmentId === selectedExecutionId)
  const selectedProject = projects.find((project) => project.id === selectedProjectId)
  const activeAsk = pendingAsk?.assignmentId === selectedExecutionId ? pendingAsk : null
  const selectedOutput = executionEvents.filter((executionEvent) => {
    // Purpose: Restrict the terminal view to output from its selected assignment.
    return 'assignmentId' in executionEvent && executionEvent.assignmentId === selectedExecutionId && executionEvent.type === 'output'
  })
  const selectedProgress = [...executionEvents].reverse().find((executionEvent) => {
    // Purpose: Find the latest visible progress event for the selected assignment.
    return 'assignmentId' in executionEvent && executionEvent.assignmentId === selectedExecutionId && executionEvent.type === 'progress'
  })
  const selectedHandoff = selectedExecution?.handoffPacket
    ? { type: 'handoff' as const, assignmentId: selectedExecution.assignmentId, packet: selectedExecution.handoffPacket }
    : [...executionEvents].reverse().find((executionEvent) => {
        // Purpose: Use the live packet until the persisted assignment projection is refreshed.
        return 'assignmentId' in executionEvent && executionEvent.assignmentId === selectedExecutionId && executionEvent.type === 'handoff'
      })

  useEffect(() => {
    // Purpose: Load initial state, then subscribe to committed config revisions.
    let active = true
    void refreshWorkspace(active)
    const unsubscribe = window.baton.onConfigRevision((nextConfig) => {
      // Purpose: Reflect every committed configuration revision without polling.
      if (!active) return
      setConfig(nextConfig)
      setNotice(`Configuration revision ${nextConfig.revision} is live.`)
    })
    const unsubscribeExecution = window.baton.onExecutionEvent((executionEvent) => {
      // Purpose: Keep bounded live assignment output and status synchronized with persisted records.
      setExecutionEvents((current) => [...current.slice(-199), executionEvent])
      if (executionEvent.type === 'state') {
        setExecutions((current) => current.map((record) => {
          // Purpose: Update only the assignment whose lifecycle event arrived.
          if (record.assignmentId !== executionEvent.assignmentId) return record
          return { ...record, status: executionEvent.status, worktreePath: executionEvent.worktreePath }
        }))
        void window.baton.listExecutions().then(setExecutions).catch((caught: unknown) => {
          // Purpose: Refresh newly created retry and follow-up assignments from their durable projections.
          setError(errorMessage(caught))
        })
      }
      if (executionEvent.type === 'ask') setPendingAsk(executionEvent)
    })
    return () => {
      // Purpose: Prevent state updates after the integration surface is unmounted.
      active = false
      unsubscribe()
      unsubscribeExecution()
    }
  }, [])

  async function refreshWorkspace(active = true): Promise<void> {
    // Purpose: Fetch configuration, migration state, and project projections through IPC.
    try {
      const [nextConfig, nextMigration, nextProjects, nextPresets, nextExecutions] = await Promise.all([
        window.baton.getConfig(),
        window.baton.getMigrationStatus(),
        window.baton.listProjects(),
        window.baton.getAgentPresets(),
        window.baton.listExecutions()
      ])
      if (!active) return
      setConfig(nextConfig)
      setMigration(nextMigration)
      setProjects(nextProjects)
      setPresets(nextPresets)
      setExecutions(nextExecutions)
      if (!selectedProjectId && nextProjects[0]) setSelectedProjectId(nextProjects[0].id)
      const configuredAgent = nextConfig.agents.find((agent) => agent.enabled) ?? nextConfig.agents[0]
      if (!selectedAgentId && configuredAgent) setSelectedAgentId(configuredAgent.id)
      if (configuredAgent) {
        setAgentPresetId(configuredAgent.id)
        setAgentName(configuredAgent.name)
        setAgentCommand(configuredAgent.command)
        setAgentArgsTemplate(configuredAgent.argsTemplate.join('\n'))
        setAgentModelFlag(configuredAgent.modelFlag ?? '')
        setAgentReasoningFlag(configuredAgent.reasoningFlag ?? '')
        setAgentMode(configuredAgent.mode)
        setAgentSandbox(configuredAgent.sandboxMode)
        setDockerImage(configuredAgent.sandboxMode === 'docker' ? configuredAgent.dockerImage : '')
        setAgentEnabled(configuredAgent.enabled)
      }
      if (!configuredAgent && nextPresets[0]) {
        setAgentPresetId(nextPresets[0].id)
        setAgentName(nextPresets[0].agent.name)
        setAgentCommand(nextPresets[0].agent.command)
        setAgentArgsTemplate(nextPresets[0].agent.argsTemplate.join('\n'))
        setAgentModelFlag(nextPresets[0].agent.modelFlag ?? '')
        setAgentReasoningFlag(nextPresets[0].agent.reasoningFlag ?? '')
      }
      setError('')
    } catch (caught) {
      if (active) setError(errorMessage(caught))
    }
  }

  async function handleModeChange(mode: GovernanceMode): Promise<void> {
    // Purpose: Persist the selected governance mode and report the committed revision.
    setPending(true)
    setError('')
    try {
      const nextConfig = await window.baton.updateConfig({ operation: 'set-default-mode', value: mode })
      setConfig(nextConfig)
      setNotice(`Configuration revision ${nextConfig.revision} is live.`)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setPending(false)
    }
  }

  function handlePresetChange(event: ChangeEvent<HTMLSelectElement>): void {
    // Purpose: Load the selected built-in CLI profile into the editable agent form.
    const agentId = event.currentTarget.value
    const agent = config?.agents.find((item) => item.id === agentId) ?? presets.find((item) => item.id === agentId)?.agent
    if (!agent) return
    setAgentPresetId(agent.id)
    setAgentName(agent.name)
    setAgentCommand(agent.command)
    setAgentArgsTemplate(agent.argsTemplate.join('\n'))
    setAgentModelFlag(agent.modelFlag ?? '')
    setAgentReasoningFlag(agent.reasoningFlag ?? '')
    setAgentMode(agent.mode)
    setAgentSandbox(agent.sandboxMode)
    setDockerImage(agent.sandboxMode === 'docker' ? agent.dockerImage : '')
    setAgentEnabled(agent.enabled)
    setProbeResult(null)
  }

  function buildAgentDraft(): AgentConfig | null {
    // Purpose: Assemble one renderer draft from the chosen preset and visible profile fields.
    const preset = presets.find((item) => item.id === agentPresetId)?.agent
    const currentAgent = config?.agents.find((agent) => agent.id === agentPresetId) ?? preset
    if (!currentAgent) return null
    const draft = {
      ...currentAgent,
      name: agentName.trim(),
      command: agentCommand.trim(),
      enabled: agentEnabled,
      mode: agentMode,
      modelFlag: agentModelFlag.trim(),
      reasoningFlag: agentReasoningFlag.trim(),
      argsTemplate: agentArgsTemplate.split(/\r?\n/).filter((argument) => argument.length > 0)
    }
    if (agentSandbox === 'docker') return { ...draft, sandboxMode: 'docker', dockerImage: dockerImage.trim() }
    return { ...draft, sandboxMode: 'worktree' }
  }

  async function handleSaveAgent(event: FormEvent<HTMLFormElement>): Promise<void> {
    // Purpose: Save a configured CLI profile and update the task selector from its committed revision.
    event.preventDefault()
    const agent = buildAgentDraft()
    if (!agent) return
    setPending(true)
    setError('')
    try {
      const nextConfig = await window.baton.saveAgent(agent)
      setConfig(nextConfig)
      setSelectedAgentId(agent.id)
      setNotice(`Agent profile saved at configuration revision ${nextConfig.revision}.`)
      setProbeResult(null)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setPending(false)
    }
  }

  async function handleProbeAgent(): Promise<void> {
    // Purpose: Check the selected command or Docker image before assigning work to it.
    const agent = buildAgentDraft()
    if (!agent) return
    setPending(true)
    try {
      const result = await window.baton.probeAgent(agent)
      setProbeResult(result)
      setNotice(result.message)
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setPending(false)
    }
  }

  async function handleRemoveAgent(agentId: string): Promise<void> {
    // Purpose: Remove a CLI profile from hot configuration without changing queued snapshots.
    setPending(true)
    try {
      const nextConfig = await window.baton.removeAgent(agentId)
      setConfig(nextConfig)
      setSelectedAgentId(nextConfig.agents.find((agent) => agent.enabled)?.id ?? '')
      setNotice(`Agent profile removed at configuration revision ${nextConfig.revision}.`)
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setPending(false)
    }
  }

  async function handleStartExecution(event: FormEvent<HTMLFormElement>): Promise<void> {
    // Purpose: Submit a task through automatic Router planning or an explicit manual route.
    event.preventDefault()
    setPending(true)
    setError('')
    try {
      const record = routingMode === 'automatic'
        ? await window.baton.startExecution({
            projectId: selectedProjectId,
            title: taskTitle,
            instructions: taskInstructions,
            routingMode: 'automatic'
          })
        : await window.baton.startExecution({
            projectId: selectedProjectId,
            title: taskTitle,
            instructions: taskInstructions,
            routingMode: 'manual',
            agentId: selectedAgentId,
            tier: taskTier,
            modelId: taskModel,
            reasoningEffort: taskReasoning
          })
      setExecutions((current) => [record, ...current.filter((item) => item.assignmentId !== record.assignmentId)])
      setSelectedExecutionId(record.assignmentId)
      setDiffReview(null)
      setTaskTitle('')
      setTaskInstructions('')
      setNotice(record.status === 'queued'
        ? 'Task planned; the first assignment is waiting for approval.'
        : 'Task planned and accepted by the local scheduler.')
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setPending(false)
    }
  }

  async function handleApproveExecution(assignmentId: string): Promise<void> {
    // Purpose: Approve one queued assignment and reflect the scheduler's returned state.
    try {
      const record = await window.baton.approveExecution(assignmentId)
      setExecutions((current) => current.map((item) => item.assignmentId === assignmentId ? record : item))
      setSelectedExecutionId(assignmentId)
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  async function handleCancelExecution(assignmentId: string): Promise<void> {
    // Purpose: Stop one queued or active assignment and refresh its durable terminal state.
    try {
      const record = await window.baton.cancelExecution(assignmentId)
      setExecutions((current) => current.map((item) => item.assignmentId === assignmentId ? record : item))
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  async function handleEscalateExecution(assignment: ExecutionRecord): Promise<void> {
    // Purpose: Request a human-confirmed new attempt at the next configured tier.
    const nextTier: Record<ExecutionTier, ExecutionTier | null> = { T1: 'T2', T2: 'T3', T3: 'T4', T4: null }
    const tier = assignment.tier ? nextTier[assignment.tier] : null
    if (!tier || !window.confirm(`Create a new ${tier} attempt for “${assignment.title}”?`)) return
    try {
      const record = await window.baton.escalateExecution(assignment.assignmentId)
      setExecutions((current) => [record, ...current.filter((item) => item.assignmentId !== record.assignmentId)])
      setSelectedExecutionId(record.assignmentId)
      setDiffReview(null)
      setNotice(`A ${record.tier} attempt was created under the configured approval policy.`)
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  async function handleReviewDiff(assignmentId: string): Promise<void> {
    // Purpose: Load the bounded diff and its apply eligibility for one stopped assignment.
    setDiffPending(true)
    try {
      setDiffReview(await window.baton.reviewExecutionDiff(assignmentId))
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setDiffPending(false)
    }
  }

  async function handleApplyDiff(assignmentId: string): Promise<void> {
    // Purpose: Ask for explicit approval before applying the reviewed patch to the project checkout.
    if (!window.confirm('Apply the reviewed changes to the project working tree? The changes will be staged, not committed.')) return
    setDiffPending(true)
    try {
      const result = await window.baton.applyExecutionDiff(assignmentId)
      setDiffReview(null)
      setNotice(`${result.appliedFiles} reviewed file changes were staged in the project working tree.`)
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setDiffPending(false)
    }
  }

  async function handleTerminalSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    // Purpose: Send one line of operator input to the selected active agent process.
    event.preventDefault()
    if (!selectedExecutionId || !terminalInput) return
    try {
      await window.baton.writeAgentInput(selectedExecutionId, `${terminalInput}\n`)
      setTerminalInput('')
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  async function handleAskSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    // Purpose: Resolve the agent's pending ask callback with the operator's answer.
    event.preventDefault()
    if (!pendingAsk || !askAnswer.trim()) return
    try {
      await window.baton.replyToAgentAsk(pendingAsk.assignmentId, pendingAsk.askId, askAnswer)
      setPendingAsk(null)
      setAskAnswer('')
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  async function handleExport(): Promise<void> {
    // Purpose: Download a portable config snapshot returned by the redacting main-process API.
    try {
      const json = await window.baton.exportConfig()
      const objectUrl = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
      const anchor = document.createElement('a')
      anchor.href = objectUrl
      anchor.download = 'baton-config.json'
      anchor.click()
      URL.revokeObjectURL(objectUrl)
      setNotice('Configuration exported without credential references.')
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  async function handleImportChange(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    // Purpose: Validate and activate a selected configuration file through the main process.
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file) return
    try {
      const nextConfig = await window.baton.importConfig(await file.text())
      setConfig(nextConfig)
      setNotice(`Imported configuration revision ${nextConfig.revision}.`)
      setError('')
    } catch (caught) {
      setError(errorMessage(caught))
    }
  }

  function handleOpenImport(): void {
    // Purpose: Open the native file picker for a JSON configuration import.
    importInput.current?.click()
  }

  function handleProjectNameChange(event: ChangeEvent<HTMLInputElement>): void {
    // Purpose: Keep the project name field synchronized with form input.
    setProjectName(event.currentTarget.value)
  }

  function handleRepoPathChange(event: ChangeEvent<HTMLInputElement>): void {
    // Purpose: Keep the local repository path field synchronized with form input.
    setRepoPath(event.currentTarget.value)
  }

  async function handleCreateProject(event: FormEvent<HTMLFormElement>): Promise<void> {
    // Purpose: Create a project through typed IPC and refresh the SQLite projection list.
    event.preventDefault()
    setPending(true)
    setError('')
    try {
      const project = await window.baton.createProject({
        name: projectName,
        repoPath,
        authorizationMode: 'observe'
      })
      setProjects((currentProjects) => {
        // Purpose: Add the returned projection without waiting for a second database round trip.
        return [...currentProjects, project]
      })
      setProjectName('')
      setRepoPath('')
      setNotice(`Project “${project.name}” recorded in the event ledger.`)
    } catch (caught) {
      setError(errorMessage(caught))
    } finally {
      setPending(false)
    }
  }

  function handleRefresh(): void {
    // Purpose: Refresh all read models after a user-requested sync.
    void refreshWorkspace()
  }

  const migrationReady = migration?.isUpToDate ?? false
  const currentWorkbench = workbenchCopy[activeWorkbench]

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-lockup">
          <div className="brand-mark"><Workflow size={18} strokeWidth={2.2} /></div>
          <div>
            <div className="brand-name">baton</div>
            <div className="brand-caption">LOCAL CONTROL PLANE</div>
          </div>
        </div>
        <div className="sidebar-divider" />
        <div className="nav-caption">WORKSPACE</div>
        <nav className="workbench-nav" aria-label="Baton workbenches">
          <button className={`nav-item ${activeWorkbench === 'operations' ? 'active' : ''}`} type="button" aria-current={activeWorkbench === 'operations' ? 'page' : undefined} onClick={() => setActiveWorkbench('operations')}>
            <Activity size={16} /><span>Operations room</span>
          </button>
          <button className={`nav-item ${activeWorkbench === 'router' ? 'active' : ''}`} type="button" aria-current={activeWorkbench === 'router' ? 'page' : undefined} onClick={() => setActiveWorkbench('router')}>
            <Workflow size={16} /><span>Router Studio</span>
          </button>
          <button className={`nav-item ${activeWorkbench === 'agents' ? 'active' : ''}`} type="button" aria-current={activeWorkbench === 'agents' ? 'page' : undefined} onClick={() => setActiveWorkbench('agents')}>
            <TerminalSquare size={16} /><span>Agents and routes</span>
          </button>
          <button className={`nav-item ${activeWorkbench === 'experience' ? 'active' : ''}`} type="button" aria-current={activeWorkbench === 'experience' ? 'page' : undefined} onClick={() => setActiveWorkbench('experience')}>
            <Gauge size={16} /><span>Experience and efficiency</span>
          </button>
        </nav>
        <div className="sidebar-bottom">
          <div className="local-state"><span className="live-dot" />Local runtime</div>
          <div className="version-line">BATON · CONTROL PLANE</div>
        </div>
      </aside>

      <main className="main-area">
        <header className="topbar">
          <div className="breadcrumb"><span>Workspace</span><span className="breadcrumb-slash">/</span><strong>{currentWorkbench.label}</strong></div>
          <div className="topbar-actions">
            <div className="runtime-pill"><span className="live-dot" />DESKTOP · LOCAL</div>
            <button className="icon-button" aria-label="Refresh status" title="Refresh status" onClick={handleRefresh}>
              <RefreshCw size={15} />
            </button>
          </div>
        </header>

        <div className="page-content">
          <section className="page-heading">
            <div>
              <div className="eyebrow">{currentWorkbench.eyebrow}</div>
              <h1>{currentWorkbench.label}</h1>
              <p>{currentWorkbench.description}</p>
            </div>
            <div className="revision-indicator">
              <Activity size={15} />
              <span>CONFIG REVISION</span>
              <strong>{config ? `#${config.revision}` : '—'}</strong>
              <i />
            </div>
          </section>

          {error && <div className="message error-message"><CircleAlert size={16} /><span>{error}</span></div>}
          {notice && !error && <div className="message notice-message"><Check size={16} /><span>{notice}</span></div>}

          {activeWorkbench === 'operations' && <>
          <section className="status-strip" aria-label="System status">
            <div className="status-item">
              <div className="status-icon database-icon"><Database size={16} /></div>
              <div><span className="status-label">DATABASE MIGRATIONS</span><strong>{migrationReady ? 'Up to date' : 'Checking'}</strong></div>
              <span className={`status-badge ${migrationReady ? 'good' : 'pending'}`}>{migration ? `v${migration.currentVersion} / v${migration.latestVersion}` : 'WAIT'}</span>
            </div>
            <div className="status-item">
              <div className="status-icon security-icon"><ShieldCheck size={16} /></div>
              <div><span className="status-label">DEFAULT GOVERNANCE</span><strong>{config?.governance.defaultMode ?? 'Loading'}</strong></div>
              <span className="status-badge neutral">LIVE</span>
            </div>
            <div className="status-item">
              <div className="status-icon project-icon"><FolderGit2 size={16} /></div>
              <div><span className="status-label">REGISTERED PROJECTS</span><strong>{projects.length}</strong></div>
              <span className="status-badge neutral">LOCAL</span>
            </div>
          </section>

          <div className="workspace-grid">
            <section className="settings-section">
              <div className="section-header">
                <div className="section-icon"><SlidersHorizontal size={17} /></div>
                <div>
                  <h2>Execution governance</h2>
                  <p>Changes apply immediately to subsequent work.</p>
                </div>
              </div>
              <div className="mode-list" role="radiogroup" aria-label="Default governance mode">
                {modes.map((mode) => {
                  // Purpose: Render one accessible governance choice.
                  return (
                    <button
                      className={`mode-option ${config?.governance.defaultMode === mode.id ? 'selected' : ''}`}
                      key={mode.id}
                      role="radio"
                      aria-checked={config?.governance.defaultMode === mode.id}
                      disabled={pending || !config}
                      onClick={() => {
                        // Purpose: Apply the selected governance mode.
                        void handleModeChange(mode.id)
                      }}
                    >
                      <span className="mode-radio"><i /></span>
                      <span className="mode-copy"><strong>{mode.title}</strong><small>{mode.description}</small></span>
                      {config?.governance.defaultMode === mode.id && <Check className="mode-check" size={16} />}
                    </button>
                  )
                })}
              </div>

              <div className="setting-divider" />
              <div className="setting-row">
                <div><strong>Router driver</strong><small>Selected decision interface</small></div>
                <span className="value-chip">{config?.router.driver ?? 'Loading'}</span>
              </div>
              <div className="setting-row">
                <div><strong>Routing strategy</strong><small>Candidate selection preference</small></div>
                <span className="value-chip">{config?.router.strategyPreset ?? 'Loading'}</span>
              </div>
              <div className="setting-row">
                <div><strong>Parallel assignments</strong><small>Maximum active work slots</small></div>
                <span className="value-chip">{config?.governance.maxParallelAssignments ?? '—'}</span>
              </div>
            </section>

            <section className="data-section">
              <div className="section-header">
                <div className="section-icon amber"><Database size={17} /></div>
                <div>
                  <h2>Database status</h2>
                  <p>SQLite runs in the main process as the single writer.</p>
                </div>
              </div>
              <div className="migration-summary">
                <div className={`migration-state ${migrationReady ? 'ready' : ''}`}>
                  <span className="migration-state-dot" />
                  {migrationReady ? 'Schema ready' : 'Initializing schema'}
                </div>
                <span>{migration?.appliedMigrations.length ?? 0} migration applied</span>
              </div>
              <div className="migration-list">
              {migration?.appliedMigrations.map((record) => {
                // Purpose: Render one applied schema migration row.
                return (
                  <div className="migration-row" key={record.version}>
                    <div className="migration-check"><Check size={12} /></div>
                    <div className="migration-name"><strong>{record.name}</strong><small>Version {record.version}</small></div>
                    <span className="migration-date">{formatDate(record.appliedAt)}</span>
                  </div>
                )
              })}
                {!migration?.appliedMigrations.length && <div className="empty-line">Waiting for migration ledger…</div>}
              </div>
              <div className="pragma-summary">
                <span><i className="mini-check" /> WAL journal</span>
                <span><i className="mini-check" /> Foreign keys</span>
                <span><i className="mini-check" /> 5 s busy timeout</span>
              </div>
            </section>
          </div>

          <section className="projects-section">
            <div className="projects-heading">
              <div className="section-header">
                <div className="section-icon blue"><FolderGit2 size={17} /></div>
                <div>
                  <h2>Projects</h2>
                  <p>Repositories registered in the local projection.</p>
                </div>
              </div>
              <div className="project-count">{projects.length.toString().padStart(2, '0')} PROJECTS</div>
            </div>
            <form className="project-form" onSubmit={handleCreateProject}>
              <label><span>Project name</span><input value={projectName} onChange={handleProjectNameChange} placeholder="e.g. Commerce platform" maxLength={200} required /></label>
              <label className="path-field"><span>Repository path</span><input value={repoPath} onChange={handleRepoPathChange} placeholder="D:\work\repository" maxLength={2000} required /></label>
              <button className="primary-button" type="submit" disabled={pending}>
                <GitBranch size={15} /> Add project
              </button>
            </form>
            <div className="project-list">
              {projects.map((project) => {
                // Purpose: Render one project query projection.
                return (
                  <div className="project-row" key={project.id}>
                    <div className="project-symbol"><FolderGit2 size={15} /></div>
                    <div className="project-details"><strong>{project.name}</strong><small>{project.repoPath}</small></div>
                    <span className="project-mode">{project.authorizationMode}</span>
                    <span className="project-date">{formatDate(project.createdAt)}</span>
                  </div>
                )
              })}
              {!projects.length && <div className="empty-projects">No repositories registered yet.</div>}
            </div>
          </section>

          </>}

          {activeWorkbench === 'agents' && <>
          <section className="execution-setup-section">
            <div className="projects-heading">
              <div className="section-header">
                <div className="section-icon green"><TerminalSquare size={17} /></div>
                <div>
                  <h2>Agent adapters</h2>
                  <p>Configure local CLI processes or an isolated Docker image.</p>
                </div>
              </div>
              <div className="project-count">{config?.agents.length ?? 0} PROFILES</div>
            </div>

            <div className="agent-workspace-grid">
              <form className="agent-form" onSubmit={handleSaveAgent}>
                <label><span>Built-in preset</span>
                  <select value={agentPresetId} onChange={handlePresetChange}>
                    {presets.map((preset) => {
                      // Purpose: Render one supported CLI adapter preset.
                      return <option key={preset.id} value={preset.id}>{preset.name}</option>
                    })}
                    {config?.agents.filter((agent) => {
                      // Purpose: Include imported custom profiles not represented by built-in presets.
                      return !presets.some((preset) => preset.id === agent.id)
                    }).map((agent) => {
                      // Purpose: Render one saved custom CLI profile for editing.
                      return <option key={agent.id} value={agent.id}>{agent.name} · custom</option>
                    })}
                  </select>
                </label>
                <label><span>Profile name</span>
                  <input value={agentName} onChange={(event) => {
                    // Purpose: Keep the selected agent's display name synchronized with the form.
                    setAgentName(event.currentTarget.value)
                  }} maxLength={200} required />
                </label>
                <label><span>Executable</span>
                  <input value={agentCommand} onChange={(event) => {
                    // Purpose: Keep the configured CLI command synchronized with the form.
                    setAgentCommand(event.currentTarget.value)
                    setProbeResult(null)
                  }} maxLength={1000} required />
                </label>
                <label className="agent-arguments"><span>Argument template</span>
                  <textarea value={agentArgsTemplate} onChange={(event) => {
                    // Purpose: Keep the argv template editable as one argument per line.
                    setAgentArgsTemplate(event.currentTarget.value)
                  }} rows={3} maxLength={20000} />
                </label>
                <label><span>Model flag</span>
                  <input value={agentModelFlag} onChange={(event) => {
                    // Purpose: Configure the argv flag used for the assignment model identifier.
                    setAgentModelFlag(event.currentTarget.value)
                  }} maxLength={200} />
                </label>
                <label><span>Reasoning flag</span>
                  <input value={agentReasoningFlag} onChange={(event) => {
                    // Purpose: Configure the argv flag used for reasoning effort.
                    setAgentReasoningFlag(event.currentTarget.value)
                  }} maxLength={200} />
                </label>
                <label><span>Interaction</span>
                  <select value={agentMode} onChange={(event) => {
                    // Purpose: Select streamed headless execution or a pseudo-terminal.
                    setAgentMode(event.currentTarget.value as 'headless' | 'pty')
                  }}>
                    <option value="headless">Headless stream</option>
                    <option value="pty">Interactive PTY</option>
                  </select>
                </label>
                <label><span>Execution environment</span>
                  <select value={agentSandbox} onChange={(event) => {
                    // Purpose: Choose a host worktree or an ephemeral Docker container.
                    setAgentSandbox(event.currentTarget.value as 'worktree' | 'docker')
                    setProbeResult(null)
                  }}>
                    <option value="worktree">Git worktree</option>
                    <option value="docker">Docker container</option>
                  </select>
                </label>
                {agentSandbox === 'docker' && <label><span>Docker image</span>
                  <input value={dockerImage} onChange={(event) => {
                    // Purpose: Keep the container image used for this agent profile synchronized.
                    setDockerImage(event.currentTarget.value)
                    setProbeResult(null)
                  }} placeholder="team/agent-cli:tag" maxLength={300} required />
                </label>}
                <p className="agent-security-note">
                  {agentSandbox === 'docker'
                    ? 'Image must include the configured CLI and Node.js. Host credentials are not passed into the container.'
                    : 'Worktree mode isolates repository files only; the CLI and verification commands retain your account permissions.'}
                </p>
                <label className="agent-enabled"><input type="checkbox" checked={agentEnabled} onChange={(event) => {
                  // Purpose: Control whether the saved profile can receive new assignments.
                  setAgentEnabled(event.currentTarget.checked)
                }} /><span>Available for assignments</span></label>
                <div className="agent-form-actions">
                  <button className="primary-button" type="submit" disabled={pending || (agentSandbox === 'docker' && !dockerImage.trim())}>
                    <Save size={14} /> Save profile
                  </button>
                  <button className="secondary-button" type="button" onClick={() => {
                    // Purpose: Probe the selected executable or Docker image without starting a task.
                    void handleProbeAgent()
                  }} disabled={pending || !agentCommand.trim()}><Activity size={14} /> Probe</button>
                </div>
                {probeResult && <p className={`probe-result ${probeResult.available ? 'good' : 'bad'}`}>
                  {probeResult.version ? `${probeResult.version} · ` : ''}{probeResult.message}
                </p>}
              </form>

              <div className="agent-list">
                {config?.agents.map((agent) => {
                  // Purpose: Render one saved agent profile and its assignment availability.
                  return (
                    <div className="agent-row" key={agent.id}>
                      <div className={`agent-state-dot ${agent.enabled ? 'enabled' : ''}`} />
                      <div className="agent-details">
                        <strong>{agent.name}</strong>
                        <small>{agent.command} · {agent.mode} · {agent.sandboxMode}</small>
                        {agent.sandboxMode === 'docker' && <small>{agent.dockerImage}</small>}
                      </div>
                      <button className="icon-button" type="button" aria-label={`Remove ${agent.name}`} title={`Remove ${agent.name}`} onClick={() => {
                        // Purpose: Remove the selected profile from hot configuration.
                        void handleRemoveAgent(agent.id)
                      }} disabled={pending}><Trash2 size={14} /></button>
                    </div>
                  )
                })}
                {!config?.agents.length && <div className="empty-projects">Save a profile before creating assignments.</div>}
              </div>
            </div>
          </section>

          <RouterStudio
            view="routes"
            config={config}
            onConfigChange={setConfig}
            onError={setError}
            onNotice={setNotice}
          />
          </>}

          {activeWorkbench === 'router' && <RouterStudio
            view="router"
            config={config}
            onConfigChange={setConfig}
            onError={setError}
            onNotice={setNotice}
          />}

          {activeWorkbench === 'operations' && <>
          <section className="task-section">
            <div className="projects-heading">
              <div className="section-header">
                <div className="section-icon blue"><Play size={16} /></div>
                <div>
                  <h2>New assignment</h2>
                  <p>Each run receives its own ticket branch and Git worktree.</p>
                </div>
              </div>
            </div>
            <form className="task-form" onSubmit={handleStartExecution}>
              <label><span>Project</span>
                <select value={selectedProjectId} onChange={(event) => {
                  // Purpose: Choose the repository and its approval policy for this task.
                  setSelectedProjectId(event.currentTarget.value)
                }} required>
                  <option value="">Select a project</option>
                  {projects.map((project) => {
                    // Purpose: Render one registered repository as an assignment target.
                    return <option key={project.id} value={project.id}>{project.name} · {project.authorizationMode}</option>
                  })}
                </select>
              </label>
              <label><span>Routing mode</span>
                <select value={routingMode} onChange={(event) => {
                  // Purpose: Choose Router planning or a fixed operator-selected route.
                  setRoutingMode(event.currentTarget.value as 'automatic' | 'manual')
                }}>
                  <option value="automatic">Automatic Router</option>
                  <option value="manual">Manual route</option>
                </select>
              </label>
              {routingMode === 'manual' && <>
                <label><span>Agent profile</span>
                  <select value={selectedAgentId} onChange={(event) => {
                    // Purpose: Choose the enabled profile for this fixed route.
                    setSelectedAgentId(event.currentTarget.value)
                  }} required>
                    <option value="">Select an enabled profile</option>
                    {config?.agents.filter((agent) => agent.enabled).map((agent) => {
                      // Purpose: Render only profiles currently permitted to receive work.
                      return <option key={agent.id} value={agent.id}>{agent.name}</option>
                    })}
                  </select>
                </label>
                <label><span>Model identifier</span>
                  <input value={taskModel} onChange={(event) => {
                    // Purpose: Pass the selected model label to the configured CLI adapter.
                    setTaskModel(event.currentTarget.value)
                  }} maxLength={200} required />
                </label>
                <label><span>Tier</span>
                  <select value={taskTier} onChange={(event) => {
                    // Purpose: Record the manually selected assignment tier.
                    setTaskTier(event.currentTarget.value as ExecutionTier)
                  }}>
                    <option value="T1">T1 · Fast</option><option value="T2">T2 · Standard</option>
                    <option value="T3">T3 · Advanced</option><option value="T4">T4 · Highest</option>
                  </select>
                </label>
                <label><span>Reasoning effort</span>
                  <select value={taskReasoning} onChange={(event) => {
                    // Purpose: Set the reasoning level for this manually routed assignment.
                    setTaskReasoning(event.currentTarget.value as ReasoningEffort)
                  }}>
                    <option value="low">Low</option><option value="medium">Medium</option>
                    <option value="high">High</option><option value="max">Max</option>
                  </select>
                </label>
              </>}
              <label><span>Assignment title</span>
                <input value={taskTitle} onChange={(event) => {
                  // Purpose: Keep the durable ticket title synchronized with task input.
                  setTaskTitle(event.currentTarget.value)
                }} maxLength={300} required />
              </label>
              <label className="task-instructions"><span>Task instructions</span>
                <textarea value={taskInstructions} onChange={(event) => {
                  // Purpose: Keep the full task brief synchronized with assignment input.
                  setTaskInstructions(event.currentTarget.value)
                }} maxLength={40000} rows={4} required />
              </label>
              <div className="task-submit-row">
                {selectedProject?.authorizationMode === 'off' && <span>Planning-only project; execution is disabled.</span>}
                {selectedProject?.authorizationMode === 'observe' && <span>New assignments wait for your approval.</span>}
                {selectedProject?.authorizationMode === 'auto' && <span>Assignments start when a concurrency slot is available.</span>}
                <button className="primary-button" type="submit" disabled={pending || !projects.length || (routingMode === 'manual' && !config?.agents.some((agent) => agent.id === selectedAgentId && agent.enabled)) || selectedProject?.authorizationMode === 'off'}>
                  <Play size={14} /> Plan and dispatch
                </button>
              </div>
            </form>
          </section>

          <section className="assignment-section">
            <div className="projects-heading">
              <div className="section-header">
                <div className="section-icon amber"><Activity size={16} /></div>
                <div>
                  <h2>Assignments</h2>
                  <p>Approval, process output and objective handoff evidence.</p>
                </div>
              </div>
              <div className="project-count">{executions.length} RECENT</div>
            </div>
            <div className="assignment-workspace">
              <div className="assignment-list">
                {executions.map((execution) => {
                  // Purpose: Render one persisted task attempt with policy-aware actions.
                  const project = projects.find((item) => item.id === execution.projectId)
                  return (
                    <article className={`assignment-row ${selectedExecutionId === execution.assignmentId ? 'selected' : ''}`} key={execution.assignmentId}>
                      <button className="assignment-select" type="button" onClick={() => {
                        // Purpose: Select this assignment's live stream and handoff details.
                        setSelectedExecutionId(execution.assignmentId)
                        setDiffReview(null)
                      }}>
                        <strong>{execution.title}</strong>
                        <small>{execution.agentId} · {execution.tier} · attempt {execution.attempt}{execution.escalationLevel ? ` · escalation ${execution.escalationLevel}` : ''} · {project?.name ?? 'Project'}</small>
                      </button>
                      <span className={`assignment-status ${execution.status}`}>{execution.status}</span>
                      {execution.status === 'queued' && (project?.authorizationMode === 'observe' || Boolean(execution.tier && (
                        config?.routing.tiers[execution.tier].requireApproval || config?.governance.approvalRequiredTiers.includes(execution.tier)
                      ))) && <button className="secondary-button compact" type="button" onClick={() => {
                        // Purpose: Approve the queued task under observe governance.
                        void handleApproveExecution(execution.assignmentId)
                      }}>Approve</button>}
                      {(execution.status === 'queued' || execution.status === 'starting' || execution.status === 'running' || execution.status === 'blocked') && <button className="icon-button" type="button" aria-label="Cancel assignment" title="Cancel assignment" onClick={() => {
                        // Purpose: Cancel this assignment and wait for its persisted final state.
                        void handleCancelExecution(execution.assignmentId)
                      }}><Trash2 size={13} /></button>}
                    </article>
                  )
                })}
                {!executions.length && <div className="empty-projects">No assignments yet.</div>}
              </div>

              <div className="assignment-detail">
                {selectedExecution && <>
                  <div className="terminal-heading">
                    <div><strong>{selectedExecution.title}</strong><small>{selectedExecution.worktreePath ?? 'Worktree pending'}</small></div>
                    <div className="terminal-actions">
                      <span className={`assignment-status ${selectedExecution.status}`}>{selectedExecution.status}</span>
                      {(selectedExecution.status === 'starting' || selectedExecution.status === 'running' || selectedExecution.status === 'blocked') &&
                        <button className="icon-button" type="button" aria-label="Stop assignment" title="Stop assignment" onClick={() => {
                          // Purpose: Stop the selected active process and retain its handoff for review.
                          void handleCancelExecution(selectedExecution.assignmentId)
                        }}><X size={13} /></button>}
                      {(selectedExecution.status === 'failed' || selectedExecution.status === 'blocked') &&
                        selectedExecution.tier !== null && selectedExecution.tier !== 'T4' &&
                        selectedExecution.escalationLevel < (config?.routing.escalationPolicy.maxEscalations ?? 0) &&
                        !executions.some((record) => record.subtaskId === selectedExecution.subtaskId && record.attempt > selectedExecution.attempt) &&
                        <button className="secondary-button compact" type="button" onClick={() => {
                          // Purpose: Confirm and queue a new attempt one tier above the failed route.
                          void handleEscalateExecution(selectedExecution)
                        }}>Escalate</button>}
                      {selectedExecution.worktreePath && selectedExecution.status !== 'queued' && selectedExecution.status !== 'starting' && selectedExecution.status !== 'running' &&
                        <button className="secondary-button compact" type="button" disabled={diffPending} onClick={() => {
                          // Purpose: Load the actual worktree patch instead of relying on a diff summary.
                          void handleReviewDiff(selectedExecution.assignmentId)
                        }}><GitBranch size={12} /> Review diff</button>}
                    </div>
                  </div>
                  {selectedProgress?.type === 'progress' && <div className="progress-line">
                    <span>{selectedProgress.milestone}</span>
                    {selectedProgress.percent !== null && <strong>{selectedProgress.percent}%</strong>}
                    {selectedProgress.message && <small>{selectedProgress.message}</small>}
                  </div>}
                  <pre className="terminal-output" role="log" aria-live="polite">
                    {selectedOutput.map((executionEvent, index) => {
                      // Purpose: Render bounded stdout, stderr or PTY output for this assignment.
                      if (executionEvent.type !== 'output') return null
                      return <span className={`terminal-line ${executionEvent.stream}`} key={`${selectedExecutionId}-${index}`}><b>{executionEvent.stream}</b>{executionEvent.text}</span>
                    })}
                    {!selectedOutput.length && <span className="terminal-placeholder">Process output will appear here.</span>}
                  </pre>
                  {activeAsk && <form className="ask-form" onSubmit={handleAskSubmit}>
                    <strong>Agent question</strong><span>{activeAsk.question}</span>
                    <div><input value={askAnswer} onChange={(event) => {
                      // Purpose: Keep the response to the active agent question synchronized.
                      setAskAnswer(event.currentTarget.value)
                    }} maxLength={4000} required /><button className="primary-button" type="submit"><Send size={13} /> Reply</button></div>
                  </form>}
                  <form className="terminal-input-form" onSubmit={handleTerminalSubmit}>
                    <input value={terminalInput} onChange={(event) => {
                      // Purpose: Keep one line of terminal input ready for the active agent.
                      setTerminalInput(event.currentTarget.value)
                    }} placeholder="Send input to the active process" maxLength={20000} disabled={selectedExecution.status !== 'running'} />
                    <button className="icon-button" type="submit" title="Send terminal input" aria-label="Send terminal input" disabled={!terminalInput || selectedExecution.status !== 'running'}><Send size={14} /></button>
                  </form>
                  {selectedHandoff?.type === 'handoff' && <div className="handoff-summary">
                    <strong>Handoff · {selectedHandoff.packet.metrics.durationMs} ms</strong>
                    <p>{selectedHandoff.packet.summary}</p>
                    <div><span>Build: {selectedHandoff.packet.verification.build.status}</span><span>Tests: {selectedHandoff.packet.verification.test.status}</span><span>Reported cost: {selectedHandoff.packet.metrics.reportedCostUsd === null ? 'unknown' : `$${selectedHandoff.packet.metrics.reportedCostUsd.toFixed(4)}`}</span></div>
                    {selectedHandoff.packet.metrics.reportedCostUsd === null && <small className="budget-disclosure">No cost was reported; actual spend is unknown and the route budget cannot be verified.</small>}
                    <small>{selectedHandoff.packet.gitDiffStat}</small>
                  </div>}
                  {diffReview?.assignmentId === selectedExecution.assignmentId && <section className="diff-review-panel">
                    <div className="diff-review-heading">
                      <div><strong>Change review</strong><span>{diffReview.files.length} files · {diffReview.patchTruncated ? 'preview truncated' : 'complete preview'}</span></div>
                      {diffReview.canApply && <button className="primary-button" type="button" disabled={diffPending} onClick={() => {
                        // Purpose: Apply only after the operator reviews and confirms the displayed patch.
                        void handleApplyDiff(selectedExecution.assignmentId)
                      }}><Check size={13} /> Apply reviewed changes</button>}
                    </div>
                    {diffReview.blockedReason && <p className="diff-blocked-reason" role="note">{diffReview.blockedReason}</p>}
                    <div className="diff-file-list">{diffReview.files.map((file) => <div key={file.path}>
                      <code>{file.path}</code><span>{file.additions === null ? 'Binary' : `+${file.additions} / -${file.deletions}`}</span>
                    </div>)}</div>
                    <pre className="diff-patch" aria-label="Assignment patch">{diffReview.patch || 'No file changes were found.'}</pre>
                  </section>}
                </>}
                {!selectedExecution && <div className="empty-detail">Select an assignment to inspect process output.</div>}
              </div>
            </div>
          </section>

          </>}

          {activeWorkbench === 'experience' && <ExperienceEfficiency
            projects={projects}
            selectedProjectId={selectedProjectId}
            onSelectProject={setSelectedProjectId}
            onError={setError}
            onNotice={setNotice}
          />}

          {activeWorkbench === 'router' && <section className="config-tools">
            <div className="config-tools-copy">
              <div className="section-icon green"><ShieldCheck size={16} /></div>
              <div><strong>Configuration file</strong><small>Versioned JSON · Zod validated · credentials removed on export</small></div>
            </div>
            <div className="config-actions">
              <input ref={importInput} className="visually-hidden" type="file" accept="application/json,.json" onChange={handleImportChange} />
              <button className="secondary-button" onClick={handleOpenImport}><ArrowUpFromLine size={15} /> Import</button>
              <button className="secondary-button" onClick={() => {
                // Purpose: Download the current redacted configuration.
                void handleExport()
              }}><ArrowDownToLine size={15} /> Export redacted config</button>
            </div>
          </section>}

          <footer className="page-footer">
            <span><span className="footer-dot" />All privileged operations stay in the Electron main process.</span>
            <span>BATON / LOCAL FIRST</span>
          </footer>
        </div>
      </main>
    </div>
  )
}

function formatDate(value: string): string {
  // Purpose: Format stored ISO timestamps for compact operational status rows.
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

function errorMessage(error: unknown): string {
  // Purpose: Convert expected IPC and validation failures into readable status text.
  return error instanceof Error ? error.message : 'The operation could not be completed.'
}

export default App
