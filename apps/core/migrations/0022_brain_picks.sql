-- 前台大脑改成所有渠道共用一条先后次序，每家记自己用哪个模型哪档；按渠道选（brain_choices）不用了。
-- 先后次序第一家就是前台：原来选过全局默认的把那家顶到第一，没选过的 DeepSeek 排第一（D30 原样）。
CREATE TABLE brain_picks (
  brain TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  effort TEXT,
  updated_at TEXT NOT NULL
);
INSERT INTO brain_picks(brain, model, effort, updated_at)
  SELECT brain, model, effort, updated_at FROM brain_choices WHERE channel = '*' AND brain <> 'deepseek';
UPDATE brain_order SET position = position + 1;
UPDATE brain_order SET position = 0 WHERE brain = COALESCE((SELECT brain FROM brain_choices WHERE channel = '*'), 'deepseek');
DROP TABLE brain_choices;
