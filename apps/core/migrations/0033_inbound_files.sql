-- 主人发来的文件（看板附件）：文件本身在 workspace/inbox/，这里记是哪条话带的。
CREATE TABLE inbound_files (id TEXT PRIMARY KEY, inbound_id TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX inbound_files_inbound ON inbound_files(inbound_id);
