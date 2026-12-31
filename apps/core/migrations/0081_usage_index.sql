-- 只补索引，不动表：工人的用量按上报时间算，要从几十万条事件里挑出用量那几条。时间和内容也放进来，不用再逐条回表。
CREATE INDEX events_usage ON worker_events(assignment_id, at, payload) WHERE kind='usage';
-- 用量日历要把一年的调用按钟点、按家加起来：按这个顺序排好就不用现排序，也不回表。substr 要和 usage-calendar.ts 逐字一致才会被用上。
CREATE INDEX model_calls_hour ON model_calls(substr(at,1,13), provider, at, input_tokens, output_tokens);
