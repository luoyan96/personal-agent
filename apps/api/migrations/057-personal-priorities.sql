-- Per-account overlays have no authority to update a task or its workflow.
CREATE TABLE personal_task_priorities (
 owner_id TEXT NOT NULL REFERENCES members(id),
 card_id TEXT NOT NULL,
 manual_quadrant TEXT CHECK(manual_quadrant IN ('urgent_important','important_not_urgent','urgent_not_important','neither')),
 manual_minutes INTEGER CHECK(manual_minutes BETWEEN 1 AND 600000),
 manual_progress INTEGER CHECK(manual_progress BETWEEN 0 AND 100),
 manual_at TEXT,
 ai_quadrant TEXT CHECK(ai_quadrant IN ('urgent_important','important_not_urgent','urgent_not_important','neither')),
 ai_minutes INTEGER CHECK(ai_minutes BETWEEN 1 AND 600000),
 ai_reason TEXT CHECK(length(ai_reason) BETWEEN 1 AND 200),
 ai_fingerprint TEXT,
 ai_at INTEGER,
 version INTEGER NOT NULL CHECK(version>=1),
 PRIMARY KEY(owner_id,card_id)
) STRICT;

CREATE TABLE personal_priority_refreshes (
 owner_id TEXT PRIMARY KEY REFERENCES members(id),
 lease_id TEXT NOT NULL,
 lease_until INTEGER NOT NULL,
 retry_at INTEGER NOT NULL
) STRICT;
CREATE INDEX personal_priority_active_refresh ON personal_priority_refreshes(lease_until);
