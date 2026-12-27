import type { WorkerQuota } from '@yuan/shared';

// 只认 Claude Code 整条独立的额度提示，不凭“limit”等词推断；重置时间保留原文。
// 实测两种：「You've hit your weekly limit · resets Nov 10 at 3am」和
// 「You've hit your 5-hour limit · resets 5:10am (Asia/Shanghai) · out of usage credits」（末段可有可无）。
export function parseWorkerQuota(message: string): WorkerQuota | null {
  const raw = message.trim();
  const match = /^You've hit your (?:weekly|5-hour) limit(?: · resets ([^·\r\n]{1,200}?))?(?: · [^·\r\n]{1,200})?$/u.exec(raw);
  if (!match) return null;
  const reset_text = match[1] ?? null;
  return { raw, reset_text, message: reset_text ? `工人额度用完，${reset_text}重置` : `工人额度用完；${raw}` };
}
// Codex 的额度提示（codex-acp 2.5.0 实测原文）："You’ve hit your usage limit. … try again at Nov 11th, 2026 3:48 PM."
// 弯引号/直引号都认；重置时间取 try again at 之后的原文。
export function parseCodexQuota(message: string): WorkerQuota | null {
  const raw = message.trim();
  if (raw.length > 1000 || !/^You[’']ve hit your usage limit\b/u.test(raw)) return null;
  const reset_text = /try again at ([^\r\n]{1,200}?)\.?$/u.exec(raw)?.[1] ?? null;
  return { raw, reset_text, message: reset_text ? `工人额度用完，${reset_text}重置` : `工人额度用完；${raw}` };
}
// 原话说了是哪个窗口（Claude 的 weekly、5-hour）就给它多长；Codex 不说，是 null。
export const quotaWindowMins = (quota: WorkerQuota): number | null => {
  const named = /^You've hit your (weekly|5-hour) limit\b/u.exec(quota.raw)?.[1];
  return named === 'weekly' ? 10080 : named === '5-hour' ? 300 : null;
};
// 额度什么时候恢复：认得出 reset_text 就用它，认不出或没给就按记下后 5 小时（两家都有 5 小时窗口）。
// 工人和 core 在同一台机器上，两家写的按本机时间解释，括号里的时区名不看。
// 认的写法："Nov 10 at 3am"、"Nov 11th, 2026 3:48 PM"、"3pm (Asia/Shanghai)"。
const MONTHS = 'janfebmaraprmayjunjulaugsepoctnovdec';
export function quotaUntil(quota: WorkerQuota, at: Date): Date {
  const fallback = new Date(at.getTime() + 5 * 3600_000);
  const text = quota.reset_text?.replace(/\s*\([^)]*\)\s*$/u, '').trim().toLowerCase() ?? '';
  const m = /^(?:([a-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,?(?: (\d{4}))?,?(?: at)? )?(\d{1,2})(?::(\d{2}))? ?(am|pm)$/u.exec(text);
  if (!m) return fallback;
  const [, mon, day, year, hour, minute, ampm] = m;
  const h = (Number(hour) % 12) + (ampm === 'pm' ? 12 : 0); const min = Number(minute ?? 0);
  if (mon === undefined) {
    const d = new Date(at.getFullYear(), at.getMonth(), at.getDate(), h, min);
    if (d <= at) d.setDate(d.getDate() + 1);
    return d;
  }
  const month = MONTHS.indexOf(mon) / 3;
  if (!Number.isInteger(month)) return fallback;
  const d = new Date(year === undefined ? at.getFullYear() : Number(year), month, Number(day), h, min);
  // 没写年份又早了一天以上，是跨年（12 月底记下、1 月恢复）。
  if (year === undefined && d.getTime() < at.getTime() - 86_400_000) d.setFullYear(d.getFullYear() + 1);
  return d;
}
export class WorkerQuotaError extends Error {
  readonly quota: WorkerQuota;
  constructor(quota: WorkerQuota) { super(quota.message); this.quota = quota; }
}

// 额度百分比读数，进 quota_samples。window 用各家自己的名字（five_hour、seven_day、primary…），不翻译；windowMins 是窗口多长，不知道是 null。
export type QuotaReading = { window: string; windowMins: number | null; usedPct: number; resetsAt: string | null };

// Claude Code 的 rate_limit_event.rate_limit_info，utilization 是 0..1，resetsAt 是秒。
// 实测 2.1.330：顶上那个 utilization 平时不给，每个窗口各自的读数在 unifiedWindows 里（来自响应头，每轮都有）；
// 按型号的那条周额度只在用到那个型号时才带。两处都没有就没有读数。
// 它不报窗口长度，按名字认：five_hour 5 小时，seven_day 和 seven_day_ 开头的都是一周。
type ClaudeWindow = { utilization: number; resetsAt?: number };
export type ClaudeRateLimit = { status: string; rateLimitType?: string; utilization?: number; resetsAt?: number; unifiedWindows?: Record<string, ClaudeWindow | undefined> };
const claudeWindowMins = (type: string) => type === 'five_hour' ? 300 : type === 'seven_day' || type.startsWith('seven_day_') ? 10080 : null;
export function claudeQuota(info: ClaudeRateLimit): QuotaReading[] {
  const windows: Record<string, ClaudeWindow | undefined> = { ...(info.utilization !== undefined && info.rateLimitType !== undefined && { [info.rateLimitType]: { utilization: info.utilization, ...(info.resetsAt !== undefined && { resetsAt: info.resetsAt }) } }), ...info.unifiedWindows };
  return Object.entries(windows).flatMap(([window, w]) => w ? [{ window, windowMins: claudeWindowMins(window), usedPct: w.utilization * 100, resetsAt: w.resetsAt === undefined ? null : new Date(w.resetsAt * 1000).toISOString() }] : []);
}

// Claude Code 的 get_usage 控制请求（就是 /usage 的数据，2.1.330 实测；SDK 标着实验接口）：utilization 是 0..100，resets_at 是 ISO。
// 回来的键很多，只认有叫法的这几个；API key 登录的没有额度，整个是 null。
const CLAUDE_USAGE_WINDOWS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'] as const;
export type ClaudeUsage = Partial<Record<(typeof CLAUDE_USAGE_WINDOWS)[number], { utilization: number | null; resets_at: string | null } | null>>;
export function claudeUsageQuota(limits: ClaudeUsage | null | undefined): QuotaReading[] {
  return CLAUDE_USAGE_WINDOWS.flatMap(window => {
    const w = limits?.[window];
    return w && w.utilization !== null ? [{ window, windowMins: claudeWindowMins(window), usedPct: w.utilization, resetsAt: w.resets_at && new Date(w.resets_at).toISOString() }] : [];
  });
}

// Codex app-server 的 account/rateLimits/updated 和 account/rateLimits/read：primary/secondary 各一个窗口，usedPercent 已是百分数，resetsAt 是秒。
type CodexWindow = { usedPercent: number; windowDurationMins?: number | null; resetsAt?: number | null } | null;
export type CodexRateLimits = { primary?: CodexWindow; secondary?: CodexWindow };
export function codexQuota(limits: CodexRateLimits): QuotaReading[] {
  return (['primary', 'secondary'] as const).flatMap(window => {
    const w = limits[window];
    return w ? [{ window, windowMins: w.windowDurationMins ?? null, usedPct: w.usedPercent, resetsAt: w.resetsAt == null ? null : new Date(w.resetsAt * 1000).toISOString() }] : [];
  });
}

// ACP agent 的 /usage 命令回的 Markdown（Antigravity 实测）：只有粗体的条目是额度组，组下每行一个窗口。
// 1.5.2 写「Weekly Limit Remaining: 56% remaining (resets Dec 14, 2026, 14:53 UTC)」，1.6.2 写「Weekly Limit Remaining: 72% (resets 2026-12-30 19:01 CST)」，
// 停用的窗口写 disabled、没有百分比。不认格式，只认这几样词，在百分比前后都行，别家写法相近也能读。
// window 记成「组/分钟数」，一家几组额度各占一行；认不出窗口长度的行跳过。
const USAGE_WINDOWS: [RegExp, number][] = [[/week/i, 10080], [/\b(?:five|5)[ -]?hours?\b|\b5h\b/i, 300], [/\bdai?ly\b|\bday\b/i, 1440], [/\bhour/i, 60]];
export function usageQuota(markdown: string): QuotaReading[] {
  let group = '';
  return markdown.split('\n').flatMap(line => {
    const pct = /(\d+(?:\.\d+)?)\s*%/.exec(line);
    const word = /\b(remaining|left|used)\b/i.exec(line)?.[1];
    if (!pct || !word) { const g = /^\s*[-*]\s+\*\*([^*]+)\*\*\s*$/.exec(line)?.[1]; if (g) group = g.trim(); return []; }
    const windowMins = USAGE_WINDOWS.find(([re]) => re.test(line.slice(0, pct.index)))?.[1];
    if (windowMins === undefined) return [];
    const n = Number(pct[1]);
    // 本机时区的缩写去掉、按本机时间读：CST 在 Date.parse 里是美国中部时间，会差 14 小时。
    const reset = Date.parse((/resets?\s+(?:at\s+|on\s+)?([^)]+)/i.exec(line.slice(pct.index))?.[1] ?? '').replace(/\s+(?!UTC|GMT)[A-Z]{3,5}$/, ''));
    return [{ window: group ? `${group}/${windowMins}` : String(windowMins), windowMins, usedPct: word.toLowerCase() === 'used' ? n : 100 - n, resetsAt: Number.isNaN(reset) ? null : new Date(reset).toISOString() }];
  });
}
