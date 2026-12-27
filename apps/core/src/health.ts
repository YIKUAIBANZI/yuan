import { accessSync, constants, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import type { HealthResponse, LastModelCall } from '@yuan/shared';
import type { Ledger } from './ledger/db.ts';

export const HEARTBEAT_STALE_MS = 120000;
// 真写一次再回滚：只读挂载、query_only、文件权限被改都会在这里失败。
// accessSync 补上"连接已打开、但文件权限后来被改成只读"的情况（这时已打开的连接还能写）。
export function dbWritable(ledger: Ledger, dataDir: string): boolean {
  try {
    accessSync(dataDir, constants.W_OK);
    accessSync(join(dataDir, 'ledger.db'), constants.W_OK);
    ledger.db.exec('SAVEPOINT yuan_health');
    try { ledger.db.exec('CREATE TABLE yuan_health_probe(x)'); }
    finally { ledger.db.exec('ROLLBACK TO yuan_health'); ledger.db.exec('RELEASE yuan_health'); }
    return true;
  } catch { return false; }
}
export function readHeartbeat(dataDir: string, pid: number, now: number): HealthResponse['heartbeat'] {
  try {
    const beat = JSON.parse(readFileSync(join(dataDir, 'run/heartbeat'), 'utf8')) as { at?: unknown; pid?: unknown };
    if (typeof beat.at !== 'string' || beat.pid !== pid) return { at: null, age_ms: null, ok: false };
    const at = Date.parse(beat.at);
    if (!Number.isFinite(at) || at > now) return { at: beat.at, age_ms: null, ok: false };
    return { at: beat.at, age_ms: now - at, ok: now - at <= HEARTBEAT_STALE_MS };
  } catch { return { at: null, age_ms: null, ok: false }; }
}
export type HealthDeps = { dataDir: string; ledger: Ledger; lastModelCall: () => LastModelCall | undefined; runningWorkers: () => number; now?: () => number };
export function healthReport({ dataDir, ledger, lastModelCall, runningWorkers, now = Date.now }: HealthDeps): HealthResponse {
  const db_writable = dbWritable(ledger, dataDir);
  const heartbeat = readHeartbeat(dataDir, process.pid, now());
  // 模型连不上不算 core 不健康（F16：断网时消息照样落盘），只如实报告最近一次结果。
  return { healthy: db_writable && heartbeat.ok, db_writable, heartbeat, last_model_call: lastModelCall() ?? null, running_workers: runningWorkers() };
}
// 挂在 mountBoard 之后：/api/* 的配对检查已在前面，未配对返回 401（ADR-032）。
export function mountHealth(app: Hono, report: () => HealthResponse): void {
  app.get('/api/health', (c) => {
    const result = report();
    return c.json(result, result.healthy ? 200 : 503);
  });
}
