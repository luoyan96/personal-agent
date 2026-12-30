CREATE TABLE assistant_topic_deletions (
 topic_id TEXT NOT NULL REFERENCES assistant_topics(id),
 version INTEGER NOT NULL CHECK(version>=1),
 removed INTEGER NOT NULL CHECK(removed IN (0,1)),
 conversation_id TEXT REFERENCES chat_conversations(id),
 cutoff_sequence INTEGER NOT NULL CHECK(cutoff_sequence>=0),
 source_ids TEXT NOT NULL CHECK(json_valid(source_ids) AND json_type(source_ids)='array'),
 PRIMARY KEY(topic_id,version)
) STRICT;
CREATE INDEX assistant_topic_control_conversation ON assistant_topic_deletions(conversation_id,cutoff_sequence);

CREATE TABLE assistant_long_memory_revisions (
 id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>=1),
 owner_id TEXT NOT NULL REFERENCES members(id),
 assistant_id TEXT NOT NULL REFERENCES chat_contacts(id),
 kind TEXT NOT NULL CHECK(kind IN ('knowledge','preference')),
 state TEXT NOT NULL CHECK(state IN ('candidate','active','retired')),
 title TEXT NOT NULL,
 text TEXT NOT NULL,
 sources TEXT NOT NULL CHECK(json_valid(sources) AND json_type(sources)='array'),
 merged_into TEXT,
 updated_at TEXT NOT NULL,
 PRIMARY KEY(id,version)
) STRICT;
CREATE INDEX assistant_long_memory_owner ON assistant_long_memory_revisions(owner_id,assistant_id,id,version DESC);

CREATE VIEW assistant_long_memory_current AS
SELECT r.* FROM assistant_long_memory_revisions r
WHERE r.version=(SELECT MAX(v.version) FROM assistant_long_memory_revisions v WHERE v.id=r.id);
