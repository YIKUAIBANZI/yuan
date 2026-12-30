import { afterEach, expect, it } from 'vitest';
import type { CatalogEntry } from '../../src/agent/mcp-catalog.ts';
import { startFakeOauthMcp, type FakeTool } from '../fakes/fake-oauth-mcp.ts';
import { bootMcp, mcpData, toolEnv } from '../mcp-settings-rig.ts';
import { mcpOAuth } from '../../src/agent/mcp-oauth.ts';
import { forAll } from './kit.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const SCOPES = ['mail', 'mail.read', 'mail.draft', 'cal'];
const NEEDS: Record<string, string[]> = { send_message: ['mail'], search_threads: ['mail', 'mail.read'], create_draft: ['mail', 'mail.draft'], list_events: ['cal'] };
const TOOLS: FakeTool[] = [...Object.keys(NEEDS), 'ping'].map((n) => [n, n, n, n === 'search_threads' || n === 'list_events' ? true : undefined] as unknown as FakeTool);

it('给了哪些权限的每一种组合，续期、断开重连、重启之后，元和工人看到的工具都被授权盖住', async () => {
  const oauth = await startFakeOauthMcp({ box: TOOLS });
  cleanups.push(() => oauth.close());
  const catalog: CatalogEntry[] = [{ id: 'box', name: '箱', blurb: 'b', category: '甲', url: oauth.ownUrl('box'),
    client: { fields: [{ id: 'client_id', label: 'ID' }], link: { label: '开', url: 'https://a.test' }, scope: SCOPES.join(' '), needs: NEEDS } }];
  // 所有子集，外加对方不说给了什么（等于全给）。
  const grants = [undefined, ...Array.from({ length: 2 ** SCOPES.length }, (_, mask) => SCOPES.filter((_, i) => mask & (1 << i)))];
  let checked = 0, refreshed = 0;
  for (const [i, granted] of grants.entries()) {
    oauth.own.tokenScope = granted?.join(' ');
    const d = mcpData();
    let c = await bootMcp(cleanups, d, { catalog });
    await c.grant((await c.connect('box', { values: { client_id: 'byo-client' } })).body.url as string);
    const want = [...Object.keys(NEEDS).filter((t) => !granted || NEEDS[t]?.some((s) => granted.includes(s))), 'ping'].sort();
    const look = async (when: string) => {
      const label = `${granted?.join(' ') ?? '全给'} ${when}`;
      expect(c.hub.tools(toolEnv).map((t) => t.name.replace('mcp__box__', '')).sort(), label).toEqual(want);
      expect(c.hub.catalog().map((t) => t.name).sort(), label).toEqual(want);
      for (const t of Object.keys(NEEDS)) if (!want.includes(t)) expect((await c.hub.call('box', t, {})).text, label).toBe('没有这个外部工具');
      checked++;
    };
    await look('刚连上');
    // 三种后续动作按不同的先后走。
    const steps = [
      async () => { oauth.expireAccess(); const before = oauth.refreshes; await c.hub.call('box', 'ping', {}); refreshed += oauth.refreshes - before; await look('续期后'); },
      async () => { await c.hub.disconnect('box'); await c.hub.connect('box'); await look('重连后'); },
      async () => { await c.hub.close(); c = await bootMcp(cleanups, d, { catalog }); await look('重启后'); },
    ];
    for (const k of [0, 1, 2]) await steps[(i + k) % 3]?.();
    await steps[2]?.();
    await c.hub.close();
  }
  expect(checked).toBe(17 * 5);
  expect(refreshed).toBe(17);
});

it('任意一串令牌保存和重新读取：没带权限范围的续期沿用上一次的', async () => {
  let kept = 0;
  await forAll((d) => d.list((x) => ({ scope: x.pick([undefined, undefined, undefined, 'a', 'a b', 'c', '']), reload: x.bool() }), 1, 8), async (saves) => {
    const items = new Map<string, string>();
    const store = { get: async (a: string) => items.get(a), set: async (a: string, t: string) => { items.set(a, t); }, delete: async (a: string) => { items.delete(a); } };
    let provider = mcpOAuth('m', store, () => 'http://localhost/cb');
    let want: string | undefined;
    for (const [i, { scope, reload }] of saves.entries()) {
      if (reload) provider = mcpOAuth('m', store, () => 'http://localhost/cb');
      await provider.saveTokens({ access_token: `t${i}`, token_type: 'Bearer', ...(scope !== undefined && { scope }) });
      if (scope !== undefined) want = scope; else if (want !== undefined) kept++;
      const got = await provider.tokens();
      expect([got?.access_token, got?.scope]).toEqual([`t${i}`, want]);
    }
  });
  expect(kept).toBeGreaterThan(150);
});
