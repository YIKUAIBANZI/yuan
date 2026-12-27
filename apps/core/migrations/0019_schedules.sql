CREATE TABLE schedules (
  id TEXT PRIMARY KEY, key TEXT UNIQUE, name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('cron','once')), cron TEXT, at TEXT,
  prompt TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  next_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
);
CREATE TABLE schedule_runs (
  id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES schedules(id),
  due_at TEXT NOT NULL, started_at TEXT, ended_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','sent','silent','failed','skipped')),
  late_ms INTEGER NOT NULL DEFAULT 0, turn_id TEXT, inbound_id TEXT, note TEXT
);
CREATE INDEX schedule_runs_by_schedule ON schedule_runs(schedule_id, due_at);
ALTER TABLE inbound ADD COLUMN reply_suffix TEXT;
