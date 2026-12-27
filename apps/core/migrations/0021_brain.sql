-- ADR-053 可插拔前台大脑。
-- 每个渠道、每家 CLI 一个会话；seen_id / seen_turn 是这个会话已经见过的最后一条流水和它自己回过的那一轮。
CREATE TABLE brain_sessions (
  brain TEXT NOT NULL,
  channel TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seen_id TEXT,
  seen_turn TEXT,
  injected INTEGER NOT NULL DEFAULT 0,
  pid INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (brain, channel)
);
-- channel='*' 是全局默认；新渠道没有行就继承它。
CREATE TABLE brain_choices (
  channel TEXT PRIMARY KEY,
  brain TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE brain_order (
  brain TEXT PRIMARY KEY,
  position INTEGER NOT NULL
);
INSERT INTO brain_order(brain, position) VALUES ('claude', 0), ('codex', 1), ('deepseek', 2);
CREATE TABLE brain_switches (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  channel TEXT NOT NULL,
  turn_id TEXT,
  from_brain TEXT NOT NULL,
  to_brain TEXT NOT NULL,
  reason TEXT NOT NULL
);
-- CLI 自己要权限（跑命令、改文件）时的审批卡；聊天里回「批/拒 短码」，看板输入框上方的卡也能点。
CREATE TABLE brain_permissions (
  id TEXT PRIMARY KEY,
  short_code TEXT NOT NULL,
  brain TEXT NOT NULL,
  channel TEXT NOT NULL,
  turn_id TEXT,
  tool TEXT NOT NULL,
  detail TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','denied','expired')),
  reason TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
ALTER TABLE turns ADD COLUMN brain TEXT;
