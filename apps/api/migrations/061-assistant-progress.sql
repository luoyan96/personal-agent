CREATE TABLE assistant_progress_reviews (
 member_id TEXT PRIMARY KEY REFERENCES members(id),
 next_at INTEGER NOT NULL DEFAULT 0,
 next_check_at INTEGER,
 reviewed_fingerprint TEXT,
 attempt_fingerprint TEXT,
 lease_id TEXT,
 lease_until INTEGER NOT NULL DEFAULT 0,
 failures INTEGER NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 5),
 last_result TEXT,
 last_result_at INTEGER,
 last_skip TEXT,
 CHECK ((lease_id IS NULL) = (lease_until=0))
) STRICT;
CREATE INDEX assistant_progress_ready ON assistant_progress_reviews(next_at,member_id);

CREATE TABLE assistant_progress_deliveries (
 message_id TEXT PRIMARY KEY REFERENCES assistant_proactive_deliveries(message_id),
 member_id TEXT NOT NULL REFERENCES members(id),
 conversation_id TEXT NOT NULL REFERENCES chat_conversations(id),
 assistant_id TEXT NOT NULL REFERENCES chat_contacts(id),
 evidence_refs TEXT NOT NULL CHECK (json_valid(evidence_refs) AND json_type(evidence_refs)='array' AND json_array_length(evidence_refs)=1),
 context_fingerprint TEXT NOT NULL,
 authority_fingerprint TEXT NOT NULL,
 text_fingerprint TEXT NOT NULL,
 reviewed_at INTEGER NOT NULL,
 created_at TEXT NOT NULL,
 UNIQUE(member_id,text_fingerprint)
) STRICT;
CREATE INDEX assistant_progress_recent ON assistant_progress_deliveries(member_id,created_at DESC);

INSERT INTO assistant_progress_reviews(member_id)
 SELECT DISTINCT owner_id FROM chat_conversations
 WHERE kind='personal' AND scope_key='personal:' || lab_id || ':' || owner_id;

CREATE TRIGGER assistant_progress_conversation AFTER INSERT ON chat_conversations
WHEN NEW.kind='personal' AND NEW.scope_key='personal:' || NEW.lab_id || ':' || NEW.owner_id BEGIN
 INSERT INTO assistant_progress_reviews(member_id) VALUES (NEW.owner_id) ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER assistant_progress_account AFTER UPDATE OF disabled ON auth_accounts WHEN OLD.disabled<>NEW.disabled BEGIN
 UPDATE assistant_progress_reviews SET next_at=0,reviewed_fingerprint=NULL,lease_id=NULL,lease_until=0
 WHERE member_id=NEW.member_id;
 UPDATE im_message_outbox SET status='denied',lease_until=NULL
 WHERE NEW.disabled=1 AND operation_id IS NULL AND status IN ('pending','sending')
 AND message_id IN (SELECT message_id FROM assistant_progress_deliveries WHERE member_id=NEW.member_id);
 UPDATE android_assistant_push_jobs SET status='discarded',lease_id=NULL
 WHERE NEW.disabled=1 AND status='pending'
 AND message_id IN (SELECT message_id FROM assistant_progress_deliveries WHERE member_id=NEW.member_id);
END;

CREATE TRIGGER assistant_progress_policy_insert AFTER INSERT ON assistant_proactive_settings BEGIN
 UPDATE assistant_progress_reviews SET next_at=0 WHERE member_id=NEW.member_id;
END;
CREATE TRIGGER assistant_progress_policy_update AFTER UPDATE ON assistant_proactive_settings BEGIN
 UPDATE assistant_progress_reviews SET next_at=0 WHERE member_id=NEW.member_id;
END;

CREATE TRIGGER assistant_progress_model_insert AFTER INSERT ON personal_model_settings BEGIN
 UPDATE assistant_progress_reviews SET next_at=0 WHERE member_id=NEW.member_id;
END;
CREATE TRIGGER assistant_progress_model_update AFTER UPDATE ON personal_model_settings BEGIN
 UPDATE assistant_progress_reviews SET next_at=0 WHERE member_id=NEW.member_id;
END;
