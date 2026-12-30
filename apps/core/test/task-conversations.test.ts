import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import type { ConversationView, ConversationsResponse, InboxItem, WaitView } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { createGate } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';
import { boot, type Rig } from './conversations-rig.ts';

type M = { type: string; event_id: string; text: string; side?: { conv: string; title: string; task?: true } };
const listed = async (r: Rig) => ((await r.json('/api/conversations')).body as ConversationsResponse).conversations;
const lastRequest = (r: Rig) => r.fake.requests.at(-1)?.body ?? '';

it('任务栏添加任务：201、带 task、标题是名字（超长截断）；全空白、挂在非主线下 400；普通旁聊不带 task', async () => {
  const r = await boot();
  const made = await r.json('/api/conversations', 'POST', { kind: 'side', parent: 'main', task: '整理这个月的发票' });
  expect(made.status).toBe(201);
  expect(made.body).toMatchObject({ kind: 'side', parent: 'main', title: '整理这个月的发票', task: true });

  const long = (await r.json('/api/conversations', 'POST', { kind: 'side', parent: 'main', task: `  ${'很长的任务名'.repeat(8)}  ` })).body as ConversationView;
  expect(long.title).toBe('很长的任务名'.repeat(8).slice(0, 20));

  for (const bad of ['', '   ', '\n\t'])
    expect((await r.json('/api/conversations', 'POST', { kind: 'side', parent: 'main', task: bad })).status).toBe(400);

  const plain = (await r.json('/api/conversations', 'POST', { kind: 'side', parent: 'main' })).body as ConversationView;
  expect(plain).not.toHaveProperty('task');

  const direct = (await r.json('/api/conversations', 'POST', { kind: 'agent', agent: 'kimi', cwd: r.work })).body as ConversationView;
  expect((await r.json('/api/conversations', 'POST', { kind: 'side', parent: direct.id, task: '不行' })).status).toBe(400);
  expect((await r.json('/api/conversations', 'POST', { kind: 'side', parent: direct.id })).status).toBe(201);

  const rows = await listed(r);
  expect(rows.find((c) => c.id === (made.body as ConversationView).id)).toMatchObject({ task: true, title: '整理这个月的发票' });
  expect(rows.find((c) => c.id === plain.id)).not.toHaveProperty('task');
}, 30000);

it('列表里 last.mine：主人说完是 true，元说完是 false', async () => {
  const r = await boot();
  const task = (await r.json('/api/conversations', 'POST', { kind: 'side', parent: 'main', task: '订机票' })).body as ConversationView;
  expect((await listed(r)).find((c) => c.id === task.id)?.last).toBeNull();
  const gate = createGate();
  r.fake.plan.push({ text: '订好了', gate, pauseAfterChars: 1 });
  await r.say('订一张去上海的票', task.id);
  await waitFor(() => r.fake.requests.length === 1);
  expect((await listed(r)).find((c) => c.id === task.id)?.last).toMatchObject({ text: '订一张去上海的票', mine: true });
  gate.release();
  await r.idle(task.id);
  expect((await listed(r)).find((c) => c.id === task.id)?.last).toMatchObject({ text: '订好了', mine: false });
}, 30000);

it('任务旁聊那一轮的现场含任务那句，普通旁聊没有', async () => {
  const r = await boot();
  const task = (await r.json('/api/conversations', 'POST', { kind: 'side', parent: 'main', task: '整理发票' })).body as ConversationView;
  const plain = (await r.json('/api/conversations', 'POST', { kind: 'side', parent: 'main' })).body as ConversationView;
  r.fake.plan.push({ text: '开始整理' });
  await r.say('开始吧', task.id); await r.idle(task.id);
  expect(lastRequest(r)).toContain('在任务栏里添加的一件任务「整理发票」');
  r.fake.plan.push({ text: '嗯' });
  await r.say('随便聊聊', plain.id); await r.idle(plain.id);
  expect(lastRequest(r)).toContain('这是主人另开的旁聊');
  expect(lastRequest(r)).not.toContain('任务栏里添加的一件任务');
}, 30000);

it('归档任务：主线那句结论带 side.task；普通旁聊的不带', async () => {
  const r = await boot();
  const task = (await r.json('/api/conversations', 'POST', { kind: 'side', parent: 'main', task: '整理发票' })).body as ConversationView;
  r.fake.plan.push({ text: '发票整理好了' });
  await r.say('整理一下', task.id); await r.idle(task.id);
  expect((await r.json(`/api/conversations/${task.id}/archive`, 'POST', {})).status).toBe(204);
  const plain = (await r.json('/api/conversations', 'POST', { kind: 'side', parent: 'main' })).body as ConversationView;
  r.fake.plan.push({ text: '聊完了' });
  await r.say('闲聊', plain.id); await r.idle(plain.id);
  expect((await r.json(`/api/conversations/${plain.id}/archive`, 'POST', {})).status).toBe(204);

  const back = ((await r.json('/api/messages')).body as { messages: M[] }).messages.filter((m) => m.side);
  expect(back).toHaveLength(2);
  expect(back[0]?.side).toEqual({ conv: task.id, title: '整理发票', task: true });
  expect(back[1]?.side).not.toHaveProperty('task');
}, 30000);

it('等回话的 ask_event_id 是元问出口那一句：主线不带 conv，旁聊里问的带 conv', async () => {
  const r = await boot();
  const ask = (about: string) => ({ text: `先问你一件事：${about}？`, toolCalls: [{ name: 'wait_owner', arguments: { about, missing: '预算' } }] });
  const waits = async () => ((await r.json('/api/inbox')).body as { items: InboxItem[] }).items.flatMap((i) => i.wait ? [i.wait] : []);
  const said = async (conv?: string) => (((await r.json(`/api/messages${conv ? `?conv=${conv}` : ''}`)).body as { messages: M[] }).messages.filter((m) => m.type === 'assistant_message').map((m) => m.event_id));

  r.fake.plan.push(ask('云南行程'), { text: '等你回。' });
  await r.say('帮我规划去云南玩');
  await waitFor(async () => (await waits()).length === 1, 10000); await r.idle('main');
  const mainWait = (await waits())[0] as WaitView;
  expect(mainWait.ask_event_id).toBe((await said()).at(-1));
  expect(mainWait).not.toHaveProperty('conv');

  const side = (await r.json('/api/conversations', 'POST', { kind: 'side', parent: 'main', task: '订酒店' })).body as ConversationView;
  r.fake.plan.push(ask('酒店预算'), { text: '等你回。' });
  await r.say('订个酒店', side.id);
  await waitFor(async () => (await waits()).length === 2, 10000); await r.idle(side.id);
  const sideWait = (await waits()).find((w) => w.title === '酒店预算') as WaitView;
  expect(sideWait.ask_event_id).toBe((await said(side.id)).at(-1));
  expect(sideWait.conv).toBe(side.id);
  expect(sideWait.ask_event_id).not.toBe(mainWait.ask_event_id);
}, 30000);

it('迁移 0055 之后，已有的对话 task 为 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-mig-'));
  try {
    const db = new Database(join(dir, 'ledger.db'));
    const migrations = new URL('../migrations/', import.meta.url);
    for (const f of readdirSync(migrations).filter((f) => Number(f.slice(0, 4)) <= 53).sort()) db.exec(readFileSync(new URL(f, migrations), 'utf8'));
    db.pragma('user_version = 53');
    db.prepare('INSERT INTO conversations(id,kind,parent_id,title,position,created_at) VALUES(?,?,?,?,?,?)').run('cnv-old', 'side', null, '旧旁聊', 1, '2026-12-01T00:00:00Z');
    db.close();
    const ledger = new Ledger(dir);
    try {
      expect(ledger.db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(54);
      expect(ledger.db.prepare('SELECT title,task FROM conversations WHERE id=?').get('cnv-old')).toEqual({ title: '旧旁聊', task: 0 });
    } finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
