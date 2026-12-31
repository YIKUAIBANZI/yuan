// 做完的票再开一轮：旧版留得住、只交这一轮写的、同一个文件夹不同时写、接着做落回原地。
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { DeliveryCheck, Effect, WorkerResult, WorkerStart } from '@yuan/shared';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { acceptTicket } from '../src/ledger/accept.ts';
import { Ledger } from '../src/ledger/db.ts';
import { EffectDeferred } from '../src/ledger/effects.ts';
import type { TicketVersion } from '../src/ledger/kept.ts';
import { requestSteer, steerNext } from '../src/ledger/steers.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import type { checkDelivery } from '../src/verify/delivery.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { git } from '../src/workers/worktree.ts';
import { present, testWorkers, waitFor } from './helpers.ts';
import { commit, inprocFixture } from './inproc-fixture.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

const toolOf = (o: { ledger: Ledger; writer: MemoryWriter; workers: ReturnType<typeof testWorkers>; dataDir: string; turnId: string }, name: string) =>
  present(taskTools({ status: { env: {}, apiModels: () => [] }, ...o, deviceId: 'mac', threadId: 'thr-main', wake() {}, updated() {} }).find((t) => t.name === name));

function fixture(checks: DeliveryCheck[][] = [[]]) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-rounds-'))); initDataDir(d);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath }, codex: { adapter: 'codex-acp', executable: 'bundled' } }, { sandbox: true });
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = [];
  const turns = new Map<string, (r: WorkerResult) => void>();
  let checked = 0;
  const check: typeof checkDelivery = async () => checks[Math.min(checked++, checks.length - 1)] ?? [];
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, cancelGraceMs: 10, checkDelivery: check, adapter: { start: async (input) => {
    inputs.push(input); input.onSpawn(0, 'fake'); input.onSession(input.externalId ?? `s-${inputs.length}`); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve) => { results.push(resolve); }), cancel: async () => {}, kill: async () => {} };
  } } });
  const ids: string[] = [];
  cleanup.push(async () => { await runner.close(); for (const id of ids) rmSync(ticketTmpPath(id), { recursive: true, force: true }); ledger.close(); rmSync(d, { recursive: true, force: true }); });
  let n = 0;
  const tool = (name: string) => toolOf({ ledger, writer, workers, dataDir: d, turnId: `turn-${++n}` }, name);
  const dispatch = async (args: Record<string, unknown>) => {
    const r = (await tool('dispatch_task').execute('call', { goal: 'g', ...args })).details as { ok: boolean; ticket_id: string };
    expect(r.ok).toBe(true); ids.push(r.ticket_id);
    return r.ticket_id;
  };
  const dirOf = (id: string) => (JSON.parse(present(tickets.get(id)).mandate) as { task_dir: string }).task_dir;
  const pending = (kind?: string) => ledger.db.prepare("SELECT * FROM effects WHERE status='pending' AND kind IN ('start_assignment','send_steer','resume') AND kind=COALESCE(?,kind) ORDER BY rowid").all(kind ?? null) as Effect[];
  const execute = async (e: Effect) => {
    const before = results.length;
    await runner.execute(e);
    ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
    if (results.length > before) {
      const { assignmentId } = JSON.parse(e.payload) as { assignmentId: string };
      turns.set(tickets.assignment(assignmentId).ticket_id, present(results.at(-1)));
    }
  };
  const start = async () => { await execute(present(pending()[0])); return present(inputs.at(-1)); };
  const end = async (id: string, lastMessage = '做完了') => {
    const a = present(tickets.latest(id));
    present(turns.get(id))({ stopReason: 'end_turn', lastMessage });
    await waitFor(() => tickets.assignment(a.id).status === 'completed' && !runner.settling(a.id));
  };
  let op = 0;
  const reopen = (id: string) => requestSteer(ledger, { ticketId: id, text: '再补一点', source: 'card', op: `again:${++op}`, reopen: true });
  /** 重开并把续跑起起来。 */
  const again = async (id: string) => { reopen(id); await execute(present(pending('send_steer')[0])); await execute(present(pending('resume')[0])); return present(inputs.at(-1)); };
  const accept = (id: string) => expect(ledger.db.transaction(() => acceptTicket(ledger, id, 'board', new Date().toISOString()))()).toBe(true);
  const versions = async (id: string) => ((await tool('get_task').execute('g', { ticket_id: id })).details as { versions?: TicketVersion[] }).versions;
  const handed = (id: string) => (JSON.parse((ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(id) as { body: string }).body) as { artifacts: { path: string }[] }).artifacts.map((x) => x.path).sort();
  return { d, ledger, tickets, inputs, dispatch, dirOf, pending, execute, start, end, reopen, again, accept, versions, handed };
}

it('收下过的表再补一轮：旧版留一份只读副本；没收下过的重开只记一行；版本号递增', async () => {
  const f = fixture();
  const a = await f.dispatch({ title: '做表' });
  await f.start(); const file = join(f.dirOf(a), '表.csv');
  writeFileSync(file, '第一版'); await f.end(a);
  expect(await f.versions(a)).toBeUndefined();
  f.accept(a);
  const acceptedAt = present(f.tickets.get(a)).accepted_at;
  await f.again(a);
  writeFileSync(file, '第二版，多两款');
  const [v1] = present(await f.versions(a));
  expect(v1).toMatchObject({ n: 1, accepted_at: acceptedAt });
  const copy = present(v1?.files[0]);
  expect(v1?.files).toHaveLength(1);
  expect(copy).not.toBe(file);
  expect(readFileSync(copy, 'utf8')).toBe('第一版');
  expect(statSync(copy).mode & 0o777).toBe(0o444);
  await f.end(a);
  // 第二版没收下就又重开
  await f.again(a);
  const all = present(await f.versions(a));
  expect(all.map((v) => v.n)).toEqual([1, 2]);
  expect(all[1]).toMatchObject({ accepted_at: null, files: [] });
  expect(readFileSync(copy, 'utf8')).toBe('第一版');
});

it('带仓库的票重开：版本里记下分支当时的提交，之后再提交也不变', async () => {
  const f = inprocFixture();
  await f.run(); const { cwd, repo } = { cwd: present(f.inputs.at(-1)).cwd, repo: join(f.d, 'repo') };
  commit(cwd); await f.end();
  const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const tip = git(repo, ['rev-parse', `refs/heads/${branch}`]);
  await f.steer('再加一个函数', f.ticket.id);
  await f.run(); await f.run(); commit(cwd);
  const writer = new MemoryWriter({ dataDir: f.d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const got = await toolOf({ ledger: f.ledger, writer, workers: testWorkers({}), dataDir: f.d, turnId: 'get' }, 'get_task').execute('g', { ticket_id: f.ticket.id });
  expect((got.details as { versions: TicketVersion[] }).versions).toEqual([expect.objectContaining({ n: 1, files: [], commit: tip })]);
});

it('重开后只交这一轮改的；别的票中间写的不算，点名的只认自己以前交过的', async () => {
  const f = fixture();
  const a = await f.dispatch({ title: '甲', project: '同一件事' });
  await f.start(); const dir = f.dirOf(a);
  for (const name of ['a.md', 'b.md', 'd.md']) writeFileSync(join(dir, name), '一');
  await f.end(a);
  const b = await f.dispatch({ title: '乙', project: '同一件事' });
  await f.start(); expect(f.dirOf(b)).toBe(dir);
  writeFileSync(join(dir, 'c.md'), '乙写的'); await f.end(b);
  await f.again(a);
  writeFileSync(join(dir, 'a.md'), '一改过');
  await f.end(a, '改好了。\nYUAN_DELIVERABLES: ["a.md", "b.md", "c.md"]');
  expect(f.handed(a)).toEqual([join(dir, 'a.md'), join(dir, 'b.md')]);
});

it('催改那一轮还是同一轮：催之前写的照样算交付', async () => {
  const blank: DeliveryCheck = { kind: 'page', target: 'a.html', status: 'fail', text: '打开是空白的' };
  const f = fixture([[blank], []]);
  const a = await f.dispatch({ title: '做网页' });
  await f.start(); const dir = f.dirOf(a);
  writeFileSync(join(dir, 'a.html'), '<p>v1</p>'); await f.end(a);
  expect(f.tickets.get(a)?.status).toBe('running');
  await f.start(); writeFileSync(join(dir, 'b.md'), '说明'); await f.end(a);
  expect(f.tickets.get(a)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.handed(a)).toEqual([join(dir, 'a.html'), join(dir, 'b.md')]);
});

it('接着项目做时解压出来、带旧修改时间的新文件也算交付', async () => {
  const f = fixture();
  const a = await f.dispatch({ title: '甲', project: '资料' });
  await f.start(); const dir = f.dirOf(a);
  writeFileSync(join(dir, 'a.md'), '一'); await f.end(a);
  const b = await f.dispatch({ title: '乙', project: '资料' });
  await f.start();
  writeFileSync(join(dir, 'unzipped.md'), '旧');
  const past = new Date(Date.now() - 86400_000); utimesSync(join(dir, 'unzipped.md'), past, past);
  await f.end(b);
  expect(f.handed(b)).toEqual([join(dir, 'unzipped.md')]);
});

it('同一个文件夹有人在写：重开的那张排队不失败，说在等谁，对方交了就开工', async () => {
  const f = fixture();
  const a = await f.dispatch({ title: '甲', project: '同一件事' });
  await f.start(); writeFileSync(join(f.dirOf(a), 'a.md'), '一'); await f.end(a);
  const b = await f.dispatch({ title: '乙', project: '同一件事' });
  await f.start(); expect(f.dirOf(b)).toBe(f.dirOf(a));
  const steer = f.reopen(a);
  expect(steerNext(f.ledger, steer, true)).toBe('「乙」正在同一个文件夹里做，它交了就接着改这份。');
  await f.execute(present(f.pending('send_steer')[0]));
  const resume = present(f.pending('resume')[0]);
  await expect(f.execute(resume)).rejects.toThrow(EffectDeferred);
  expect(f.inputs).toHaveLength(2);
  expect(f.tickets.latest(a)?.status).toBe('queued');
  expect(f.tickets.get(a)?.status).not.toBe('ended');
  await f.end(b);
  await f.execute(resume);
  expect(f.inputs).toHaveLength(3);
  expect(f.tickets.get(a)?.status).toBe('running');
});

it('两张都排着：先到的照开，后到的等它，不会互相等', async () => {
  const f = fixture();
  const a = await f.dispatch({ title: '甲', project: '同一件事' });
  await f.start(); await f.end(a);
  const b = await f.dispatch({ title: '乙', project: '同一件事' });
  await f.start(); await f.end(b);
  f.reopen(a); f.reopen(b);
  for (const e of f.pending('send_steer')) await f.execute(e);
  const [first, second] = f.pending('resume');
  await f.execute(present(first));
  await expect(f.execute(present(second))).rejects.toThrow('等「甲」做完再接着改');
});

it('交过的文件全不在了：不重开，说清哪个文件和留存副本在哪', async () => {
  const f = fixture();
  const a = await f.dispatch({ title: '做表' });
  await f.start(); const file = join(f.dirOf(a), '表.csv');
  writeFileSync(file, '第一版'); await f.end(a); f.accept(a);
  await f.again(a);
  writeFileSync(file, '第二版'); await f.end(a); f.accept(a);
  const copy = present((await f.versions(a))?.[0]?.files[0]);
  const before = f.tickets.get(a);
  rmSync(file);
  expect(() => f.reopen(a)).toThrow(expect.objectContaining({ status: 409, message: expect.stringMatching(/表\.csv/) }));
  expect(() => f.reopen(a)).toThrow(copy);
  expect(f.tickets.get(a)).toMatchObject({ status: 'ended', outcome: 'done', accepted_at: before?.accepted_at });
  expect(before?.accepted_at).not.toBeNull();
  expect(await f.versions(a)).toHaveLength(1);
});

it('接着做原来在自己那一格的单：落回那一格、改了交得出来；那一格被占着就另开一格', async () => {
  const f = fixture();
  const a = await f.dispatch({ title: '甲', project: '对比', worker: 'claude-code' });
  const b = await f.dispatch({ title: '乙', project: '对比', worker: 'codex' });
  await f.start(); await f.start();
  const cell = f.dirOf(b);
  expect(cell).not.toBe(f.dirOf(a));
  writeFileSync(join(cell, 'b.md'), '乙的稿'); await f.end(a); await f.end(b);
  const c = await f.dispatch({ title: '丙', continue_from: b });
  expect(f.dirOf(c)).toBe(cell);
  const d = await f.dispatch({ title: '丁', continue_from: b });
  expect(f.dirOf(d)).not.toBe(cell);
  expect(f.dirOf(d)).not.toBe(f.dirOf(a));
  const inC = await f.start();
  expect(inC.cwd).toBe(cell);
  expect(inC.prompt).toContain('就在你的工作目录里');
  const inD = await f.start();
  expect(inD.prompt).toContain(`那一单留下的文件在 ${cell}`);
  writeFileSync(join(cell, 'b.md'), '乙的稿，丙改过'); await f.end(c);
  expect(f.handed(c)).toEqual([join(cell, 'b.md')]);
  expect(existsSync(join(f.dirOf(d), 'b.md'))).toBe(false);
});
