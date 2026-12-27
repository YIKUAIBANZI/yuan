import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Watchdog } from '../src/watchdog/watchdog.ts';
import { loadYamlConfig, watchdogSchema } from '../src/config.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { listInbox, addApproval } from '../src/ledger/inbox.ts';
import { reconcileProcessLoss, processExitCheck } from '../src/ledger/reconcile.ts';
import { createCore } from '../src/start.ts';
import { localStatus } from '../src/status.ts';
import { fixture } from './m3-fixture.ts';
import { present, saveConfig, testConfig, waitFor } from './helpers.ts';

// 此文件只验证 createCore 的生命周期，无需占端口；HTTP 协议由既有 server 测试覆盖。
vi.mock('@hono/node-server', () => ({ serve: (_options: unknown, ready: (address: { port: number }) => void) => {
  const server = Object.assign(new EventEmitter(), { close: (done: () => void) => done(), closeAllConnections: () => {} });
  queueMicrotask(() => ready({ port: 18765 })); return server;
} }));

const closers: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const close of closers.splice(0).reverse()) await close(); });
function setup(overrides = {}) {
  const d = mkdtempSync(join(tmpdir(), 'yuan-watchdog-'));
  const ledger = new Ledger(d); closers.push(() => ledger.close());
  const tickets = new Tickets(ledger);
  const ticket = tickets.dispatch('watchdog-test', { title: '检查项目', goal: '检查', repo: d, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  const a = present(tickets.latest(ticket.id));
  const base = Date.parse('2026-11-09T00:00:00.000Z'); let now = base;
  ledger.db.prepare("UPDATE assignments SET status='running',started_at=? WHERE id=?").run(new Date(base).toISOString(), a.id);
  const logs = vi.fn(); const wake = vi.fn();
  const watchdog = new Watchdog({ ledger, config: watchdogSchema.parse(overrides), now: () => now, log: logs, wakeEffects: wake, bashAllow: ['pnpm test', 'pytest'] });
  const events = (kind: string, payload: unknown) => ledger.db.prepare('INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)').run(a.id, kind, JSON.stringify(payload), new Date(now).toISOString());
  const rows = () => ledger.db.prepare('SELECT * FROM watchdog_alerts').all();
  const effects = (kind: string) => ledger.db.prepare('SELECT * FROM effects WHERE kind=?').all(kind);
  return { d, ledger, tickets, ticket, a, watchdog, logs, wake, events, rows, effects, at: (ms: number) => { now = base + ms; } };
}
it('silent 边界：9:59 为 0；10:00 恰好一张卡、一行告警和通知；重扫不增', () => {
  const f = setup(); f.at(599000); f.watchdog.runOnce(); expect(f.rows()).toHaveLength(0);
  f.at(600000); f.watchdog.runOnce();
  expect(f.rows()).toHaveLength(1); expect(f.effects('notify')).toHaveLength(1);
  expect(listInbox(f.ledger)).toEqual([expect.objectContaining({ kind: 'alert', body: expect.objectContaining({ type: 'watchdog', title: '可能卡住', text: expect.stringContaining('未计用量') }), watchdog: { rule: 'no_events', last_event_at: null } })]);
  f.at(1200000); f.watchdog.runOnce(); expect(f.rows()).toHaveLength(1); expect(listInbox(f.ledger)).toHaveLength(1);
});
it('上游一直报错：重试不算动静，到点照样告警，卡上说清是上游', () => {
  const f = setup(); for (let n = 1; n < 10; n++) { f.at(n * 60000); f.events('upstream_retry', { text: '上游报错 502' }); }
  f.at(600000); f.watchdog.runOnce();
  expect(listInbox(f.ledger)).toEqual([expect.objectContaining({ body: expect.objectContaining({ title: '可能卡住', text: expect.stringContaining('上游报错 502') }) })]);
});
it('续跑出来的新工人又沉默：还是那一张卡，换成新的这一单，不再多推送一条', () => {
  const f = setup(); f.at(600000); f.watchdog.runOnce();
  f.ledger.db.prepare("UPDATE assignments SET status='failed' WHERE id=?").run(f.a.id);
  f.ledger.db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status,started_at) VALUES ('asg-2',?,?,?,?,'running',?)").run(f.ticket.id, f.a.session_id, f.a.worker, f.a.node_id, new Date(Date.parse('2026-11-09T00:00:00.000Z') + 700000).toISOString());
  f.at(1300000); f.watchdog.runOnce();
  expect(f.rows()).toHaveLength(2);
  const open = listInbox(f.ledger).filter(i => i.status === 'open' && i.kind === 'alert');
  expect(open).toEqual([expect.objectContaining({ body: expect.objectContaining({ type: 'watchdog', rule: 'no_events', assignment_id: 'asg-2' }) })]);
  expect(f.effects('notify')).toHaveLength(1);
});
it('票结束：这张票开着的看门狗卡收口，别的卡不动', () => {
  const f = setup(); f.at(600000); f.watchdog.runOnce();
  f.ledger.db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES ('plan:keep','alert',?,'{\"type\":\"plan_stopped\"}','open','2026-11-09T00:00:00.000Z')").run(f.ticket.id);
  f.tickets.setState(f.ticket.id, 'ended', 'cancelled');
  const status = (id: string) => (f.ledger.db.prepare('SELECT status FROM inbox_items WHERE id=?').get(id) as { status: string }).status;
  const dog = f.ledger.db.prepare("SELECT id FROM inbox_items WHERE json_extract(body,'$.type')='watchdog'").all() as { id: string }[];
  expect(dog.map(r => status(r.id))).toEqual(['resolved']);
  expect(status('plan:keep')).toBe('open');
});
it('只用实际 session/update 计算闲置，内部事件不能掩盖沉默', () => {
  const f = setup(); f.at(599000); f.events('refs_snapshot', {}); f.watchdog.runOnce(); expect(f.rows()).toHaveLength(0);
  f.at(600000); f.watchdog.runOnce(); expect(f.rows()).toHaveLength(1);
});
it('新事件重置闲置时钟，卡上携带最后事件时间', () => {
  const f = setup(); f.at(300000); f.events('message_chunk', { content: { text: '进展' } });
  f.at(899999); f.watchdog.runOnce(); expect(f.rows()).toHaveLength(0);
  f.at(900000); f.watchdog.runOnce(); expect(listInbox(f.ledger)[0]?.watchdog?.last_event_at).toBe('2026-11-09T00:05:00.000Z');
});
it('loop：四次不取消，第五次仅一条 send_cancel 和告警，审批不变', () => {
  const f = setup(); const approval = addApproval(f.ledger, f.ticket.id, 'worker_permission', { assignment_id: f.a.id, action: 'push' });
  for (let n = 0; n < 4; n++) f.events('tool_call', { toolCallId: `loop-${n}`, name: 'Bash', rawInput: { command: 'pnpm test' } });
  f.watchdog.runOnce(); expect(f.effects('send_cancel')).toHaveLength(0);
  f.events('tool_call', { toolCallId: 'loop-4', name: 'Bash', rawInput: { command: 'pnpm test' } }); f.watchdog.runOnce(); f.watchdog.runOnce();
  expect(f.effects('send_cancel')).toHaveLength(1); expect(f.rows()).toHaveLength(1); expect(f.tickets.assignment(f.a.id).status).toBe('stop_requested');
  expect(f.ledger.db.prepare('SELECT status FROM approvals WHERE id=?').get(approval)).toEqual({ status: 'pending' });
});
it('真实 ACP 占位输入由 tool_result 补齐；同一调用的更新不算重复调用', () => {
  const f = setup();
  for (let n = 0; n < 5; n++) {
    f.events('tool_call', { toolCallId: `c${n}`, title: 'Read File', rawInput: {}, _meta: { claudeCode: { toolName: 'Read' } } });
    f.events('tool_result', { toolCallId: `c${n}`, rawInput: { file_path: 'README.md' } });
    f.events('tool_result', { toolCallId: `c${n}`, status: 'completed' });
    f.watchdog.runOnce(); expect(f.effects('send_cancel')).toHaveLength(n === 4 ? 1 : 0);
  }
});
it('不同工具/参数以及交错调用打断连续计数；空占位参数不触发误报', () => {
  const f = setup();
  for (let n = 0; n < 8; n++) f.events('tool_call', { toolCallId: `a${n}`, name: 'Read', rawInput: n < 5 ? {} : { file_path: `${n}.md` } });
  f.watchdog.runOnce(); expect(f.rows()).toHaveLength(0);
});
it('同一测试连续失败五次才取消，成功或不同命令会重置', () => {
  const f = setup();
  const test = (n: number, status: string, command = 'pnpm test unit') => { f.events('tool_call', { toolCallId: `t${n}`, name: 'Bash', rawInput: { command } }); f.events('tool_result', { toolCallId: `t${n}`, status }); };
  // 不同参数防止工具循环规则先命中；失败测试按精确命令统计。
  for (let n = 0; n < 4; n++) { test(n, 'failed'); f.events('tool_call', { toolCallId: `read${n}`, name: 'Read', rawInput: { file_path: `${n}` } }); }
  f.watchdog.runOnce(); expect(f.effects('send_cancel')).toHaveLength(0);
  test(4, 'failed'); f.watchdog.runOnce(); expect(f.rows()).toEqual([expect.objectContaining({ rule: 'test_failures' })]);
  const g = setup();
  for (let n = 0; n < 9; n++) { g.events('tool_call', { toolCallId: `g${n}`, name: 'Bash', rawInput: { command: n === 4 ? 'pytest other' : 'pytest unit' } }); g.events('tool_result', { toolCallId: `g${n}`, status: n === 3 ? 'completed' : 'failed' }); }
  g.watchdog.runOnce(); expect(g.rows()).toHaveLength(0);
});
it('权限挂满30分钟只再提醒一次，所有审批仍 pending；动作名转中文', () => {
  const f = setup({ no_events_min: 120 });
  const id = addApproval(f.ledger, f.ticket.id, 'worker_permission', { assignment_id: f.a.id, action: 'push' });
  f.events('permission_pending', { approval_id: id, action: 'push' });
  f.at(1799999); f.watchdog.runOnce(); expect(f.rows()).toHaveLength(0);
  f.at(1800000); f.watchdog.runOnce(); f.at(1801000); f.watchdog.runOnce();
  expect(f.rows()).toHaveLength(1); expect(f.effects('notify')).toHaveLength(1); expect(f.effects('send_cancel')).toHaveLength(0);
  expect(JSON.stringify(listInbox(f.ledger))).toContain('推送代码'); expect(f.ledger.db.prepare('SELECT status FROM approvals').all()).toEqual([{ status: 'pending' }]);
});
it('满60分钟询问继续还是停止，不自动重派或取消', () => {
  const f = setup({ no_events_min: 120 }); f.at(3599999); f.watchdog.runOnce(); expect(f.rows()).toHaveLength(0);
  f.at(3600000); f.watchdog.runOnce(); expect(listInbox(f.ledger)[0]?.body).toMatchObject({ rule: 'timeout', text: expect.stringContaining('继续还是停止') }); expect(f.effects('send_cancel')).toHaveLength(0); expect(f.effects('resume')).toHaveLength(0);
});
it.each([{ tokens: 100, cost_usd: null }, { tokens: null, cost_usd: 1 }])('超预算暂停；达到上限不算超过：%j', budget => {
  const f = setup({ budget }); f.events('usage', { tokens: 100 }); f.events('usage_update', { used: 100, size: 1000, cost: { amount: 1, currency: 'USD' } }); f.watchdog.runOnce(); expect(f.rows()).toHaveLength(0);
  f.events('usage', { tokens: 1 }); f.events('usage_update', { used: 101, size: 1000, cost: { amount: 1.01, currency: 'USD' } }); f.watchdog.runOnce(); expect(f.rows()).toEqual([expect.objectContaining({ rule: 'budget' })]); expect(f.effects('send_cancel')).toHaveLength(1);
});
it('ACP 当前上下文大小不能冒充累计用量，未知时明确未计用量', () => {
  const f = setup({ budget: { tokens: 100 } }); f.events('usage_update', { used: 999, size: 1000 }); f.watchdog.runOnce();
  expect(f.rows()).toEqual([expect.objectContaining({ rule: 'usage_unavailable' })]); expect(f.effects('send_cancel')).toHaveLength(0);
});
it('配置了预算却拿不到用量，卡上明确未计用量而非跳过', () => {
  const f = setup({ budget: { tokens: 100 } }); f.watchdog.runOnce(); expect(listInbox(f.ledger)[0]?.body).toMatchObject({ rule: 'usage_unavailable', text: expect.stringContaining('未计用量') }); expect(f.effects('send_cancel')).toHaveLength(0);
});
it('worker_events 查询抛错产生 watchdog_error 与日志，且不改审批', () => {
  const f = setup(); addApproval(f.ledger, f.ticket.id, 'worker_permission', { assignment_id: f.a.id });
  const prepare = f.ledger.db.prepare.bind(f.ledger.db);
  const spy = vi.spyOn(f.ledger.db, 'prepare').mockImplementation(sql => { if (sql.includes('FROM worker_events')) throw new Error('database locked'); return prepare(sql); });
  f.watchdog.runOnce(); f.watchdog.runOnce(); spy.mockRestore();
  expect(f.rows()).toEqual([expect.objectContaining({ rule: 'watchdog_error' })]); expect(f.logs).toHaveBeenCalledWith(expect.objectContaining({ type: 'watchdog_error', assignment_id: f.a.id })); expect(f.ledger.db.prepare('SELECT status FROM approvals').all()).toEqual([{ status: 'pending' }]);
});
it('进程探测无权限不能当正常，出巡检失败卡', () => {
  const f = setup(); f.ledger.db.prepare('UPDATE assignments SET pid=? WHERE id=?').run(process.pid, f.a.id);
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
  f.watchdog.runOnce(); kill.mockRestore(); expect(f.rows()).toEqual([expect.objectContaining({ rule: 'watchdog_error' })]); expect(f.logs).toHaveBeenCalled();
});
it('Watchdog 定时启动幂等、停止后不再扫描', () => {
  const f = setup(); const run = vi.spyOn(f.watchdog, 'runOnce'); vi.useFakeTimers(); f.watchdog.start(); f.watchdog.start();
  vi.advanceTimersByTime(59999); expect(run).not.toHaveBeenCalled(); vi.advanceTimersByTime(1); expect(run).toHaveBeenCalledTimes(1);
  f.watchdog.stop(); vi.advanceTimersByTime(180000); expect(run).toHaveBeenCalledTimes(1);
});
it('写通知失败时整笔告警事务回滚，并记录失败', () => {
  const f = setup(); f.at(600000); f.ledger.db.exec("CREATE TRIGGER fail_notify BEFORE INSERT ON effects WHEN NEW.kind='notify' BEGIN SELECT RAISE(ABORT,'notify failed'); END");
  f.watchdog.runOnce(); expect(f.rows()).toHaveLength(0); expect(listInbox(f.ledger)).toHaveLength(0); expect(f.logs).toHaveBeenCalled();
  f.ledger.db.exec('DROP TRIGGER fail_notify'); f.watchdog.runOnce(); expect(f.rows()).toHaveLength(1);
});
it('进程消失交 reconcile 标 unknown，不自动重派', () => {
  const f = setup(); f.ledger.db.prepare('UPDATE assignments SET pid=2147483647 WHERE id=?').run(f.a.id);
  f.watchdog.runOnce(); expect(f.tickets.assignment(f.a.id).status).toBe('unknown'); expect(f.rows()).toEqual([expect.objectContaining({ rule: 'process_missing' })]); expect(f.effects('resume')).toHaveLength(0);
  reconcileProcessLoss(f.tickets, f.a.id); expect(f.ledger.db.prepare("SELECT * FROM worker_events WHERE kind='unknown'").all()).toHaveLength(1);
});
it('第 356 条：元正在核实结果时进程已退出，巡检不标未知；核实结束后照常巡检', () => {
  const f = setup(); let settling = true; f.ledger.db.prepare('UPDATE assignments SET pid=2147483647 WHERE id=?').run(f.a.id);
  const watchdog = new Watchdog({ ledger: f.ledger, config: watchdogSchema.parse({}), now: () => Date.parse('2026-11-09T00:00:01.000Z'), log: vi.fn(), settling: (id) => settling && id === f.a.id ? 'verifying' : null });
  watchdog.runOnce(); expect(f.tickets.assignment(f.a.id).status).toBe('running'); expect(f.rows()).toHaveLength(0);
  settling = false; watchdog.runOnce(); expect(f.tickets.assignment(f.a.id).status).toBe('unknown');
});
it('runner 握着句柄时进程已退出：不标未知、不报连接中断，其余规则照常', () => {
  const f = setup(); f.ledger.db.prepare('UPDATE assignments SET pid=2147483647 WHERE id=?').run(f.a.id); f.at(600000);
  const watchdog = new Watchdog({ ledger: f.ledger, config: watchdogSchema.parse({}), now: () => Date.parse('2026-11-09T00:10:00.000Z'), log: vi.fn(), settling: () => 'held' });
  watchdog.runOnce(); expect(f.tickets.assignment(f.a.id).status).toBe('running');
  expect(f.rows()).toEqual([expect.objectContaining({ rule: 'no_events' })]);
});
it('默认配置可调且 init 不覆盖；无效/缺失配置拒绝读取', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-watchdog-config-')); testConfig(d, 'http://127.0.0.1:1');
  const file = join(d, 'config/watchdog.yaml'); const config = loadYamlConfig(file, watchdogSchema);
  expect(config).toMatchObject({ no_events_min: 10, repeat_tool_calls: 5, test_failures: 5, timeout_min: 60, permission_wait_min: 30, scan_interval_ms: 60000 });
  writeFileSync(file, 'no_events_min: 1\n'); testConfig(d, 'http://127.0.0.1:1'); expect(loadYamlConfig(file, watchdogSchema).no_events_min).toBe(1);
  expect(() => watchdogSchema.parse({ no_events_min: 0 })).toThrow(); expect(() => watchdogSchema.parse({ typo: 1 })).toThrow(); expect(() => loadYamlConfig(join(d, 'missing.yaml'), watchdogSchema)).toThrow();
});
it('旧库已有重复告警可以升级，保留旧行且唯一键阻止新重复', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-watchdog-upgrade-')); const db = new Database(join(d, 'ledger.db'));
  for (const file of readdirSync(join(import.meta.dirname, '../migrations')).filter(n => /^00(0\d|1[0-3])_.*\.sql$/.test(n)).sort()) db.exec(readFileSync(join(import.meta.dirname, '../migrations', file), 'utf8'));
  db.pragma('user_version=13'); db.prepare('INSERT INTO watchdog_alerts(id,assignment_id,rule,at) VALUES(?,?,?,?)').run('old1', 'a', 'no_events', '2026-11-01'); db.prepare('INSERT INTO watchdog_alerts(id,assignment_id,rule,at) VALUES(?,?,?,?)').run('old2', 'a', 'no_events', '2026-11-02'); db.close();
  const ledger = new Ledger(d); closers.push(() => ledger.close());
  expect(ledger.db.prepare('SELECT * FROM watchdog_alerts').all()).toHaveLength(2);
  expect(() => ledger.db.prepare("INSERT INTO watchdog_alerts(id,assignment_id,rule) VALUES('new','a','no_events')").run()).toThrow();
  expect(ledger.db.pragma('user_version', { simple: true })).toBe(Number(readdirSync(join(import.meta.dirname, '../migrations')).sort().at(-1)?.slice(0, 4)));
});
it('yuan status：缺心跳、过期、坏文件、无锁、PID不匹配和陈旧锁均非0；新鲜心跳和活锁为0', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-status-')); testConfig(d, 'http://127.0.0.1:1'); writeFileSync(join(d, 'ledger.db'), '');
  const status = () => spawnSync(process.execPath, ['apps/core/bin/yuan.mjs', '--data-dir', d, 'status'], { encoding: 'utf8', timeout: 10000 });
  writeFileSync(join(d, 'run/core.lock'), String(process.pid)); expect(status().status).not.toBe(0);
  writeFileSync(join(d, 'run/heartbeat'), JSON.stringify({ at: new Date(Date.now() - 120001).toISOString(), pid: process.pid })); expect(status().status).not.toBe(0);
  writeFileSync(join(d, 'run/heartbeat'), 'broken'); expect(status().status).not.toBe(0);
  writeFileSync(join(d, 'run/heartbeat'), JSON.stringify({ at: new Date().toISOString(), pid: process.pid })); expect(status().status).toBe(0); expect(status().stdout).toContain('心跳正常');
  writeFileSync(join(d, 'run/core.lock'), '2147483647'); expect(status().status).not.toBe(0);
  const now = Date.now(); expect(localStatus(d, now).exitCode).not.toBe(0);
});
it('status 的两分钟边界与异常时钟、锁及心跳不匹配均 fail closed', () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-status-boundary-')); testConfig(d, 'http://127.0.0.1:1'); writeFileSync(join(d, 'ledger.db'), ''); const now = Date.now();
  expect(localStatus(d, now).exitCode).toBe(1); writeFileSync(join(d, 'run/core.lock'), String(process.pid));
  const beat = (at: number, pid = process.pid) => writeFileSync(join(d, 'run/heartbeat'), JSON.stringify({ at: new Date(at).toISOString(), pid }));
  beat(now - 120000); expect(localStatus(d, now).exitCode).toBe(0); beat(now - 120001); expect(localStatus(d, now).exitCode).toBe(1);
  beat(now + 1); expect(localStatus(d, now).exitCode).toBe(1); beat(now, process.pid + 1); expect(localStatus(d, now).exitCode).toBe(1);
});
it('createCore 立即写含 pid 的心跳，每30秒刷新，close 停心跳和 Watchdog 定时器', async () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-heartbeat-')); const config = testConfig(d, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(d, config);
  const core = await createCore({ dataDir: d, env: { HOME: d, PATH: process.env.PATH }, port: 0, output: () => {} }); closers.push(core.close);
  const file = join(d, 'run/heartbeat'); expect(existsSync(file)).toBe(true); expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ pid: process.pid });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  // 重启，让 core 的 interval 也由假时钟接管。
  await core.close(); const again = await createCore({ dataDir: d, env: { HOME: d, PATH: process.env.PATH }, port: 0, output: () => {} }); closers.push(again.close);
  const first = readFileSync(file, 'utf8'); await vi.advanceTimersByTimeAsync(29999); expect(readFileSync(file, 'utf8')).toBe(first);
  await vi.advanceTimersByTimeAsync(1); expect(readFileSync(file, 'utf8')).not.toBe(first);
  await again.close(); const last = readFileSync(file, 'utf8'); await vi.advanceTimersByTimeAsync(180000); expect(readFileSync(file, 'utf8')).toBe(last); expect(existsSync(join(d, 'run/core.lock'))).toBe(false);
});
it('旧数据目录缺 watchdog.yaml 仍按默认阈值启动并提示补 init；写坏的文件拒绝启动', async () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-watchdog-upgrade-')); const config = testConfig(d, 'http://127.0.0.1:1'); config.models.router = null; saveConfig(d, config);
  const file = join(d, 'config/watchdog.yaml'); renameSync(file, join(d, 'watchdog.yaml.moved'));
  const out: string[] = [];
  const core = await createCore({ dataDir: d, env: { HOME: d, PATH: process.env.PATH }, port: 0, output: line => { out.push(String(line)); } }); closers.push(core.close);
  expect(out.filter(line => line.includes('巡检配置缺失'))).toHaveLength(1);
  await core.close();
  writeFileSync(file, 'no_events_min: 0\n');
  await expect(createCore({ dataDir: d, env: { HOME: d, PATH: process.env.PATH }, port: 0, output: () => {} })).rejects.toThrow();
});
it('FakeAcpAgent silent 握手后没有 session/update，loop 第五次经现有取消通道停止', async () => {
  const f = fixture('silent'); await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running');
  expect(f.rows().filter(r => r.method === 'session/update')).toHaveLength(0);
  const g = fixture('loop'); await g.execute('start_assignment'); await waitFor(() => g.ledger.db.prepare("SELECT count(*) AS n FROM worker_events WHERE kind='tool_call'").get() !== undefined && (g.ledger.db.prepare("SELECT count(*) AS n FROM worker_events WHERE kind='tool_call'").get() as { n: number }).n === 5);
  const watchdog = new Watchdog({ ledger: g.ledger, config: watchdogSchema.parse({}), log: vi.fn() }); watchdog.runOnce(); expect(g.effects().filter(e => e.kind === 'send_cancel')).toHaveLength(1); await g.execute('send_cancel'); await waitFor(() => g.latest().status === 'stopped');
  expect(g.rows().filter(r => r.method === 'session/cancel')).toHaveLength(1);
});
it('工人没动静：断开接着原会话做，不打扰主人；续跑两次用完才告警', async () => {
  // 和线上一样，每记一条工人事件就叫一次巡检；断开自己也记一条，所以封个顶，绕圈时是断言红而不是卡死。
  let armed = false; const stalls = () => (f.ledger.db.prepare("SELECT COUNT(*) n FROM worker_events WHERE kind='stalled'").get() as { n: number }).n;
  const f = fixture('silent', undefined, { workerEvent: () => { if (armed && stalls() < 50) scan(); } }); await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running');
  const scan = () => new Watchdog({ ledger: f.ledger, config: watchdogSchema.parse({}), now: () => Date.now() + 600001, log: vi.fn(), settling: id => f.runner.settling(id), reconnect: id => f.runner.reconnect(id) }).runOnce();
  const alerts = () => f.ledger.db.prepare('SELECT rule FROM watchdog_alerts').all();
  for (let n = 1; n <= 2; n++) {
    const before = f.latest().id; armed = true; scan();
    await waitFor(() => f.latest().id !== before); armed = false; expect(stalls()).toBe(n); expect(alerts()).toHaveLength(0);
    await f.execute('resume'); await waitFor(() => f.latest().status === 'running');
    expect(f.rows().filter(r => r.method === 'session/resume')).toHaveLength(n);
  }
  const last = f.latest().id; scan();
  expect(alerts()).toEqual([{ rule: 'no_events' }]); expect(f.latest()).toMatchObject({ id: last, status: 'running' });
});
it('命令还在跑、或者工人自己在重试上游的安静不断开，只提醒', () => {
  const f = setup(); const reconnect = vi.fn();
  const scan = (ms: number) => new Watchdog({ ledger: f.ledger, config: watchdogSchema.parse({}), now: () => Date.parse('2026-11-09T00:00:00.000Z') + ms, log: vi.fn(), settling: () => 'held', reconnect }).runOnce();
  f.events('tool_call', { toolCallId: 'c', name: 'Bash', status: 'in_progress', rawInput: { command: 'pnpm build' } });
  scan(600000); expect(reconnect).not.toHaveBeenCalled(); expect(f.rows()).toEqual([expect.objectContaining({ rule: 'no_events' })]);
  f.events('tool_result', { toolCallId: 'c', status: 'completed' }); scan(600000); expect(reconnect).toHaveBeenCalledWith(f.a.id);
  // 重试不算动静，所以最后一次重试在 5 分钟前、全程安静 10 分钟，仍是在重试
  reconnect.mockClear(); f.at(300000); f.events('upstream_retry', { text: '上游报错 502' }); scan(600000); expect(reconnect).not.toHaveBeenCalled();
});
it('重试停了：最后一次重试之后又过了安静时限，当成挂住，断开接着做', () => {
  const f = setup(); const reconnect = vi.fn();
  const scan = (ms: number) => new Watchdog({ ledger: f.ledger, config: watchdogSchema.parse({}), now: () => Date.parse('2026-11-09T00:00:00.000Z') + ms, log: vi.fn(), settling: () => 'held', reconnect }).runOnce();
  // Antigravity 报了几次 502 就放弃、一直不交结果，不能永远显示「在重试」
  for (const ms of [0, 180000, 360000]) { f.at(ms); f.events('upstream_retry', { text: '上游报错 502' }); }
  scan(360000 + 599000); expect(reconnect).not.toHaveBeenCalled();
  scan(360000 + 600000); expect(reconnect).toHaveBeenCalledWith(f.a.id);
});
it('commit-review 正常完成剧本零告警', async () => {
  const f = fixture('commit-review'); await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'completed');
  new Watchdog({ ledger: f.ledger, config: watchdogSchema.parse({}), log: vi.fn() }).runOnce(); expect(f.ledger.db.prepare('SELECT * FROM watchdog_alerts').all()).toHaveLength(0);
});
it('notify 重放只写一条确定性汇报，不调模型，静默模式也能打断', async () => {
  const f = fixture('silent'); await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running');
  f.ledger.db.prepare("UPDATE tickets SET report_mode='all_done' WHERE id=?").run(f.ticket.id);
  const watchdog = new Watchdog({ ledger: f.ledger, config: watchdogSchema.parse({}), now: () => Date.now() + 600001, log: vi.fn() });
  watchdog.runOnce(); const notify = present(f.effects().find(e => e.kind === 'notify'));
  await f.runner.execute(notify); await f.runner.execute(notify);
  expect(f.ledger.db.prepare("SELECT * FROM inbound WHERE source='report'").all()).toEqual([expect.objectContaining({ body: expect.stringContaining('可能卡住') })]);
  expect(f.ledger.db.prepare('SELECT * FROM report_batches').all()).toHaveLength(1);
});
it('关闭以 kill 的进程确认返回为准，不等待可能永不结束的协议结果', async () => {
  const f = fixture('silent', async (input, adapter) => {
    const handle = await adapter.start(input);
    return { ...handle, result: handle.result.then(() => new Promise<never>(() => {})) };
  });
  await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running'); await f.runner.close();
  expect(() => process.kill(present(f.latest().pid), 0)).toThrow();
});
it.each(['cancel', 'ignore-cancel', 'ignore-term', 'core-close', 'adapter-exit'])('工人进程组：%s 后孙进程 pid 不存在', async mode => {
  const f = fixture(`grandchild:${mode}`); await f.execute('start_assignment'); await waitFor(() => f.rows().some(r => r.kind === 'grandchild'));
  const pid = Number(present(f.rows().find(r => r.kind === 'grandchild')).pid);
  expect(() => process.kill(pid, 0)).not.toThrow();
  if (mode === 'core-close') await f.runner.close();
  else if (mode === 'adapter-exit') process.kill(present(f.latest().pid), 'SIGKILL');
  else { f.tickets.cancel('stop-grandchild', f.ticket.id); await f.execute('send_cancel'); }
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; } });
});
it('macOS 僵尸组长（killpg 回 EPERM）不误报清理失败，回收后确认退出', async () => {
  const { spawn } = await import('node:child_process');
  const { terminateProcessGroup, processGroupExists } = await import('../src/workers/process-group.ts');
  const child = spawn('sh', ['-c', 'exit 0'], { detached: true, stdio: 'ignore' });
  const pgid = present(child.pid);
  // 阻塞事件循环让子进程退出却不被回收，制造只剩僵尸的进程组。
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  expect(() => processGroupExists(pgid)).not.toThrow();
  await expect(terminateProcessGroup(pgid)).resolves.toBeUndefined();
  expect(processGroupExists(pgid)).toBe(false);
});
it('恢复清理仅杀已记录的独立工人组；PID复用不杀其他进程', () => {
  const f = setup(); const terminate = vi.fn(); const a = { ...f.a, pid: 123, process_group_id: 123, process_command: 'worker' };
  expect(processExitCheck(() => 'other', terminate)(a, true)).toBe(true); expect(terminate).not.toHaveBeenCalled();
});
