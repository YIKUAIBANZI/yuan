import type { Hono } from 'hono';
import { z } from 'zod';
import type { Ledger } from '../ledger/db.ts';
import { history, type Artifact } from '../versions/index.ts';
import { rollbackArtifact } from '../versions/rollback.ts';

const artifact = z.string().regex(/^(skill|prompt):[^/\\\r\n]+$/, '对象写成 skill:名字 或 prompt:名字').refine((a) => !a.split(':')[1]?.startsWith('.'), '名字不能以点开头');
const query = z.object({ artifact });
const rollbackBody = z.object({ artifact, version: z.number().int().positive() });

export function mountVersions(app: Hono, deps: { dataDir: string; ledger: Ledger }): void {
  const { dataDir, ledger } = deps;
  app.get('/api/versions', (c) => {
    const q = query.safeParse({ artifact: c.req.query('artifact') });
    if (!q.success) return c.json({ error: q.error.issues.map((i) => i.message).join('；') }, 400);
    return c.json({ versions: history(ledger, q.data.artifact as Artifact) });
  });
  app.post('/api/versions/rollback', async (c) => {
    const body = rollbackBody.safeParse(await c.req.json());
    if (!body.success) return c.json({ error: body.error.issues.map((i) => i.message).join('；') }, 400);
    try { return c.json({ version: rollbackArtifact(ledger, dataDir, body.data.artifact as Artifact, body.data.version) }); }
    catch (error) { return c.json({ error: error instanceof Error ? error.message : String(error) }, 404); }
  });
}
