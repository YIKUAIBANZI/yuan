CREATE TABLE model_calls (
  id INTEGER PRIMARY KEY, turn_id TEXT, episode_id TEXT, role TEXT NOT NULL,
  provider TEXT NOT NULL, model TEXT NOT NULL, attempt INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL, cache_hit_tokens INTEGER NOT NULL, cache_miss_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL, ttft_ms INTEGER, duration_ms INTEGER,
  stop_reason TEXT, error_status INTEGER, cost_usd REAL, at TEXT NOT NULL
);
CREATE INDEX model_calls_at ON model_calls(at);
CREATE INDEX model_calls_episode ON model_calls(episode_id);
CREATE TABLE metrics_daily (day TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL, PRIMARY KEY (day, metric));
ALTER TABLE tickets ADD COLUMN usage TEXT;
CREATE TABLE quota_samples (
  id INTEGER PRIMARY KEY, who TEXT NOT NULL, window TEXT NOT NULL,
  used_pct REAL NOT NULL, resets_at TEXT, ref TEXT, at TEXT NOT NULL
);
CREATE INDEX quota_samples_at ON quota_samples(at);
