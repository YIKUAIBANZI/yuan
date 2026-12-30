-- 碰凭据的提醒不再出（B10 任务内临时权限）：卡上只有「已处理」，点了什么也不会放行。还开着的一起收掉。
UPDATE inbox_items SET status='resolved' WHERE id LIKE 'credentials:%' AND status='open';
