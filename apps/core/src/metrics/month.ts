// 每月最多花多少：这个自然月（本地时区）走 API 密钥真花出去的，和到没到主人设的上限。订阅的不花这份钱，不算。
import type { CoreEvent } from '@yuan/shared';
import { addSys } from '../channels/sys.ts';
import type { Config } from '../config.ts';
import type { Ledger } from '../ledger/db.ts';
import { localDate, parseAt } from '../scheduler/timing.ts';
import { getSetting } from '../settings/store.ts';

type Scope = Pick<Config, 'timezone' | 'providers'>;
/** usd 是有单价的那些；unpriced 是走 API 但没有单价、没算进 usd 的词元。 */
export type MonthSpend = { usd: number; unpriced: number };

/** 本地时区的 YYYY-MM；自带工人花的钱按它记在票上（metrics/calls.ts）。 */
export const monthOf = (now: Date, timezone: string) => localDate(now, timezone).slice(0, 7);

export function monthSpend(ledger: Ledger, scope: Scope, now = new Date()): MonthSpend {
  const month = monthOf(now, scope.timezone);
  const since = (parseAt(`${month}-01 00:00`, scope.timezone) as Date).toISOString();
  const yuan = ledger.db.prepare(`SELECT TOTAL(cost_usd) AS usd, TOTAL(CASE WHEN cost_usd IS NULL THEN input_tokens + output_tokens END) AS unpriced
    FROM model_calls WHERE at >= ? AND (provider LIKE 'api-%' OR provider = 'jev' OR provider IN (SELECT value FROM json_each(?)))`)
    .get(since, JSON.stringify(Object.keys(scope.providers))) as MonthSpend;
  const at = `$.spent."${month}"`;
  const workers = ledger.db.prepare('SELECT TOTAL(json_extract(usage, ?)) AS usd, TOTAL(json_extract(usage, ?)) AS unpriced FROM tickets WHERE usage IS NOT NULL')
    .get(`${at}.usd`, `${at}.unpriced`) as MonthSpend;
  return { usd: yuan.usd + workers.usd, unpriced: yuan.unpriced + workers.unpriced };
}

export const monthCap = (ledger: Ledger): number | null => getSetting(ledger, 'budget')?.month_usd ?? null;

/** 这个月到上限了：返回设的那个数；没设、没到是 null。每轮、每次后台调用、每次派活都问它。 */
export function monthFull(ledger: Ledger, scope: Scope, now = new Date()): number | null {
  const cap = monthCap(ledger);
  return cap !== null && monthSpend(ledger, scope, now).usd >= cap ? cap : null;
}

/** 到八成、到顶各在主对话记一行灰字。行号带着月份、上限和档：同一个月每档只有一行，上限改了重新算。 */
export function noteMonth(ledger: Ledger, scope: Scope, emit: (e: CoreEvent) => void, now = new Date()): void {
  const cap = monthCap(ledger);
  if (cap === null) return;
  const { usd } = monthSpend(ledger, scope, now);
  const tier = usd >= cap ? 100 : usd >= cap * 0.8 ? 80 : null;
  if (tier === null) return;
  const id = `sys-month-${monthOf(now, scope.timezone)}-${cap}-${tier}`;
  if (ledger.db.prepare('SELECT 1 FROM chat_sys WHERE id=?').get(id)) return;
  addSys(ledger, emit, tier === 100 ? `这个月花到你设的上限了（$${cap}），走 API 的模型先停着` : `这个月花了 $${usd.toFixed(2)}，到你设的上限（$${cap}）的八成了`, null, id);
}
