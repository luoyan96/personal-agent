CREATE TABLE archived_task_outcomes (
  id TEXT PRIMARY KEY,
  task_kind TEXT NOT NULL CHECK(task_kind IN ('personal','research')),
  task_id TEXT NOT NULL,
  lab_id TEXT REFERENCES labs(id),
  owner_id TEXT NOT NULL REFERENCES members(id),
  source_id TEXT NOT NULL,
  source_version INTEGER NOT NULL CHECK(source_version > 0),
  source_fingerprint TEXT NOT NULL CHECK(length(source_fingerprint)=64),
  scope TEXT NOT NULL CHECK(scope IN ('owner_private','task_scoped')),
  created_at TEXT NOT NULL,
  withdrawn_at TEXT,
  CHECK((task_kind='personal' AND lab_id IS NULL AND scope='owner_private') OR
        (task_kind='research' AND lab_id IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX archived_task_outcomes_active_source
  ON archived_task_outcomes(task_kind,task_id,source_id,source_version,owner_id,scope) WHERE withdrawn_at IS NULL;
CREATE INDEX archived_task_outcomes_by_owner ON archived_task_outcomes(owner_id,created_at DESC,id DESC);
CREATE INDEX archived_task_outcomes_by_lab ON archived_task_outcomes(lab_id,created_at DESC,id DESC) WHERE scope='task_scoped';

CREATE TABLE archived_outcome_reuses (
  id TEXT PRIMARY KEY,
  archive_id TEXT NOT NULL REFERENCES archived_task_outcomes(id),
  author_id TEXT NOT NULL REFERENCES members(id),
  kind TEXT NOT NULL CHECK(kind IN ('method','template')),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  content TEXT NOT NULL CHECK(length(content) BETWEEN 1 AND 8000),
  created_at TEXT NOT NULL,
  withdrawn_at TEXT
) STRICT;

CREATE INDEX archived_outcome_reuses_by_archive ON archived_outcome_reuses(archive_id,created_at,id);
