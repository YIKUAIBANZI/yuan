// M1 验收：元的手（搜索、存文件、数文件）、中途插话、被杀后不重跑。
// 模型是剧本，"元用了结果"只能验到工具结果确实回到了下一次模型请求里。
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { AssistantMessage, MessagesResponse } from '@yuan/shared';
import { readArchive } from '../../src/memory/archive.ts';
import { createGate } from '../../test/fakes/fake-llm.ts';
import { ok, spawnYuan, startYuan, step, tempDir, until, type Scenario } from '../harness.ts';

type Fake = { requests: { method: string; body: string }[] };
const posts = (fake: Fake) => fake.requests.filter((r) => r.method === 'POST');
/** 第 i 次模型请求里的 tool 消息内容。 */
const toolResults = (fake: Fake, i: number): string[] => {
  const body = posts(fake)[i]?.body;
  if (!body) return [];
  return (JSON.parse(body) as { messages: { role: string; content: unknown }[] }).messages
    .filter((m) => m.role === 'tool').map((m) => typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
};
const query = <T>(dir: string, sql: string): T[] => {
  const db = new Database(join(dir, 'ledger.db'), { readonly: true });
  const rows = db.prepare(sql).all() as T[]; db.close();
  return rows;
};
const replies = (h: MessagesResponse) => h.messages.filter((m): m is AssistantMessage => m.type === 'assistant_message');
const call = (name: string, args: Record<string, unknown>) => ({ text: '', toolCalls: [{ name, arguments: args }] });

const H1: Scenario = { id: 'H1', async run(ctx) {
  const mark = `mark-${randomBytes(6).toString('hex')}`;
  const seen: { auth?: string; body?: string }[] = [];
  const backend = createServer((req, res) => {
    let body = ''; req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, body });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ results: [{ title: '元验收', url: 'https://example.invalid/a', summary: `摘要里有 ${mark}` }] }));
    });
  });
  await new Promise<void>((resolve) => { backend.listen(0, '127.0.0.1', resolve); });
  ctx.defer(() => new Promise<void>((resolve) => { backend.closeAllConnections(); backend.close(() => { resolve(); }); }));
  // 搜索 key 从 core 自己的进程环境取，验收在同一进程里跑，只能临时设一个假值。
  const key = `search-${randomBytes(6).toString('hex')}`;
  const before = process.env.YUAN_ACCEPT_SEARCH_KEY; process.env.YUAN_ACCEPT_SEARCH_KEY = key;
  ctx.defer(() => { if (before === undefined) delete process.env.YUAN_ACCEPT_SEARCH_KEY; else process.env.YUAN_ACCEPT_SEARCH_KEY = before; });
  const y = await startYuan(ctx, { config: (c) => {
    c.search.deepseek = { base_url: `http://127.0.0.1:${(backend.address() as AddressInfo).port}`, key: { source: 'env', name: 'YUAN_ACCEPT_SEARCH_KEY' } };
    // 另两家的 key 指到没设的变量，验收不碰钥匙串。
    c.search.brave.key = { source: 'env', name: 'YUAN_ACCEPT_NO_BRAVE_KEY' };
    c.search.tavily.key = { source: 'env', name: 'YUAN_ACCEPT_NO_TAVILY_KEY' };
  } });
  y.fake.plan.push(call('web_search', { query: '元 验收 搜索' }), { text: `搜到了：${mark}` });
  await y.say('搜一下元验收');
  const h = await until('回复', async () => { const r = await y.get<MessagesResponse>('/api/messages'); return replies(r).length ? r : undefined; });
  await step('假搜索后端收到请求', () => {
    ok(seen[0]?.auth === `Bearer ${key}`, `Authorization 是 ${String(seen[0]?.auth)}`);
    ok(seen[0]?.body?.includes('元 验收 搜索'), `查询体是 ${String(seen[0]?.body)}`);
  });
  await step('结果回到模型', () => { ok(toolResults(y.fake, 1).some((t) => t.includes(mark)), '第二次请求的 tool 结果里没有记号'); });
  await step('对话和步骤', () => {
    const reply = replies(h)[0]; ok(reply?.text.includes(mark), `回复是 ${String(reply?.text)}`);
    const steps = h.steps?.[reply?.turn_id ?? ''] ?? [];
    ok(steps.length === 1 && steps[0]?.tool === 'web_search' && steps[0].status === 'done', `步骤是 ${JSON.stringify(steps)}`);
  });
} };

const H2: Scenario = { id: 'H2', async run(ctx) {
  const outside = tempDir(ctx, 'accept-v1-outside-');
  const y = await startYuan(ctx);
  y.fake.plan.push(call('write_file', { path: '笔记/h2.md', content: '# 存文件\n中文内容\n' }), call('bash', { command: `echo x > ${outside}/x.md` }), { text: '存好了' });
  await y.say('把这段存成笔记，再往外面写一份');
  const h = await until('回复', async () => { const r = await y.get<MessagesResponse>('/api/messages'); return replies(r).length ? r : undefined; });
  await step('workspace 里的文件', () => {
    const file = join(y.dir, 'workspace/笔记/h2.md');
    ok(existsSync(file) && readFileSync(file, 'utf8') === '# 存文件\n中文内容\n', '文件不在或内容不对');
  });
  await step('范围外被拒', () => {
    ok(!existsSync(join(outside, 'x.md')), '范围外的文件写出来了');
    const result = toolResults(y.fake, 2).at(-1) ?? '';
    ok(/Operation not permitted|not permitted|denied/i.test(result), `第二个工具的结果是：${result.slice(0, 200)}`);
    const steps = h.steps?.[replies(h)[0]?.turn_id ?? ''] ?? [];
    ok(JSON.stringify(steps.map((s) => [s.tool, s.status])) === JSON.stringify([['write_file', 'done'], ['bash', 'failed']]), `步骤是 ${JSON.stringify(steps.map((s) => [s.tool, s.status]))}`);
  });
} };

const H3: Scenario = { id: 'H3', async run(ctx) {
  const y = await startYuan(ctx);
  const dir = join(y.dir, 'workspace/七个文件'); mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 7; i++) writeFileSync(join(dir, `f${i}.txt`), `${i}\n`);
  y.fake.plan.push(call('bash', { command: 'echo "count=$(ls 七个文件 | wc -l | tr -d " ")"' }), { text: '七个' });
  await y.say('七个文件那个目录里有几个文件？');
  await until('回复', async () => replies(await y.get<MessagesResponse>('/api/messages')).length > 0);
  const result = toolResults(y.fake, 1).at(-1) ?? '';
  ok(result.includes('count=7'), `工具结果是：${result.slice(0, 200)}`);
} };

const H4: Scenario = { id: 'H4', async run(ctx) {
  const y = await startYuan(ctx);
  const gate = createGate();
  // 端口版假模型只在吐出 pauseAfterChars 个字后才等 gate。
  y.fake.plan.push({ gate, pauseAfterChars: 1, ...call('recall', { query: '上周' }), text: '我翻翻。' }, { text: '两件事一起答' });
  await y.say('帮我翻翻上周聊了什么');
  await until('第一次模型请求', () => posts(y.fake).length === 1);
  await y.say('顺便看看周报写了没');
  await until('第二句落盘', () => query<{ n: number }>(y.dir, 'SELECT COUNT(*) n FROM inbound')[0]?.n === 2);
  gate.release();
  const h = await until('回复', async () => { const r = await y.get<MessagesResponse>('/api/messages'); return replies(r).length ? r : undefined; });
  await step('第二次请求带着插话', () => { ok(posts(y.fake)[1]?.body.includes('顺便看看周报写了没'), '第二次请求里没有第二句'); });
  await step('一轮', () => {
    const turns = query<{ id: string }>(y.dir, 'SELECT id FROM turns');
    ok(turns.length === 1, `turns 有 ${turns.length} 行`);
    ok(replies(h).length === 1 && replies(h)[0]?.inbound_ids.length === 2, `回复的 inbound_ids：${JSON.stringify(replies(h).map((r) => r.inbound_ids))}`);
  });
} };

const H7: Scenario = { id: 'H7', async run(ctx) {
  const y = await spawnYuan(ctx);
  const gate = createGate(); ctx.defer(() => { gate.release(); });
  y.fake.plan.push({ gate, pauseAfterChars: 3, text: '这句不会说完' });
  const first = await y.start();
  const r = await first.client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '帮我把下周的会排一下。顺便订个会议室' }) });
  ok(r.status === 202, `发消息 → ${r.status}`);
  await until('模型收到请求', () => posts(y.fake).length === 1);
  await first.kill();
  const text = '排好了，会议室也订了';
  const said = () => readArchive(y.dir, 'mac').filter((e) => e.type === 'assistant_message').map((e) => e.text);
  y.fake.plan.push({ text });
  const second = await y.start();
  await step('重启后自己接着答完', async () => {
    await until('答完那句', async () => replies(await (await second.client('/api/messages')).json() as MessagesResponse).some((m) => m.text === text));
    ok(JSON.stringify(said()) === JSON.stringify([text]), `说过的话：${JSON.stringify(said())}`);
    await until('turns 收尾', () => query<{ status: string }>(y.dir, 'SELECT status FROM turns').map((t) => t.status).join() === 'replied');
  });
  await second.kill();
  const third = await y.start();
  await step('答完了的再重启不重跑', async () => {
    ok((await third.client('/api/messages')).ok, '第三次起来看板打不开');
    ok(JSON.stringify(said()) === JSON.stringify([text]), `说过的话：${JSON.stringify(said())}`);
    ok(posts(y.fake).length === 2, `模型一共收到 ${posts(y.fake).length} 次请求`);
  });
} };

export default [H1, H2, H3, H4, H7] satisfies Scenario[];
