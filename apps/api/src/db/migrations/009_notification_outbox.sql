-- Up Migration

CREATE TABLE notification_outbox (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  -- WHY: the worker claims only pending, sent, or failed. Any other word would strand an email or send one that already went out.
  CONSTRAINT notification_outbox_status_known CHECK (status IN ('pending', 'sent', 'failed'))
);

-- WHY: the worker polls pending rows by next_attempt_at. Sent and failed rows are history and must not sit in that index.
CREATE INDEX notification_outbox_pending_idx
ON notification_outbox (next_attempt_at)
WHERE status = 'pending';

-- Down Migration

DROP TABLE notification_outbox;
