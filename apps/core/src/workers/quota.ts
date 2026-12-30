import { QUOTA_OUT, type WorkerQuota } from '@yuan/shared';

// Claude Code 的额度提示换过好几种说法，照一句句原文写正则总会漏。开头照抄 claude-agent-sdk 导出的
// USAGE_LIMIT_ERROR_PREFIXES（m4-quota.test.ts 对着装着的 SDK 核，升级后表变了会红），重置时间单独取、保留原文。
export const CLAUDE_LIMIT_PREFIXES = ["You've hit your", "You've reached your", "You're out of usage credits", 'Your org is out of usage · add funds to continue', 'Your org is out of usage · contact your admin',
  "Your seat type doesn't include usage credits", "Your seat type doesn't include usage", 'Your usage allocation has been disabled by your admin', "Your group's usage limit is set to $0",
  'Fable 5 requires usage credits', "You're out of extra usage", "Your seat type doesn't include extra usage"];
export function parseWorkerQuota(message: string): WorkerQuota | null {
  const raw = message.trim();
  // 提示都是独立一行；工人自己写的话碰巧这么开头，也不会只有一行英文。
  if (raw.length > 400 || raw.includes('\n') || !CLAUDE_LIMIT_PREFIXES.some((p) => raw.startsWith(p))) return null;
  const reset_text = /\bresets ([^·]{1,200}?)(?=\.? *(?:·|$)|\. )/u.exec(raw)?.[1] ?? null;
  return { raw, reset_text, message: reset_text ? `工人${QUOTA_OUT}，${reset_text}重置` : needsTopUp({ raw, reset_text }) ? `工人${QUOTA_OUT}，要充值或换型号；${raw}` : `工人${QUOTA_OUT}；${raw}` };
}
/** 用完的是余额，不是会重置的窗口：到点自动续只会再撞一次，等主人充值或换人。 */
export const needsTopUp = (quota: Pick<WorkerQuota, 'raw' | 'reset_text'>): boolean => quota.reset_text === null && /credits|extra usage|out of usage|spend (?:limit|cap)|^(?:402|Arrearage)\b/i.test(quota.raw);
/** 只是这个型号用完（「You've hit your Fable limit … Switch to another model」、Antigravity 的「switch to Gemini models」），同一个工人换个型号还能干。 */
export const modelOnly = (quota: Pick<WorkerQuota, 'raw'>): boolean => /switch to (?:another model|Gemini models)/i.test(quota.raw);
// 元自带工人走 API：余额不足时平台回 402，agent.ts 抛「模型出错：402: {"message":"Insufficient Balance"…}」；通义欠费回的是 400，靠 Arrearage 认。只留那句话，别的字段可能回显请求。
export function parseApiQuota(error: string): WorkerQuota | null {
  const [, status, body] = /模型出错：(402|400)\b(.*)/su.exec(error) ?? [];
  if (body === undefined || (status === '400' && !body.includes('"Arrearage"'))) return null;
  const said = /"message"\s*:\s*"([^"]{1,200})"/u.exec(body)?.[1];
  return { raw: `${status === '402' ? '402' : 'Arrearage'}${said ? ` ${said}` : ''}`, reset_text: null, message: '模型账户余额不足，充值后可以继续' };
}
// 第三方工人的额度提示，都是账本里出现过的原文。Antigravity 当成正常的话说出来，也可能跟在前面的话后头，所以只看最后一行；OpenCode 走报错。
// 时长当场换成钟点给主人看，过两天再看也对；reset_text 留原文。
export function parseThirdQuota(message: string, now = new Date()): WorkerQuota | null {
  const raw = message.trim().split('\n').at(-1)?.replace(/^Internal error[:：] ?/u, '').trim() ?? '';
  const reset_text = /^⚠ (?:Third-party|Individual) quota reached\. .*\bResets in ((?:\d+[dhms])+)\.?$/u.exec(raw)?.[1];
  if (reset_text !== undefined) return { raw, reset_text, message: `工人${quotaWord(quotaUntil({ reset_text }, now), now)}` };
  return raw.startsWith('Free usage limit reached.') ? { raw, reset_text: null, message: `工人${QUOTA_OUT}；${raw}` } : null;
}
// Codex 的额度提示（codex-acp 2.5.0 实测原文）："You’ve hit your usage limit. … try again at Nov 11th, 2026 3:48 PM."
// 弯引号/直引号都认；重置时间取 try again at 之后的原文。
export function parseCodexQuota(message: string): WorkerQuota | null {
  const raw = message.trim();
  if (raw.length > 1000 || !/^You[’']ve hit your usage limit\b/u.test(raw)) return null;
  const reset_text = /try again at ([^\r\n]{1,200}?)\.?$/u.exec(raw)?.[1] ?? null;
  return { raw, reset_text, message: reset_text ? `工人${QUOTA_OUT}，${reset_text}重置` : `工人${QUOTA_OUT}；${raw}` };
}
// 原话说了是哪个窗口（Claude 的 weekly、5-hour，也叫 session）就给它多长；Codex 不说，是 null。
export const quotaWindowMins = (quota: WorkerQuota): number | null => {
  const named = /^You've hit your (weekly|5-hour|session) limit\b/u.exec(quota.raw)?.[1];
  return named === undefined ? null : named === 'weekly' ? 10080 : 300;
};
// 额度什么时候恢复：认得出 reset_text 就用它，认不出或没给就按记下后 5 小时（两家都有 5 小时窗口）。
// 工人和 core 在同一台机器上，两家写的按本机时间解释，括号里的时区名不看。
// 认的写法："Nov 10 at 3am"、"Nov 11th, 2026 3:48 PM"、"3pm (Asia/Shanghai)"，和 Antigravity 的时长 "98h13m12s"（从记下的时候算起）。
const SPAN_MS = { d: 86_400_000, h: 3600_000, m: 60_000, s: 1000 };
const MONTHS = 'janfebmaraprmayjunjulaugsepoctnovdec';
export function quotaUntil(quota: Pick<WorkerQuota, 'reset_text'>, at: Date): Date {
  const fallback = new Date(at.getTime() + 5 * 3600_000);
  const text = quota.reset_text?.replace(/\s*\([^)]*\)\s*$/u, '').trim().toLowerCase() ?? '';
  if (/^(?:\d+[dhms])+$/u.test(text)) return new Date([...text.matchAll(/(\d+)([dhms])/gu)].reduce((ms, [, n, unit]) => ms + Number(n) * SPAN_MS[unit as keyof typeof SPAN_MS], at.getTime()));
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
const pad = (n: number) => String(n).padStart(2, '0');
export function quotaWord(until: Date, now: Date): string {
  const day = until.toDateString() !== now.toDateString() ? `${until.getMonth() + 1}月${until.getDate()}日 ` : '';
  return `${QUOTA_OUT}，约 ${day}${pad(until.getHours())}:${pad(until.getMinutes())} 恢复`;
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
