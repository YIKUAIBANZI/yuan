// 连接还在半路时主人改了主意：每条连接流程、每个停顿点、每种反悔，全部走一遍。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import type { McpHub } from '../../src/agent/mcp.ts';
import { googleAccounts, googleClientFile } from '../mcp-settings-rig.ts';
import { product } from './kit.ts';
import { rig, service, stubServices } from './mcp-rig.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); vi.useRealTimers(); vi.unstubAllGlobals(); });

type Flow = '添加' | '换规格' | '重新连接' | '断线重连' | '定时重试';
type Change = '断开' | '移除' | '取消';
const URL_ = 'http://svc.test/mcp';
// 还没加上的只能取消；后台自己的重连没有取消这个按钮。
const possible = (flow: Flow, change: Change) => (flow === '添加' ? change === '取消' : flow === '断线重连' || flow === '定时重试' ? change !== '取消' : true);

it('任意连接流程停在任意一步时主人断开、移除或取消，放行以后不会自己连回来', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const cases = [...product(['添加', '换规格', '重新连接', '断线重连', '定时重试'] as Flow[], ['initialize', 'tools/list'], ['断开', '移除', '取消'] as Change[])].filter(([f, , c]) => possible(f, c));
  let held = 0;
  for (const [flow, point, change] of cases) {
    let hold: { arrived: () => void; gate: Promise<void> } | undefined;
    let broken: 'down' | 'gone' | undefined = flow === '定时重试' ? 'down' : undefined;
    const svc = service({ before: async (rpc) => {
      if (broken === 'down') throw new TypeError('fetch failed');
      if (broken === 'gone' && rpc.method === 'tools/call') { broken = undefined; return new Response('session not found', { status: 404 }); }
      if (rpc.method === point && hold) { const h = hold; hold = undefined; h.arrived(); await h.gate; }
      return undefined;
    } });
    stubServices({ 'svc.test': svc });
    const r = await rig(flow === '添加' ? {} : { x: { url: URL_, ...(flow === '重新连接' && { off: true }) } });
    const hub: McpHub = r.hub;
    let release = () => {};
    const arrived = new Promise<void>((at) => { hold = { arrived: at, gate: new Promise<void>((open) => { release = open; }) }; });
    let going: Promise<unknown>;
    if (flow === '添加') going = hub.add([{ name: 'x', spec: { url: URL_, headers: {} } }]);
    else if (flow === '换规格') going = hub.use('x', { url: URL_, headers: { 'x-new': '1' } });
    else if (flow === '重新连接') going = hub.connect('x');
    else if (flow === '断线重连') { broken = 'gone'; going = hub.call('x', 'echo', {}); }
    else { broken = undefined; going = vi.advanceTimersByTimeAsync(60_000); }
    await arrived; held++;
    const label = `${flow}，停在 ${point}，${change}`;
    const changed = change === '断开' ? hub.disconnect('x') : change === '移除' ? hub.remove('x') : hub.cancel('x');
    release();
    await Promise.all([going, changed]);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    const file = (load(r.file()) as { servers?: Record<string, { off?: true; headers?: object }> } | undefined)?.servers?.x;
    const now = hub.servers().find((s) => s.name === 'x');
    if (change === '移除' || flow === '添加') { expect([now, file], label).toEqual([undefined, undefined]); expect(hub.catalog(), label).toEqual([]); }
    else if (change === '断开') { expect([now?.state, file?.off], label).toEqual(['off', true]); expect(hub.catalog(), label).toEqual([]); }
    // 取消：回到点之前的样子，新规格不落地。
    else if (flow === '重新连接') expect([now?.state, file?.off], label).toEqual(['off', true]);
    else { expect(file?.headers, label).toBeUndefined(); expect(now?.state, label).toBe('on'); }
    const hits = svc.seen.length;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(svc.seen.length, label).toBe(hits);
    await hub.close();
  }
  expect(cases).toHaveLength(held);
  expect(held).toBe(2 * (1 + 3 + 3 + 2 + 2));
});

it('等下载文件时取消，文件后来才到：不开登录页；没取消的那次照开', async () => {
  const g = await googleAccounts(cleanups);
  mkdirSync(join(g.d.dataDir, 'Downloads'));
  const opened: string[] = [];
  const c = await g.boot({ openUrl: async (url) => { opened.push(url); } });
  const arrive = async (name: string) => { writeFileSync(join(g.d.dataDir, 'Downloads', name), googleClientFile('a')); await new Promise((r) => setTimeout(r, 1300)); };
  await c.hub.file('google');
  expect((await c.row('google'))?.state).toBe('file');
  await c.hub.cancel('google');
  await arrive('client_secret_late.json');
  expect(opened).toEqual([]);
  expect((await c.row('google'))?.state).toBe('available');
  await c.hub.file('google');
  await arrive('client_secret_next.json');
  expect(opened).toHaveLength(1);
});
