CREATE TABLE delegations (
  id TEXT PRIMARY KEY,
  op_id TEXT NOT NULL UNIQUE,
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  assignment_id TEXT NOT NULL REFERENCES assignments(id),
  question TEXT NOT NULL,
  answer TEXT,
  basis TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending','answered','escalated','overturned')),
  created_at TEXT NOT NULL,
  answered_at TEXT,
  overturned_at TEXT
);
CREATE INDEX delegations_ticket ON delegations(ticket_id, status);
