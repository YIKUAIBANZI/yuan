// 设置 → 通用 → 怎么称呼你：人设后面跟的那一行用它。
import type { Hono } from 'hono';
import { z } from 'zod';
import type { OwnerResponse } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { change, type SettingsDeps } from './http.ts';
import { getSetting } from './store.ts';

const ownerBody = z.strictObject({ name: z.string().trim().max(20) });

export const ownerName = (ledger: Pick<Ledger, 'db'>): string => getSetting(ledger, 'owner.name') ?? '';

export function mountOwner(app: Hono, deps: SettingsDeps): void {
  const view = (): OwnerResponse => ({ name: ownerName(deps.ledger) });
  app.get('/api/settings/owner', (c) => c.json(view()));
  app.put('/api/settings/owner', async (c) => {
    const body = ownerBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '称呼最多 20 个字' }, 400);
    change(deps, 'owner.name', body.data.name);
    return c.json(view());
  });
}
