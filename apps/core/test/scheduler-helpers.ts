import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, vi } from 'vitest';
import type { CoreEvent } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { newId } from '../src/ledger/ids.ts';
import { startScheduler } from '../src/scheduler/scheduler.ts';
import type { TurnEnd, TurnOutcome } from '../src/agent/types.ts';
import { testConfig } from './helpers.ts';

const open: { stop(): void; ledger: Ledger }[] = [];
afterEach(() => { vi.useRealTimers(); for (const o of open.splice(0)) { o.stop(); o.ledger.close(); } });

/** 定时器测试夹具：真账本、手拨的时钟、假 accept、手动触发的 onTurnStart/onTurnEnd。before 在启动前改账本（造错过的日程）；tick() 推一拍。 */
export function schedFixture(start = '2026-11-10T08:00:00+08:00', before: (ledger: Ledger) => void = () => {}) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-sched-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:9');
  const ledger = new Ledger(dataDir);
  before(ledger);
  const clock = { ms: Date.parse(start) };
  const events: CoreEvent[] = [];
  const accepted: { scheduleName: string; text: string; id: string }[] = [];
  const starts: ((t: { turnId: string; source: 'schedule'; via: 'web'; inboundIds: string[] }) => void)[] = [];
  const ends: ((e: TurnEnd) => void)[] = [];
  const accept = (input: { source: 'schedule'; scheduleName: string; text: string }) => {
    const id = newId('in');
    ledger.db.prepare("INSERT INTO inbound (id,source,body,created_at,schedule_name) VALUES (?,?,?,?,?)").run(id, 'schedule', input.text, new Date(clock.ms).toISOString(), input.scheduleName);
    accepted.push({ scheduleName: input.scheduleName, text: input.text, id });
    return { event_id: id };
  };
  const yuan = {
    onTurnStart: (cb: (typeof starts)[number]) => { starts.push(cb); },
    onTurnEnd: (cb: (e: TurnEnd) => void) => { ends.push(cb); },
  };
  const scheduler = startScheduler({ ledger, config, hub: { publish: (e) => events.push(e) }, accept, yuan, now: () => clock.ms, tickMs: 1000 });
  open.push({ stop: scheduler.stop, ledger });
  const startTurn = (inboundId: string, turnId = newId('turn')) => { for (const cb of starts) cb({ turnId, source: 'schedule', via: 'web', inboundIds: [inboundId] }); return turnId; };
  const endTurn = (inboundId: string, outcome: TurnOutcome, turnId: string) => {
    for (const cb of ends) cb({ turnId, source: 'schedule', via: 'web', outcome, scheduleName: null, inboundIds: [inboundId], text: outcome === 'replied' ? '好' : null });
  };
  const runs = (scheduleId: string) => ledger.db.prepare('SELECT * FROM schedule_runs WHERE schedule_id=? ORDER BY rowid').all(scheduleId) as { status: string; late_ms: number; due_at: string; turn_id: string | null; note: string | null; inbound_id: string | null }[];
  const tick = () => vi.advanceTimersByTime(1000);
  return { tick, dataDir, config, ledger, clock, events, accepted, scheduler, startTurn, endTurn, runs };
}
