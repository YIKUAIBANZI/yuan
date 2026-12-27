-- bot 专门挑的大脑：哪一家、型号、档位。brain 为 NULL 是跟元；model 为 NULL 是用这家在模型页的默认。
ALTER TABLE bots ADD COLUMN brain TEXT;
ALTER TABLE bots ADD COLUMN model TEXT;
ALTER TABLE bots ADD COLUMN effort TEXT;
