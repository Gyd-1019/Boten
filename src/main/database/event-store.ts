import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3-electron'
import type { CreateProjectInput } from '../../shared/config-schema'
import type { ProjectRecord } from '../../shared/contracts'

interface ProjectCreatedEvent {
  aggregateType: 'project'
  aggregateId: string
  eventType: 'project.created'
  payload: {
    id: string
    name: string
    repoPath: string
    defaultTestCommand: string | null
    defaultBuildCommand: string | null
    authorizationMode: CreateProjectInput['authorizationMode']
    createdAt: string
  }
}

interface TicketCreatedEvent {
  aggregateType: 'ticket'
  aggregateId: string
  eventType: 'ticket.created'
  payload: {
    id: string
    projectId: string
    title: string
    description: string
    createdAt: string
  }
}

type DomainEvent = ProjectCreatedEvent | TicketCreatedEvent

function appendDomainEvent(db: Database.Database, event: DomainEvent): void {
  // Purpose: Append an immutable event and update its query projection atomically.
  appendProjectionEvent(db, {
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    eventType: event.eventType,
    payload: event.payload,
    occurredAt: event.payload.createdAt
  }, () => {
    // Purpose: Apply the matching project or ticket projection for its creation event.
    if (event.eventType === 'project.created') {
      db.prepare(`
        INSERT INTO projects(id, name, repo_path, default_test_command, default_build_command, authorization_mode, created_at, updated_at)
        VALUES (@id, @name, @repoPath, @defaultTestCommand, @defaultBuildCommand, @authorizationMode, @createdAt, @createdAt)
      `).run(event.payload)
      return
    }

    db.prepare(`
      INSERT INTO tickets(id, project_id, title, description, created_at, updated_at)
      VALUES (@id, @projectId, @title, @description, @createdAt, @createdAt)
    `).run(event.payload)
  })
}

export function appendProjectionEvent<TPayload extends object>(
  db: Database.Database,
  event: {
    aggregateType: string
    aggregateId: string
    eventType: string
    payload: TPayload
    occurredAt: string
  },
  applyProjection: () => void
): void {
  // Purpose: Append a typed aggregate event and its projection update within one writer transaction.
  db.transaction(() => {
    // Purpose: Serialize event sequencing, append, and projection in the same writer transaction.
    const versionRow = db.prepare(
      'SELECT COALESCE(MAX(aggregate_version), 0) AS version FROM domain_events WHERE aggregate_type = ? AND aggregate_id = ?'
    ).get(event.aggregateType, event.aggregateId) as { version: number }
    const aggregateVersion = versionRow.version + 1
    db.prepare(`
      INSERT INTO domain_events(event_id, aggregate_type, aggregate_id, aggregate_version, event_type, payload_json, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      event.aggregateType,
      event.aggregateId,
      aggregateVersion,
      event.eventType,
      JSON.stringify(event.payload),
      event.occurredAt
    )
    applyProjection()
  }).immediate()
}

export function createProject(db: Database.Database, input: CreateProjectInput): ProjectRecord {
  // Purpose: Record project creation as an event and return the resulting projection.
  const id = randomUUID()
  const createdAt = new Date().toISOString()
  appendDomainEvent(db, {
    aggregateType: 'project',
    aggregateId: id,
    eventType: 'project.created',
    payload: {
      id,
      name: input.name,
      repoPath: input.repoPath,
      defaultTestCommand: input.defaultTestCommand ?? null,
      defaultBuildCommand: input.defaultBuildCommand ?? null,
      authorizationMode: input.authorizationMode,
      createdAt
    }
  })
  return db.prepare(`
    SELECT id, name, repo_path AS repoPath, default_test_command AS defaultTestCommand,
      default_build_command AS defaultBuildCommand, authorization_mode AS authorizationMode,
      created_at AS createdAt, updated_at AS updatedAt
    FROM projects WHERE id = ?
  `).get(id) as ProjectRecord
}

export function listProjects(db: Database.Database): ProjectRecord[] {
  // Purpose: Read project query projections in stable creation order.
  return db.prepare(`
    SELECT id, name, repo_path AS repoPath, default_test_command AS defaultTestCommand,
      default_build_command AS defaultBuildCommand, authorization_mode AS authorizationMode,
      created_at AS createdAt, updated_at AS updatedAt
    FROM projects ORDER BY created_at, id
  `).all() as ProjectRecord[]
}

export function appendTicketCreatedEvent(
  db: Database.Database,
  input: Omit<TicketCreatedEvent['payload'], 'id' | 'createdAt'>
): string {
  // Purpose: Add a ticket event and matching ticket projection in one database transaction.
  const id = randomUUID()
  appendDomainEvent(db, {
    aggregateType: 'ticket',
    aggregateId: id,
    eventType: 'ticket.created',
    payload: { id, ...input, createdAt: new Date().toISOString() }
  })
  return id
}
