-- Up Migration

-- WHY: the session id is chosen by the server and stored here. A self-contained token cannot be deleted when a phone is lost.
CREATE TABLE "session" (
  sid varchar NOT NULL,
  sess json NOT NULL,
  expire timestamp(6) NOT NULL,
  CONSTRAINT session_pkey PRIMARY KEY (sid)
);

-- WHY: the store deletes rows after their cookie expiry. The index is the prune scan.
CREATE INDEX session_expire_idx ON "session" (expire);

-- WHY: disabling a user deletes every session for that id. The expression index is that delete.
CREATE INDEX session_user_id_idx ON "session" ((sess -> 'user' ->> 'id'));

-- WHY: fuel_migrator owns the table, the same as the other application tables.
ALTER TABLE "session" OWNER TO fuel_migrator;

-- WHY: ending a session removes the row. DELETE is granted here only. Slip and audit rows stay undeletable.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "session" TO fuel_app;

-- Down Migration

DROP TABLE "session";
