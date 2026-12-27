-- 每个 bot 每天回头看一眼（B34）：和元的每小时一拍记在同一张表，bot_id 空的是元的。
ALTER TABLE pulse_runs ADD COLUMN bot_id TEXT;
CREATE INDEX pulse_runs_bot ON pulse_runs(bot_id, at);
ALTER TABLE bots ADD COLUMN pulse INTEGER NOT NULL DEFAULT 1;
