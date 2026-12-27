-- 元在哪一轮对话里改的设置：看板把「撤销」挂在那句回话下面。
ALTER TABLE setting_changes ADD COLUMN turn_id TEXT;
