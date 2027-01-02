ALTER TABLE assistant_progress_preferences ADD COLUMN project_enabled INTEGER CHECK(project_enabled IN (0,1));
ALTER TABLE assistant_progress_preferences ADD COLUMN intensity TEXT NOT NULL DEFAULT 'balanced' CHECK(intensity IN ('quiet','balanced','active'));
ALTER TABLE assistant_progress_preferences ADD COLUMN focus_kind TEXT CHECK(focus_kind IN ('project','personal_project','topic','task','personal_task'));
ALTER TABLE assistant_progress_preferences ADD COLUMN focus_target_id TEXT;
ALTER TABLE assistant_progress_preferences ADD COLUMN focus_until TEXT;

ALTER TABLE assistant_progress_reviews ADD COLUMN resumed_at INTEGER;
ALTER TABLE assistant_progress_scopes ADD COLUMN resumed_at INTEGER;
ALTER TABLE assistant_progress_scopes ADD COLUMN refused INTEGER NOT NULL DEFAULT 0 CHECK(refused IN (0,1));
ALTER TABLE assistant_progress_deliveries ADD COLUMN subject_key TEXT;

CREATE TABLE assistant_progress_subject_stops (
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  evidence_ref TEXT NOT NULL,
  stopped INTEGER NOT NULL CHECK(stopped IN (0,1)),
  resumed_at INTEGER,
  PRIMARY KEY(member_id,evidence_ref)
) STRICT;

CREATE TABLE assistant_progress_legacy_optouts (
  member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE
) STRICT;

INSERT INTO assistant_progress_legacy_optouts(member_id)
SELECT member_id FROM assistant_progress_preferences WHERE enabled=0
UNION SELECT member_id FROM assistant_proactive_settings WHERE mode<>'contextual' OR learn_from_chat=0;
