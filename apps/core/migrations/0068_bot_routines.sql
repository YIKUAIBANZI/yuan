-- 专岗提议的定时：主人点了「添加」才变成 schedules 里的一行（B34）。一个专岗同时只有一条没定的。
CREATE TABLE bot_routines (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  name TEXT NOT NULL,
  cron TEXT NOT NULL,
  prompt TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','added','declined','replaced')),
  schedule_id TEXT,        -- added：建成了哪条
  trial_inbound_id TEXT,   -- 点过「先跑一次」：那一次的来话
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE UNIQUE INDEX bot_routines_open ON bot_routines(bot_id) WHERE state = 'open';
