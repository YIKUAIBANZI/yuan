// 设置 → 用量的那一页：日历、选中那段的各家各型号、订阅额度和三条上限。订阅的按公开价估钱。
import type { UsageCalendar, UsageFamily, UsageLimit, UsageModel, UsagePoint, UsageQuotaGroup, UsageRangeId, UsageResponse, UsageRow, UsageSplit } from '@yuan/shared';
import { agentOf } from '../agent/brain/catalog.ts';
import { isCustom } from '../agent/brain/custom.ts';
import { monthCap, monthSpend } from '../metrics/month.ts';
import { latestQuotas } from '../metrics/quota-latest.ts';
import { brainOf } from '../workers/models.ts';
import { getSetting } from './store.ts';
import { collect, workerOf, type Deps, type Row } from './usage-rows.ts';
import { hourOf } from './usage-tickets.ts';

const DAY_MS = 86400000;
const TICKET_DEFAULT_MAX = 5_000_000;
const DAY_DEFAULT_MAX = 50_000_000;
const MONTH_DEFAULT_MAX = 100;

const RANGES: { id: UsageRangeId; label: string; days: number }[] = [{ id: '7d', label: '7 天', days: 7 }, { id: '30d', label: '30 天', days: 30 }, { id: '90d', label: '90 天', days: 90 }];
const YEAR: { id: UsageRangeId; label: string } = { id: '1y', label: '1 年' };
const FAMILY_LABELS: Record<string, string> = { claude: 'Claude', codex: 'Codex', deepseek: 'DeepSeek', jev: 'Jev', other: '其他' };
// Antigravity 自带目录里和登记处装的编号不一样，是同一家。
const FIXED_TONES: Record<string, number> = { codex: 0, claude: 1, antigravity: 2, 'antigravity-acp': 2, deepseek: 3, opencode: 4 };
/** 颜色号按这么多天里出现过的家来排。 */
const TONE_DAYS = 90;
const ROLE_LABELS: Record<string, string> = {
  brain: '对话', workers: '工人', consolidate: '整理记忆', skill_review: '审技能', delegate: '代答', intent: '判意图', compact: '压缩', repo_notes: '仓库经验',
  test_edits: '审测试', judge: '看交付', ack: '应声', recents: '浅记', taste: '口味', skill_candidates: '技能成长', improve: '改进提议', suggest: '推荐', pulse: '主动', notice: '系统回复', activity: '活动', past_words: '翻旧话',
};

const zero = (): UsageSplit => ({ input: 0, cache_read: 0, cache_write: 0, output: 0 });
const addSplit = (a: UsageSplit, b: UsageSplit) => { a.input += b.input; a.cache_read += b.cache_read; a.cache_write += b.cache_write; a.output += b.output; };

/** 一组行加起来：有单价的才进 usd，一行都没有单价时 usd 是 null。 */
function sum(rows: Row[]) {
  const s = { tokens: 0, usd: null as number | null, estimated: false, unpriced: 0, split: zero(), splitUsd: null as UsageSplit | null, turns: new Set<string>(), tickets: new Set<string>() };
  for (const r of rows) {
    s.tokens += r.tokens; addSplit(s.split, r.split);
    if (r.turn !== null) s.turns.add(r.turn);
    if (r.ticket !== null) s.tickets.add(r.ticket);
    if (!r.price) { s.unpriced += r.tokens; continue; }
    s.usd = (s.usd ?? 0) + r.price.usd;
    addSplit(s.splitUsd ??= zero(), r.price.parts);
    s.estimated ||= r.price.estimated;
  }
  return s;
}

/** 摊到 slots 的每一格里，和 slots 一一对应；落在外面的不算。 */
function spread<K>(rows: Row[], slots: K[], slotOf: (r: Row) => K): UsagePoint[] {
  const points = new Map(slots.map((k) => [k, { tokens: 0, usd: 0 }]));
  for (const r of rows) { const p = points.get(slotOf(r)); if (p) { p.tokens += r.tokens; p.usd += r.price?.usd ?? 0; } }
  return [...points.values()];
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
/** 是 5 小时的还是每周的；别的窗口没有。早先记的 Claude 读数没带分钟数，先按名字认；seven_day_opus 这类只管一个型号，不算。 */
export function quotaSlot(window: string, mins: number | null): 'short' | 'week' | undefined {
  if (window === 'five_hour') return 'short';
  if (window === 'seven_day') return 'week';
  if (window.startsWith('seven_day_')) return undefined;
  return mins === 300 ? 'short' : mins === 10080 ? 'week' : undefined;
}
/** 每家每个窗口还在周期里的最新读数。 */
export const quotaSamples = (deps: Deps, now: Date) => latestQuotas(deps.ledger, (name) => { const w = workerOf(deps, name); return w && brainOf(w); }, now);
export const familyName = (family: string) => FAMILY_LABELS[family] ?? agentOf(family)?.label ?? family;
/** 主人自己加的模型用他起的名字。 */
function familyLabels(deps: Deps): (family: string) => string {
  const own = new Map<string, string>(deps.apiModels().filter(m => isCustom(m.id)).map(m => [m.id, m.label]));
  return (family) => own.get(family) ?? familyName(family);
}
/** 每家的颜色号。常见几家固定；别家按 recent（TONE_DAYS 天里出现过的，含只有额度读数的）排字母序往后接。更早的按最后一次用的日子从近到远接在后面：时间段拉长只会在末尾添新的，已有的号不动。 */
function tonesOf(rows: Row[], quotaFamilies: string[], from: string): (family: string) => number {
  const last = new Map<string, string>();
  for (const r of rows) if (r.day > (last.get(r.family) ?? '')) last.set(r.family, r.day);
  const recent = [...quotaFamilies, ...[...last].filter(([, day]) => day >= from).map(([f]) => f)].sort();
  const older = [...last].filter(([, day]) => day < from).sort(([a, x], [b, y]) => y.localeCompare(x) || a.localeCompare(b)).map(([f]) => f);
  const order = [...new Set([...recent, ...older])].filter((f) => FIXED_TONES[f] === undefined);
  return (family) => FIXED_TONES[family] ?? order.indexOf(family) + 5;
}

/** 日历日加减按日期本身算：夏令时那天不是 24 小时，不能从此刻减毫秒。 */
const daysBefore = (day: string, n: number) => new Date(Date.parse(day) - n * DAY_MS).toISOString().slice(0, 10);
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const byTokens = (a: { tokens: number }, b: { tokens: number }) => b.tokens - a.tokens;

export function usageView(deps: Deps, opts: { range: UsageRangeId; day?: string | undefined }, now = new Date()): UsageResponse {
  const { range, day } = opts;
  const familyLabel = familyLabels(deps);
  const hour = hourOf(deps.live.config.timezone);
  const today = hour(now).slice(0, 10);
  // 整周在前，最后一周从周一到今天。
  const weekdays = (new Date(today).getUTCDay() + 6) % 7 + 1;
  const length = ((range === '1y' ? 53 : 14) - 1) * 7 + weekdays;
  const days = Array.from({ length }, (_, i) => daysBefore(today, length - 1 - i));
  const start = daysBefore(today, length - 1);

  // 选的那天可以在日历之前。
  const { rows: all, since } = collect(deps, day !== undefined && day < start ? day : start, hour);
  const from = daysBefore(today, (RANGES.find((r) => r.id === range)?.days ?? length) - 1);
  const rows = all.filter((r) => day === undefined ? r.day >= from : r.day === day);

  const samples = quotaSamples(deps, now);
  const tone = tonesOf(all, samples.map((r) => r.family), daysBefore(today, TONE_DAYS - 1));
  const quotas: UsageQuotaGroup[] = [...groupBy(samples, (s) => s.family)].map(([family, list]) => ({
    id: family, label: familyLabel(family), tone: tone(family),
    quotas: list.sort((a, b) => quotaGroup(a.window).localeCompare(quotaGroup(b.window)) || (a.window_mins ?? Infinity) - (b.window_mins ?? Infinity)).map((s) => { const slot = quotaSlot(s.window, s.window_mins); return {
      window: s.window, label: quotaLabel(s.window, s.window_mins), ...(slot && { slot }), left_pct: Math.min(100, Math.max(0, 100 - s.used_pct)),
      ...(s.window_mins !== null && s.resets_at !== null && { elapsed: Math.min(1, Math.max(0, 1 - (Date.parse(s.resets_at) - now.getTime()) / (s.window_mins * 60000))) }),
      resets_at: s.resets_at, read_at: s.at,
    }; }),
  })).sort((a, b) => a.id < b.id ? -1 : 1);

  const total = sum(rows);
  const families: UsageFamily[] = [...groupBy(rows, (r) => r.family)].map(([id, list]) => {
    const s = sum(list);
    return { id, label: familyLabel(id), tone: tone(id), tokens: s.tokens, usd: s.usd, turns: s.turns.size, tickets: s.tickets.size, ...(day !== undefined && { hours: spread(list, HOURS, (r) => r.hour) }) };
  }).sort(byTokens);
  const models: UsageModel[] = [...groupBy(rows, (r) => r.family)].flatMap(([family, own]) => [...groupBy(own, (r) => r.model ?? '未知型号')].map(([label, list]) => {
    const { tokens, usd } = sum(list);
    return { key: `${family}/${label}`, label, family, tokens, usd };
  })).sort(byTokens);
  const roles: UsageRow[] = [...groupBy(rows, (r) => r.role)].map(([key, list]) => {
    const { tokens, usd } = sum(list);
    return { key, label: ROLE_LABELS[key] ?? key, tokens, usd };
  }).sort(byTokens);
  const calendar: UsageCalendar = {
    days, since,
    families: [...groupBy(all.filter((r) => r.day >= start && r.tokens > 0), (r) => r.family)]
      .map(([id, list]) => ({ id, tokens: list.reduce((n, r) => n + r.tokens, 0), points: spread(list, days, (r) => r.day) }))
      .sort(byTokens).map(({ id, points }) => ({ id, label: familyLabel(id), tone: tone(id), points })),
  };

  const biggest = (deps.ledger.db.prepare('SELECT usage FROM tickets WHERE usage IS NOT NULL AND updated_at >= ?').all(new Date(now.getTime() - 8 * DAY_MS).toISOString()) as { usage: string }[])
    .reduce((m, r) => Math.max(m, (JSON.parse(r.usage) as { total: number }).total), 0);
  const cap = monthCap(deps.ledger); const spent = monthSpend(deps.ledger, deps.live.config, now);
  return {
    range, ranges: [...RANGES.map(({ id, label }) => ({ id, label })), ...(since !== null && since <= daysBefore(today, 90) ? [YEAR] : [])],
    ...(day !== undefined && { day }),
    total: { tokens: total.tokens, usd: total.usd, estimated: total.estimated, unpriced_tokens: total.unpriced, turns: total.turns.size, tickets: total.tickets.size },
    families,
    split: { tokens: total.split, usd: total.splitUsd },
    models, roles, calendar,
    limits: {
      ticket: ruler(TICKET_DEFAULT_MAX, deps.live.watchdog.budget.tokens, biggest),
      day: ruler(DAY_DEFAULT_MAX, getSetting(deps.ledger, 'budget')?.day_tokens ?? null, all.filter((r) => r.day === today).reduce((s, r) => s + r.tokens, 0)),
      month: { usd: cap, ...scale(MONTH_DEFAULT_MAX, cap, spent.usd), used: spent.usd, unpriced_tokens: spent.unpriced },
    },
    quotas,
  };
}
