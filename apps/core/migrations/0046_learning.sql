-- 品味（B15）：从主人的反应里归纳出来的口味。evidence、counter 是 JSON 数组。
CREATE TABLE taste_rules (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL CHECK (domain IN ('communication','work')),
  rule TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '[]',
  counter TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN ('candidate','active','retired')),
  created_at TEXT NOT NULL,
  activated_at TEXT,
  retired_at TEXT
);
CREATE INDEX taste_rules_status ON taste_rules(status);

-- 夜里消化（B17）：整理照旧记 consolidation_runs，其余任务跑一次记一行。
-- job 不加 CHECK：任务种类还会加，SQLite 改不了 CHECK。
CREATE TABLE dream_runs (
  id TEXT PRIMARY KEY,
  job TEXT NOT NULL,
  day TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok','noop','failed')),
  changes INTEGER NOT NULL DEFAULT 0,
  to_seq INTEGER,
  report TEXT
);
CREATE INDEX dream_runs_job ON dream_runs(job, day);

-- 学到的（PRD 6.3 的统一摘要）：元每学到、改掉一样东西记一行，告诉主人时一行一句。
-- told_turn 是带上这一行的那一轮；那一轮说了话才算告诉过。
CREATE TABLE learned (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  artifact TEXT NOT NULL,
  version INTEGER,
  line TEXT NOT NULL,
  action TEXT CHECK (action IN ('undo','approve')),
  at TEXT NOT NULL,
  told_turn TEXT,
  settled_at TEXT,
  settled_as TEXT CHECK (settled_as IN ('undo','approve','reject'))
);
CREATE INDEX learned_open ON learned(settled_at, at);
