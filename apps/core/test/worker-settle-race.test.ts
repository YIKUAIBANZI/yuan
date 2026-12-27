import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Watchdog } from '../src/watchdog/watchdog.ts';
import { watchdogSchema } from '../src/config.ts';
import { fixture } from './m3-fixture.ts';
import { waitFor } from './helpers.ts';

// 适配器先杀干净进程组再交结果：进程已死、runner 还没拿到结果的这段，巡检不能抢标「连接中断」（11-27 评测现场崩溃）。
it('工人正常收工、进程已退出但结果还没交到 runner 时巡检插进来：照常完成并回报，不报连接中断', async () => {
  let delivered = false; let release = () => {}; const gate = new Promise<void>((resolve) => { release = resolve; });
  const f = fixture('normal', async (input, adapter) => {
    const handle = await adapter.start(input);
    return { ...handle, result: handle.result.then(async (result) => { delivered = true; await gate; return result; }) };
  });
  const watchdog = new Watchdog({ ledger: f.ledger, config: watchdogSchema.parse({}), log: () => {}, settling: (id) => f.runner.settling(id) });
  await f.execute('start_assignment');
  await waitFor(() => delivered, 10000);
  watchdog.runOnce();
  expect(f.latest().status).toBe('running');
  release();
  await waitFor(() => f.latest().status !== 'running', 10000);
  const a = f.latest();
  expect(a.status).toBe('completed');
  expect(f.ledger.db.prepare("SELECT 1 FROM inbound WHERE id=? AND source='worker'").get(`worker:${a.id}:final`)).toBeDefined();
  expect(f.ledger.db.prepare("SELECT 1 FROM watchdog_alerts WHERE rule='process_missing'").all()).toHaveLength(0);
}, 20000);

it('收尾链抛错不带崩进程：记一条日志、看板收件箱出告警', async () => {
  let release = () => {}; const gate = new Promise<void>((resolve) => { release = resolve; });
  const f = fixture('normal', async (input, adapter) => {
    const handle = await adapter.start(input);
    return { ...handle, result: handle.result.then(async (result) => { await gate; return result; }) };
  });
  await f.execute('start_assignment');
  const a = f.latest();
  // 让收尾那笔事务写不进账本，代表任何收尾时抛出的错。
  f.ledger.db.exec("CREATE TRIGGER fail_stop BEFORE INSERT ON worker_events WHEN NEW.kind='stop' BEGIN SELECT RAISE(ABORT,'stop failed'); END");
  release();
  await waitFor(() => !!f.ledger.db.prepare('SELECT 1 FROM inbox_items WHERE id=?').get(`worker-finish:${a.id}`), 10000);
  const item = f.ledger.db.prepare('SELECT kind,ref_id,body,status FROM inbox_items WHERE id=?').get(`worker-finish:${a.id}`) as { kind: string; ref_id: string; body: string; status: string };
  expect(item).toMatchObject({ kind: 'alert', ref_id: f.ticket.id, status: 'open' });
  expect(JSON.parse(item.body)).toMatchObject({ type: 'worker_finish_failed', assignment_id: a.id });
  expect(readdirSync(join(f.d, 'logs')).map((name) => readFileSync(join(f.d, 'logs', name), 'utf8')).join('')).toContain('worker_finish_failed');
  f.ledger.db.exec('DROP TRIGGER fail_stop');
}, 20000);
