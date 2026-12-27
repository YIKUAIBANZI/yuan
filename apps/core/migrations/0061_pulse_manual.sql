-- 手动「现在看一眼」的夜间例外要在排队、重启之后仍可区分；旧记录按自动处理。
ALTER TABLE pulse_runs ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
