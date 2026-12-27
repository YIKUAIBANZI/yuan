import type { LearnedResponse, LearnedView } from '@yuan/shared';
import type { Hono } from 'hono';
import { recentLearned, settleLearned, type SettleAs, type SettleDeps } from './learned.ts';

const ACTIONS: readonly SettleAs[] = ['undo', 'approve', 'reject'];

export function mountLearned(app: Hono, deps: SettleDeps & { now?: () => Date }): void {
  const now = deps.now ?? (() => new Date());
  // 了结过的还列着让主人看见学过什么，但不再给动作。
  app.get('/api/learned', (c) => {
    const rows = recentLearned(deps.ledger, now());
    const items = [...rows.filter((r) => !r.settled_at), ...rows.filter((r) => r.settled_at)]
      .map((r): LearnedView => ({ id: r.id, kind: r.kind, artifact: r.artifact, line: r.line, action: r.settled_at ? null : r.action, at: r.at }));
    return c.json({ items } satisfies LearnedResponse);
  });
  app.post('/api/learned/:id/:as', (c) => {
    const as = c.req.param('as') as SettleAs; const id = Number(c.req.param('id'));
    if (!ACTIONS.includes(as) || !Number.isInteger(id)) return c.json({ error: '没有这一条' }, 404);
    const r = settleLearned(deps, id, as);
    return 'error' in r ? c.json({ error: r.error }, r.status) : c.json(r);
  });
}
