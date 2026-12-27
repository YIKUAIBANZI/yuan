import type { Hono } from 'hono';
import { z } from 'zod';
import type { PulseView } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import type { Pulse } from '../pulse/pulse.ts';
import { pulseView } from '../pulse/store.ts';
import { change, type SettingsDeps } from '../settings/http.ts';

const patch = z.strictObject({ enabled: z.boolean() });

// 看板上后台那一拍：看开没开、今天几条、最近起过的几次；能开关，能点一下现在就看一眼。
export function mountPulse(app: Hono, deps: Pick<SettingsDeps, 'live' | 'emit'> & { ledger: Ledger; pulse: Pulse }): void {
  const { ledger, live } = deps;
  const view = (): PulseView => pulseView(ledger, live.config.timezone, new Date());

  app.get('/api/pulse', (c) => c.json(view()));

  // 和设置页同一个写法：记进设置改动、能撤，开关推 pulse.updated 由 change 统一做。
  app.patch('/api/pulse', async (c) => {
    const p = patch.safeParse(await c.req.json().catch(() => null));
    if (!p.success) return c.json({ error: '只接受 enabled（布尔）' }, 400);
    // 没设过算开：撤销要有个旧值可改回去。
    change(deps, 'pulse', p.data.enabled, 'owner', { before: true });
    return c.json(view());
  });

  app.post('/api/pulse/run', async (c) => {
    await deps.pulse.runNow();
    return c.json(view());
  });
}
