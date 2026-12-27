import { expect, it } from 'vitest';
import { boot, type Rig } from './conversations-rig.ts';
import { waitFor } from './helpers.ts';

type M = { type: string; event_id: string; text: string; feedback?: string; reactions?: string[] };

const messages = async (r: Rig, conv?: string) => ((await r.json(`/api/messages${conv ? `?conv=${conv}` : ''}`)).body as { messages: M[] }).messages;
/** 说一句、等元答完，返回元那句。 */
async function talk(r: Rig, said: string, answer: string, conv?: string) {
  r.fake.plan.push({ text: answer });
  await r.say(said, conv);
  await waitFor(async () => (await messages(r, conv)).some((m) => m.type === 'assistant_message' && m.text === answer), 10000);
  await r.idle(conv ?? 'main');
  return (await messages(r, conv)).find((m) => m.type === 'assistant_message' && m.text === answer) as M;
}
const put = (r: Rig, id: string, body: unknown) => r.json(`/api/messages/${id}/reactions`, 'PUT', body);
const reactionsOf = async (r: Rig, id: string, conv?: string) => (await messages(r, conv)).find((m) => m.event_id === id)?.reactions;
const lastRequest = (r: Rig) => r.fake.requests.at(-1)?.body ?? '';

it('点表情：单个表情 200 回 reactions；不合格的体 400；主人的话、元点的表情、不存在的 id 404', async () => {
  const r = await boot();
  const reply = await talk(r, '你好', '你好呀');
  const mine = (await messages(r)).find((m) => m.type === 'user_message') as M;

  expect(await put(r, reply.event_id, { emoji: '❤️', on: true })).toEqual({ status: 200, body: { reactions: ['❤️'] } });
  for (const bad of [{ emoji: '❤️❤️', on: true }, { emoji: '👍🎉', on: true }, { emoji: '好', on: true }, { emoji: 'a', on: true }, { emoji: '❤️' }, { emoji: '❤️', on: true, extra: 1 }, { emoji: '', on: true }, { emoji: '❤️', on: 'yes' }])
    expect((await put(r, reply.event_id, bad)).status, JSON.stringify(bad)).toBe(400);
  // 一个字形的组合表情（带肤色、家庭）算单个。
  expect((await put(r, reply.event_id, { emoji: '👨‍👩‍👧', on: true })).status).toBe(200);

  expect((await put(r, mine.event_id, { emoji: '❤️', on: true })).status).toBe(404);
  expect((await put(r, 'evt-none', { emoji: '❤️', on: true })).status).toBe(404);
  // 元对主人的话点的表情不是话。
  r.fake.plan.push({ text: '👍' });
  await r.say('嗯', undefined);
  await waitFor(async () => (await messages(r)).some((m) => m.type === 'assistant_message' && m.text === '👍'), 10000);
  const tapback = (await messages(r)).find((m) => m.type === 'assistant_message' && m.text === '👍') as M;
  expect((await put(r, tapback.event_id, { emoji: '❤️', on: true })).status).toBe(404);
}, 30000);

it('👍 / 👎：feedback 跟着变、排最前；换一个只留后一个；收回的不是当前评价就什么都不变；旧接口照用', async () => {
  const r = await boot();
  const reply = await talk(r, '说个笑话', '从前有座山');
  const view = async () => (await messages(r)).find((m) => m.event_id === reply.event_id) as M;

  await put(r, reply.event_id, { emoji: '🎉', on: true });
  await put(r, reply.event_id, { emoji: '👍', on: true });
  expect(await view()).toMatchObject({ feedback: 'praise', reactions: ['👍', '🎉'] });

  expect((await put(r, reply.event_id, { emoji: '👎', on: true })).body).toEqual({ reactions: ['👎', '🎉'] });
  expect(await view()).toMatchObject({ feedback: 'reject', reactions: ['👎', '🎉'] });

  expect((await put(r, reply.event_id, { emoji: '👍', on: false })).body).toEqual({ reactions: ['👎', '🎉'] });
  expect((await view()).feedback).toBe('reject');

  expect((await put(r, reply.event_id, { emoji: '👎', on: false })).body).toEqual({ reactions: ['🎉'] });
  expect(await view()).not.toHaveProperty('feedback');

  const turnId = r.sql<{ turn_id: string }>("SELECT id AS turn_id FROM turns ORDER BY rowid DESC LIMIT 1")[0]?.turn_id;
  expect((await r.json('/api/feedback', 'POST', { target_kind: 'reply', target_id: turnId, signal: 'praise' })).status).toBe(200);
  expect(await view()).toMatchObject({ feedback: 'praise', reactions: ['👍', '🎉'] });
}, 30000);

it('别的表情：重复点幂等、收回就没了；顺序是评价在前、其余按点的先后；一个都没有就不带字段', async () => {
  const r = await boot();
  const reply = await talk(r, '晚上好', '晚上好');
  expect(await reactionsOf(r, reply.event_id)).toBeUndefined();

  await put(r, reply.event_id, { emoji: '❤️', on: true });
  await put(r, reply.event_id, { emoji: '😂', on: true });
  expect((await put(r, reply.event_id, { emoji: '❤️', on: true })).body).toEqual({ reactions: ['❤️', '😂'] });
  await put(r, reply.event_id, { emoji: '👎', on: true });
  expect(await reactionsOf(r, reply.event_id)).toEqual(['👎', '❤️', '😂']);

  await put(r, reply.event_id, { emoji: '❤️', on: false });
  await put(r, reply.event_id, { emoji: '😂', on: false });
  await put(r, reply.event_id, { emoji: '👎', on: false });
  expect(await reactionsOf(r, reply.event_id)).toBeUndefined();
  const m = (await messages(r)).find((x) => x.event_id === reply.event_id) as M;
  expect(m).not.toHaveProperty('reactions');
}, 30000);

it('点表情不起新的一轮', async () => {
  const r = await boot();
  const reply = await talk(r, '你好', '你好呀');
  const before = r.sql<{ n: number }>('SELECT COUNT(*) AS n FROM turns')[0]?.n;
  const calls = r.fake.requests.length;
  await put(r, reply.event_id, { emoji: '❤️', on: true });
  await put(r, reply.event_id, { emoji: '👍', on: true });
  await put(r, reply.event_id, { emoji: '❤️', on: false });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(r.sql<{ n: number }>('SELECT COUNT(*) AS n FROM turns')[0]?.n).toBe(before);
  expect(r.fake.requests.length).toBe(calls);
}, 30000);

it('下一轮现场有「主人在你那句「…」上点了 ❤️」，再下一轮不重复；收回了的不说', async () => {
  const r = await boot();
  const reply = await talk(r, '写首诗', '床前明月光，疑是地上霜，举头望明月，低头思故乡');
  await put(r, reply.event_id, { emoji: '❤️', on: true });
  await put(r, reply.event_id, { emoji: '😂', on: true });
  await put(r, reply.event_id, { emoji: '😂', on: false });

  await talk(r, '再来一首', '春眠不觉晓');
  expect(lastRequest(r)).toContain('主人在你那句「床前明月光，疑是地上霜，举头望明月，低头…」上点了 ❤️');
  expect(lastRequest(r)).not.toContain('😂');

  await talk(r, '谢谢', '不客气');
  expect(lastRequest(r)).not.toContain('上点了');
}, 30000);

it('👍 点了告诉元，换成 👎 以后只说 👎；点了又收回的评价不说', async () => {
  const r = await boot();
  const a = await talk(r, '甲', '回甲');
  await put(r, a.event_id, { emoji: '👍', on: true });
  await put(r, a.event_id, { emoji: '👎', on: true });
  await talk(r, '乙', '回乙');
  expect(lastRequest(r)).toContain('上点了 👎');
  expect(lastRequest(r)).not.toContain('上点了 👍');

  const b = await talk(r, '丙', '回丙');
  await put(r, b.event_id, { emoji: '👍', on: true });
  await put(r, b.event_id, { emoji: '👍', on: false });
  await talk(r, '丁', '回丁');
  expect(lastRequest(r)).not.toContain('上点了');
}, 40000);

it('主线和旁聊各看各的：旁聊里点的表情只在旁聊的下一轮出现', async () => {
  const r = await boot();
  const mainReply = await talk(r, '主线话', '主线答');
  const side = await r.open({ kind: 'side', parent: 'main' });
  const sideReply = await talk(r, '旁聊话', '旁聊答', side.id);
  await put(r, mainReply.event_id, { emoji: '❤️', on: true });
  await put(r, sideReply.event_id, { emoji: '😂', on: true });

  await talk(r, '旁聊再说', '旁聊又答', side.id);
  expect(lastRequest(r)).toContain('上点了 😂');
  expect(lastRequest(r)).not.toContain('上点了 ❤️');

  await talk(r, '主线再说', '主线又答');
  expect(lastRequest(r)).toContain('上点了 ❤️');
  expect(lastRequest(r)).not.toContain('上点了 😂');
}, 40000);
