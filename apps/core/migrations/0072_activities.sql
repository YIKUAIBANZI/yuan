-- 活动日志（B36）：列表从 turns、agent_steps、tickets 现算，这里只存算不出来的。
CREATE TABLE activities (
  turn_id TEXT PRIMARY KEY,
  root_id TEXT NOT NULL,     -- 这件事的头一轮；自己就是头一轮时等于 turn_id
  role_version INTEGER,      -- bot 那一刻的岗位说明是 versions 里的第几版；元的是 NULL
  title TEXT,                -- 模型写的；NULL 时用原话第一句
  result TEXT
);
CREATE INDEX activities_root ON activities(root_id);
CREATE INDEX turns_conv ON turns(conv, started_at);

-- 哪条对话的活动上次复盘是什么时候：看板数「标过的几件」从这以后算。
CREATE TABLE activity_reviews (conv TEXT PRIMARY KEY, at TEXT NOT NULL);
-- 按轮取来话和用的模型，列表和详情都要。
CREATE INDEX inbound_turn ON inbound(turn_id) WHERE turn_id IS NOT NULL;
CREATE INDEX model_calls_turn ON model_calls(turn_id) WHERE role='brain';
