ALTER TABLE memory_progress ADD COLUMN last_consolidated_at TEXT;
CREATE TABLE consolidation_runs (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  day TEXT NOT NULL,
  variant TEXT NOT NULL CHECK(variant IN ('purpose','verify')),
  model TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','noop','failed')),
  from_seq INTEGER NOT NULL,
  to_seq INTEGER NOT NULL,
  commit_sha TEXT,
  event_ids TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  error TEXT
);
CREATE INDEX consolidation_daily ON consolidation_runs(device_id,day,status);
