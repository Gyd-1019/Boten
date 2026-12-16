import Database from 'better-sqlite3-electron'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import initialMigration from '../../../migrations/001_initial.sql?raw'
import phaseThreeMigration from '../../../migrations/002_router_playbooks.sql?raw'
import type { MigrationRecord, MigrationStatus } from '../../shared/contracts'

interface MigrationRow {
  version: number
  name: string
  applied_at: string
}

const migrations = [
  { version: 1, name: 'initial_schema', sql: initialMigration },
  { version: 2, name: 'router_playbooks', sql: phaseThreeMigration }
]

export function openDatabase(filename: string): Database.Database {
  // Purpose: Open the single-writer database, enforce connection pragmas, and apply migrations.
  mkdirSync(dirname(filename), { recursive: true })
  const db = new Database(filename)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  const journalMode = db.pragma('journal_mode', { simple: true })
  const foreignKeys = db.pragma('foreign_keys', { simple: true })
  const busyTimeout = db.pragma('busy_timeout', { simple: true })

  if (journalMode !== 'wal' || foreignKeys !== 1 || busyTimeout !== 5000) {
    db.close()
    throw new Error('SQLite connection pragmas could not be established')
  }

  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`)

  for (const migration of migrations) {
    const alreadyApplied = db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(migration.version)
    if (alreadyApplied) continue

    db.transaction(() => {
      // Purpose: Apply the schema and mark it applied within one SQLite transaction.
      db.exec(migration.sql)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)')
        .run(migration.version, migration.name, new Date().toISOString())
    }).immediate()
  }

  return db
}

export function getMigrationStatus(db: Database.Database): MigrationStatus {
  // Purpose: Return the applied migration ledger and whether the database is current.
  const rows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version')
    .all() as MigrationRow[]
  const appliedMigrations: MigrationRecord[] = rows.map((row) => {
    // Purpose: Convert one persisted migration record to the public IPC shape.
    return { version: row.version, name: row.name, appliedAt: row.applied_at }
  })
  const currentVersion = appliedMigrations.at(-1)?.version ?? 0
  const latestVersion = migrations.at(-1)?.version ?? 0

  return {
    currentVersion,
    latestVersion,
    isUpToDate: currentVersion === latestVersion,
    appliedMigrations
  }
}
