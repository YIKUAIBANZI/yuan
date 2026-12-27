import { expect, it } from 'vitest';
import type { AssistantMessage } from '@yuan/shared';
import { yuanFixture } from './agent-helpers.ts';
import { createGate } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';

type F = ReturnType<typeof yuanFixture>;
const deltas = (f: F) => f.events.filter((e) => e.type === 'chat.delta').map((e) => e.data.text).join('');
const done = (f: F) => f.events.findLast((e) => e.type === 'chat.done');
const lastReply = (f: F) => f.replies().at(-1) as AssistantMessage;

/** 元先说了一句收尾的话，主人再回 text，剧本里模型回 reply。 */
async function afterClosing(f: F, text: string, reply: string, via: 'web' | 'telegram' = 'web') {
  f.fake.plan.push({ text: '有事叫我' }, { text: reply });
  f.say('帮我看下', via); await f.yuan.settled();
  const ask = f.say(text, via); await f.yuan.settled();
  return ask.event_id;
}

it('整句只回 👍：不发文字，点在主人最后那句上', async () => {
  const f = yuanFixture();
  const askId = await afterClosing(f, '嗯', '👍', 'telegram');
  expect(f.turns().at(-1)?.status).toBe('replied');
  expect(lastReply(f)).toMatchObject({ text: '👍', reaction_to: askId });
  expect(deltas(f)).toBe('有事叫我');
  expect(done(f)).toMatchObject({ data: { ok: true, text: '👍', reaction_to: askId } });
  expect(f.sends().at(-1)).toMatchObject({ via: 'telegram', text: '👍', react_to: askId });
});

it('❤ 不带 U+FE0F 也认，落账成标准写法', async () => {
  const f = yuanFixture();
  const askId = await afterClosing(f, '谢谢', '❤');
  expect(lastReply(f)).toMatchObject({ text: '❤️', reaction_to: askId });
});

it('主人说了话、模型回 NO_REPLY：点 👍，不沉默', async () => {
  const f = yuanFixture();
  const askId = await afterClosing(f, 'OK', 'NO_REPLY');
  expect(f.turns().at(-1)?.status).toBe('replied');
  expect(lastReply(f)).toMatchObject({ text: '👍', reaction_to: askId });
  expect(deltas(f)).toBe('有事叫我');
  expect(done(f)).toMatchObject({ data: { text: '👍', reaction_to: askId } });
});

it('带内容的话、正常句子：照常文字回复和流式，没有 reaction_to', async () => {
  const f = yuanFixture();
  await afterClosing(f, '明天几点开会', '下午三点。', 'telegram');
  expect(lastReply(f).text).toBe('下午三点。');
  expect(lastReply(f).reaction_to).toBeUndefined();
  expect(deltas(f)).toBe('有事叫我下午三点。');
  expect(f.sends().at(-1)).not.toHaveProperty('react_to');
});

it('「👍 好的我去做」是一句话，不是表情', async () => {
  const f = yuanFixture();
  await afterClosing(f, '做一下', '👍 好的我去做', 'telegram');
  expect(lastReply(f).text).toBe('👍 好的我去做');
  expect(lastReply(f).reaction_to).toBeUndefined();
  expect(deltas(f)).toBe('有事叫我👍 好的我去做');
  expect(f.sends().at(-1)).not.toHaveProperty('react_to');
});

it('定时轮最后一句恰好是 👍：当普通文字发，没有 reaction_to', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ text: '收到' });
  f.say('先说一句', 'telegram'); await f.yuan.settled();
  f.fake.plan.push({ text: '👍' });
  f.tick('打卡', '提醒主人打卡');
  await f.yuan.settled();
  expect(lastReply(f)).toMatchObject({ text: '👍', proactive: true });
  expect(lastReply(f).reaction_to).toBeUndefined();
  expect(f.sends().at(-1)).not.toHaveProperty('react_to');
  expect(done(f)?.type === 'chat.done' && done(f)?.data.reaction_to).toBeFalsy();
});

it('点完表情后主人再发一句，前台请求历史里看得到自己点过的 👍', async () => {
  const f = yuanFixture();
  await afterClosing(f, '嗯', '👍');
  f.fake.plan.push({ text: '好。' });
  f.say('还有一件事'); await f.yuan.settled();
  const history = JSON.stringify(f.body(f.fake.requests.length - 1).messages);
  expect(history).toContain('👍');
});

// 回答还在出的时候主人插话：一轮被切成几段，每段各自收尾。
const reactionTo = (f: F) => f.replies().filter((r) => r.reaction_to !== undefined).map((r) => ({ text: r.text, to: r.reaction_to }));

it('先回答、主人插话、最后只回 👍：回答留着，👍 另落一条点在插话上', async () => {
  const f = yuanFixture();
  const gate = createGate();
  f.fake.plan.push({ text: '这是真回答', gate }, { text: '👍' });
  f.say('问题', 'telegram');
  await waitFor(() => f.fake.requests.length === 1);
  const interject = f.say('满意', 'telegram');
  gate.release(); await f.yuan.settled();
  const rs = f.replies();
  expect(rs).toHaveLength(2);
  expect(rs[0]).toMatchObject({ text: '这是真回答' });
  expect(rs[0]?.reaction_to).toBeUndefined();
  expect(rs[1]).toMatchObject({ text: '👍', reaction_to: interject.event_id });
  expect(deltas(f)).toBe('这是真回答');
  expect(f.sends().map((x) => x.op.split(':')[0])).toEqual(['send', 'react']);
  expect(f.sends().at(-1)).toMatchObject({ via: 'telegram', text: '👍', react_to: interject.event_id });
});

it('回答、连插两句、中途单独一个 👍、又插一句、再说一段：正文两段隔空行没有 👍，👍 点在第二句插话上', async () => {
  const f = yuanFixture();
  const g1 = createGate(); const g2 = createGate();
  f.fake.plan.push({ text: '回答A', gate: g1 }, { text: '👍', gate: g2 }, { text: '没卡住。' });
  f.say('问题', 'telegram');
  await waitFor(() => f.fake.requests.length === 1);
  f.say('哇塞', 'telegram'); const second = f.say('满意', 'telegram');
  g1.release();
  await waitFor(() => f.fake.requests.length === 2);
  f.say('你怎么卡了', 'telegram');
  g2.release(); await f.yuan.settled();
  expect(f.replies()[0]).toMatchObject({ text: '回答A\n\n没卡住。' });
  expect(f.replies()[0]?.text).not.toContain('👍');
  expect(reactionTo(f)).toEqual([{ text: '👍', to: second.event_id }]);
  expect(deltas(f)).toBe('回答A\n\n没卡住。');
  expect(done(f)).toMatchObject({ data: { ok: true, text: '回答A\n\n没卡住。' } });
});

it('回答、插话、NO_REPLY：只回那段回答，不补 👍', async () => {
  const f = yuanFixture();
  const gate = createGate();
  f.fake.plan.push({ text: '回答B', gate }, { text: 'NO_REPLY' });
  f.say('问题');
  await waitFor(() => f.fake.requests.length === 1);
  f.say('好');
  gate.release(); await f.yuan.settled();
  expect(f.replies()).toHaveLength(1);
  expect(lastReply(f)).toMatchObject({ text: '回答B' });
  expect(reactionTo(f)).toEqual([]);
  expect(deltas(f)).toBe('回答B');
  expect(f.turns().at(-1)?.status).toBe('replied');
});

it('👍、插话、👌：两个表情各点在各自那句上，没有文字气泡', async () => {
  const f = yuanFixture();
  const gate = createGate();
  f.fake.plan.push({ text: '👍', gate }, { text: '👌' });
  const first = f.say('问题', 'telegram');
  await waitFor(() => f.fake.requests.length === 1);
  const interject = f.say('好', 'telegram');
  gate.release(); await f.yuan.settled();
  expect(f.replies().every((r) => r.reaction_to !== undefined)).toBe(true);
  expect(reactionTo(f)).toEqual(expect.arrayContaining([{ text: '👍', to: first.event_id }, { text: '👌', to: interject.event_id }]));
  expect(f.replies()).toHaveLength(2);
  expect(deltas(f)).toBe('');
  expect(f.sends().map((x) => x.op.split(':')[0]).sort()).toEqual(['react', 'send']);
  expect(f.sends().find((x) => x.op.startsWith('react:'))).toMatchObject({ react_to: first.event_id });
});
