CREATE TABLE outcome_publication_submissions (
  id TEXT PRIMARY KEY,
  archive_id TEXT NOT NULL REFERENCES archived_task_outcomes(id),
  owner_id TEXT NOT NULL REFERENCES members(id),
  venue TEXT NOT NULL,
  submitted_on TEXT NOT NULL,
  manuscript TEXT NOT NULL CHECK(json_valid(manuscript)),
  source_version INTEGER NOT NULL CHECK(source_version > 0),
  fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(archive_id, owner_id, fingerprint)
) STRICT;

CREATE TABLE outcome_follow_up_tasks (
  task_id TEXT PRIMARY KEY REFERENCES personal_work_tasks(id),
  archive_id TEXT NOT NULL REFERENCES archived_task_outcomes(id),
  owner_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK(kind IN ('peer_revision','resubmission','derivative')),
  submission_id TEXT REFERENCES outcome_publication_submissions(id),
  source_version INTEGER NOT NULL CHECK(source_version > 0),
  manuscript TEXT NOT NULL CHECK(json_valid(manuscript)),
  experiments TEXT NOT NULL CHECK(json_valid(experiments)),
  fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(archive_id, owner_id, fingerprint),
  CHECK(kind='derivative' OR submission_id IS NOT NULL)
) STRICT;
