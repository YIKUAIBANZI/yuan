import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PulseView } from '@yuan/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { NoSearchKey, type SearchHit, type SearchQuery } from '../src/agent/hands/search.ts';
import type { TurnEnd, TurnOutcome } from '../src/agent/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import type { PulseRun } from '../src/pulse/pulse.ts';
import { startPulse, WATCH_TEXT, watchText } from '../src/pulse/pulse.ts';
import { countedSince } from '../src/pulse/store.ts';
import { present } from './helpers.ts';

const TZ = 'Asia/Shanghai';
const at = (s: string) => new Date(`${s}+08:00`);
const HOUR = 3_600_000;
const NOW = '2026-12-02T10:00:00';

const opened: { stop(): void; ledger: Ledger }[] = [];
afterEach(() => { for (const o of opened.splice(0)) { o.stop(); o.ledger.close(); } });

const hit = (n: number, extra: Partial<SearchHit> = {}): SearchHit => ({ title: `标题${n}`, url: `https://example.com/${n}`, site: 'example.com', published: '2026-12-01', snippet: `摘要${n}`, ...extra });
const HITS = [hit(1), hit(2), hit(3), hit(4), hit(5)];
const picks = (...ns: number[]) => JSON.stringify({ pick: ns.map((n) => ({ n, why: `对上第${n}件事` })) });
const judged = (...watch: string[]) => JSON.stringify({ do: null, watch });

type Search = (q: SearchQuery) => Promise<SearchHit[]>;

/** replies 按调用先后给：第一个是判一拍的，第二个（有搜到才有）是筛选的。 */
function rig(replies: string[], search: Search = async () => HITS) {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-pulse-watch-')));
  const clock = { ms: at(NOW).getTime() };
  const prompts: string[] = [];
  const queries: SearchQuery[] = [];
  const accepted: { scheduleName: string; text: string }[] = [];
  const events: PulseView[] = [];
  const ends: ((e: TurnEnd) => void)[] = [];
  const queue = [...replies];
  let gate: Promise<void> | null = null;
  const yuan = {
    onTurnEnd: (cb: (e: TurnEnd) => void) => { ends.push(cb); },
    pulseSoon: (run: PulseRun) => run({ now: new Date(clock.ms), memory: '主人在做外贸，说过要看 AI 资讯', complete: async (_system, prompt) => { prompts.push(prompt); await gate; return queue.shift() ?? '{}'; } }),
  };
  const pulse = startPulse({
    ledger, dataDir: mkdtempSync(join(tmpdir(), 'yuan-pulse-watch-data-')), timezone: TZ, yuan, now: () => new Date(clock.ms), tickMs: 2_000_000_000,
    hub: { publish: (e) => { if (e.type === 'pulse.updated') events.push(e.data as PulseView); } },
    search: (q) => { queries.push(q); return search(q); },
    accept: (input) => { accepted.push({ scheduleName: input.scheduleName, text: input.text }); return { event_id: `in-pulse-${accepted.length}` }; },
  });
  opened.push({ stop: pulse.stop, ledger });
  ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('in-spoke','chat','在吗',1,?)").run(new Date(clock.ms - HOUR).toISOString());
  const runs = () => ledger.db.prepare('SELECT kind,outcome,inbound_id FROM pulse_runs ORDER BY id').all() as { kind: string; outcome: string | null; inbound_id: string | null }[];
  const turnEnd = (inboundId: string, outcome: TurnOutcome) => {
    for (const cb of ends) cb({ turnId: 'turn-1', source: 'schedule', via: 'web', outcome, scheduleName: null, inboundIds: [inboundId], text: outcome === 'replied' ? '好' : null });
  };
  const blockOf = (prompt: string, kind: string) => new RegExp(`<yuan_data kind="${kind}">\\n([\\s\\S]*?)\\n</yuan_data>`).exec(prompt)?.[1] ?? '';
  return { ledger, clock, prompts, queries, accepted, events, pulse, runs, turnEnd, blockOf, hold: () => { let open!: () => void; gate = new Promise<void>((r) => { open = r; }); return open; } };
}

describe('看到的：搜了再筛', () => {
  it('筛出来的几条起「看到的」，文字是标题、链接和对上了什么；一个搜索词搜一遍，只搜最近一周', async () => {
    const f = rig([judged('AI coding agent release', 'LLM eval'), picks(2, 4)]);
    await f.pulse.tick();
    expect(f.queries.map((q) => q.query)).toEqual(['AI coding agent release', 'LLM eval']);
    expect(f.queries.every((q) => q.freshness === 'week')).toBe(true);
    expect(f.accepted).toHaveLength(1);
    const first = present(f.accepted[0]);
    expect(first.scheduleName).toBe('看到的');
    expect(first.text).toBe(watchText([{ ...hit(2), why: '对上第2件事' }, { ...hit(4), why: '对上第4件事' }]));
    expect(first.text).toContain('https://example.com/2');
    expect(first.text).toContain('对得上：对上第4件事');
    expect(first.text).not.toContain('标题1');
    expect(f.runs()).toEqual([{ kind: 'watch', outcome: null, inbound_id: 'in-pulse-1' }]);
  });

  it('两个搜索词搜到同一条链接只算一条', async () => {
    const f = rig([judged('a', 'b'), picks(1)], async () => [hit(1), hit(2)]);
    await f.pulse.tick();
    const listed = f.blockOf(present(f.prompts[1]), 'search');
    expect(listed).toContain('2. 标题2');
    expect(listed).not.toContain('3. ');
  });

  it('搜到了但一条都没挑中：不起轮，这一行记 silent，不算进今天的几条', async () => {
    const f = rig([judged('x'), picks()]);
    await f.pulse.tick();
    expect(f.accepted).toEqual([]);
    expect(f.runs()).toEqual([{ kind: 'watch', outcome: 'silent', inbound_id: null }]);
    expect(countedSince(f.ledger, at('2026-12-02T00:00:00'))).toBe(0);
  });

  it('一条都没搜到：不起轮，记 silent，筛选的模型不调', async () => {
    const f = rig([judged('x')], async () => []);
    await f.pulse.tick();
    expect(f.prompts).toHaveLength(1);
    expect(f.accepted).toEqual([]);
    expect(f.runs()).toEqual([{ kind: 'watch', outcome: 'silent', inbound_id: null }]);
  });

  it('一个搜索 key 都没配：退回让前台自己去找，照样起「看到的」', async () => {
    const f = rig([judged('x')], async () => { throw new NoSearchKey('没配搜索 key'); });
    await f.pulse.tick();
    expect(f.accepted).toEqual([{ scheduleName: '看到的', text: WATCH_TEXT }]);
    expect(f.runs()).toEqual([{ kind: 'watch', outcome: null, inbound_id: 'in-pulse-1' }]);
  });

  it('搜索别的原因失败：不起轮，这一行记 failed', async () => {
    const f = rig([judged('x')], async () => { throw new Error('搜索服务 500'); });
    await f.pulse.tick();
    expect(f.accepted).toEqual([]);
    expect(f.runs()).toEqual([{ kind: 'watch', outcome: 'failed', inbound_id: null }]);
  });

  it('筛选的模型回的读不出：不起轮，记 failed', async () => {
    const f = rig([judged('x'), '这几条都不错']);
    await f.pulse.tick();
    expect(f.accepted).toEqual([]);
    expect(f.runs()).toEqual([{ kind: 'watch', outcome: 'failed', inbound_id: null }]);
  });

  it('编号越界、重复的丢掉，最多留三条，按模型挑的先后', async () => {
    const f = rig([judged('x'), picks(9, 0, 2, 2, 4, 1, 3)]);
    await f.pulse.tick();
    const text = present(f.accepted[0]).text;
    expect([...text.matchAll(/^\d\. (标题\d)$/gm)].map((m) => m[1])).toEqual(['标题2', '标题4', '标题1']);
    expect(text).not.toContain('标题3');
    expect(text).not.toContain('标题5');
  });

  it('近 7 天「看到的」说过的话在筛选材料里，更早的不在；没说出口的（silent）不算', async () => {
    const f = rig([judged('x'), picks(1)]);
    const writer = new MemoryWriter({ dataDir: f.ledger.dataDir, deviceId: 'dev-test', timezone: TZ });
    writer.assistant('新出的 Claude 版本改了工具调用，和你的外贸 agent 对得上', 'turn-recent', ['in-a']);
    writer.assistant('十天前说过的老消息', 'turn-old', ['in-b']);
    writer.assistant('没说出口那次的话', 'turn-silent', ['in-c']);
    const insert = f.ledger.db.prepare("INSERT INTO pulse_runs (at,kind,outcome,turn_id) VALUES (?,'watch',?,?)");
    insert.run(at('2026-11-30T09:00:00').toISOString(), 'sent', 'turn-recent');
    insert.run(at('2026-11-22T09:00:00').toISOString(), 'sent', 'turn-old');
    insert.run(at('2026-12-01T05:00:00').toISOString(), 'silent', 'turn-silent');
    await f.pulse.tick();
    const said = f.blockOf(present(f.prompts[1]), 'watch_said');
    expect(said).toBe('11-30 09:00 新出的 Claude 版本改了工具调用，和你的外贸 agent 对得上');
  });
});

describe('看到的：判一拍给的搜索词', () => {
  it('搜索词多于三个只用前三个', async () => {
    const f = rig([judged('a', 'b', 'c', 'd', 'e'), picks()]);
    await f.pulse.tick();
    expect(f.queries.map((q) => q.query)).toEqual(['a', 'b', 'c']);
  });

  it('没有要看的（空数组）：不搜，落 idle', async () => {
    const f = rig([judged()]);
    await f.pulse.tick();
    expect(f.queries).toEqual([]);
    expect(f.runs()).toEqual([{ kind: 'idle', outcome: null, inbound_id: null }]);
  });
});

describe('看板收到的推送', () => {
  it('起轮时推一次，那一轮结束时再推一次，带当时的数', async () => {
    const f = rig([judged('x'), picks(1)]);
    await f.pulse.tick();
    expect(f.events).toHaveLength(1);
    expect(f.events[0]).toMatchObject({ enabled: true, today: 0, max: 3, runs: [{ kind: 'watch', outcome: null, ticket_id: null }] });
    f.turnEnd('in-pulse-1', 'replied');
    expect(f.events).toHaveLength(2);
    expect(f.events[1]).toMatchObject({ today: 1, runs: [{ kind: 'watch', outcome: 'sent' }] });
  });

  it('没起轮就收的（silent）：插行推一次，收尾再推一次，最后那次已经是 silent', async () => {
    const f = rig([judged('x'), picks()]);
    await f.pulse.tick();
    expect(f.events).toHaveLength(2);
    expect(f.events[0]?.runs[0]?.outcome).toBeNull();
    expect(f.events[1]).toMatchObject({ today: 0, runs: [{ kind: 'watch', outcome: 'silent' }] });
  });

  it('和这一拍无关的轮结束，不推', async () => {
    const f = rig([judged('x'), picks(1)]);
    await f.pulse.tick();
    f.turnEnd('in-someone-else', 'replied');
    expect(f.events).toHaveLength(1);
  });
});

describe('一拍不会叠着跑', () => {
  it('上一拍还在判的时候又到点：不再判一次，等同一拍', async () => {
    const f = rig([judged()]);
    const release = f.hold();
    const first = f.pulse.tick();
    const second = f.pulse.tick();
    release();
    await Promise.all([first, second]);
    expect(f.prompts).toHaveLength(1);
    expect(f.runs()).toHaveLength(1);
  });
});
