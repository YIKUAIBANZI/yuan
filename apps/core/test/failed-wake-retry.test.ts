import { afterEach, expect, it, vi } from 'vitest';
import { insertConv } from '../src/conversations/store.ts';
import { acceptInput } from '../src/agent/input.ts';
import type { Yuan } from '../src/agent/yuan.ts';
import type { BrainFailure } from '../src/agent/brain/types.ts';
import { yuanFixture } from './agent-helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';

// 大脑答不上的时候：渠道不刷屏，也不一刻不停地重试。
afterEach(() => vi.useRealTimers());

// 先在 telegram 说成一句，之后主动发的话才知道往哪发；然后大脑开始答不上。
async function rig(failure: BrainFailure = 'other') {
  const t = { ms: Date.parse('2026-12-29T04:00:00Z') };
  const claude = new ScriptedBrain('claude', () => '好了');
  const f = yuanFixture({ brains: { claude }, ackJudge: null, now: () => new Date(t.ms) });
  f.yuan.chain.setChain(['claude']);
  f.say('在吗', 'telegram'); await f.yuan.settled();
  claude.mode = failure;
  const sent = f.sends().length;
  const calls = claude.inputs.length;
  return {
    t, claude, f,
    said: () => f.sends().slice(sent).map((s) => s.text),
    called: () => claude.inputs.length - calls,
    wake: (source: 'plan' | 'bot') => f.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,body,created_at) VALUES (?,?,'thr-main','{}',?)")
      .run(`${source}-1`, source, new Date(t.ms).toISOString()),
    /** 定时器走一拍（一秒），返回这一拍有没有去问大脑。 */
    beat: async (y: Yuan = f.yuan) => {
      const before = claude.inputs.length;
      y.report(t.ms); await y.settled(); t.ms += 1000;
      return claude.inputs.length > before;
    },
  };
}
async function beats(r: Awaited<ReturnType<typeof rig>>, seconds: number) {
  const at: number[] = [];
  for (let s = 0; s < seconds; s++) if (await r.beat()) at.push(s);
  return at;
}

it.each(['plan', 'bot'] as const)('%s 叫醒没答成：60 秒里渠道只有一条失败话，重跑落在第 0、5、15、35 秒', async (source) => {
  const r = await rig();
  r.wake(source);
  expect(await beats(r, 60)).toEqual([0, 5, 15, 35]);
  expect(r.said()).toHaveLength(1);
});

it('一直答不上：间隔翻倍到 5 分钟封顶', async () => {
  const r = await rig();
  r.wake('plan');
  expect(await beats(r, 1000)).toEqual([0, 5, 15, 35, 75, 155, 315, 615, 915]);
  expect(r.said()).toHaveLength(1);
});

it.each(['plan', 'bot'] as const)('%s 没答成后重开：第一拍重试一次，不补发失败话；恢复后答完', async (source) => {
  const r = await rig();
  r.wake(source);
  await beats(r, 20);
  await r.f.yuan.close();
  const y = r.f.open();
  expect(await r.beat(y)).toBe(true);
  expect(await r.beat(y)).toBe(false);
  expect(r.said()).toHaveLength(1);
  r.claude.mode = 'ok';
  y.retryWaiting(); await r.beat(y);
  expect(r.f.ledger.pending()).toHaveLength(0);
  expect(r.said().slice(1)).toEqual(['好了']);
});

it('歇着的时候主人说话：马上连清单叫醒一起答', async () => {
  const r = await rig();
  r.wake('plan');
  expect(await r.beat()).toBe(true);
  expect(await r.beat()).toBe(false);
  r.claude.mode = 'ok';
  r.f.say('好了吗', 'telegram'); await r.f.yuan.settled();
  expect(r.f.ledger.pending()).toHaveLength(0);
});

it('歇着的时候接上大脑（retryWaiting）：下一拍就重试', async () => {
  const r = await rig();
  r.wake('plan');
  expect(await r.beat()).toBe(true);
  expect(await r.beat()).toBe(false);
  r.claude.mode = 'ok';
  r.f.yuan.retryWaiting();
  expect(await r.beat()).toBe(true);
  expect(r.f.ledger.pending()).toHaveLength(0);
});

it.each(['plan', 'bot'] as const)('聊天在等时夹着 %s：只有聊天那一句提醒，恢复后都答完', async (source) => {
  const r = await rig();
  r.f.say('帮我看看', 'telegram'); await r.f.yuan.settled();
  const notice = r.said();
  expect(notice).toHaveLength(1);
  r.wake(source);
  const before = r.called();
  await beats(r, 60);
  expect(r.called()).toBeGreaterThan(before);
  expect(r.said()).toEqual(notice);
  r.claude.mode = 'ok';
  r.f.yuan.retryWaiting(); await r.f.yuan.settled(); await r.beat();
  expect(r.f.ledger.pending()).toHaveLength(0);
});

it('聊天在等时夹着定时：定时自己只发一条，恢复后都答完', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const r = await rig();
  r.f.say('帮我看看', 'telegram'); await r.f.yuan.settled();
  r.f.tick('早报', '说早报'); await r.f.yuan.settled();
  expect(r.said()).toHaveLength(2);
  for (let i = 0; i < 10; i++) { r.t.ms += 30_000; await vi.advanceTimersByTimeAsync(30_000); await r.f.yuan.settled(); }
  expect(r.said()).toHaveLength(2);
  r.claude.mode = 'ok';
  r.t.ms += 30_000; await vi.advanceTimersByTimeAsync(30_000); await r.f.yuan.settled();
  expect(r.f.ledger.pending()).toHaveLength(0);
});

it('聊天等了很久，仍每 30 秒重试', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const r = await rig();
  r.f.say('帮我看看', 'telegram'); await r.f.yuan.settled();
  for (let i = 0; i < 40; i++) {
    const before = r.called();
    r.t.ms += 30_000; await vi.advanceTimersByTimeAsync(30_000); await r.f.yuan.settled();
    expect(r.called()).toBeGreaterThan(before);
  }
  expect(r.said()).toHaveLength(1);
});

it('两条对话都在等、大脑掉了登录、两边快慢不同：不会互相叫醒', async () => {
  const r = await rig('auth');
  // 快慢一样时两边总是同时收尾，复现不出来。
  const start = r.claude.startTurn.bind(r.claude);
  let k = 0;
  r.claude.startTurn = (input) => {
    const turn = start(input);
    const ms = k++ % 2 ? 25 : 10;
    return { ...turn, done: turn.done.then(async (result) => { await new Promise((ok) => setTimeout(ok, ms)); return result; }) };
  };
  const side = insertConv(r.f.ledger.db, { kind: 'side', parent: 'main', title: '旁', at: new Date().toISOString() });
  r.f.say('主线这句', 'telegram');
  acceptInput({ ...r.f }, { source: 'chat', via: 'web', conv: side.id, text: '旁聊那句' });
  const pause = () => new Promise((ok) => setTimeout(ok, 500));
  await pause();
  const settled = r.called();
  await pause();
  expect(r.called()).toBe(settled);
  expect(r.f.ledger.db.prepare('SELECT COUNT(*) n FROM brain_waits').get()).toEqual({ n: 2 });
});
