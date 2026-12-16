import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3-electron'
import { z } from 'zod'
import type { RouterHistoryRecord } from '../../shared/execution-contracts'
import { appendProjectionEvent } from '../database/event-store'

const routerHistoryPayloadSchema = z.object({
  projectId: z.string().uuid(),
  ticketId: z.string().uuid(),
  assignmentId: z.string().uuid().nullable(),
  kind: z.enum(['triage', 'fast-path', 'handoff-review']),
  outcome: z.enum(['applied', 'failed']),
  summary: z.string().max(1000),
  subtasks: z.array(z.object({
    title: z.string().min(1).max(300),
    tier: z.enum(['T1', 'T2', 'T3', 'T4']),
    changed: z.boolean()
  }).strict()).max(20),
  playbookSuggested: z.boolean()
}).strict()

interface RouterHistoryRow {
  id: string
  projectName: string
  payloadJson: string
  createdAt: string
}

type RouterHistoryInput = Omit<RouterHistoryRecord, 'id' | 'projectName' | 'createdAt'>

export function recordRouterHistory(db: Database.Database, input: RouterHistoryInput): void {
  // Purpose: Persist a compact Router decision in the immutable domain-event ledger.
  const id = randomUUID()
  const createdAt = new Date().toISOString()
  appendProjectionEvent(db, {
    aggregateType: 'router_decision',
    aggregateId: id,
    eventType: 'router.decision_recorded',
    payload: { ...input, summary: input.summary.slice(0, 1000) },
    occurredAt: createdAt
  }, () => {
    // Purpose: Keep the event ledger as the authoritative Router history projection.
  })
}

export function listRouterHistory(db: Database.Database, projectId?: string): RouterHistoryRecord[] {
  // Purpose: Read the latest bounded Router decisions without returning prompt or terminal contents.
  const rows = projectId
    ? db.prepare(`
      SELECT event.aggregate_id AS id, project.name AS projectName, event.payload_json AS payloadJson,
        event.occurred_at AS createdAt
      FROM domain_events event
      JOIN projects project ON project.id = json_extract(event.payload_json, '$.projectId')
      WHERE event.aggregate_type = 'router_decision' AND json_extract(event.payload_json, '$.projectId') = ?
      ORDER BY event.id DESC LIMIT 100
    `).all(projectId) as RouterHistoryRow[]
    : db.prepare(`
      SELECT event.aggregate_id AS id, project.name AS projectName, event.payload_json AS payloadJson,
        event.occurred_at AS createdAt
      FROM domain_events event
      JOIN projects project ON project.id = json_extract(event.payload_json, '$.projectId')
      WHERE event.aggregate_type = 'router_decision'
      ORDER BY event.id DESC LIMIT 100
    `).all() as RouterHistoryRow[]

  return rows.map((row) => {
    // Purpose: Validate the stored decision payload before returning its typed audit view.
    const payload = routerHistoryPayloadSchema.parse(JSON.parse(row.payloadJson))
    return { id: row.id, projectName: row.projectName, createdAt: row.createdAt, ...payload }
  })
}

