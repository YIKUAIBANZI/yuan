import type { Hono } from 'hono';
import { z } from 'zod';
import type { MacResponse } from '@yuan/shared';
import { runningTurnId } from '../agent/turns.ts';
import { tasksRunning } from '../agent/status.ts';
import { change, type SettingsDeps } from './http.ts';
import { getSetting } from './store.ts';

const request = z.strictObject({ autostart: z.boolean().optional(), keep_awake: z.boolean().optional(), awake_plugged: z.boolean().optional() });

/** 看一次：干活时不休眠开着且元在干活就撑着；插电时不休眠开着就一直撑着。否则放手。 */
export function checkAwake(deps: Pick<SettingsDeps, 'ledger' | 'desktop'>): void {
  const busy = getSetting(deps.ledger, 'mac.keep_awake') === true && (tasksRunning(deps.ledger) > 0 || runningTurnId(deps.ledger) !== null);
  const plugged = getSetting(deps.ledger, 'mac.awake_plugged') === true;
  const { power } = deps.desktop;
  if (busy && !power.held('busy')) power.hold('busy');
  else if (!busy && power.held('busy')) power.release('busy');
  if (plugged && !power.held('plugged')) power.hold('plugged');
  else if (!plugged && power.held('plugged')) power.release('plugged');
}

export function startKeepAwake(deps: Pick<SettingsDeps, 'ledger' | 'desktop'>): () => void {
  // core 一起来就撑上，不等第一拍：开盖后马上能收消息。
  checkAwake(deps);
  const timer = setInterval(() => { try { checkAwake(deps); } catch { /* 下一拍再看 */ } }, 15000);
  return () => { clearInterval(timer); deps.desktop.power.release('busy'); deps.desktop.power.release('plugged'); };
}

export function mountMac(app: Hono, deps: SettingsDeps): void {
  const view = (): MacResponse => ({ autostart: deps.desktop.power.autostart(), keep_awake: { on: getSetting(deps.ledger, 'mac.keep_awake') === true, awake: deps.desktop.power.held('busy') }, awake_plugged: getSetting(deps.ledger, 'mac.awake_plugged') === true });
  app.get('/api/settings/mac', (c) => c.json(view()));
  app.put('/api/settings/mac', async (c) => {
    const body = request.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    if (body.data.autostart !== undefined) {
      try { deps.desktop.power.setAutostart(body.data.autostart); }
      catch (e) { return c.json({ error: e instanceof Error ? e.message : String(e) }, 400); }
    }
    if (body.data.keep_awake !== undefined) { change(deps, 'mac.keep_awake', body.data.keep_awake); checkAwake(deps); }
    if (body.data.awake_plugged !== undefined) { change(deps, 'mac.awake_plugged', body.data.awake_plugged); checkAwake(deps); }
    return c.json(view());
  });
}
