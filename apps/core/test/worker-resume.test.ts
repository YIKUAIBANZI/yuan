// 续跑接不上时 Banz 看到什么：明确接不上就说原因、不白试；没起来的再试，补充跟着走；断线断到头，把最后的报错说出来。
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { recoverAssignment } from '../src/ledger/reconcile.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { agentSessionDir, agentSessionFile, pruneAgentSessions } from '../src/workers/agent-sessions.ts';
import { fixture } from './m3-fixture.ts';
import { waitFor } from './helpers.ts';

const fake = (f: F, scene: string) => [fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url)), scene, f.log];
const dies = ['-e', "process.stderr.write('bad config: no such model\\n', () => process.exit(3))"];
type F = ReturnType<typeof fixture>;
type Row = { status: string; error: string | null };

/** 第一轮跑起来后停在「等 Banz」，他补一句；args 给续跑那几次的命令，依次用，用完停在最后一条。 */
async function steered(args: (f: F) => string[][]) {
  const queue: string[][] = [];
  const f: F = fixture('cancel', (input, adapter) => {
    const next = queue.length > 1 ? queue.shift() : queue[0];
    return next ? new AcpAdapter({ env: { PATH: process.env.PATH, HOME: f.d }, command: { command: process.execPath, args: next } }).start(input) : adapter.start(input);
  });
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'running');
  const first = f.latest();
  await f.restart();
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(first.id);
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(f.ticket.id);
  queue.push(...args(f));
  requestSteer(f.ledger, { ticketId: f.ticket.id, text: '接着改标题', source: 'router', op: 'steer:1' });
  await f.execute('send_steer');
  const drain = async () => { while (f.effects().some(e => e.kind === 'resume' && e.status === 'pending')) await f.execute('resume'); };
  const runs = () => (f.ledger.db.prepare('SELECT status,error FROM assignments WHERE ticket_id=? ORDER BY rowid').all(f.ticket.id) as Row[]).slice(1);
  const told = () => (f.ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' ORDER BY rowid").all() as { body: string }[]).map(r => (JSON.parse(r.body) as { result: string }).result);
  const steer = () => f.tickets.view(f.ticket.id)?.steers[0];
  return { f, drain, runs, told, steer };
}

it('工人明说接不上原来的会话：只试一次，原因原样告诉 Banz，补充也说没转到', async () => {
  const { drain, runs, told, steer } = await steered(f => [fake(f, 'load-fail')]);
  await drain();
  const why = '接不上这单原来的工人会话：fake session gone';
  expect(runs()).toEqual([{ status: 'failed', error: why }]);
  expect(told()).toEqual([why]);
  expect(steer()?.wording).toBe(`补充未转给工人：${why}`);
});

it('Claude 重试用完放弃：等 1 分钟再接，不马上白试', async () => {
  const f = fixture('upstream-gone'); await f.execute('start_assignment');
  await waitFor(() => f.effects().some(e => e.kind === 'resume'));
  const e = f.effects().find(x => x.kind === 'resume');
  expect(Math.round((Date.parse(e?.next_at ?? '') - Date.now()) / 60_000)).toBe(1);
  expect(f.ledger.db.prepare("SELECT json_extract(payload,'$.status') AS s, json_extract(payload,'$.text') AS t FROM worker_events WHERE kind='upstream_retry'").get()).toEqual({ s: null, t: '和上游断了' });
});

it('栽在连不上模型上：隔 1 分钟、5 分钟再接；接的时候网还没通不算会话没了，两次都不行才说没做成', async () => {
  const next: { args?: string[] } = {};
  const f: F = fixture('silent', (input, adapter) => next.args ? new AcpAdapter({ env: { PATH: process.env.PATH, HOME: f.d }, command: { command: process.execPath, args: next.args } }).start(input) : adapter.start(input));
  await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running');
  const first = f.latest(); await f.restart(); next.args = fake(f, 'load-fail');
  f.tickets.event(first.id, 'worker_error', { error: '工人一直连不上模型，放弃了', upstream: true });
  const waits = () => f.effects().filter(e => e.kind === 'resume' && e.status === 'pending').map(e => Math.round((Date.parse(e.next_at ?? '') - Date.now()) / 60_000));
  f.ledger.db.transaction(() => { recoverAssignment(f.tickets, first.id, () => {}); })();
  expect(waits()).toEqual([1]); expect(f.tickets.view(f.ticket.id)?.activity?.doing).toBe('reconnect');
  await f.execute('resume'); expect(waits()).toEqual([5]);
  await f.execute('resume'); expect(waits()).toEqual([]);
  expect(f.latest()).toMatchObject({ status: 'failed', error: expect.stringContaining('重试 2 次还是不行') });
});

it('接回原会话还是连不上模型：不再接第三次，把次数、间隔和最后一次报错交给元', async () => {
  const f: F = fixture('silent'); await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running');
  const first = f.latest(); await f.restart(); f.ledger.db.prepare("UPDATE sessions SET external_id='ext-1'").run();
  const at = (id: string, kind: string, payload: unknown, min: number) => f.ledger.db.prepare('INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)').run(id, kind, JSON.stringify(payload), new Date(Date.parse('2026-11-09T00:00:00.000Z') + min * 60_000).toISOString());
  const told: string[] = [];
  at(first.id, 'upstream_retry', { text: '上游报错 502' }, 0); at(first.id, 'upstream_retry', { text: '上游报错 502' }, 3);
  f.tickets.event(first.id, 'worker_error', { error: '工人一直连不上模型，放弃了', upstream: true });
  f.ledger.db.transaction(() => { recoverAssignment(f.tickets, first.id, () => {}); })();
  const second = f.latest(); expect(second.id).not.toBe(first.id); expect(f.effects().some(e => e.kind === 'resume')).toBe(true);
  // 接回去的那次跑起来后也栽在上游
  f.ledger.db.prepare("UPDATE assignments SET status='running' WHERE id=?").run(second.id);
  at(second.id, 'upstream_retry', { text: '上游报错 502' }, 6);
  f.tickets.event(second.id, 'worker_error', { error: '工人一直连不上模型，放弃了', upstream: true });
  f.ledger.db.transaction(() => { recoverAssignment(f.tickets, second.id, (_id, text) => { told.push(text); }); })();
  expect(f.latest()).toMatchObject({ id: second.id, status: 'failed' });
  expect(f.latest().error).toMatch(/^工人接回原会话还是连不上模型，没再接：上游报错 502 共 3 次，间隔约 3 分钟；最后一次报错：工人一直连不上模型，放弃了$/);
  expect(told).toEqual([f.latest().error]);
});
/** 第一次就栽在上游：retries 是这一票放弃前收到的重试（status 有数字 = 上游答了话）。 */
async function gaveUp(retries: { text: string; status: number | null }[], model?: string) {
  const f: F = fixture('silent'); await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running');
  const first = f.latest(); await f.restart(); f.ledger.db.prepare("UPDATE sessions SET external_id='ext-1'").run();
  const at = (kind: string, payload: unknown, min: number) => f.ledger.db.prepare('INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)').run(first.id, kind, JSON.stringify(payload), new Date(Date.parse('2026-11-09T00:00:00.000Z') + min * 60_000).toISOString());
  if (model) at('init_verified', { model }, 0);
  retries.forEach((r, i) => at('upstream_retry', r, i * 4));
  f.tickets.event(first.id, 'worker_error', { error: '工人一直连不上模型，放弃了', upstream: true });
  const told: string[] = [];
  f.ledger.db.transaction(() => { recoverAssignment(f.tickets, first.id, (_id, text) => { told.push(text); }); })();
  return { f, first, told, resumes: () => f.effects().filter(e => e.kind === 'resume') };
}
const bad502 = { text: '上游报错 502', status: 502 };

it('上游答了话（502）：第一次失败就不接回原会话，说清是模型的问题、网是通的，并交给元', async () => {
  const { f, first, told, resumes } = await gaveUp(Array(8).fill(bad502), 'gemini-4-carbon');
  expect(resumes()).toEqual([]);
  expect(f.latest().id).toBe(first.id);
  expect(f.latest().status).toBe('failed');
  expect(f.latest().error).toMatch(/^工人连不上 gemini-4-carbon，没接回原会话：上游报错 502 共 8 次，间隔约 4 分钟；上游一直有回应，网是通的，接回去还是这个模型；最后一次报错：工人一直连不上模型，放弃了$/);
  expect(told).toEqual([f.latest().error]);
});

it('上游限流（429）也算答了话：第一次就不接', async () => {
  const { f, resumes, told } = await gaveUp([{ text: '上游限流', status: 429 }, { text: '上游限流', status: 429 }]);
  expect(resumes()).toEqual([]);
  expect(f.latest().status).toBe('failed');
  expect(f.latest().error).toMatch(/^工人连不上 fake-default，没接回原会话：上游限流 共 2 次.*网是通的/);
  expect(told).toHaveLength(1);
});

it('和上游断了（像网断了）：第一次照旧隔 1 分钟接一次', async () => {
  const { f, first, resumes } = await gaveUp(Array(3).fill({ text: '和上游断了', status: null }));
  expect(f.latest().id).not.toBe(first.id);
  expect(resumes()).toHaveLength(1);
  expect(Math.round((Date.parse(resumes()[0]?.next_at ?? '') - Date.now()) / 60_000)).toBe(1);
});

it('续跑时工人没起来：再试一次就好，那句补充跟着送到', async () => {
  const { f, drain, runs, steer } = await steered(f => [dies, fake(f, 'normal')]);
  await drain();
  await waitFor(() => runs().at(-1)?.status === 'completed');
  expect(runs().map(r => r.status)).toEqual(['failed', 'completed']);
  expect(steer()?.status).toBe('adopted');
  expect(JSON.stringify(f.rows().filter(r => r.method === 'session/prompt').at(-1))).toContain('接着改标题');
});

it('一直起不来：重试 2 次后停下，说的是工人自己的报错，不是「状态未知」', async () => {
  const { drain, runs, told, steer } = await steered(() => [dies]);
  await drain();
  expect(runs().map(r => r.status)).toEqual(['failed', 'failed', 'failed']);
  expect(told()).toHaveLength(1);
  expect(told()[0]).toMatch(/^工人没起来，重试 2 次还是不行：.*bad config: no such model/);
  expect(steer()?.status).toBe('failed');
});

it('跑到一半断线：照旧续 2 次，到头时带上最后一次的真实报错', async () => {
  const f = fixture('crash');
  await f.execute('start_assignment');
  for (let i = 0; i < 2; i++) { await waitFor(() => f.effects().some(e => e.kind === 'resume' && e.status === 'pending')); await f.execute('resume'); }
  await waitFor(() => f.latest().status === 'failed');
  expect(f.latest().error).toMatch(/^工人连接中断，已达到最多续跑 2 次；最后一次报错：.*fake boom: out of memory/);
});

it('core 重启对上的断线没有报错可说，就只说断了', async () => {
  const f = fixture();
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'running');
  const a = f.latest(); await f.restart();
  f.ledger.db.exec('UPDATE sessions SET external_id=NULL');
  const said: string[] = [];
  recoverAssignment(f.tickets, a.id, (_id, text) => { said.push(text); });
  expect(said).toEqual(['工人连接中断，没有能续上的会话']);
});

it('子 agent 的会话历史放 30 天：到期且票已结束的清掉，票还开着的和没到期的留着', () => {
  const f = fixture();
  const other = f.tickets.dispatch('dispatch:old', { title: 'old', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  const bind = (ticketId: string, id: string) => f.ledger.db.prepare('UPDATE sessions SET external_id=? WHERE id=(SELECT session_id FROM assignments WHERE ticket_id=?)').run(id, ticketId);
  bind(f.ticket.id, 'open'); bind(other.id, 'ended');
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(other.id);
  mkdirSync(agentSessionDir(f.d));
  const now = Date.now(); const daysAgo = (n: number) => (now - n * 86400000) / 1000;
  const put = (id: string, days: number) => { writeFileSync(agentSessionFile(f.d, id), '[]'); utimesSync(agentSessionFile(f.d, id), daysAgo(days), daysAgo(days)); };
  put('open', 90); put('ended', 29); put('gone', 31);
  expect(pruneAgentSessions(f.ledger, f.d, now)).toBe(1);
  expect(['open', 'ended', 'gone'].map(id => existsSync(agentSessionFile(f.d, id)))).toEqual([true, true, false]);
  expect(pruneAgentSessions(f.ledger, f.d, now + 2 * 86400000)).toBe(1);
  expect(existsSync(agentSessionFile(f.d, 'ended'))).toBe(false);
});
