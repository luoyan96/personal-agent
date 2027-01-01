-- Keep path authorizations independent of the owner-private content index.
CREATE TABLE library_learning_documents (
  owner_id TEXT NOT NULL REFERENCES members(id),
  id TEXT NOT NULL,
  content_key TEXT,
  canonical_source_id TEXT,
  canonical_file_id TEXT,
  purpose TEXT NOT NULL CHECK(purpose IN ('facts','template','example','requirements','method','unclassified')),
  truncated INTEGER NOT NULL CHECK(truncated IN (0,1)),
  search_terms TEXT NOT NULL CHECK(json_valid(search_terms)),
  similarity_terms TEXT NOT NULL CHECK(json_valid(similarity_terms)),
  PRIMARY KEY(owner_id,id),
  UNIQUE(owner_id,content_key),
  UNIQUE(owner_id,canonical_source_id,canonical_file_id),
  CHECK((canonical_source_id IS NULL) = (canonical_file_id IS NULL))
) STRICT;

CREATE TABLE library_learning_document_references (
  owner_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  document_id TEXT NOT NULL,
  text_digest TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  family TEXT,
  uploaded_at TEXT NOT NULL,
  latest INTEGER NOT NULL CHECK(latest IN (0,1)),
  designation TEXT NOT NULL DEFAULT 'unconfirmed' CHECK(designation IN ('unconfirmed','formal','reference')),
  PRIMARY KEY(owner_id,source_id,file_id,revision),
  FOREIGN KEY(owner_id,source_id) REFERENCES library_learning_sources(owner_id,id),
  FOREIGN KEY(owner_id,document_id) REFERENCES library_learning_documents(owner_id,id) ON DELETE CASCADE
) STRICT;

CREATE UNIQUE INDEX library_learning_latest_reference
  ON library_learning_document_references(owner_id,source_id,file_id) WHERE latest=1;
CREATE INDEX library_learning_references_by_document
  ON library_learning_document_references(owner_id,document_id,latest DESC,source_id,file_id);
CREATE INDEX library_learning_references_by_source
  ON library_learning_document_references(owner_id,source_id,document_id);

-- Legacy revisions only establish excerpt identity. Keep each original
-- independent until an updated client can verify the entire file.
INSERT INTO library_learning_documents
  SELECT f.owner_id,
    lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)),2) ||
      '-8' || substr(hex(randomblob(2)),2) || '-' || hex(randomblob(6))),
    NULL,f.source_id,f.id,'unclassified',f.truncated,'[]','[]'
  FROM library_learning_files f;

INSERT INTO library_learning_document_references
  (owner_id,source_id,file_id,revision,document_id,text_digest,relative_path,family,uploaded_at,latest)
  SELECT f.owner_id,f.source_id,f.id,f.revision,d.id,f.text_digest,f.relative_path,NULL,
    coalesce((SELECT max(updated_at) FROM library_learning_chunks c
      WHERE c.owner_id=f.owner_id AND c.source_id=f.source_id AND c.file_id=f.id),s.updated_at),1
  FROM library_learning_files f
  JOIN library_learning_sources s ON s.owner_id=f.owner_id AND s.id=f.source_id
  JOIN library_learning_documents d ON d.owner_id=f.owner_id AND d.canonical_source_id=f.source_id AND d.canonical_file_id=f.id;
