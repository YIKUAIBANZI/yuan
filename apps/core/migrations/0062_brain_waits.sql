CREATE TABLE brain_waits (
  conv TEXT PRIMARY KEY,
  notice_id TEXT NOT NULL
);
CREATE TABLE brain_tool_calls (
  turn_id TEXT NOT NULL,
  call_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  result TEXT,
  PRIMARY KEY (turn_id, call_key, ordinal)
);
