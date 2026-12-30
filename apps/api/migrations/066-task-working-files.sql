CREATE TABLE task_working_collections (
 kind TEXT NOT NULL CHECK(kind IN ('research','personal')),
 task_id TEXT NOT NULL,
 collection_id TEXT NOT NULL UNIQUE REFERENCES research_collections(id),
 PRIMARY KEY(kind,task_id)
) STRICT;
CREATE TABLE task_working_file_names (
 collection_id TEXT NOT NULL REFERENCES task_working_collections(collection_id),
 name_key TEXT NOT NULL,
 name TEXT NOT NULL,
 file_id TEXT NOT NULL UNIQUE REFERENCES research_files(id),
 conflict_of TEXT REFERENCES research_files(id),
 PRIMARY KEY(collection_id,name_key)
) STRICT;
