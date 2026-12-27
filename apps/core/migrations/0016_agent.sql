ALTER TABLE inbound ADD COLUMN via TEXT NOT NULL DEFAULT 'web';
ALTER TABLE inbound ADD COLUMN turn_id TEXT;
ALTER TABLE inbound ADD COLUMN schedule_name TEXT;
CREATE TABLE turns (id TEXT PRIMARY KEY, via TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('running','replied','silent','failed','interrupted','stopped')), started_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE agent_steps (id TEXT PRIMARY KEY, turn_id TEXT NOT NULL, seq INTEGER NOT NULL, tool TEXT NOT NULL, verb TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('running','done','failed')), detail TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE agent_files (id TEXT PRIMARY KEY, turn_id TEXT, ticket_id TEXT, path TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL);
