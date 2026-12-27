-- 子 agent 工人用哪个 API 模型（主人在设置里挑的）；没有这一行就用 workers.yaml 写的或第一个能用的。
CREATE TABLE worker_models (
  worker TEXT PRIMARY KEY,
  model TEXT NOT NULL
);

-- 元没点名时按这个顺序挑工人；没排过的跟在后面，按 workers.yaml 的顺序。
CREATE TABLE worker_order (
  worker TEXT PRIMARY KEY,
  position INTEGER NOT NULL
);
