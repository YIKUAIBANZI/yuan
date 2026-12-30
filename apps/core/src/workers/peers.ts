// 工人停了（额度用完、没登录、没装）由谁顶上：找别家水平相近的型号。
import type { Ticket } from '@yuan/shared';
import { brainOf } from './models.ts';
import type { Worker, WorkersRegistry } from './registry.ts';
import { blockedWorkers, firstWorkerOf, namedOn, outOfMoney, workerPick, workerStatus, type ModelPick, type WorkerContext } from './status.ts';

// 写死是因为这是主人定的（q741）：哪些型号算水平相近是他的判断，不从价格或跑分推。组内先后就是顶上的先后；不在组里的型号没有同档。
// 每个系列只认自家：Antigravity 的型号表里也有 Claude Opus，不限的话 Opus 停了会换成它那份，轮不到 Astra。
const GEMINI = ['antigravity-acp', 'antigravity', 'gemini']; // 模型页装的那份 Antigravity 叫 antigravity-acp。
const LEVELS: [word: string, home: string[]][][] = [
  [['opus', ['claude']], ['fable', ['claude']], ['astra', ['codex']], ['neon', GEMINI]],
  [['sonnet', ['claude']], ['helium', GEMINI], ['sol', ['codex']]],
];
// 按整词认，sol 不会认到 console 里去。
const words = (text: string) => new Set(text.toLowerCase().split(/[^a-z0-9]+/));

export type Peer = ModelPick & { worker: string };
type OnTicket = Pick<Ticket, 'id' | 'mandate'>;

/** 工人用的是哪个型号：给了票就先看它在这张票上实际跑的；跟账号默认的看它最近一次开工报的。不知道是 null；主人自己加的 API 模型不分档，也是 null。 */
export function usedModel(ctx: WorkerContext, workers: WorkersRegistry, name: string, ticket?: OnTicket): string | null {
  const w = workers.workers[name];
  if (w?.adapter === 'yuan-agent') return null;
  const ran = (ticketId: string | null) => (ctx.ledger.db.prepare(`SELECT json_extract(e.payload,'$.model') AS model FROM worker_events e JOIN assignments a ON a.id=e.assignment_id
    WHERE a.worker=? AND e.kind='init_verified' AND (? IS NULL OR a.ticket_id=?) ORDER BY e.id DESC LIMIT 1`).get(name, ticketId, ticketId) as { model: string | null } | undefined)?.model;
  return (ticket && (ran(ticket.id) ?? namedOn(ctx.ledger, ticket, name)?.model)) ?? (w && workerPick(ctx.ledger, w).model) ?? ran(null) ?? null;
}

/** 能用上的在前几个型号里挑：ok 说这个工人用这个型号此刻行不行。 */
function sameLevel(ctx: WorkerContext, candidates: [string, Worker][], text: string, ok: (p: Peer, w: Worker) => boolean = () => true): Peer[] {
  const was = words(text); const level = LEVELS.find((l) => l.some(([word]) => was.has(word))) ?? [];
  const found = level.flatMap(([word, home]) => candidates.flatMap(([worker, w]): Peer[] => {
    if (!home.includes(brainOf(w) as string)) return [];
    const list = ctx.catalogs?.peek(worker) ?? []; const own = workerPick(ctx.ledger, w);
    const hit = list.find((m) => words(`${m.id} ${m.label}`).has(word));
    // 模型页给这家挑的就是同档：用它，连主人挑的档位一起。
    const peer: Peer | undefined = own.model !== null && words(labelled(list, own.model)).has(word) ? { worker, model: own.model, ...own.effort !== null && { effort: own.effort } }
      : hit && { worker, model: hit.id };
    return peer && ok(peer, w) ? [peer] : [];
  }));
  return found.filter((p, i) => found.findIndex((q) => q.worker === p.worker) === i);
}
const labelled = (list: { id: string; label: string }[], id: string) => `${id} ${list.find((m) => m.id === id)?.label ?? ''}`;

/** 能顶上 from 的别家工人，先后就是顶上的先后。按量付费的子 agent 花真钱，不自动顶。 */
export function peersOf(ctx: WorkerContext, workers: WorkersRegistry, from: string, now: Date, model = usedModel(ctx, workers, from)): Peer[] {
  if (model === null) return [];
  const w = workers.workers[from];
  const others = Object.entries(workers.workers).filter(([name, o]) => name !== from && o.adapter !== 'yuan-agent' && (!w || brainOf(o) !== brainOf(w)) && !outOfMoney(ctx.ledger, name));
  // 额度按顶上去用的那个型号看，不看它平时用的。
  return sameLevel(ctx, others, labelled(ctx.catalogs?.peek(from) ?? [], model), (p, o) => workerStatus(ctx, p.worker, o, now, blockedWorkers(ctx.ledger, { [p.worker]: o }, now, p.model)).ok);
}

/** 这张票换给 to 时用哪个型号：那家有和现在水平相近的就用它。换回头一个接活的、同一家、子 agent 都不另挑，照它们自己的来。 */
export function switchModel(ctx: WorkerContext, workers: WorkersRegistry, ticket: OnTicket, was: string, to: string): ModelPick | undefined {
  const w = workers.workers[to]; const from = workers.workers[was];
  if (!w || w.adapter === 'yuan-agent' || to === firstWorkerOf(ctx.ledger, ticket.id) || (from && brainOf(from) === brainOf(w))) return undefined;
  const model = usedModel(ctx, workers, was, ticket);
  const peer = model === null ? undefined : sameLevel(ctx, [[to, w]], labelled(ctx.catalogs?.peek(was) ?? [], model))[0];
  return peer && { model: peer.model, ...peer.effort !== undefined && { effort: peer.effort } };
}
