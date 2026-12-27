import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PulseRun } from '../src/pulse/pulse.ts';
import { startPulse } from '../src/pulse/pulse.ts';
import { NoSearchKey } from '../src/agent/hands/search.ts';
import type { TurnEnd, TurnOutcome } from '../src/agent/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { setSetting } from '../src/settings/store.ts';
import { present } from './helpers.ts';

const TZ = 'Asia/Shanghai';
const at = (s: string) => new Date(`${s}+08:00`);
const MIN = 60_000;
const HOUR = 3_600_000;
// 2026-12-02 周三 10:00（上海）；昨天零点是 12-01 00:00
const NOW = '2026-12-02T10:00:00';
const NONE = '{"do":null,"watch":[]}';

const opened: { stop(): void; ledger: Ledger }[] = [];
afterEach(() => { for (const o of opened.splice(0)) { o.stop(); o.ledger.close(); } });

type PulseRow = { kind: string; title: string | null; src_event_id: string | null; inbound_id: string | null; outcome: string | null };

function rig(start = NOW) {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-pulse-')));
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-pulse-data-'));
  const clock = { ms: at(start).getTime() };
  const prompts: string[] = [];
  let reply = NONE;
  const accepted: { scheduleName: string; text: string }[] = [];
  const ends: ((e: TurnEnd) => void)[] = [];
  const yuan = {
    onTurnEnd: (cb: (e: TurnEnd) => void) => { ends.push(cb); },
    pulseSoon: (run: PulseRun) => run({ now: new Date(clock.ms), memory: '主人在做外贸', complete: async (_system, prompt) => { prompts.push(prompt); return reply; } }),
  };
  const pulse = startPulse({
    ledger, dataDir, timezone: TZ, yuan, now: () => new Date(clock.ms), tickMs: 2_000_000_000, hub: { publish() {} },
    search: async () => { throw new NoSearchKey('没配搜索 key'); },
    accept: (input) => { accepted.push({ scheduleName: input.scheduleName, text: input.text }); return { event_id: `in-pulse-${accepted.length}` }; },
  });
  opened.push({ stop: pulse.stop, ledger });
  const said = (id: string, body: string, when: string, source = 'chat') =>
    ledger.db.prepare('INSERT INTO inbound (id,source,body,processed,created_at) VALUES (?,?,?,1,?)').run(id, source, body, at(when).toISOString());
  /** 主人 ago 毫秒前说过话，让「24 小时内说过话」成立。 */
  const spoke = (ago = HOUR) => ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES (?,'chat','在吗',1,?)").run(`in-spoke-${Math.random()}`, new Date(clock.ms - ago).toISOString());
  const run = (kind: string, when: string, extra: { outcome?: string; title?: string } = {}) =>
    ledger.db.prepare('INSERT INTO pulse_runs (at,kind,title,outcome) VALUES (?,?,?,?)').run(at(when).toISOString(), kind, extra.title ?? null, extra.outcome ?? null);
  const runs = () => ledger.db.prepare('SELECT kind,title,src_event_id,inbound_id,outcome FROM pulse_runs ORDER BY id').all() as PulseRow[];
  const turnEnd = (inboundId: string, outcome: TurnOutcome) => {
    for (const cb of ends) cb({ turnId: 'turn-1', source: 'schedule', via: 'web', outcome, scheduleName: null, inboundIds: [inboundId], text: outcome === 'replied' ? '好' : null });
  };
  const blockOf = (prompt: string, kind: string) => new RegExp(`<yuan_data kind="${kind}">\\n([\\s\\S]*?)\\n</yuan_data>`).exec(prompt)?.[1] ?? '';
  return { ledger, clock, prompts, accepted, pulse, said, spoke, run, runs, turnEnd, blockOf, setReply: (r: string) => { reply = r; } };
}
const doReply = (from: string, extra: object = {}) => JSON.stringify({ do: { title: '写周报草稿', from, todo: '先把本周数据汇总成草稿', ...extra }, watch: [] });

describe('每小时一拍：什么时候判', () => {
  it('白天、主人一小时前说过话、表是空的：判一次，落一行 idle', async () => {
    const f = rig(); f.spoke();
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(1);
    expect(f.runs()).toEqual([{ kind: 'idle', title: null, src_event_id: null, inbound_id: null, outcome: null }]);
  });

  it.each([
    ['2026-12-02T07:59:00', 0], ['2026-12-02T08:00:00', 1], ['2026-12-02T22:59:00', 1], ['2026-12-02T23:00:00', 1], ['2026-12-02T23:59:00', 1], ['2026-12-03T00:00:00', 0],
  ])('主人时区 %s：判过 %i 次', async (when, calls) => {
    const f = rig(when); f.spoke();
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(calls);
  });

  it('上一拍 59 分钟前不判，满 60 分钟判', async () => {
    const f = rig(); f.spoke();
    f.run('idle', '2026-12-02T09:01:00');
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(0);
    f.clock.ms += MIN;
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(1);
  });

  it('主人 24 小时没说话不判；定时来话不算他说话', async () => {
    const f = rig(); f.spoke(25 * HOUR);
    f.said('in-sched', '晨报', '2026-12-02T09:00:00', 'schedule');
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(0);
    expect(f.runs()).toEqual([]);
  });

  it('设置里关了不判；没设过算开', async () => {
    const f = rig(); f.spoke();
    setSetting(f.ledger, 'pulse', false);
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(0);
    setSetting(f.ledger, 'pulse', true);
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(1);
  });

  it('今天已经算数满 3 条：不判，不调模型', async () => {
    const f = rig('2026-12-02T14:00:00'); f.spoke();
    f.run('do', '2026-12-02T08:10:00', { title: '甲' }); f.run('do', '2026-12-02T09:30:00', { title: '乙' });
    f.run('watch', '2026-12-02T11:00:00', { outcome: 'sent' });
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(0);
  });
});

describe('每小时一拍：判完起什么', () => {
  it('合格的 do：起「先做」，文字里有标题、原话、todo，原话在数据块里；落 do 行带 title、src、inbound', async () => {
    const f = rig(); f.spoke();
    f.said('in-weekly', '今天把周报草稿弄了', '2026-12-01T15:00:00');
    f.setReply(doReply('in-weekly'));
    await f.pulse.tick();
    expect(f.accepted).toHaveLength(1);
    const first = present(f.accepted[0]);
    expect(first.scheduleName).toBe('先做');
    expect(first.text).toContain('写周报草稿');
    expect(first.text).toContain('先把本周数据汇总成草稿');
    expect(f.blockOf(first.text, 'pulse')).toContain('他 12-01 15:00 说的：今天把周报草稿弄了');
    expect(f.runs()).toEqual([{ kind: 'do', title: '写周报草稿', src_event_id: 'in-weekly', inbound_id: 'in-pulse-1', outcome: null }]);
  });

  it.each([
    ['from 是编的', 'in-nope'],
    ['from 是前天的话', 'in-old'],
    ['那条来话不是主人说的', 'in-sched'],
  ])('%s：不起「先做」，落 idle', async (_name, from) => {
    const f = rig(); f.spoke();
    f.said('in-old', '要把发票整理了', '2026-11-30T15:00:00');
    f.said('in-sched', '要把发票整理了', '2026-12-01T15:00:00', 'schedule');
    f.setReply(doReply(from));
    await f.pulse.tick();
    expect(f.accepted).toEqual([]);
    expect(f.runs().map((r) => r.kind)).toEqual(['idle']);
  });

  it('do 为 null、watch 为 true、从没看过：起「看到的」，落 watch 行', async () => {
    const f = rig(); f.spoke();
    f.setReply('{"do":null,"watch":["x"]}');
    await f.pulse.tick();
    expect(f.accepted.map((a) => a.scheduleName)).toEqual(['看到的']);
    expect(present(f.accepted[0]).text).toMatch(/^看到的。/);
    expect(f.runs()).toEqual([{ kind: 'watch', title: null, src_event_id: null, inbound_id: 'in-pulse-1', outcome: null }]);
  });

  it('watch 为 true 但上一次看不到 4 小时：不起，落 idle；满 4 小时起', async () => {
    const f = rig(); f.spoke(); f.setReply('{"do":null,"watch":["x"]}');
    f.run('watch', '2026-12-02T06:01:00');
    await f.pulse.tick();
    expect(f.accepted).toEqual([]);
    expect(f.runs().map((r) => r.kind)).toEqual(['watch', 'idle']);
    f.clock.ms = at('2026-12-02T11:00:00').getTime();
    f.run('watch', '2026-12-02T07:00:00');
    await f.pulse.tick();
    expect(f.accepted.map((a) => a.scheduleName)).toEqual(['看到的']);
  });

  it('do 和 watch 都有：只起「先做」', async () => {
    const f = rig(); f.spoke();
    f.said('in-weekly', '今天把周报草稿弄了', '2026-12-01T15:00:00');
    f.setReply(JSON.stringify({ do: { title: '写周报草稿', from: 'in-weekly', todo: '汇总数据' }, watch: ['x'] }));
    await f.pulse.tick();
    expect(f.accepted.map((a) => a.scheduleName)).toEqual(['先做']);
    expect(f.runs().map((r) => r.kind)).toEqual(['do']);
  });

  it('都没有：不调 accept，落 idle', async () => {
    const f = rig(); f.spoke();
    await f.pulse.tick();
    expect(f.accepted).toEqual([]);
    expect(f.runs().map((r) => r.kind)).toEqual(['idle']);
  });

  it('模型回的不是 JSON：不调 accept，仍落一行 idle，这一小时不重试', async () => {
    const f = rig(); f.spoke();
    f.setReply('今天没什么可做的');
    await f.pulse.tick();
    expect(f.accepted).toEqual([]);
    expect(f.runs().map((r) => r.kind)).toEqual(['idle']);
    f.clock.ms += MIN;
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(1);
  });
});

describe('每小时一拍：一天最多 3 条怎么数', () => {
  it('「先做」一起就算一条：今天已有两条，再起一条后下一拍不判', async () => {
    const f = rig(); f.spoke();
    f.run('do', '2026-12-02T08:05:00', { title: '甲' }); f.run('do', '2026-12-02T08:10:00', { title: '乙' });
    f.said('in-weekly', '今天把周报草稿弄了', '2026-12-01T15:00:00');
    f.setReply(doReply('in-weekly'));
    await f.pulse.tick();
    expect(f.accepted).toHaveLength(1);
    f.clock.ms += 61 * MIN;
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(1);
  });

  it.each([
    ['replied', 'sent', 0], ['silent', 'silent', 1],
  ] as const)('「看到的」那一轮 %s：outcome 填 %s，下一拍多判 %i 次', async (outcome, filled, again) => {
    const f = rig(); f.spoke();
    f.run('do', '2026-12-02T08:05:00', { title: '甲' }); f.run('do', '2026-12-02T08:10:00', { title: '乙' });
    f.setReply('{"do":null,"watch":["x"]}');
    await f.pulse.tick();
    expect(f.accepted.map((a) => a.scheduleName)).toEqual(['看到的']);
    f.turnEnd('in-pulse-1', outcome);
    expect(f.runs().at(-1)).toMatchObject({ kind: 'watch', outcome: filled });
    f.clock.ms += 61 * MIN;
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(1 + again);
  });

  it('昨天的不算进今天（按主人时区的零点）', async () => {
    const f = rig('2026-12-02T08:00:00'); f.spoke();
    f.run('do', '2026-12-01T20:00:00'); f.run('do', '2026-12-01T21:00:00'); f.run('do', '2026-12-01T23:59:00');
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(1);
  });
});

describe('给模型看的材料', () => {
  it('昨天零点之后主人的话带编号，更早的不带；近 7 天先做过的标题在里面，更早的不在', async () => {
    const f = rig(); f.spoke(30 * 24 * HOUR);
    f.said('in-a', '前天的闲聊', '2026-11-30T23:59:00');
    f.said('in-b', '昨天要弄的事', '2026-12-01T00:01:00');
    f.said('in-c', '今天要弄的事', '2026-12-02T09:00:00');
    f.run('do', '2026-11-30T09:00:00', { title: '整理发票' }); f.run('do', '2026-11-20T09:00:00', { title: '太久以前的事' });
    f.run('idle', '2026-12-02T08:00:00');
    await f.pulse.tick();
    const owner = f.blockOf(present(f.prompts[0]), 'owner_said').split('\n');
    expect(owner).toEqual(['11-30 前天的闲聊', '[in-b] 12-01 00:01 昨天要弄的事', '[in-c] 12-02 09:00 今天要弄的事']);
    expect(f.blockOf(present(f.prompts[0]), 'pulse_done')).toBe('11-30 整理发票');
  });
});
