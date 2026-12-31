import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelId } from '@yuan/shared';
import type { IntentKind } from '../src/agent/intent.ts';
import { listSkills, skillTools } from '../src/agent/skills.ts';
import type { YuanTool } from '../src/agent/types.ts';
import { createGateway } from '../src/channels/gateway.ts';
import { ChannelManager } from '../src/channels/manager.ts';
import type { ChannelAdapter } from '../src/channels/types.ts';
import { attachTicket, markWork } from '../src/episodes/episodes.ts';
import { consolidate } from '../src/memory/consolidate.ts';
import { exportIntent } from '../scripts/eval/intent-export.ts';
import { yuanFixture } from './agent-helpers.ts';
import { waitFor } from './helpers.ts';
import { until } from './fakes/fake-sink.ts';
import { memoryFixture } from './memory-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const realFetch = globalThis.fetch;

// 假 Jev：响应形状照官方示例（choice 带 confidence、probabilities；noul 只有概率）。
type JevRequest = { headers: IncomingHttpHeaders; body: { model: string; state: string; questions: Record<string, { type: string; criteria: Record<string, string> }> } };
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

async function fakeJev(o: { kind?: IntentKind; delayMs?: number } = {}) {
  const requests: JevRequest[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => { raw += c.toString(); });
    req.on('end', () => {
      const body = JSON.parse(raw) as JevRequest['body'];
      requests.push({ headers: req.headers, body });
      const choice = (pick: string) => ({ type: 'choice', choice: pick, confidence: 0.9, probabilities: { [pick]: 0.9 } });
      const answer = { model: body.model, usage: { input_tokens: 1000, output_tokens: 40 }, answers: {
        kind: choice(o.kind ?? 'chat'), risk: choice('none'), episode: choice('new'),
        needsInfo: { type: 'noul', noul: 0.1 }, cheapOk: { type: 'noul', noul: 0.8 },
      } };
      setTimeout(() => { if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer)); }, o.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

const ENV = { YUAN_TEST_KEY: 'fake', YUAN_TEST_JEV: 'jev-fake' };
async function rig(o: { kind?: IntentKind; delayMs?: number; configured?: boolean; tools?: YuanTool[] } = {}) {
  const jev = await fakeJev(o);
  const f = yuanFixture({ env: ENV, ackJudge: null, ...(o.tools && { toolFactories: [() => o.tools ?? []] }) });
  // 进程内 FakeLLM 拦了全局 fetch、只放 fake-llm.invalid；发给假 Jev 的放行到真 fetch。
  const llm = vi.mocked(globalThis.fetch).getMockImplementation();
  vi.mocked(globalThis.fetch).mockImplementation((input, init) =>
    (input instanceof Request ? input.url : String(input)).startsWith(jev.url) ? realFetch(input, init) : (llm ?? realFetch)(input, init));
  if (o.configured !== false) f.config.models.intent = { model: 'jev-1.14.0', base_url: jev.url, key: { source: 'env', name: 'YUAN_TEST_JEV' } };
  const episode = (id: string) => f.ledger.db.prepare('SELECT intent,lane FROM episodes WHERE id=?').get(id) as { intent: string | null; lane: string };
  const intentOf = (turnId: string) => (f.ledger.db.prepare('SELECT intent FROM turns WHERE id=?').get(turnId) as { intent: string | null }).intent;
  return { ...f, jev, episode, intentOf };
}

const search: YuanTool = { name: 'web_search', label: '搜索', description: '搜', parameters: { type: 'object', properties: { query: { type: 'string' } } } as never,
  execute: async () => ({ content: [{ type: 'text', text: '查到了' }], details: {} }) };

describe('意图旁路', () => {
  it('判成 chat 的「帮我查一下」，元调了 web_search，这件事还是升到 work', async () => {
    const r = await rig({ kind: 'chat', tools: [search] });
    r.fake.plan.push({ toolCalls: [{ name: 'web_search', arguments: { query: '元宝山' } }] }, { text: '查到了。' });
    const u = r.say('帮我查一下元宝山在哪');
    await r.yuan.settled();
    expect(r.episode(`ep-${u.event_id}`)).toEqual({ intent: 'chat', lane: 'work' });
    expect(JSON.parse(r.intentOf(`turn-${u.event_id}`) ?? 'null')).toMatchObject({ kind: 'chat' });
    const sent = r.jev.requests[0];
    expect(sent?.headers.authorization).toBe('Bearer jev-fake');
    expect(sent?.body.state).toBe('帮我查一下元宝山在哪');
    expect(Object.keys(sent?.body.questions ?? {})).toEqual(['kind', 'risk', 'episode', 'needsInfo', 'cheapOk']);
  });

  it('判成 task：这件事一开始就是 work，五问都记下，model_calls 多一行 intent，花费按输入 token 算', async () => {
    const r = await rig({ kind: 'task' });
    r.fake.plan.push({ text: '好。' });
    const u = r.say('把这周的周报整理一下');
    await r.yuan.settled();
    expect(r.episode(`ep-${u.event_id}`)).toEqual({ intent: 'task', lane: 'work' });
    expect(JSON.parse(r.intentOf(`turn-${u.event_id}`) ?? 'null')).toEqual({
      kind: 'task', episode: { mode: 'new' }, needsInfo: false, risk: 'none', confidence: 0.9, cheapOk: 0.8,
    });
    const calls = r.ledger.db.prepare("SELECT provider,model,input_tokens,output_tokens,cost_usd,duration_ms,turn_id,episode_id FROM model_calls WHERE role='intent'").all();
    expect(calls).toEqual([{ provider: 'jev', model: 'jev-1.14.0', input_tokens: 1000, output_tokens: 40, cost_usd: expect.closeTo(1000 * 0.042 / 1e6, 12),
      duration_ms: expect.any(Number), turn_id: `turn-${u.event_id}`, episode_id: `ep-${u.event_id}` }]);
  });

  it('Jev 卡住 5 秒：元照常回话，turns.intent 留空，不记 model_calls', async () => {
    const r = await rig({ kind: 'task', delayMs: 5000 });
    r.fake.plan.push({ text: '在。' });
    const started = Date.now();
    const u = r.say('在吗');
    await until(() => r.replies().length === 1);
    expect(Date.now() - started).toBeLessThan(2500);
    await r.yuan.settled();
    expect(r.jev.requests).toHaveLength(1);
    expect(r.intentOf(`turn-${u.event_id}`)).toBeNull();
    expect(r.episode(`ep-${u.event_id}`)).toEqual({ intent: null, lane: 'chat' });
    expect(r.ledger.db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE role='intent'").get()).toEqual({ n: 0 });
  });

  it('没配 models.intent：一个请求都不发', async () => {
    const r = await rig({ configured: false });
    r.fake.plan.push({ text: '在。' });
    const u = r.say('在吗');
    await r.yuan.settled();
    expect(r.replies()).toHaveLength(1);
    expect(r.jev.requests).toEqual([]);
    expect(r.intentOf(`turn-${u.event_id}`)).toBeNull();
  });

  it('「批 K7」在网关就答了，不调 Jev', async () => {
    const r = await rig();
    const tg: ChannelAdapter = { id: 'telegram' as ChannelId, binding: 'code', async start(sink) { sink.setState({ state: 'connected' }); }, async stop() {}, async send() {} };
    const manager = new ChannelManager({ ledger: r.ledger, dataDir: r.dataDir, factories: [() => tg], emit: () => {}, log: () => undefined });
    const receive = createGateway({ ledger: r.ledger, writer: r.writer, yuan: r.yuan, emit: () => {}, manager, onDecided: () => {} });
    manager.start(receive);
    manager.bind('telegram', { id: 'owner', label: 'ow…er', chatId: 'chat-1' });
    await receive({ channel: 'telegram', platformMsgId: 'm-1', sender: 'owner', senderLabel: 'ow…er', chatId: 'chat-1', text: '批 K7', files: [] });
    await r.yuan.settled();
    expect(r.ledger.db.prepare("SELECT body FROM inbound WHERE source='chat'").all()).toEqual([{ body: '批 K7' }]);
    expect(r.jev.requests).toEqual([]);
  });
});

it('预判 chat 的话后来出了票：导出的例子标 wrong', async () => {
  const r = await rig({ kind: 'chat' });
  r.fake.plan.push({ text: '好的。' }, { text: '嗯。' });
  const a = r.say('帮我看看这个仓库的测试');
  await r.yuan.settled();
  r.ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tkt-1','修测试','补回归','running','{}','now','now')").run();
  attachTicket(r.ledger, 'tkt-1', `turn-${a.event_id}`);
  // 隔了三小时再说，另起一件事。
  r.ledger.db.prepare('UPDATE inbound SET created_at=? WHERE id=?').run(new Date(Date.now() - 3 * 3600_000).toISOString(), a.event_id);
  const b = r.say('今天好累', 'telegram');
  await waitFor(() => r.replies().length === 2);
  await r.yuan.settled();
  const { file, rows } = exportIntent(r.dataDir, new Date('2026-11-25T08:00:00Z'));
  expect(file).toBe(join(r.dataDir, 'eval/intent/intent-2026-11-25T08-00-00-000Z.jsonl'));
  expect(rows.map((x) => ({ id: x.inbound_id, text: x.text, lane: x.lane, kind: x.intent?.kind, wrong: x.wrong }))).toEqual([
    { id: a.event_id, text: '帮我看看这个仓库的测试', lane: 'work', kind: 'chat', wrong: true },
    { id: b.event_id, text: '今天好累', lane: 'chat', kind: 'chat', wrong: false },
  ]);
  expect(readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as unknown)).toEqual(rows);
});

it('整理：原料每句带道，work 道标着 work；定时提示词和元的主动消息不在原料里', async () => {
  const m = memoryFixture();
  m.fake.plan.push({ text: '记住了。' });
  const u = await m.say('以后周报都发给老王');
  markWork(m.ledger, `ep-${u.event_id}`);
  m.ledger.db.prepare('UPDATE inbound SET created_at=? WHERE id=?').run(new Date(Date.now() - 3 * 3600_000).toISOString(), u.event_id);
  const chat = await (m.fake.plan.push({ text: '哈哈。' }), m.say('今天天气真好'));
  m.writer.user('每天早上八点看一眼新闻', 'thr-main', 'schedule:晨报');
  m.writer.assistant('早报：今天没什么大事', 'turn-sched', [chat.event_id], 'thr-main', undefined, true);
  m.fake.plan.push({ text: JSON.stringify({ actions: [] }) });
  await consolidate({ ...m, variant: 'purpose', now: () => new Date('2026-11-25T16:00:00Z'), env: { YUAN_TEST_KEY: 'fake' } });
  const prompt = JSON.stringify(m.fake.requests.at(-1)?.body ?? '');
  expect(prompt).toContain(`${u.event_id} | `);
  expect(prompt).toMatch(new RegExp(`${u.event_id} \\| [^|]+ \\| banz \\| work \\| 以后周报都发给老王`));
  expect(prompt).toMatch(/\| yuan \| work \| 记住了。/);
  expect(prompt).toMatch(new RegExp(`${chat.event_id} \\| [^|]+ \\| banz \\| chat \\| 今天天气真好`));
  expect(prompt).not.toContain('每天早上八点看一眼新闻');
  expect(prompt).not.toContain('早报：今天没什么大事');
});

it('propose_skill 带 kind: sop：frontmatter 里有，列表里带出', async () => {
  const f: ReturnType<typeof yuanFixture> = yuanFixture({ toolFactories: [(env) => skillTools({ ledger: f.ledger, config: f.config, env: { YUAN_TEST_KEY: 'fake' } })(env)] });
  const body = '1. 跑全量测试\n2. 打 tag\n3. 发版说明发到群里前先给 Banz 看';
  f.fake.plan.push({ toolCalls: [{ name: 'propose_skill', arguments: { name: '发版', description: '发版的三步', body, kind: 'sop' } }] },
    { text: JSON.stringify({ lines: [1, 2, 3].map((n) => ({ n: String(n), basis: 'owner' })) }) }, { text: '存好了' });
  f.say('以后发版都按这三步');
  await waitFor(() => f.ends.length === 1);
  expect(readFileSync(join(f.dataDir, 'skills/发版/SKILL.md'), 'utf8')).toMatch(/^---\n[\s\S]*kind: sop\n[\s\S]*---\n/);
  expect(listSkills(f.dataDir).filter((s) => !s.builtin)).toEqual([expect.objectContaining({ name: '发版', kind: 'sop', author: 'yuan' })]);
});
