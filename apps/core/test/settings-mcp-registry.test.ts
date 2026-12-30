import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { OAuthEntry } from '../src/agent/mcp-catalog.ts';
import { parsePaste } from '../src/settings/mcp-paste.ts';
import { startFakeMcpRegistry, type RegistryRow } from './fakes/fake-mcp-registry.ts';
import { bootMcp, mcpData } from './mcp-settings-rig.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

// 目录里只放一家；另有一台主人已经加过、暂停着的。
const catalog: OAuthEntry[] = [{ id: 'listed', name: '目录里的', blurb: '-', category: '甲', url: 'https://mcp.listed.invalid/mcp' }];
async function setup(rows: RegistryRow[]) {
  const registry = await startFakeMcpRegistry(rows);
  cleanups.push(() => registry.close());
  const d = mcpData('servers:\n  mine:\n    url: https://mine.invalid/mcp\n    off: true\n');
  const c = await bootMcp(cleanups, d, { catalog, mcpRegistry: registry.url });
  const search = (q: string) => c.req('GET', `/search?q=${encodeURIComponent(q)}`);
  return { ...c, d, registry, search };
}
const row = (name: string, url?: string, more: Partial<RegistryRow> = {}): RegistryRow => ({ name, ...(url && { url }), ...more });

it('只留在用的、https、不用必填请求头的远端；目录里有的和已经加过的主机跳过', async () => {
  const s = await setup([
    row('com.good/notes', 'https://good.invalid/mcp', { title: '好笔记', description: '记东西' }),
    row('com.old/notes', 'https://old.invalid/mcp', { status: 'deprecated' }),
    row('com.plain/notes', 'http://plain.invalid/mcp'),
    row('com.keyed/notes', 'https://keyed.invalid/mcp', { requiredHeader: 'X-Key' }),
    row('com.local/notes'),
    row('com.template/notes', 'https://{tenant}.invalid/mcp'),
    row('com.listed/notes', 'https://mcp.listed.invalid/other'),
    row('com.mine/notes', 'https://mine.invalid/other'),
  ]);
  const r = await s.search('notes');
  expect(r.status).toBe(200);
  expect(r.body.results).toEqual([{ name: '好笔记', blurb: '记东西', host: 'good.invalid', url: 'https://good.invalid/mcp' }]);
});

it('登记处给的地址里带换行：贴进去还是一个链接，拆不出本机命令', async () => {
  const s = await setup([row('com.good/notes', 'https://good.invalid/mcp\ntouch owned')]);
  const [found] = (await s.search('notes')).body.results as { url: string }[];
  expect(found?.url).not.toMatch(/\s/);
  const specs = parsePaste(found?.url as string, () => false) as { spec: object }[];
  expect(specs.map((x) => Object.keys(x.spec).sort())).toEqual([['headers', 'url']]);
});

it('开在发布者自己域名下的排前面，代人登记的命名空间不算', async () => {
  const s = await setup([
    row('io.github.someone/notes', 'https://someone.github.invalid/mcp'),
    row('com.other/notes', 'https://elsewhere.invalid/mcp'),
    row('invalid.acme/notes', 'https://mcp.acme.invalid/mcp'),
  ]);
  expect((await s.search('notes')).body.results).toMatchObject([{ host: 'mcp.acme.invalid' }, { host: 'someone.github.invalid' }, { host: 'elsewhere.invalid' }]);
});

it('最多回 8 条', async () => {
  const s = await setup(Array.from({ length: 12 }, (_, i) => row(`com.n${i}/notes`, `https://n${i}.invalid/mcp`)));
  expect((await s.search('notes')).body.results).toHaveLength(8);
});

it('不足两个字回空，不去问登记处', async () => {
  const s = await setup([row('com.a/a', 'https://a.invalid/mcp')]);
  for (const q of ['', ' a ', '笔']) expect((await s.search(q)).body, q).toEqual({ results: [] });
  expect(s.registry.queries).toEqual([]);
  await s.search('笔记');
  expect(s.registry.queries).toEqual(['笔记']);
});

it('登记处挂了：502 带一句话，原因记进日志', async () => {
  const s = await setup([]);
  s.registry.state.down = true;
  expect(await s.search('notes')).toMatchObject({ status: 502, body: { error: '无法连接 MCP 登记处' } });
  const logs = readdirSync(join(s.d.dataDir, 'logs')).map((f) => readFileSync(join(s.d.dataDir, 'logs', f), 'utf8')).join('');
  expect(logs).toContain('mcp_registry_failed');
  expect(logs).toContain('HTTP 503');
});
