-- bot 的头像（shared 的 Look，JSON）；空的是没挑过，按名字给默认的。
ALTER TABLE bots ADD COLUMN look TEXT;
