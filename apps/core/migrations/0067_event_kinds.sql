-- 数一张票走了几步只看 kind：放进索引就不用翻正文页（首屏的任务列表每次都要数）。旧索引是它的前缀，不再需要。
CREATE INDEX events_assignment_kind ON worker_events(assignment_id, id, kind);
DROP INDEX events_assignment;
