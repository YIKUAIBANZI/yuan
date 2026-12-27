-- 等主人回话的事：元向主人要了信息才能往下做，记一条；主人答了、说不做了、先放着，或闲置七天，这条就收。
CREATE TABLE waits (
  id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL,
  inbound_id TEXT NOT NULL,       -- 主人交代这件事的那句话，看板点开跳回去
  turn_id TEXT NOT NULL,          -- 元最近一次问出口的那一轮
  title TEXT NOT NULL,            -- 这是哪件事，元起的短名
  missing TEXT NOT NULL,          -- 缺什么，一句话
  due TEXT,                       -- 主人话里带的时间，YYYY-MM-DD
  status TEXT NOT NULL CHECK (status IN ('open','resumed','dropped','expired')),
  snooze_until TEXT,              -- 先放着：这个时刻之前不提、不进看板
  asked_at TEXT NOT NULL, closed_at TEXT
);
-- 接着聊的两小时里可能交代了几件事，所以不按 episode 去重：一句话一条。
CREATE INDEX waits_episode ON waits(episode_id, status);
-- 晨报、收尾哪一轮把它列出来过；那一轮说了话才算提过一次。
CREATE TABLE wait_mentions (wait_id TEXT NOT NULL, turn_id TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (wait_id, turn_id));

-- 反馈多两种信号（接着做 resume、先放着 defer）和一种对象（wait）。CHECK 改不了，整表重建。
CREATE TABLE feedback_new (
  id INTEGER PRIMARY KEY, episode_id TEXT,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('reply','result','skill','taste','proposal','ticket','interrupt','wait')),
  target_id TEXT NOT NULL,
  signal TEXT NOT NULL CHECK (signal IN ('accept','reject','correct','edit','restate','ignore','reopen','veto','praise','cancel','missed','resume','defer')),
  detail TEXT, at TEXT NOT NULL
);
INSERT INTO feedback_new (id, episode_id, target_kind, target_id, signal, detail, at) SELECT id, episode_id, target_kind, target_id, signal, detail, at FROM feedback;
DROP TABLE feedback;
ALTER TABLE feedback_new RENAME TO feedback;
CREATE INDEX feedback_episode ON feedback(episode_id);
CREATE INDEX feedback_target ON feedback(target_kind, target_id);
CREATE INDEX feedback_at ON feedback(at);
