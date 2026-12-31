// 没仓库的任务按项目共用目录：接着做的单子在同一个目录里就地改，每单只交自己新建或改过的文件。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { WorkerResult, WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { stagePlans, type PlanDeps } from '../src/agent/plans.ts';
import { dispatchBlocks, dispatchPrep, taskTools } from '../src/agent/tools/tasks.ts';
import { planTools, stepPrepare } from '../src/agent/tools/plans.ts';
import { insertBot } from '../src/bots/store.ts';
import { settleTicket } from '../src/bots/assign.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { initDataDir } from '../src/init.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { dirName, listArtifacts, projectDirs, taskFileEffects } from '../src/workers/task-dir.ts';
import { present, putFiles, waitFor, testWorkers } from './helpers.ts';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const tmp = (prefix: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };

it('dirName：非法字符换成 -，去首尾点和空白，截 40 字，空了叫「任务」', () => {
  expect(dirName('a/b:c*d?e"f<g>h|i\\j')).toBe('a-b-c-d-e-f-g-h-i-j');
  expect(dirName('  ..报告..  ')).toBe('报告');
  expect(dirName('长'.repeat(50))).toBe('长'.repeat(40));
  expect(dirName('   ')).toBe('任务');
  expect(dirName('...')).toBe('任务');
});

it('projectDirs：传 project 两次是同一个目录，第二次算接进已有的，不出 -2', () => {
  const ws = join(tmp('yuan-pd-'), 'tasks');
  const free = { cell: 'Codex', busy: () => false };
  const a = projectDirs(ws, { title: '第一单', project: '鹿匠', ...free });
  const b = projectDirs(ws, { title: '第二单', project: '鹿匠', ...free });
  expect(basename(a.projectDir)).toBe('鹿匠');
  expect(a).toMatchObject({ joined: false, taskDir: a.projectDir });
  expect(b).toEqual({ projectDir: a.projectDir, taskDir: a.projectDir, joined: true });
  expect(existsSync(`${ws}/鹿匠-2`)).toBe(false);
  expect(a.projectDir).toBe(realpathSync(a.projectDir));
});

it('projectDirs：不传 project 用 from；project 优先于 from；都不给按标题新建，重名加 -2', () => {
  const root = tmp('yuan-pd-'); const ws = join(root, 'tasks'); mkdirSync(ws);
  const from = join(ws, '旧项目'); mkdirSync(from);
  const free = { cell: 'Codex', busy: () => false };
  expect(projectDirs(ws, { title: '新标题', from, ...free })).toEqual({ projectDir: from, taskDir: from, joined: true });
  const p = projectDirs(ws, { title: '新标题', project: '指定', from, ...free });
  expect(basename(p.projectDir)).toBe('指定');
  const t1 = projectDirs(ws, { title: '做表', ...free });
  const t2 = projectDirs(ws, { title: '做表', ...free });
  expect([basename(t1.projectDir), basename(t2.projectDir)]).toEqual(['做表', '做表-2']);
  expect([t1.joined, t2.joined]).toEqual([false, false]);
  expect(t2.taskDir).toBe(t2.projectDir);
});

it('projectDirs：项目目录正被未结束的票用，本单进按工人名的子目录，重名加 -2', () => {
  const ws = join(tmp('yuan-pd-'), 'tasks');
  const first = projectDirs(ws, { title: 'A', project: '对比', cell: 'Codex', busy: () => false });
  const busy = () => true;
  const b = projectDirs(ws, { title: 'B', project: '对比', cell: 'Claude Code', busy });
  const c = projectDirs(ws, { title: 'C', project: '对比', cell: 'Claude Code', busy });
  expect(b).toEqual({ projectDir: first.projectDir, taskDir: join(first.projectDir, 'Claude Code'), joined: true });
  expect(c.taskDir).toBe(join(first.projectDir, 'Claude Code-2'));
  expect(existsSync(b.taskDir) && existsSync(c.taskDir)).toBe(true);
});

it('listArtifacts：不传 o 全列；since 只要改过的；skip 的子目录和点开头的不算', () => {
  const dir = tmp('yuan-art-');
  mkdirSync(join(dir, 'other')); mkdirSync(join(dir, 'keep')); mkdirSync(join(dir, '.git'));
  for (const f of ['old.md', 'new.md', 'other/x.md', 'keep/y.md', '.git/z', '.dot']) writeFileSync(join(dir, f), 'x');
  const past = new Date(Date.now() - 3600_000);
  for (const f of ['old.md', 'other/x.md']) utimesSync(join(dir, f), past, past);
  const rels = (o?: Parameters<typeof listArtifacts>[1]) => listArtifacts(dir, o).map((a) => a.rel).sort();
  expect(rels()).toEqual(['keep/y.md', 'new.md', 'old.md', 'other/x.md']);
  expect(rels({ since: Date.now() - 60_000 })).toEqual(['keep/y.md', 'new.md']);
  expect(rels({ skip: [join(dir, 'other')] })).toEqual(['keep/y.md', 'new.md', 'old.md']);
  // 改过的旧文件重新算进来
  const now = new Date(); utimesSync(join(dir, 'old.md'), now, now);
  expect(rels({ since: Date.now() - 60_000, skip: [join(dir, 'keep')] })).toEqual(['new.md', 'old.md']);
});

it('listArtifacts：依赖目录和虚拟环境整个不列；传进来的目录自己是虚拟环境时，成品照列', () => {
  const dir = tmp('yuan-art-');
  putFiles(dir, 'env-py/pyvenv.cfg', 'env-py/bin/python', 'env-py/lib/python3.15/site-packages/numpy/f2py/tests/src/common/block.f');
  putFiles(dir, 'site/index.html', 'site/node_modules/x/index.js', 'vendor/site-packages/six.py', 'tool.py', '__pycache__/tool.cpython-315.pyc');
  const rels = () => listArtifacts(dir).map((a) => a.rel).sort();
  expect(rels()).toEqual(['site/index.html', 'tool.py']);
  // python -m venv . 直接建在任务目录里
  putFiles(dir, 'pyvenv.cfg', 'report.md');
  expect(rels()).toContain('report.md');
});

type Facts = { artifacts?: { path: string; name: string }[] };
async function fixture() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-project-'))); initDataDir(d);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath }, codex: { adapter: 'codex-acp', executable: 'bundled' } }, { sandbox: true });
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = [];
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, cancelGraceMs: 10, adapter: { start: async (input) => {
    inputs.push(input); input.onSpawn(0, 'fake'); input.onSession(`s-${inputs.length}`); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve) => { results.push(resolve); }), cancel: async () => {}, kill: async () => {} };
  } } });
  const ids: string[] = [];
  cleanup.push(async () => { await runner.close(); for (const id of ids) rmSync(ticketTmpPath(id), { recursive: true, force: true }); ledger.close(); rmSync(d, { recursive: true, force: true }); });
  let n = 0;
  const dispatch = async (args: Record<string, unknown>) => {
    const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: `turn-${++n}`, threadId: 'thr-main', via: () => 'telegram', wake() {}, updated() {} }).find((t) => t.name === 'dispatch_task'));
    const r = (await tool.execute('call', { goal: 'g', ...args })).details as { ok: boolean; code?: string; text?: string; ticket_id: string; task_dir: string };
    if (r.ticket_id) ids.push(r.ticket_id);
    return r;
  };
  const mandate = (id: string) => JSON.parse(present(tickets.get(id)).mandate) as { task_dir: string; project_dir: string };
  const start = async () => { await runner.execute(ledger.db.prepare('SELECT * FROM effects ORDER BY rowid DESC LIMIT 1').get() as Parameters<typeof runner.execute>[0]); return present(inputs.at(-1)); };
  const end = async (id: string) => { present(results.at(-1))({ stopReason: 'end_turn', lastMessage: '做完了' }); await waitFor(() => tickets.get(id)?.status === 'ended'); };
  const files = (id: string) => (ledger.db.prepare('SELECT path FROM agent_files WHERE ticket_id=? ORDER BY path').all(id) as { path: string }[]).map((r) => r.path);
  const facts = (id: string) => JSON.parse((ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(id) as { body: string }).body) as Facts;
  const workerInbound = (id: string) => (ledger.db.prepare("SELECT id FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(id) as { id: string }).id;
  return { d, ledger, tickets, writer, workers, dispatch, mandate, start, end, files, facts, workerInbound };
}

it('接着做：两单共用项目目录，第二单任务书里第一单的文件在「接着改」，只交改过的那一个', async () => {
  const f = await fixture();
  const a = await f.dispatch({ title: '写稿' });
  expect(a.ok).toBe(true);
  const first = await f.start();
  const dir = f.mandate(a.ticket_id).task_dir;
  writeFileSync(join(dir, 'a.md'), '一'); writeFileSync(join(dir, 'b.md'), '二');
  await f.end(a.ticket_id);
  expect(f.files(a.ticket_id)).toEqual([join(dir, 'a.md'), join(dir, 'b.md')]);
  const past = new Date(Date.now() - 3600_000);
  for (const n of ['a.md', 'b.md']) utimesSync(join(dir, n), past, past);

  const b = await f.dispatch({ title: '改稿', inputs: [a.ticket_id] });
  expect(b.ok).toBe(true);
  expect(b.text).toContain('接着在');
  const ma = f.mandate(a.ticket_id); const mb = f.mandate(b.ticket_id);
  expect(mb.task_dir).toBe(ma.task_dir);
  expect(mb.project_dir).toBe(ma.project_dir);
  expect(first.cwd).toBe(ma.task_dir);
  const second = await f.start();
  expect(second.cwd).toBe(ma.task_dir);
  const [readonlyPart, continuePart = ''] = second.prompt.split('这个项目前几单留下的文件');
  expect(continuePart).toContain('接着改');
  expect(continuePart).toContain(join(dir, 'a.md'));
  expect(readonlyPart).not.toContain(join(dir, 'a.md'));
  expect(readonlyPart).toContain('目录里已有的文件是这个项目前几单留下的');

  writeFileSync(join(dir, 'a.md'), '一改');
  await f.end(b.ticket_id);
  expect(f.files(b.ticket_id)).toEqual([join(dir, 'a.md')]);
  expect(f.facts(b.ticket_id).artifacts?.map((x) => x.path)).toEqual([join(dir, 'a.md')]);
  const sends = taskFileEffects(f.ledger, [f.workerInbound(b.ticket_id)]);
  expect(sends).toHaveLength(1);
  expect(sends[0]?.payload.files).toEqual([join(dir, 'a.md')]);
});

it('工人在任务目录里建了虚拟环境、装了 node_modules：收工只登记他自己做的文件', async () => {
  const f = await fixture();
  const a = await f.dispatch({ title: '做报告' });
  await f.start();
  const dir = f.mandate(a.ticket_id).task_dir;
  putFiles(dir, 'env-py/pyvenv.cfg', 'env-py/bin/python', 'node_modules/x/index.js', 'report.md');
  await f.end(a.ticket_id);
  expect(f.files(a.ticket_id)).toEqual([join(dir, 'report.md')]);
  expect(f.facts(a.ticket_id).artifacts?.map((x) => x.path)).toEqual([join(dir, 'report.md')]);
});

it('新项目不按修改时间筛：解压出来带旧时间的文件也算这一单的成品', async () => {
  const f = await fixture();
  const a = await f.dispatch({ title: '解压资料' });
  await f.start();
  const dir = f.mandate(a.ticket_id).task_dir;
  writeFileSync(join(dir, 'unzipped.md'), '旧');
  const past = new Date(Date.now() - 86400_000); utimesSync(join(dir, 'unzipped.md'), past, past);
  await f.end(a.ticket_id);
  expect(f.files(a.ticket_id)).toEqual([join(dir, 'unzipped.md')]);
});

it('传 project：不同标题的两单进同一目录；第一单没结束时第二单进按工人名的子目录', async () => {
  const f = await fixture();
  const a = await f.dispatch({ title: '甲', project: '对比项目', worker: 'claude-code' });
  const b = await f.dispatch({ title: '乙', project: '对比项目', worker: 'codex' });
  expect([a.ok, b.ok]).toEqual([true, true]);
  const ma = f.mandate(a.ticket_id); const mb = f.mandate(b.ticket_id);
  expect(basename(ma.project_dir)).toBe('对比项目');
  expect(mb.project_dir).toBe(ma.project_dir);
  expect(ma.task_dir).toBe(ma.project_dir);
  expect(mb.task_dir).toBe(join(ma.project_dir, 'Codex'));
  expect(existsSync(mb.task_dir)).toBe(true);
  expect(b.text).toContain('接着在');
});

it('带 repo 又传 project：project_repo', async () => {
  const f = await fixture();
  const repo = tmp('yuan-pd-repo-');
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'i'], { cwd: repo });
  const r = await f.dispatch({ title: '改代码', repo, project: '随便' });
  expect(r.ok).toBe(false);
  expect(r.code).toBe('project_repo');
});

it('专岗的清单做完后，另开一份清单填原来的项目名：在同一个目录里接着做，最近的项目里挑得到它', async () => {
  const f = await fixture();
  insertBot(f.ledger.db, { name: '写作', role: '写稿', skills: [], at: new Date().toISOString() });
  const status = { env: {}, apiModels: () => [] };
  const base = { ledger: f.ledger, workers: f.workers, status, dataDir: f.d, deviceId: 'mac', via: () => 'web' as const };
  const deps: PlanDeps = { tickets: f.tickets, prepare: stepPrepare(dispatchPrep({ ...base, catalogs: null })) };
  let n = 0;
  const toolsOf = () => {
    const turn = { id: `turn-plan-${++n}`, threadId: 'thr-main', episodeId: null, srcEventIds: [], source: 'chat' as const };
    return planTools({ ledger: f.ledger, writer: f.writer, dataDir: f.d, deviceId: 'mac', turn, deps, changed: () => {} });
  };
  const use = async (name: string, args: object) => (await present(toolsOf().find((t) => t.name === name)).execute('c', args)).details as { ok: boolean; plan_id: string; code?: string };
  const bot = (title: string) => [{ key: 'a', title, expect: '稿子', bot: '写作', checks: ['写了'] }];
  const last = () => f.ledger.db.prepare('SELECT id FROM tickets ORDER BY rowid DESC LIMIT 1').pluck().get() as string;

  const a = await use('plan', { title: 'Mac 录屏工具推荐稿', steps: bot('写稿') });
  const first = last(); const dir = f.mandate(first).task_dir;
  expect(basename(dir)).toBe('Mac 录屏工具推荐稿');
  f.tickets.setState(first, 'running', null);
  settleTicket(f.ledger, first, { kind: 'result', text: '好了', files: [] }); stagePlans(f.ledger, deps);
  expect((await use('judge_step', { plan_id: a.plan_id, key: 'a', verdict: 'pass' })).ok).toBe(true);

  const listed = dispatchBlocks(base).find((b) => b.name === '最近动过的项目')?.text;
  expect(listed).toContain('填这里的名字）：Mac 录屏工具推荐稿');

  // 一步专岗、一步工人，都落在原来的目录里。
  await use('plan', { title: '推荐稿补系统要求', project: 'Mac 录屏工具推荐稿', steps: [...bot('补稿'), { key: 'w', title: '核对', expect: '核对', after: ['a'] }] });
  const second = last();
  expect(f.mandate(second)).toMatchObject({ task_dir: dir, project_dir: dir });
  settleTicket(f.ledger, second, { kind: 'result', text: '好了', files: [], hand: { summary: '好了', outputs: [], checks: [{ item: '写了', met: 'yes', how: '看过' }], decisions: [], open: [] } });
  stagePlans(f.ledger, deps);
  expect(last()).not.toBe(second);
  expect(f.mandate(last())).toMatchObject({ task_dir: dir, project_dir: dir });
  expect(existsSync(join(f.d, 'workspace/tasks/推荐稿补系统要求'))).toBe(false);
});
