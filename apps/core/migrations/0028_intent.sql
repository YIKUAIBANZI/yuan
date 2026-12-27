-- B4 意图：五问的预测（IntentResult 的 JSON）。旁路判不出来就留空。
ALTER TABLE turns ADD COLUMN intent TEXT;
