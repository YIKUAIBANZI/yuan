import { expect, it } from 'vitest';
import { readArchive } from '../src/memory/archive.ts';
import { boot } from './conversations-rig.ts';
import { waitFor } from './helpers.ts';

type M = { type: string; event_id: string; text: string; reply_to?: string };

it('带 reply_to 的话原样存、原样回；不带时事件上没有这个键；空白或非字符串 400', async () => {
  const r = await boot();
  r.fake.plan.push({ text: '好的' }, { text: '收到' });
  expect((await r.json('/api/messages', 'POST', { text: '第一句' })).status).toBe(202);
  await waitFor(async () => (await r.replies()).length === 1, 10000);
  const first = ((await r.json('/api/messages')).body as { messages: M[] }).messages.find((m) => m.type === 'assistant_message') as M;

  const sent = await r.json('/api/messages', 'POST', { text: '> 好的\n接着说', reply_to: first.event_id });
  expect(sent.status).toBe(202);
  await waitFor(async () => (await r.replies()).length === 2, 10000);
  const all = ((await r.json('/api/messages')).body as { messages: M[] }).messages.filter((m) => m.type === 'user_message');
  expect(all[1]).toMatchObject({ reply_to: first.event_id });
  expect(all[0]).not.toHaveProperty('reply_to');
  const archived = readArchive(r.dir, 'mac').filter((e) => e.type === 'user_message');
  expect(archived[1]).toMatchObject({ reply_to: first.event_id });
  expect(archived[0]).not.toHaveProperty('reply_to');

  const count = r.sql<{ n: number }>('SELECT COUNT(*) AS n FROM inbound')[0]?.n;
  for (const bad of ['', '   ', 'a b', 5, null, ['x'], 'x'.repeat(201)])
    expect((await r.json('/api/messages', 'POST', { text: '坏的', reply_to: bad })).status, JSON.stringify(bad)).toBe(400);
  expect(r.sql<{ n: number }>('SELECT COUNT(*) AS n FROM inbound')[0]?.n).toBe(count);
}, 30000);

it('右栏「跟元说」带 about：流水里原话带「关于…：」给元看，读回来去掉开头、about 原样带回；about 不对 400', async () => {
  const r = await boot();
  r.fake.plan.push({ text: '好' });
  const about = { kind: 'task', id: 'tkt-1', title: '面试问答草稿' };
  expect((await r.json('/api/messages', 'POST', { text: '关于「面试问答草稿」：来源放文末', about })).status).toBe(202);
  await waitFor(async () => (await r.replies()).length === 1, 10000);
  const mine = ((await r.json('/api/messages')).body as { messages: (M & { about?: unknown })[] }).messages.find((m) => m.type === 'user_message');
  expect(mine).toMatchObject({ text: '来源放文末', about });
  expect(readArchive(r.dir, 'mac').find((e) => e.type === 'user_message')).toMatchObject({ text: '关于「面试问答草稿」：来源放文末', about });

  for (const bad of [null, 'x', { kind: 'chat', id: 'a', title: 'b' }, { kind: 'task', id: '', title: 'b' }, { kind: 'task', id: 'a', title: 5 }])
    expect((await r.json('/api/messages', 'POST', { text: '坏的', about: bad })).status, JSON.stringify(bad)).toBe(400);
}, 30000);
