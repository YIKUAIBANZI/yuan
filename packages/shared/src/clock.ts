// 列表行尾的时间和日子怎么写：看板左栏和终端的对话列表共用。按看的人的本地时区。
export const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'] as const;
const DAY = 86_400_000;
const daysAgo = (at: string, now: number) => Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / DAY);

/** 只说几点几分，哪天另有地方写。 */
export function clockTime(value: string): string {
  const date = new Date(value);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
/** 越短越好，右缘才齐：今天几点几分、昨天、周几，满一周写 12/24，往年的带上年份。 */
export const shortTime = (at: string, now = Date.now()): string => {
  const date = new Date(at);
  const days = daysAgo(at, now);
  if (days <= 0) return clockTime(at);
  if (days === 1) return '昨天';
  if (days < 7) return `周${WEEKDAYS[date.getDay()]}`;
  const day = `${date.getMonth() + 1}/${date.getDate()}`;
  return date.getFullYear() === new Date(now).getFullYear() ? day : `${date.getFullYear()}/${day}`;
};
/** 哪一天：和 shortTime 同一个写法，今天就写「今天」。 */
export const dayWord = (at: string, now = Date.now()): string => daysAgo(at, now) <= 0 ? '今天' : shortTime(at, now);
