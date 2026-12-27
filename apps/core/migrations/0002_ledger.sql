CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, status TEXT NOT NULL, card_path TEXT, last_event_id TEXT, updated_at TEXT);
CREATE TABLE tickets (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL, outcome TEXT,
  mandate TEXT NOT NULL, origin_thread_id TEXT, report_mode TEXT NOT NULL DEFAULT 'phase', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE subscriptions (thread_id TEXT, ticket_id TEXT, PRIMARY KEY (thread_id, ticket_id));
CREATE TABLE sessions (id TEXT PRIMARY KEY, worker TEXT NOT NULL, external_id TEXT, node_id TEXT NOT NULL, cwd TEXT, branch TEXT, created_at TEXT, baseline TEXT);
CREATE TABLE assignments (
  id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, session_id TEXT, worker TEXT NOT NULL, node_id TEXT NOT NULL,
  status TEXT NOT NULL, pid INTEGER, last_event_seq INTEGER, started_at TEXT, ended_at TEXT, error TEXT, process_command TEXT
);
CREATE TABLE worker_events (id INTEGER PRIMARY KEY, assignment_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE effects (
  id TEXT PRIMARY KEY, op_id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT, result TEXT, created_at TEXT
);
CREATE TABLE approvals (id TEXT PRIMARY KEY, ticket_id TEXT, action TEXT NOT NULL, detail TEXT NOT NULL, status TEXT NOT NULL, decided_at TEXT, expires_at TEXT);
CREATE TABLE inbox_items (id TEXT PRIMARY KEY, kind TEXT NOT NULL, ref_id TEXT, body TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT);
CREATE TABLE watchdog_alerts (id TEXT PRIMARY KEY, assignment_id TEXT, rule TEXT, at TEXT, resolved INTEGER DEFAULT 0);
CREATE TABLE memory_progress (device_id TEXT PRIMARY KEY, last_consolidated_seq INTEGER);
CREATE TABLE devices (id TEXT PRIMARY KEY, kind TEXT, capabilities TEXT, last_seen TEXT);
CREATE INDEX effects_due ON effects(status, next_at);
CREATE INDEX assignment_ticket ON assignments(ticket_id);
CREATE INDEX events_assignment ON worker_events(assignment_id, id);
