CREATE TABLE skill_events (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('proposed','live','asked','approved','rejected','archived','used')),
  reasons TEXT,
  turn_id TEXT,
  at TEXT NOT NULL
);
CREATE INDEX skill_events_name ON skill_events(name);
