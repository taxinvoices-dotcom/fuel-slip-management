-- Up Migration

CREATE TABLE audit_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid,
  -- WHY: the role is text, not the user_role enum. History must still read if a role name is later removed from the enum.
  actor_role text,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  before jsonb,
  after jsonb,
  reason text,
  ip inet,
  user_agent text,
  request_id text
);

-- WHY: opening one slip's history filters by entity and then reads newest first.
CREATE INDEX audit_log_entity_idx
ON audit_log (entity_type, entity_id, at DESC);

-- WHY: an investigation of one person filters by actor and then reads newest first.
CREATE INDEX audit_log_actor_idx
ON audit_log (actor_id, at DESC);

-- WHY: the admin screen lists the newest events with no other filter.
CREATE INDEX audit_log_at_idx
ON audit_log (at DESC);

-- WHY: UPDATE and DELETE must fail for every role, including the owner. A grant change must not become a way to rewrite history.
CREATE TRIGGER audit_log_reject_change
BEFORE UPDATE OR DELETE ON audit_log
FOR EACH ROW
EXECUTE FUNCTION reject_audit_log_change();

-- Down Migration

DROP TABLE audit_log;
