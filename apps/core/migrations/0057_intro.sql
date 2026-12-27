-- 初识：一次读一行，读出的条目一条一行。条目的出处是主人在别的工具里说的话，不是账本里的事件，所以不进 memory/。
CREATE TABLE intro_runs (
  id TEXT PRIMARY KEY,
  sources TEXT NOT NULL,
  ticket_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('running','done','failed')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  learned_id INTEGER
);
CREATE TABLE intro_items (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('who','doing','how','people')),
  text TEXT NOT NULL,
  refs TEXT NOT NULL,
  owner_said INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','confirmed','struck')),
  memory_id TEXT,
  created_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX intro_items_status ON intro_items(status, kind);

-- 近况多一种来源 tools（初识读来的）。CHECK 改不了：建新表、搬数据、换名；没有触发器引用 recents。
CREATE TABLE recents_new (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  topic TEXT,
  on_date TEXT,
  at_time TEXT,
  end_date TEXT,
  remind_at TEXT,
  reminded_at TEXT,
  asked_at TEXT,
  source TEXT NOT NULL CHECK (source IN ('owner','yuan','calendar','mail','web','tools')),
  src_event_ids TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','done','dropped','expired')),
  expires_at TEXT NOT NULL,
  touched_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO recents_new (rowid,id,text,topic,on_date,at_time,end_date,remind_at,reminded_at,asked_at,source,src_event_ids,status,expires_at,touched_at,created_at,updated_at)
  SELECT rowid,id,text,topic,on_date,at_time,end_date,remind_at,reminded_at,asked_at,source,src_event_ids,status,expires_at,touched_at,created_at,updated_at FROM recents;
DROP TABLE recents;
ALTER TABLE recents_new RENAME TO recents;
CREATE INDEX recents_live ON recents(status, on_date);
