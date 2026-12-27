import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { liveSuggestions, replaceSuggestions } from '../src/suggest/store.ts';
import { yuanFixture } from './agent-helpers.ts';
import { createGate } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';

const T0 = new Date('2026-12-02T02:00:00.000Z').getTime();
const MIN = 60_000;
const one = JSON.stringify({ items: [{ title: '验一下搬家清单', why: '你说搬完还没验', ask: '帮我验一下搬家清单' }] });

/** 假时钟：t 是「过了几分钟」；模型每被问一次记一笔。 */
function rig(out: () => string = () => one) {
  let t = 0;
  const calls: string[] = [];
  const suggestModel = async (_system: string, prompt: string) => { calls.push(prompt); return out(); };
  const f = yuanFixture({ now: () => new Date(T0 + t * MIN), suggestModel });
  const at = (min: number) => { t = min; };
  const look = async () => { f.yuan.suggestSoon(); await f.yuan.settled(); };
  const chat = async (text: string) => { f.fake.plan.push({ text: '好' }); f.say(text); await f.yuan.settled(); };
  const logs = () => { const dir = join(f.dataDir, 'logs'); return existsSync(dir) ? readdirSync(dir).flatMap((n) => readFileSync(join(dir, n), 'utf8').split('\n')).filter(Boolean) : []; };
  return { f, calls, at, look, chat, logs };
}

it('账本里一句主人的话都没有：不调模型', async () => {
  const r = rig();
  r.f.ledger.db.prepare("INSERT INTO turns (id,via,source,status,started_at,ended_at) VALUES ('t1','web','schedule','silent',?,?)").run(new Date(T0).toISOString(), new Date(T0).toISOString());
  r.at(30);
  await r.look();
  expect(r.calls).toHaveLength(0);
});

it('一阵活动只想一次：结束 10 分钟前不想，满 10 分钟想一次，之后没有新的一轮不再想，新一轮静下来再想一次', async () => {
  const r = rig();
  await r.chat('我最近在搬家');
  r.at(9); await r.look();
  expect(r.calls).toHaveLength(0);
  r.at(10); await r.look();
  expect(r.calls).toHaveLength(1);
  r.at(25); await r.look();
  expect(r.calls).toHaveLength(1);
  r.at(30); await r.chat('搬完了');
  r.at(35); await r.look();
  expect(r.calls).toHaveLength(1);
  r.at(40); await r.look();
  expect(r.calls).toHaveLength(2);
  r.at(60); await r.look();
  expect(r.calls).toHaveLength(2);
});

it('有轮正在跑：不调；跑完静满 10 分钟再调', async () => {
  const r = rig();
  await r.chat('我最近在搬家');
  r.at(30);
  const gate = createGate();
  const before = r.f.fake.requests.length;
  r.f.fake.plan.push({ text: '在聊', pauseAfterChars: 1, gate });
  r.f.say('又想起一件事');
  await waitFor(() => r.f.fake.requests.length > before);
  await r.look();
  expect(r.calls).toHaveLength(0);
  gate.release(); await r.f.yuan.settled();
  r.at(35); await r.look();
  expect(r.calls).toHaveLength(0);
  r.at(40); await r.look();
  expect(r.calls).toHaveLength(1);
});

it('成功：推 suggestions.updated，带换完之后 live 的整组；日志只记个数', async () => {
  const r = rig();
  replaceSuggestions(r.f.ledger, [{ title: '旧的', why: '旧理由', ask: '帮我做旧的' }], new Date(T0 - 60 * MIN));
  await r.chat('我最近在搬家');
  r.at(10); await r.look();
  const live = liveSuggestions(r.f.ledger);
  expect(live.map((s) => s.title)).toEqual(['验一下搬家清单']);
  const updates = r.f.events.filter((e) => e.type === 'suggestions.updated');
  expect(updates).toEqual([{ type: 'suggestions.updated', data: { suggestions: live } }]);
  const line = r.logs().find((l) => l.includes('"type":"suggest"'));
  expect(JSON.parse(line as string)).toEqual({ type: 'suggest', proposed: 1, kept: 1 });
});

it('模型失败：记 suggest_failed，旧的一批还在，没有新的一轮之前不追着重试', async () => {
  let fail = true;
  const r = rig(() => { if (fail) throw new Error('挂了'); return one; });
  replaceSuggestions(r.f.ledger, [{ title: '旧的', why: '旧理由', ask: '帮我做旧的' }], new Date(T0 - 60 * MIN));
  await r.chat('我最近在搬家');
  r.at(10); await r.look();
  expect(r.calls).toHaveLength(1);
  expect(r.logs().some((l) => l.includes('"type":"suggest_failed"'))).toBe(true);
  expect(liveSuggestions(r.f.ledger).map((s) => s.title)).toEqual(['旧的']);
  expect(r.f.events.some((e) => e.type === 'suggestions.updated')).toBe(false);
  fail = false;
  r.at(30); await r.look();
  expect(r.calls).toHaveLength(1);
  r.at(40); await r.chat('搬完了');
  r.at(50); await r.look();
  expect(r.calls).toHaveLength(2);
  expect(liveSuggestions(r.f.ledger).map((s) => s.title)).toEqual(['验一下搬家清单']);
});

it('重启（同一个账本新建一个元）：不会因为重启把同一阵活动再想一遍', async () => {
  const r = rig();
  await r.chat('我最近在搬家');
  r.at(10); await r.look();
  expect(r.calls).toHaveLength(1);
  const again = r.f.open();
  r.at(30);
  again.suggestSoon(); await again.settled();
  expect(r.calls).toHaveLength(1);
});
