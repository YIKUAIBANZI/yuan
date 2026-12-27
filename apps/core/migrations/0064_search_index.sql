-- 聊过的话的全文索引：流水的派生物，随时可以整个清掉、从流水重建。
CREATE TABLE archive_index (
  id INTEGER PRIMARY KEY, file TEXT NOT NULL, event_id TEXT NOT NULL, conv TEXT NOT NULL,
  actor TEXT NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL, ms INTEGER NOT NULL,
  shown INTEGER NOT NULL, about TEXT NOT NULL, text TEXT NOT NULL
);
CREATE INDEX archive_index_file ON archive_index(file);
CREATE INDEX archive_index_time ON archive_index(ms, event_id);
CREATE VIRTUAL TABLE archive_fts USING fts5(text, content='archive_index', content_rowid='id', tokenize='trigram');
CREATE TRIGGER archive_index_added AFTER INSERT ON archive_index BEGIN
  INSERT INTO archive_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER archive_index_removed AFTER DELETE ON archive_index BEGIN
  INSERT INTO archive_fts(archive_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
-- 每个流水文件读到哪了：inode 没换、末行对得上，就只补后面新长出来的。
CREATE TABLE archive_index_files (file TEXT PRIMARY KEY, inode TEXT NOT NULL, lines INTEGER NOT NULL, last TEXT NOT NULL);
