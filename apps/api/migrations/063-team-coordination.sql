ALTER TABLE assignments ADD COLUMN role TEXT NOT NULL DEFAULT 'lead' CHECK(role IN ('lead','collaborator'));
DROP INDEX one_lead_commitment;
DROP INDEX one_pending_invitation;
CREATE UNIQUE INDEX one_lead_commitment ON assignments(task_id) WHERE role='lead' AND status='accepted';
CREATE UNIQUE INDEX one_pending_invitation ON assignments(task_id) WHERE role='lead' AND status='pending';
CREATE UNIQUE INDEX one_open_collaboration ON assignments(task_id,member_id) WHERE role='collaborator' AND status IN ('pending','accepted');

CREATE TABLE team_review_sessions (
  deliverable_id TEXT PRIMARY KEY REFERENCES deliverables(id),
  id TEXT NOT NULL UNIQUE,
  reviewer_id TEXT NOT NULL REFERENCES members(id),
  revision INTEGER NOT NULL,
  deliverable_version INTEGER NOT NULL,
  started_at TEXT NOT NULL
) STRICT;

CREATE INDEX team_task_children ON tasks(json_extract(document,'$.parentTaskId'),status);

CREATE TABLE deliverable_dependency_versions (
  deliverable_id TEXT NOT NULL REFERENCES deliverables(id),
  upstream_id TEXT NOT NULL REFERENCES tasks(id),
  revision INTEGER NOT NULL,
  PRIMARY KEY(deliverable_id,upstream_id)
) STRICT;
