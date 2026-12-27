-- 注意力事件和 episode 的开始时间统一成 UTC。之前跟着来话记成了带时区偏移的写法（+08:00），
-- 按字符串比区间时会把当天的事件漏到区间外，周报里打字、阅读就成了 0。
UPDATE attention_events SET at = strftime('%Y-%m-%dT%H:%M:%fZ', at) WHERE at NOT LIKE '%Z';
UPDATE episodes SET opened_at = strftime('%Y-%m-%dT%H:%M:%fZ', opened_at) WHERE opened_at NOT LIKE '%Z';
