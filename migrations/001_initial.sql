CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(trim(name)) > 0),
  repo_path TEXT NOT NULL UNIQUE,
  default_test_command TEXT,
  default_build_command TEXT,
  authorization_mode TEXT NOT NULL DEFAULT 'observe' CHECK(authorization_mode IN ('off', 'observe', 'auto')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE tickets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK(length(trim(title)) > 0),
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'planning', 'running', 'review', 'completed', 'failed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE subtasks (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK(sequence > 0),
  title TEXT NOT NULL CHECK(length(trim(title)) > 0),
  instructions TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'assigned', 'running', 'blocked', 'completed', 'failed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(ticket_id, sequence)
);

CREATE TABLE assignments (
  id TEXT PRIMARY KEY,
  subtask_id TEXT NOT NULL REFERENCES subtasks(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL CHECK(attempt > 0),
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'starting', 'running', 'blocked', 'completed', 'failed', 'cancelled')),
  tier TEXT CHECK(tier IS NULL OR tier IN ('T1', 'T2', 'T3', 'T4')),
  agent_id TEXT,
  model_id TEXT,
  reasoning_effort TEXT,
  escalation_level INTEGER NOT NULL DEFAULT 0 CHECK(escalation_level >= 0),
  worktree_path TEXT,
  external_session_id TEXT,
  config_snapshot_json TEXT CHECK(config_snapshot_json IS NULL OR json_valid(config_snapshot_json)),
  handoff_packet_json TEXT CHECK(handoff_packet_json IS NULL OR json_valid(handoff_packet_json)),
  cost_usd REAL CHECK(cost_usd IS NULL OR cost_usd >= 0),
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(subtask_id, attempt)
);

CREATE TABLE assignment_progress (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  milestone TEXT NOT NULL CHECK(length(trim(milestone)) > 0),
  percent REAL CHECK(percent IS NULL OR (percent >= 0 AND percent <= 100)),
  message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  channel TEXT NOT NULL,
  destination TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  status TEXT NOT NULL DEFAULT 'pending_approval' CHECK(status IN ('pending_approval', 'approved', 'sending', 'sent', 'failed', 'cancelled')),
  approved_at TEXT,
  sent_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE repo_playbooks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  scope_tags_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(scope_tags_json)),
  rule_content TEXT NOT NULL CHECK(length(trim(rule_content)) > 0),
  source_ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  is_pinned INTEGER NOT NULL DEFAULT 0 CHECK(is_pinned IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE agent_telemetry (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  task_type TEXT NOT NULL,
  tier TEXT NOT NULL CHECK(tier IN ('T1', 'T2', 'T3', 'T4')),
  agent_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  first_pass_successes INTEGER NOT NULL DEFAULT 0 CHECK(first_pass_successes >= 0),
  escalation_count INTEGER NOT NULL DEFAULT 0 CHECK(escalation_count >= 0),
  total_duration_ms INTEGER NOT NULL DEFAULT 0 CHECK(total_duration_ms >= 0),
  cost_sum_usd REAL CHECK(cost_sum_usd IS NULL OR cost_sum_usd >= 0),
  reported_cost_count INTEGER NOT NULL DEFAULT 0 CHECK(reported_cost_count >= 0),
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, task_type, tier, agent_id, model_id)
);

CREATE TABLE domain_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  aggregate_version INTEGER NOT NULL CHECK(aggregate_version > 0),
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  occurred_at TEXT NOT NULL,
  UNIQUE(aggregate_type, aggregate_id, aggregate_version)
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE INDEX idx_tickets_project_status ON tickets(project_id, status, created_at);
CREATE INDEX idx_subtasks_ticket_status ON subtasks(ticket_id, status, sequence);
CREATE INDEX idx_assignments_subtask_attempt ON assignments(subtask_id, attempt DESC);
CREATE INDEX idx_assignment_progress_assignment ON assignment_progress(assignment_id, created_at);
CREATE INDEX idx_outbox_status_created ON outbox(status, created_at);
CREATE INDEX idx_playbooks_project ON repo_playbooks(project_id, is_pinned DESC, created_at DESC);
CREATE INDEX idx_events_aggregate ON domain_events(aggregate_type, aggregate_id, aggregate_version);

CREATE TRIGGER domain_events_no_update
BEFORE UPDATE ON domain_events
BEGIN
  SELECT RAISE(ABORT, 'domain_events is append-only');
END;

CREATE TRIGGER domain_events_no_delete
BEFORE DELETE ON domain_events
BEGIN
  SELECT RAISE(ABORT, 'domain_events is append-only');
END;
