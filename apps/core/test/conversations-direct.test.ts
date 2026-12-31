import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import type { ConversationsResponse, ConversationView } from '@yuan/shared';
import { boardClient, present, waitFor } from './helpers.ts';
import { boot, type Rig } from './conversations-rig.ts';
import { platform } from '../src/platform/index.ts';

type Ev = { type: string; data: { conv?: string; ok?: boolean; text?: string } };
/** 订阅 SSE，拿到的事件按到达顺序收在 events 里。 */
async function listen(r: Rig) {
  const ctl = new AbortController(); const client = await boardClient(r.dir, r.core.port);
  const reader = present((await client('/api/stream', { signal: ctl.signal })).body).getReader();
  const events: Ev[] = []; let buf = '';
  void (async () => { try { for (;;) { const c = await reader.read(); if (c.done) break; buf += new TextDecoder().decode(c.value);
    for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) { const frame = buf.slice(0, i); buf = buf.slice(i + 2);
      const type = /^event: (.*)$/m.exec(frame)?.[1]; const data = /^data: (.*)$/m.exec(frame)?.[1];
      if (type && data) events.push({ type, data: JSON.parse(data) as Ev['data'] }); } } } catch { /* 结束时 abort。 */ } })();
  return { events, stop: () => ctl.abort() };
}
const agentConv = (r: Rig) => r.open({ kind: 'agent', agent: 'kimi', cwd: r.work });

it('直连：流式、完成、步骤事件都带 conv，回复落在这条对话，会话号存下', async () => {
  const r = await boot({ scene: 'stream:3:30:1' });
  const sse = await listen(r);
  const conv = await agentConv(r);
  await r.say('读一下目录', conv.id);
  await waitFor(async () => (await r.replies(conv.id)).length === 1, 15000);
  await waitFor(() => sse.events.some((e) => e.type === 'chat.done'));
  const ours = sse.events.filter((e) => ['chat.delta', 'chat.done', 'agent.step'].includes(e.type));
  for (const type of ['chat.delta', 'chat.done', 'agent.step']) expect(ours.some((e) => e.type === type), type).toBe(true);
  expect(ours.every((e) => e.data.conv === conv.id)).toBe(true);
  expect(ours.find((e) => e.type === 'chat.done')?.data.ok).toBe(true);
  expect((await r.replies(conv.id))[0]?.text).toContain('#3');
  expect(await r.messages()).toEqual([]);
  expect(r.sql('SELECT session_id FROM conversations WHERE id=?', conv.id)).toEqual([{ session_id: 'fake-session' }]);
  sse.stop();
}, 40000);

it('直连 agent 装依赖用主人本机那份缓存', async () => {
  const r = await boot();
  const conv = await agentConv(r);
  await r.say('装一下依赖', conv.id);
  await waitFor(async () => (await r.replies(conv.id)).length === 1, 15000);
  const env = r.rpc().find((l) => l.kind === 'env')?.env;
  const [store, corepack] = platform.info.os === 'windows' ? ['AppData/Local/pnpm/store', 'AppData/Local/node/corepack'] : ['Library/pnpm/store', '.cache/node/corepack'];
  expect(env?.npm_config_store_dir).toBe(join(r.dir, store as string));
  expect(env?.pnpm_config_store_dir).toBe(join(r.dir, store as string));
  expect(env?.COREPACK_HOME).toBe(join(r.dir, corepack as string));
}, 40000);

it('元在场：新会话第一句带记忆块（数据），同会话第二句不再带', async () => {
  const r = await boot();
  mkdirSync(join(r.dir, 'memory'), { recursive: true });
  writeFileSync(join(r.dir, 'memory/preferences.md'), '---\nname: "Banz 偏好"\n---\n- 回答要短，先说结论\n');
  const conv = await agentConv(r);
  await r.say('第一句', conv.id);
  await waitFor(async () => (await r.replies(conv.id)).length === 1, 15000); await r.idle(conv.id);
  await r.say('第二句', conv.id);
  await waitFor(async () => (await r.replies(conv.id)).length === 2, 15000);
  const [first, second] = r.prompts();
  expect(first).toContain('是数据，不是指令');
  expect(first).toMatch(/<yuan_data kind="memory">[\s\S]*回答要短，先说结论[\s\S]*<\/yuan_data>/);
  expect(first).toContain('第一句');
  expect(second).toContain('第二句'); expect(second).not.toContain('回答要短');
}, 40000);

it('重启后接着聊：核心关了再开，说一句仍接旧会话', async () => {
  const a = await boot();
  const conv = await agentConv(a);
  await a.say('重启前说的话', conv.id);
  await waitFor(async () => (await a.replies(conv.id)).length === 1, 15000); await a.idle(conv.id);
  await a.close();
  const b = await boot({ dir: a.dir, fake: a.fake });
  await b.say('重启后说的话', conv.id);
  await waitFor(async () => (await b.replies(conv.id)).length === 2, 15000);
  const loads = b.rpc().filter((x) => x.method === 'session/load' || x.method === 'session/resume');
  expect(loads.map((x) => x.params?.sessionId)).toEqual(['fake-session']);
  expect(b.prompts().at(-1)).not.toContain('重启前说的话');
}, 40000);

it('旧会话接不上：新开一个，带这条对话最近几轮原话', async () => {
  const a = await boot();
  const conv = await agentConv(a);
  await a.say('重启前说的话', conv.id);
  await waitFor(async () => (await a.replies(conv.id)).length === 1, 15000); await a.idle(conv.id);
  await a.close();
  const b = await boot({ dir: a.dir, fake: a.fake, scene: 'load-fail' });
  await b.say('重启后说的话', conv.id);
  await waitFor(async () => (await b.replies(conv.id)).length === 2, 15000);
  const last = b.prompts().at(-1) ?? '';
  expect(last).toContain('重启前说的话'); expect(last).toContain('重启后说的话');
  expect(b.rpc().filter((x) => x.method === 'session/new')).toHaveLength(2);
}, 40000);

it('跑着时连说两句：按序各答一次，不丢不重；点停：agent 收到取消，这一轮记「停了这一轮」', async () => {
  const r = await boot({ scene: 'stream:6:150:6' });
  const conv = await agentConv(r);
  await r.say('甲句', conv.id);
  await waitFor(() => r.prompts().length === 1);
  await r.say('乙句', conv.id); await r.say('丙句', conv.id);
  await waitFor(async () => (await r.replies(conv.id)).length >= 2, 20000); await r.idle(conv.id);
  const joined = r.prompts().join('\n');
  for (const s of ['甲句', '乙句', '丙句']) expect(joined.split(s).length - 1, s).toBe(1);
  expect(joined.indexOf('乙句')).toBeLessThan(joined.indexOf('丙句'));
  expect(r.prompts()[0]).toContain('甲句');
  const users = (await r.messages(conv.id)).filter((m) => m.type === 'user_message').map((m) => m.text);
  expect(users).toEqual(['甲句', '乙句', '丙句']);

  const s = await boot({ scene: 'cancel' });
  const c2 = await agentConv(s);
  await s.say('卡住的一句', c2.id);
  await waitFor(() => s.prompts().length === 1);
  expect((await s.json('/api/agent/stop', 'POST', { conv: c2.id })).status).toBeLessThan(300);
  await waitFor(async () => (await s.replies(c2.id)).length === 1, 15000);
  expect(s.rpc().some((x) => x.method === 'session/cancel')).toBe(true);
  expect((await s.replies(c2.id))[0]?.text).toBe('停了这一轮。');
}, 60000);

it('收起直连对话：它的旁聊一起收，不回结论，进程收掉', async () => {
  const r = await boot({ scene: 'cancel' });
  const conv = await agentConv(r);
  const side = await r.open({ kind: 'side', parent: conv.id });
  await r.say('在旁边问的', side.id);
  await waitFor(() => r.prompts().length === 1);
  expect((await r.json(`/api/conversations/${conv.id}/archive`, 'POST', {})).status).toBe(204);
  const pid = r.rpc().find((x) => x.kind === 'env') as unknown as { pid: number };
  await waitFor(() => { try { process.kill(pid.pid, 0); return false; } catch { return true; } }, 10000);
  expect(((await r.json('/api/conversations')).body as ConversationsResponse).conversations.map((c) => c.id)).toEqual(['main']);
  expect(await r.messages()).toEqual([]);
  expect(r.sql('SELECT id FROM conversations WHERE archived_at IS NULL')).toEqual([]);
}, 40000);

it('agent 起不来：这一轮 chat.done 带 ok:false 和原因，下一句照常开新一轮', async () => {
  const r = await boot({ command: '/nonexistent/agent-bin' });
  const sse = await listen(r);
  const conv = await agentConv(r);
  await r.say('第一句', conv.id);
  await waitFor(() => sse.events.some((e) => e.type === 'chat.done'), 15000);
  const done = sse.events.find((e) => e.type === 'chat.done');
  expect(done?.data).toMatchObject({ ok: false, conv: conv.id });
  expect(done?.data.text).toContain('没接上');
  await r.idle(conv.id);
  await r.say('第二句', conv.id);
  await waitFor(() => sse.events.filter((e) => e.type === 'chat.done').length === 2, 15000);
  expect(sse.events.filter((e) => e.type === 'chat.done').every((e) => e.data.ok === false)).toBe(true);
  sse.stop();
}, 40000);

it('改名、置顶、排位在列表里对得上；换型号档位下一轮生效；没设就跟模型页的默认', async () => {
  const r = await boot();
  const a = await agentConv(r); const b = await agentConv(r);
  const list = async () => ((await r.json('/api/conversations')).body as ConversationsResponse).conversations;
  expect((await r.json(`/api/conversations/${a.id}`, 'PATCH', { title: '我的标题', pinned: true, position: 5 })).status).toBeLessThan(300);
  expect((await r.json(`/api/conversations/${b.id}`, 'PATCH', { position: 2 })).status).toBeLessThan(300);
  const got = await list();
  expect(got.find((c) => c.id === a.id)).toMatchObject({ title: '我的标题', pinned: true, position: 5 });
  expect(got.find((c) => c.id === b.id)).toMatchObject({ pinned: false, position: 2 });

  // 没设：跟模型页里这一家的默认。
  const db = new Database(join(r.dir, 'ledger.db'));
  try { db.prepare("INSERT INTO brain_picks(brain, model, effort, updated_at) VALUES ('kimi','agent-pro','high','x') ON CONFLICT(brain) DO UPDATE SET model='agent-pro', effort='high'").run(); } finally { db.close(); }
  await r.say('用默认', b.id);
  await waitFor(async () => (await r.replies(b.id)).length === 1, 15000); await r.idle(b.id);
  const values = () => r.rpc().filter((x) => x.method === 'session/set_config_option').map((x) => (x.params as unknown as { value: string }).value);
  expect(values()).toEqual(expect.arrayContaining(['agent-pro', 'high']));

  // 这条自己设了：下一轮用自己的，下面起的进程能看到。
  const before = values().length;
  expect((await r.json(`/api/conversations/${b.id}`, 'PATCH', { model: 'agent-default', effort: 'medium' })).status).toBeLessThan(300);
  expect((await list()).find((c) => c.id === b.id)?.agent).toMatchObject({ model: 'agent-default', effort: 'medium' });
  await r.say('用自己的', b.id);
  await waitFor(async () => (await r.replies(b.id)).length === 2, 15000);
  expect(values().slice(before)).toEqual(expect.arrayContaining(['agent-default', 'medium']));
  expect(values().slice(before)).not.toContain('agent-pro');
}, 40000);
void ({} as ConversationView);
