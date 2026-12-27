import type { Hono } from 'hono';
import { z } from 'zod';
import type { Intro } from '../intro/run.ts';

const run = z.strictObject({ sources: z.array(z.enum(['rules', 'claude', 'codex', 'notes', 'mail'])).min(1) });
// 记忆条目只能一行。
const fix = z.strictObject({ text: z.string().trim().min(1).refine((s) => !/[\r\n]/.test(s)) });

// 看板上的初识：这台电脑上有哪几路、读到哪了、读来的条目；点开始、认、划、改。
export function mountIntro(app: Hono, deps: { intro: Intro }): void {
  const { intro } = deps;
  app.get('/api/intro', (c) => c.json(intro.view()));

  app.post('/api/intro/run', async (c) => {
    const p = run.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: 'sources 是 rules、claude、codex、notes、mail 里的几个' }, 400);
    const started = intro.start([...new Set(p.data.sources)]);
    return started ? c.json({ run: started }) : c.json({ error: '已经在读了' }, 409);
  });

  app.post('/api/intro/items/:id/confirm', (c) => {
    const r = intro.confirmFromBoard(c.req.param('id'));
    return r.ok ? c.json(r) : c.json({ error: r.text }, 404);
  });
  app.post('/api/intro/items/:id/strike', (c) => {
    const r = intro.strike(c.req.param('id'));
    return r.ok ? c.json(r) : c.json({ error: r.text }, 404);
  });
  app.put('/api/intro/items/:id', async (c) => {
    const p = fix.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: '只接受 text：一行字' }, 400);
    const r = intro.fixFromBoard(c.req.param('id'), p.data.text);
    return r.ok ? c.json(r) : c.json({ error: r.text }, 404);
  });
}
