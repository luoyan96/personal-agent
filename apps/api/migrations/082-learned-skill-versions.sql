CREATE TABLE learned_skill_equivalences (
  owner_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  PRIMARY KEY(owner_id,member_id),
  FOREIGN KEY(owner_id,member_id) REFERENCES learned_skills(owner_id,id),
  FOREIGN KEY(owner_id,skill_id) REFERENCES learned_skills(owner_id,id),
  CHECK(member_id<>skill_id)
) STRICT;

CREATE INDEX learned_skill_equivalence_members ON learned_skill_equivalences(owner_id,skill_id);

CREATE TABLE learned_team_skill_uses (
  message_id TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES members(id),
  skill_id TEXT NOT NULL REFERENCES archived_outcome_reuses(id),
  version INTEGER NOT NULL,
  PRIMARY KEY(message_id,skill_id)
) STRICT;

CREATE TABLE learned_workbench_selections (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES members(id),
  expires_at INTEGER NOT NULL,
  runtime_fingerprint TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(json_valid(decision))
) STRICT;

CREATE INDEX learned_workbench_selection_expiry ON learned_workbench_selections(expires_at);
CREATE INDEX learned_workbench_selection_owner ON learned_workbench_selections(owner_id,expires_at DESC,id);

CREATE TABLE learned_skill_revisions (
  owner_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  basis TEXT NOT NULL CHECK(json_valid(basis)),
  correction TEXT CHECK(json_valid(correction)),
  PRIMARY KEY(owner_id,skill_id,version),
  FOREIGN KEY(owner_id,skill_id) REFERENCES learned_skills(owner_id,id)
) STRICT;

-- A restored revision pins the selected evidence, while the public version
-- keeps increasing so existing selections cannot become valid again.
CREATE TABLE learned_skill_restorations (
  owner_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY(owner_id,skill_id),
  FOREIGN KEY(owner_id,skill_id,revision) REFERENCES learned_skill_revisions(owner_id,skill_id,version) ON DELETE CASCADE
) STRICT;

CREATE VIEW learned_skill_live_contributions AS
  SELECT c.*, c.rowid record_id, f.revision, f.relative_path, coalesce(e.skill_id,c.skill_id) method_id
  FROM learned_skill_contributions c
  JOIN library_learning_files f ON f.owner_id=c.owner_id AND f.source_id=c.source_id AND f.id=c.file_id
  JOIN library_learning_sources s ON s.owner_id=c.owner_id AND s.id=c.source_id AND s.revoked_at IS NULL
  LEFT JOIN learned_skill_equivalences e ON e.owner_id=c.owner_id AND e.member_id=c.skill_id
  WHERE NOT (json_extract(c.document,'$.sourceRole') IS 'template' AND EXISTS (
    SELECT 1 FROM library_learning_document_references d WHERE d.owner_id=f.owner_id
      AND d.source_id=f.source_id AND d.file_id=f.id AND d.revision=f.revision AND d.designation='reference'));

CREATE VIEW learned_skill_current_contributions AS
  SELECT c.* FROM learned_skill_live_contributions c
  LEFT JOIN learned_skill_restorations p ON p.owner_id=c.owner_id AND p.skill_id=c.method_id
  LEFT JOIN learned_skill_revisions r ON r.owner_id=p.owner_id AND r.skill_id=p.skill_id AND r.version=p.revision
  WHERE r.version IS NULL OR EXISTS (SELECT 1 FROM json_each(r.basis) x
    WHERE json_extract(x.value,'$[0]')=c.source_id AND json_extract(x.value,'$[1]')=c.file_id
      AND json_extract(x.value,'$[2]')=c.revision AND json_extract(x.value,'$[3]')=c.skill_id
      AND json_extract(x.value,'$[4]')=c.chunk_start AND json_extract(x.value,'$[5]')=c.evidence_start
      AND json_extract(x.value,'$[6]')=c.evidence_end);

CREATE TRIGGER learned_skill_member_contribution_added AFTER INSERT ON learned_skill_contributions
WHEN EXISTS (SELECT 1 FROM learned_skill_equivalences WHERE owner_id=NEW.owner_id AND member_id=NEW.skill_id)
BEGIN
  UPDATE learned_skills SET version=version+1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE owner_id=NEW.owner_id AND id=(SELECT skill_id FROM learned_skill_equivalences
      WHERE owner_id=NEW.owner_id AND member_id=NEW.skill_id);
END;

CREATE TRIGGER learned_skill_member_contribution_removed AFTER DELETE ON learned_skill_contributions
WHEN EXISTS (SELECT 1 FROM learned_skill_equivalences WHERE owner_id=OLD.owner_id AND member_id=OLD.skill_id)
BEGIN
  UPDATE learned_skills SET version=version+1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE owner_id=OLD.owner_id AND id=(SELECT skill_id FROM learned_skill_equivalences
      WHERE owner_id=OLD.owner_id AND member_id=OLD.skill_id);
END;

-- Forget dependent corrected text when any part of its authority is removed.
CREATE TRIGGER learned_skill_file_basis_removed BEFORE DELETE ON library_learning_files
BEGIN
  DELETE FROM learned_skill_revisions WHERE owner_id=OLD.owner_id AND EXISTS (
    SELECT 1 FROM json_each(basis) x WHERE json_extract(x.value,'$[0]')=OLD.source_id
      AND json_extract(x.value,'$[1]')=OLD.id AND json_extract(x.value,'$[2]')=OLD.revision);
END;

-- Retaining a file as reference material retires its template role. This
-- also fences a method that still has guidance from other live contributors.
CREATE TRIGGER learned_skill_template_role_changed AFTER UPDATE OF designation ON library_learning_document_references
WHEN (OLD.designation='reference')<>(NEW.designation='reference')
BEGIN
  UPDATE learned_skills SET version=version+1, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE owner_id=NEW.owner_id AND id IN (
      SELECT coalesce(e.skill_id,c.skill_id) FROM learned_skill_contributions c
      JOIN library_learning_files f ON f.owner_id=c.owner_id AND f.source_id=c.source_id AND f.id=c.file_id
      LEFT JOIN learned_skill_equivalences e ON e.owner_id=c.owner_id AND e.member_id=c.skill_id
      WHERE c.owner_id=NEW.owner_id AND c.source_id=NEW.source_id AND c.file_id=NEW.file_id AND f.revision=NEW.revision
        AND json_extract(c.document,'$.sourceRole')='template');
  DELETE FROM learned_skill_revisions WHERE owner_id=NEW.owner_id AND NEW.designation='reference' AND EXISTS (
    SELECT 1 FROM json_each(basis) x JOIN learned_skill_contributions c ON c.owner_id=NEW.owner_id
      AND c.source_id=NEW.source_id AND c.file_id=NEW.file_id AND c.skill_id=json_extract(x.value,'$[3]')
      AND c.chunk_start=json_extract(x.value,'$[4]') AND json_extract(c.document,'$.sourceRole')='template'
    WHERE json_extract(x.value,'$[0]')=NEW.source_id AND json_extract(x.value,'$[1]')=NEW.file_id
      AND json_extract(x.value,'$[2]')=NEW.revision);
END;
