ALTER TABLE archived_task_outcomes ADD COLUMN allow_revision_learning INTEGER NOT NULL DEFAULT 0 CHECK(allow_revision_learning IN (0,1));
ALTER TABLE archived_task_outcomes ADD COLUMN source_original_refs TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_original_refs));
ALTER TABLE archived_outcome_reuses ADD COLUMN share_for_team_skills INTEGER NOT NULL DEFAULT 0 CHECK(share_for_team_skills IN (0,1));
ALTER TABLE archived_outcome_reuses ADD COLUMN applies_when TEXT;

CREATE TABLE archived_outcome_links (
  archive_id TEXT NOT NULL REFERENCES archived_task_outcomes(id),
  kind TEXT NOT NULL CHECK(kind IN ('data','code','result','revision','outcome','project')),
  target_id TEXT NOT NULL,
  target_version INTEGER NOT NULL CHECK(target_version > 0),
  sha256 TEXT CHECK(sha256 IS NULL OR length(sha256)=64),
  CHECK((kind IN ('data','code','result','revision') AND sha256 IS NOT NULL) OR
        (kind IN ('outcome','project') AND sha256 IS NULL)),
  PRIMARY KEY(archive_id,kind,target_id,target_version)
) STRICT;

CREATE TABLE outcome_revision_evidence (
  id TEXT PRIMARY KEY,
  archive_id TEXT NOT NULL REFERENCES archived_task_outcomes(id),
  owner_id TEXT NOT NULL REFERENCES members(id),
  actor_id TEXT NOT NULL REFERENCES members(id),
  after_sha256 TEXT NOT NULL CHECK(length(after_sha256)=64),
  origin TEXT NOT NULL CHECK(origin IN ('human','model','mixed','unknown')),
  document TEXT NOT NULL CHECK(json_valid(document)),
  source_id TEXT,
  created_at TEXT NOT NULL,
  withdrawn_at TEXT,
  UNIQUE(owner_id,actor_id,after_sha256),
  UNIQUE(owner_id,source_id),
  FOREIGN KEY(owner_id,source_id) REFERENCES library_learning_sources(owner_id,id),
  CHECK(source_id IS NULL OR origin='human')
) STRICT;
CREATE INDEX outcome_revision_evidence_by_archive
  ON outcome_revision_evidence(archive_id,created_at,id) WHERE withdrawn_at IS NULL;
CREATE UNIQUE INDEX outcome_revision_adopted_once ON outcome_revision_evidence(owner_id,after_sha256) WHERE source_id IS NOT NULL;

CREATE TABLE outcome_model_versions (
  owner_id TEXT NOT NULL REFERENCES members(id),
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  PRIMARY KEY(owner_id,sha256)
) STRICT;
