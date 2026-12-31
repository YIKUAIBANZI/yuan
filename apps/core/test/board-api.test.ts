import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ChannelId, ChannelState, MessagesResponse } from '@yuan/shared';
import type { MemoryListResponse } from '@yuan/shared/memory';
import { ChannelManager } from '../src/channels/manager.ts';
import { yuanCommand } from '../src/command.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import type { ChannelAdapter } from '../src/channels/types.ts';
import { yuanFixture } from './agent-helpers.ts';
import { memoryFixture } from './memory-fixture.ts';
import { boardClient, present } from './helpers.ts';

// 12 条可见消息 m0..m11，m4 后面夹一条看板不显示的 tool_summary。
async function pagedBoard() {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  const ids: string[] = []; let hidden = '';
  for (let i = 0; i < 12; i++) {
    ids.push(f.writer.user(`m${i}`).event_id);
    if (i === 4) hidden = f.writer.toolSummary('内部', 'turn-x', 'op-x').event_id;
  }
  const page = async (query: string) => (await client(`/api/messages${query}`)).json() as Promise<MessagesResponse>;
  const texts = (r: MessagesResponse) => r.messages.map(m => m.text);
  return { ...f, client, ids, hidden, page, texts };
}

it('翻页：默认最近一段；before / after 各取一页，older / newer 对每种页都准', async () => {
  const b = await pagedBoard();
  const all = await b.page('');
  expect(b.texts(all)).toHaveLength(12); expect(all).toMatchObject({ older: false, newer: false });
  const seq = (text: string) => present(all.messages.find(m => m.text === text)).device_seq;

  const before = await b.page(`?before=${seq('m6')}&limit=3`);
  expect(b.texts(before)).toEqual(['m3', 'm4', 'm5']); expect(before).toMatchObject({ older: true, newer: true });
  expect(await b.page(`?before=${seq('m2')}&limit=5`).then(r => [b.texts(r), r.older, r.newer])).toEqual([['m0', 'm1'], false, true]);

  const after = await b.page(`?after=${seq('m8')}&limit=2`);
  expect(b.texts(after)).toEqual(['m9', 'm10']); expect(after).toMatchObject({ older: true, newer: true });
  expect(await b.page(`?after=${seq('m9')}`).then(r => [b.texts(r), r.older, r.newer])).toEqual([['m10', 'm11'], true, false]);

  const small = await b.page('?limit=4');
  expect(b.texts(small)).toEqual(['m8', 'm9', 'm10', 'm11']); expect(small).toMatchObject({ older: true, newer: false });
});

it('翻页：around 居中；目标不是对话可见消息就落到后一条可见的；未知 id 404', async () => {
  const b = await pagedBoard();
  const around = await b.page(`?around=${b.ids[6]}&limit=5`);
  expect(b.texts(around)).toEqual(['m4', 'm5', 'm6', 'm7', 'm8']); expect(around).toMatchObject({ older: true, newer: true });
  const hidden = await b.page(`?around=${b.hidden}&limit=3`);
  expect(b.texts(hidden)).toEqual(['m4', 'm5', 'm6']);
  const head = await b.page(`?around=${b.ids[0]}&limit=4`);
  expect(b.texts(head)).toEqual(['m0', 'm1', 'm2', 'm3']); expect(head).toMatchObject({ older: false, newer: true });
  expect((await b.client('/api/messages?around=evt-nope')).status).toBe(404);
});

it('翻页：limit 取 1 到 200，before / after 要整数，其余 400', async () => {
  const b = await pagedBoard();
  for (const q of ['limit=0', 'limit=201', 'limit=x', 'limit=1.5', 'before=abc', 'after=-1', 'before=1.5'])
    expect((await b.client(`/api/messages?${q}`)).status, q).toBe(400);
  expect((await b.client('/api/messages?limit=200')).status).toBe(200);
});

it('翻页：还有更晚的页时，灰字只给到这页最后一条为止', async () => {
  const b = await pagedBoard();
  const all = await b.page('');
  const at = (text: string) => new Date(present(all.messages.find(m => m.text === text)).recorded_at).toISOString();
  const put = (id: string, created: string) => b.ledger.db.prepare('INSERT INTO chat_sys(id,turn_id,text,created_at) VALUES(?,?,?,?)').run(id, null, id, created);
  put('sys-in', at('m3')); put('sys-late', '2099-01-01T00:00:00.000Z');
  const seq = present(all.messages.find(m => m.text === 'm1')).device_seq;
  const mid = await b.page(`?after=${seq}&limit=4`);
  expect(b.texts(mid)).toEqual(['m2', 'm3', 'm4', 'm5']);
  expect(mid.sys?.map(s => s.text)).toEqual(['sys-in']);
  expect((await b.page('')).sys?.map(s => s.text)).toEqual(['sys-in', 'sys-late']);
});

it('失败时 messages 带 failure_hint，chat.done 带 hint', async () => {
  const cases: [number, string][] = [
    [401, '消息已记录。换上能用的 key，会自动接着回。'],
    [402, '消息已记录。充值后会自动接着回。'],
  ];
  for (const [status, hint] of cases) {
    const f = yuanFixture();
    f.fake.plan.push({ status });
    f.say('在吗'); await f.yuan.settled();
    expect(f.yuan.failureHint).toBe(hint);
    expect(f.events.findLast(e => e.type === 'chat.done')).toMatchObject({ data: { ok: false, hint } });
  }
  const m = memoryFixture(); const client = await boardClient(m.dataDir, 8765, m.send);
  m.fake.plan.push({ status: 401 });
  await m.say('在吗');
  expect(await (await client('/api/messages')).json()).toMatchObject({ status: 'failed', failure_text: '模型 key 无效', failure_hint: '消息已记录。换上能用的 key，会自动接着回。' });
});

it('没配模型：提示去模型页；没存 key：提示存好会自动接着回', async () => {
  const noModel = yuanFixture(); noModel.config.models.router = null;
  const a = noModel.open(); noModel.say('在吗'); await a.settled();
  expect(noModel.events.findLast(e => e.type === 'chat.done')).toMatchObject({ data: { ok: false, hint: '到模型页加一个模型，消息会接着处理，不用重发。' } });
  const noKey = yuanFixture({ env: {} }); noKey.say('在吗'); await noKey.yuan.settled();
  expect(noKey.events.findLast(e => e.type === 'chat.done')).toMatchObject({ data: { ok: false, hint: '存好 key 会自动接着回；缺什么用这条命令查', command: yuanCommand(noKey.dataDir, 'doctor') } });
  // 刷新看板也拿得到这条命令。
  const app = createHttpApp({ dataDir: noKey.dataDir, config: noKey.config, ledger: noKey.ledger, writer: noKey.writer, yuan: noKey.yuan, hub: new StreamHub(), port: () => 8765 });
  const client = await boardClient(noKey.dataDir, 8765, (url, init) => app.request(url, init));
  expect(await (await client('/api/messages')).json()).toMatchObject({ status: 'failed', failure_command: yuanCommand(noKey.dataDir, 'doctor') });
  expect(yuanCommand(noKey.dataDir, 'doctor')).toMatch(/^node \S+[\\/]apps[\\/]core[\\/]bin[\\/]yuan\.mjs --data-dir \S+ doctor$/);
});

it('记忆条目：档案和偏好逐条列出，出处取最近一处还在的原话，忘掉的标 source_gone', async () => {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  const said = f.writer.user('我在上海', 'thr-main', 'telegram'); const later = f.writer.user('不对，我在杭州');
  mkdirSync(join(f.dataDir, 'memory'), { recursive: true });
  writeFileSync(join(f.dataDir, 'memory/profile.md'), [
    '---', 'name: Banz', '---', '## 位置',
    `- [stated] 住杭州 <!-- m:01AAA src:${said.event_id},${later.event_id} at:2026-11-07 by:yuan -->`,
    '- 手写的一行',
    '- [superseded→01AAA] 住上海 <!-- m:01OLD src:x at:2026-11-01 -->',
    '',
  ].join('\n'));
  writeFileSync(join(f.dataDir, 'memory/preferences.md'), '## 回复\n- [proposed] 少用感叹号 <!-- m:01BBB src:evt-gone by:yuan -->\n- [confirmed] 默认中文 <!-- m:01CCC at:2026-11-07 -->\n');
  const r = await (await client('/api/memory/items')).json() as MemoryListResponse;
  expect(r.profile).toEqual([
    { id: '01AAA', text: '住杭州', section: '位置', status: 'stated', source_gone: false,
      source: { event_id: later.event_id, text: '不对，我在杭州', occurred_at: later.occurred_at, via: null } },
    { id: 'profile.md:6', text: '手写的一行', section: '位置', status: null, source: null, source_gone: false },
  ]);
  expect(r.preferences).toEqual([
    { id: '01BBB', text: '少用感叹号', section: '回复', status: 'proposed', source: null, source_gone: true },
    { id: '01CCC', text: '默认中文', section: '回复', status: 'confirmed', source: null, source_gone: false },
  ]);
});

it('记忆条目：两份文件都还没有时给空数组', async () => {
  const f = memoryFixture(); const client = await boardClient(f.dataDir, 8765, f.send);
  expect(await (await client('/api/memory/items')).json()).toEqual({ profile: [], preferences: [] });
});

it('没配置（off）的渠道：靠密钥的给输入框和去哪拿，靠扫码的给扫码登录；连着的也留着那几格，只是不摊开', () => {
  const f = yuanFixture();
  const stub = (id: ChannelId, binding: 'code' | 'scan', state: ChannelState): ChannelAdapter => ({ id, binding, async start(sink) { sink.setState({ state }); }, async stop() {}, async send() {}, ...(binding === 'scan' && { async login() {} }) });
  const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, factories: [() => stub('telegram', 'code', 'connected'), () => stub('feishu', 'code', 'off'), () => stub('weixin', 'scan', 'off'), () => stub('whatsapp', 'scan', 'connected')], emit: () => undefined, log: () => undefined });
  manager.start(async () => {});
  expect(manager.view('telegram')).toMatchObject({ state: 'needs_binding', fields: [{ id: 'telegram-bot-token', label: 'Bot token' }], url: 'https://t.me/BotFather' });
  expect(manager.view('telegram').setup).toBeUndefined();
  expect(manager.view('feishu')).toEqual({ id: 'feishu', label: '飞书', state: 'off', owner: null, setup: true, url: 'https://open.feishu.cn/app',
    fields: [{ id: 'feishu-app-id', label: 'App ID' }, { id: 'feishu-app-secret', label: 'App Secret' }] });
  expect(manager.view('weixin')).toEqual({ id: 'weixin', label: '微信', state: 'off', owner: null, login: true });
  expect(manager.view('whatsapp')).toEqual({ id: 'whatsapp', label: 'WhatsApp', state: 'connected', owner: null });
});

it('平台拒了配置（Telegram 不认 token）：断开时也摊开输入框', () => {
  const f = yuanFixture();
  const rejected: ChannelAdapter = { id: 'telegram', binding: 'code', async start(sink) { sink.setState({ state: 'disconnected', error: 'Telegram 不认这个 bot token', setup: true }); }, async stop() {}, async send() {} };
  const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, factories: [() => rejected], emit: () => undefined, log: () => undefined });
  manager.start(async () => {});
  expect(manager.view('telegram')).toMatchObject({ state: 'disconnected', error: 'Telegram 不认这个 bot token', setup: true });
});
