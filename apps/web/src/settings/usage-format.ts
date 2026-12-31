// 用量页的数字和时间写法：词元、美元、占比、几轮几张票、日期、读数多久了、多久后重置。
import type { UsageRangeId } from '@yuan/shared';

export type Unit = 'usd' | 'tokens';
export const RANGE_DAYS: Record<UsageRangeId, number> = { '7d': 7, '30d': 30, '90d': 90, '1y': 371 };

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

type Amount = { tokens: number; usd: number | null };
export const amountOf = (x: Amount, unit: Unit) => unit === 'usd' ? x.usd ?? 0 : x.tokens;
/** 一页都是数，十块以上的金额不带零头：$674、$9.80。 */
export const amountText = (x: Amount, unit: Unit) => unit === 'tokens' ? tokenText(x.tokens) : x.usd !== null && x.usd >= 10 ? `$${Math.round(x.usd).toLocaleString('en-US')}` : usdText(x.usd);

export const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
/** 12月16日 周三。 */
export function dayText(day: string) {
  const d = new Date(`${day}T00:00:00Z`);
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 周${WEEKDAYS[(d.getUTCDay() + 6) % 7]}`;
}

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

/** 一家的数据色：tone 从 0 起，头六家各一种；再往后的和没有 tone 的行都用中性色，不和别家撞。 */
export const toneColor = (tone?: number) => tone === undefined || tone > 5 ? 'var(--ink-3)' : `var(--data-${tone + 1})`;

const HEAT_LEVELS = 5;
/** 热力图的深浅：0 是没用，1–5 越来越深。用量偏得厉害，先压一压（0.65 次方）再分档，平常的日子才不会全糊在最浅那档。 */
export const heatLevel = (n: number, most: number) => n <= 0 || most <= 0 ? 0 : Math.min(HEAT_LEVELS, Math.ceil((n / most) ** 0.65 * HEAT_LEVELS));
