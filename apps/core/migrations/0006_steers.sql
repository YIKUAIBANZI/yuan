CREATE TABLE steers (
  id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id),
  source TEXT NOT NULL CHECK(source IN ('card','router')), text TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('recorded','cancelling','delivered','adopted','blocked','refused','dropped','failed')),
  assignment_id TEXT REFERENCES assignments(id), reason TEXT, created_at TEXT NOT NULL, delivered_at TEXT, adopted_at TEXT,
  op_id TEXT NOT NULL UNIQUE
);
CREATE INDEX steers_ticket ON steers(ticket_id, status);
ALTER TABLE assignments ADD COLUMN cancel_kind TEXT CHECK(cancel_kind IN ('steer','user'));
ALTER TABLE tickets ADD COLUMN branch_discarded_at TEXT;
