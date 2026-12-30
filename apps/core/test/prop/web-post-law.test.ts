import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, test } from 'vitest';
import type { MessagesResponse, RecordedResponse } from '@yuan/shared';
import { folderLine } from '@yuan/shared';
import { memoryFixture } from '../memory-fixture.ts';
import { boardClient, present } from '../helpers.ts';
import { createHttpApp, StreamHub } from '../../src/http/server.ts';
import { forAll } from './kit.ts';

async function rig() {
  const f = memoryFixture();
  const gate: (() => void)[] = []; let asked = 0;
  const desk = { snapshot: () => new Promise((done) => { asked++; gate.push(() => done({ chain: [], order: [], brains: [] })); }) };
  const app = createHttpApp({ dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer: f.writer, yuan: f.router, hub: new StreamHub(), port: () => 8765, commands: { brain: () => desk as never } });
  const client = await boardClient(f.dataDir, 8765, (url, init) => app.request(url, init));
  const post = (body: object) => client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const rows = (id: string) => (f.ledger.db.prepare("SELECT count(*) AS n FROM inbound WHERE platform_msg_id=?").get(id) as { n: number }).n;
  const all = () => (f.ledger.db.prepare("SELECT count(*) AS n FROM inbound").get() as { n: number }).n;
  return { ...f, client, post, rows, all, open: () => gate.splice(0).forEach((g) => g()), asked: () => asked };
}
const tick = () => new Promise((r) => setTimeout(r, 30));

it('普通话用同一个号同时重发几次只记一条，回的都是它', async () => {
  const r = await rig(); let tried = 0;
  await forAll((d) => ({ n: d.int(2, 4), text: d.pick(['你好', '继续', '看一下\n第二行']) }), async ({ n, text }) => {
    const id = `plain-${tried++}`; const before = r.all();
    const answers = await Promise.all(Array.from({ length: n }, () => r.post({ text, client_id: id })));
    expect(answers.map((a) => a.status)).toEqual(Array(n).fill(202));
    expect(new Set(await Promise.all(answers.map(async (a) => (await a.json() as RecordedResponse).event_id))).size).toBe(1);
    expect(r.all() - before).toBe(1); expect(r.rows(id)).toBe(1);
  }, { runs: 12 });
  expect(tried).toBeGreaterThanOrEqual(12);
});

test.fails('同一个号的命令重发两次等于发一次', async () => {
  const r = await rig(); const before = r.all();
  const body = { text: '/brain codex', client_id: 'c1' };
  const first = r.post(body); await tick();
  const second = r.post(body); await tick();
  r.open();
  const answers = await Promise.all([first, second]);
  expect({ 执行次数: r.asked(), 状态: answers.map((a) => a.status).sort(), 账本新增: r.all() - before }).toEqual({ 执行次数: 1, 状态: [202, 202], 账本新增: 1 });
});

const MARK = folderLine('/tmp/someone-said');
async function roundTrip(lines: readonly string[], runs: number, minimum: number) {
  const r = await rig(); const dirs = ['甲', '乙'].map((name) => { const p = join(r.dataDir, name); mkdirSync(p); return realpathSync(p); });
  let n = 0;
  await forAll((d) => ({ text: d.list((x) => x.pick(lines), 1, 4).join('\n'), folders: dirs.slice(0, d.int(0, 2)) }), async ({ text, folders }) => {
    if (!text.trim() && !folders.length) return;
    n++;
    const sent = await r.post({ text, folders });
    expect(sent.status).toBe(202);
    const { event_id: id } = await sent.json() as RecordedResponse;
    const { messages } = await (await r.client('/api/messages')).json() as MessagesResponse;
    const got = present(messages.find((m) => m.event_id === id)) as { text: string; folders?: { path: string }[] };
    expect({ text: got.text.trim(), folders: (got.folders ?? []).map((x) => x.path) }).toEqual({ text: text.trim(), folders });
  }, { runs });
  expect(n).toBeGreaterThanOrEqual(minimum);
}

it('正文里没有文件夹记号时，读回来的字和文件夹跟发出去的一样', async () => {
  await roundTrip(['日志', '有这行：', '[收到] x', ' 缩进', '/tmp/a', ''], 30, 20);
});

test.fails('主人打的字和指的文件夹读回来原样不变', async () => {
  await roundTrip(['日志里有这行：', MARK], 40, 1);
});
