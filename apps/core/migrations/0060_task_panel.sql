CREATE TABLE task_panel_state (id INTEGER PRIMARY KEY CHECK(id=1), rev INTEGER NOT NULL, namespace TEXT NOT NULL);
INSERT INTO task_panel_state VALUES(1,0,lower(hex(randomblob(16))));
CREATE TABLE task_panel_items (
 item_kind TEXT NOT NULL CHECK(item_kind IN ('task','plan','conversation')), item_id TEXT NOT NULL,
 pinned INTEGER NOT NULL DEFAULT 0, marks TEXT NOT NULL DEFAULT '[]', dismissed_at TEXT,
 PRIMARY KEY(item_kind,item_id)
);
CREATE TABLE task_panel_ranks (
 item_kind TEXT NOT NULL, item_id TEXT NOT NULL, scope TEXT NOT NULL,
 rank REAL NOT NULL CHECK(rank > -1e308 AND rank < 1e308), PRIMARY KEY(item_kind,item_id,scope)
);
CREATE TABLE task_panel_drop_ops (
 id TEXT PRIMARY KEY, item_kind TEXT NOT NULL, item_id TEXT NOT NULL, expected_rev INTEGER NOT NULL,
 due_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','undone','committed')), created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX task_panel_pending_drop ON task_panel_drop_ops(item_kind,item_id) WHERE state='pending';
