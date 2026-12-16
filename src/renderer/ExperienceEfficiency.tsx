import { useEffect, useState } from 'react'
import { BookOpenCheck, Check, Gauge, Pencil, Pin, RefreshCw, Save, Trash2, X } from 'lucide-react'
import type { ProjectRecord } from '../shared/contracts'
import type { AgentEfficiencyRecord, PlaybookRecord } from '../shared/execution-contracts'

interface ExperienceEfficiencyProps {
  projects: ProjectRecord[]
  selectedProjectId: string
  onSelectProject(projectId: string): void
  onError(message: string): void
  onNotice(message: string): void
}

function ExperienceEfficiency({ projects, selectedProjectId, onSelectProject, onError, onNotice }: ExperienceEfficiencyProps) {
  // Purpose: Present gated repository guidance alongside measured Agent outcomes.
  const [playbooks, setPlaybooks] = useState<PlaybookRecord[]>([])
  const [metrics, setMetrics] = useState<AgentEfficiencyRecord[]>([])
  const [pendingRuleId, setPendingRuleId] = useState('')
  const [editingRuleId, setEditingRuleId] = useState('')
  const [ruleContentDraft, setRuleContentDraft] = useState('')
  const [scopeTagsDraft, setScopeTagsDraft] = useState('')
  const maxReportedCost = Math.max(0, ...metrics.map((record) => record.reportedCostUsd ?? 0))
  const totals = metrics.reduce((summary, record) => ({
    attempts: summary.attempts + record.attempts,
    finished: summary.finished + record.finishedAttempts,
    successful: summary.successful + record.successfulAttempts,
    escalated: summary.escalated + record.escalatedAttempts,
    reportedCost: summary.reportedCost + (record.reportedCostUsd ?? 0),
    reportedCostCount: summary.reportedCostCount + record.reportedCostCount,
    unknownCost: summary.unknownCost + record.unknownCostCount
  }), { attempts: 0, finished: 0, successful: 0, escalated: 0, reportedCost: 0, reportedCostCount: 0, unknownCost: 0 })
  const pendingRules = playbooks.filter((rule) => rule.status === 'pending')

  useEffect(() => {
    // Purpose: Reload durable guidance and assignment metrics when the project filter changes.
    void refreshData()
  }, [selectedProjectId])

  useEffect(() => {
    // Purpose: Reflect newly suggested experience rules as soon as their handoff event arrives.
    return window.baton.onExecutionEvent((event) => {
      if (event.type === 'playbook') {
        setPlaybooks((current) => [event.rule, ...current.filter((rule) => rule.id !== event.rule.id)])
      }
    })
  }, [])

  async function refreshData(): Promise<void> {
    // Purpose: Load the selected project's saved playbooks and measured execution outcomes.
    try {
      const projectId = selectedProjectId || undefined
      const [nextPlaybooks, nextMetrics] = await Promise.all([
        window.baton.listPlaybooks(projectId),
        window.baton.listEfficiency(projectId)
      ])
      setPlaybooks(nextPlaybooks)
      setMetrics(nextMetrics)
      onError('')
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Experience and efficiency data could not be loaded.')
    }
  }

  async function decideRule(rule: PlaybookRecord, decision: 'approved' | 'rejected'): Promise<void> {
    // Purpose: Record one human playbook decision and reload its authoritative status.
    setPendingRuleId(rule.id)
    try {
      await window.baton.decidePlaybook(rule.id, decision)
      await refreshData()
      onNotice(`Experience rule ${decision}.`)
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Experience rule decision failed.')
    } finally {
      setPendingRuleId('')
    }
  }

  function startEditing(rule: PlaybookRecord): void {
    // Purpose: Open one repository rule in the inline content and scope-tag editor.
    setEditingRuleId(rule.id)
    setRuleContentDraft(rule.ruleContent)
    setScopeTagsDraft(rule.scopeTags.join(', '))
  }

  async function saveRule(ruleId: string): Promise<void> {
    // Purpose: Persist human-edited rule content and tags while retaining its current approval status.
    setPendingRuleId(ruleId)
    try {
      const updated = await window.baton.editPlaybook({
        ruleId,
        ruleContent: ruleContentDraft,
        scopeTags: scopeTagsDraft.split(',').map((tag) => tag.trim()).filter(Boolean)
      })
      setPlaybooks((current) => current.map((rule) => rule.id === ruleId ? updated : rule))
      setEditingRuleId('')
      onNotice('Experience rule updated.')
      onError('')
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Experience rule could not be updated.')
    } finally {
      setPendingRuleId('')
    }
  }

  async function togglePinned(rule: PlaybookRecord): Promise<void> {
    // Purpose: Update the priority of one approved rule in future prompt context.
    setPendingRuleId(rule.id)
    try {
      const updated = await window.baton.setPlaybookPinned(rule.id, !rule.isPinned)
      setPlaybooks((current) => current.map((item) => item.id === rule.id ? updated : item))
      onNotice(updated.isPinned ? 'Experience rule pinned.' : 'Experience rule unpinned.')
      onError('')
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Experience rule priority could not be changed.')
    } finally {
      setPendingRuleId('')
    }
  }

  async function removeRule(rule: PlaybookRecord): Promise<void> {
    // Purpose: Remove a rule only after the operator confirms its effect on future context.
    if (!window.confirm('Delete this experience rule? It will no longer be included in future Router or Agent context.')) return
    setPendingRuleId(rule.id)
    try {
      await window.baton.deletePlaybook(rule.id)
      setPlaybooks((current) => current.filter((item) => item.id !== rule.id))
      if (editingRuleId === rule.id) setEditingRuleId('')
      onNotice('Experience rule deleted.')
      onError('')
    } catch (error) {
      onError(error instanceof Error ? error.message : 'Experience rule could not be deleted.')
    } finally {
      setPendingRuleId('')
    }
  }

  return (
    <div className="experience-workbench">
      <section className="experience-overview">
        <div className="projects-heading">
          <div className="section-header">
            <div className="section-icon green"><Gauge size={16} /></div>
            <div><h2>Execution efficiency</h2><p>Measured from persisted assignment handoffs.</p></div>
          </div>
          <div className="experience-filters">
            <select aria-label="Filter experience by project" value={selectedProjectId} onChange={(event) => {
              // Purpose: Scope both playbook decisions and efficiency metrics to one repository.
              onSelectProject(event.currentTarget.value)
            }}>
              <option value="">All projects</option>
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
            <button className="icon-button" type="button" title="Refresh experience data" aria-label="Refresh experience data" onClick={() => {
              // Purpose: Reload current projections on operator request.
              void refreshData()
            }}><RefreshCw size={14} /></button>
          </div>
        </div>
        <div className="efficiency-summary">
          <div><span>ATTEMPTS</span><strong>{totals.attempts}</strong><small>{totals.finished} with handoff</small></div>
          <div><span>COMPLETED</span><strong>{totals.finished ? `${Math.round(totals.successful / totals.finished * 100)}%` : '—'}</strong><small>{totals.successful} completed handoffs</small></div>
          <div><span>ESCALATIONS</span><strong>{totals.escalated}</strong><small>attempts above initial tier</small></div>
          <div><span>REPORTED COST</span><strong>{totals.reportedCostCount ? `$${totals.reportedCost.toFixed(4)}` : 'Unknown'}</strong>
            <small>{totals.unknownCost} completed attempts without reported cost</small></div>
        </div>
        <div className="efficiency-charts">
          <section className="metric-chart">
            <h3>Success rate by route</h3>
            {metrics.map((record) => <div className="metric-chart-row" key={`success-${record.tier}-${record.agentId}-${record.modelId}`}>
              <div><strong>{record.tier} · {record.agentId}</strong><small>{record.modelId}</small></div>
              <div className="metric-track" role="img" aria-label={`${record.tier} ${record.agentId} success rate`}>
                <span style={{ width: `${record.finishedAttempts
                  ? Math.round(record.successfulAttempts / record.finishedAttempts * 100)
                  : 0}%` }} />
              </div>
              <strong className="metric-chart-value">{record.finishedAttempts
                ? `${Math.round(record.successfulAttempts / record.finishedAttempts * 100)}%`
                : '—'}</strong>
            </div>)}
            {!metrics.length && <p className="empty-detail">No completed attempts to chart.</p>}
          </section>
          <section className="metric-chart">
            <h3>Reported cost by route</h3>
            {metrics.map((record) => <div className="metric-chart-row" key={`cost-${record.tier}-${record.agentId}-${record.modelId}`}>
              <div><strong>{record.tier} · {record.agentId}</strong><small>{record.modelId}</small></div>
              <div className="metric-track cost" role="img" aria-label={`${record.tier} ${record.agentId} reported cost`}>
                <span style={{ width: `${record.reportedCostUsd === null || maxReportedCost === 0
                  ? 0
                  : record.reportedCostUsd / maxReportedCost * 100}%` }} />
              </div>
              <strong className="metric-chart-value">{record.reportedCostUsd === null
                ? 'Unknown'
                : `$${record.reportedCostUsd.toFixed(4)}`}</strong>
            </div>)}
            {!metrics.length && <p className="empty-detail">No reported cost data to chart.</p>}
          </section>
        </div>
        <div className="efficiency-table-wrap">
          <table className="efficiency-table">
            <thead><tr><th>Route</th><th>Attempts</th><th>First pass</th><th>Completion</th><th>Escalations</th><th>Avg. duration</th><th>Reported cost</th></tr></thead>
            <tbody>{metrics.map((record) => <tr key={`${record.tier}-${record.agentId}-${record.modelId}`}>
              <td><strong>{record.tier} · {record.agentId}</strong><small>{record.modelId}</small></td>
              <td>{record.attempts}</td>
              <td>{record.firstPassSuccesses}</td>
              <td>{record.finishedAttempts ? `${Math.round(record.successfulAttempts / record.finishedAttempts * 100)}%` : '—'}</td>
              <td>{record.escalatedAttempts}</td>
              <td>{record.averageDurationMs === null ? '—' : `${(record.averageDurationMs / 1000).toFixed(1)} s`}</td>
              <td>{record.reportedCostUsd === null ? 'Unknown' : `$${record.reportedCostUsd.toFixed(4)}`}</td>
            </tr>)}</tbody>
          </table>
          {!metrics.length && <p className="empty-detail">No assignment handoffs have been recorded for this scope.</p>}
        </div>
      </section>

      <section className="experience-library">
        <div className="projects-heading">
          <div className="section-header">
            <div className="section-icon amber"><BookOpenCheck size={16} /></div>
            <div><h2>Repository experience</h2><p>Only approved rules are included in future Router and Agent context.</p></div>
          </div>
          <div className="project-count">{pendingRules.length} PENDING</div>
        </div>
        <div className="experience-list">
          {playbooks.map((rule) => <article className="playbook-row" key={rule.id}>
            <div className="playbook-row-main">
              {editingRuleId === rule.id ? <div className="playbook-editor">
                <textarea aria-label="Edit experience rule" value={ruleContentDraft} maxLength={4000} onChange={(event) => {
                  // Purpose: Keep the rule-content draft ready for schema validation in the main process.
                  setRuleContentDraft(event.currentTarget.value)
                }} />
                <input aria-label="Experience rule scope tags" value={scopeTagsDraft} maxLength={2000} onChange={(event) => {
                  // Purpose: Keep comma-separated folder or topic tags in the edit draft.
                  setScopeTagsDraft(event.currentTarget.value)
                }} placeholder="Scope tags, separated by commas" />
                <div>
                  <button className="icon-button" type="button" title="Save experience rule" aria-label="Save experience rule"
                    disabled={pendingRuleId === rule.id} onClick={() => {
                      // Purpose: Save the current content and scope-tag draft.
                      void saveRule(rule.id)
                    }}><Save size={14} /></button>
                  <button className="icon-button" type="button" title="Cancel rule edit" aria-label="Cancel rule edit" onClick={() => {
                    // Purpose: Discard the unsaved rule editor draft.
                    setEditingRuleId('')
                  }}><X size={14} /></button>
                </div>
              </div> : <>
                <p>{rule.ruleContent}</p>
                <small>{rule.status} · {projects.find((project) => project.id === rule.projectId)?.name ?? rule.projectId}
                  {rule.scopeTags.length ? ` · ${rule.scopeTags.join(', ')}` : ''}</small>
              </>}
            </div>
            <div className="playbook-actions">
              {rule.status === 'pending' && <>
              <button className="icon-button approve-rule" type="button" title="Approve experience rule" aria-label="Approve experience rule" disabled={pendingRuleId === rule.id} onClick={() => {
                // Purpose: Allow this rule in future Router and Agent context after approval.
                void decideRule(rule, 'approved')
              }}><Check size={14} /></button>
              <button className="icon-button reject-rule" type="button" title="Reject experience rule" aria-label="Reject experience rule" disabled={pendingRuleId === rule.id} onClick={() => {
                // Purpose: Keep a rejected rule out of future planning and execution prompts.
                void decideRule(rule, 'rejected')
              }}><X size={14} /></button>
              </>}
              {rule.status === 'approved' && <button className={`icon-button pin-rule${rule.isPinned ? ' active' : ''}`}
                type="button" title={rule.isPinned ? 'Unpin experience rule' : 'Pin experience rule'}
                aria-label={rule.isPinned ? 'Unpin experience rule' : 'Pin experience rule'} disabled={pendingRuleId === rule.id}
                onClick={() => {
                  // Purpose: Promote or demote the rule in approved context ordering.
                  void togglePinned(rule)
                }}><Pin size={14} /></button>}
              <button className="icon-button" type="button" title="Edit experience rule" aria-label="Edit experience rule"
                disabled={pendingRuleId === rule.id} onClick={() => {
                  // Purpose: Open the selected rule content and tags for human editing.
                  startEditing(rule)
                }}><Pencil size={14} /></button>
              <button className="icon-button delete-rule" type="button" title="Delete experience rule" aria-label="Delete experience rule"
                disabled={pendingRuleId === rule.id} onClick={() => {
                  // Purpose: Ask for confirmation before deleting the selected rule.
                  void removeRule(rule)
                }}><Trash2 size={14} /></button>
            </div>
          </article>)}
          {!playbooks.length && <p className="empty-detail">No repository experience rules.</p>}
        </div>
      </section>
    </div>
  )
}

export default ExperienceEfficiency
