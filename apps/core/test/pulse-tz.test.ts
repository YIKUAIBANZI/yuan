import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { recordReport } from '../src/ledger/reports.ts';
import { zonedTimestamp } from '../src/memory/archive.ts';
import { startPulse, type PulseRun } from '../src/pulse/pulse.ts';
import { heldReport } from '../src/pulse/store.ts';
import { NoSearchKey } from '../src/agent/hands/search.ts';

// 流水里主人的话带本地时区后缀（…+08:00），账本按这个写 created_at；比较要按时刻，不是按字符串。
const TZ = 'Asia/Shanghai';
const at = (s: string) => new Date(`${s}+08:00`);
const HOUR = 3_600_000;
const ledgers: Ledger[] = [];
const stops: (() => void)[] = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); for (const l of ledgers.splice(0)) l.close(); });

const ledgerOf = () => { const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-pulse-tz-'))); ledgers.push(ledger); return ledger; };
const ownerSaid = (ledger: Ledger, id: string, when: Date) =>
  ledger.db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES (?,'chat','在吗',1,?)").run(id, zonedTimestamp(when, TZ));

describe('时区：主人最后一句话按时刻比，不按字符串比', () => {
  // 一条全是「先做」派出去的票的汇报：夜里主人没醒就压着。
  function held(lastSaid: string, now: string): boolean {
    const ledger = ledgerOf();
    const db = ledger.db;
    db.prepare("INSERT INTO pulse_runs (at,kind,title,src_event_id,inbound_id) VALUES ('2026-12-02T01:00:00Z','do','写周报','in-said','in-pulse-turn')").run();
    db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tk-1','票','g','ended',?,'x','x')").run(JSON.stringify({ src_event_ids: ['in-pulse-turn', 'in-said'] }));
    recordReport(ledger, 'op-1', 'tk-1', 'done');
    const fact = (db.prepare("SELECT id FROM report_facts WHERE op_id='op-1'").get() as { id: number }).id;
    db.prepare("INSERT INTO inbound (id,source,body,processed,created_at) VALUES ('in-report','report','汇报',0,?)").run(new Date().toISOString());
    db.prepare("INSERT INTO report_batches (op_id,inbound_id,thread_id,fact_ids,text) VALUES ('batch-1','in-report','thr-main',?,'汇报')").run(JSON.stringify([fact]));
    ownerSaid(ledger, 'in-last', at(lastSaid));
    return heldReport(ledger, 'in-report', at(now), TZ);
  }

  it('Asia/Shanghai 23:30，主人最后一句在 17:00：他在睡，汇报压着', () => {
    expect(held('2026-12-02T17:00:00', '2026-12-02T23:30:00')).toBe(true);
  });

  it('同一时刻主人 23:10 说过话：他醒着，不压', () => {
    expect(held('2026-12-02T23:10:00', '2026-12-02T23:30:00')).toBe(false);
  });

  // 每小时一拍：24 小时内主人说过话才判。
  async function judged(spokeAgoHours: number): Promise<number> {
    const ledger = ledgerOf();
    const now = at('2026-12-02T10:00:00');
    ownerSaid(ledger, 'in-spoke', new Date(now.getTime() - spokeAgoHours * HOUR));
    let prompts = 0;
    const pulse = startPulse({
      ledger, dataDir: mkdtempSync(join(tmpdir(), 'yuan-pulse-tz-data-')), timezone: TZ, now: () => now, tickMs: 2_000_000_000, hub: { publish() {} },
      yuan: { onTurnEnd() {}, pulseSoon: (run: PulseRun) => run({ now, memory: '', complete: async () => { prompts++; return '{"do":null,"watch":[]}'; } }) },
      search: async () => { throw new NoSearchKey('没配搜索 key'); },
      accept: () => ({ event_id: 'in-pulse' }),
    });
    stops.push(pulse.stop);
    await pulse.tick();
    return prompts;
  }

  it('主人最后发言 25 小时前不判，23 小时前判', async () => {
    expect(await judged(25)).toBe(0);
    expect(await judged(23)).toBe(1);
  });
});
