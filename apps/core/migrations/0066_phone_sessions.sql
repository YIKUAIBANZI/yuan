-- 手机经中继连进来的看板会话（B33）：密钥在钥匙串 yuan/phone-<id>，这里只标出是哪几条。
ALTER TABLE board_sessions ADD COLUMN phone INTEGER NOT NULL DEFAULT 0;
