import { peersOf, type Peer } from './peers.ts';
import type { WorkersRegistry } from './registry.ts';
import { blockedWorkers, outOfMoney, workerStatus, type WorkerContext } from './status.ts';

// 元没点名时用：专岗定的那个（preferred），没定就是模型页排第一的。它停了先找别家水平相近的顶上；
// 找不到，专岗定的照旧用它，否则取下一个能派的。都派不了就第一个，让额度卡或开工失败出来给主人看。
export function pickWorker(ctx: WorkerContext, workers: WorkersRegistry, now: Date, preferred?: string): Pick<Peer, 'worker'> & Partial<Peer> {
  const all = Object.entries(workers.workers); const blocked = blockedWorkers(ctx.ledger, workers.workers, now);
  const free = all.filter(([n, w]) => workerStatus(ctx, n, w, now, blocked).ok).map(([n]) => n);
  const first = preferred ?? all[0]?.[0];
  if (first === undefined) throw new Error('模型页没有开着的提供方');
  if (free.includes(first)) return { worker: first };
  return peersOf(ctx, workers, first, now)[0] ?? { worker: preferred ?? free.find((n) => !outOfMoney(ctx.ledger, n)) ?? first };
}
