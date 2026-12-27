// 墙上时间「YYYY-MM-DDTHH:MM」和日子「YYYY-MM-DD」的加减、快捷选项和读法。按 core 的时区算，不碰浏览器自己的时区。
export type Wall = string;
export const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'] as const;
const DAY = 86_400_000;
const two = (n: number) => String(n).padStart(2, '0');
const utc = (date: string) => Date.parse(`${date}T00:00:00Z`);
const minutesOf = (at: Wall) => Date.parse(`${at}:00Z`) / 60_000;
const wallOf = (minutes: number): Wall => new Date(minutes * 60_000).toISOString().slice(0, 16);

export const wallNow = (timeZone: string, now: number | string = Date.now()): Wall =>
  new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(now)).replace(' ', 'T');
export const addDays = (date: string, n: number): string => new Date(utc(date) + n * DAY).toISOString().slice(0, 10);
export const weekday = (date: string): number => new Date(utc(date)).getUTCDay();
export const addMonths = (month: string, n: number): string => {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
/** 一个月的格子：周一开头，前后补满整周。 */
export function monthGrid(month: string): string[] {
  const first = `${month}-01`;
  const lead = (weekday(first) + 6) % 7;
  const days = (utc(`${addMonths(month, 1)}-01`) - utc(first)) / DAY;
  return Array.from({ length: Math.ceil((lead + days) / 7) * 7 }, (_, i) => addDays(first, i - lead));
}

const nextMonday = (today: string) => addDays(today, (8 - weekday(today)) % 7 || 7);
/** 打开就填好的时间：至少半小时以后的第一个整点。 */
export const nextHour = (now: Wall): Wall => wallOf(Math.ceil((minutesOf(now) + 30) / 60) * 60);
/** 点一下就定的几个时间；已经过了的不给。 */
export function timePresets(now: Wall): { label: string; at: Wall }[] {
  const today = now.slice(0, 10); const tomorrow = addDays(today, 1); const monday = nextMonday(today);
  return [
    { label: '1 小时后', at: wallOf(Math.ceil((minutesOf(now) + 60) / 5) * 5) },
    ...now.slice(11) < '19:30' ? [{ label: '今晚 20:00', at: `${today}T20:00` }] : [],
    { label: '明天 09:00', at: `${tomorrow}T09:00` },
    ...monday === tomorrow ? [] : [{ label: '下周一 09:00', at: `${monday}T09:00` }],
  ];
}
export function dayPresets(today: string): { label: string; at: string }[] {
  const monday = nextMonday(today);
  return [{ label: '今天', at: today }, { label: '明天', at: addDays(today, 1) }, ...monday === addDays(today, 1) ? [] : [{ label: '下周一', at: monday }], { label: '一周后', at: addDays(today, 7) }]
    .filter((p, i, all) => all.findIndex(q => q.at === p.at) === i);
}

export function dayText(date: string, today: string): string {
  const gap = (utc(date) - utc(today)) / DAY;
  const near = ({ [-1]: '昨天', 0: '今天', 1: '明天', 2: '后天' } as Record<number, string>)[gap];
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const full = `${date.slice(0, 4) === today.slice(0, 4) ? '' : `${y}年`}${m}月${d}日 周${WEEKDAYS[weekday(date)] as string}`;
  return near ? `${near}，${full}` : full;
}
/** 列表里用的短写法：近的只说今天、明天。 */
export const dayShort = (date: string, today: string): string => dayText(date, today).split('，')[0] as string;
/** 「10 小时后」「3 天后」；过了的是 null。 */
export function untilText(at: Wall, now: Wall): string | null {
  const min = minutesOf(at) - minutesOf(now);
  if (min <= 0) return null;
  if (min < 60) return `${min} 分钟后`;
  if (min < 48 * 60) { const h = Math.floor(min / 60); const m = min % 60; return m ? `${h} 小时 ${m} 分钟后` : `${h} 小时后`; }
  return `${Math.floor(min / 1440)} 天后`;
}
export const shiftTime = (time: string, step: number): string => {
  const [h, m] = time.split(':').map(Number) as [number, number];
  const total = (h * 60 + m + step + 1440) % 1440;
  return `${two(Math.floor(total / 60))}:${two(total % 60)}`;
};
