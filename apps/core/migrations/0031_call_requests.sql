-- 一轮大脑调用里模型请求了几次、单次请求的输入最大多少：分清贵在请求多还是上下文大。别的角色留空。
ALTER TABLE model_calls ADD COLUMN requests INTEGER;
ALTER TABLE model_calls ADD COLUMN peak_input_tokens INTEGER;
