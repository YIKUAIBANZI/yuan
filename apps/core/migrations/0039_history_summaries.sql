CREATE TABLE history_summaries (
  scope TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  upto_event_id TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  runs INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);
