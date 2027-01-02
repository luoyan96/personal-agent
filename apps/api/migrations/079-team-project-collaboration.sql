CREATE TABLE team_task_project_references (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES team_task_nodes(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(task_id, project_id)
) STRICT;
CREATE INDEX team_task_projects_by_project ON team_task_project_references(project_id, task_id);

CREATE TABLE team_task_outcome_references (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  outcome_id TEXT NOT NULL REFERENCES archived_task_outcomes(id) ON DELETE CASCADE,
  PRIMARY KEY(task_id, outcome_id)
) STRICT;

CREATE TABLE team_project_group_references (
  project_id TEXT NOT NULL REFERENCES team_task_nodes(id) ON DELETE CASCADE,
  group_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  PRIMARY KEY(project_id, group_id)
) STRICT;
CREATE INDEX team_project_groups_by_group ON team_project_group_references(group_id, project_id);

CREATE TABLE team_project_change_views (
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  lab_id TEXT NOT NULL REFERENCES labs(id) ON DELETE CASCADE,
  project_scope TEXT NOT NULL,
  viewed_at TEXT NOT NULL,
  PRIMARY KEY(member_id, lab_id, project_scope)
) STRICT;

CREATE INDEX task_events_by_task_sequence ON task_events(task_id, sequence DESC);
