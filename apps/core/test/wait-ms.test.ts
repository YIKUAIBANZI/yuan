import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createGate } from './fakes/fake-llm.ts';
import { yuanFixture } from './agent-helpers.ts';
import { waitFor } from './helpers.ts';

// context 行里的 wait_ms：主人最早那句话落盘 → 第一个字真发给他。
const recall = { name: 'recall', arguments: { query: '上周' } };
const contexts = (f: ReturnType<typeof yuanFixture>) => readdirSync(join(f.dataDir, 'logs')).filter((n) => n.startsWith('core-'))
  .flatMap((n) => readFileSync(join(f.dataDir, 'logs', n), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; turn_id: string; wait_ms: number | null }))
  .filter((l) => l.type === 'context');

it('聊一句、元回了字：wait_ms 是不小于 0 的数', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ text: '在' });
  f.say('在吗'); await f.yuan.settled();
  const [row] = contexts(f);
  expect(contexts(f)).toHaveLength(1);
  expect(row?.wait_ms).toBeGreaterThanOrEqual(0);
  expect(row?.wait_ms).toBeLessThan(10_000);
});

it('定时起的轮先出了字、主人才插话：wait_ms 是 null，不是负数', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ text: '我先翻翻。', toolCalls: [recall] }, { gate, text: '都看了' });
  f.tick('巡检', '有事就说');
  // 第二次请求在闸门后：此时字已经发出去了。
  await waitFor(() => f.fake.requests.length === 2);
  f.say('顺便问一句');
  gate.release(); await f.yuan.settled();
  expect(f.events.some((e) => e.type === 'chat.delta')).toBe(true);
  // 这一轮每一行 context 都不许有数：出字时批里还没有主人的话。
  expect(contexts(f).length).toBeGreaterThan(0);
  expect(contexts(f).map((c) => c.wait_ms)).not.toContainEqual(expect.any(Number));
});

it('整轮只出 NO_REPLY、一个字没往外说：wait_ms 是 null', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ text: 'NO_REPLY' });
  f.say('在吗'); await f.yuan.settled();
  expect(f.events.filter((e) => e.type === 'chat.delta')).toEqual([]);
  expect(contexts(f)).toHaveLength(1);
  expect(contexts(f)[0]?.wait_ms).toBeNull();
});
