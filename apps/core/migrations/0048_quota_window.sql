-- 额度窗口多长（分钟）：用量页画「这个周期走过多少」要它。各家不报时是 NULL。
ALTER TABLE quota_samples ADD COLUMN window_mins INTEGER;
