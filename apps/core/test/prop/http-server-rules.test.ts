import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { MessagesResponse } from '@yuan/shared';
import { Yuan } from '../../src/agent/yuan.ts';
import { createHttpApp, StreamHub } from '../../src/http/server.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import type { Conversations } from '../../src/conversations/service.ts';
import { boardClient, testConfig } from '../helpers.ts';
import { forAll, type Draw } from './kit.ts';

const ASSETS = ['assets/app-abc123.js', 'assets/style-9f.css', 'assets/deep/chunk-1.js', 'assets/index.html'];
const PLAIN = ['favicon.svg', 'manifest.json', 'sub/index.html', 'assets-old/x.js'];
const BODY = (p: string) => `文件 ${p} 的内容`;

async function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-prop-server-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:1'); config.models.router = null;
  const ledger = new Ledger(dataDir); const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: 'UTC' });
  const yuan = new Yuan({ dataDir, config, ledger, writer, env: {}, emit: () => {} });
  // 这些性质只看落盘和读出，不让元真去回话。
  yuan.kick = () => {};
  const distDir = join(dataDir, 'dist');
  for (const p of ['index.html', ...ASSETS, ...PLAIN]) { mkdirSync(join(distDir, p, '..'), { recursive: true }); writeFileSync(join(distDir, p), BODY(p)); }
  let boom: Error | undefined;
  const convs = { has: () => true, state: () => 'idle', failure: () => undefined, changed: () => {} } as unknown as Conversations;
  const app = createHttpApp({ dataDir, config, ledger, writer, yuan, convs, hub: new StreamHub(), port: () => config.http.port, distDir,
    mount: (a) => { for (const method of ['get', 'post', 'put', 'delete', 'patch'] as const) a[method]('/api/boom/:a/:b?', () => { throw boom as Error; }); } });
  const get = await boardClient(dataDir, config.http.port, (url, init) => app.request(url, init));
  const logged = () => readdirSync(join(dataDir, 'logs')).filter((n) => /^core-.*\.log$/.test(n))
    .flatMap((n) => readFileSync(join(dataDir, 'logs', n), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; method: string; path: string; message: string }))
    .filter((l) => l.type === 'http_failed');
  const done = async () => { await yuan.close(); ledger.close(); rmSync(dataDir, { recursive: true, force: true }); };
  return { dataDir, config, ledger, writer, get, logged, fail: (e: Error) => { boom = e; }, done };
}
let r: Awaited<ReturnType<typeof rig>>;
beforeAll(async () => { r = await rig(); });
afterAll(async () => { await r.done(); });

it('任何静态路径：拿到 assets 下的文件就一直缓存，拿到入口页就每次要问，别的不加缓存头', async () => {
  const seen = { asset: 0, entry: 0, other: 0 };
  const SEGMENTS = ['assets', 'assets-old', 'sub', 'deep', 'app-abc123.js', 'style-9f.css', 'chunk-1.js', 'index.html', 'favicon.svg', 'manifest.json', 'x.js', '..', '.', '%2e%2e', '%61ssets', '中文', 'nope.js', ''];
  await forAll((d: Draw) => ({
    path: d.bool() ? `/${d.pick([...ASSETS, ...PLAIN, 'index.html', ''])}` : `/${d.list((e) => e.pick(SEGMENTS), 0, 4).join('/')}`,
    query: d.pick(['', '?v=1', '?assets/']), range: d.pick([undefined, 'bytes=0-', 'bytes=0-3']),
  }), async ({ path, query, range }) => {
    if (path === '/api' || path.startsWith('/api/') || path.startsWith('//')) return;
    const res = await r.get(path + query, range === undefined ? {} : { headers: { Range: range } });
    if (res.status !== 200 && res.status !== 206) return;
    const body = Buffer.from(await res.arrayBuffer());
    // 按拿到的是哪个文件定规矩，不看请求怎么写的。
    const served = ['index.html', ...ASSETS, ...PLAIN].find((p) => Buffer.from(BODY(p)).subarray(0, body.length).equals(body) && (range === 'bytes=0-3' || body.length === Buffer.byteLength(BODY(p))));
    expect(served).toBeDefined();
    // 只截开头几个字节认不出是哪个文件。
    if (range === 'bytes=0-3') return;
    const kind = served?.startsWith('assets/') ? 'asset' : served === 'index.html' ? 'entry' : 'other';
    seen[kind]++;
    expect(res.headers.get('cache-control')).toBe(kind === 'asset' ? 'public, max-age=31536000, immutable' : kind === 'entry' ? 'no-cache' : null);
  }, { runs: 500 });
  expect(Math.min(seen.asset, seen.entry, seen.other)).toBeGreaterThan(20);
});

it('任何接口抛出任何异常：回 500，日志恰好多一行，带方法、路径和原始原因', async () => {
  const WORDS = ['数据库炸了', 'SQLITE_BUSY: database is locked', 'ENOSPC', ' ', '\n', '"', '\\', '{}', 'x'.repeat(200)];
  let custom = 0; let real = 0;
  await forAll((d) => ({ at: d.int(0, 5), method: d.pick(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']), a: d.pick(['1', '中', 'a-b']), message: d.text(WORDS, 4), Kind: d.pick([Error, TypeError, RangeError]) }), async ({ at, method, a, message, Kind }) => {
    const before = r.logged().length;
    let path = `/api/boom/${encodeURIComponent(a)}`; let verb = method;
    let spy: { mockRestore(): void } | undefined;
    if (at < 3) { r.fail(new Kind(message)); custom++; }
    else {
      path = ['/api/tasks', '/api/threads', '/api/worker-events'][at - 3] as string; verb = 'GET';
      if (at === 5) path += '?after=0';
      const prepare = r.ledger.db.prepare.bind(r.ledger.db);
      // 看板会话照常查得到，之后的账本读取炸掉。
      spy = vi.spyOn(r.ledger.db, 'prepare').mockImplementation(((sql: string) => { if (!sql.includes('board_sessions')) throw new Kind(message); return prepare(sql); }) as typeof r.ledger.db.prepare);
      real++;
    }
    try {
      const res = await r.get(path, { method: verb, ...(verb !== 'GET' && { headers: { 'content-type': 'application/json' }, body: '{}' }) });
      expect(res.status).toBe(500);
    } finally { spy?.mockRestore(); }
    const added = r.logged().slice(before);
    expect(added).toEqual([expect.objectContaining({ method: verb, path: decodeURIComponent(new URL(path, 'http://x').pathname), message })]);
  }, { runs: 80 });
  expect(Math.min(custom, real)).toBeGreaterThan(15);
});

it('回复里已经带到的话不管账本有没有跟上，都不再算待处理', async () => {
  let stale = 0; let answeredSeen = 0; let waiting = 0;
  let serial = 0;
  await forAll((d) => ({
    said: d.list((e) => ({ conv: e.pick([undefined, 'c1']) }), 1, 6),
    replies: d.list((e) => ({ takes: e.list((f) => f.int(0, 5), 1, 4), crashed: e.bool() }), 0, 3),
  }), async ({ said, replies }) => {
    r.ledger.db.exec('DELETE FROM inbound');
    const users = said.map((s) => {
      const user = r.writer.user(`第${++serial}句`, s.conv === undefined ? 'thr-main' : `conv:${s.conv}`, 'web', s.conv);
      r.ledger.recordUser(user);
      // 账本按线程认对话，这里直接写明。
      r.ledger.db.prepare('UPDATE inbound SET conv=? WHERE id=?').run(s.conv ?? null, user.event_id);
      return { id: user.event_id, conv: s.conv };
    });
    const answered = new Set<string>(); const done = new Set<string>();
    for (const reply of replies) {
      for (const conv of [undefined, 'c1']) {
        const ids = [...new Set(reply.takes.map((i) => users[i % users.length] as (typeof users)[number]).filter((u) => u.conv === conv).map((u) => u.id))];
        if (!ids.length) continue;
        r.writer.assistant('好', `turn-${++serial}`, ids, 'thr-main', 'web', undefined, undefined, undefined, conv === undefined ? {} : { conv });
        ids.forEach((id) => answered.add(id));
        // 崩在回复落盘之后、账本改状态之前。
        if (!reply.crashed) for (const id of ids) { r.ledger.db.prepare('UPDATE inbound SET processed=1 WHERE id=?').run(id); done.add(id); }
        else if (ids.some((id) => !done.has(id))) stale++;
      }
    }
    for (const conv of [undefined, 'c1']) {
      const res = await (await r.get(`/api/messages${conv ? `?conv=${conv}` : ''}`)).json() as MessagesResponse;
      const want = users.filter((u) => u.conv === conv && !answered.has(u.id)).map((u) => u.id);
      expect(res.pending).toEqual(want);
      waiting += want.length;
    }
    answeredSeen += answered.size;
  }, { runs: 80 });
  expect(stale).toBeGreaterThan(20);
  expect(answeredSeen).toBeGreaterThan(40);
  expect(waiting).toBeGreaterThan(40);
});
