-- 主人点在某一句上的表情（👍 / 👎 之外的；那两个是评价，记在 feedback）。不存那句话的原文，要用时按 event_id 现查流水。
-- 👍 / 👎 也在这里留一行，只当「告诉过元没有」的记号。told_at：下一轮开始时并进现场告诉元的那一刻。conv 为 NULL 是主线。
CREATE TABLE reactions (
  event_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  conv TEXT,
  at TEXT NOT NULL,
  told_at TEXT,
  PRIMARY KEY (event_id, emoji)
);
CREATE INDEX reactions_untold ON reactions(conv, told_at);

-- 任务栏里添加的任务：一条带任务标记的旁聊，标题就是任务名。
ALTER TABLE conversations ADD COLUMN task INTEGER NOT NULL DEFAULT 0;
