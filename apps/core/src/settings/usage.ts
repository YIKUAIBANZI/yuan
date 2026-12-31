// 设置 → 用量：接口，和派活前查「今天用了多少」。页面怎么摊开见 usage-view.ts。
import type { Hono } from 'hono';
import { z } from 'zod';
import type { UsageLimitsRequest } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { change, type SettingsDeps } from './http.ts';
import { getSetting } from './store.ts';
import { hourOf, splitTokens, ticketParts } from './usage-tickets.ts';
import { usageView } from './usage-view.ts';

export { usageView };

/** 今天（按本地日期）用了多少词元：模型调用加工人。工人的按上报时间算，和用量页同一份拆法。 */
export function usedToday(ledger: Ledger, timezone: string, now = new Date()): number {
  const hour = hourOf(timezone);
  const dateOf = (at: string | Date) => hour(new Date(at)).slice(0, 10);
  const today = dateOf(now);
  const since = new Date(now.getTime() - 2 * 86400000).toISOString();
  const calls = ledger.db.prepare('SELECT input_tokens + output_tokens AS tokens, at FROM model_calls WHERE at >= ?').all(since) as { tokens: number; at: string }[];
  const workers = [...ticketParts(ledger, since).values()].flat().map((p) => ({ tokens: splitTokens(p.split), at: p.at }));
  return [...calls, ...workers].filter((r) => dateOf(r.at) === today).reduce((sum, r) => sum + r.tokens, 0);
}

export const wan = (n: number) => `${Number.isInteger(n / 10000) ? n / 10000 : (n / 10000).toFixed(1)} 万`;
/** 每天的上限到了：返回给主人看的那句；没设或没到返回 null。派活前的检查和用量页共用。 */
export function dayLimitReason(ledger: Ledger, timezone: string, now = new Date()): string | null {
  const limit = getSetting(ledger, 'budget')?.day_tokens;
  if (limit === null || limit === undefined || usedToday(ledger, timezone, now) < limit) return null;
  return `今天的用量到了你设的上限（${wan(limit)}词元），这件事先不派。要接着做，去设置里把上限调高。`;
}

const query = z.object({ range: z.enum(['7d', '30d', '90d', '1y']).default('7d'), day: z.iso.date().optional() });
const limit = z.number().int().positive().nullable();
const limitsBody = z.strictObject({ ticket: limit.optional(), day: limit.optional(), month: z.number().positive().nullable().optional() });

export function mountUsage(app: Hono, deps: SettingsDeps): void {
  app.get('/api/settings/usage', (c) => {
    const q = query.safeParse(c.req.query());
    return q.success ? c.json(usageView(deps, q.data)) : c.json({ error: '参数无效' }, 400);
  });
  app.post('/api/settings/usage/refresh', async (c) => {
    await deps.quota?.();
    return c.body(null, 204);
  });
  app.put('/api/settings/usage/limits', async (c) => {
    const body = limitsBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    const req: UsageLimitsRequest = body.data;
    const was = getSetting(deps.ledger, 'budget') ?? { ticket_tokens: deps.live.watchdog.budget.tokens, day_tokens: null };
    change(deps, 'budget', { ticket_tokens: req.ticket === undefined ? was.ticket_tokens : req.ticket, day_tokens: req.day === undefined ? was.day_tokens : req.day, month_usd: req.month === undefined ? was.month_usd ?? null : req.month });
    return c.json(usageView(deps, { range: '7d' }));
  });
}
