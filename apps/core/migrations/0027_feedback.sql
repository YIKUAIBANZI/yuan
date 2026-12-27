-- 反馈信号：主人对回复、结果、技能、审批的反应。只由代码记，不信大脑自报。
CREATE TABLE feedback (
  id INTEGER PRIMARY KEY, episode_id TEXT,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('reply','result','skill','taste','proposal','ticket','interrupt')),
  target_id TEXT NOT NULL,
  signal TEXT NOT NULL CHECK (signal IN ('accept','reject','correct','edit','restate','ignore','reopen','veto','praise','cancel','missed')),
  detail TEXT, at TEXT NOT NULL
);
CREATE INDEX feedback_episode ON feedback(episode_id);
CREATE INDEX feedback_target ON feedback(target_kind, target_id);
CREATE INDEX feedback_at ON feedback(at);
-- 元写进产出库时的哈希；之后哈希变了就是主人改过。
ALTER TABLE agent_files ADD COLUMN sha256 TEXT;
-- 文本产物的上一版内容，好算主人改了几行；二进制和太大的不存，只记字节数变化。
CREATE TABLE agent_file_text (file_id TEXT PRIMARY KEY, body TEXT NOT NULL);
