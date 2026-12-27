-- 停用的账号挪到这里，不删：工单和审计记录里还要能按 id 查到是谁。
CREATE TABLE users_archive (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT NOT NULL DEFAULT (datetime('now'))
);
