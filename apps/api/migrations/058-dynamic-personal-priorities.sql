-- Durable per-owner/per-scope background schedule. A private card belongs to
-- the home review even when the owner has joined additional research groups.
CREATE TABLE personal_priority_review_jobs (
 owner_id TEXT NOT NULL REFERENCES members(id),
 lab_id TEXT NOT NULL REFERENCES labs(id),
 next_at INTEGER NOT NULL DEFAULT 0,
 next_ai_at INTEGER NOT NULL DEFAULT 0,
 lease_id TEXT,
 lease_until INTEGER NOT NULL DEFAULT 0,
 failures INTEGER NOT NULL DEFAULT 0 CHECK(failures>=0),
 PRIMARY KEY(owner_id,lab_id)
) STRICT;
CREATE INDEX personal_priority_review_ready ON personal_priority_review_jobs(next_at,owner_id,lab_id);
CREATE TABLE personal_priority_progress (
 owner_id TEXT NOT NULL REFERENCES members(id),
 card_id TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY(owner_id,card_id)
) STRICT;
-- Earlier overlays recorded progress without its own timestamp. Begin the
-- inactivity clock at migration rather than inferring when a user last edited it.
INSERT INTO personal_priority_progress(owner_id,card_id,updated_at)
 SELECT owner_id,card_id,strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM personal_task_priorities
 WHERE manual_progress IS NOT NULL;
CREATE TABLE personal_priority_notices (
 owner_id TEXT NOT NULL REFERENCES members(id),
 card_id TEXT NOT NULL,
 lab_id TEXT NOT NULL REFERENCES labs(id),
 due_date TEXT NOT NULL,
 risk TEXT NOT NULL CHECK(risk IN ('soon','urgent','overdue')),
 evidence TEXT NOT NULL,
 message_id TEXT PRIMARY KEY REFERENCES chat_messages(id),
 recorded_at INTEGER NOT NULL,
 UNIQUE(owner_id,card_id,due_date,risk)
) STRICT;
CREATE INDEX personal_priority_notice_recent ON personal_priority_notices(owner_id,recorded_at DESC);

INSERT INTO personal_priority_review_jobs(owner_id,lab_id)
 SELECT m.id,m.lab_id FROM members m JOIN auth_accounts a ON a.member_id=m.id AND a.disabled=0;
INSERT INTO personal_priority_review_jobs(owner_id,lab_id)
 SELECT g.member_id,g.lab_id FROM lab_memberships g JOIN auth_accounts a ON a.member_id=g.member_id AND a.disabled=0
 WHERE g.status='active' ON CONFLICT DO NOTHING;
CREATE TRIGGER priority_review_account_insert AFTER INSERT ON auth_accounts WHEN NEW.disabled=0 BEGIN
 INSERT INTO personal_priority_review_jobs(owner_id,lab_id)
 SELECT id,lab_id FROM members WHERE id=NEW.member_id ON CONFLICT DO NOTHING;
 INSERT INTO personal_priority_review_jobs(owner_id,lab_id)
 SELECT member_id,lab_id FROM lab_memberships WHERE member_id=NEW.member_id AND status='active' ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER priority_review_account_update AFTER UPDATE OF disabled ON auth_accounts WHEN OLD.disabled<>NEW.disabled BEGIN
 DELETE FROM personal_priority_review_jobs WHERE owner_id=NEW.member_id AND NEW.disabled=1;
 INSERT INTO personal_priority_review_jobs(owner_id,lab_id)
 SELECT id,lab_id FROM members WHERE id=NEW.member_id AND NEW.disabled=0 ON CONFLICT DO NOTHING;
 INSERT INTO personal_priority_review_jobs(owner_id,lab_id)
 SELECT member_id,lab_id FROM lab_memberships WHERE member_id=NEW.member_id AND status='active' AND NEW.disabled=0 ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER priority_review_membership_insert AFTER INSERT ON lab_memberships WHEN NEW.status='active' BEGIN
 INSERT INTO personal_priority_review_jobs(owner_id,lab_id)
 SELECT NEW.member_id,NEW.lab_id WHERE EXISTS (SELECT 1 FROM auth_accounts WHERE member_id=NEW.member_id AND disabled=0)
 ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER priority_review_membership_update AFTER UPDATE OF status ON lab_memberships WHEN OLD.status<>NEW.status BEGIN
 DELETE FROM personal_priority_review_jobs WHERE owner_id=NEW.member_id AND lab_id=NEW.lab_id AND NEW.status='removed'
  AND lab_id<>(SELECT lab_id FROM members WHERE id=NEW.member_id);
 INSERT INTO personal_priority_review_jobs(owner_id,lab_id)
 SELECT NEW.member_id,NEW.lab_id WHERE NEW.status='active' AND EXISTS (SELECT 1 FROM auth_accounts WHERE member_id=NEW.member_id AND disabled=0)
 ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER priority_review_work_insert AFTER INSERT ON personal_work_tasks BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.owner_id AND lab_id=(SELECT lab_id FROM members WHERE id=NEW.owner_id);
END;
CREATE TRIGGER priority_review_work_update AFTER UPDATE ON personal_work_tasks BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE lab_id=(SELECT lab_id FROM members WHERE id=owner_id)
 AND (owner_id=NEW.owner_id OR owner_id IN (SELECT c.owner_id FROM personal_work_participants p JOIN chat_contacts c ON c.id=p.contact_id WHERE p.task_id=NEW.id AND c.kind='human'));
END;
CREATE TRIGGER priority_review_task_insert AFTER INSERT ON tasks BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE lab_id=NEW.lab_id AND owner_id IN (NEW.initiator_id,NEW.lead_id,NEW.reviewer_id);
END;
CREATE TRIGGER priority_review_task_update AFTER UPDATE ON tasks BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE lab_id=NEW.lab_id AND
 (owner_id IN (NEW.initiator_id,NEW.lead_id,NEW.reviewer_id,OLD.lead_id) OR owner_id IN (SELECT member_id FROM task_access WHERE task_id=NEW.id));
END;
CREATE TRIGGER priority_review_access_insert AFTER INSERT ON task_access BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.member_id AND lab_id=(SELECT lab_id FROM tasks WHERE id=NEW.task_id);
END;
CREATE TRIGGER priority_review_access_update AFTER UPDATE ON task_access BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.member_id AND lab_id=(SELECT lab_id FROM tasks WHERE id=NEW.task_id);
END;
CREATE TRIGGER priority_review_manual_insert AFTER INSERT ON personal_task_priorities WHEN NEW.manual_at IS NOT NULL OR NEW.manual_progress IS NOT NULL BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.owner_id;
END;
CREATE TRIGGER priority_review_manual_update AFTER UPDATE OF manual_quadrant,manual_minutes,manual_progress ON personal_task_priorities BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.owner_id;
END;
CREATE TRIGGER priority_review_assignment_insert AFTER INSERT ON assignments BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.member_id AND lab_id=(SELECT lab_id FROM tasks WHERE id=NEW.task_id);
END;
CREATE TRIGGER priority_review_assignment_update AFTER UPDATE ON assignments BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id IN (OLD.member_id,NEW.member_id) AND lab_id=(SELECT lab_id FROM tasks WHERE id=NEW.task_id);
END;
CREATE TRIGGER priority_review_followup_insert AFTER INSERT ON personal_followups BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.member_id AND lab_id=(SELECT lab_id FROM members WHERE id=NEW.member_id);
END;
CREATE TRIGGER priority_review_followup_update AFTER UPDATE ON personal_followups BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.member_id AND lab_id=(SELECT lab_id FROM members WHERE id=NEW.member_id);
END;
CREATE TRIGGER priority_review_model_insert AFTER INSERT ON personal_model_settings BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.member_id;
END;
CREATE TRIGGER priority_review_model_update AFTER UPDATE ON personal_model_settings BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.member_id;
END;
CREATE TRIGGER priority_review_policy_insert AFTER INSERT ON assistant_proactive_settings BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.member_id;
END;
CREATE TRIGGER priority_review_policy_update AFTER UPDATE ON assistant_proactive_settings BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.member_id;
END;
CREATE TRIGGER priority_review_quiet_update AFTER UPDATE OF time_zone,quiet_hours_json ON personal_memory_settings BEGIN
 UPDATE personal_priority_review_jobs SET next_at=0 WHERE owner_id=NEW.member_id;
END;
