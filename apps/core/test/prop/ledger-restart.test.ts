import { expect, test } from 'vitest';
import { reconcileLedger } from '../../src/ledger/reconcile.ts';
import { isPaused } from '../../src/ledger/pause.ts';
import { steerNext } from '../../src/ledger/steers.ts';
import { WorkerRunner } from '../../src/workers/runner.ts';
import { present } from '../helpers.ts';
import { rig } from './ledger-rig.ts';

const BAD_ENDED_AT = "SELECT id,status,ended_at FROM assignments WHERE (ended_at IS NULL) = (status IN ('completed','failed','stopped','unknown'))";

test('开工退避期间补的话随重试那一轮送到工人手里', async () => {
  const r = rig({ onStart: (_input, n) => { if (n === 1) throw new Error('起进程失败'); } });
  await expect(r.f.execute('start_assignment')).rejects.toThrow('起进程失败');
  expect(r.f.latest().status).toBe('starting');
  await r.steer('记得加日志');
  await r.f.execute('send_steer');
  await r.f.execute('start_assignment');
  expect({ status: r.f.tickets.view(r.id)?.steers[0]?.status, sent: r.rounds[0]?.input.prompt.includes('记得加日志') }).toEqual({ status: 'delivered', sent: true });
});

test.fails('主人暂停的票，重启后不会自己叫醒工人', async () => {
  const r = rig({ confirmsCancel: false, cancelGraceMs: 60_000 });
  await r.startWorker();
  await r.steer('换个做法');
  const effect = present(r.f.effects().find((e) => e.kind === 'send_steer'));
  // 派发器认领后正在等工人停下，这时按暂停，接着 core 硬崩：旧进程里的那次调用再也不会回来。
  r.f.ledger.db.prepare("UPDATE effects SET status='inflight' WHERE id=?").run(effect.id);
  void r.f.runner.execute(effect);
  expect(r.f.tickets.pause('pause', r.id)).toBe(true);
  reconcileLedger({ ledger: r.f.ledger, notify: () => {}, confirmExit: () => true });
  expect(isPaused(r.ticket(), r.f.latest())).toBe(true);
  const after = new WorkerRunner({ ledger: r.f.ledger, dataDir: r.f.d, workers: r.f.workers, env: r.f.env, config: r.f.config, adapter: { start: () => Promise.reject(new Error('不该起工人')) }, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, confirmExit: () => true });
  expect(present(r.f.effects().find((e) => e.id === effect.id)).status).toBe('pending');
  await after.execute(effect);
  expect({ paused: isPaused(r.ticket(), r.f.latest()), round: r.f.latest().status }).toEqual({ paused: true, round: 'stopped' });
});

test('补话打断超时收掉的那一轮带结束时间', async () => {
  const r = rig({ confirmsCancel: false });
  await r.startWorker();
  await r.steer('换个做法');
  await r.f.execute('send_steer');
  expect(r.f.latest().status).toBe('completed');
  expect(r.rows(BAD_ENDED_AT)).toEqual([]);
});

test('重启时确认不了旧工人退出，写下的未知轮次带结束时间', async () => {
  const r = rig();
  await r.startWorker();
  r.f.ledger.db.prepare("UPDATE assignments SET cancel_kind='steer' WHERE id=?").run(r.f.latest().id);
  reconcileLedger({ ledger: r.f.ledger, notify: () => {}, confirmExit: () => false });
  expect(r.f.latest().status).toBe('unknown');
  expect(r.rows(BAD_ENDED_AT)).toEqual([]);
});

test('开工起不来在退避时，回给元的话是随任务一起交给工人', async () => {
  const r = rig({ onStart: () => { throw new Error('起进程失败'); } });
  await expect(r.f.execute('start_assignment')).rejects.toThrow('起进程失败');
  const steer = await r.steer('记得加日志');
  expect(steerNext(r.f.ledger, steer, false)).toBe('工人还没开工：这句补充随任务一起交给它。');
});

test('重启时还有补话等着带它续跑的票不停下来等主人', async () => {
  const r = rig();
  await r.startWorker();
  await r.steer('换个做法');
  r.f.ledger.db.prepare("UPDATE assignments SET cancel_kind='steer' WHERE id=?").run(r.f.latest().id);
  await r.f.restart();
  reconcileLedger({ ledger: r.f.ledger, notify: () => {}, confirmExit: () => true });
  expect(r.ticket().status).toBe('running');
  await r.f.execute('send_steer');
  await r.f.execute('resume');
  expect(r.rounds[1]?.input.prompt).toContain('换个做法');
});

test('重启对账时，早先没停稳的那一轮不影响正在跑的新一轮', async () => {
  const r = rig();
  await r.startWorker();
  const old = r.f.latest(); const { db } = r.f.ledger;
  db.prepare("UPDATE assignments SET status='unknown',cancel_kind='steer',ended_at='2026-01-01T00:00:00.000Z' WHERE id=?").run(old.id);
  db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES ('new',?,?,?,?,'queued')").run(r.id, old.session_id, old.worker, old.node_id);
  reconcileLedger({ ledger: r.f.ledger, notify: () => {}, confirmExit: () => true });
  expect(r.ticket().status).toBe('running');
});
