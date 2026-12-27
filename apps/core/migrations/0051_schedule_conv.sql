-- 定时落在哪条对话：NULL 是元的主线，有值是 bot 那条对话（到点在那里起一轮）。
ALTER TABLE schedules ADD COLUMN conv TEXT;
