import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessagesResponse } from '@yuan/shared';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { createCore } from '../src/start.ts';
import { cancelled, lines, pickedPath, spotlightQuery } from '../src/platform/mac/folders.ts';
import { fakeDesktop } from '../src/platform/fake.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { yuanFixture } from './agent-helpers.ts';
import { boardClient, testConfig } from './helpers.ts';
import { showPath } from '../src/platform/paths.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('POST /api/folders/locate', () => {
  let dataDir: string; let root: string; let fake: Awaited<ReturnType<typeof startFakeLLM>>;
  let core: Awaited<ReturnType<typeof createCore>> | undefined;
  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'yuan-loc-')); root = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-loc-dirs-')));
    fake = await startFakeLLM(); testConfig(dataDir, fake.baseUrl);
  });
  afterEach(async () => { await core?.close(); core = undefined; await fake.close(); rmSync(dataDir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const open = async (mac: ReturnType<typeof fakeDesktop>) => {
    core = await createCore({ dataDir, env: { YUAN_TEST_KEY: 'fake-loc-key' }, port: 0, retryDelaysMs: [0, 0, 0], output: () => {}, desktop: mac });
    return boardClient(dataDir, core.port);
  };
  const dir = (name: string, ...children: string[]) => { const p = join(root, name); mkdirSync(p, { recursive: true }); for (const c of children) writeFileSync(join(p, c), 'x'); return p; };

  it('名字只对上一个、里面的东西也对得上：直接给路径，不弹面板', async () => {
    const mac = fakeDesktop({ found: { 项目: [dir('a/项目', 'x.md')] }, picks: [dir('不该选到')] });
    const client = await open(mac);
    const res = await client('/api/folders/locate', json({ name: '项目', children: ['x.md'] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ path: join(root, 'a/项目'), label: showPath(join(root, 'a/项目'), homedir()) });
  });

  it('同名的多个按里面的条目名筛：筛到一个就是它；筛不出来弹面板', async () => {
    const one = dir('a/proj', 'only-here.txt'); const two = dir('b/proj', 'other.txt');
    const picked = dir('c/picked');
    const client = await open(fakeDesktop({ found: { proj: [one, two] }, picks: [picked] }));
    expect(await (await client('/api/folders/locate', json({ name: 'proj', children: ['only-here.txt'] }))).json()).toMatchObject({ path: one });
    expect(await (await client('/api/folders/locate', json({ name: 'proj', children: [] }))).json()).toMatchObject({ path: picked });
  });

  it('面板三种结果：点了目录给路径；取消 204；点到的不是目录 400', async () => {
    const picked = dir('p/chosen'); const file = join(root, 'a-file'); writeFileSync(file, 'x');
    const client = await open(fakeDesktop({ picks: [picked, null, file] }));
    expect(await (await client('/api/folders/locate', json({ name: '没有', children: [] }))).json()).toMatchObject({ path: picked });
    expect((await client('/api/folders/locate', json({ name: '没有', children: [] }))).status).toBe(204);
    const bad = await client('/api/folders/locate', json({ name: '没有', children: [] }));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: '没找到「没有」这个文件夹' });
  });

  it('参数不对 400', async () => {
    const client = await open(fakeDesktop());
    expect((await client('/api/folders/locate', json({ name: '', children: [] }))).status).toBe(400);
    expect((await client('/api/folders/locate', json({ name: 'x' }))).status).toBe(400);
  });
});

it('真机找文件夹的小函数', () => {
  expect(pickedPath('/Users/a/My Folder/\n')).toBe('/Users/a/My Folder');
  expect(pickedPath('/\n')).toBe('/');
  expect(spotlightQuery('a"b*c\\d')).toBe('kMDItemFSName == "a\\"b\\*c\\\\d" && kMDItemContentType == "public.folder"');
  expect(lines('/a\n/b c\n\n')).toEqual(['/a', '/b c']);
  expect(cancelled({ stderr: '0:24: execution error: User canceled. (-128)\n' })).toBe(true);
  expect(cancelled({ stderr: 'execution error: Not authorized (-1743)' })).toBe(false);
});

describe('聊天里的文件夹和 client_id', () => {
  let root: string;
  beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-chatdir-'))); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  function rig() {
    const f = yuanFixture();
    const app = createHttpApp({ dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer: f.writer, yuan: f.yuan, hub: new StreamHub(), port: () => 8765 });
    const client = boardClient(f.dataDir, 8765, (url, init) => app.request(url, init));
    const send = async (body: object) => (await client).call(null, '/api/messages', json(body));
    const history = async () => ((await (await client)('/api/messages')).json()) as Promise<MessagesResponse & { messages: { type: string; text: string; event_id: string; folders?: { path: string; label: string }[]; client_id?: string }[] }>;
    const inboundBody = (id: string) => (f.ledger.db.prepare('SELECT body FROM inbound WHERE id=?').get(id) as { body: string }).body;
    return { ...f, send, history, inboundBody };
  }
  const dir = (name: string) => { const p = join(root, name); mkdirSync(p); return p; };

  it('带文件夹发：话里有「[收到文件夹] 路径」行，历史里这行不见了、folders 带路径', async () => {
    const r = rig(); const p = dir('周报');
    const res = await r.send({ text: '看看这个', folders: [p] });
    expect(res.status).toBe(202);
    const { event_id } = await res.json() as { event_id: string };
    expect(r.inboundBody(event_id)).toContain(`[收到文件夹] ${p}`);
    const m = (await r.history()).messages.find((x) => x.event_id === event_id);
    expect(m).toMatchObject({ text: '看看这个', folders: [{ path: p, label: showPath(p, homedir()) }] });
    expect(m?.text).not.toContain('收到文件夹');
  });

  it('不在了的文件夹丢掉、文字照收；只有一个不在又没文字 400', async () => {
    const r = rig(); const gone = join(root, '没了'); const ok = dir('还在');
    const res = await r.send({ text: '一起看', folders: [gone, ok] });
    expect(res.status).toBe(202);
    const { event_id } = await res.json() as { event_id: string };
    expect(r.inboundBody(event_id)).toContain(`[收到文件夹] ${ok}`);
    expect(r.inboundBody(event_id)).not.toContain(gone);
    const bad = await r.send({ folders: [gone] });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: '那个文件夹不在了' });
  });

  it('同一个 client_id 发两次只记一条、返回同一个 event_id；格式不对 400', async () => {
    const r = rig();
    const a = await (await r.send({ text: '只记一次', client_id: 'cid-1' })).json() as { event_id: string };
    const b = await (await r.send({ text: '只记一次', client_id: 'cid-1' })).json() as { event_id: string };
    expect(b.event_id).toBe(a.event_id);
    expect((r.ledger.db.prepare("SELECT count(*) n FROM inbound WHERE body LIKE '%只记一次%'").get() as { n: number }).n).toBe(1);
    for (const bad of ['含 空格', '', 'x'.repeat(65), 5]) expect((await r.send({ text: 'y', client_id: bad })).status, String(bad)).toBe(400);
  });

  it('GET 里：看板带 client_id 发的那句带回同一个号；渠道来的、看板没带的都没有这个字段', async () => {
    const r = rig();
    const withId = await (await r.send({ text: '带号的一句', client_id: 'cid-web' })).json() as { event_id: string };
    const without = await (await r.send({ text: '没带号的一句' })).json() as { event_id: string };
    const tg = r.say('Telegram 来的一句', 'telegram');
    const by = new Map((await r.history()).messages.map((m) => [m.event_id, m as typeof m & { client_id?: string }]));
    expect(by.get(withId.event_id)?.client_id).toBe('cid-web');
    expect(by.get(without.event_id)).not.toHaveProperty('client_id');
    expect(by.get(tg.event_id)).not.toHaveProperty('client_id');
  });
});
