import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { liveRecents } from '../src/recents/store.ts';
import { yuanFixture } from './agent-helpers.ts';
import { createGate } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';

// 2026-12-02 周三 10:00（上海）
const NOW = new Date('2026-12-02T02:00:00.000Z');
type F = ReturnType<typeof yuanFixture>;
const lastBody = (f: F) => f.fake.requests.at(-1)?.body ?? '';

function filler(out = '{"ops":[]}') {
  const calls: { system: string; prompt: string }[] = [];
  const fillModel = async (system: string, prompt: string) => { calls.push({ system, prompt }); return out; };
  return { calls, fillModel };
}

it('主人说话、元回了话：补记收到这一句和回复，落的那条下一轮背景里看得到', async () => {
  const s = filler(JSON.stringify({ ops: [{ op: 'add', text: '最近在忙搬家' }] }));
  const f = yuanFixture({ fillModel: s.fillModel, now: () => NOW });
  f.fake.plan.push({ text: '加油，搬家辛苦' }, { text: '嗯' });
  f.say('最近在忙搬家'); await f.yuan.settled();
  expect(s.calls).toHaveLength(1);
  expect(s.calls[0]?.prompt).toContain('最近在忙搬家');
  expect(s.calls[0]?.prompt).toContain('加油，搬家辛苦');
  expect(liveRecents(f.ledger).map((r) => r.text)).toEqual(['最近在忙搬家']);
  f.say('在吗'); await f.yuan.settled();
  expect(lastBody(f)).toContain('近期的事');
  expect(lastBody(f)).toContain('最近在忙搬家');
});

it('定时轮回了话：不补记', async () => {
  const s = filler();
  const f = yuanFixture({ fillModel: s.fillModel });
  f.fake.plan.push({ text: '早上好，今天有会' });
  f.tick('晨报', '说早安'); await f.yuan.settled();
  expect(f.replies()).toHaveLength(1);
  expect(s.calls).toHaveLength(0);
});

it('主人说话但元只回了表情：不补记', async () => {
  const s = filler();
  const f = yuanFixture({ fillModel: s.fillModel });
  f.fake.plan.push({ text: 'NO_REPLY' });
  f.say('OK'); await f.yuan.settled();
  expect(f.replies().at(-1)).toMatchObject({ text: '👍' });
  expect(s.calls).toHaveLength(0);
});

it('补记抛错：这一轮照常完成、回复照发，下一轮照常', async () => {
  const f = yuanFixture({ fillModel: async () => { throw new Error('挂了'); }, now: () => NOW });
  f.fake.plan.push({ text: '第一句回复' }, { text: '第二句回复' });
  f.say('一'); await f.yuan.settled();
  expect(f.replies().at(-1)).toMatchObject({ text: '第一句回复' });
  expect(f.events.findLast((e) => e.type === 'chat.done')).toMatchObject({ data: { ok: true } });
  f.say('二'); await f.yuan.settled();
  expect(f.replies().map((r) => (r as { text: string }).text)).toEqual(['第一句回复', '第二句回复']);
  expect(f.turns().map((t) => t.status)).toEqual(['replied', 'replied']);
});

it('没注入 fillModel、也没配 API 模型：不调模型，不报错', async () => {
  const f = yuanFixture({ fillModel: undefined });
  f.config.providers.nokey = { base_url: f.fake.baseUrl, api: 'openai-completions', key: { source: 'env', name: 'YUAN_NO_SUCH_KEY' } };
  f.config.models.consolidate = { provider: 'nokey', model: 'deepseek-flash', thinking: 'off' };
  f.config.models.fallback = null;
  f.fake.plan.push({ text: '在' });
  f.say('在吗'); await f.yuan.settled();
  expect(f.fake.requests).toHaveLength(1);
  expect(f.turns().map((t) => t.status)).toEqual(['replied']);
});

it('settled 返回时补记已落库：连着说两句，两次补记按顺序都落了', async () => {
  const gate = createGate();
  const seen: string[][] = [];
  let n = 0;
  const f: F = yuanFixture({ now: () => NOW, fillModel: async () => {
    n++;
    if (n === 1) await gate.wait;
    seen.push(liveRecents(f.ledger).map((r) => r.text));
    return JSON.stringify({ ops: [{ op: 'add', text: `第${n}条` }] });
  } });
  f.fake.plan.push({ text: '好一' }, { text: '好二' });
  f.say('一');
  await waitFor(() => f.replies().length === 1);
  f.say('二');
  setTimeout(() => gate.release(), 50);
  await f.yuan.settled();
  expect(liveRecents(f.ledger).map((r) => r.text).sort()).toEqual(['第1条', '第2条']);
  expect(seen).toEqual([[], ['第1条']]);
});

it('补记跑完：记忆日志有一条 recents_fill，只带 proposed 和 applied 两个数，没有原文', async () => {
  const s = filler(JSON.stringify({ ops: [{ op: 'add', text: '最近在忙搬家' }, { op: 'close', id: 'x', how: 'done' }] }));
  const f = yuanFixture({ fillModel: s.fillModel, now: () => NOW });
  f.fake.plan.push({ text: '加油' });
  f.say('最近在忙搬家'); await f.yuan.settled();
  const dir = join(f.dataDir, 'logs');
  expect(existsSync(dir)).toBe(true);
  const lines = readdirSync(dir).flatMap((n) => readFileSync(join(dir, n), 'utf8').split('\n')).filter((l) => l.includes('"type":"recents_fill"'));
  expect(lines).toHaveLength(1);
  const entry = JSON.parse(lines[0] as string) as Record<string, unknown>;
  expect(entry).toMatchObject({ type: 'recents_fill', proposed: 2, applied: 1 });
  expect(lines[0]).not.toContain('搬家');
});
