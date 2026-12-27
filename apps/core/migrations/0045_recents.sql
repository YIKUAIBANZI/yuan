CREATE TABLE recents (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  topic TEXT,
  on_date TEXT,
  at_time TEXT,
  end_date TEXT,
  remind_at TEXT,
  reminded_at TEXT,
  asked_at TEXT,
  source TEXT NOT NULL CHECK (source IN ('owner','yuan','calendar','mail','web')),
  src_event_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','done','dropped','expired')),
  expires_at TEXT NOT NULL,
  touched_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX recents_live ON recents(status, on_date);
