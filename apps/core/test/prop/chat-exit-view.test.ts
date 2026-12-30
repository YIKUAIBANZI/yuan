import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { runChat } from '../../src/chat/run.ts';
import { everyOne, forAll, product } from './kit.ts';

// 轮询间隔缩到几毫秒，回复的时序用真时间错开。
vi.mock('node:timers/promises', () => ({ setTimeout: (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) }));

const servers: (() => void)[] = [];
afterEach(() => { for (const close of servers.splice(0)) close(); });

type Turn = { text: string; delay: number; card: boolean; ok: boolean };
type Item = { id: string; kind: string; ref_id: null; body: string; status: string; context: { task_title: string } };
/** 假 core：进来前就开着几张卡；每句话隔一会儿才回，或者隔一会儿出一张卡。 */
async function fakeCore(old: number, turns: Turn[]) {
  const card = (id: string): Item => ({ id, kind: 'question', ref_id: null, body: JSON.stringify({ question: id }), context: { task_title: id }, status: 'open' });
  const items: Item[] = Array.from({ length: old }, (_, i) => card(`旧${i}`));
  const views: { turn_id: string; chars: number }[] = [];
  let stream: ServerResponse | undefined;
  // 在办的句数：前一句还没收尾、后一句已经进来时仍算忙。
  let busy = 0; let sent = 0;
  const event = (type: string, data: unknown) => stream?.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const json = (body: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const path = (req.url ?? '').split('?')[0] ?? '';
    let body = '';
    req.on('data', (d) => { body += String(d); });
    req.on('end', () => {
      if (path === '/api/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ok\n\n'); stream = res; }
      else if (path === '/api/meta') json({ name: '元' });
      else if (path === '/api/brain') json({ brains: [] });
      else if (path === '/api/inbox') json({ items });
      else if (path === '/api/tasks') json({ tasks: [], plans: [] });
      else if (path === '/api/agent/status') json({ state: busy ? 'thinking' : 'idle', turn_id: busy ? 't' : null });
      else if (path === '/api/attention') { views.push(JSON.parse(body) as { turn_id: string; chars: number }); json({}); }
      else if (path === '/api/messages' && req.method === 'GET') json({ messages: [], pending: busy ? ['m'] : [] });
      else if (path === '/api/messages') {
        const n = sent++; const turn = turns[n] as Turn;
        busy++; json({}, 202);
        setTimeout(() => {
          if (turn.card) { items.push(card(`新${n}`)); event('inbox.added', {}); }
          else event('chat.done', { ok: turn.ok, event_id: `e${n}`, text: turn.text, turn_id: `t${n}` });
          setTimeout(() => { busy--; }, 20);
        }, turn.delay);
      } else json({});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(() => { server.closeAllConnections(); server.close(); });
  return { link: { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cookie: '' }, views };
}
async function until(cond: () => boolean) { for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 2)); }

it('管道模式不管进来前开着几张卡、回复多晚，每一句的回复或卡印出来之后才退出', async () => {
  let withOld = 0;
  await forAll((d) => ({
    old: d.int(0, 2),
    turns: d.list((e) => ({ text: `答${e.int(0, 999)}`, delay: e.int(0, 60), card: e.int(0, 3) === 0, ok: true }), 1, 3),
  }), async ({ old, turns }) => {
    const all = turns.map((t, i) => ({ ...t, text: `${t.text}-${i}` }));
    const core = await fakeCore(old, all);
    const out: string[] = [];
    const lines = (async function* () { for (let i = 0; i < all.length; i++) yield `第${i}句`; })();
    const code = await runChat(core.link, { lines, print: (l) => out.push(l), color: false, pipe: true });
    all.forEach((t, i) => expect(out.some((l) => l.includes(t.card ? `新${i}` : t.text)), `第${i}句没有下文就退出了`).toBe(true));
    expect(code).toBe(old > 0 || all.some((t) => t.card) ? 3 : 0);
    if (old) withOld++;
  }, { runs: 40 });
  expect(withOld).toBeGreaterThan(10);
});

it('终端里看过的每条回复恰记一次阅读、字数等于回复长度，管道模式和失败的不记', async () => {
  const texts = ['好', '两行\n回复', '带表情😀👨‍👩‍👧', 'x'.repeat(300), ''];
  const cases = [...product([true, false], [1, 3], [0, 1, 2, 3, 4], [true, false])];
  const results: { key: unknown; got: unknown; want: unknown }[] = [];
  for (const [pipe, count, at, ok] of cases) {
    const turns = Array.from({ length: count }, (_, i): Turn => ({ text: texts[(at + i) % texts.length] as string, delay: 0, card: false, ok }));
    const core = await fakeCore(0, turns);
    const out: string[] = [];
    let done = 0;
    const lines = (async function* () {
      for (const [i, t] of turns.entries()) {
        yield `第${i}句`;
        if (t.text !== '') await until(() => out.filter((l) => turns.some((x) => x.text !== '' && (l === x.text || l === `元：${x.text}`))).length > done);
        else await new Promise((r) => setTimeout(r, 20));
        if (t.text !== '') done++;
      }
    })();
    await runChat(core.link, { lines, print: (l) => out.push(l), color: false, pipe });
    const want = pipe || !ok ? [] : turns.flatMap((t, i) => t.text === '' ? [] : [{ turn_id: `t${i}`, chars: Array.from(t.text).length }]);
    results.push({ key: [pipe, count, at, ok], got: core.views, want });
  }
  expect(everyOne(results, (r) => expect(r.got).toEqual(r.want))).toBe(40);
  expect(results.filter((r) => (r.want as unknown[]).length > 0).length).toBeGreaterThan(8);
});
