import type { BotPulseView, BotView, NotificationView, ScheduleRun, ScheduleRunStatus, ScheduleView } from '@yuan/shared';

// 时刻和日子都按 core 的时区算：定时在那边响，别的设备上看到的也得是同一个「明早」。
export const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
type Parts = { y: number; mo: number; d: number; h: number; mi: number; wd: number; day: number };
// 列表每行都要算，格式器建一次很贵，按时区留着。
const formats = new Map<string, Intl.DateTimeFormat>();
function formatOf(timezone: string): Intl.DateTimeFormat {
  const kept = formats.get(timezone);
  if (kept) return kept;
  const made = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
  formats.set(timezone, made);
  return made;
}
/** 那个时区的日历和钟点；day 是日历日的序号，相减就是差几天，不管那天有几个小时。 */
function parts(ms: number, timezone: string): Parts {
  const f = Object.fromEntries(formatOf(timezone).formatToParts(ms).map(p => [p.type, Number(p.value)]));
  const [y, mo, d] = [f.year ?? 0, f.month ?? 0, f.day ?? 0];
  const midnight = Date.UTC(y, mo - 1, d);
  return { y, mo, d, h: f.hour ?? 0, mi: f.minute ?? 0, wd: new Date(midnight).getUTCDay(), day: midnight / 86400_000 };
}
const dayFormats = new Map<string, Intl.DateTimeFormat>();
/** 和 shared 的 panelDayKey 写出来一样，只是格式器按时区留着：任务页每次重画，每件结束的活都要问一次。 */
export function dayKey(at: string | number, timezone: string): string {
  const kept = dayFormats.get(timezone) ?? new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
  dayFormats.set(timezone, kept);
  return kept.format(new Date(at));
}
const clock = (p: Parts) => `${p.h}:${String(p.mi).padStart(2, '0')}`;

/** 右侧「下次」的写法：按顺序第一条命中。 */
export function nextText(iso: string | null, now: number, timezone: string): string {
  if (iso === null) return '';
  const ms = Date.parse(iso);
  const diff = ms - now;
  if (diff < 60_000) return '马上';
  if (diff < 3600_000) return `${Math.ceil(diff / 60_000)} 分钟后`;
  const p = parts(ms, timezone); const today = parts(now, timezone);
  const gap = p.day - today.day;
  if (gap === 0) return `${p.h >= 18 ? '今晚' : '今天'} ${clock(p)}`;
  if (gap === 1) return `${p.h < 12 ? '明早' : p.h < 18 ? '明天' : '明晚'} ${clock(p)}`;
  if (gap <= 6) return `周${WEEK[p.wd]} ${clock(p)}`;
  if (p.y === today.y) return `${p.mo}月${p.d}日 ${clock(p)}`;
  return `${p.y}年${p.mo}月${p.d}日 ${clock(p)}`;
}

/** 过去的时刻，和「下次」同一套口径倒过来：「今天 9:05」「昨晚 21:00」「周三 9:05」「12月3日 9:05」。 */
export function pastText(iso: string, now: number, timezone: string): string {
  const p = parts(Date.parse(iso), timezone); const today = parts(now, timezone);
  const gap = today.day - p.day;
  if (gap <= 0) return `${p.h >= 18 ? '今晚' : '今天'} ${clock(p)}`;
  if (gap === 1) return `${p.h >= 18 ? '昨晚' : '昨天'} ${clock(p)}`;
  if (gap <= 6) return `周${WEEK[p.wd]} ${clock(p)}`;
  if (p.y === today.y) return `${p.mo}月${p.d}日 ${clock(p)}`;
  return `${p.y}年${p.mo}月${p.d}日 ${clock(p)}`;
}

/** 按天分组的组名：「今天」「昨天」「12月3日」「2025年12月3日」。 */
export function dayText(iso: string, now: number, timezone: string): string {
  const p = parts(Date.parse(iso), timezone); const today = parts(now, timezone);
  const gap = today.day - p.day;
  if (gap <= 0) return '今天';
  if (gap === 1) return '昨天';
  return p.y === today.y ? `${p.mo}月${p.d}日` : `${p.y}年${p.mo}月${p.d}日`;
}
export const clockText = (iso: string, timezone: string): string => clock(parts(Date.parse(iso), timezone));

/** cron 的人话：认得的几种说人话，其余原样（调用方用 mono 画）。 */
export function cronText(cron: string): { text: string; raw: boolean } {
  const f = cron.trim().split(/\s+/);
  if (f.length === 5 && /^\d+$/.test(f[0] ?? '') && /^\d+$/.test(f[1] ?? '') && f[3] === '*') {
    const time = `${Number(f[1])}:${(f[0] ?? '').padStart(2, '0')}`;
    const [dom, dow] = [f[2], f[4]];
    if (dom === '*' && dow === '*') return { text: `每天 ${time}`, raw: false };
    if (dom === '*' && dow === '1-5') return { text: `工作日 ${time}`, raw: false };
    if (dom === '*' && /^[0-7](,[0-7])*$/.test(dow ?? '')) return { text: `每周${(dow ?? '').split(',').map(d => WEEK[Number(d) % 7]).join('、')} ${time}`, raw: false };
    if (/^\d+$/.test(dom ?? '') && dow === '*') return { text: `每月 ${Number(dom)} 日 ${time}`, raw: false };
  }
  return { text: cron, raw: true };
}

/** 详情页头部的一行时间：「每天 8:05 · 下次明早 8:05」，关着时「下次…」换成「关着」。 */
export function timeLine(s: ScheduleView, now: number, timezone: string): { head: string; raw: boolean; tail: string } {
  if (s.kind === 'once') {
    const p = parts(Date.parse(s.at ?? ''), timezone);
    return { head: `${p.mo}月${p.d}日 周${WEEK[p.wd]} ${clock(p)}`, raw: false, tail: s.enabled ? '一次' : '已关闭' };
  }
  const c = cronText(s.cron ?? '');
  return { head: c.text, raw: c.raw, tail: s.enabled ? `下次${nextText(s.next_at, now, timezone)}` : '已关闭' };
}

/** 列表里的第二行：「每天 8:00 · 下次 明早 8:00」；一次性的只写什么时候响。 */
export function subLine(s: ScheduleView, now: number, timezone: string): string {
  if (!s.enabled) return '已关闭';
  const next = nextText(s.next_at ?? s.at, now, timezone);
  return s.kind === 'once' ? next : `${cronText(s.cron ?? '').text} · 下次 ${next}`;
}

/** bot 每天那一眼：「每天看一眼 · 上次 今天 10:02」，没看过只有前半。 */
export const dailyLine = (p: BotPulseView, now: number, timezone: string): string =>
  p.last_at === null ? '每日检查' : `每日检查 · 上次 ${pastText(p.last_at, now, timezone)}`;

type Order = { on: boolean; at: string | null; name: string };
const moment = (at: string | null) => at === null ? Number.MAX_VALUE : Date.parse(at);
/** 开着的在前，按下一次从早到晚；关着的按名字排最后。 */
const byNext = (a: Order, b: Order) => Number(b.on) - Number(a.on) || (a.on ? moment(a.at) - moment(b.at) : 0) || a.name.localeCompare(b.name, 'zh');
const orderOf = (s: ScheduleView): Order => ({ on: s.enabled, at: s.next_at ?? s.at, name: s.name });
export const sortSchedules = (list: ScheduleView[]): ScheduleView[] => [...list].sort((a, b) => byNext(orderOf(a), orderOf(b)));

/** 主人设的一行：没响的提醒，或者他跟元说着建的定时。 */
export type MineRow = { note: NotificationView } | { schedule: ScheduleView };
/** 总览里一个 bot 一行：它开着的定时，和最近一次什么时候响。 */
export type BotRow = { bot: BotView; on: ScheduleView[]; next: string | null };

/** 「定时」页按是谁的分：主人设的、出厂的、每个 bot 的。notes 是还没响的提醒。 */
export function groupByOwner(schedules: ScheduleView[], notes: NotificationView[], bots: BotView[]): { mine: MineRow[]; yuan: ScheduleView[]; bots: BotRow[] } {
  const main = schedules.filter(s => s.conv === null);
  // 主线上的一次性提醒两边都给，画 notes 里的那份：它认得关联的是哪件待办。
  const own = main.filter(s => s.key === null && !(s.purpose === 'reminder' && s.kind === 'once'));
  const mineOrder = (r: MineRow): Order => 'note' in r ? { on: true, at: r.note.at, name: r.note.name } : orderOf(r.schedule);
  return {
    mine: [...notes.map(note => ({ note })), ...own.map(schedule => ({ schedule }))].sort((a, b) => byNext(mineOrder(a), mineOrder(b))),
    yuan: sortSchedules(main.filter(s => s.key !== null)),
    bots: bots.map(bot => {
      const on = sortSchedules(schedules.filter(s => s.conv === bot.conv && s.enabled));
      return { bot, on, next: on[0] ? orderOf(on[0]).at : null };
    }),
  };
}

const RUN_WORD: Record<ScheduleRunStatus, string> = { running: '运行中', sent: '已发送', silent: '无消息', failed: '失败', skipped: '跳过' };
function lateText(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} 分钟`;
  return min % 60 === 0 ? `${min / 60} 小时` : `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}
/** 最近 7 次圆点的悬停文字：「11月10日 8:05 · 发了」，晚 ≥2 分钟追加「，晚 42 分钟」。 */
export function runTitle(run: ScheduleRun, timezone: string): string {
  const p = parts(Date.parse(run.due_at), timezone);
  const late = run.late_ms >= 120_000 ? `，晚 ${lateText(run.late_ms)}` : '';
  return `${p.mo}月${p.d}日 ${clock(p)} · ${RUN_WORD[run.status]}${late}`;
}
