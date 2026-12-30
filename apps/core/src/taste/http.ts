import type { Hono } from 'hono';
import type { TasteResponse } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { tasteViews, vetoTaste } from './store.ts';

export function mountTaste(app: Hono, deps: { ledger: Ledger; timezone?: string }): void {
  const { ledger, timezone } = deps;
  app.get('/api/taste', (c) => c.json({ rules: tasteViews(ledger, timezone) } satisfies TasteResponse));
  app.post('/api/taste/:id/veto', (c) => vetoTaste(ledger, c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: '没有这条口味' }, 404));
}
