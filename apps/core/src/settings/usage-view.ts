// 设置 → 用量的那一页：按家、按时间、按四种词元摊开，订阅的按公开价估钱，再加上订阅额度和三条上限。
import type { UsageBreakdown, UsageFamily, UsageLimit, UsageQuotaGroup, UsageRangeId, UsageResponse, UsageRow, UsageSourceId, UsageSplit } from '@yuan/shared';
import { agentOf } from '../agent/brain/catalog.ts';
import { isCustom } from '../agent/brain/custom.ts';
import { monthCap, monthSpend } from '../metrics/month.ts';
import { priceParts, type PriceParts } from '../metrics/prices.ts';
import { latestQuotas } from '../metrics/quota-latest.ts';
import { brainOf, modelMatches } from '../workers/models.ts';
import { providerWorkers, workerNameOf, type Worker } from '../workers/registry.ts';
import { pickOn, workerPick } from '../workers/status.ts';
import type { SettingsDeps } from './http.ts';
import { getSetting } from './store.ts';

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const TICKET_DEFAULT_MAX = 5_000_000;
const DAY_DEFAULT_MAX = 50_000_000;
const MONTH_DEFAULT_MAX = 100;

export const RANGES: { id: UsageRangeId; label: string; days: number }[] = [
  { id: '24h', label: '24 小时', days: 1 }, { id: '7d', label: '7 天', days: 7 }, { id: '30d', label: '30 天', days: 30 }, { id: '90d', label: '90 天', days: 90 },
];
const SOURCES: { id: UsageSourceId; label: string }[] = [{ id: 'all', label: '全部' }, { id: 'yuan', label: '元' }, { id: 'workers', label: '工人' }];
const FAMILY_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', deepseek: 'DeepSeek', jev: 'Jev', other: '其他' };
const FIXED_TONES: Record<string, number> = { codex: 0, claude: 1 };
const ROLE_LABELS: Record<string, string> = {
  brain: '对话', consolidate: '整理记忆', skill_review: '审技能', delegate: '代答', intent: '判意图', compact: '压缩', repo_notes: '仓库经验',
  test_edits: '审测试', judge: '看交付', ack: '应声', recents: '浅记', taste: '口味', skill_candidates: '技能成长', improve: '改进提议', suggest: '推荐', pulse: '主动', notice: '系统回复', activity: '活动', past_words: '翻旧话',
};

type Deps = Pick<SettingsDeps, 'ledger' | 'live' | 'apiModels'>;
/** 一次模型调用或一张票。hour 是本地时区的 YYYY-MM-DDTHH。 */
type Row = { hour: string; source: 'yuan' | 'workers'; family: string; model: string | null; role: string; worker: string | null; turn: string | null; split: UsageSplit; tokens: number; price: PriceParts | null };

// 一页要把 90 天的每一行都换成本地小时；zonedTimestamp 每次新建格式器，这里建一个反复用。
function hourOf(timezone: string): (d: Date) => string {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  return (d) => {
    const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}`;
  };
}

const splitTokens = (s: UsageSplit) => s.input + s.cache_read + s.cache_write + s.output;
const price = (provider: string, model: string | null, s: UsageSplit, at: string) =>
  model === null ? null : priceParts(provider, model, { input: s.input, cacheRead: s.cache_read, cacheWrite: s.cache_write, output: s.output }, new Date(at));

// 工人表只有此刻开着的提供方；断开、停用了的那家按名字认回来，不然它以前的用量全掉进「其他」。
const workerOf = (deps: Deps, name: string): Worker | undefined =>
  deps.live.workers.workers[name] ?? providerWorkers([name === workerNameOf('claude') ? 'claude' : name], deps.apiModels().map(m => m.id), 'claude')[name];

// 工人用的哪家哪个型号。挑的（点名的、模型页那家现在的默认）和开工时报的（ran）对得上就用挑的名字，别名和全名才不拆成两行；
// 对不上是默认后来换过，以报的为准。自带工人走它那个 API 模型。
function ticketModel(deps: Deps, worker: string | null, first: string | null, mandate: string, ran: string | null): { family: string; model: string | null } {
  const w = worker === null ? undefined : workerOf(deps, worker);
  if (!w || worker === null) return { family: 'other', model: null };
  const f = first === null ? undefined : workerOf(deps, first);
  const named = pickOn(mandate, worker, f?.adapter === w.adapter && f.agent === w.agent && f.model === w.model) ?? {};
  if (w.adapter === 'yuan-agent') {
    const m = deps.apiModels().find(x => x.id === (named.model ?? w.model));
    return m ? { family: m.spec.provider, model: m.spec.model } : { family: 'other', model: null };
  }
  const picked = workerPick(deps.ledger, w, named).model;
  return { family: brainOf(w) ?? 'other', model: picked !== null && (ran === null || modelMatches(ran, picked)) ? picked : ran };
}

// 工人的用量记在票上，没有逐次时间；算在票最后更新的那一小时。
function collect(deps: Deps, since: string, hour: (d: Date) => string): Row[] {
  const calls = (deps.ledger.db.prepare(`SELECT turn_id, role, provider, model, input_tokens, cache_hit_tokens, cache_miss_tokens, output_tokens, at FROM model_calls WHERE at >= ?`).all(since) as
    { turn_id: string | null; role: string; provider: string; model: string; input_tokens: number; cache_hit_tokens: number; cache_miss_tokens: number; output_tokens: number; at: string }[])
    .map((r): Row => {
      // input_tokens = miss + hit + write（见 metrics/log.ts）。
      const split = { input: r.cache_miss_tokens, cache_read: r.cache_hit_tokens, cache_write: r.input_tokens - r.cache_miss_tokens - r.cache_hit_tokens, output: r.output_tokens };
      return { hour: hour(new Date(r.at)), source: 'yuan', family: r.provider, model: r.model, role: r.role, worker: null, turn: r.role === 'brain' ? r.turn_id : null, split, tokens: splitTokens(split), price: price(r.provider, r.model, split, r.at) };
    });
  const tickets = (deps.ledger.db.prepare(`SELECT t.usage, t.mandate, t.updated_at AS at,
      (SELECT a.worker FROM assignments a WHERE a.ticket_id = t.id ORDER BY a.rowid DESC LIMIT 1) AS worker,
      (SELECT a.worker FROM assignments a WHERE a.ticket_id = t.id ORDER BY a.rowid LIMIT 1) AS first,
      (SELECT json_extract(e.payload,'$.model') FROM assignments a JOIN worker_events e ON e.assignment_id = a.id
        WHERE a.ticket_id = t.id AND a.worker = (SELECT l.worker FROM assignments l WHERE l.ticket_id = t.id ORDER BY l.rowid DESC LIMIT 1)
          AND e.kind = 'init_verified' AND json_extract(e.payload,'$.model') NOT IN ('', 'default') ORDER BY a.rowid DESC, e.id DESC LIMIT 1) AS ran
    FROM tickets t WHERE t.usage IS NOT NULL AND t.updated_at >= ?`).all(since) as { usage: string; mandate: string; at: string; worker: string | null; first: string | null; ran: string | null }[])
    .map((r): Row => {
      const u = JSON.parse(r.usage) as UsageSplit;
      const split = { input: u.input, cache_read: u.cache_read, cache_write: u.cache_write, output: u.output };
      const { family, model } = ticketModel(deps, r.worker, r.first, r.mandate, r.ran);
      return { hour: hour(new Date(r.at)), source: 'workers', family, model, role: 'workers', worker: r.worker, turn: null, split, tokens: splitTokens(split), price: price(family, model, split, r.at) };
    });
  return [...calls, ...tickets];
}

const zero = (): UsageSplit => ({ input: 0, cache_read: 0, cache_write: 0, output: 0 });
const addSplit = (a: UsageSplit, b: UsageSplit) => { a.input += b.input; a.cache_read += b.cache_read; a.cache_write += b.cache_write; a.output += b.output; };

/** 一组行加起来：有单价的才进 usd，一行都没有单价时 usd 是 null。 */
function sum(rows: Row[]) {
  const s = { tokens: 0, usd: null as number | null, estimated: false, unpriced: 0, split: zero(), splitUsd: null as UsageSplit | null, saved: null as number | null,
    turns: new Set<string>(), tickets: 0, families: new Set<string>() };
  for (const r of rows) {
    s.tokens += r.tokens; addSplit(s.split, r.split); s.families.add(r.family);
    if (r.turn !== null) s.turns.add(r.turn);
    if (r.source === 'workers') s.tickets++;
    if (!r.price) { s.unpriced += r.tokens; continue; }
    const p = r.price.parts;
    s.usd = (s.usd ?? 0) + p.input + p.cache_read + p.cache_write + p.output;
    addSplit(s.splitUsd ??= zero(), p);
    s.saved = (s.saved ?? 0) + r.price.saved;
    s.estimated ||= r.price.estimated;
  }
  return s;
}

function groupBy<T>(rows: T[], key: (r: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) { const k = key(r); const list = m.get(k); if (list) list.push(r); else m.set(k, [r]); }
  return m;
}

// 尺子画到 1、2、5 乘十的几次方里第一个装得下 need 的数。正好等于时不再放大：「不设」是尺子末端之外单独的一格，上限顶到头不会和它混，量程也不会跟着上限来回变。
function niceAbove(base: number, need: number): number {
  if (need <= base) return base;
  for (let p = 1; ; p *= 10) for (const m of [1, 2, 5]) if (m * p >= need) return m * p;
}
function scale(base: number, cap: number | null, used: number): { max: number; step: number } {
  const max = niceAbove(base, Math.max(used, cap ?? 0));
  return { max, step: Math.round(max / 50) };
}
const ruler = (base: number, tokens: number | null, used: number): UsageLimit => ({ tokens, ...scale(base, tokens, used), used });

// Claude 的窗口名自己就说了多长，叫法跟它的命令行一致（seven_day_overage_included 它自己显示成「Fable limit」）；
// 别家（Codex 的 primary/secondary）看它报的分钟数；/usage 读来的「组/分钟数」后面带上组名（Antigravity 的 Gemini、Claude 和 GPT 两组各算各的）。
const CLAUDE_WINDOWS: Record<string, string> = { five_hour: '5 小时', seven_day: '每周', seven_day_overage_included: '每周 · Fable', seven_day_opus: '每周 · Opus', seven_day_sonnet: '每周 · Sonnet', overage: '额外用量' };
function quotaLabel(window: string, mins: number | null): string {
  const known = CLAUDE_WINDOWS[window];
  if (known) return known;
  if (mins === null) return window;
  const base = mins === 300 ? '5 小时' : mins === 10080 ? '每周' : mins % 1440 === 0 ? `${mins / 1440} 天` : mins % 60 === 0 ? `${mins / 60} 小时` : `${mins} 分钟`;
  const group = groupLabel(window);
  return group ? `${base} · ${group}` : base;
}
export const quotaGroup = (window: string) => window.includes('/') ? window.slice(0, window.lastIndexOf('/')) : '';
export const groupLabel = (window: string) => quotaGroup(window).replace(/\s+models?$/i, '');
/** 每家每个窗口还在周期里的最新读数。 */
export const quotaSamples = (deps: Deps, now: Date) => latestQuotas(deps.ledger, (name) => { const w = workerOf(deps, name); return w && brainOf(w); }, now);
export const familyName = (family: string) => FAMILY_LABELS[family] ?? agentOf(family)?.label ?? family;

const dayLabel = (day: string) => `${Number(day.slice(5, 7))}月${Number(day.slice(8, 10))}日`;

export function usageView(deps: Deps, opts: { range: UsageRangeId; source: UsageSourceId }, now = new Date()): UsageResponse {
  const apiLabels = new Map<string, string>(deps.apiModels().filter(m => isCustom(m.id)).map(m => [m.id, m.label]));
  const familyLabel = (family: string) => apiLabels.get(family) ?? familyName(family);
  const timezone = deps.live.config.timezone;
  const hour = hourOf(timezone);
  const hourly = opts.range === '24h';
  const days = RANGES.find((r) => r.id === opts.range)?.days ?? 7;
  const buckets = hourly ? Array.from({ length: 24 }, (_, i) => hour(new Date(now.getTime() - (23 - i) * HOUR_MS)))
    : Array.from({ length: days }, (_, i) => hour(new Date(now.getTime() - (days - 1 - i) * DAY_MS)).slice(0, 10));
  const bucketOf = (r: Row) => hourly ? r.hour : r.hour.slice(0, 10);
  const today = hour(now).slice(0, 10);

  const all = collect(deps, new Date(now.getTime() - 90 * DAY_MS).toISOString(), hour);
  const inRange = new Set(buckets);
  const rows = all.filter((r) => inRange.has(bucketOf(r)) && (opts.source === 'all' || r.source === opts.source));
  const both = all.some((r) => r.source === 'yuan') && all.some((r) => r.source === 'workers');

  const samples = quotaSamples(deps, now);
  // Claude 固定暖色、Codex 固定蓝紫；别家按 90 天里出现过的（含只有额度读数的）排字母序接着取，筛选和时间段怎么换都不变。
  const rest = [...new Set([...all.map((r) => r.family), ...samples.map((s) => s.family)])].filter((f) => FIXED_TONES[f] === undefined).sort();
  const tone = (family: string) => FIXED_TONES[family] ?? rest.indexOf(family) + 2;
  const quotas: UsageQuotaGroup[] = [...groupBy(samples, (s) => s.family)].map(([family, list]) => ({
    id: family, label: familyLabel(family), tone: tone(family),
    quotas: list.sort((a, b) => quotaGroup(a.window).localeCompare(quotaGroup(b.window)) || (a.window_mins ?? Infinity) - (b.window_mins ?? Infinity)).map((s) => ({
      window: s.window, label: quotaLabel(s.window, s.window_mins), left_pct: Math.min(100, Math.max(0, 100 - s.used_pct)),
      ...(s.window_mins !== null && s.resets_at !== null && { elapsed: Math.min(1, Math.max(0, 1 - (Date.parse(s.resets_at) - now.getTime()) / (s.window_mins * 60000))) }),
      resets_at: s.resets_at, read_at: s.at,
    })),
  })).sort((a, b) => a.id < b.id ? -1 : 1);

  const total = sum(rows);
  const families: UsageFamily[] = [...groupBy(rows, (r) => r.family)].map(([id, list]) => {
    const s = sum(list); const per = groupBy(list, bucketOf);
    return { id, label: familyLabel(id), tone: tone(id), tokens: s.tokens, usd: s.usd, turns: s.turns.size, tickets: s.tickets,
      points: buckets.map((b) => { const p = sum(per.get(b) ?? []); return { tokens: p.tokens, usd: p.usd ?? 0 }; }) };
  }).sort((a, b) => b.tokens - a.tokens);

  // 一行只属于一家时带那家的颜色；「每天」那页不上色，新的在前。
  const table = (list: Row[], key: (r: Row) => string, label: (key: string) => string, byDay = false): UsageRow[] =>
    [...groupBy(list, key)].map(([k, g]) => {
      const s = sum(g); const only = s.families.size === 1 && !byDay ? [...s.families][0] : undefined;
      return { key: k, label: label(k), ...(only !== undefined && { tone: tone(only) }), tokens: s.tokens, usd: s.usd };
    }).sort((a, b) => byDay ? b.key.localeCompare(a.key) : b.tokens - a.tokens);
  // 不知道型号的不管哪家都并成一行。
  const modelKey = (r: Row) => r.model === null ? 'unknown' : `${r.family}/${r.model}`;
  const modelName = new Map(rows.map((r) => [modelKey(r), r.model ?? '未知型号']));
  const breakdown: UsageBreakdown[] = [
    { id: 'model', label: '模型', rows: table(rows, modelKey, (k) => modelName.get(k) ?? k) },
    { id: 'worker', label: '工人', rows: table(rows.filter((r) => r.source === 'workers'), (r) => r.worker ?? '未知', (k) => apiLabels.get(k) ?? k) },
    { id: 'role', label: '用途', rows: table(rows, (r) => r.role, (k) => k === 'workers' ? '工人' : ROLE_LABELS[k] ?? k) },
    ...(hourly ? [] : [{ id: 'day', label: '每天', rows: table(rows, bucketOf, dayLabel, true) }]),
  ].filter((b) => b.rows.length > 0);

  const biggest = (deps.ledger.db.prepare('SELECT usage FROM tickets WHERE usage IS NOT NULL AND updated_at >= ?').all(new Date(now.getTime() - 8 * DAY_MS).toISOString()) as { usage: string }[])
    .reduce((m, r) => Math.max(m, (JSON.parse(r.usage) as { total: number }).total), 0);
  const cap = monthCap(deps.ledger); const spent = monthSpend(deps.ledger, deps.live.config, now);
  return {
    range: opts.range, ranges: RANGES.map(({ id, label }) => ({ id, label })),
    source: opts.source, sources: both ? SOURCES : [],
    buckets,
    total: { tokens: total.tokens, usd: total.usd, estimated: total.estimated, unpriced_tokens: total.unpriced, turns: total.turns.size, tickets: total.tickets },
    families,
    split: { tokens: total.split, usd: total.splitUsd, saved_usd: total.saved },
    breakdown,
    limits: {
      ticket: ruler(TICKET_DEFAULT_MAX, deps.live.watchdog.budget.tokens, biggest),
      day: ruler(DAY_DEFAULT_MAX, getSetting(deps.ledger, 'budget')?.day_tokens ?? null, all.filter((r) => r.hour.slice(0, 10) === today).reduce((s, r) => s + r.tokens, 0)),
      month: { usd: cap, ...scale(MONTH_DEFAULT_MAX, cap, spent.usd), used: spent.usd, unpriced_tokens: spent.unpriced },
    },
    quotas,
  };
}
