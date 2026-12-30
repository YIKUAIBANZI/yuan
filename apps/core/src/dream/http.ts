import type { Hono } from 'hono';
import { settleLearned, type SettleAs, type SettleDeps } from './learned.ts';

const ACTIONS: readonly SettleAs[] = ['undo', 'approve', 'reject'];

export function mountLearned(app: Hono, deps: SettleDeps): void {
  app.post('/api/learned/:id/:as', (c) => {
    const as = c.req.param('as') as SettleAs; const id = Number(c.req.param('id'));
    if (!ACTIONS.includes(as) || !Number.isInteger(id)) return c.json({ error: '没有这一条' }, 404);
    const r = settleLearned(deps, id, as);
    return 'error' in r ? c.json({ error: r.error }, r.status) : c.json(r);
  });
}
