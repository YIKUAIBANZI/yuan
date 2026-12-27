ALTER TABLE watchdog_alerts ADD COLUMN ticket_id TEXT;
ALTER TABLE watchdog_alerts ADD COLUMN detail TEXT NOT NULL DEFAULT '{}';
-- 历史重复行不删：留最早一条占据规则键，其余保留原规则与时间供审计。
UPDATE watchdog_alerts SET detail=json_object('legacy_rule',rule),rule='legacy:' || rule || ':' || id
WHERE assignment_id IS NOT NULL AND rule IS NOT NULL
AND rowid NOT IN (SELECT MIN(rowid) FROM watchdog_alerts GROUP BY assignment_id,rule);
UPDATE watchdog_alerts SET ticket_id=(SELECT ticket_id FROM assignments WHERE assignments.id=watchdog_alerts.assignment_id);
CREATE UNIQUE INDEX watchdog_assignment_rule ON watchdog_alerts(assignment_id,rule);
-- 只有新适配器确认创建独立组时才记录；旧 pid 绝不能猜成组号。
ALTER TABLE assignments ADD COLUMN process_group_id INTEGER;
