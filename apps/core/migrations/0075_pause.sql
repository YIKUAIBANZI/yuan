-- 任务能暂停（B10）：cancel_kind 多一种 pause。SQLite 改不了列上的 CHECK，换一列再改回原名。
ALTER TABLE assignments ADD COLUMN cancel_kind_next TEXT CHECK(cancel_kind_next IN ('steer','user','pause'));
UPDATE assignments SET cancel_kind_next=cancel_kind;
ALTER TABLE assignments DROP COLUMN cancel_kind;
ALTER TABLE assignments RENAME COLUMN cancel_kind_next TO cancel_kind;
