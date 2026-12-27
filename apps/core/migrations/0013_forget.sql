CREATE TABLE forget_proposals (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL,
  terms_json TEXT,
  scope_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','executed','superseded','failed')),
  created_at TEXT NOT NULL,
  executed_at TEXT,
  tombstone_id TEXT
);
CREATE INDEX forget_pending ON forget_proposals(status,created_at);
