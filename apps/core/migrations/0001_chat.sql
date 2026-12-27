CREATE TABLE inbound (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  thread_id TEXT,
  ticket_id TEXT,
  body TEXT NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE replies (turn_id TEXT PRIMARY KEY, inbound_id TEXT, published_at TEXT);
