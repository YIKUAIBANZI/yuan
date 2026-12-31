// 设置页「浏览器」：自带的那台开关，用独立环境还是本机哪个 Profile，独立环境的登录窗口，主人自己的 Chrome（开关、扩展连没连上），和按网站定的档（允许 / 每次询问 / 禁止），两台都照它。改完当场生效：闸门每次调用现读。
import type { Hono } from 'hono';
import { z } from 'zod';
import type { BrowserResponse, BrowserSites } from '@yuan/shared';
import { hostOf } from '../agent/mcp-browser.ts';
import { EXTENSION_DIR } from '../chrome/desk.ts';
import { INSTALL_HINT } from '../chrome/profiles.ts';
import type { Ledger } from '../ledger/db.ts';
import { change, type SettingsDeps } from './http.ts';
import { getSetting } from './store.ts';

const SERVER = 'browser';
const CHROME = 'chrome';
// 选了 Profile 时「元的浏览器」另起的那台；SERVER 那台独立环境照常开着，工人用它。
const PROFILE = 'profile';
const MODES: BrowserResponse['modes'] = [{ id: 'allow', label: '允许' }, { id: 'ask', label: '每次询问' }, { id: 'block', label: '禁止' }];

const site = z.string().transform((text, ctx) => hostOf(text) ?? (ctx.addIssue({ code: 'custom', message: `无法识别「${text}」，请输入网址，例如 taobao.com` }), z.NEVER));
// 开关、Profile 和网站权限各改各的，一次只带一样。
const body = z.strictObject({
  on: z.boolean().optional(),
  profile: z.string().nullable().optional(),
  chrome: z.boolean().optional(),
  sites: z.strictObject({ default: z.enum(['allow', 'ask']), rules: z.array(z.strictObject({ site, mode: z.enum(['allow', 'ask', 'block']) })) }).optional(),
}).refine((b) => Object.keys(b).length === 1);
const windowBody = z.strictObject({ open: z.boolean() });
const profileBody = z.strictObject({ action: z.enum(['connect', 'install']) });

const windowView = (open: boolean, refused: boolean, own: boolean): NonNullable<BrowserResponse['window']> =>
  ({ title: '元的浏览器', open, ...(open ? { state: refused ? 'Google 不允许在此窗口登录，请改用「你的 Chrome」' : '窗口打开期间，元不能使用', ...(refused && { warn: true as const }), action: '关闭窗口' } : own && { action: '登录网站' }) });

export const sitesOf = (ledger: Pick<Ledger, 'db'>): BrowserSites => getSetting(ledger, 'browser.sites') ?? { default: 'allow', rules: [] };

/** 打不开浏览器：open 说找不到这个应用，第一行就是原因。 */
const openFailed = (e: { stderr?: string; message: string }) => (e.stderr || e.message).split('\n')[0];

export function mountBrowser(app: Hono, deps: Pick<SettingsDeps, 'mcp' | 'ledger' | 'live' | 'emit' | 'browserWindow' | 'chrome' | 'profiles' | 'mac'>): void {
  // 只有真入口带自带浏览器；测试和看板 e2e 的 core 没有，这一页就不出。
  const server = () => deps.mcp.servers().find((s) => s.name === SERVER && 'builtin' in s.spec);
  const changed = () => deps.emit({ type: 'settings.changed', data: { key: 'browser' } });
  // 扩展装上、Chrome 关掉：开着的设置页自己变。
  deps.chrome?.onChange(changed);
  deps.profiles?.onChange(changed);
  const chromeView = (): BrowserResponse['chrome'] => {
    const s = deps.mcp.servers().find((x) => x.name === CHROME && 'builtin' in x.spec);
    if (!s || !deps.chrome) return undefined;
    const ok = deps.chrome.connected;
    return { title: '你的 Chrome', label: '使用你已登录的账号', on: s.state !== 'off', ...(s.why && { why: s.why }),
      ...(s.state !== 'off' && { link: { label: 'Chrome 扩展', ok, ...(ok ? { state: '已连接' } : { state: '未连接', action: '安装', hint: INSTALL_HINT }) } }) };
  };
  const view = (): BrowserResponse => {
    const s = server();
    const picked = deps.profiles && deps.profiles.value !== null;
    const down = picked && s?.state === 'on' ? deps.mcp.servers().find((x) => x.name === PROFILE && x.state === 'failed') : undefined;
    const why = down?.why ?? s?.why;
    return { state: down ? 'failed' : s?.state === 'on' ? 'on' : s?.state === 'failed' ? 'failed' : 'off', ...(why && { why }), sites: sitesOf(deps.ledger), modes: MODES, other: '其他网站', hint: '输入网址，例如 taobao.com',
      ...(deps.browserWindow && { window: windowView(deps.browserWindow.isOpen(), deps.browserWindow.refused(), !picked) }), ...(deps.profiles && { profile: deps.profiles.view() }), chrome: chromeView() };
  };

  /** 选了 Profile、元的浏览器又开着，才连那一台。 */
  const syncProfile = async () => {
    if (!deps.profiles) return;
    if (deps.profiles.value !== null && server()?.state !== 'off') await deps.mcp.connect(PROFILE); else await deps.mcp.disconnect(PROFILE);
  };

  app.get('/api/settings/browser', (c) => (server() ? c.json(view()) : c.json({ error: '没有自带浏览器' }, 404)));
  app.put('/api/settings/browser', async (c) => {
    if (!server()) return c.json({ error: '没有自带浏览器' }, 404);
    const parsed = body.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: parsed.error.issues.find((i) => i.code === 'custom')?.message ?? '参数无效' }, 400);
    const { on, sites, chrome, profile } = parsed.data;
    if (sites) {
      // 同一个网站写了两行，留后写的那行。
      change(deps, 'browser.sites', { default: sites.default, rules: [...new Map(sites.rules.map((r) => [r.site, r])).values()] });
    } else if (profile !== undefined) {
      const { profiles } = deps;
      if (!profiles) return c.json({ error: '没有这一项' }, 404);
      if (profile === profiles.value) return c.json(view());
      if (profile !== null && !profiles.has(profile)) return c.json({ error: '找不到这个 Profile，请刷新列表' }, 400);
      if (deps.browserWindow?.isOpen()) return c.json({ error: '请先关闭登录窗口' }, 409);
      if (profiles.desk.using !== undefined) return c.json({ error: `「${profiles.desk.using}」正在使用元的浏览器，请等它完成` }, 409);
      change(deps, 'browser.profile', profile);
      profiles.switched();
      await syncProfile();
      changed();
    } else {
      if (chrome !== undefined && !chromeView()) return c.json({ error: '没有这一项' }, 404);
      const name = chrome === undefined ? SERVER : CHROME;
      if (chrome ?? on) await deps.mcp.connect(name); else await deps.mcp.disconnect(name);
      if (name === SERVER) await syncProfile();
      changed();
    }
    return c.json(view());
  });
  app.post('/api/settings/browser/profile', async (c) => {
    const { profiles } = deps;
    if (!profiles || profiles.value === null) return c.json({ error: '没有这一项' }, 404);
    const parsed = profileBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '参数无效' }, 400);
    if (!profiles.has(profiles.value)) return c.json({ error: '找不到这个 Profile' }, 400);
    const why = await profiles.act(parsed.data.action).then(() => undefined, openFailed);
    return why === undefined ? c.json(view()) : c.json({ error: why }, 500);
  });
  // 在选中的 Profile 里打开的那一页，靠它认出是哪条线；口令对得上才有，不用登录看板。
  app.get('/profile/:token', (c) => {
    const page = deps.profiles?.page(c.req.param('token'));
    return page === undefined ? c.notFound() : c.html(page);
  });
  app.post('/api/settings/browser/extension', async (c) => {
    if (!chromeView()) return c.json({ error: '没有这一项' }, 404);
    const why = await deps.mac.chrome.install(EXTENSION_DIR).then(() => undefined, openFailed);
    return why === undefined ? c.json(view()) : c.json({ error: why }, 500);
  });
  // 开之前叫元那台关掉浏览器放出资料夹（没连着就是一句「没有这个工具」，不碍事）。窗口没了（主人自己关的也算）推一下让页面刷新。
  app.post('/api/settings/browser/window', async (c) => {
    const w = deps.browserWindow;
    if (!server() || !w) return c.json({ error: '没有自带浏览器' }, 404);
    const parsed = windowBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: '参数无效' }, 400);
    if (!parsed.data.open) await w.close();
    else if (deps.profiles && deps.profiles.value !== null) return c.json({ error: '选了 Profile，不用登录窗口' }, 409);
    else {
      // 没装 Chrome、资料夹被别的 Chrome 占着：把原因回给页面。Playwright 的报错后面跟一长串调用日志，只要第一行。
      const why = await w.open(() => deps.mcp.call(SERVER, 'browser_close', {}), changed, changed)
        .then(() => undefined, (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\n[\s\S]*/, '').slice(0, 160));
      if (why !== undefined) return c.json({ error: why }, 500);
    }
    changed();
    return c.json(view());
  });
}
