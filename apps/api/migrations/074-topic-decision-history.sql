ALTER TABLE assistant_topic_entries ADD COLUMN decision_option TEXT
  CHECK(decision_option IS NULL OR section='decision' AND decision_option IN ('considering','rejected'));
ALTER TABLE assistant_topic_entries ADD COLUMN resolution_reason TEXT;
ALTER TABLE assistant_topic_entries ADD COLUMN resolution_message_id TEXT;

-- Preserve relationship ids, versions, pause state and withdrawal behavior.
-- Open questions and their closure survive time and task conversion.
DROP TRIGGER assistant_relationship_withdraw;
DROP TRIGGER assistant_outreach_forget;
CREATE TABLE assistant_relationship_memories_next (
 id TEXT PRIMARY KEY,
 owner_id TEXT NOT NULL REFERENCES members(id),
 assistant_id TEXT NOT NULL REFERENCES chat_contacts(id),
 conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
 message_id TEXT NOT NULL REFERENCES chat_messages(id),
 kind TEXT NOT NULL CHECK(kind IN ('open_thread','experience','personal_fact')),
 subject TEXT,
 text TEXT,
 status TEXT NOT NULL CHECK(status IN ('active','resolved','forgotten','expired')),
 proactive INTEGER NOT NULL DEFAULT 0 CHECK(proactive IN (0,1)),
 source_suppressed INTEGER NOT NULL DEFAULT 0 CHECK(source_suppressed IN (0,1)),
 version INTEGER NOT NULL CHECK(version>=1),
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 expires_at TEXT,
 followup_paused INTEGER NOT NULL DEFAULT 0 CHECK(followup_paused IN (0,1)),
 CHECK((subject IS NOT NULL AND text IS NOT NULL) = (status IN ('active','resolved'))),
 CHECK(status = 'active' OR proactive = 0),
 CHECK(kind != 'experience' OR expires_at IS NOT NULL),
 CHECK(kind != 'personal_fact' OR (status IN ('active','forgotten') AND expires_at IS NULL AND proactive = 0))
) STRICT;
INSERT INTO assistant_relationship_memories_next
 SELECT id,owner_id,assistant_id,conversation_id,message_id,kind,subject,text,status,proactive,source_suppressed,version,created_at,updated_at,
  CASE WHEN kind='open_thread' AND status IN ('active','resolved') AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
    THEN NULL ELSE expires_at END, followup_paused
 FROM assistant_relationship_memories;
DROP TABLE assistant_relationship_memories;
ALTER TABLE assistant_relationship_memories_next RENAME TO assistant_relationship_memories;
CREATE INDEX assistant_relationship_owner ON assistant_relationship_memories(owner_id, assistant_id, status, updated_at);
CREATE INDEX assistant_relationship_source ON assistant_relationship_memories(owner_id, message_id, status);
CREATE INDEX assistant_relationship_expiry ON assistant_relationship_memories(status, expires_at);
CREATE UNIQUE INDEX assistant_relationship_dedupe ON assistant_relationship_memories(owner_id, message_id);

CREATE TRIGGER assistant_relationship_withdraw AFTER INSERT ON chat_message_retractions BEGIN
 UPDATE assistant_relationship_memories SET subject=NULL,text=NULL,status='forgotten',proactive=0,source_suppressed=1,version=version+1,updated_at=NEW.created_at
 WHERE message_id=NEW.message_id AND status IN ('active','resolved','expired');
END;
CREATE TRIGGER assistant_outreach_forget AFTER UPDATE ON assistant_relationship_memories
WHEN NEW.version!=OLD.version AND (NEW.source_suppressed=1 OR NEW.status='resolved') BEGIN
 DELETE FROM assistant_outreach_drafts WHERE member_id=NEW.owner_id AND (source_message_id=NEW.message_id OR anchor_message_id=NEW.message_id);
END;
