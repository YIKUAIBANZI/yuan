-- 任务内临时授权（B10）：主人在审批卡上给某一张票单独放开的一项，id 就是那张审批的 id。
CREATE TABLE task_grants (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  target TEXT NOT NULL,      -- JSON：读哪个文件或目录，或哪个外部工具加哪个网站、哪几个文件
  scope TEXT NOT NULL CHECK (scope IN ('once','ticket')),
  used_by TEXT,              -- once 的给了哪一轮派工；那一轮之外不再有效
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX task_grants_ticket ON task_grants(ticket_id);

-- 票从哪条路结束都收回；之后重新打开的票也不复活。
CREATE TRIGGER task_grants_revoke AFTER UPDATE OF status ON tickets WHEN NEW.status='ended'
BEGIN
  UPDATE task_grants SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE ticket_id=NEW.id AND revoked_at IS NULL;
END;
