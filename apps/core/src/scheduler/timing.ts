import { Cron } from 'croner';

export type Timed = { kind: 'cron' | 'once'; cron: string | null; at: string | null };
export type DueInput = Timed & { next_at: string | null };

const SIX_HOURS = 6 * 3600_000;

const parts = (d: Date, tz: string) => Object.fromEntries(
  new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    .formatToParts(d).map((p) => [p.type, p.value])) as Record<'year' | 'month' | 'day' | 'hour' | 'minute', string>;

export function clock(d: Date, tz: string): string { const p = parts(d, tz); return `${p.hour}:${p.minute}`; }
export function monthDay(d: Date, tz: string): string { const p = parts(d, tz); return `${Number(p.month)}月${Number(p.day)}日`; }
/** 这一刻在 tz 是哪天，YYYY-MM-DD。 */
export function localDate(d: Date, tz: string): string { const p = parts(d, tz); return `${p.year}-${p.month.padStart(2, '0')}-${p.day.padStart(2, '0')}`; }
const sameDay = (a: Date, b: Date, tz: string) => monthDay(a, tz) === monthDay(b, tz) && parts(a, tz).year === parts(b, tz).year;

/** 'YYYY-MM-DD HH:mm' 按 tz 解释；带时区的 ISO 原样解析。写错了返回 null。 */
export function parseAt(text: string, tz: string): Date | null {
  const t = text.trim();
  if (/(Z|[+-]\d\d:?\d\d)$/.test(t)) { const d = new Date(t); return Number.isNaN(d.getTime()) ? null : d; }
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)$/.exec(t);
  if (!m) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  // 先当 UTC 算，再用该时刻在 tz 的偏移修正；两遍跨过夏令时边界。
  let guess = wall;
  for (let i = 0; i < 2; i++) {
    const p = parts(new Date(guess), tz);
    guess += wall - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  }
  return new Date(guess);
}

export function nextAt(s: Timed, after: Date, timezone: string): Date | null {
  if (s.kind === 'once') { const at = s.at ? new Date(s.at) : null; return at && at > after ? at : null; }
  return new Cron(s.cron as string, { timezone }).nextRun(after);
}

export function dueDecision(s: DueInput, now: Date, timezone: string): { run: { dueAt: Date; lateMs: number } | null; skip: Date | null; next: Date | null } {
  const none = { run: null, skip: null, next: null };
  if (!s.next_at || new Date(s.next_at) > now) return none;
  const due = new Date(s.next_at);
  if (s.kind === 'once') return { run: { dueAt: due, lateMs: now.getTime() - due.getTime() }, skip: null, next: null };
  // 错过好几次只认最晚一次；croner 的 previousRuns 不含 reference 本身，所以加 1ms。
  const latest = new Cron(s.cron as string, { timezone }).previousRuns(1, new Date(now.getTime() + 1))[0];
  const dueAt = latest && latest > due ? latest : due;
  const next = nextAt(s, now, timezone);
  const late = now.getTime() - dueAt.getTime();
  return late <= SIX_HOURS ? { run: { dueAt, lateMs: late }, skip: null, next } : { run: null, skip: dueAt, next };
}

export function lateText(ms: number): string | null {
  const min = Math.floor(ms / 60_000);
  if (min < 2) return null;
  if (min < 60) return `晚了 ${min} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 ? `晚了 ${h} 小时 ${min % 60} 分` : `晚了 ${h} 小时`;
  const d = Math.floor(h / 24);
  return h % 24 ? `晚了 ${d} 天 ${h % 24} 小时` : `晚了 ${d} 天`;
}

export function lateNote(name: string, dueAt: Date, now: Date, timezone: string): string | null {
  const late = lateText(now.getTime() - dueAt.getTime());
  if (!late) return null;
  const when = sameDay(dueAt, now, timezone) ? clock(dueAt, timezone) : `${monthDay(dueAt, timezone)} ${clock(dueAt, timezone)}`;
  return `提醒：${name}。（${late}，原定 ${when}）`;
}
