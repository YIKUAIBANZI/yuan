CREATE TABLE redactions (
  id INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  length INTEGER NOT NULL,
  tail_hash TEXT NOT NULL,
  at TEXT NOT NULL
);
