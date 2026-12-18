-- Task chain records are short, source-referenced execution records derived from task actions.
-- The task module remains the authority for task status; these tables store chain identity and points.
CREATE TABLE task_chains (
 id TEXT PRIMARY KEY,
 scope TEXT NOT NULL CHECK(scope IN ('personal','lab')),
 owner_id TEXT NOT NULL REFERENCES members(id),
 lab_id TEXT REFERENCES labs(id),
 unit_id TEXT NOT NULL,
 source_version INTEGER NOT NULL CHECK(source_version>0),
 version INTEGER NOT NULL CHECK(version>=1),
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 UNIQUE(scope, unit_id),
 CHECK (
   (scope='lab' AND lab_id IS NOT NULL)
   OR (scope='personal' AND lab_id IS NULL)
 )
) STRICT;
CREATE INDEX task_chains_owner ON task_chains(owner_id, updated_at);
CREATE INDEX task_chains_lab ON task_chains(lab_id, updated_at);

CREATE TABLE task_chain_points (
 id TEXT PRIMARY KEY,
 chain_id TEXT NOT NULL REFERENCES task_chains(id),
 seq INTEGER NOT NULL CHECK(seq>0),
 occurred_at TEXT NOT NULL,
 actor_id TEXT REFERENCES members(id),
 action TEXT NOT NULL CHECK(length(trim(action))>0),
 node_ref TEXT,
 from_status TEXT,
 to_status TEXT,
 source_kind TEXT NOT NULL CHECK(length(trim(source_kind))>0),
 source_id TEXT,
 source_version INTEGER CHECK(source_version IS NULL OR source_version>0),
 detail TEXT NOT NULL CHECK(length(trim(detail))>0 AND length(detail)<=2000),
 message_ref_id TEXT,
 message_ref_label TEXT,
 CHECK ((message_ref_id IS NULL) = (message_ref_label IS NULL)),
 UNIQUE(chain_id, seq)
) STRICT;
CREATE INDEX task_chain_points_chain_time ON task_chain_points(chain_id, occurred_at, seq);
CREATE INDEX task_chain_points_source ON task_chain_points(source_kind, source_id);
CREATE INDEX task_chain_points_node_seq ON task_chain_points(chain_id, node_ref, seq);
