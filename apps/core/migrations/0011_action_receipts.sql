CREATE TABLE action_receipts (
  id INTEGER PRIMARY KEY,
  turn_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('steer','stop','remember')),
  ref TEXT NOT NULL,
  op_id TEXT UNIQUE NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX action_receipts_turn ON action_receipts(turn_id);
