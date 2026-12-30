// 设置页「电脑操控」：自带那台的开关、两项系统权限（没给的当场去要）、操作前需要确认的应用（从本机装的里挑）。
// 改完当场生效：闸门每次调用现读这份名单。
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { z } from 'zod';
import type { ComputerApp, ComputerAppsResponse, ComputerPermission, ComputerResponse } from '@yuan/shared';
import type { AppList } from '../agent/mcp-computer.ts';
import { buildHelper, helperOf, runHelper } from '../computer/helper.ts';
import type { Ledger } from '../ledger/db.ts';
import { change, type SettingsDeps } from './http.ts';
import { getSetting, setSetting } from './store.ts';

const SERVER = 'computer';
const PERMISSIONS: { id: ComputerPermission['id']; label: string }[] = [{ id: 'screen', label: '屏幕录制' }, { id: 'accessibility', label: '辅助功能' }];
const BUNDLE = /^[A-Za-z0-9.-]+$/;

const app = z.strictObject({ bundle: z.string().min(1), name: z.string().min(1) });
// 开关和先问我的应用各改各的，一次只带一样。
const body = z.strictObject({ on: z.boolean().optional(), apps: z.array(app).optional() }).refine((b) => (b.on === undefined) !== (b.apps === undefined));

// 存密码的两个，主人没改过名单时先问。
const ASK_FIRST: ComputerApp[] = [{ bundle: 'com.apple.Passwords', name: '密码' }, { bundle: 'com.apple.keychainaccess', name: '钥匙串访问' }];
export const appsOf = (ledger: Pick<Ledger, 'db'>): ComputerApp[] => getSetting(ledger, 'computer.ask') ?? ASK_FIRST;
/** 闸门用的那份：每次现读；主人在进门卡上点「始终允许」就拿掉一个。 */
export const appList = (ledger: Ledger): AppList => ({
  list: () => appsOf(ledger),
  allow: (bundle) => { setSetting(ledger, 'computer.ask', appsOf(ledger).filter((x) => x.bundle !== bundle)); },
});

export function mountComputer(app: Hono, deps: Pick<SettingsDeps, 'dataDir' | 'mcp' | 'ledger' | 'live' | 'emit'>): void {
  // 只有真入口带这台；测试和看板 e2e 的 core 没有，这一页就不出。
  const server = () => deps.mcp.servers().find((s) => s.name === SERVER && 'builtin' in s.spec);
  const helper = helperOf(deps.dataDir);
  const view = async (): Promise<ComputerResponse> => {
    const s = server();
    const state = s?.state === 'on' ? 'on' : s?.state === 'failed' ? 'failed' : 'off';
    // 开着才有编好的助手可问；关着的不为查权限去编它。
    const granted = state === 'on' ? JSON.parse(await runHelper(helper, ['status'])) as Record<ComputerPermission['id'], boolean> : undefined;
    return {
      state, ...(s?.why && { why: s.why }),
      ...(granted && { permissions: PERMISSIONS.map((p) => (granted[p.id] ? { ...p, granted: true, state: '已授予' } : { ...p, granted: false, state: '未授予', action: '前往授权' })) }),
      line: '查看屏幕，操作这台 Mac 上的应用', apps: appsOf(deps.ledger), titles: { apps: '操作前需要确认的应用' },
    };
  };
  // 看板一次铺开整张列表，同一个图标几处同时要也只画一次；画过的留在盘上。
  const drawing = new Map<string, Promise<string>>();
  const icon = async (bundle: string): Promise<Buffer | undefined> => {
    const dir = join(deps.dataDir, 'run', 'app-icons'); const path = join(dir, `${bundle}.png`);
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true });
      // 电脑操控关着也要图标（选浏览器 Profile 那块面板用），那时助手可能还没编。
      const now = drawing.get(bundle) ?? buildHelper(deps.dataDir).then(() => runHelper(helper, ['icon', bundle, path])).finally(() => drawing.delete(bundle));
      drawing.set(bundle, now);
      if (await now === 'none') return undefined;
    }
    return readFileSync(path);
  };
  const missing = { error: '没有电脑操控' };

  app.get('/api/settings/computer', async (c) => (server() ? c.json(await view()) : c.json(missing, 404)));
  app.put('/api/settings/computer', async (c) => {
    if (!server()) return c.json(missing, 404);
    const parsed = body.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '参数无效' }, 400);
    const { on, apps } = parsed.data;
    if (apps) {
      // 同一个应用加了两次，留后加的那个。
      change(deps, 'computer.ask', [...new Map(apps.map((a) => [a.bundle, a])).values()]);
    } else {
      // 打开时第一次要现编助手，这个请求会等上十几秒。
      if (on) await deps.mcp.connect(SERVER); else await deps.mcp.disconnect(SERVER);
      deps.emit({ type: 'settings.changed', data: { key: 'computer' } });
    }
    return c.json(await view());
  });
  // 弹系统的授权框、打开系统设置那一栏；主人在那边点完，看板隔两秒重查就变。
  app.post('/api/settings/computer/permissions/:id/request', async (c) => {
    const id = c.req.param('id');
    if (server()?.state !== 'on' || !PERMISSIONS.some((p) => p.id === id)) return c.json(missing, 404);
    await runHelper(helper, ['request', id]);
    return c.json(await view());
  });
  app.get('/api/settings/computer/apps', async (c) => {
    if (server()?.state !== 'on') return c.json(missing, 404);
    return c.json({ apps: JSON.parse(await runHelper(helper, ['apps'])) as ComputerAppsResponse['apps'] } satisfies ComputerAppsResponse);
  });
  app.get('/api/settings/computer/apps/:bundle/icon', async (c) => {
    const bundle = c.req.param('bundle');
    if (!server()) return c.json(missing, 404);
    if (!BUNDLE.test(bundle)) return c.json({ error: '参数无效' }, 400);
    const png = await icon(bundle);
    return png ? c.body(new Uint8Array(png), 200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=604800' }) : c.json({ error: '没有这个应用' }, 404);
  });
}
