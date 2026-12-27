-- Space 里归档的文件：NULL 是在 Space 里，有值是什么时候归档的。对话里的文件卡照样按 id 打开。
ALTER TABLE agent_files ADD COLUMN archived_at TEXT;
