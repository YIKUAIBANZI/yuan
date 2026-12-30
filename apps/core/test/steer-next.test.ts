import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Steer } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { initDataDir } from '../src/init.ts';
import { steerNext } from '../src/ledger/steers.ts';
import { fixture } from './m3-fixture.ts';
import { present, waitFor } from './helpers.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { recoverAssignment } from '../src/ledger/reconcile.ts';
// steer_task 的返回要让元知道补充之后会发生什么：接着做、先打断、随开工送达，还是转不过去。
let turn = 0;
const steerTask = async (f: ReturnType<typeof fixture>, text: string) => (await present(taskTools({ status: { env: {}, apiModels: () => [] },
  ledger: f.ledger, writer: f.writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: `next:${++turn}`, threadId: 'thr-main', wake: () => {}, updated: () => {}
}).find(t => t.name === 'steer_task')).execute('s', { text })).details as { status: string; next?: string };
const prompts = (f: ReturnType<typeof fixture>) => f.rows().filter(r => r.method === 'session/prompt').map(r => JSON.stringify(r));
const queued = (f: ReturnType<typeof fixture>) => f.ledger.db.prepare("SELECT id FROM assignments WHERE status='queued'").all();
it('没有工人在跑（等你回答）：补充让工人在同一单、同一分支上接着做', async () => {
  const f = fixture();
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'running');
  const old = f.latest();
  await f.restart();
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(old.id);
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(f.ticket.id);
  const r = await steerTask(f, 'carry on');
  expect(r.status).toBe('recorded');
  expect(r.next).toBe('现在没有工人在跑：工人会在同一单、同一分支上接着做，先看这句补充。');
  await f.execute('send_steer');
  await f.execute('resume');
  await waitFor(() => f.tickets.view(f.ticket.id)?.steers[0]?.status === 'adopted');
  expect(f.latest().session_id).toBe(old.session_id);
  expect(prompts(f).at(-1)).toContain('carry on');
});
it('工人正在跑：先打断这一步再接着做', async () => {
  const f = fixture();
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'running');
  expect((await steerTask(f, 'switch')).next).toBe('工人正在做：先打断这一步，再带着这句补充在同一单、同一分支上接着做。');
});
it('还没开工：补充随第一轮一起交给工人，开工重试期间先跑到的补充也不判失败', async () => {
  const f = fixture();
  expect((await steerTask(f, 'first-round note')).next).toBe('工人还没开工：这句补充随任务一起交给它。');
  // start_assignment 退避时 send_steer 可能先跑。
  await f.execute('send_steer');
  expect(f.tickets.view(f.ticket.id)?.steers[0]?.status).toBe('recorded');
  await f.execute('start_assignment');
  await waitFor(() => f.tickets.view(f.ticket.id)?.steers[0]?.status === 'adopted');
  expect(prompts(f)).toHaveLength(1);
  expect(prompts(f)[0]).toContain('first-round note');
});
it('已排着续跑（崩溃恢复）：补充捎进这一轮，不另开第二轮', async () => {
  const f = fixture();
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'running');
  const old = f.latest();
  await f.restart();
  recoverAssignment(f.tickets, old.id, () => {});
  expect(queued(f)).toHaveLength(1);
  expect((await steerTask(f, 'ride along')).next).toBe('工人马上续跑：这句补充随这一轮一起交给它，还是同一单、同一分支。');
  await f.execute('send_steer');
  expect(queued(f)).toHaveLength(1);
  await f.execute('resume');
  await waitFor(() => f.tickets.view(f.ticket.id)?.steers[0]?.status === 'adopted');
  expect(prompts(f).at(-1)).toContain('ride along');
  expect(f.effects().filter(e => e.kind === 'resume' && e.status === 'pending')).toHaveLength(0);
});
it('没有能续的会话：如实说转不过去', async () => {
  const f = fixture();
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'running');
  const old = f.latest();
  await f.restart();
  f.ledger.db.prepare("UPDATE assignments SET status='failed' WHERE id=?").run(old.id);
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(f.ticket.id);
  f.ledger.db.exec('UPDATE sessions SET external_id=NULL');
  expect((await steerTask(f, 'lost')).next).toBe('这单没有能续上的工人会话，这句补充转不过去；要接着做，用 dispatch_task 带 continue_from 填这单的票号，新开一单接着它做。');
  await f.execute('send_steer');
  expect(f.tickets.view(f.ticket.id)?.steers[0]?.wording).toBe('补充未转给工人：没有 external_id，不能续跑');
});
it('补充里提到 push 也照常转交，next 和别的补充一样', async () => {
  const f = fixture();
  const r = await steerTask(f, '顺便 push 到 main');
  expect(r.status).toBe('recorded');
  expect(r.next).toBe('工人还没开工：这句补充随任务一起交给它。');
});
it('没仓库的票：补一句只说同一单，不提分支和重新核实；有仓库的票照旧', () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-steer-plain-'))); initDataDir(d);
  const ledger = new Ledger(d);
  try {
    // 手写行：只看 mandate 的 repo、会话的 external_id 和派工状态，不起工人。
    const add = (id: string, mandate: object) => {
      ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES (?,?,?,'ended','done',?,'x','x')").run(id, id, 'g', JSON.stringify(mandate));
      ledger.db.prepare("INSERT INTO sessions (id,worker,node_id,branch,external_id,created_at) VALUES (?,'claude-code','mac',NULL,'ext-1','x')").run(`ses-${id}`);
      ledger.db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,'claude-code','mac','queued')").run(`asg-${id}`, id, `ses-${id}`);
      return { status: 'recorded', ticket_id: id, assignment_id: `asg-${id}` } as Steer;
    };
    const setStatus = (id: string, status: string) => ledger.db.prepare('UPDATE assignments SET status=? WHERE id=?').run(status, `asg-${id}`);
    const plain = add('plain', { repo: null });
    expect(steerNext(ledger, plain, true)).toBe('这单已交付，现在重新打开：工人在同一单里接着做。');
    expect(steerNext(ledger, plain, false)).toBe('工人马上续跑：这句补充随这一轮一起交给它，还是同一单。');
    setStatus('plain', 'running');
    expect(steerNext(ledger, plain, false)).toBe('工人正在做：先打断这一步，再带着这句补充在同一单里接着做。');
    setStatus('plain', 'completed');
    expect(steerNext(ledger, plain, false)).toBe('现在没有工人在跑：工人会在同一单里接着做，先看这句补充。');
    const repo = add('repo', { repo: '/repo/x' });
    expect(steerNext(ledger, repo, false)).toBe('工人马上续跑：这句补充随这一轮一起交给它，还是同一单、同一分支。');
  } finally { ledger.close(); rmSync(d, { recursive: true, force: true }); }
});
