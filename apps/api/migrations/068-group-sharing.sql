-- Existing joined members retain their established history access. New grants
-- start after the last message and publication at the instant of joining.
CREATE TABLE group_join_boundaries (
 conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
 contact_id TEXT NOT NULL REFERENCES chat_contacts(id),
 message_floor INTEGER NOT NULL,
 publication_floor INTEGER NOT NULL,
 joined_at_ms INTEGER NOT NULL,
 PRIMARY KEY(conversation_id,contact_id)
) STRICT;

CREATE TABLE group_shared_entries (
 id TEXT PRIMARY KEY,
 conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
 manager_id TEXT NOT NULL REFERENCES members(id),
 kind TEXT NOT NULL CHECK(kind IN ('decision','constraint','open_question','next_step','task_draft')),
 version INTEGER NOT NULL CHECK(version>0),
 publication_version INTEGER NOT NULL CHECK(publication_version>0),
 withdrawn_at TEXT,
 created_at TEXT NOT NULL
) STRICT;
CREATE INDEX group_shared_entries_conversation ON group_shared_entries(conversation_id,created_at);

CREATE TABLE group_native_message_times (
 message_id TEXT PRIMARY KEY REFERENCES chat_messages(id),
 sent_at_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE group_dialogue_preference_sources (
 member_id TEXT NOT NULL REFERENCES members(id),
 conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
 source_ids TEXT NOT NULL CHECK(json_valid(source_ids)),
 PRIMARY KEY(member_id,conversation_id)
) STRICT;

CREATE TABLE group_shared_versions (
 ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
 entry_id TEXT NOT NULL REFERENCES group_shared_entries(id),
 version INTEGER NOT NULL CHECK(version>0),
 body TEXT NOT NULL,
 source_ids TEXT NOT NULL CHECK(json_valid(source_ids)),
 shared_refs TEXT NOT NULL CHECK(json_valid(shared_refs)),
 authored_by TEXT NOT NULL REFERENCES members(id),
 created_at TEXT NOT NULL,
 UNIQUE(entry_id,version)
) STRICT;

CREATE TRIGGER group_join_boundary_insert AFTER INSERT ON chat_members
 WHEN NEW.status='joined' AND EXISTS(SELECT 1 FROM chat_conversations WHERE id=NEW.conversation_id AND kind='group')
 BEGIN
  INSERT INTO group_join_boundaries VALUES (NEW.conversation_id,NEW.contact_id,
   COALESCE((SELECT MAX(sequence) FROM chat_messages WHERE conversation_id=NEW.conversation_id),0),
   COALESCE((SELECT MAX(ordinal) FROM group_shared_versions),0),CAST(unixepoch('subsec')*1000 AS INTEGER));
 END;

CREATE TRIGGER group_join_boundary_update AFTER UPDATE OF status ON chat_members
 WHEN NEW.status='joined' AND OLD.status!='joined' AND EXISTS(SELECT 1 FROM chat_conversations WHERE id=NEW.conversation_id AND kind='group')
 BEGIN
  INSERT INTO group_join_boundaries VALUES (NEW.conversation_id,NEW.contact_id,
   COALESCE((SELECT MAX(sequence) FROM chat_messages WHERE conversation_id=NEW.conversation_id),0),
   COALESCE((SELECT MAX(ordinal) FROM group_shared_versions),0),CAST(unixepoch('subsec')*1000 AS INTEGER))
  ON CONFLICT(conversation_id,contact_id) DO UPDATE SET message_floor=excluded.message_floor,publication_floor=excluded.publication_floor,joined_at_ms=excluded.joined_at_ms;
 END;

CREATE TABLE group_shared_corrections (
 id TEXT PRIMARY KEY,
 entry_id TEXT NOT NULL REFERENCES group_shared_entries(id),
 proposed_by TEXT NOT NULL REFERENCES members(id),
 target_version INTEGER NOT NULL,
 body TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','accepted','rejected','stale')),
 created_at TEXT NOT NULL
) STRICT;
CREATE INDEX group_shared_corrections_entry ON group_shared_corrections(entry_id,status);

CREATE TABLE group_personal_references (
 member_id TEXT NOT NULL REFERENCES members(id),
 entry_id TEXT NOT NULL REFERENCES group_shared_entries(id),
 selected_version INTEGER NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY(member_id,entry_id)
) STRICT;

CREATE TABLE group_derived_message_sources (
 message_id TEXT PRIMARY KEY REFERENCES chat_messages(id),
 conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
 source_ids TEXT NOT NULL CHECK(json_valid(source_ids)),
 shared_refs TEXT NOT NULL CHECK(json_valid(shared_refs))
) STRICT;

CREATE TABLE group_shared_plan_sources (
 plan_id TEXT PRIMARY KEY REFERENCES plans(id),
 entry_id TEXT NOT NULL REFERENCES group_shared_entries(id),
 entry_version INTEGER NOT NULL
) STRICT;

CREATE TABLE task_communication_notes (
 id TEXT PRIMARY KEY,
 task_id TEXT NOT NULL REFERENCES tasks(id),
 author_id TEXT NOT NULL REFERENCES members(id),
 kind TEXT NOT NULL CHECK(kind IN ('note','decision','reference')),
 body TEXT,
 entry_id TEXT REFERENCES group_shared_entries(id),
 entry_version INTEGER,
 created_at TEXT NOT NULL,
 CHECK((kind='reference' AND body IS NULL AND entry_id IS NOT NULL AND entry_version IS NOT NULL) OR
       (kind!='reference' AND body IS NOT NULL AND entry_id IS NULL AND entry_version IS NULL))
) STRICT;
CREATE INDEX task_communication_notes_task ON task_communication_notes(task_id,created_at);
