/* eslint-disable @typescript-eslint/no-non-null-assertion -- 下标和查找都在剧本自己造出来的范围里 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, it, vi } from 'vitest';
import { runChat } from '../../src/chat/run.ts';
import { everyOne, product } from './kit.ts';

// 收工和管道模式的轮询间隔缩到几毫秒。
vi.mock('node:timers/promises', () => ({ setTimeout: (ms: number) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) }));

const servers: (() => void)[] = [];
afterEach(() => { for (const close of servers.splice(0)) close(); });

type Item = { id: string; kind: string; ref_id: null; body: string; status: string };
/** 只会答 yuan chat 用到那几条接口的假 core；cut 决定第几个请求上死掉、怎么死。 */
async function fakeCore(o: { verdicts?: number; blocking?: number; cut?: { at: number; how: 'reset' | 'halfBody' } } = {}) {
  const items: Item[] = [];
  let stream: ServerResponse | undefined;
  let requests = 0;
  let busy = false;
  let dead = false;
  const event = (type: string, data: unknown) => stream?.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  const reports = Array.from({ length: o.verdicts ?? 0 }, (_, i) => ({ id: `v${i}`, title: `验${i}`, state: 'awaiting' }));
  const said = { type: 'assistant_message', event_id: 'e1', text: '好', report_tickets: reports };
  const die = () => { dead = true; server.close(); server.closeAllConnections(); };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const n = requests++;
    if (o.cut && n >= o.cut.at) {
      if (o.cut.how === 'halfBody') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"na'); setImmediate(die); }
      else die();
      return;
    }
    const json = (body: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const path = req.url!.split('?')[0]!;
    req.resume();
    if (path === '/api/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': ok\n\n'); stream = res; }
    else if (path === '/api/meta') json({ name: '元' });
    else if (path === '/api/brain') json({ brains: [] });
    else if (path === '/api/inbox') json({ items });
    else if (path === '/api/tasks') json({ tasks: [], plans: [] });
    else if (path === '/api/agent/status') json({ state: busy ? 'thinking' : 'idle', turn_id: busy ? 't' : null });
    else if (path === '/api/messages' && req.method === 'GET') json({ messages: [said], pending: [] });
    else if (path === '/api/messages') {
      busy = true;
      json({}, 202);
      if (!items.length) setTimeout(() => {
        for (let i = 0; i < (o.blocking ?? 0); i++) { items.push({ id: `q${i}`, kind: 'question', ref_id: null, body: '{"question":"?"}', status: 'open' }); }
        event('inbox.added', {});
        event('chat.done', { ok: true, event_id: 'e1', text: '好', turn_id: 't' });
        setTimeout(() => { busy = false; }, 40);
      }, 10);
      else setTimeout(() => { busy = false; }, 10);
    } else if (path.endsWith('/resolve')) {
      const id = path.split('/')[3];
      items.splice(items.findIndex((i) => i.id === id), 1);
      json({});
      event('inbox.resolved', {});
    } else json({});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push(() => { server.closeAllConnections(); server.close(); });
  return { link: { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, cookie: '' }, die, requests: () => requests, dead: () => dead };
}

async function until(cond: () => boolean) { for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 2)); }

it('收工行的卡数是这一轮出过的全部卡，只有阻塞卡拦收工', async () => {
  const results: { key: unknown; got: unknown; want: unknown }[] = [];
  let mixed = 0;
  const domain = [...product([0, 1, 2], [0, 1, 2], [0, 1, 2], [true, false])].filter(([, blocking, resolved]) => resolved <= blocking);
  for (const [verdicts, blocking, resolved, pipe] of domain) {
    const core = await fakeCore({ verdicts, blocking });
    const out: string[] = [];
    const cards = () => out.filter((l) => /^\[\d+\] (?!关了)/.test(l));
    const heads = (mark: string) => [...new Set(cards().filter((l) => l.includes(mark)).map((l) => /^\[(\d+)\]/.exec(l)![1]!))];
    const lines = (async function* () {
      yield '做事';
      await until(() => heads('待你确认').length === verdicts && heads('未关联任务').length === blocking);
      for (const [i, n] of heads('未关联任务').slice(0, resolved).entries()) {
        yield `${n} d`;
        await until(() => out.filter((l) => l.endsWith('关了')).length > i);
      }
      // 终端里读完就走，得等收工行自己出来。
      if (!pipe) for (let i = 0; i < 60 && !out.some((l) => l.startsWith('收工')); i++) await new Promise((r) => setTimeout(r, 5));
    })();
    const code = await runChat(core.link, { lines, print: (l) => out.push(l), color: false, pipe });
    const wrap = out.filter((l) => l.startsWith('收工'));
    const blocked = resolved < blocking;
    if (verdicts && blocking) mixed++;
    results.push({ key: [verdicts, blocking, resolved, pipe], got: [code, wrap.map((l) => /出过 (\d+) 张卡/.exec(l)![1])], want: [pipe && blocked ? 3 : 0, blocked ? [] : [String(verdicts + blocking)]] });
    core.die();
  }
  expect(everyOne(results, (r) => expect(r.got).toEqual(r.want))).toBe(36);
  expect(mixed).toBeGreaterThan(10);
});

let cutMidway = 0;
async function killed(at: number, how: 'reset' | 'halfBody', pipe: boolean) {
  const core = await fakeCore({ verdicts: 1, blocking: 1, cut: { at, how } });
  const out: string[] = [];
  const lines = (async function* () {
    yield '做事';
    await until(() => out.some((l) => l.includes('未关联任务')) || core.dead());
    yield '1 d';
    // 没被请求撞死的，就在最后闲着的时候掐。
    await new Promise((r) => setTimeout(r, 30));
    core.die();
    await new Promise((r) => setTimeout(r, 30));
  })();
  const code = await runChat(core.link, { lines, print: (l) => out.push(l), color: false, pipe });
  if (core.requests() > at) cutMidway++;
  core.die();
  return { code, lost: out.filter((l) => l.includes('断开了')).length };
}

it('会话起来以后任意时刻杀掉 core：只印一次断开了，退出码 1，不抛', async () => {
  // 前两个请求是起步取名字和任务，在下面那条里。
  const domain = [...product([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 99], ['reset', 'halfBody'] as const, [true, false])];
  const results: { key: unknown; got: unknown }[] = [];
  for (const [at, how, pipe] of domain) results.push({ key: [at, how, pipe], got: await killed(at, how, pipe) });
  expect(everyOne(results, (r) => expect(r.got).toEqual({ code: 1, lost: 1 }))).toBe(64);
  // 掐在请求上的要占大头，不能都落在最后闲着的时候。
  expect(cutMidway).toBeGreaterThan(30);
});

it('刚起步 core 就没了也只说断开了', async () => {
  for (const at of [0, 1]) for (const how of ['reset', 'halfBody'] as const) expect(await killed(at, how, true)).toEqual({ code: 1, lost: 1 });
});
