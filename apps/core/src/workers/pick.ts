import type { WorkersRegistry } from './registry.ts';
import { blockedWorkers, workerStatus, type WorkerContext } from './status.ts';

// 元没点名时用：模型页先后次序里第一个能派的；都派不了就第一个，让额度卡或开工失败出来给主人看。
export function pickWorker(ctx: WorkerContext, workers: WorkersRegistry, now: Date): string {
  const all = Object.entries(workers.workers); const blocked = blockedWorkers(ctx.ledger, workers.workers, now);
  const picked = (all.find(([n, w]) => workerStatus(ctx, n, w, now, blocked).ok) ?? all[0])?.[0];
  if (picked === undefined) throw new Error('模型页没有开着的提供方');
  return picked;
}
