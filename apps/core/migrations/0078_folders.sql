-- 专岗的资料文件夹，绝对路径；NULL 是默认的 workspace/bots/<名字>。
ALTER TABLE bots ADD COLUMN folder TEXT;
-- 这份清单的项目目录，绝对路径；NULL 是还没有没仓库的步骤开过工。
ALTER TABLE plans ADD COLUMN project_dir TEXT;
