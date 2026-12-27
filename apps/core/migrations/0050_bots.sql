-- bot：元的专岗，一套配置（名字、岗位说明、技能子集、先派给谁），有自己一条对话，由元的引擎换上它的岗位来答。
CREATE TABLE bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  skills TEXT NOT NULL DEFAULT '[]',
  worker TEXT,
  status TEXT NOT NULL CHECK (status IN ('proposed','live','retired')),
  reason TEXT,
  domain TEXT,
  created_at TEXT NOT NULL,
  settled_at TEXT
);

-- conversations.kind 的 CHECK 改不了：建新表、搬数据、换名。
-- 两个触发器的正文引用 conversations：不先删，换名那一步会因为它们指向一张已删的表而失败。
DROP TRIGGER inbound_conv;
DROP TRIGGER tickets_conv;
CREATE TABLE conversations_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('side','agent','bot')),
  parent_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  agent TEXT,
  cwd TEXT,
  model TEXT,
  effort TEXT,
  session_id TEXT,
  seed TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  position INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT,
  bot_id TEXT
);
INSERT INTO conversations_new (rowid,id,kind,parent_id,title,agent,cwd,model,effort,session_id,seed,pinned,position,created_at,archived_at)
  SELECT rowid,id,kind,parent_id,title,agent,cwd,model,effort,session_id,seed,pinned,position,created_at,archived_at FROM conversations;
DROP TABLE conversations;
ALTER TABLE conversations_new RENAME TO conversations;
CREATE INDEX conversations_parent ON conversations(parent_id);

CREATE TRIGGER inbound_conv AFTER INSERT ON inbound WHEN NEW.conv IS NULL AND NEW.thread_id LIKE 'thr-cnv-%'
BEGIN UPDATE inbound SET conv = (SELECT id FROM conversations WHERE 'thr-' || id = NEW.thread_id) WHERE id = NEW.id; END;
CREATE TRIGGER tickets_conv AFTER INSERT ON tickets WHEN NEW.conv IS NULL AND NEW.origin_thread_id LIKE 'thr-cnv-%'
BEGIN UPDATE tickets SET conv = (SELECT id FROM conversations WHERE 'thr-' || id = NEW.origin_thread_id) WHERE id = NEW.id; END;
