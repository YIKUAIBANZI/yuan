import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import { expect, it, vi } from 'vitest';
import { browserBuiltin, browserWindow, profileOf } from '../../src/agent/mcp-browser.ts';
import { everyOne, forAll } from './kit.ts';

type Deferred<T> = { resolve: (v: T) => void; reject: (e: Error) => void };
const flush = () => new Promise((r) => setImmediate(r));
// 「没有这个外部工具」是 MCP 浏览器本来就没开，算释放成功。
const RELEASES = [
  { ok: true, value: undefined }, { ok: true, value: { isError: false, text: 'closed' } }, { ok: true, value: { isError: true, text: '没有这个外部工具' } },
  { ok: false, value: { isError: true, text: '关不掉' } }, { ok: false, value: { isError: true } }, { ok: false, value: new Error('断了') },
];

it('任意先后的开窗、释放成败、启动成败、关窗：没释放成功就不启动，最后总能回到可开', async () => {
  const seen = { failedRelease: 0, failedLaunch: 0, doubleOpen: 0, launched: 0 };
  await forAll((d) => d.list((x) => ({ op: x.pick(['open', 'open', 'release', 'release', 'launch', 'launch', 'close', 'ownerCloses'] as const), pick: x.int(0, 5), ok: x.bool() }), 1, 14), async (ops) => {
    let releasing: Deferred<unknown> | undefined, launching: Deferred<unknown> | undefined;
    let win: EventEmitter | undefined;
    let state: 'idle' | 'releasing' | 'launching' | 'open' = 'idle';
    let launches = 0, closedCalls = 0, windows = 0, releases = 0;
    const w = browserWindow('/p', () => new Promise((resolve, reject) => { launches++; launching = { resolve: resolve as Deferred<unknown>['resolve'], reject }; }) as never);
    const pending: Promise<unknown>[] = [];
    for (const { op, pick, ok } of ops) {
      if (op === 'open') {
        if (state !== 'idle') seen.doubleOpen++;
        pending.push(w.open(() => new Promise((resolve, reject) => { releases++; releasing = { resolve, reject }; }), () => { closedCalls++; }).catch((e: unknown) => e));
        if (state === 'idle') state = 'releasing';
      } else if (op === 'release' && state === 'releasing') {
        const r = RELEASES[pick] as (typeof RELEASES)[number];
        const before = launches;
        if (r.value instanceof Error) releasing?.reject(r.value); else releasing?.resolve(r.value);
        await flush();
        expect(launches - before).toBe(r.ok ? 1 : 0);
        if (!r.ok) seen.failedRelease++;
        state = r.ok ? 'launching' : 'idle';
      } else if (op === 'launch' && state === 'launching') {
        if (ok) {
          const ee = new EventEmitter();
          win = ee; windows++; seen.launched++;
          launching?.resolve({ close: async () => { ee.emit('close'); }, on: (e: string, fn: () => void) => ee.on(e, fn) });
          state = 'open';
        } else { launching?.reject(new Error('没装 Chrome')); seen.failedLaunch++; state = 'idle'; }
      } else if (op === 'close' && state !== 'releasing' && state !== 'launching') {
        await w.close();
        state = 'idle';
      } else if (op === 'ownerCloses' && state === 'open') {
        win?.emit('close');
        state = 'idle';
      }
      await flush();
      expect(w.isOpen()).toBe(state !== 'idle');
    }
    expect(launches).toBeLessThanOrEqual(releases);
    expect(closedCalls).toBe(windows - (state === 'open' ? 1 : 0));
  }, { runs: 600 });
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(30);
});

it('两条启动路径都不用假钥匙串，且用同一个资料夹', async () => {
  const dirs = ['plain', "it's 带 空格"].map((n) => mkdtempSync(join(tmpdir(), `yuan-${n}-`)));
  const spy = vi.spyOn(chromium, 'launchPersistentContext').mockImplementation(async () => {
    const ctx = Object.assign(new EventEmitter(), { pages: () => [], close: async () => { ctx.emit('close'); } });
    return ctx as unknown as BrowserContext;
  });
  const seen: { path: string; dir: string; options: { ignoreDefaultArgs: string[]; headless: boolean; channel?: string } }[] = [];
  for (const dataDir of dirs) {
    const win = browserWindow(profileOf(dataDir));
    await win.open(async () => undefined, () => undefined);
    const [dir, options] = spy.mock.calls.at(-1) as never as [string, (typeof seen)[number]['options']];
    seen.push({ path: '登录窗口', dir, options });
    await win.close();
    const b = browserBuiltin(dataDir, () => ({ default: 'allow', rules: [] }), win);
    const config = JSON.parse(readFileSync(b.args[b.args.indexOf('--config') + 1] as string, 'utf8')) as { browser: { launchOptions: (typeof seen)[number]['options'] } };
    expect(b.args).not.toContain('--isolated');
    seen.push({ path: '元的浏览器', dir: b.args[b.args.indexOf('--user-data-dir') + 1] as string, options: config.browser.launchOptions });
  }
  spy.mockRestore();
  expect(everyOne(seen, ({ dir, options }) => {
    expect(options.ignoreDefaultArgs).toEqual(expect.arrayContaining(['--use-mock-keychain', '--password-store=basic']));
    expect(options.headless).toBe(false);
    expect(dirs.map((d) => join(d, 'browser', 'banzmolt'))).toContain(dir);
  })).toBe(4);
  expect(seen[0]?.dir).toBe(seen[1]?.dir);
  expect(seen[2]?.dir).toBe(seen[3]?.dir);
});
