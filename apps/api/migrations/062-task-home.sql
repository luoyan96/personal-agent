CREATE TABLE personal_task_home_defaults (
  member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  layout TEXT NOT NULL CHECK(layout IN ('list','matrix'))
) STRICT;

CREATE TABLE personal_task_home_plans (
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  task_key TEXT NOT NULL,
  PRIMARY KEY(member_id, day, task_key)
) STRICT;
