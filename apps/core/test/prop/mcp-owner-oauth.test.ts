import { load } from 'js-yaml';
import { afterEach, expect, it } from 'vitest';
import type { CatalogEntry } from '../../src/agent/mcp-catalog.ts';
import { bootMcp, googleAccounts, googleClient, mcpData } from '../mcp-settings-rig.ts';
import { forAll } from './kit.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const SERVERS = ['notion', 'gmail', 'google-calendar'];
const MEMBERS = ['gmail', 'google-calendar'];
const ROWS = ['notion', 'google'];

it('授权页开着时主人断开、移除、取消和回调任意交错，每台在不在、开不开只听主人最后一次操作', async () => {
  const g = await googleAccounts(cleanups);
  g.oauth.own.email = 'a@x.com';
  const catalog: CatalogEntry[] = [...g.catalog, { id: 'notion', name: 'Notion', blurb: 'n', category: '甲', url: g.oauth.url('notion') }];
  const seen = { off: 0, gone: 0, lateCallback: 0, during: 0, on: 0, staleAfterChange: 0, reauth: 0 };
  await forAll((d) => ({ ready: d.bool(), ops: d.list((x) => ({ op: x.pick(['connect', 'connect', 'connect', 'callback', 'callback', 'callback', 'disconnect', 'disconnect', 'remove', 'remove', 'cancel', 'during', 'revoke', 'revoke'] as const), row: x.pick(ROWS), server: x.pick(SERVERS), url: x.int(0, 3), then: x.pick(['disconnect', 'remove', 'cancel'] as const) }), 4, 12) }), async ({ ready, ops: drawn }) => {
    const d = mcpData();
    const h = await bootMcp(cleanups, d, { catalog, profileUrl: g.oauth.profileUrl });
    const intent: Record<string, 'gone' | 'off' | 'free'> = { notion: 'gone', gmail: 'gone', 'google-calendar': 'gone' };
    // live：这张登录页开出来以后，主人没有反悔过。
    const pages: { url: string; row: string; live: boolean; used: boolean }[] = [];
    const exists = (name: string) => h.hub.servers().some((s) => s.name === name);
    const check = () => {
      const text = d.file();
      const file = (/^\s*[^#\s]/m.test(text) ? load(text) as { servers?: Record<string, { off?: true }> } : {}).servers ?? {};
      for (const name of SERVERS) {
        const now = h.hub.servers().find((s) => s.name === name);
        if (intent[name] === 'gone') expect([now?.state, name in file, d.blob.items.has(`mcp-${name}`)], `${name} 移除了`).toEqual([undefined, false, false]);
        if (intent[name] === 'off') expect([now?.state, file[name]?.off], `${name} 断开了`).toEqual(['off', true]);
      }
    };
    const owner = async (op: 'disconnect' | 'remove' | 'cancel', row: string, server: string) => {
      if (op === 'cancel') { await h.hub.cancel(row); for (const p of pages) if (p.row === row) p.live = false; return; }
      if (!exists(server)) return;
      const its = server === 'notion' ? 'notion' : 'google';
      if (op === 'disconnect') { await h.hub.disconnect(server); intent[server] = 'off'; seen.off++; }
      else { await h.hub.remove(server); intent[server] = 'gone'; seen.gone++; }
      // 整组的页只摘掉被动的那一家，别家照样连得上。
      if (its === 'notion') for (const p of pages) if (p.row === its) p.live = false;
    };
    const touched = new Map<string, number>();
    const callback = async (i: number, during?: () => Promise<void>) => {
      const p = pages[i % Math.max(pages.length, 1)];
      if (!p || p.used) return;
      p.used = true;
      if (!p.live) seen.staleAfterChange++;
      if (Object.values(intent).some((v) => v !== 'free')) seen.lateCallback++;
      if (during) {
        const held = g.oauth.stall('token');
        const back = h.grant(p.url);
        // 页面已经作废的话根本不会去换令牌。
        const reached = await Promise.race([held.arrived.then(() => true), back.then(() => false)]);
        if (reached) { seen.during++; await during(); }
        held.release();
        await back;
        return;
      }
      await h.grant(p.url);
      if (p.live && p.row === 'notion' && intent.notion === 'free') { seen.on++; expect(h.hub.servers().find((s) => s.name === 'notion')?.state).toBe('on'); }
    };
    // 一半的用例从「都连过、令牌又作废了」起步，这样才常有对着已加那台开的授权页。
    const step = (op: 'connect' | 'callback' | 'revoke', row: string, url = 0) => ({ op, row, server: 'notion', url, then: 'cancel' as const });
    const prefix = ready ? [step('connect', 'notion'), step('callback', 'notion', 0), step('connect', 'google'), step('callback', 'google', 1), step('revoke', 'google')] : [];
    for (const { op, row, server, url, then } of [...prefix, ...drawn]) {
      if (op === 'connect') {
        const r = row === 'google' ? await h.connect(row, googleClient('a')) : await h.connect(row);
        touched.set(row, (touched.get(row) ?? 0) + 1);
        if (row === 'notion') intent.notion = 'free';
        else for (const m of MEMBERS) if (intent[m] === 'gone') intent[m] = 'free';
        if (r.body.url) { pages.push({ url: r.body.url, row, live: true, used: false }); if (row === 'notion' && exists('notion')) seen.reauth++; }
      } else if (op === 'callback') await callback(url);
      // 令牌作废、调一次才发现：已经加上的那几台变成要重新登录，这时点连接才有「对着已加的那台」的授权页。
      else if (op === 'revoke') { g.oauth.revoke(); for (const name of SERVERS) if (exists(name)) await h.hub.call(name, name === 'notion' ? 'search' : 'search_threads', { query: 'a' }); }
      else if (op === 'during') await callback(url, () => owner(then, row, server));
      else await owner(op, row, server);
      check();
    }
    await h.hub.close();
  }, { runs: 150 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(3);
});
