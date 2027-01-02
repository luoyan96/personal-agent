CREATE TABLE team_task_research (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  version INTEGER NOT NULL CHECK(version > 0),
  paused INTEGER NOT NULL CHECK(paused IN (0,1)),
  pause_reason TEXT NOT NULL,
  document TEXT NOT NULL CHECK(json_valid(document))
) STRICT;

CREATE TABLE project_handoffs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES team_task_nodes(id),
  created_by TEXT NOT NULL REFERENCES members(id),
  receiver_id TEXT NOT NULL REFERENCES members(id),
  version INTEGER NOT NULL CHECK(version > 0),
  state TEXT NOT NULL CHECK(state IN ('pending','accepted','declined','cancelled')),
  note TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX project_handoffs_created ON project_handoffs(project_id, created_by, created_at);
CREATE INDEX project_handoffs_received ON project_handoffs(project_id, receiver_id, created_at);

CREATE TABLE project_handoff_tasks (
  handoff_id TEXT NOT NULL REFERENCES project_handoffs(id),
  task_id TEXT NOT NULL REFERENCES tasks(id),
  previous_assignment_id TEXT NOT NULL REFERENCES assignments(id),
  task_version INTEGER NOT NULL,
  research_version INTEGER NOT NULL,
  research_snapshot TEXT NOT NULL CHECK(json_valid(research_snapshot)),
  PRIMARY KEY(handoff_id, task_id)
) STRICT;
CREATE INDEX project_handoff_tasks_task ON project_handoff_tasks(task_id);
