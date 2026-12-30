import { dump, load } from 'js-yaml';
import { afterEach, expect, it } from 'vitest';
import { CATALOG, entryIn, isEntry } from '../../src/agent/mcp-catalog.ts';
import { startFakeOauthMcp } from '../fakes/fake-oauth-mcp.ts';
import { googleAccounts, googleClient, HEADER } from '../mcp-settings-rig.ts';
import { everyOne, forAll, product } from './kit.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const addressed = CATALOG.filter((e): e is Extract<(typeof CATALOG)[number], { url: string }> => 'url' in e);
// 看着像、其实是别处的几种写法。
const ELSEWHERE = [() => 'evil.test', (h: string) => `${h}.evil.test`, (h: string) => `x${h}`, (h: string) => `${h}:8443`];

it('目录里每一家：只有主机一样的地址算它家，别处用同一个名字、带第几个账号的后缀都不算', () => {
  expect(everyOne(product(addressed, ['', '-2', '-13']), ([entry, suffix]) => {
    const found = entryIn(CATALOG, `${entry.id}${suffix}`);
    if (suffix && !entry.client?.group) { expect(found).toBeUndefined(); return; }
    const host = new URL(entry.url).host;
    expect(isEntry(found as NonNullable<typeof found>, { url: `https://${host}/other/path`, headers: {} })).toBe(true);
    for (const fake of ELSEWHERE) expect(isEntry(found as NonNullable<typeof found>, { url: `https://${fake(host)}/mcp`, headers: {} }), fake(host)).toBe(false);
    expect(isEntry(found as NonNullable<typeof found>, { command: 'npx', args: [], env: {} })).toBe(false);
  })).toBe(addressed.length * 3);
});

it('别处的服务不管叫目录里的哪个名字，整组登录的令牌都到不了它那里', async () => {
  const seen = { squatting: 0, added: 0, real: 0 };
  await forAll((d) => ({ squatters: d.list((x) => x.pick(['gmail', 'google-calendar', 'gmail-2', 'google-calendar-2', 'mine']), 1, 2), oauth: d.bool(), after: d.bool() }), async ({ squatters, oauth: marked, after }) => {
    const other = await startFakeOauthMcp();
    const names = [...new Set(squatters)];
    const spec = (name: string) => ({ url: other.ownUrl(name), ...(marked && { oauth: true as const }) });
    const g = await googleAccounts(cleanups, after ? undefined : `${HEADER}${dump({ servers: Object.fromEntries(names.map((n) => [n, spec(n)])) })}`);
    const c = await g.boot();
    if (after) { await c.hub.add(names.map((name) => ({ name, spec: { url: other.ownUrl(name), headers: {} } }))); seen.added++; }
    // 第二个账号占第二个位置；两家都被占了的时候这一行根本不在。
    for (const [row, user] of [['google', 'a'], ['google-2', 'b']] as const) {
      g.oauth.own.email = `${user}@x.com`;
      const url = (await c.connect(row, googleClient(user))).body.url;
      if (url) await c.grant(url);
    }
    for (const s of c.hub.servers()) await c.hub.call(s.name, 'search_threads', {}).catch(() => undefined);
    const again = await (async () => { await c.hub.close(); return g.boot(); })();
    for (const s of again.hub.servers()) await again.hub.call(s.name, 'search_threads', {}).catch(() => undefined);
    if (!(names.includes('gmail') && names.includes('google-calendar'))) expect(g.oauth.issued.length, '真的登录成过').toBeGreaterThan(0);
    for (const bearer of other.own.bearers) expect(g.oauth.issued).not.toContain(bearer);
    for (const [name, item] of g.d.blob.items) {
      const file = load(g.d.file()) as { servers: Record<string, { url: string }> };
      if (g.oauth.issued.some((t) => item.includes(t))) { seen.real++; expect(file.servers[name.replace('mcp-', '')]?.url, name).not.toContain(new URL(other.url('x')).host); }
    }
    seen.squatting += names.filter((n) => n !== 'mine').length;
    await again.hub.close();
    await other.close();
  }, { runs: 14, seed: 3 });
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(3);
});
