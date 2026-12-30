CREATE TABLE assistant_progress_preferences (
  member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  time_zone TEXT NOT NULL,
  quiet_hours TEXT CHECK(quiet_hours IS NULL OR json_valid(quiet_hours)),
  version INTEGER NOT NULL CHECK(version > 0)
) STRICT;

CREATE TABLE assistant_progress_scopes (
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('project','personal_project','topic','task','personal_task')),
  target_id TEXT NOT NULL,
  reduced INTEGER NOT NULL CHECK(reduced IN (0,1)),
  version INTEGER NOT NULL CHECK(version > 0),
  PRIMARY KEY(member_id, kind, target_id)
) STRICT;

CREATE TABLE task_explorations (
  task_id TEXT PRIMARY KEY REFERENCES personal_work_tasks(id) ON DELETE CASCADE,
  document TEXT NOT NULL CHECK(json_valid(document)),
  version INTEGER NOT NULL CHECK(version > 0)
) STRICT;
