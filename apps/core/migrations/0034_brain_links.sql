-- 两条路都有的 agent（Claude、Codex）主人选走哪条：auto / native / acp。没有这一行就是 auto。
CREATE TABLE brain_links (
  brain TEXT PRIMARY KEY,
  mode TEXT NOT NULL
);
