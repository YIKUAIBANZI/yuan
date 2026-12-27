-- 聊天渠道：平台消息号去重、主人绑定、平台游标、看板灰字、实际发去的渠道、聊天里批的短码。
ALTER TABLE inbound ADD COLUMN platform_msg_id TEXT;
CREATE UNIQUE INDEX inbound_platform_msg ON inbound(via, platform_msg_id) WHERE platform_msg_id IS NOT NULL;
CREATE TABLE channel_bindings (channel TEXT PRIMARY KEY, owner_id TEXT NOT NULL, owner_label TEXT NOT NULL, chat_id TEXT NOT NULL, context_token TEXT, bound_at TEXT NOT NULL, last_at TEXT);
CREATE TABLE channel_cursors (channel TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE chat_sys (id TEXT PRIMARY KEY, turn_id TEXT, text TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE deliveries (op_id TEXT PRIMARY KEY, turn_id TEXT, target TEXT NOT NULL, sent_via TEXT, created_at TEXT NOT NULL);
ALTER TABLE approvals ADD COLUMN short_code TEXT;
CREATE UNIQUE INDEX approvals_short_code ON approvals(short_code) WHERE short_code IS NOT NULL AND status='pending';
