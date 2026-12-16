import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3-electron'
import type { EditPlaybookInput, PlaybookRecord } from '../../shared/execution-contracts'
import { appendProjectionEvent } from '../database/event-store'

interface PlaybookRow {
  id: string
  projectId: string
  scopeTagsJson: string
  ruleContent: string
  sourceTicketId: string | null
  status: PlaybookRecord['status']
  isPinned: number
  createdAt: string
  updatedAt: string
  decisionAt: string | null
}

function mapPlaybook(row: PlaybookRow): PlaybookRecord {
  // Purpose: Decode the persisted rule tags into the renderer-safe playbook record.
  return {
    id: row.id,
    projectId: row.projectId,
    scopeTags: JSON.parse(row.scopeTagsJson) as string[],
    ruleContent: row.ruleContent,
    sourceTicketId: row.sourceTicketId,
    status: row.status,
    isPinned: row.isPinned === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    decisionAt: row.decisionAt
  }
}

function readPlaybook(db: Database.Database, ruleId: string): PlaybookRecord {
  // Purpose: Return one authoritative playbook row after an event-backed operator change.
  const row = db.prepare(`
    SELECT id, project_id AS projectId, scope_tags_json AS scopeTagsJson, rule_content AS ruleContent,
      source_ticket_id AS sourceTicketId, status, is_pinned AS isPinned,
      created_at AS createdAt, updated_at AS updatedAt, decision_at AS decisionAt
    FROM repo_playbooks WHERE id = ?
  `).get(ruleId) as PlaybookRow | undefined
  if (!row) throw new Error('Experience rule was not found.')
  return mapPlaybook(row)
}

export function listPlaybooks(db: Database.Database, projectId?: string): PlaybookRecord[] {
  // Purpose: Read approved rules for injection and pending rules for human review.
  const rows = projectId
    ? db.prepare(`
      SELECT id, project_id AS projectId, scope_tags_json AS scopeTagsJson, rule_content AS ruleContent,
        source_ticket_id AS sourceTicketId, status, is_pinned AS isPinned,
        created_at AS createdAt, updated_at AS updatedAt, decision_at AS decisionAt
      FROM repo_playbooks WHERE project_id = ? ORDER BY created_at DESC, id
    `).all(projectId) as PlaybookRow[]
    : db.prepare(`
      SELECT id, project_id AS projectId, scope_tags_json AS scopeTagsJson, rule_content AS ruleContent,
        source_ticket_id AS sourceTicketId, status, is_pinned AS isPinned,
        created_at AS createdAt, updated_at AS updatedAt, decision_at AS decisionAt
      FROM repo_playbooks ORDER BY created_at DESC, id
    `).all() as PlaybookRow[]
  return rows.map(mapPlaybook)
}

export function listApprovedPlaybookRules(db: Database.Database, projectId: string): string[] {
  // Purpose: Return only human-approved repository guidance for future Router prompts.
  return (db.prepare(`
    SELECT rule_content AS ruleContent FROM repo_playbooks
    WHERE project_id = ? AND status = 'approved' ORDER BY is_pinned DESC, created_at DESC
    `).all(projectId) as Array<{ ruleContent: string }>).map((row) => row.ruleContent.slice(0, 2000)).slice(0, 10)
}

export function createPendingPlaybook(
  db: Database.Database,
  input: { projectId: string; sourceTicketId: string; ruleContent: string }
): PlaybookRecord {
  // Purpose: Save a Router suggestion as pending so it cannot affect future work before approval.
  const id = randomUUID()
  const createdAt = new Date().toISOString()
  appendProjectionEvent(db, {
    aggregateType: 'repo_playbook',
    aggregateId: id,
    eventType: 'repo_playbook.proposed',
    payload: { ...input, id, status: 'pending', createdAt },
    occurredAt: createdAt
  }, () => {
    // Purpose: Persist one unapproved experience rule tied to its source ticket.
    db.prepare(`
      INSERT INTO repo_playbooks(
        id, project_id, scope_tags_json, rule_content, source_ticket_id, status, created_at, updated_at
      ) VALUES (?, ?, '[]', ?, ?, 'pending', ?, ?)
    `).run(id, input.projectId, input.ruleContent, input.sourceTicketId, createdAt, createdAt)
  })
  return readPlaybook(db, id)
}

export function decidePlaybook(
  db: Database.Database,
  ruleId: string,
  decision: 'approved' | 'rejected'
): void {
  // Purpose: Record an explicit human decision before a rule can enter Router context.
  const current = db.prepare('SELECT status FROM repo_playbooks WHERE id = ?').get(ruleId) as
    { status: PlaybookRecord['status'] } | undefined
  if (!current) throw new Error('Experience rule was not found.')
  if (current.status !== 'pending') throw new Error('Only pending experience rules can be decided.')
  const decisionAt = new Date().toISOString()
  appendProjectionEvent(db, {
    aggregateType: 'repo_playbook',
    aggregateId: ruleId,
    eventType: 'repo_playbook.decided',
    payload: { decision, decisionAt },
    occurredAt: decisionAt
  }, () => {
    // Purpose: Update the rule status and decision timestamp in the matching event transaction.
    db.prepare('UPDATE repo_playbooks SET status = ?, decision_at = ?, updated_at = ? WHERE id = ?')
      .run(decision, decisionAt, decisionAt, ruleId)
  })
}

export function editPlaybook(db: Database.Database, input: EditPlaybookInput): PlaybookRecord {
  // Purpose: Save human-edited playbook content and scope tags with an immutable audit event.
  const current = readPlaybook(db, input.ruleId)
  if (current.ruleContent === input.ruleContent && JSON.stringify(current.scopeTags) === JSON.stringify(input.scopeTags)) {
    return current
  }
  const updatedAt = new Date().toISOString()
  appendProjectionEvent(db, {
    aggregateType: 'repo_playbook',
    aggregateId: input.ruleId,
    eventType: 'repo_playbook.edited',
    payload: { ruleContent: input.ruleContent, scopeTags: input.scopeTags, updatedAt },
    occurredAt: updatedAt
  }, () => {
    // Purpose: Update editable rule fields without changing its human-approved status.
    db.prepare(`
      UPDATE repo_playbooks SET rule_content = ?, scope_tags_json = ?, updated_at = ? WHERE id = ?
    `).run(input.ruleContent, JSON.stringify(input.scopeTags), updatedAt, input.ruleId)
  })
  return readPlaybook(db, input.ruleId)
}

export function setPlaybookPinned(db: Database.Database, ruleId: string, isPinned: boolean): PlaybookRecord {
  // Purpose: Prioritize or unprioritize one approved rule in future Agent context.
  const current = readPlaybook(db, ruleId)
  if (current.status !== 'approved') throw new Error('Only approved experience rules can be pinned.')
  if (current.isPinned === isPinned) return current
  const updatedAt = new Date().toISOString()
  appendProjectionEvent(db, {
    aggregateType: 'repo_playbook',
    aggregateId: ruleId,
    eventType: 'repo_playbook.pin_changed',
    payload: { isPinned, updatedAt },
    occurredAt: updatedAt
  }, () => {
    // Purpose: Persist the pinned state in the same transaction as its audit event.
    db.prepare('UPDATE repo_playbooks SET is_pinned = ?, updated_at = ? WHERE id = ?')
      .run(Number(isPinned), updatedAt, ruleId)
  })
  return readPlaybook(db, ruleId)
}

export function deletePlaybook(db: Database.Database, ruleId: string): void {
  // Purpose: Remove one rule from future prompts while retaining its deletion event for audit.
  const current = readPlaybook(db, ruleId)
  const deletedAt = new Date().toISOString()
  appendProjectionEvent(db, {
    aggregateType: 'repo_playbook',
    aggregateId: ruleId,
    eventType: 'repo_playbook.deleted',
    payload: { ...current, deletedAt },
    occurredAt: deletedAt
  }, () => {
    // Purpose: Delete the query projection only after the immutable deletion event is appended.
    db.prepare('DELETE FROM repo_playbooks WHERE id = ?').run(ruleId)
  })
}
