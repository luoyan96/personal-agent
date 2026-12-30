CREATE TABLE library_learning_sources (
  owner_id TEXT NOT NULL REFERENCES members(id),
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  revoked_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id,id)
) STRICT;

CREATE TABLE library_learning_files (
  owner_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  id TEXT NOT NULL,
  revision TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  text_digest TEXT NOT NULL,
  truncated INTEGER NOT NULL CHECK(truncated IN (0,1)),
  PRIMARY KEY(owner_id,source_id,id),
  FOREIGN KEY(owner_id,source_id) REFERENCES library_learning_sources(owner_id,id)
) STRICT;

CREATE TABLE library_learning_chunks (
  owner_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  start INTEGER NOT NULL CHECK(start >= 0),
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','learning','blocked','failed','completed')),
  attempts INTEGER NOT NULL CHECK(attempts >= 0),
  available_at INTEGER NOT NULL,
  claim_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id,source_id,file_id,start),
  FOREIGN KEY(owner_id,source_id,file_id) REFERENCES library_learning_files(owner_id,source_id,id) ON DELETE CASCADE
) STRICT;

CREATE INDEX library_learning_chunks_queue ON library_learning_chunks(available_at,owner_id,source_id,file_id,start)
  WHERE status IN ('pending','learning','blocked');

CREATE TABLE learned_skills (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  version INTEGER NOT NULL CHECK(version > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(owner_id,id),
  UNIQUE(owner_id,source_id,id),
  FOREIGN KEY(owner_id,source_id) REFERENCES library_learning_sources(owner_id,id)
) STRICT;

CREATE TABLE learned_skill_categories (
  owner_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  category_key TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  PRIMARY KEY(owner_id,source_id,category_key),
  FOREIGN KEY(owner_id,source_id,skill_id) REFERENCES learned_skills(owner_id,source_id,id)
) STRICT;

CREATE TABLE learned_skill_contributions (
  owner_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  chunk_start INTEGER NOT NULL,
  skill_id TEXT NOT NULL,
  evidence_start INTEGER NOT NULL,
  evidence_end INTEGER NOT NULL CHECK(evidence_end > evidence_start),
  document TEXT NOT NULL CHECK(json_valid(document)),
  PRIMARY KEY(owner_id,source_id,file_id,chunk_start,skill_id),
  FOREIGN KEY(owner_id,source_id,file_id,chunk_start) REFERENCES library_learning_chunks(owner_id,source_id,file_id,start) ON DELETE CASCADE,
  FOREIGN KEY(owner_id,source_id,skill_id) REFERENCES learned_skills(owner_id,source_id,id)
) STRICT;

CREATE INDEX learned_skill_contributions_by_skill ON learned_skill_contributions(owner_id,source_id,skill_id,file_id,chunk_start);

CREATE TABLE learned_skill_uses (
  message_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK(version > 0),
  snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
  PRIMARY KEY(message_id,skill_id),
  FOREIGN KEY(owner_id,skill_id) REFERENCES learned_skills(owner_id,id)
) STRICT;

CREATE TABLE learned_workbench_checks (
  request_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES members(id),
  task_id TEXT NOT NULL
) STRICT;
