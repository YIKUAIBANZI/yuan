-- 交给专岗（bot）的票：没有工人和分支，由那个 bot 在自己的对话里做。
ALTER TABLE tickets ADD COLUMN bot_id TEXT;
