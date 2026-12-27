-- 会话里最新那几块背景（任务、清单这些）各自的指纹，JSON：接着聊时没变的不重发。
ALTER TABLE brain_sessions ADD COLUMN turn_blocks TEXT;
