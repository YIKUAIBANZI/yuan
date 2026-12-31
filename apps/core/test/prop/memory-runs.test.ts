import { expect, test, vi } from 'vitest';
import { acceptInput } from '../../src/agent/input.ts';
import { endPulse } from '../../src/pulse/store.ts';
import type { TurnOutcome } from '../../src/agent/types.ts';
import { startScheduler, STATUS } from '../../src/scheduler/scheduler.ts';
import { StreamHub } from '../../src/http/server.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { everyOne, product } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });

test('定时那一轮失败后重试说出来了，这次运行记成已发', async () => {
  const f = yuanFixture();
  const s = startScheduler({ ledger: f.ledger, config: f.config, hub: new StreamHub(), yuan: f.yuan, tickMs: 60_000, accept: i => acceptInput({ writer: f.writer, ledger: f.ledger, yuan: f.yuan }, i) });
  try {
    f.fake.plan.push(...Array.from({ length: 4 }, () => ({ status: 500 })));
    s.runNow('sch-evening'); await f.yuan.settled();
    const run = () => f.ledger.db.prepare("SELECT status,inbound_id FROM schedule_runs WHERE schedule_id='sch-evening'").get() as { status: string; inbound_id: string };
    expect(run().status).toBe('failed');
    const id = run().inbound_id;
    f.fake.plan.length = 0;
    f.fake.plan.push(...Array.from({ length: 4 }, () => ({ text: '晚上好' })));
    f.say('在吗'); await f.yuan.settled();
    expect(f.ledger.db.prepare('SELECT processed FROM inbound WHERE id=?').get(id)).toEqual({ processed: 1 });
    expect(run().status).toBe('sent');
  } finally { s.stop(); }
});

test('先做那一行先失败后说出口，结果记成已发', () => {
  const f = yuanFixture();
  f.ledger.db.prepare("INSERT INTO pulse_runs(at,kind,title,inbound_id) VALUES(?,'watch','看一眼','in-1')").run(new Date().toISOString());
  expect(endPulse(f.ledger, 'yuan', ['in-1'], 't1', 'failed')).toBe(1);
  endPulse(f.ledger, 'yuan', ['in-1'], 't2', 'sent');
  expect(f.ledger.db.prepare('SELECT turn_id,outcome FROM pulse_runs').get()).toEqual({ turn_id: 't2', outcome: 'sent' });
});

const OUTCOMES: TurnOutcome[] = ['replied', 'silent', 'failed', 'stopped', 'interrupted'];

test('同一句定时来话起几轮：没成的以后一轮为准，说成了的不再改', () => {
  const f = yuanFixture();
  let start: (t: { turnId: string; source: 'schedule'; via: 'web'; inboundIds: string[] }) => void = () => {};
  let end: (t: { turnId: string; source: 'schedule'; via: 'web'; outcome: TurnOutcome; scheduleName: null; inboundIds: string[]; text: string }) => void = () => {};
  let inbound = '';
  const s = startScheduler({ ledger: f.ledger, config: f.config, hub: new StreamHub(), tickMs: 60_000,
    yuan: { onTurnStart: (cb) => { start = cb; }, onTurnEnd: (cb) => { end = cb; } },
    accept: () => ({ event_id: inbound }) });
  try {
    let n = 0;
    const count = everyOne(product(OUTCOMES, OUTCOMES), (outcomes) => {
      inbound = `in-${++n}`;
      s.runNow('sch-evening');
      f.ledger.db.prepare("INSERT INTO pulse_runs(at,kind,title,inbound_id) VALUES(?,'watch','看一眼',?)").run(new Date().toISOString(), inbound);
      const run = () => f.ledger.db.prepare('SELECT status,turn_id,ended_at FROM schedule_runs WHERE inbound_id=?').get(inbound) as { status: string; turn_id: string; ended_at: string | null };
      const pulse = () => f.ledger.db.prepare('SELECT outcome,turn_id FROM pulse_runs WHERE inbound_id=?').get(inbound);
      let settled: { status: string; turn: string } | undefined;
      outcomes.forEach((outcome, i) => {
        const turnId = `turn-${n}-${i}`;
        start({ turnId, source: 'schedule', via: 'web', inboundIds: [inbound] });
        if (!settled) expect(run()).toEqual({ status: 'running', turn_id: turnId, ended_at: null });
        end({ turnId, source: 'schedule', via: 'web', outcome, scheduleName: null, inboundIds: [inbound], text: '' });
        endPulse(f.ledger, 'yuan', [inbound], turnId, STATUS[outcome]);
        const last = settled ?? { status: STATUS[outcome], turn: turnId };
        expect(run()).toMatchObject({ status: last.status, turn_id: last.turn });
        expect(run().ended_at).not.toBeNull();
        expect(pulse()).toEqual({ outcome: last.status, turn_id: last.turn });
        if (STATUS[outcome] !== 'failed') settled ??= last;
      });
    });
    expect(count).toBe(25);
  } finally { s.stop(); }
});
