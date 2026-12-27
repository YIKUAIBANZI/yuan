CREATE TABLE reply_notes (
  turn_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('unknown_ticket','dispatch_receipt')),
  ticket_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (turn_id, kind, ticket_ref)
);
