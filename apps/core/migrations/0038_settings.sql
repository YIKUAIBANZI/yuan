-- 主人在设置里改过的值：有这一行就盖过 yaml 里写的。value 是 JSON。
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 改设置的流水：聊天里让元改的那些靠它撤销。before 为 NULL 是原来没设过。
CREATE TABLE setting_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  before TEXT,
  after TEXT,
  actor TEXT NOT NULL,
  at TEXT NOT NULL,
  undone_at TEXT
);

-- 配对时记下是哪种设备（Mac 壳、Chrome、Safari），设备页显示用。
ALTER TABLE board_sessions ADD COLUMN label TEXT;
