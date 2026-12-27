-- 后台每小时一拍：便宜模型判一次「有没有一件该替主人先做的」「要不要去看他说过要看的消息」。判过就落一行，哪怕什么都没起，重启后不会立刻再判。
CREATE TABLE pulse_runs (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT,
  src_event_id TEXT,
  inbound_id TEXT,
  turn_id TEXT,
  outcome TEXT
);
CREATE INDEX pulse_runs_inbound ON pulse_runs(inbound_id);
