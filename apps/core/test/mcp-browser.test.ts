import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium, type BrowserContext } from 'playwright';
import { expect, it, vi } from 'vitest';
import { browserBuiltin, browserGuard, browserWindow, hostOf, profileOf, siteOf, stageUploads } from '../src/agent/mcp-browser.ts';
import { chromeBuiltin } from '../src/agent/mcp-chrome.ts';
import { uploadsDir } from '../src/workers/sandbox.ts';
import { browserRig, rules, toolEnv } from './browser-rig.ts';

// 假窗口：close() 时发 close 事件，和 Playwright 的 BrowserContext 一样。
function fakeLaunch(opts: { fail?: boolean; order?: string[] } = {}) {
  const wins: EventEmitter[] = [];
  const dirs: string[] = [];
  const launch = async (dir: string) => {
    opts.order?.push('launch');
    if (opts.fail) throw new Error('没装 Chrome');
    dirs.push(dir);
    const ee = new EventEmitter(); wins.push(ee);
    return { close: async () => { ee.emit('close'); }, on: (e: 'close', fn: () => void) => ee.on(e, fn) };
  };
  return { launch, wins, dirs };
}

it('主人写整网址、大写、带 www、光主机名，都取到主机名；about:blank 这类取不到', () => {
  expect(hostOf('https://example.com/a/b?q=1')).toBe('example.com');
  expect(hostOf('HTTPS://Example.COM/Path')).toBe('example.com');
  expect(hostOf('https://www.example.com')).toBe('www.example.com');
  expect(hostOf('Example.com')).toBe('example.com');
  expect(hostOf('  example.com/x ')).toBe('example.com');
  expect(hostOf('about:blank')).toBeUndefined();
});

it('写 example.com：它和子域都算，notexample.com 不算', () => {
  const sites = rules([['example.com', 'block']]);
  expect(siteOf('example.com', sites)).toEqual({ key: 'example.com', mode: 'block' });
  expect(siteOf('docs.example.com', sites)).toEqual({ key: 'example.com', mode: 'block' });
  expect(siteOf('notexample.com', sites)).toEqual({ key: 'notexample.com', mode: 'allow' });
});

it('两条都中取更长的；都不中按默认档，各主机各算一处', () => {
  const sites = rules([['example.com', 'block'], ['docs.example.com', 'ask']], 'ask');
  expect(siteOf('a.docs.example.com', sites)).toEqual({ key: 'docs.example.com', mode: 'ask' });
  expect(siteOf('blog.example.com', sites)).toEqual({ key: 'example.com', mode: 'block' });
  expect(siteOf('other.org', sites)).toEqual({ key: 'other.org', mode: 'ask' });
  expect(siteOf('x.other.org', sites).key).toBe('x.other.org');
});

it('自带浏览器有窗口，用 banzmolt 的独立资料夹，保留旧资料夹', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-browser-'));
  const oldProfile = join(dataDir, 'browser', 'profile');
  mkdirSync(oldProfile, { recursive: true });
  writeFileSync(join(oldProfile, 'keep'), 'old profile');
  const b = browserBuiltin(dataDir, () => rules([]), browserWindow(profileOf(dataDir), fakeLaunch().launch));
  expect(profileOf(dataDir)).toBe(join(dataDir, 'browser', 'banzmolt'));
  expect(b.args).not.toContain('--headless');
  expect(b.args).not.toContain('--isolated');
  expect(b.args[b.args.indexOf('--browser') + 1]).toBe('chrome');
  expect(b.args[b.args.indexOf('--user-data-dir') + 1]).toBe(profileOf(dataDir));
  expect(readFileSync(join(oldProfile, 'keep'), 'utf8')).toBe('old profile');
});

it('MCP 配置明确有头、去掉两种假钥匙串参数，本机 CLI 能读配置并列出工具', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-browser-'));
  const b = browserBuiltin(dataDir, () => rules([]), browserWindow(profileOf(dataDir), fakeLaunch().launch));
  expect(b.args).toContain('--config');
  const config = JSON.parse(readFileSync(b.args[b.args.indexOf('--config') + 1] as string, 'utf8'));
  expect(config).toMatchObject({ browser: { launchOptions: {
    headless: false,
    ignoreDefaultArgs: expect.arrayContaining(['--use-mock-keychain', '--password-store=basic']),
  } } });
  // 真 CLI 只握手、列工具，不启动 Chrome，也不碰主人的资料夹。
  const client = new Client({ name: 'yuan-browser-test', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: b.command, args: b.args, stderr: 'pipe' }));
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('browser_navigate');
  } finally { await client.close(); }
});

it('登录窗口也用 banzmolt 和系统钥匙串，保留原来的窗口设置', async () => {
  const ctx = Object.assign(new EventEmitter(), { pages: () => [], close: async () => { ctx.emit('close'); } });
  const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(ctx as unknown as BrowserContext);
  const dir = profileOf(mkdtempSync(join(tmpdir(), 'yuan-browser-')));
  const win = browserWindow(dir);
  try {
    await win.open(async () => undefined, () => undefined);
    expect(launch).toHaveBeenCalledWith(dir, expect.objectContaining({
      channel: 'chrome', headless: false, viewport: null,
      ignoreDefaultArgs: expect.arrayContaining(['--enable-automation', '--use-mock-keychain', '--password-store=basic']),
    }));
    await win.close();
    expect(win.isOpen()).toBe(false);
  } finally { launch.mockRestore(); }
});

it('登录窗口开着：去哪都拦，连回上一页也拦；主人关了窗口按网站规则判', async () => {
  const f = fakeLaunch();
  const win = browserWindow('/p', f.launch);
  const guard = browserGuard(() => rules([['bad.com', 'block']]), win);
  const nav = { url: 'https://a.com/' };
  expect(guard('browser_navigate', nav, undefined, undefined)).toEqual({ key: 'a.com', host: 'a.com' });
  await win.open(async () => undefined, () => undefined);
  const blocked = { key: '', block: '主人正在元的浏览器里登录，关了窗口再用' };
  expect(guard('browser_navigate', nav, undefined, undefined)).toEqual(blocked);
  expect(guard('browser_navigate_back', {}, 'https://a.com/', undefined)).toEqual(blocked);
  f.wins[0]?.emit('close');
  expect(guard('browser_navigate', nav, undefined, undefined)).toEqual({ key: 'a.com', host: 'a.com' });
  expect(guard('browser_navigate', { url: 'https://bad.com/' }, undefined, undefined)).toMatchObject({ block: expect.stringContaining('bad.com') });
});

it('登录窗口：先放出资料夹再起窗口，用的是资料夹；开着时再开不起第二扇；起不来就回到关着', async () => {
  const order: string[] = [];
  const f = fakeLaunch({ order });
  const win = browserWindow('/p', f.launch);
  const opening = win.open(async () => { order.push('release'); }, () => undefined);
  expect(win.isOpen()).toBe(true);
  await opening;
  await win.open(async () => { order.push('release2'); }, () => undefined);
  expect(order).toEqual(['release', 'launch']);
  expect(f.dirs).toEqual(['/p']);
  await win.close();
  expect(win.isOpen()).toBe(false);

  const bad = browserWindow('/p', fakeLaunch({ fail: true }).launch);
  await expect(bad.open(async () => undefined, () => undefined)).rejects.toThrow('没装 Chrome');
  expect(bad.isOpen()).toBe(false);
});

it('资料夹释放完成前不启动登录窗口，也不许 MCP 抢开；释放失败不启动', async () => {
  const f = fakeLaunch();
  const win = browserWindow('/p', f.launch);
  const guard = browserGuard(() => rules([]), win);
  let release!: () => void;
  const opening = win.open(() => new Promise<void>((resolve) => { release = resolve; }), () => undefined);
  expect(f.dirs).toEqual([]);
  expect(guard('browser_navigate', { url: 'https://a.com' }, undefined, undefined)).toMatchObject({ block: expect.stringContaining('登录') });
  await win.open(async () => undefined, () => undefined);
  expect(f.dirs).toEqual([]);
  release();
  await opening;
  expect(f.dirs).toEqual(['/p']);
  await win.close();
  await expect(win.open(async () => { throw new Error('释放失败'); }, () => undefined)).rejects.toThrow('释放失败');
  expect(f.dirs).toEqual(['/p']);
  expect(win.isOpen()).toBe(false);
});

it('tabs 按实际目标检查，拒绝未知协议、伪造 select 和未适配工具', async () => {
  const { browserRig, toolEnv } = await import('./browser-rig.ts');
  const { hub, calls, dataDir } = await browserRig(rules([['bad.com', 'block']]));
  try {
    for (const url of ['https://bad.com/', 'file:///tmp/a', 'javascript:1', 'data:text/html,x', 'custom://ok.com']) {
      expect(hub.gate('browser', 'browser_tabs', { action: 'new', url })?.block).toBeTruthy();
      expect(hub.gate('browser', 'browser_navigate', { url })?.block).toBeTruthy();
    }
    await hub.call('browser', 'browser_tabs', { action: 'list' });
    expect(hub.gate('browser', 'browser_tabs', { action: 'select', index: 0 })).toBeNull();
    for (const index of [1, 9]) {
      expect(hub.gate('browser', 'browser_tabs', { action: 'select', index, url: 'https://ok.com' })?.block).toBeTruthy();
    }
    expect(hub.gate('browser', 'browser_tabs', { action: 'select', index: 1 })?.block).toContain('bad.com');
    for (const name of ['browser_evaluate', 'browser_network_request', 'browser_future']) {
      expect(hub.tools(toolEnv()).some((t) => t.name.endsWith(name))).toBe(false);
      expect((await hub.call('browser', name, {})).isError).toBe(true);
    }
    expect(calls()).toHaveLength(1);
    const select = { action: 'select', index: 0 };
    hub.gate('browser', 'browser_tabs', select);
    writeFileSync(join(dataDir, 'changed'), '');
    expect((await hub.call('browser', 'browser_tabs', select)).isError).toBe(true);
    expect(calls().map((c) => c.args.action)).toEqual(['list', 'list']);
  } finally { await hub.close(); }
});

it('上传、确认与取消分流，敏感读取和付款不听只读提示', async () => {
  const { gateOf, gateOfCall } = await import('../src/agent/mcp-gate.ts');
  const call = (name: string, args: object) => gateOfCall({ name, gate: null }, args, undefined);
  expect(gateOfCall({ name: 'browser_handle_dialog', gate: null }, { accept: true }, '### Modal state\n确认付款')).toBe('spend');
  expect(gateOfCall({ name: 'browser_click', gate: null }, { target: 'e1' }, '- button [ref=e1]')).toBe('external_send');
  expect(call('browser_file_upload', { paths: ['/tmp/a'] })).toBe('external_send');
  expect(call('browser_file_upload', {})).toBeNull();
  expect(call('browser_handle_dialog', { accept: true })).toBe('external_send');
  expect(call('browser_handle_dialog', { accept: true, effect: 'none' })).toBeNull();
  expect(gateOfCall({ name: 'browser_handle_dialog', gate: null }, { accept: true, effect: 'none' }, '### Modal state\n确认付款')).toBe('spend');
  expect(call('browser_handle_dialog', { accept: false })).toBeNull();
  for (const name of ['get_cookies', 'read_storage_state', 'browser_network_request', 'run_code_unsafe']) {
    expect(gateOf({ name, readOnly: true, forced: false })).toBe('external_send');
  }
  expect(gateOf({ name: 'payOrder', readOnly: true, forced: true })).toBe('spend');
});

it('在网页里打字回车：元说是搜索、跟网页里的 AI 说话就直接做，不出卡；说会发出去、看不出来才出；没说退回去补', async () => {
  const { browserRig, toolEnv } = await import('./browser-rig.ts');
  const { hub, asks, calls } = await browserRig(rules([]), false);
  try {
    const run = async (name: string, args: object, env = toolEnv()) => {
      const tool = hub.tools(env).find((t) => t.name === `mcp__browser__${name}`);
      const r = await tool?.execute('1' as never, args as never, undefined as never) as { content: { text: string }[] };
      return r.content[0]?.text ?? '';
    };
    await run('browser_navigate', { url: 'https://ok.com/' });
    expect(await run('browser_press_key', { key: 'Enter' })).toContain('没写 effect');
    expect(asks).toEqual([]);
    await run('browser_press_key', { key: 'Enter', effect: 'none' });
    expect(asks).toEqual([]);
    // effect 是给闸门看的，Playwright 不认识它。
    expect(calls().at(-1)).toEqual({ tool: 'browser_press_key', args: { key: 'Enter' } });
    expect(await run('browser_press_key', { key: 'Enter', effect: 'send' })).toContain('没有执行');
    expect(await run('browser_press_key', { key: 'Enter', effect: 'unsure', asked: '按吧' }, toolEnv(() => true))).toContain('没有执行');
    expect(asks).toHaveLength(2);
  } finally { await hub.close(); }
});

it('释放返回错误时不抢资料夹', async () => {
  const f = fakeLaunch();
  const w = browserWindow('/p', f.launch);
  await expect(w.open(async () => ({ isError: true, text: '释放失败' }), () => undefined)).rejects.toThrow('释放失败');
  expect(w.isOpen()).toBe(false);
  expect(f.dirs).toEqual([]);
});

it('停止后不再投递，审批中的目标变化或参数变化不能沿用许可', async () => {
  const { browserRig, toolEnv } = await import('./browser-rig.ts');
  const { hub, calls } = await browserRig(rules([]));
  try {
    const env = toolEnv();
    const controller = new AbortController();
    controller.abort();
    const stopped = hub.tools({ ...env, turn: { ...env.turn, signal: controller.signal } }).find((t) => t.name.endsWith('browser_navigate'));
    if (!stopped) throw new Error('没有导航工具');
    await stopped.execute('1', { url: 'https://ok.com/' } as never);
    expect(calls()).toEqual([]);
    await hub.call('browser', 'browser_navigate', { url: 'https://ok.com/' });
    const args = { target: 'e4' };
    expect(hub.gate('browser', 'browser_click', args)?.floor).toBe('external_send');
    await hub.call('browser', 'browser_navigate', { url: 'https://other.com/' });
    expect((await hub.call('browser', 'browser_click', args)).isError).toBe(true);
    const key = { key: 'Enter', effect: 'send' };
    hub.gate('browser', 'browser_press_key', key);
    expect((await hub.call('browser', 'browser_press_key', { ...key, key: 'Space' })).isError).toBe(true);
    expect(calls().map((c) => c.tool)).toEqual(['browser_navigate', 'browser_navigate']);
  } finally { await hub.close(); }
});

it.runIf(process.platform === 'darwin')('元自己的 Chrome 由助手代起，参数原样传过去；core 启动时不编助手；页面里带上光标', () => {
  const dataDir = mkdtempSync(join(tmpdir(), "yuan-it's-"));
  const b = browserBuiltin(dataDir, () => rules([]), browserWindow(profileOf(dataDir), fakeLaunch().launch));
  const { executablePath } = JSON.parse(readFileSync(b.args[b.args.indexOf('--config') + 1] as string, 'utf8')).browser.launchOptions;
  const helper = join(dataDir, 'run', 'computer-helper');
  expect(existsSync(helper)).toBe(false);
  // 比源码新的助手已经在了，不现编。
  writeFileSync(helper, '#!/bin/sh\nprintf "%s|" "$@"\n', { mode: 0o755 });
  expect(execFileSync(executablePath, ['--user-data-dir=/a b', 'about:blank'], { encoding: 'utf8' })).toBe('--user-data-dir=/a b|about:blank|');
  expect(readFileSync(b.args[b.args.indexOf('--init-script') + 1] as string, 'utf8')).toContain('attachShadow');
});

// —— 元自己传文件 ——
async function uploadRig(o: { allow?: boolean; onAsk?: () => void; name?: string } = {}) {
  let dataDir = '';
  const b = await browserRig(rules([]), o.allow ?? true, undefined, { stage: (paths, id) => stageUploads(dataDir, paths, id), ...(o.name && { name: o.name }) }, o.onAsk);
  dataDir = b.dataDir;
  // 像真的 Playwright：只读得到自己的 output-dir。
  writeFileSync(join(dataDir, 'allowed-root'), join(dataDir, 'run', 'browser'));
  const run = async (name: string, args: object = {}) => {
    const tool = b.hub.tools(toolEnv()).find((t) => t.name === `mcp__${o.name ?? 'browser'}__${name}`);
    if (!tool) throw new Error(`没有工具 ${name}`);
    const r = await tool.execute('1' as never, args as never, undefined as never) as { content: { text: string }[] };
    return r.content[0]?.text ?? '';
  };
  const mine = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-up-')));
  const file = (name: string, body = '主人的内容') => { const p = join(mine, name); writeFileSync(p, body); return p; };
  const uploads = () => b.calls().filter((c) => c.tool.startsWith('browser_file_upload'));
  const flag = (name: string, body = '') => writeFileSync(join(dataDir, name), body);
  await run('browser_navigate', { url: 'https://ok.com/' });
  return { ...b, run, mine, file, uploads, flag };
}

it.each([
  ['不存在的文件', (mine: string) => join(mine, '没有.csv')],
  ['目录', (mine: string) => mine],
  ['密钥文件', (mine: string) => { writeFileSync(join(mine, '.env'), 'K=1'); return join(mine, '.env'); }],
])('要传%s：不出卡、浏览器没收到，话里带路径', async (_what, make) => {
  const b = await uploadRig();
  try {
    const path = make(b.mine);
    const out = await b.run('browser_file_upload', { paths: [path] });
    expect(out).toContain('没有上传');
    expect(out).toContain(path.endsWith('.env') ? '密钥' : path);
    expect(b.asks).toEqual([]);
    expect(b.uploads()).toEqual([]);
  } finally { await b.hub.close(); }
});

it('上传：卡上写着网站和原路径，批了以后浏览器收到的是它读得到的那份副本，内容一样', async () => {
  const b = await uploadRig();
  try {
    const path = b.file('结果.csv');
    expect(await b.run('browser_file_upload', { paths: [path] })).not.toContain('没有');
    expect(b.asks).toHaveLength(1);
    expect(b.asks[0]?.detail).toContain(`往 ok.com 上传 ${path}`);
    const [sent] = b.uploads()[0]?.args.paths as [string];
    expect(sent.startsWith(join(b.dataDir, 'run', 'browser', 'uploads'))).toBe(true);
    expect(readFileSync(sent, 'utf8')).toBe('主人的内容');
  } finally { await b.hub.close(); }
});

it('出卡以后原文件改了：传出去的还是主人批的那份', async () => {
  let path = '';
  const b = await uploadRig({ onAsk: () => writeFileSync(path, '批完又改的') });
  try {
    path = b.file('a.txt', '批的那份');
    await b.run('browser_file_upload', { paths: [path] });
    const [sent] = b.uploads()[0]?.args.paths as [string];
    expect(readFileSync(sent, 'utf8')).toBe('批的那份');
  } finally { await b.hub.close(); }
});

it('主人不批上传：浏览器没收到', async () => {
  const b = await uploadRig({ allow: false });
  try {
    expect(await b.run('browser_file_upload', { paths: [b.file('a.txt')] })).toContain('没有执行');
    expect(b.asks).toHaveLength(1);
    expect(b.uploads()).toEqual([]);
  } finally { await b.hub.close(); }
});

it('传到一半断了：不带 paths 关掉选择框不用批，接着能读快照', async () => {
  const b = await uploadRig();
  try {
    b.flag('chooser-open');
    b.flag('upload-dies');
    expect(await b.run('browser_file_upload', { paths: [b.file('a.txt')] })).toContain('先不带 paths');
    expect(await b.run('browser_file_upload')).not.toContain('没有执行');
    expect(b.asks).toHaveLength(1);
    expect(b.uploads().at(-1)).toEqual({ tool: 'browser_file_upload', args: {} });
    expect(await b.run('browser_snapshot')).toContain('评论 12');
  } finally { await b.hub.close(); }
});

it('浏览器读不到那个位置（outside allowed roots）：说清没传上，不用重新列标签页就能接着看', async () => {
  const b = await uploadRig();
  try {
    b.flag('allowed-root', '/只读得到这里');
    expect(await b.run('browser_file_upload', { paths: [b.file('a.txt')] })).toContain('没有上传：浏览器读不到这个位置的文件');
    expect(await b.run('browser_snapshot')).toContain('评论 12');
  } finally { await b.hub.close(); }
});

it('没有选择框时不带 paths 调上传：不算错，之后能读快照', async () => {
  const b = await uploadRig();
  try {
    b.flag('no-chooser');
    const out = await b.run('browser_file_upload');
    expect(out).toContain('没有打开的文件选择框');
    expect(out).not.toContain('调用失败');
    expect(await b.run('browser_snapshot')).toContain('评论 12');
  } finally { await b.hub.close(); }
});

const seed = (root: string, name: string) => { mkdirSync(join(root, name, 'x'), { recursive: true }); writeFileSync(join(root, name, 'x', 'f'), name); };

it('主人的 Chrome 传文件用副本，放在它自己读得到的 run/chrome 下', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-chrome-up-'));
  const src = join(dataDir, 'a.txt'); writeFileSync(src, '内容');
  const [to] = chromeBuiltin(dataDir, () => rules([]), {} as never).stage?.([src], 'front') as [string];
  expect(to.startsWith(join(dataDir, 'run', 'chrome', 'uploads', 'front'))).toBe(true);
  expect(readFileSync(to, 'utf8')).toBe('内容');
});

it.each([
  ['元的浏览器', (d: string) => uploadsDir(d, 'front'), (d: string) => browserBuiltin(d, () => rules([]), browserWindow(profileOf(d), fakeLaunch().launch))],
  ['主人的 Chrome', (d: string) => join(d, 'run', 'chrome', 'uploads', 'front'), (d: string) => chromeBuiltin(d, () => rules([]), {} as never)],
])('%s：启动时清掉上次元自己传的副本，工单的副本不动', (_name, front, start) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-front-'));
  const root = join(front(dataDir), '..');
  seed(root, 'front'); seed(root, 'tkt-1');
  start(dataDir);
  expect(readdirSync(root)).toEqual(['tkt-1']);
  rmSync(dataDir, { recursive: true, force: true });
});

it('浏览器工具的说明里带着选路和怎么传文件', async () => {
  for (const name of ['browser', 'chrome']) {
    const b = await uploadRig({ name });
    try {
      const about = (tool: string) => b.hub.catalog().find((t) => t.name === tool)?.description;
      expect(about('browser_file_upload'), name).toContain('先点网页上的上传按钮');
      expect(about('browser_file_upload'), name).toContain('不带 paths 是关掉选择框');
      if (name === 'browser') {
        expect(about('browser_navigate')).toContain('官方命令行');
        expect(about('browser_file_upload')).toContain('官方命令行');
      }
    } finally { await b.hub.close(); }
  }
});
