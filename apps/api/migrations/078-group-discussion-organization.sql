CREATE TABLE group_organization_sessions (
 conversation_id TEXT PRIMARY KEY REFERENCES chat_conversations(id),
 id TEXT NOT NULL UNIQUE,
 authorized_by TEXT NOT NULL REFERENCES members(id),
 lab_id TEXT NOT NULL REFERENCES labs(id),
 sequence_floor INTEGER NOT NULL,
 started_at_ms INTEGER NOT NULL,
 ends_at_ms INTEGER NOT NULL,
 CHECK(ends_at_ms > started_at_ms)
) STRICT;

CREATE TRIGGER group_organization_account_revoked AFTER UPDATE OF disabled ON auth_accounts
 WHEN NEW.disabled!=0 AND OLD.disabled=0
 BEGIN
  DELETE FROM group_organization_sessions WHERE authorized_by=NEW.member_id;
 END;

CREATE TRIGGER group_organization_lab_removed AFTER UPDATE OF status ON lab_memberships
 WHEN NEW.status='removed' AND OLD.status='active'
 BEGIN
  DELETE FROM group_organization_sessions WHERE authorized_by=NEW.member_id AND lab_id=NEW.lab_id;
 END;

CREATE TRIGGER group_organization_legacy_lab_removed AFTER INSERT ON lab_memberships
 WHEN NEW.status='removed'
 BEGIN
  DELETE FROM group_organization_sessions WHERE authorized_by=NEW.member_id AND lab_id=NEW.lab_id;
 END;

ALTER TABLE group_shared_versions ADD COLUMN assignment_draft TEXT
 CHECK(assignment_draft IS NULL OR json_valid(assignment_draft));
ALTER TABLE group_shared_entries ADD COLUMN organization_session_id TEXT;
CREATE INDEX group_session_assignment_drafts ON group_shared_entries(organization_session_id)
 WHERE kind='task_draft' AND organization_session_id IS NOT NULL;

CREATE TABLE group_assignment_batches (
 entry_id TEXT PRIMARY KEY REFERENCES group_shared_entries(id),
 entry_version INTEGER NOT NULL,
 plan_id TEXT NOT NULL UNIQUE REFERENCES plans(id),
 assignment_count INTEGER NOT NULL CHECK(assignment_count BETWEEN 1 AND 20),
 request_hash TEXT NOT NULL
) STRICT;
