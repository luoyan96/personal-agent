-- Independent human-authored updates, separate from task status and delivery versions.
CREATE TABLE task_progress_entries (
  id TEXT PRIMARY KEY,
  personal_task_id TEXT REFERENCES personal_work_tasks(id) ON DELETE CASCADE,
  team_task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES members(id),
  text TEXT NOT NULL CHECK(length(trim(text)) > 0 AND length(text) <= 8000),
  references_json TEXT NOT NULL CHECK(json_valid(references_json)),
  version INTEGER NOT NULL CHECK(version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((personal_task_id IS NULL) != (team_task_id IS NULL))
) STRICT;
CREATE INDEX task_progress_personal ON task_progress_entries(personal_task_id, created_at, id);
CREATE INDEX task_progress_team ON task_progress_entries(team_task_id, created_at, id);
