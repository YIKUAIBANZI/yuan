CREATE TABLE plans (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, thread_id TEXT NOT NULL, episode_id TEXT, turn_id TEXT NOT NULL,
  src_event_ids TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','done','stopped')),
  stop_reason TEXT CHECK (stop_reason IN ('stopped','cancelled')),
  rev INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE plan_steps (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL, key TEXT NOT NULL, position INTEGER NOT NULL,
  title TEXT NOT NULL, expect TEXT NOT NULL,
  spec TEXT NOT NULL,
  after TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','running','judging','passed','stopped','dropped')),
  ticket_id TEXT, redo_of TEXT, note TEXT, updated_at TEXT NOT NULL,
  old_tickets TEXT NOT NULL DEFAULT '[]',
  UNIQUE (plan_id, key)
);
CREATE TABLE plan_revisions (
  op_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, rev INTEGER NOT NULL, turn_id TEXT NOT NULL,
  reason TEXT, diff TEXT NOT NULL, at TEXT NOT NULL
);
