-- M5 步 2：审批批准后由 core 执行；executed_at 只在执行器成功后写，exec_result 先占位再落结果。
ALTER TABLE approvals ADD COLUMN executed_at TEXT;
ALTER TABLE approvals ADD COLUMN exec_result TEXT;
ALTER TABLE approvals ADD COLUMN approved_session TEXT;
