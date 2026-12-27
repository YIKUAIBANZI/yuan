// GET /api/health（SPEC §5.8）：数据库可写、分发器心跳、最近一次模型调用结果、在跑的工人数。
export type LastModelCall = {
  at: string; provider: string; model: string; ok: boolean; stop_reason: string; error_status?: number | null;
};
export type HealthResponse = {
  healthy: boolean;
  db_writable: boolean;
  heartbeat: { at: string | null; age_ms: number | null; ok: boolean };
  // 本次启动后还没有调用过模型时为 null。
  last_model_call: LastModelCall | null;
  running_workers: number;
};
