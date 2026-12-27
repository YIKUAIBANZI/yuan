import { expect, it } from 'vitest';
import { addRecent, liveRecent } from '../src/recents/store.ts';
import { yuanFixture } from './agent-helpers.ts';
import { createGate } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';

// 2026-12-02 周三 10:00（上海）
const NOW = new Date('2026-12-02T02:00:00.000Z');
const ASK = '顺口问一句上面「刚过去的」里';
type F = ReturnType<typeof yuanFixture>;
const add = (f: F, text: string, date: string) =>
  addRecent(f.ledger, { text, date, source: 'owner', srcEventIds: [], timezone: 'Asia/Shanghai', now: NOW });
const lastBody = (f: F) => f.fake.requests.at(-1)?.body ?? '';
const askedAt = (f: F, id: string) => liveRecent(f.ledger, id)?.asked_at;
const rig = () => {
  const f = yuanFixture({ now: () => NOW });
  const near = add(f, '昨天聚餐', '2026-12-01');
  const far = add(f, '上周看牙', '2026-11-30');
  return { f, near, far };
};

it('日常聊天轮：不塞强制顺口追问指令，不自动标问过，但背景仍带近期的事供相关话题自然接上', async () => {
  const { f, near, far } = rig();
  f.fake.plan.push({ text: '在呢' });
  f.say('在吗'); await f.yuan.settled();
  expect(lastBody(f)).not.toContain(ASK);
  expect(lastBody(f)).toContain('昨天聚餐');
  expect(lastBody(f)).toContain('上周看牙');
  expect(askedAt(f, near.id)).toBeNull();
  expect(askedAt(f, far.id)).toBeNull();
});

it('晨报/收尾调 jot(asked) 后真正发出回复：asked_at 才落库', async () => {
  const { f, near, far } = rig();
  f.fake.plan.push(
    { toolCalls: [{ name: 'jot', arguments: { op: 'asked', id: near.id } }] },
    { text: '早安，昨天聚餐玩得开心吗？' },
  );
  f.tick('晨报', '晨报'); await f.yuan.settled();
  expect(f.replies().at(-1)).toMatchObject({ text: '早安，昨天聚餐玩得开心吗？' });
  expect(askedAt(f, near.id)).toBeTruthy();
  expect(askedAt(f, far.id)).toBeNull();
});

it('晚间收尾调了 jot(asked) 但中途被打断重启：asked_at 不落库，不会把未发出的追问烧掉', async () => {
  const { f, near } = rig();
  const gate = createGate();
  f.fake.plan.push(
    { toolCalls: [{ name: 'jot', arguments: { op: 'asked', id: near.id } }] },
    { gate, text: '不会说完' },
  );
  f.tick('晚间收尾', '晚间收尾');
  await waitFor(() => f.fake.requests.length === 2);
  // 工具已经执行过，但回复还没发出去：此时数据库里 asked_at 必须还是 null。
  expect(askedAt(f, near.id)).toBeNull();
  await f.yuan.close();
  await f.open().recoverInterrupted();
  expect(askedAt(f, near.id)).toBeNull();
});

it('调了 jot(asked) 但最终回了 NO_REPLY 或中途被叫停：asked_at 不落库', async () => {
  const { f, near, far } = rig();
  f.fake.plan.push(
    { toolCalls: [{ name: 'jot', arguments: { op: 'asked', id: near.id } }] },
    { text: 'NO_REPLY' },
  );
  f.tick('晨报', '晨报'); await f.yuan.settled();
  expect(askedAt(f, near.id)).toBeNull();

  const gate = createGate();
  f.fake.plan.push(
    { toolCalls: [{ name: 'jot', arguments: { op: 'asked', id: far.id } }] },
    { gate, text: '还没说完' },
  );
  f.say('聊聊看牙');
  await waitFor(() => f.fake.requests.length === 4);
  expect(await f.yuan.stop('web')).toBe('stopped');
  expect(askedAt(f, far.id)).toBeNull();
});
