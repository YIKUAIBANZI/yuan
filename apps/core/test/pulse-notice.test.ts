import { afterEach, describe, expect, it } from 'vitest';
import { acceptInput } from '../src/agent/input.ts';
import { startPulse, type PulseRun } from '../src/pulse/pulse.ts';
import { insertPulse, setPulseInbound } from '../src/pulse/store.ts';
import { yuanFixture } from './agent-helpers.ts';
import { present, testWorkers } from './helpers.ts';

const TZ = 'Asia/Shanghai';
const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

function rig(when = '2026-12-02T10:00:00+08:00') {
  const clock = { now: new Date(when) };
  const f = yuanFixture({ workers: testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }), now: () => clock.now });
  f.ledger.db.prepare("INSERT INTO inbound(id,source,body,processed,created_at) VALUES ('in-owner','chat','先写周报草稿',1,?)").run(new Date(clock.now.getTime() - 3600_000).toISOString());
  const pulse = startPulse({ ledger: f.ledger, dataDir: f.dataDir, timezone: TZ, now: () => clock.now, tickMs: 2_000_000_000,
    hub: { publish() {} }, search: async () => [],
    yuan: { onTurnEnd: (cb) => f.yuan.onTurnEnd(cb), pulseSoon: (run: PulseRun) => run({ now: clock.now, memory: '', complete: async () => JSON.stringify({ do: { title: '起草周报', from: 'in-owner', todo: '汇总本周数据成草稿' }, watch: [] }) }) },
    accept: (input) => acceptInput(f, input),
  });
  closers.push(pulse.stop);
  const dispatch = (args: object = {}) => ({ name: 'dispatch_task', arguments: { title: '起草周报', goal: '汇总本周数据成草稿。交一份 Markdown。', worker: 'fake', ...args } });
  const deltas = () => f.events.filter((e) => e.type === 'chat.delta').map((e) => e.data.text).join('');
  const run = async (manual = false) => { await (manual ? pulse.runNow() : pulse.tick()); await f.yuan.settled(); };
  return { ...f, clock, pulse, dispatch, deltas, run };
}

describe('主动中档：实际派工回执之后交代', () => {
  it('新派工成功，即使模型沿用 NO_REPLY，也说清派给谁、先做什么；同一拍不另占额度', async () => {
    const f = rig();
    f.fake.plan.push({ toolCalls: [f.dispatch()] }, { text: 'NO_REPLY' });
    await f.run();
    expect(f.replies().map((r) => r.text)).toEqual(['「起草周报」已派给 fake，先做：汇总本周数据成草稿；结果回来再交代。']);
    expect(f.deltas()).toBe(f.replies()[0]?.text);
    expect(f.deltas()).not.toContain('NO_REPLY');
    expect(f.ledger.db.prepare('SELECT kind,outcome FROM pulse_runs').all()).toEqual([{ kind: 'do', outcome: 'sent' }]);
    f.yuan.kick(); await f.yuan.settled();
    await f.pulse.tick();
    expect(f.replies()).toHaveLength(1);
  });

  it('模型已有具体交代，只发这一句，不再补一条', async () => {
    const f = rig();
    const text = '周报已派给 fake，先整理数据，草稿回来再给你。';
    f.fake.plan.push({ toolCalls: [f.dispatch()] }, { text });
    await f.run();
    expect(f.replies().map((r) => r.text)).toEqual([text]);
    expect(f.deltas()).toBe(text);
  });

  it.each([false, true])('无新动作或派工失败（%s）：仍静默，不能说已派', async (failed) => {
    const f = rig();
    if (failed) f.fake.plan.push({ toolCalls: [f.dispatch({ paths: ['invalid-without-repo'] })] });
    f.fake.plan.push({ text: 'NO_REPLY' });
    await f.run();
    expect(f.replies()).toEqual([]);
    expect(f.deltas()).toBe('');
  });

  it('第三件的交代共用原槽；下一小时第四件不起轮', async () => {
    const f = rig();
    for (const h of [8, 9]) insertPulse(f.ledger, { at: new Date(`2026-12-02T0${h}:00:00+08:00`), kind: 'do', title: '之前的事' });
    f.fake.plan.push({ toolCalls: [f.dispatch()] }, { text: 'NO_REPLY' });
    await f.run();
    expect(f.replies()).toHaveLength(1);
    const calls = f.fake.requests.length;
    f.clock.now = new Date('2026-12-02T11:00:00+08:00');
    await f.run();
    expect(f.fake.requests).toHaveLength(calls);
    expect(f.ledger.db.prepare('SELECT COUNT(*) n FROM pulse_runs').get()).toEqual({ n: 3 });
  });

  it('23 点派工成功，模型想当场交代也不漏字；凌晨不自动判', async () => {
    const f = rig('2026-12-02T23:00:00+08:00');
    f.fake.plan.push({ toolCalls: [f.dispatch()] }, { text: '周报已派出，明早交稿。' });
    await f.run();
    expect(f.replies()).toEqual([]);
    expect(f.deltas()).toBe('');
    expect(f.ledger.db.prepare("SELECT COUNT(*) n FROM effects WHERE kind='start_assignment'").get()).toEqual({ n: 1 });
    const calls = f.fake.requests.length;
    f.clock.now = new Date('2026-12-03T07:59:00+08:00');
    await f.run();
    expect(f.fake.requests).toHaveLength(calls);
  });

  it('白天排队，到夜里才收尾：不推交代', async () => {
    const f = rig('2026-12-02T22:59:00+08:00');
    f.fake.plan.push({ toolCalls: [f.dispatch()] }, { text: 'NO_REPLY' });
    f.yuan.onTurnStart(() => { f.clock.now = new Date('2026-12-02T23:01:00+08:00'); });
    await f.run();
    expect(f.replies()).toEqual([]);
    expect(f.deltas()).toBe('');
  });

  it('手动现在看一眼保留夜间、日额度的显式例外', async () => {
    const f = rig('2026-12-03T02:00:00+08:00');
    for (let n = 0; n < 3; n++) insertPulse(f.ledger, { at: new Date('2026-12-03T00:00:00+08:00'), kind: 'do', title: '旧事' });
    f.fake.plan.push({ toolCalls: [f.dispatch()] }, { text: 'NO_REPLY' });
    await f.run(true);
    expect(f.replies()).toHaveLength(1);
    expect(f.deltas()).not.toContain('NO_REPLY');
  });

  it('渠道同样只发一次交代，NO_REPLY 不进 outbox', async () => {
    const f = rig();
    f.ledger.db.prepare("UPDATE inbound SET via='telegram' WHERE id='in-owner'").run();
    f.fake.plan.push({ toolCalls: [f.dispatch()] }, { text: 'NO_REPLY' });
    await f.run();
    expect(f.sends()).toHaveLength(1);
    expect(f.sends()[0]).toMatchObject({ via: 'telegram', proactive: true, text: f.replies()[0]?.text });
    expect(f.sends()[0]?.text).not.toContain('NO_REPLY');
  });

  it('没有新事实，模型最后 NO_REPLY 时，前面的半句话也不流出', async () => {
    const f = rig();
    f.fake.plan.push({ text: '我先看一下。', toolCalls: [{ name: 'list_tasks', arguments: {} }] }, { text: 'NO_REPLY' });
    await f.run();
    expect(f.replies()).toEqual([]);
    expect(f.deltas()).toBe('');
  });

  it('后台排队期间额度已用完，执行时再验门，不起第四件', async () => {
    const f = rig();
    let queued: PulseRun | undefined;
    const accepted: string[] = [];
    const delayed = startPulse({ ledger: f.ledger, dataDir: f.dataDir, timezone: TZ, now: () => f.clock.now, tickMs: 2_000_000_000,
      hub: { publish() {} }, search: async () => [],
      yuan: { onTurnEnd() {}, pulseSoon: async (run) => { queued = run; } },
      accept: (i) => { accepted.push(i.text); return { event_id: 'in-delayed' }; },
    });
    closers.push(delayed.stop);
    await delayed.tick();
    for (let n = 0; n < 3; n++) insertPulse(f.ledger, { at: new Date('2026-12-02T08:00:00+08:00'), kind: 'do', title: '其他已占槽' });
    let judged = false;
    await present(queued)({ now: f.clock.now, memory: '', complete: async () => { judged = true; return JSON.stringify({ do: { title: '第四件', from: 'in-owner', todo: '整理草稿' }, watch: [] }); } });
    expect(judged).toBe(false);
    expect(accepted).toEqual([]);
  });

  it('普通定时没有 pulse 关联，不因派工擅自补话', async () => {
    const f = rig();
    f.fake.plan.push({ toolCalls: [f.dispatch()] }, { text: 'NO_REPLY' });
    f.tick('其他定时', '检查一下'); await f.yuan.settled();
    expect(f.replies()).toEqual([]);
  });

  it('原票已交代过同一回执，不重说', async () => {
    const f = rig();
    f.fake.plan.push({ toolCalls: [f.dispatch()] }, { text: 'NO_REPLY' });
    await f.run();
    const p = f.ledger.db.prepare('SELECT inbound_id FROM pulse_runs').get() as { inbound_id: string };
    // 模拟重放已经发布的轮，保留 reply_notes 作为已告知证据。
    f.ledger.db.prepare('UPDATE pulse_runs SET outcome=NULL').run();
    const next = acceptInput(f, { source: 'schedule', scheduleName: '先做', text: '只检查这次派工回执' });
    setPulseInbound(f.ledger, 1, next.event_id);
    f.ledger.db.prepare("UPDATE effects SET op_id=? WHERE kind='start_assignment'").run(`dispatch:turn-${next.event_id}:1`);
    f.fake.plan.push({ text: 'NO_REPLY' });
    await f.yuan.settled();
    expect(f.replies()).toHaveLength(1);
    expect(p.inbound_id).toBeTruthy();
  });
});
