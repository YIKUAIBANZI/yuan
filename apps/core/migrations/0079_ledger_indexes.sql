-- 只补索引，不动表：撞限额的事件一年没几条，原来每次看工人、每分钟查续跑都把全部工人事件扫一遍。
CREATE INDEX events_quota ON worker_events(id) WHERE kind='worker_quota';
-- 派单回执每条回复都查：交给专岗的票和专岗的来话各只有一小撮。
CREATE INDEX tickets_bot ON tickets(bot_id) WHERE bot_id IS NOT NULL;
-- 按票排：查一张票的来话时 SQLite 会优先挑这条，排成 source 的话每次都要翻完全部专岗来话。
CREATE INDEX inbound_assign ON inbound(ticket_id) WHERE source='assign';
-- 「谁用掉了这一单」只看带前几单产物的票和专岗派的票。条件要和 tickets.ts 的 USING 逐字一致才会被用上；读不懂的 mandate 也收进来，让查询照旧报错，而不是升级时失败。
CREATE INDEX tickets_uses ON tickets(id) WHERE CASE WHEN json_valid(mandate) THEN json_type(mandate,'$.inputs') IS NOT NULL OR json_type(mandate,'$.for_ticket') IS NOT NULL ELSE 1 END;
