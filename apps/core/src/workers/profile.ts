import type { WorkerProfile } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';

// 工具档已不能在界面上改；以前设过 native 的照旧按它开工。
export const workerProfile = (ledger: Ledger, worker: string): WorkerProfile =>
  (ledger.db.prepare('SELECT profile FROM worker_profiles WHERE worker = ?').get(worker) as { profile: WorkerProfile } | undefined)?.profile ?? 'blank';
