import type { Hono } from 'hono';
import { z } from 'zod';
import type { Routines } from '../bots/routines.ts';
import type { Bots, BotError } from '../bots/service.ts';
import type { Follow } from '../pulse/follow.ts';
import { openFolder } from './agent-page.ts';
import { lookBody } from '../settings/looks.ts';

const create = z.strictObject({ name: z.string().max(20), role: z.string().max(4000).optional() });
const patch = z.strictObject({
  notes:z.string().max(2000).optional(), checks:z.string().max(2000).optional(),
  name: z.string().max(20).optional(), role: z.string().max(4000).optional(),
  skills: z.array(z.string()).optional(), mcp: z.array(z.string()).optional(), worker: z.string().min(1).nullable().optional(),
  brain: z.strictObject({ brain: z.string().min(1), model: z.string().nullable(), effort: z.string().nullable() }).nullable().optional(),
  look: lookBody.optional(), pulse: z.boolean().optional(), folder: z.string().min(1).nullable().optional(),
});
const failed = (r: unknown): r is BotError => typeof r === 'object' && r !== null && 'error' in r;

export function mountBots(app: Hono, bots: Bots, openDir: (path: string) => void = openFolder): void {
  app.get('/api/bots', (c) => c.json(bots.list()));
  app.post('/api/bots', async (c) => {
    const p = create.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: '要 {name}，可带 role' }, 400);
    const r = await bots.create(p.data);
    if (failed(r)) return c.json({ error: r.error }, r.status);
    bots.wake();
    return c.json(r, 201);
  });
  app.patch('/api/bots/:id', async (c) => {
    const p = patch.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: '只接受 name、role、notes、checks、skills、mcp、worker、brain、look、pulse、folder' }, 400);
    const r = bots.patch(c.req.param('id'), p.data);
    return failed(r) ? c.json({ error: r.error }, r.status) : c.json(r);
  });
  app.post('/api/bots/:id/folder', (c) => {
    const r = bots.openable(c.req.param('id'));
    if (failed(r)) return c.json({ error: r.error }, r.status);
    openDir(r.path);
    return c.body(null, 204);
  });
  app.post('/api/bots/proposals/:id/approve', (c) => {
    const r = bots.approve(c.req.param('id'));
    if (failed(r)) return c.json({ error: r.error }, r.status);
    bots.wake();
    return c.json(r);
  });
  app.post('/api/bots/proposals/:id/reject', (c) => {
    const r = bots.reject(c.req.param('id'));
    return r ? c.json({ error: r.error }, r.status) : c.body(null, 204);
  });
  app.post('/api/bots/:id/retire', async (c) => {
    const r = await bots.retire(c.req.param('id'));
    return r ? c.json({ error: r.error }, r.status) : c.body(null, 204);
  });
}

/** 主人点「现在看一眼」：看完才回。 */
export function mountFollow(app: Hono, bots: Bots, follow: Pick<Follow, 'runNow'>): void {
  app.post('/api/bots/:id/pulse/run', async (c) => {
    const id = c.req.param('id');
    if (!bots.live(id)) return c.json({ error: '没有这个 bot' }, 404);
    await follow.runNow(id);
    return c.json(bots.get(id));
  });
}

/** 专岗提议的定时：卡上的三个动作。 */
export function mountRoutines(app: Hono, routines: Routines): void {
  app.post('/api/bots/routines/:id/add', (c) => {
    const r = routines.add(c.req.param('id'));
    return failed(r) ? c.json({ error: r.error }, r.status) : c.json(r);
  });
  app.post('/api/bots/routines/:id/try', (c) => {
    const r = routines.try(c.req.param('id'));
    return r ? c.json({ error: r.error }, r.status) : c.body(null, 202);
  });
  app.post('/api/bots/routines/:id/reject', (c) => {
    const r = routines.reject(c.req.param('id'));
    return r ? c.json({ error: r.error }, r.status) : c.body(null, 204);
  });
}
