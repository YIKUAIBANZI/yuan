// 用量页的底账：每次模型调用、每张票的每次上报各一行，认好是哪家哪个型号、本地时区哪天几点、按公开价多少钱。
import type { UsageSplit } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { priceParts } from '../metrics/prices.ts';
import { brainOf, modelMatches } from '../workers/models.ts';
import { providerWorkers, workerNameOf, type Worker } from '../workers/registry.ts';
import { pickOn, workerPick } from '../workers/status.ts';
import type { SettingsDeps } from './http.ts';
import { splitTokens, ticketParts } from './usage-tickets.ts';

export type Deps = Pick<SettingsDeps, 'ledger' | 'live' | 'apiModels'>;
/** day 是本地时区的 YYYY-MM-DD，hour 是 0–23。没有单价的 price 是 null。 */
export type Row = { day: string; hour: number; family: string; model: string | null; role: string; turn: string | null; ticket: string | null; split: UsageSplit; tokens: number; price: { parts: UsageSplit; usd: number; estimated: boolean } | null };

function price(provider: string, model: string | null, s: UsageSplit, at: Date): Row['price'] {
  const p = model === null ? null : priceParts(provider, model, { input: s.input, cacheRead: s.cache_read, cacheWrite: s.cache_write, output: s.output }, at);
  return p && { ...p, usd: p.parts.input + p.parts.cache_read + p.parts.cache_write + p.parts.output };
}

// 工人表只有此刻开着的提供方；断开、停用了的那家按名字认回来，不然它以前的用量全掉进「其他」。
export const workerOf = (deps: Deps, name: string): Worker | undefined =>
  deps.live.workers.workers[name] ?? providerWorkers([name === workerNameOf('claude') ? 'claude' : name], deps.apiModels().map(m => m.id), 'claude')[name];

/** 一页里同一个工人只认一次：live.workers 每次都现拼，票多了很慢。 */
function workerFinder(deps: Deps): (name: string) => Worker | undefined {
  const known = new Map<string, Worker | undefined>();
  return (name) => { if (!known.has(name)) known.set(name, workerOf(deps, name)); return known.get(name); };
}

type TicketRow = { id: string; mandate: string; worker: string | null; first: string | null };
/** 这几张票最后和最先接活的工人。 */
const ticketsOf = (ledger: Ledger, ids: string[]) => ledger.db.prepare(`SELECT t.id, t.mandate,
    (SELECT a.worker FROM assignments a WHERE a.ticket_id = t.id ORDER BY a.rowid DESC LIMIT 1) AS worker,
    (SELECT a.worker FROM assignments a WHERE a.ticket_id = t.id ORDER BY a.rowid LIMIT 1) AS first
  FROM tickets t WHERE t.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as TicketRow[];

/** 一张票算哪家的、哪个型号。自带工人走它那个 API 模型，型号也就定了；命令行工人的型号看挑的和实际跑的。 */
function ticketModel(deps: Deps, find: (name: string) => Worker | undefined, t: TicketRow): { family: string; model: string | null } {
  const w = t.worker === null ? undefined : find(t.worker);
  if (!w || t.worker === null) return { family: 'other', model: null };
  const f = t.first === null ? undefined : find(t.first);
  const named = pickOn(t.mandate, t.worker, f?.adapter === w.adapter && f.agent === w.agent && f.model === w.model) ?? {};
  if (w.adapter === 'yuan-agent') {
    const m = deps.apiModels().find(x => x.id === (named.model ?? w.model));
    return m ? { family: m.spec.provider, model: m.spec.model } : { family: 'other', model: null };
  }
  const ran = (deps.ledger.db.prepare(`SELECT json_extract(e.payload,'$.model') FROM assignments a JOIN worker_events e ON e.assignment_id = a.id
    WHERE a.ticket_id = ? AND a.worker = ? AND e.kind = 'init_verified' AND json_extract(e.payload,'$.model') NOT IN ('', 'default') ORDER BY a.rowid DESC, e.id DESC LIMIT 1`).pluck().get(t.id, t.worker) ?? null) as string | null;
  const picked = workerPick(deps.ledger, w, named).model;
  // 挑的（点名的、模型页那家现在的默认）和开工时报的（ran）对得上就用挑的名字，别名和全名才不拆成两行；
  // 对不上是默认后来换过，以报的为准。
  return { family: brainOf(w) ?? 'other', model: picked !== null && (ran === null || modelMatches(ran, picked)) ? picked : ran };
}

/** 本地日期 from 那天起的每一行，和整本账里最早有记录的那天（没有是 null）。hour 是 hourOf(时区)。 */
export function collect(deps: Deps, from: string, hour: (d: Date) => string): { rows: Row[]; since: string | null } {
  const { ledger } = deps;
  const rows: Row[] = [];
  const add = (iso: string, r: Omit<Row, 'day' | 'hour' | 'tokens' | 'price'>) => {
    const at = new Date(iso); const local = hour(at); const day = local.slice(0, 10);
    if (day >= from) rows.push({ ...r, day, hour: Number(local.slice(11)), tokens: splitTokens(r.split), price: price(r.family, r.model, r.split, at) });
  };
  // 本地日期和 UTC 日期最多差一天，多取一天再按本地的裁。
  const since = new Date(Date.parse(from) - 86400000).toISOString();
  for (const r of ledger.db.prepare('SELECT turn_id, role, provider, model, input_tokens, cache_hit_tokens, cache_miss_tokens, output_tokens, at FROM model_calls WHERE at >= ?').iterate(since) as
    Iterable<{ turn_id: string | null; role: string; provider: string; model: string; input_tokens: number; cache_hit_tokens: number; cache_miss_tokens: number; output_tokens: number; at: string }>) {
    // input_tokens = miss + hit + write（见 metrics/calls.ts）。
    add(r.at, { family: r.provider, model: r.model, role: r.role, turn: r.role === 'brain' ? r.turn_id : null, ticket: null,
      split: { input: r.cache_miss_tokens, cache_read: r.cache_hit_tokens, cache_write: r.input_tokens - r.cache_miss_tokens - r.cache_hit_tokens, output: r.output_tokens } });
  }
  // 票要整本看：最早那天得从拆好的上报里找。
  const parts = ticketParts(ledger, '');
  const find = workerFinder(deps);
  const recent = [...parts].filter(([, list]) => list.some((p) => p.at >= since)).map(([id]) => id);
  for (const t of ticketsOf(ledger, recent)) {
    const { family, model } = ticketModel(deps, find, t);
    for (const { at, split } of parts.get(t.id) ?? []) add(at, { family, model, role: 'workers', turn: null, ticket: t.id, split });
  }
  let first = ledger.db.prepare('SELECT MIN(at) FROM model_calls').pluck().get() as string | null;
  for (const list of parts.values()) for (const p of list) if (first === null || p.at < first) first = p.at;
  return { rows, since: first && hour(new Date(first)).slice(0, 10) };
}
