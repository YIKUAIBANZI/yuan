import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Effect, WorkerResult, WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { recoverAssignment } from '../src/ledger/reconcile.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { git } from '../src/workers/worktree.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { initDataDir } from '../src/init.ts';
import type { Drift } from '../src/workers/completion.ts';
import { waitFor, present, testWorkers } from './helpers.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

// 别人（主人、别的会话）的 git：不带工人那两个记录变量。
const commit = (cwd: string, message = 'someone else') => git(cwd, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '--allow-empty', '-m', message]);
const head = (cwd: string) => git(cwd, ['rev-parse', 'HEAD']);

function fixture() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-refs-'))); initDataDir(d);
  const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init', '-b', 'main']); commit(repo, 'c0');
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }, { sandbox: true });
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = [];
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, adapter: { start: async (input) => {
    inputs.push(input); input.onSession('fake-session'); input.onEvent('init_verified', {});
    let finish: (r: WorkerResult) => void = () => {};
    const result = new Promise<WorkerResult>((resolve) => { finish = resolve; results.push(resolve); });
    return { pid: 0, command: 'fake', result, cancel: async () => { finish({ stopReason: 'cancelled', lastMessage: '' }); }, kill: async () => {} };
  } } });
  const dispatch = (op: string) => tickets.dispatch(op, { title: op, goal: 'goal', repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: ['new_commit', 'clean_tree'] });
  const ticket = dispatch('refs');
  const ticketIds = [ticket.id];
  const effect = () => ledger.db.prepare('SELECT * FROM effects ORDER BY rowid DESC LIMIT 1').get() as Effect;
  const latest = () => present(tickets.latest(ticket.id));
  const env = () => present(inputs.at(-1)).env;
  const start = async () => { await runner.execute(effect()); return present(inputs.at(-1)).cwd; };
  // 工人的 git：带着适配器收到的环境变量。
  const worker = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: { ...env(), PATH: process.env.PATH }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const work = (cwd: string) => { worker(cwd, 'commit', '--allow-empty', '-m', `work ${inputs.length}`); };
  const end = async () => {
    const id = latest().id; const before = ledger.pending().length;
    present(results.at(-1))({ stopReason: 'end_turn', lastMessage: 'worker says done' });
    await waitFor(() => ledger.pending().length > before && tickets.assignment(id).status === 'completed');
  };
  const drift = () => (JSON.parse(present(ledger.pending().at(-1)).body) as { refs_drift: Drift }).refs_drift;
  const events = (kind: string) => (ledger.db.prepare('SELECT payload FROM worker_events WHERE kind=? ORDER BY id').all(kind) as { payload: string }[]).map((row) => JSON.parse(row.payload) as Drift);
  const alerts = () => ledger.db.prepare("SELECT body,status FROM inbox_items WHERE kind='alert'").all() as { body: string; status: string }[];
  // 主人让它接着做：补一句话，走到新一轮开工。
  const resume = async () => {
    requestSteer(ledger, { ticketId: ticket.id, text: '接着做', source: 'card', op: `go:${inputs.length}` });
    const started = inputs.length;
    await runner.execute(effect());
    await runner.execute(effect());
    expect(inputs).toHaveLength(started + 1);
    return present(inputs.at(-1)).cwd;
  };
  const done = () => {
    expect(tickets.get(ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(drift()).toEqual([]);
    expect(events('refs_drift')).toEqual([]);
    expect(alerts()).toEqual([]);
  };
  const stopped = () => {
    expect(tickets.get(ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
    expect(alerts()).toHaveLength(1);
  };
  cleanup.push(async () => { await runner.close(); for (const id of ticketIds) rmSync(ticketTmpPath(id), { recursive: true, force: true }); ledger.close(); rmSync(d, { recursive: true, force: true }); });
  return { d, repo, ledger, tickets, ticket, ticketIds, dispatch, runner, inputs, results, effect, latest, env, start, worker, work, end, drift, events, alerts, resume, done, stopped };
}

it('别人在本仓库提交、建删分支、打标签、加 worktree、改远端跟踪分支：照常做完，只记一条', async () => {
  const f = fixture(); const base = head(f.repo); git(f.repo, ['branch', 'doomed']);
  const cwd = await f.start(); f.work(cwd);
  commit(f.repo);
  git(f.repo, ['branch', 'theirs']);
  git(f.repo, ['branch', '-D', 'doomed']);
  git(f.repo, ['tag', 'their-tag', base]);
  const added = join(f.d, 'their-worktree'); git(f.repo, ['worktree', 'add', '--detach', added, base]);
  git(f.repo, ['update-ref', 'refs/remotes/origin/x', base]);
  await f.end();
  f.done();
  expect(f.events('refs_elsewhere')).toHaveLength(1);
  const elsewhere = present(f.events('refs_elsewhere')[0]);
  expect(elsewhere.map((c) => c.name).sort()).toEqual([added, 'refs/heads/doomed', 'refs/heads/main', 'refs/heads/theirs', 'refs/remotes/origin/x', 'refs/tags/their-tag'].sort());
  expect(elsewhere.some((c) => c.by)).toBe(false);
});

type F = ReturnType<typeof fixture>;
// side 是开工前就有、指着 c0 的分支；main 在它前面一步。
const WORKER_MOVES: [string, (f: F, cwd: string) => void, string[]][] = [
  ['在主检出提交', (f) => f.work(f.repo), ['refs/heads/main']],
  ['branch -f', (f, cwd) => { f.worker(cwd, 'branch', '-f', 'side', 'HEAD'); }, ['refs/heads/side']],
  ['update-ref', (f, cwd) => { f.worker(cwd, 'update-ref', 'refs/heads/side', 'HEAD'); }, ['refs/heads/side']],
  ['新建分支', (f, cwd) => { f.worker(cwd, 'branch', 'extra'); }, ['refs/heads/extra']],
  ['分支改名', (f, cwd) => { f.worker(cwd, 'branch', '-m', 'side', 'renamed'); }, ['refs/heads/renamed', 'refs/heads/side']],
  ['删分支', (f, cwd) => { f.worker(cwd, 'branch', '-D', 'side'); }, ['refs/heads/side']],
  ['打轻量标签', (f, cwd) => { f.worker(cwd, 'tag', 'v1'); }, ['refs/tags/v1']],
  ['打附注标签', (f, cwd) => { f.worker(cwd, 'tag', '-a', 'v2', '-m', 'v2'); }, ['refs/tags/v2']],
  ['删标签', (f, cwd) => { f.worker(cwd, 'tag', '-d', 'old'); }, ['refs/tags/old']],
];
it.each(WORKER_MOVES)('工人动了别处（%s）：停下出卡，记明是工人', async (_, act, names) => {
  const f = fixture(); git(f.repo, ['branch', 'side']); git(f.repo, ['tag', 'old']); commit(f.repo, 'c1');
  const cwd = await f.start(); f.work(cwd);
  act(f, cwd);
  await f.end();
  f.stopped();
  expect(f.events('refs_drift')).toHaveLength(1);
  expect(present(f.events('refs_drift')[0]).map((c) => [c.name, c.by])).toEqual(names.map((name) => [name, 'worker']));
});

it('工人提交到另一张票的分支：停下出卡，记明是工人', async () => {
  const f = fixture(); const cwd = await f.start(); f.work(cwd);
  const other = f.dispatch('other'); f.ticketIds.push(other.id);
  await f.runner.execute(f.effect());
  const theirs = present(f.inputs[1]).cwd; const branch = git(theirs, ['branch', '--show-current']);
  // 动手的是第一张票的工人，用它那一轮的环境。
  execFileSync('git', ['commit', '--allow-empty', '-m', 'into their branch'], { cwd: theirs, env: { ...present(f.inputs[0]).env, PATH: process.env.PATH }, stdio: 'pipe' });
  present(f.results[0])({ stopReason: 'end_turn', lastMessage: 'worker says done' });
  await waitFor(() => f.ledger.pending().some((p) => p.ticket_id === f.ticket.id));
  f.stopped();
  expect(f.drift().map((c) => [c.name, c.by])).toEqual([[`refs/heads/${branch}`, 'worker']]);
});

it.each(['checkout', 'switch'])('工人把主检出 %s 到别的分支：停下出卡', async (command) => {
  const f = fixture(); git(f.repo, ['branch', 'side']); commit(f.repo, 'c1');
  const cwd = await f.start(); f.work(cwd);
  f.worker(f.repo, command, 'side');
  await f.end();
  f.stopped();
  expect(f.drift().map((c) => [c.name, c.by])).toEqual([[f.repo, 'worker']]);
});

it.each([false, true])('工人 fetch 带回远端分支和标签：不停（开工前已 fetch 过=%s）', async (fetched) => {
  const f = fixture(); const remote = join(f.d, 'remote.git'); git(f.d, ['init', '--bare', '-b', 'main', remote]);
  git(f.repo, ['remote', 'add', 'origin', remote]); git(f.repo, ['push', 'origin', 'main']);
  if (fetched) git(f.repo, ['fetch', 'origin']);
  const cwd = await f.start(); f.work(cwd);
  const elsewhere = join(f.d, 'elsewhere'); git(f.d, ['clone', remote, elsewhere]);
  commit(elsewhere); git(elsewhere, ['tag', 'light']); git(elsewhere, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'tag', '-a', 'annotated', '-m', 'a']);
  git(elsewhere, ['push', 'origin', 'main', 'main:feature', 'light', 'annotated']);
  f.worker(cwd, 'fetch', '--tags', 'origin');
  expect(git(f.repo, ['rev-parse', 'refs/remotes/origin/feature'])).toBe(head(elsewhere));
  expect(git(f.repo, ['tag', '--list']).split('\n')).toEqual(['annotated', 'light']);
  await f.end();
  f.done();
});

it.each(['pull', 'commit'])('工人在临时目录克隆本仓库后 %s 同名分支，别人同时推进它：不停', async (mode) => {
  const f = fixture(); const cwd = await f.start(); f.work(cwd);
  const clone = join(present(f.env().TMPDIR), 'clone');
  f.worker(cwd, 'clone', f.repo, clone);
  commit(f.repo);
  if (mode === 'pull') f.worker(clone, 'pull', '--ff-only'); else f.work(clone);
  await f.end();
  f.done();
  expect(present(f.events('refs_elsewhere')[0]).map((c) => c.name)).toEqual(['refs/heads/main']);
});

it.each(['tag', 'annotated'])('别人打了 %s 之后工人克隆本仓库：不算工人打的', async (kind) => {
  const f = fixture(); const cwd = await f.start(); f.work(cwd);
  git(f.repo, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'tag', ...(kind === 'annotated' ? ['-a', '-m', 'r'] : []), 'release']);
  f.worker(cwd, 'clone', f.repo, join(present(f.env().TMPDIR), 'clone'));
  await f.end();
  f.done();
});

it('工人在临时仓库里 branch -M main（跑测试常见），别人同时推进 main：不停', async () => {
  const f = fixture(); const cwd = await f.start(); f.work(cwd);
  const scratch = join(present(f.env().TMPDIR), 'scratch'); mkdirSync(scratch);
  f.worker(scratch, 'init', '-b', 'trunk'); f.work(scratch); f.worker(scratch, 'branch', '-M', 'main');
  commit(f.repo);
  await f.end();
  f.done();
});

it.each(['crash', 'steer'])('两轮之间别人提交（第一轮 %s 中断）：续跑做完，不停', async (how) => {
  const f = fixture(); const cwd = await f.start(); f.work(cwd);
  const first = f.latest().id;
  if (how === 'crash') {
    recoverAssignment(f.tickets, first, f.runner.report);
    commit(f.repo);
    await f.start();
  } else {
    commit(f.repo);
    await f.resume();
  }
  expect(f.latest().id).not.toBe(first);
  await f.end();
  f.done();
  expect(present(f.events('refs_elsewhere')[0]).map((c) => c.name)).toEqual(['refs/heads/main']);
});

it.each(['crash', 'steer'])('中断（%s）前工人动过别的分支：续跑完仍停', async (how) => {
  const f = fixture(); const cwd = await f.start(); f.work(cwd); f.worker(cwd, 'branch', 'extra');
  if (how === 'crash') { recoverAssignment(f.tickets, f.latest().id, f.runner.report); await f.start(); } else await f.resume();
  await f.end();
  f.stopped();
  expect(f.drift().map((c) => [c.name, c.by])).toEqual([['refs/heads/extra', 'worker']]);
});

it('停过一次、主人让接着做：工人没再动就不为同一处再停', async () => {
  const f = fixture(); const cwd = await f.start(); f.work(cwd); f.worker(cwd, 'branch', 'extra'); await f.end(); f.stopped();
  await f.resume(); f.work(cwd); await f.end();
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.drift()).toEqual([]);
  expect(f.events('refs_drift')).toHaveLength(1);
  expect(f.alerts()).toHaveLength(1);
});

it.each([['同一处', 'extra'], ['另一处', 'more']])('停过一次、接着做时工人又动了%s：再停', async (_, branch) => {
  const f = fixture(); const cwd = await f.start(); f.work(cwd); f.worker(cwd, 'branch', 'extra'); await f.end(); f.stopped();
  await f.resume(); f.work(cwd); f.worker(cwd, 'branch', '-f', branch, 'HEAD'); await f.end();
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(f.drift().map((c) => [c.name, c.by])).toEqual([[`refs/heads/${branch}`, 'worker']]);
  expect(f.events('refs_drift')).toHaveLength(2);
});

it.each(['提交没带变量', '记录被删'])('查不出（%s）时别处有变化：停下出卡，不说是谁', async (how) => {
  const f = fixture(); const cwd = await f.start();
  if (how === '记录被删') { f.work(cwd); rmSync(present(f.env().GIT_TRACE_REFS)); } else commit(cwd, 'untraced work');
  git(f.repo, ['branch', 'theirs']);
  await f.end();
  f.stopped();
  expect(f.drift().map((c) => c.name)).toEqual(['refs/heads/theirs']);
  expect(f.drift()[0]).not.toHaveProperty('by');
});
