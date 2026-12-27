-- episode：主人想办成的一件事，从第一句话到接受或放弃。注意力按 episode 记。
CREATE TABLE episodes (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, intent TEXT,
  lane TEXT NOT NULL DEFAULT 'chat' CHECK (lane IN ('chat','work')),
  status TEXT NOT NULL CHECK (status IN ('open','accepted','abandoned','timeout')),
  opened_at TEXT NOT NULL, closed_at TEXT, first_inbound TEXT NOT NULL
);
CREATE INDEX episodes_status ON episodes(status);
ALTER TABLE turns ADD COLUMN episode_id TEXT;
ALTER TABLE tickets ADD COLUMN episode_id TEXT;
CREATE TABLE attention_events (
  id INTEGER PRIMARY KEY, episode_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('type','read','confirm','switch','view')),
  units REAL NOT NULL, via TEXT NOT NULL, ref TEXT, at TEXT NOT NULL
);
CREATE INDEX attention_events_episode ON attention_events(episode_id);
CREATE INDEX attention_events_at ON attention_events(at);
-- 每条来话归到哪个 episode：在到达时定，轮次和汇报从这里查。
ALTER TABLE inbound ADD COLUMN episode_id TEXT;
