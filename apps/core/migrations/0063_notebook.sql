-- 旧记录只有日期或来源，无法证明本人承诺。保留待复核状态。
ALTER TABLE recents ADD COLUMN kind TEXT NOT NULL DEFAULT 'legacy' CHECK(kind IN ('context','idea','todo','legacy'));
ALTER TABLE recents ADD COLUMN original TEXT;
ALTER TABLE recents ADD COLUMN reminder_cancelled_at TEXT;
ALTER TABLE recents ADD COLUMN goal TEXT;
ALTER TABLE recents ADD COLUMN due_on TEXT;
ALTER TABLE recents ADD COLUMN review_on TEXT;
ALTER TABLE recents ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
ALTER TABLE recents ADD COLUMN archived_at TEXT;
ALTER TABLE recents ADD COLUMN last_mentioned_at TEXT;
ALTER TABLE recents ADD COLUMN mentions INTEGER NOT NULL DEFAULT 0;
ALTER TABLE recents ADD COLUMN capture_key TEXT;
CREATE UNIQUE INDEX recent_capture ON recents(capture_key);
ALTER TABLE schedules ADD COLUMN recent_id TEXT;
ALTER TABLE schedules ADD COLUMN purpose TEXT NOT NULL DEFAULT 'task';
ALTER TABLE schedules ADD COLUMN src_event_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE schedules ADD COLUMN notification_key TEXT;
CREATE UNIQUE INDEX notification_once ON schedules(notification_key) WHERE deleted_at IS NULL;
CREATE INDEX notifications_by_recent ON schedules(recent_id);
CREATE TRIGGER forget_recent_notifications AFTER DELETE ON recents BEGIN
  UPDATE schedules SET enabled=0,next_at=NULL,name='已遗忘',prompt='',recent_id=NULL,
    notification_key=NULL,src_event_ids='[]',deleted_at=coalesce(deleted_at,CURRENT_TIMESTAMP) WHERE recent_id=OLD.id;
END;
