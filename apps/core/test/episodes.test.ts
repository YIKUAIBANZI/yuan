import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Effect, MessagesResponse } from '@yuan/shared';
import { acceptInput } from '../src/agent/input.ts';
import type { YuanApi, YuanTool } from '../src/agent/types.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { ChannelManager } from '../src/channels/manager.ts';
import { createSender } from '../src/channels/sender.ts';
import type { ChannelAdapter } from '../src/channels/types.ts';
import { sweepEpisodes } from '../src/episodes/episodes.ts';
import { attentionMinutes, type AttentionKind, type AttentionRaw } from '../src/episodes/weights.ts';
import { report } from '../src/metrics/report.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { yuanFixture } from './agent-helpers.ts';
import { until } from './fakes/fake-sink.ts';
import { boardClient } from './helpers.ts';
import { memoryFixture } from './memory-fixture.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

const DAY = 24 * 3_600_000;
const JSON_HEADERS = { 'Content-Type': 'application/json' };

function rig() {
  const f = yuanFixture();
  const quiet = { kick() {} } as unknown as YuanApi;
  const hear = (text: string, threadId?: string) => acceptInput({ writer: f.writer, ledger: f.ledger, yuan: quiet }, { source: 'chat', via: 'web', text, ...(threadId && { threadId }) });
  const episodeOf = (inboundId: string) => (f.ledger.db.prepare('SELECT episode_id FROM inbound WHERE id=?').get(inboundId) as { episode_id: string }).episode_id;
  const episode = (id: string) => f.ledger.db.prepare('SELECT id,title,lane,status FROM episodes WHERE id=?').get(id) as { id: string; title: string; lane: string; status: string };
  const ticket = (id: string, title: string, episodeId: string, status: string, outcome: string | null = null, updatedAt = new Date().toISOString()) =>
    f.ledger.db.prepare('INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at,episode_id) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, title, '目标', status, outcome, '{}', updatedAt, updatedAt, episodeId);
  // 把已到的话整体往前挪，模拟主人隔了一段时间才说下一句。
  const ago = (ms: number) => {
    for (const r of f.ledger.db.prepare('SELECT id,created_at FROM inbound').all() as { id: string; created_at: string }[])
      f.ledger.db.prepare('UPDATE inbound SET created_at=? WHERE id=?').run(new Date(Date.parse(r.created_at) - ms).toISOString(), r.id);
  };
  const app = createHttpApp({ dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer: f.writer, yuan: f.yuan, hub: new StreamHub(), port: () => 8765 });
  const client = () => boardClient(f.dataDir, 8765, (url, init) => app.request(url, init));
  return { ...f, hear, episodeOf, episode, ticket, ago, client };
}

async function accept(client: Awaited<ReturnType<ReturnType<typeof rig>['client']>>, id: string) {
  const card = await client('/api/privileged/nonces', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ card_kind: 'accepted', card_id: id }) });
  const { nonce } = await card.json() as { nonce: string };
  const done = await client(`/api/privileged/tasks/${id}/accepted`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ nonce, confirm_method: 'session_nonce' }) });
  expect(done.status).toBe(200);
}

describe('episode 归属', () => {
  it('接着聊算同一件事；隔两小时提旧任务不开新，在任务线程里说也不开新；隔两小时说新话题开新', () => {
    const r = rig();
    const first = r.hear('帮我把周报模板改一下。顺便看看格式');
    const ep = `ep-${first.event_id}`;
    expect(r.episodeOf(first.event_id)).toBe(ep);
    expect(r.episode(ep)).toMatchObject({ title: '帮我把周报模板改一下', status: 'open', lane: 'chat' });
    r.ticket('tkt-weekly', '周报模板', ep, 'running');

    expect(r.episodeOf(r.hear('还有别的吗').event_id)).toBe(ep);
    r.ago(3 * 3_600_000);
    expect(r.episodeOf(r.hear('周报 模板那个弄完没').event_id)).toBe(ep);
    r.ago(3 * 3_600_000);
    expect(r.episodeOf(r.hear('加快点', 'thr-tkt-weekly').event_id)).toBe(ep);
    r.ago(3 * 3_600_000);
    const fresh = r.hear('推荐几本讲产品的书？要中文的');
    expect(r.episodeOf(fresh.event_id)).toBe(`ep-${fresh.event_id}`);
    expect(r.episode(`ep-${fresh.event_id}`).title).toBe('推荐几本讲产品的书');
    expect(r.ledger.db.prepare('SELECT COUNT(*) AS n FROM episodes').get()).toEqual({ n: 2 });
  });
});

describe('episode 关闭', () => {
  it('任务从在做到交付再到主人验收，这件事关为 accepted', async () => {
    const r = rig();
    const ep = r.episodeOf(r.hear('整理发票').event_id);
    r.ticket('tkt-invoice', '整理发票', ep, 'running');
    sweepEpisodes(r.ledger, new Date());
    expect(r.episode(ep).status).toBe('open');
    r.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id='tkt-invoice'").run();
    sweepEpisodes(r.ledger, new Date());
    expect(r.episode(ep).status).toBe('open');
    await accept(await r.client(), 'tkt-invoice');
    sweepEpisodes(r.ledger, new Date());
    expect(r.episode(ep).status).toBe('accepted');
  });

  it('交了结果七天没动静算 accepted；一直等主人七天算 timeout；取消了又没交东西算 abandoned', () => {
    const r = rig();
    const delivered = r.episodeOf(r.hear('写个爬虫').event_id); r.ago(3 * 3_600_000);
    const waiting = r.episodeOf(r.hear('订机票').event_id); r.ago(3 * 3_600_000);
    const cancelled = r.episodeOf(r.hear('翻译论文').event_id);
    r.ticket('tkt-a', '写个爬虫', delivered, 'ended', 'done');
    r.ticket('tkt-b', '订机票', waiting, 'waiting_user');
    r.ticket('tkt-c', '翻译论文', cancelled, 'ended', 'cancelled');
    const status = () => [delivered, waiting, cancelled].map((id) => r.episode(id).status);

    sweepEpisodes(r.ledger, new Date(Date.now() + 6 * DAY));
    expect(status()).toEqual(['open', 'open', 'abandoned']);
    sweepEpisodes(r.ledger, new Date(Date.now() + 7 * DAY + 3_600_000));
    expect(status()).toEqual(['accepted', 'timeout', 'abandoned']);
  });

  it('一件事里有交了的也有还在等主人的，七天后关为 timeout，不算默认认可；全交了的照常默认认可一次', () => {
    const r = rig();
    const mixed = r.episodeOf(r.hear('整理报销').event_id); r.ago(3 * 3_600_000);
    const allDone = r.episodeOf(r.hear('写周报').event_id);
    r.ticket('tkt-m1', '报销明细', mixed, 'ended', 'done');
    r.ticket('tkt-m2', '报销审批', mixed, 'waiting_user');
    r.ticket('tkt-d1', '周报初稿', allDone, 'ended', 'done');
    r.ticket('tkt-d2', '周报终稿', allDone, 'ended', 'done');

    sweepEpisodes(r.ledger, new Date(Date.now() + 7 * DAY + 3_600_000));
    expect(r.episode(mixed).status).toBe('timeout');
    expect(r.episode(allDone).status).toBe('accepted');
    const silent = (id: string) => r.ledger.db.prepare("SELECT signal FROM feedback WHERE episode_id=? AND detail='silent'").all(id);
    expect(silent(mixed)).toEqual([]);
    expect(silent(allDone)).toEqual([{ signal: 'accept' }]);
  });
});

describe('注意力', () => {
  it('打字、读、确认、切回来、看板看，各记一条；接口给的分钟数和手算一致', async () => {
    const r = rig();
    const u = r.hear('帮我查下明天天气');
    const ep = r.episodeOf(u.event_id);
    r.ticket('tkt-weather', '查天气', ep, 'ended', 'done');
    r.ago(11 * 60_000);

    const tg: ChannelAdapter = { id: 'telegram', binding: 'code', async start(sink) { sink.setState({ state: 'connected' }); }, async stop() {}, async send() {} };
    const manager = new ChannelManager({ ledger: r.ledger, dataDir: r.dataDir, factories: [() => tg], emit: () => {}, log: () => undefined });
    manager.start(async () => {});
    manager.bind('telegram', { id: 'owner', label: 'ow…er', chatId: 'tg-chat' });
    await until(() => manager.connected('telegram'));
    const send = createSender({ ledger: r.ledger, manager, emit: () => {}, log: () => undefined });
    const payload = { via: 'telegram', text: '明天晴', files: [], proactive: true, turn_id: `turn-${u.event_id}` };
    const effect: Effect = { id: 'e1', op_id: `send:turn-${u.event_id}`, kind: 'channel_send', payload: JSON.stringify(payload), status: 'inflight', attempts: 1, next_at: null, result: null, created_at: 'now' };
    await send(effect);

    const client = await r.client();
    await accept(client, 'tkt-weather');
    // 看板只报没发去渠道的那几轮；同一轮报两次只算一次，已经在 Telegram 上读过的不再算。
    const u2 = r.hear('后天呢');
    const view = (turnId: string, chars: number) => client('/api/attention', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ turn_id: turnId, chars }) });
    expect(await (await view(`turn-${u2.event_id}`, 400)).json()).toEqual({ ok: true, counted: true });
    expect(await (await view(`turn-${u2.event_id}`, 400)).json()).toEqual({ ok: true, counted: false });
    expect(await (await view(`turn-${u.event_id}`, 3)).json()).toEqual({ ok: true, counted: false });
    expect((await view(`turn-${u2.event_id}`, -1)).status).toBe(400);

    const raw = Object.fromEntries((r.ledger.db.prepare('SELECT kind,SUM(units) AS units FROM attention_events WHERE episode_id=? GROUP BY kind').all(ep) as { kind: AttentionKind; units: number }[]).map((x) => [x.kind, x.units])) as AttentionRaw;
    expect(raw).toEqual({ type: 11, read: 3, confirm: 1, switch: 1, view: 400 });
    expect(attentionMinutes(raw)).toBeCloseTo(11 / 60 + 3 / 400 + 0.25 + 1 + 400 / 400, 10);
  });
});

describe('时间统一成 UTC', () => {
  it('来话的时间带时区偏移，周报按区间照样数得到刚打的字', () => {
    const r = rig();
    r.hear('在吗');
    const at = (r.ledger.db.prepare("SELECT at FROM attention_events WHERE kind='type'").get() as { at: string }).at;
    expect(at.endsWith('Z')).toBe(true);
    expect((r.ledger.db.prepare('SELECT opened_at FROM episodes').get() as { opened_at: string }).opened_at.endsWith('Z')).toBe(true);
    const now = Date.now();
    expect(report(r.ledger, new Date(now - 3_600_000), new Date(now + 60_000)).attention_type).toBe(2);
  });

  it('迁移 0029 把已经记成带偏移写法的行改成 UTC，原来就是 UTC 的不动', () => {
    const r = rig();
    const insert = r.ledger.db.prepare("INSERT INTO attention_events (kind,units,via,at) VALUES ('type',1,'web',?)");
    insert.run('2026-11-26T00:16:26+08:00'); insert.run('2026-11-25T16:20:00.500Z');
    r.ledger.db.exec(readFileSync(fileURLToPath(new URL('../migrations/0029_utc_times.sql', import.meta.url)), 'utf8'));
    expect((r.ledger.db.prepare('SELECT at FROM attention_events ORDER BY id').all() as { at: string }[]).map((x) => x.at)).toEqual(['2026-11-25T16:16:26.000Z', '2026-11-25T16:20:00.500Z']);
  });
});

describe('lane', () => {
  it('纯聊天的那件事是 chat，元的回复带上 episode_id', async () => {
    const m = memoryFixture();
    m.fake.plan.push({ text: '在呢。' });
    const u = await m.say('在吗');
    const ep = `ep-${u.event_id}`;
    expect(m.ledger.db.prepare('SELECT lane FROM episodes WHERE id=?').get(ep)).toEqual({ lane: 'chat' });
    const client = await boardClient(m.dataDir, 8765, m.send);
    const body = await (await client('/api/messages')).json() as MessagesResponse;
    const replies = body.messages.filter((e) => e.type === 'assistant_message');
    expect(replies.map((e) => e.type === 'assistant_message' && e.episode_id)).toEqual([ep]);
  });

  it('调过 web_search 的那件事是 work', async () => {
    const search: YuanTool = { name: 'web_search', label: '搜索', description: '搜', parameters: { type: 'object', properties: { query: { type: 'string' } } } as never,
      execute: async () => ({ content: [{ type: 'text', text: '晴' }], details: {} }) };
    const f = yuanFixture({ toolFactories: [() => [search]] });
    f.fake.plan.push({ toolCalls: [{ name: 'web_search', arguments: { query: '明天天气' } }] }, { text: '明天晴。' });
    const u = f.say('明天天气怎么样');
    await f.yuan.settled();
    expect(f.ledger.db.prepare('SELECT lane FROM episodes WHERE id=?').get(`ep-${u.event_id}`)).toEqual({ lane: 'work' });
  });

  it('派过工的那件事是 work，任务挂在这件事上', async () => {
    const m = memoryFixture(); m.writer.ensureMemoryRepo(); const repo = join(m.dataDir, 'memory');
    const workers = loadWorkers(join(m.dataDir, 'config/workers.yaml')); workers.workers = { 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } };
    const router = new Yuan({ voiceModel: null, ...m, workers, env: { YUAN_TEST_KEY: 'fake' }, emit: () => {}, retryDelaysMs: [0, 0, 0] });
    m.fake.plan.push({ toolCalls: [{ name: 'dispatch_task', arguments: { title: '修测试', goal: '补回归', repo } }] }, { text: '派出去了。' });
    const u = m.writer.user('帮我把测试修好'); m.ledger.recordUser(u);
    try { router.kick(); await router.settled(); } finally { await router.close(); }
    const ep = `ep-${u.event_id}`;
    expect(m.ledger.db.prepare('SELECT episode_id FROM tickets').all()).toEqual([{ episode_id: ep }]);
    expect(m.ledger.db.prepare('SELECT lane FROM episodes WHERE id=?').get(ep)).toEqual({ lane: 'work' });
  });
});
