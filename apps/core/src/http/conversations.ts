import type { Hono } from 'hono';
import { z } from 'zod';
import type { Conversations, ConvError } from '../conversations/service.ts';

const open = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('side'), parent: z.string().min(1), task: z.string().trim().min(1).optional() }),
  z.strictObject({ kind: z.literal('agent'), agent: z.string().min(1), cwd: z.string().min(1) }),
]);
const patch = z.strictObject({
  title: z.string().trim().max(200).optional(), pinned: z.boolean().optional(), position: z.number().int().optional(),
  model: z.string().min(1).nullable().optional(), effort: z.string().min(1).nullable().optional(),
});
const failed = (r: unknown): r is ConvError => typeof r === 'object' && r !== null && 'error' in r;

export function mountConversations(app: Hono, convs: Conversations): void {
  app.get('/api/conversations', (c) => c.json(convs.list()));
  app.post('/api/conversations', async (c) => {
    const p = open.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: '要 {kind:"side",parent,task?} 或 {kind:"agent",agent,cwd}' }, 400);
    const r = convs.open(p.data);
    return failed(r) ? c.json({ error: r.error }, r.status) : c.json(r, 201);
  });
  app.patch('/api/conversations/:id', async (c) => {
    const p = patch.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: '只接受 title、pinned、position、model、effort' }, 400);
    const r = convs.patch(c.req.param('id'), p.data);
    return failed(r) ? c.json({ error: r.error }, r.status) : c.json(r);
  });
  app.post('/api/conversations/:id/archive', async (c) => {
    const r = await convs.archive(c.req.param('id'));
    return r ? c.json({ error: r.error }, r.status) : c.body(null, 204);
  });
}
