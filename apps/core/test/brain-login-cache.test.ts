import { Hono } from 'hono';
import { expect, it } from 'vitest';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import { mountBrain } from '../src/http/brain.ts';
import type { Availability } from '../src/agent/brain/types.ts';
import { yuanFixture } from './agent-helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { fakeKeychain, testLive } from './helpers.ts';

// 登录探测十分钟内不重复：连着聊不该每轮都起一次 CLI 去问「登录了没」。
class CountingBrain extends ScriptedBrain {
  probes = 0;
  override async detect(): Promise<Availability> { this.probes++; return { ok: true }; }
}

function rig() {
  let at = Date.parse('2026-12-01T10:00:00+08:00');
  const claude = new CountingBrain('claude', () => '答');
  return { claude, tick: (ms: number) => { at += ms; }, opts: { brains: { claude }, now: () => new Date(at) } };
}

async function open() {
  const r = rig();
  const f = yuanFixture(r.opts);
  f.yuan.chain.setChain(['claude', 'codex', 'deepseek']);
  f.yuan.chain.setPick('claude', { model: 'opus', effort: 'high' });
  const say = async (text: string) => { f.say(text); await f.yuan.settled(); };
  return { ...r, f, say };
}

it('连着聊两轮：只探测一次登录', async () => {
  const r = await open();
  await r.say('一');
  await r.say('二');
  expect(r.f.replies().map((e) => e.text)).toEqual(['答', '答']);
  expect(r.claude.probes).toBe(1);
});

it('这一轮没答成：下一轮重新探测，不信上次的结果', async () => {
  const r = await open();
  await r.say('一');
  r.claude.mode = 'auth';
  await r.say('二');
  r.claude.mode = 'ok';
  await r.f.yuan.chain.tick();
  const before = r.claude.probes;
  await r.say('三');
  expect(r.f.replies().at(-1)).toMatchObject({ text: '答' });
  expect(r.claude.probes).toBe(before + 1);
});

it('过了十分钟：再探测一次；没到十分钟不探', async () => {
  const r = await open();
  await r.say('一');
  r.tick(9 * 60_000);
  await r.say('二');
  expect(r.claude.probes).toBe(1);
  r.tick(2 * 60_000);
  await r.say('三');
  expect(r.claude.probes).toBe(2);
});

it('看板重新检测：连带忘掉登录缓存，下一轮重新探测', async () => {
  const r = await open();
  const app = new Hono();
  mountBrain(app, { chain: r.f.yuan.chain, models: r.f.yuan.models, permits: new BrainPermits(r.f.ledger, { onChange: () => {} }), ledger: r.f.ledger, live: testLive(r.f.config),
    security: { env: {}, runSecurity: fakeKeychain().runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => {} });
  await r.say('一');
  const afterChat = r.claude.probes;
  expect(afterChat).toBe(1);
  expect((await app.request('/api/brain/detect', { method: 'POST' })).status).toBe(200);
  const afterDetect = r.claude.probes;
  expect(afterDetect).toBeGreaterThan(afterChat);
  await r.say('二');
  expect(r.claude.probes).toBe(afterDetect + 1);
});
