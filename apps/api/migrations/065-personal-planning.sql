CREATE TABLE personal_task_classification (
  member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK(mode IN ('automatic','suggest','off'))
) STRICT;

CREATE TABLE personal_task_collaboration_plans (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  document TEXT NOT NULL CHECK(json_valid(document))
) STRICT;

ALTER TABLE assistant_progress_deliveries ADD COLUMN evidence_fingerprint TEXT;
ALTER TABLE assistant_progress_deliveries ADD COLUMN text_digest TEXT;
CREATE INDEX assistant_progress_evidence_delivery ON assistant_progress_deliveries(member_id,evidence_fingerprint);
