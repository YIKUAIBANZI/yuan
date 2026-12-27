import type { Hono } from 'hono';
import { z } from 'zod';
import type { Ledger } from '../ledger/db.ts';
import { METRICS } from '../metrics/defs.ts';
import { report } from '../metrics/report.ts';

const query = z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) })
  .refine((q) => Date.parse(q.from) < Date.parse(q.to), 'from 要早于 to');

// 会话由 /api/* 的看板中间件统一要求。
export function mountMetrics(app: Hono, deps: { ledger: Ledger }): void {
  app.get('/api/metrics', (c) => {
    const q = query.safeParse({ from: c.req.query('from'), to: c.req.query('to') });
    if (!q.success) return c.json({ error: q.error.issues.map((i) => i.message).join('；') }, 400);
    const values = report(deps.ledger, new Date(q.data.from), new Date(q.data.to));
    return c.json({ from: q.data.from, to: q.data.to, metrics: METRICS.map(({ key, label, unit }) => ({ key, label, unit, value: values[key] ?? null })) });
  });
}
