-- 做完的票每重开一次，重开前那一版记一行：什么时候收下的、收下的文件留的副本、任务分支当时的提交。
CREATE TABLE ticket_versions (
  ticket_id TEXT NOT NULL REFERENCES tickets(id), n INTEGER NOT NULL,
  accepted_at TEXT, accepted_session TEXT, saved_at TEXT NOT NULL,
  -- [{rel,path}]，path 是副本的绝对路径；没收下过的是 []。
  files TEXT NOT NULL DEFAULT '[]', commit_sha TEXT,
  PRIMARY KEY (ticket_id, n)
);
