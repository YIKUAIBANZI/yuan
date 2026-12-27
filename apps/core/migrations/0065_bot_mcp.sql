-- 专岗认领的外部服务（mcp.yaml 里的服务名，JSON 数组）：有 bot 认领的，元不再装。
ALTER TABLE bots ADD COLUMN mcp TEXT NOT NULL DEFAULT '[]';
