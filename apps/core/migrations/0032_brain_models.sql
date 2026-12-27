-- 主人在模型页自己加的 API 模型。id 是 api-<8 位十六进制>，也就是它在 brain_order 里的名字。
-- 密钥不在这里：存钥匙串 service yuan、account model-<id>。
CREATE TABLE brain_models (
  id TEXT PRIMARY KEY,
  api TEXT NOT NULL,
  url TEXT NOT NULL,
  full_url INTEGER NOT NULL,
  model TEXT NOT NULL,
  label TEXT NOT NULL,
  max_tokens INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
