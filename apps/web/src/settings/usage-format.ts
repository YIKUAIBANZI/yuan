// 用量页的数字和时间写法：词元、美元、占比、几轮几张票、日期格子、读数多久了、多久后重置。
const trim = (n: number) => String(Number(n.toFixed(n >= 100 ? 0 : 1)));
/** 词元数写成好念的：1.2 亿、340 万、8,200。 */
export const tokenText = (n: number) => n >= 1e8 ? `${trim(n / 1e8)} 亿` : n >= 1e4 ? `${trim(n / 1e4)} 万` : n.toLocaleString('en-US');

/** $1,234.56；花了钱但不到一分写成 <$0.01，免得看着像没花；没有单价是「—」。 */
export const usdText = (n: number | null) => n === null ? '—'
  : n > 0 && n < 0.005 ? '<$0.01'
  : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** 坐标轴上的金额：$0.5、$20、$1.2k。 */
export const usdAxis = (n: number) => n >= 1000 ? `$${trim(n / 1000)}k` : `$${Number(n.toFixed(2))}`;

/** 百分之几：不到 1 写 <1。 */
export const pctText = (part: number, whole: number) => {
  const p = whole > 0 ? part / whole * 100 : 0;
  return p > 0 && p < 1 ? '<1%' : `${Math.round(p)}%`;
};

/** 「12 轮 · 3 张票」：为 0 的那一半不写。 */
export const countText = (turns: number, tickets: number) =>
  [turns > 0 && `${turns} 轮`, tickets > 0 && `${tickets} 个任务`].filter(Boolean).join(' · ');

/** 格子的起点：按天 YYYY-MM-DD，按小时 YYYY-MM-DDTHH。 */
export const isHourly = (bucket: string) => bucket.includes('T');
const dayOf = (bucket: string) => { const [, m, d] = bucket.slice(0, 10).split('-'); return `${Number(m)}月${Number(d)}日`; };
const hourOf = (bucket: string) => `${Number(bucket.slice(11, 13))} 时`;
/** 横轴上：按天写日期，按小时只写钟点。 */
export const bucketTick = (bucket: string) => isHourly(bucket) ? hourOf(bucket) : dayOf(bucket);
/** 提示里：按小时也带上日期。 */
export const bucketText = (bucket: string) => isHourly(bucket) ? `${dayOf(bucket)} ${hourOf(bucket)}` : dayOf(bucket);

const MIN = 60_000;
/** 读数多久了：刚刚、5 分钟前、3 小时前、2 天前。 */
export function agoText(at: string, now = Date.now()) {
  const m = Math.floor((now - Date.parse(at)) / MIN);
  return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.floor(m / 60)} 小时前` : `${Math.floor(m / 1440)} 天前`;
}

/** 多久后重置：32 分钟、3 小时 10 分、4 天 3 小时。 */
export function untilText(at: string, now = Date.now()) {
  const m = Math.max(1, Math.ceil((Date.parse(at) - now) / MIN));
  if (m < 60) return `${m} 分钟`;
  if (m < 1440) { const h = Math.floor(m / 60), r = m % 60; return r ? `${h} 小时 ${r} 分` : `${h} 小时`; }
  const d = Math.floor(m / 1440), h = Math.floor(m % 1440 / 60);
  return h ? `${d} 天 ${h} 小时` : `${d} 天`;
}

/** 一家的数据色：tone 从 0 起，六种轮着用；没有 tone 的行用中性色。 */
export const toneColor = (tone?: number) => tone === undefined ? 'var(--ink-3)' : `var(--data-${tone % 6 + 1})`;
