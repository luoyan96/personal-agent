-- Wakes are durable hints. The worker still checks the current authorized
-- evidence and uses the periodic scan when a source has no wake trigger.
ALTER TABLE assistant_progress_reviews ADD COLUMN wake_version INTEGER NOT NULL DEFAULT 0 CHECK(wake_version>=0);

CREATE TABLE assistant_progress_event_observations (
 member_id TEXT NOT NULL REFERENCES members(id),
 conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
 evidence_ref TEXT NOT NULL,
 delivery_key TEXT,
 dependency_blocked INTEGER CHECK(dependency_blocked IN (0,1)),
 issue_key TEXT NOT NULL,
 PRIMARY KEY(member_id,conversation_id,evidence_ref)
) STRICT;

CREATE TABLE assistant_progress_waits (
 member_id TEXT NOT NULL REFERENCES members(id),
 conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
 evidence_ref TEXT NOT NULL,
 event_evidence_ref TEXT NOT NULL,
 event_kind TEXT NOT NULL CHECK(event_kind IN ('delivery','dependency_clear','issue_change','owner_confirmation')),
 condition_field TEXT CHECK(condition_field IN ('text','title')),
 condition_start INTEGER CHECK(condition_start>=0),
 condition_length INTEGER CHECK(condition_length BETWEEN 1 AND 180),
 condition_digest TEXT,
 source_hints TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_hints) AND json_type(source_hints)='array'),
 created_at INTEGER NOT NULL,
 message_sequence INTEGER NOT NULL CHECK(message_sequence>=0),
 CHECK((condition_field IS NULL)=(condition_start IS NULL) AND (condition_field IS NULL)=(condition_length IS NULL)
  AND (condition_field IS NULL)=(condition_digest IS NULL)),
 CHECK(event_kind<>'owner_confirmation' OR condition_field IS NOT NULL),
 PRIMARY KEY(member_id,conversation_id,evidence_ref)
) STRICT;

CREATE TABLE assistant_progress_deferred (
 id TEXT PRIMARY KEY,
 member_id TEXT NOT NULL REFERENCES members(id),
 conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
 evidence_ref TEXT NOT NULL,
 basis_key TEXT NOT NULL,
 source_hints TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_hints) AND json_type(source_hints)='array'),
 expires_at INTEGER NOT NULL,
 consumed_at INTEGER,
 cancelled_at INTEGER,
 reply_message_id TEXT UNIQUE,
 reply_fingerprint TEXT,
 CHECK(consumed_at IS NULL OR cancelled_at IS NULL),
 CHECK((consumed_at IS NULL)=(reply_message_id IS NULL) AND (consumed_at IS NULL)=(reply_fingerprint IS NULL)),
 UNIQUE(member_id,conversation_id,evidence_ref,basis_key)
) STRICT;
CREATE INDEX assistant_progress_deferred_pending ON assistant_progress_deferred(member_id,conversation_id,expires_at)
 WHERE consumed_at IS NULL AND cancelled_at IS NULL;

CREATE VIEW assistant_progress_task_watchers AS
 SELECT task_id AS source_task_id,member_id FROM task_access WHERE access='full'
 UNION ALL
 SELECT d.upstream_id,a.member_id FROM task_dependencies d
 JOIN task_access a ON a.task_id=d.task_id AND a.access='full';

CREATE TRIGGER assistant_progress_delivery_wake AFTER INSERT ON deliverables BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id IN
 (SELECT member_id FROM assistant_progress_task_watchers WHERE source_task_id=NEW.task_id);
END;
CREATE TRIGGER assistant_progress_delivery_review_wake AFTER INSERT ON reviews BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id IN
 (SELECT watchers.member_id FROM deliverables d JOIN assistant_progress_task_watchers watchers ON watchers.source_task_id=d.task_id
  WHERE d.id=NEW.deliverable_id);
END;
CREATE TRIGGER assistant_progress_task_state_wake AFTER UPDATE OF status ON tasks WHEN OLD.status IS NOT NEW.status BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id IN
 (SELECT member_id FROM assistant_progress_task_watchers WHERE source_task_id=NEW.id);
END;
CREATE TRIGGER assistant_progress_dependency_added_wake AFTER INSERT ON task_dependencies BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id IN
 (SELECT member_id FROM task_access WHERE task_id=NEW.task_id AND access='full');
END;
CREATE TRIGGER assistant_progress_dependency_changed_wake AFTER UPDATE ON task_dependencies
WHEN OLD.required_revision IS NOT NEW.required_revision BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id IN
 (SELECT member_id FROM task_access WHERE task_id=NEW.task_id AND access='full');
END;
CREATE TRIGGER assistant_progress_dependency_removed_wake AFTER DELETE ON task_dependencies BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id IN
 (SELECT member_id FROM task_access WHERE task_id=OLD.task_id AND access='full');
END;

CREATE TRIGGER assistant_progress_problem_added_wake AFTER INSERT ON assistant_topic_entries WHEN NEW.section='open_question' BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1
 WHERE member_id=(SELECT owner_id FROM assistant_topics WHERE id=NEW.topic_id);
END;
CREATE TRIGGER assistant_progress_problem_changed_wake AFTER UPDATE ON assistant_topic_entries
WHEN NEW.section='open_question' AND (OLD.status IS NOT NEW.status OR OLD.text IS NOT NEW.text OR OLD.source_id IS NOT NEW.source_id) BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1
 WHERE member_id=(SELECT owner_id FROM assistant_topics WHERE id=NEW.topic_id);
END;
CREATE TRIGGER assistant_progress_memory_added_wake AFTER INSERT ON assistant_relationship_memories WHEN NEW.kind='open_thread' BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id=NEW.owner_id;
END;
CREATE TRIGGER assistant_progress_memory_changed_wake AFTER UPDATE ON assistant_relationship_memories
WHEN NEW.kind='open_thread' AND (OLD.status IS NOT NEW.status OR OLD.text IS NOT NEW.text OR OLD.subject IS NOT NEW.subject
 OR OLD.followup_paused IS NOT NEW.followup_paused) BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id=NEW.owner_id;
END;
CREATE TRIGGER assistant_progress_personal_task_state_wake AFTER UPDATE OF status ON personal_work_tasks
WHEN OLD.status IS NOT NEW.status BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id=NEW.owner_id;
END;
CREATE TRIGGER assistant_progress_task_note_wake AFTER INSERT ON task_progress_entries BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id IN (
  SELECT member_id FROM assistant_progress_task_watchers WHERE source_task_id=NEW.team_task_id
  UNION SELECT owner_id FROM personal_work_tasks WHERE id=NEW.personal_task_id
 );
END;
CREATE TRIGGER assistant_progress_task_note_changed_wake AFTER UPDATE OF text ON task_progress_entries WHEN OLD.text IS NOT NEW.text BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id IN (
  SELECT member_id FROM assistant_progress_task_watchers WHERE source_task_id=NEW.team_task_id
  UNION SELECT owner_id FROM personal_work_tasks WHERE id=NEW.personal_task_id
 );
END;
CREATE TRIGGER assistant_progress_task_note_removed_wake AFTER DELETE ON task_progress_entries BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id IN (
  SELECT member_id FROM assistant_progress_task_watchers WHERE source_task_id=OLD.team_task_id
  UNION SELECT owner_id FROM personal_work_tasks WHERE id=OLD.personal_task_id
 );
END;

CREATE TRIGGER assistant_progress_confirmation_candidate_wake AFTER INSERT ON chat_messages
WHEN json_extract(NEW.document,'$.origin')='human' AND json_type(NEW.document,'$.text')='text'
 AND COALESCE(json_array_length(NEW.document,'$.resources'),0)=0 AND COALESCE(json_array_length(NEW.document,'$.files'),0)=0 BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,wake_version=wake_version+1 WHERE member_id IN (
  SELECT w.member_id FROM assistant_progress_waits w JOIN chat_contacts c ON c.owner_id=w.member_id
  WHERE w.conversation_id=NEW.conversation_id AND w.event_kind='owner_confirmation' AND w.message_sequence<NEW.sequence
   AND c.id=json_extract(NEW.document,'$.senderContactId') AND c.kind='human'
 );
END;
