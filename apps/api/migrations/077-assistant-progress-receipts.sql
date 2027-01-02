ALTER TABLE assistant_progress_deliveries ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE assistant_progress_deliveries ADD COLUMN review_hints TEXT CHECK(review_hints IS NULL OR json_valid(review_hints) AND json_type(review_hints)='object');

CREATE TABLE assistant_progress_receipts (
  message_id TEXT NOT NULL REFERENCES assistant_progress_deliveries(message_id),
  member_id TEXT NOT NULL REFERENCES members(id),
  event_key TEXT NOT NULL,
  evidence_ref TEXT,
  status TEXT NOT NULL CHECK(status IN ('queued','abandoned','delivered','unknown','temporary_failure')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(message_id,event_key)
) STRICT;

CREATE INDEX assistant_progress_receipt_event ON assistant_progress_receipts(member_id,event_key,status);

INSERT INTO assistant_progress_receipts(message_id,member_id,event_key,evidence_ref,status,updated_at)
SELECT d.message_id,d.member_id,'legacy:' || coalesce(d.evidence_fingerprint,d.message_id),
  json_extract(d.evidence_refs,'$[0]'),
  CASE
    WHEN o.status IN ('sent','mirrored') THEN 'delivered'
    WHEN o.status='denied' THEN 'abandoned'
    WHEN o.status='uncertain' OR o.operation_id IS NOT NULL OR o.status IS NULL THEN 'unknown'
    WHEN o.status='pending' AND o.attempts>0 THEN 'temporary_failure'
    ELSE 'queued'
  END,
  coalesce(o.updated_at,d.created_at)
FROM assistant_progress_deliveries d LEFT JOIN im_message_outbox o ON o.message_id=d.message_id;

CREATE TRIGGER assistant_progress_receipt_outbox AFTER UPDATE OF status ON im_message_outbox
WHEN OLD.status<>NEW.status BEGIN
  UPDATE assistant_progress_receipts SET status=CASE
    WHEN NEW.status IN ('sent','mirrored') THEN 'delivered'
    WHEN NEW.status='denied' THEN 'abandoned'
    WHEN NEW.status='uncertain' THEN 'unknown'
    WHEN NEW.status='pending' AND NEW.attempts>0 THEN 'temporary_failure'
    ELSE 'queued'
  END, updated_at=NEW.updated_at WHERE message_id=NEW.message_id;
END;
