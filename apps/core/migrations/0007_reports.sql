CREATE TABLE report_facts (
  id INTEGER PRIMARY KEY, op_id TEXT NOT NULL UNIQUE, ticket_id TEXT NOT NULL REFERENCES tickets(id),
  category TEXT NOT NULL CHECK(category IN ('progress','milestone','blocked','needs_approval','failed','done')),
  at INTEGER NOT NULL, reported_at INTEGER
);
CREATE INDEX reports_pending ON report_facts(reported_at,id);
CREATE TABLE report_clocks (thread_id TEXT PRIMARY KEY, last_progress_at INTEGER NOT NULL);
CREATE TABLE report_batches (op_id TEXT PRIMARY KEY, inbound_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, fact_ids TEXT NOT NULL, text TEXT NOT NULL);
CREATE TABLE board_audit_details (audit_id INTEGER PRIMARY KEY REFERENCES board_audit(id), detail TEXT NOT NULL);
