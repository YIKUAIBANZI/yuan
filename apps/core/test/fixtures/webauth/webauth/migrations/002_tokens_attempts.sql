CREATE TABLE reset_tokens (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  used_at TEXT
);

-- 每次登录尝试一行，成功失败都记，查「谁什么时候试过登录」用。
CREATE TABLE login_attempts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  ok INTEGER NOT NULL,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
