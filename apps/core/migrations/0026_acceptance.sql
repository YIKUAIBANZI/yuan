-- 派发时定的验收（AcceptanceCheck[] 的 JSON）；null 表示用默认。
ALTER TABLE tickets ADD COLUMN acceptance TEXT;
