-- 多对话：主线不建行；旁聊（side）挂在主线或一条直连对话下面，直连对话（agent）在一个文件夹里跟本机 agent 说话。
-- 每条对话的线程号是 'thr-' || id：旁聊里派的活、汇报、清单叫醒都顺着线程号回到这条对话。
CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('side','agent')),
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
  archived_at TEXT
);
CREATE INDEX conversations_parent ON conversations(parent_id);

ALTER TABLE inbound ADD COLUMN conv TEXT;
ALTER TABLE turns ADD COLUMN conv TEXT;
ALTER TABLE tickets ADD COLUMN conv TEXT;
CREATE INDEX inbound_conv_pending ON inbound(conv, processed);

-- 来话、工人结果、汇报、清单叫醒各有各的写入口，都按线程号认对话，不用每处都记得填。
CREATE TRIGGER inbound_conv AFTER INSERT ON inbound WHEN NEW.conv IS NULL AND NEW.thread_id LIKE 'thr-cnv-%'
BEGIN UPDATE inbound SET conv = (SELECT id FROM conversations WHERE 'thr-' || id = NEW.thread_id) WHERE id = NEW.id; END;
CREATE TRIGGER tickets_conv AFTER INSERT ON tickets WHEN NEW.conv IS NULL AND NEW.origin_thread_id LIKE 'thr-cnv-%'
BEGIN UPDATE tickets SET conv = (SELECT id FROM conversations WHERE 'thr-' || id = NEW.origin_thread_id) WHERE id = NEW.id; END;
