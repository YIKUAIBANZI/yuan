import { afterEach, expect, it, vi } from 'vitest';
import type { CatalogEntry } from '../../src/agent/mcp-catalog.ts';
import { bootMcp, googleAccounts, googleClient, mcpData } from '../mcp-settings-rig.ts';
import { forAll } from './kit.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { vi.unstubAllGlobals(); for (const c of cleanups.splice(0).reverse()) await c(); });

const FAILURES = ['deny', 'error', 'badSecret', 'tokenBroken', 'tokenDown', 'mcpDown', 'cancel', 'wrongUser', 'abandon'] as const;
const ALL = ['gmail', 'google-calendar', 'box'];
const TOOL: Record<string, string> = { gmail: 'search_threads', 'google-calendar': 'list_events', box: 'search' };

it('重新登录在任何一步失败：原来的凭据、主人填的客户端和连接都原样，还能接着用', async () => {
  const g = await googleAccounts(cleanups);
  const o = g.oauth.own;
  // 换令牌那一步回网页报错页，或者干脆连不上。
  let token: 'tokenBroken' | 'tokenDown' | undefined;
  const real = fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (token && String(input instanceof Request ? input.url : input).endsWith('/token')) {
      if (token === 'tokenDown') throw new TypeError('fetch failed');
      return new Response('<html>502</html>', { status: 502 });
    }
    return real(input, init);
  });
  o.email = 'a@x.com';
  const catalog: CatalogEntry[] = [...g.catalog, { id: 'box', name: '箱', blurb: 'b', category: '甲', url: g.oauth.ownUrl('box'),
    client: { fields: [{ id: 'client_id', label: 'ID' }, { id: 'client_secret', label: '密钥', secret: true }], link: { label: '开', url: 'https://a.test' } } }];
  const d = mcpData();
  const h = await bootMcp(cleanups, d, { catalog, profileUrl: g.oauth.profileUrl });
  for (const row of ['google', 'box']) await h.grant((await h.connect(row, googleClient('a'))).body.url as string);
  const stored = () => Object.fromEntries(ALL.map((n) => [n, d.blob.items.get(`mcp-${n}`)]));
  const before = stored();
  for (const n of ALL) expect(JSON.parse(before[n] ?? '{}'), n).toMatchObject({ client: { client_id: 'client-a' }, tokens: {} });
  const seen: Record<string, number> = {};
  await forAll((x) => x.list((y) => ({ row: y.pick(['google', 'box']), how: y.pick(FAILURES) }), 1, 3), async (attempts) => {
    for (const { row, how } of attempts) {
      const before = stored();
      const client = how === 'badSecret' ? { values: { client_id: 'client-a', client_secret: 'wrong' } } : googleClient(how === 'wrongUser' ? 'b' : 'a');
      const url = (await h.connect(row, client)).body.url;
      expect(url, `${row} ${how} 要走到授权页`).toBeTruthy();
      if (how === 'deny') g.oauth.mode = 'deny';
      if (how === 'tokenBroken' || how === 'tokenDown') token = how;
      if (how === 'mcpDown') for (const n of ['gmail', 'google-calendar', 'box']) o.down.add(n);
      if (how === 'cancel') await h.hub.cancel(row);
      if (how === 'error') {
        const state = new URL(url as string).searchParams.get('state') as string;
        expect((await h.hub.finish(state, { error: 'invalid_client' })).why).toBeTruthy();
      } else if (how !== 'abandon' && how !== 'wrongUser') await h.grant(url as string);
      g.oauth.mode = 'approve'; token = undefined; o.down.clear();
      if (how === 'abandon' || how === 'wrongUser') await h.hub.cancel(row);
      seen[`${row} ${how}`] = (seen[`${row} ${how}`] ?? 0) + 1;
      expect(stored(), `${row} ${how}`).toEqual(before);
      for (const n of ALL) {
        expect(h.hub.servers().find((s) => s.name === n)?.state, `${row} ${how} ${n}`).toBe('on');
        const at = o.bearers.length;
        expect((await h.hub.call(n, TOOL[n] as string, { query: 'a' })).isError, `${row} ${how} ${n}`).toBe(false);
        expect(o.bearers.slice(at).at(-1), '带的还是原来那枚令牌').toBe((JSON.parse(before[n] as string) as { tokens: { access_token: string } }).tokens.access_token);
      }
    }
  }, { runs: 80 });
  expect(Object.keys(seen)).toHaveLength(2 * FAILURES.length);
  // 重启以后读钥匙串里那份，照样能用。
  await h.hub.close();
  const again = await bootMcp(cleanups, d, { catalog, profileUrl: g.oauth.profileUrl });
  for (const n of ALL) expect((await again.hub.call(n, TOOL[n] as string, { query: 'a' })).isError, `重启 ${n}`).toBe(false);
});
