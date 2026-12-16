import { useEffect, useState, type FormEvent } from 'react'
import { History, Plus, RefreshCw, Save, ShieldAlert, Trash2 } from 'lucide-react'
import { createDefaultConfig, type AppConfig, type ExecutionTier, type RouteCandidate } from '../shared/config-schema'
import type { RouterHistoryRecord } from '../shared/execution-contracts'

interface RouterStudioProps {
  view: 'router' | 'routes'
  config: AppConfig | null
  onConfigChange(config: AppConfig): void
  onError(message: string): void
  onNotice(message: string): void
}

const tiers: ExecutionTier[] = ['T1', 'T2', 'T3', 'T4']

function RouterStudio({ view, config, onConfigChange, onError, onNotice }: RouterStudioProps) {
  // Purpose: Edit Router transport settings or the Agent tier routing matrix.
  const [routerDraft, setRouterDraft] = useState<AppConfig['router'] | null>(null)
  const [routingDraft, setRoutingDraft] = useState<AppConfig['routing'] | null>(null)
  const [credential, setCredential] = useState('')
  const [rulePattern, setRulePattern] = useState('')
  const [ruleTier, setRuleTier] = useState<ExecutionTier>('T1')
  const [saving, setSaving] = useState(false)
  const [routerHistory, setRouterHistory] = useState<RouterHistoryRecord[]>([])

  useEffect(() => {
    // Purpose: Refresh local editors and experience decisions after each hot config revision.
    if (!config) return
    setRouterDraft(structuredClone(config.router))
    setRoutingDraft(structuredClone(config.routing))
  }, [config?.revision])

  useEffect(() => {
    // Purpose: Load the latest Router decisions when the Router workbench is opened.
    if (view === 'router') void refreshHistory()
  }, [view])

  async function saveRouter(event: FormEvent<HTMLFormElement>): Promise<void> {
    // Purpose: Store Router transport settings and keep any API secret in the credential vault.
    event.preventDefault()
    if (!routerDraft) return
    setSaving(true)
    try {
      const credentialRef = credential.trim()
        ? await window.baton.putCredential('Baton Router', credential.trim())
        : routerDraft.llmConfig.credentialRef
      const llmConfig = { ...routerDraft.llmConfig }
      if (credentialRef) llmConfig.credentialRef = credentialRef
      else delete llmConfig.credentialRef
      const next = await window.baton.updateConfig({
        operation: 'set-router',
        value: { ...routerDraft, llmConfig }
      })
      if (credentialRef && routerDraft.llmConfig.credentialRef && credentialRef !== routerDraft.llmConfig.credentialRef) {
        await window.baton.deleteCredential(routerDraft.llmConfig.credentialRef)
      }
      setCredential('')
      onConfigChange(next)
      onNotice(`Router configuration saved at revision ${next.revision}.`)
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Router settings could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  async function refreshHistory(): Promise<void> {
    // Purpose: Load the bounded Router audit trail through the main-process API.
    try {
      setRouterHistory(await window.baton.listRouterHistory())
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Router history could not be loaded.')
    }
  }

  function resetPrompts(): void {
    // Purpose: Restore only the three default Router prompts in the unsaved editor draft.
    setRouterDraft((current) => current ? { ...current, prompts: createDefaultConfig().router.prompts } : current)
    onNotice('Default Router prompts restored in the draft. Save Router to apply them.')
  }

  async function saveRouting(): Promise<void> {
    // Purpose: Persist the full Zod-validated tier matrix, fast paths and retry bounds.
    if (!routingDraft) return
    setSaving(true)
    try {
      const next = await window.baton.updateConfig({ operation: 'set-routing', value: routingDraft })
      onConfigChange(next)
      onNotice(`Routing policy saved at revision ${next.revision}.`)
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Routing policy could not be saved.')
    } finally {
      setSaving(false)
    }
  }

  function updateTier(tier: ExecutionTier, update: (current: AppConfig['routing']['tiers'][ExecutionTier]) => AppConfig['routing']['tiers'][ExecutionTier]): void {
    // Purpose: Replace one tier policy while preserving the other route definitions.
    setRoutingDraft((current) => current ? {
      ...current,
      tiers: { ...current.tiers, [tier]: update(current.tiers[tier]) }
    } : current)
  }

  if (!config || !routerDraft || !routingDraft) return null
  const enabledAgents = config.agents.filter((agent) => agent.enabled)
  const codexAgents = enabledAgents.filter((agent) => /^codex(?:\.exe)?$/i.test(agent.command.split(/[\\/]/).at(-1) ?? agent.command))

  return (
    <section className="router-studio">
      <div className="projects-heading">
        <div className="section-header">
          <div className="section-icon blue"><ShieldAlert size={16} /></div>
          <div><h2>{view === 'router' ? 'Router Studio' : 'Agent and routing matrix'}</h2><p>Revision {config.revision}</p></div>
        </div>
      </div>

      {view === 'router' && <form className="router-connection" onSubmit={saveRouter}>
        <label><span>Driver</span>
          <select value={routerDraft.driver} onChange={(event) => {
            // Purpose: Select the model API transport or the restricted Codex CLI transport.
            setRouterDraft({ ...routerDraft, driver: event.currentTarget.value as AppConfig['router']['driver'] })
          }}>
            <option value="llm-api">LLM API</option>
            <option value="cli-agent">Codex CLI · read-only</option>
          </select>
        </label>
        <label><span>Strategy</span>
          <select value={routerDraft.strategyPreset} onChange={(event) => {
            // Purpose: Set the Router's task-planning preference without estimating spend.
            setRouterDraft({ ...routerDraft, strategyPreset: event.currentTarget.value as AppConfig['router']['strategyPreset'] })
          }}>
            <option value="cost-first">Cost-first</option>
            <option value="balanced">Balanced</option>
            <option value="quality-first">Quality-first</option>
          </select>
        </label>
        {routerDraft.driver === 'llm-api' && <>
          <label><span>Provider</span>
            <select value={routerDraft.llmConfig.provider} onChange={(event) => {
              // Purpose: Select an OpenAI-compatible provider or Anthropic Messages API.
              setRouterDraft({ ...routerDraft, llmConfig: {
                ...routerDraft.llmConfig,
                provider: event.currentTarget.value as AppConfig['router']['llmConfig']['provider']
              } })
            }}>
              <option value="openai">OpenAI</option><option value="anthropic">Anthropic</option>
              <option value="deepseek">DeepSeek</option><option value="ollama">Ollama</option><option value="custom">Custom</option>
            </select>
          </label>
          <label><span>API base URL</span>
            <input value={routerDraft.llmConfig.baseUrl} onChange={(event) => {
              // Purpose: Keep the provider endpoint in the validated Router draft.
              setRouterDraft({ ...routerDraft, llmConfig: { ...routerDraft.llmConfig, baseUrl: event.currentTarget.value } })
            }} type="url" required />
          </label>
          <label><span>Router model</span>
            <input value={routerDraft.llmConfig.model} onChange={(event) => {
              // Purpose: Choose the model used for planning and handoff review.
              setRouterDraft({ ...routerDraft, llmConfig: { ...routerDraft.llmConfig, model: event.currentTarget.value } })
            }} maxLength={200} required />
          </label>
          <label><span>Temperature</span>
            <input type="number" min="0" max="2" step="0.1" value={routerDraft.llmConfig.temperature} onChange={(event) => {
              // Purpose: Adjust the bounded model sampling temperature.
              setRouterDraft({ ...routerDraft, llmConfig: { ...routerDraft.llmConfig, temperature: Number(event.currentTarget.value) } })
            }} />
          </label>
          <label><span>Replace API key</span>
            <input type="password" autoComplete="new-password" value={credential} onChange={(event) => {
              // Purpose: Hold a replacement secret only in renderer memory until vault submission.
              setCredential(event.currentTarget.value)
            }} maxLength={100000} placeholder={routerDraft.llmConfig.credentialRef ? 'Key stored securely' : 'No key configured'} />
          </label>
        </>}
        {routerDraft.driver === 'cli-agent' && <>
          <label><span>Read-only Codex profile</span>
            <select value={routerDraft.cliConfig.agentId} onChange={(event) => {
              // Purpose: Bind the read-only Router to an enabled Codex executable profile.
              setRouterDraft({ ...routerDraft, cliConfig: { ...routerDraft.cliConfig, agentId: event.currentTarget.value } })
            }} required>
              <option value="">Select Codex profile</option>
              {codexAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select>
          </label>
          <label><span>Router model</span>
            <input value={routerDraft.cliConfig.model} onChange={(event) => {
              // Purpose: Set the Codex model used only for read-only Router requests.
              setRouterDraft({ ...routerDraft, cliConfig: { ...routerDraft.cliConfig, model: event.currentTarget.value } })
            }} maxLength={200} required />
          </label>
          <label><span>Reasoning effort</span>
            <select value={routerDraft.cliConfig.reasoningEffort} onChange={(event) => {
              // Purpose: Set the Codex Router's bounded reasoning effort.
              setRouterDraft({ ...routerDraft, cliConfig: {
                ...routerDraft.cliConfig,
                reasoningEffort: event.currentTarget.value as AppConfig['router']['cliConfig']['reasoningEffort']
              } })
            }}>
              <option value="low">Low</option><option value="medium">Medium</option>
              <option value="high">High</option><option value="max">Max</option>
            </select>
          </label>
        </>}
        <details className="router-prompts">
          <summary>Router prompts</summary>
          <div className="router-prompts-toolbar">
            <span>Prompt edits apply to future Router requests after saving.</span>
            <button className="text-button" type="button" onClick={resetPrompts}>Reset defaults</button>
          </div>
          <label><span>Triage and plan</span>
            <textarea value={routerDraft.prompts.triageAndPlan} onChange={(event) => {
              // Purpose: Edit the validated instruction used to decompose incoming work.
              setRouterDraft({ ...routerDraft, prompts: { ...routerDraft.prompts, triageAndPlan: event.currentTarget.value } })
            }} maxLength={40000} rows={3} />
          </label>
          <label><span>Handoff review</span>
            <textarea value={routerDraft.prompts.reviewAndAdjust} onChange={(event) => {
              // Purpose: Edit the instruction used to review verified assignment handoffs.
              setRouterDraft({ ...routerDraft, prompts: { ...routerDraft.prompts, reviewAndAdjust: event.currentTarget.value } })
            }} maxLength={40000} rows={3} />
          </label>
          <label><span>Experience extraction</span>
            <textarea value={routerDraft.prompts.distillPlaybook} onChange={(event) => {
              // Purpose: Edit the instruction used to suggest reusable repository rules.
              setRouterDraft({ ...routerDraft, prompts: { ...routerDraft.prompts, distillPlaybook: event.currentTarget.value } })
            }} maxLength={40000} rows={3} />
          </label>
        </details>
        <div className="router-save-row">
          {routerDraft.driver === 'cli-agent' && !codexAgents.some((agent) => agent.id === routerDraft.cliConfig.agentId) &&
            <span>Enable a Codex CLI profile to use this driver.</span>}
          <button className="primary-button" type="submit" disabled={saving}><Save size={14} /> Save Router</button>
        </div>
      </form>}

      {view === 'router' && <section className="router-history-panel">
        <div className="router-subheading">
          <div className="section-header">
            <div className="section-icon blue"><History size={15} /></div>
            <div><h3>Decision history</h3><p>Router plans and applied handoff corrections</p></div>
          </div>
          <button className="icon-button" type="button" title="Refresh Router history" aria-label="Refresh Router history" onClick={() => {
            // Purpose: Refresh the saved decision ledger on operator request.
            void refreshHistory()
          }}><RefreshCw size={14} /></button>
        </div>
        <div className="router-history-list">
          {routerHistory.map((entry) => <article className="router-history-entry" key={entry.id}>
            <div className="router-history-entry-heading">
              <strong>{entry.kind === 'triage' ? 'Router plan' : entry.kind === 'fast-path' ? 'Fast-Path route' : 'Handoff correction'}</strong>
              <time dateTime={entry.createdAt}>{new Intl.DateTimeFormat(undefined, {
                dateStyle: 'short', timeStyle: 'short'
              }).format(new Date(entry.createdAt))}</time>
            </div>
            <p>{entry.summary}</p>
            <small>{entry.projectName} · {entry.outcome} · {entry.playbookSuggested ? 'experience suggested' : 'no rule suggested'}</small>
            {!!entry.subtasks.length && <details>
              <summary>{entry.subtasks.length} task decisions</summary>
              <ul>{entry.subtasks.map((subtask, index) => <li key={`${entry.id}-${index}`}>
                <span>{subtask.title}</span><strong>{subtask.tier}</strong>
                {subtask.changed && <em>adjusted</em>}
              </li>)}</ul>
            </details>}
          </article>)}
          {!routerHistory.length && <p className="empty-detail">Router decisions will appear here after planning or handoff review.</p>}
        </div>
      </section>}

      {view === 'routes' && <div className="routing-studio">
        <div className="router-subheading"><h3>Tier routes</h3><button className="secondary-button" type="button" onClick={() => {
          // Purpose: Save route candidates, fast-path rules and bounded escalation policy.
          void saveRouting()
        }} disabled={saving}><Save size={13} /> Save routing</button></div>
        <div className="tier-matrix">
          {tiers.map((tier) => <div className="tier-route" key={tier}>
            <div className="tier-heading"><strong>{tier}</strong><label className="checkbox-label"><input
              type="checkbox" checked={routingDraft.tiers[tier].requireApproval} onChange={(event) => {
                // Purpose: Require a human decision before assignments in this tier can run.
                const requireApproval = event.currentTarget.checked
                updateTier(tier, (current) => ({ ...current, requireApproval }))
              }} /> Approval</label></div>
            {routingDraft.tiers[tier].candidates.map((candidate, index) => <div className="route-candidate" key={`${tier}-${index}`}>
              <select value={candidate.agentId} onChange={(event) => {
                // Purpose: Bind this ordered route candidate to an enabled Agent profile.
                const agentId = event.currentTarget.value
                updateTier(tier, (current) => ({ ...current, candidates: current.candidates.map((route, routeIndex) =>
                  routeIndex === index ? { ...route, agentId } : route) }))
              }} aria-label={`${tier} Agent`}>
                <option value="">Select Agent</option>
                {enabledAgents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </select>
              <input value={candidate.model} onChange={(event) => {
                // Purpose: Set the model identifier for this tier candidate.
                const model = event.currentTarget.value
                updateTier(tier, (current) => ({ ...current, candidates: current.candidates.map((route, routeIndex) =>
                  routeIndex === index ? { ...route, model } : route) }))
              }} aria-label={`${tier} model`} maxLength={200} />
              <select value={candidate.reasoningEffort} onChange={(event) => {
                // Purpose: Set the reasoning effort for this tier candidate.
                const reasoningEffort = event.currentTarget.value as RouteCandidate['reasoningEffort']
                updateTier(tier, (current) => ({ ...current, candidates: current.candidates.map((route, routeIndex) =>
                  routeIndex === index ? { ...route, reasoningEffort } : route) }))
              }} aria-label={`${tier} reasoning effort`}>
                <option value="low">Low</option><option value="medium">Medium</option>
                <option value="high">High</option><option value="max">Max</option>
              </select>
              <button className="icon-button" type="button" title="Remove route candidate" aria-label="Remove route candidate" onClick={() => {
                // Purpose: Remove one candidate without reordering other profiles.
                updateTier(tier, (current) => ({ ...current, candidates: current.candidates.filter((_, routeIndex) => routeIndex !== index) }))
              }}><Trash2 size={13} /></button>
              <input className="route-budget-input" type="number" min="0.01" max="100000" step="0.01"
                value={candidate.maxBudgetUsd ?? ''} placeholder="Max budget USD (optional)"
                aria-label={`${tier} max budget in USD`} onChange={(event) => {
                  // Purpose: Store an optional per-assignment budget in the route snapshot.
                  const maxBudgetUsd = event.currentTarget.value === '' ? undefined : Number(event.currentTarget.value)
                  updateTier(tier, (current) => ({ ...current, candidates: current.candidates.map((route, routeIndex) =>
                    routeIndex === index ? { ...route, maxBudgetUsd } : route) }))
                }} />
            </div>)}
            <button className="text-button" type="button" onClick={() => {
              // Purpose: Append an ordered candidate with safe default model parameters.
              updateTier(tier, (current) => ({
                ...current,
                candidates: [...current.candidates, {
                  agentId: enabledAgents[0]?.id ?? '',
                  model: 'default',
                  reasoningEffort: 'medium'
                }]
              }))
            }} disabled={!enabledAgents.length}><Plus size={12} /> Add candidate</button>
          </div>)}
        </div>

        <p className="budget-disclosure" role="note">
          Route budgets are recorded with assignments, but are not hard runtime caps. If an Agent does not report cost,
          actual spend remains unknown and the configured limit cannot be verified.
        </p>

        <div className="fast-path-editor">
          <h3>Fast-Path rules</h3>
          <div className="fast-path-form">
            <input value={rulePattern} onChange={(event) => {
              // Purpose: Keep a candidate regular expression ready for the fast-path policy.
              setRulePattern(event.currentTarget.value)
            }} placeholder="Regular expression" maxLength={500} />
            <select value={ruleTier} onChange={(event) => {
              // Purpose: Choose the tier assigned when the pattern matches a new task.
              setRuleTier(event.currentTarget.value as ExecutionTier)
            }}>{tiers.map((tier) => <option key={tier} value={tier}>{tier}</option>)}</select>
            <button className="secondary-button" type="button" onClick={() => {
              // Purpose: Add an enabled fast-path rule after checking its required text is present.
              if (!rulePattern.trim()) return
              setRoutingDraft({ ...routingDraft, fastPathRules: [...routingDraft.fastPathRules, {
                id: crypto.randomUUID(), pattern: rulePattern.trim(), tier: ruleTier, enabled: true
              }] })
              setRulePattern('')
            }}><Plus size={13} /> Add rule</button>
          </div>
          {routingDraft.fastPathRules.map((rule) => <div className="fast-path-row" key={rule.id}>
            <label><input type="checkbox" checked={rule.enabled} onChange={(event) => {
              // Purpose: Toggle a fast-path matcher without deleting its saved definition.
              setRoutingDraft({ ...routingDraft, fastPathRules: routingDraft.fastPathRules.map((current) =>
                current.id === rule.id ? { ...current, enabled: event.currentTarget.checked } : current) })
            }} /> <code>{rule.pattern}</code></label><span>{rule.tier}</span>
            <button className="icon-button" type="button" title="Remove fast-path rule" aria-label="Remove fast-path rule" onClick={() => {
              // Purpose: Remove the selected fast-path rule from the pending policy draft.
              setRoutingDraft({ ...routingDraft, fastPathRules: routingDraft.fastPathRules.filter((current) => current.id !== rule.id) })
            }}><Trash2 size={13} /></button>
          </div>)}
        </div>

        <div className="escalation-editor">
          <label><span>Failures before escalation</span><input type="number" min="1" max="20" value={routingDraft.escalationPolicy.maxFailuresBeforeEscalate} onChange={(event) => {
            // Purpose: Set the per-tier failed-attempt threshold before moving up one tier.
            setRoutingDraft({ ...routingDraft, escalationPolicy: {
              ...routingDraft.escalationPolicy,
              maxFailuresBeforeEscalate: Number(event.currentTarget.value)
            } })
          }} /></label>
          <label><span>Maximum escalations</span><input type="number" min="0" max="20" value={routingDraft.escalationPolicy.maxEscalations} onChange={(event) => {
            // Purpose: Bound the number of upward tier changes for each subtask.
            setRoutingDraft({ ...routingDraft, escalationPolicy: {
              ...routingDraft.escalationPolicy,
              maxEscalations: Number(event.currentTarget.value)
            } })
          }} /></label>
        </div>
      </div>}
    </section>
  )
}

export default RouterStudio
