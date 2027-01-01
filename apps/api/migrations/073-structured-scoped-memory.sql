CREATE TABLE scoped_memory_scopes (
 kind TEXT NOT NULL CHECK(kind IN ('personal','lab','project')),
 scope_hash TEXT NOT NULL CHECK(length(scope_hash)=64),
 view_pending INTEGER NOT NULL DEFAULT 1 CHECK(view_pending IN (0,1)),
 PRIMARY KEY(kind,scope_hash)
) STRICT;

CREATE TABLE scoped_memory_revisions (
 position INTEGER PRIMARY KEY,
 scope_kind TEXT NOT NULL,
 scope_hash TEXT NOT NULL,
 id TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>=1),
 kind TEXT NOT NULL CHECK(kind IN ('preference','decision','progress','thread','note')),
 status TEXT NOT NULL CHECK(status IN ('active','resolved','revoked')),
 title TEXT NOT NULL,
 text TEXT NOT NULL,
 at TEXT NOT NULL,
 source_kind TEXT CHECK(source_kind IN ('message','task','manual','legacy')),
 source_id TEXT,
 operation TEXT,
 CHECK((source_kind IS NULL)=(source_id IS NULL)),
 CHECK(status!='revoked' OR (title='' AND text='' AND source_id IS NULL)),
 FOREIGN KEY(scope_kind,scope_hash) REFERENCES scoped_memory_scopes(kind,scope_hash),
 UNIQUE(scope_kind,scope_hash,id,version)
) STRICT;

CREATE INDEX scoped_memory_revision_position ON scoped_memory_revisions(scope_kind,scope_hash,position);

CREATE TABLE personal_memory_source_blocks (
 owner_id TEXT NOT NULL REFERENCES members(id),
 message_id TEXT NOT NULL,
 PRIMARY KEY(owner_id,message_id)
) STRICT;

ALTER TABLE assistant_relationship_memories ADD COLUMN followup_paused INTEGER NOT NULL DEFAULT 0 CHECK(followup_paused IN (0,1));

CREATE TABLE assistant_memory_source_links (
 memory_id TEXT NOT NULL REFERENCES assistant_memories(id) ON DELETE CASCADE,
 message_id TEXT NOT NULL,
 PRIMARY KEY(memory_id,message_id)
) STRICT;
