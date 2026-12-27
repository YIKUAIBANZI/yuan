-- 任务面板上「接下来可以帮你做什么」：元后台想的，最多三条；主人点了算 taken，点「不要了」算 dropped，换下一批时旧的算 stale。
CREATE TABLE suggestions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL, why TEXT NOT NULL, ask TEXT NOT NULL,
  position INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'live',
  created_at TEXT NOT NULL, closed_at TEXT
);
