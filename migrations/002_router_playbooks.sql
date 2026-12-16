ALTER TABLE subtasks ADD COLUMN tier TEXT CHECK(tier IS NULL OR tier IN ('T1', 'T2', 'T3', 'T4'));

ALTER TABLE repo_playbooks ADD COLUMN status TEXT NOT NULL DEFAULT 'approved'
  CHECK(status IN ('pending', 'approved', 'rejected'));
ALTER TABLE repo_playbooks ADD COLUMN decision_at TEXT;

CREATE INDEX repo_playbooks_project_status_idx ON repo_playbooks(project_id, status, created_at);
