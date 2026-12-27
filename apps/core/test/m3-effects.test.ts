import { afterEach, expect, it, vi } from 'vitest';
import type { Effect } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { present, waitFor } from './helpers.ts';
import { EffectDispatcher } from '../src/ledger/effects.ts';

afterEach(() => vi.useRealTimers());
const gate = () => { let release = () => {}; const promise = new Promise<void>(resolve => { release = resolve; }); return { release, promise }; };

it('F1 delegate脱离后其余kind仍严格串行，重复kick不重复认领', async () => {
  const f = fixture(); f.ledger.db.exec("UPDATE effects SET status='done'");
  for (const kind of ['delegate_question', 'send_cancel', 'send_steer', 'start_assignment', 'resume']) f.tickets.effect(`test:${kind}`, kind, {});
  const model = gate(); const cancel = gate(); const calls: string[] = [];
  const dispatcher = new EffectDispatcher({ ledger: f.ledger, execute: async e => {
    calls.push(e.kind); if (e.kind === 'delegate_question') await model.promise; if (e.kind === 'send_cancel') await cancel.promise;
  } });
  try {
    dispatcher.kick(); dispatcher.kick();
    await waitFor(() => calls.includes('send_cancel'), 500);
    expect(calls).toEqual(['delegate_question', 'send_cancel']);
    dispatcher.kick(); expect(f.effects().find(e => e.kind === 'delegate_question')?.attempts).toBe(1);
    cancel.release(); await waitFor(() => calls.includes('resume'), 500);
    expect(calls).toEqual(['delegate_question', 'send_cancel', 'send_steer', 'start_assignment', 'resume']);
    expect(f.effects().find(e => e.kind === 'delegate_question')?.status).toBe('inflight');
  } finally { model.release(); cancel.release(); await dispatcher.close(); }
});

it('F1 脱离调用失败仍按next_at重试，5次上限、alert/onFailed及done回调不变', async () => {
  const f = fixture(); f.ledger.db.exec("UPDATE effects SET status='done'"); f.tickets.effect('retry', 'delegate_question', {});
  vi.useFakeTimers(); vi.setSystemTime(0);
  const calls: string[] = []; const onFailed = vi.fn(); const onDone = vi.fn();
  const dispatcher = new EffectDispatcher({ ledger: f.ledger, execute: async e => { calls.push(e.id); if (e.op_id === 'retry') throw new Error('fake'); return 'ok'; }, onFailed, onDone });
  const failed = () => present(f.effects().find(e => e.op_id === 'retry'));
  try {
    dispatcher.kick(); await vi.advanceTimersByTimeAsync(0);
    for (const [i, backoff] of [1000, 5000, 30000, 120000].entries()) {
      expect(failed()).toMatchObject({ status: 'pending', attempts: i + 1, next_at: new Date(Date.now() + backoff).toISOString() });
      dispatcher.kick(); dispatcher.kick(); await vi.advanceTimersByTimeAsync(backoff - 1);
      expect(calls).toHaveLength(i + 1); await vi.advanceTimersByTimeAsync(1);
    }
    expect(failed()).toMatchObject({ status: 'failed', attempts: 5 }); expect(onFailed).toHaveBeenCalledTimes(1);
    expect(f.ledger.db.prepare("SELECT * FROM inbox_items WHERE kind='alert'").all()).toHaveLength(1);
    f.tickets.effect('success', 'delegate_question', {}); dispatcher.kick(); await vi.advanceTimersByTimeAsync(0);
    expect(onDone).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op_id: 'success' }));
    expect(f.effects().find(e => e.op_id === 'success')?.status).toBe('done');
    await vi.advanceTimersByTimeAsync(200000); expect(calls).toHaveLength(6);
  } finally { await dispatcher.close(); }
});

it('F1 重放耗尽的delegate不第六次执行，依旧alert/onFailed', async () => {
  const f = fixture(); f.ledger.db.exec("UPDATE effects SET kind='delegate_question',attempts=5");
  const execute = vi.fn<(e: Effect) => Promise<unknown>>(); const onFailed = vi.fn();
  const dispatcher = new EffectDispatcher({ ledger: f.ledger, execute, onFailed });
  dispatcher.kick(); await waitFor(() => f.effects()[0]?.status === 'failed'); await dispatcher.close();
  expect(execute).not.toHaveBeenCalled(); expect(onFailed).toHaveBeenCalledTimes(1);
  expect(f.ledger.db.prepare("SELECT * FROM inbox_items WHERE kind='alert'").all()).toHaveLength(1);
});
it('F1 串行循环已空闲后delegate才失败，仍按next_at重新唤醒', async () => {
  const f = fixture(); f.ledger.db.exec("UPDATE effects SET status='done'"); f.tickets.effect('late-retry', 'delegate_question', {});
  const model = gate(); let calls = 0;
  vi.useFakeTimers(); vi.setSystemTime(0);
  const dispatcher = new EffectDispatcher({ ledger: f.ledger, execute: async () => {
    calls++; if (calls === 1) { await model.promise; throw new Error('late failure'); } return 'ok';
  } });
  const effect = () => present(f.effects().find(e => e.op_id === 'late-retry'));
  try {
    dispatcher.kick(); await vi.advanceTimersByTimeAsync(0); expect(effect().status).toBe('inflight');
    model.release(); await vi.advanceTimersByTimeAsync(0);
    expect(effect()).toMatchObject({ status: 'pending', attempts: 1, next_at: new Date(1000).toISOString() });
    await vi.advanceTimersByTimeAsync(999); expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1); expect(calls).toBe(2); expect(effect().status).toBe('done');
  } finally { model.release(); await dispatcher.close(); }
});
