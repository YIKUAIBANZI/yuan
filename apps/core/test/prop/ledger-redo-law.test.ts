import { expect, it } from 'vitest';
import type { Assignment, Ticket, TicketOutcome } from '@yuan/shared';
import { controlsOf } from '../../src/ledger/pause.ts';
import type { Ledger } from '../../src/ledger/db.ts';
import { everyOne, product } from './kit.ts';

it('停掉或没做成、还没人接手的单才有换人重做，做成的和已接手的没有', () => {
  const statuses = ['queued', 'starting', 'running', 'stop_requested', 'stopped', 'completed', 'failed', 'unknown'] as const;
  let redo = 0;
  const n = everyOne(product(['done', 'failed', 'cancelled'] satisfies TicketOutcome[], statuses, [null, 'user', 'pause'] as const, [false, true]), ([outcome, status, cancel_kind, taken]) => {
    // 结束了的单只看结局，不读账本。
    const got = controlsOf(undefined as unknown as Ledger, { status: 'ended', outcome } as Ticket, { status, cancel_kind } as Assignment, taken);
    const want = outcome !== 'done' && !taken;
    if (want) redo++;
    expect(got).toEqual(want ? ['switch'] : []);
  });
  expect(n).toBe(3 * statuses.length * 3 * 2);
  expect(redo).toBe(2 * statuses.length * 3);
});
