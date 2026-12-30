// 只借旧任务的一点内容：固定副本、不动原件和验收、忘掉跟着去；停着时别的票写的不算本票交付。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Effect, WorkerResult, WorkerStart } from '@yuan/shared';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { acceptTicket } from '../src/ledger/accept.ts';
import { Ledger } from '../src/ledger/db.ts';
import { checkRefs, takeRefs } from '../src/ledger/refs.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { forgetFixture } from './forget-fixture.ts';
import { present, testWorkers, waitFor } from './helpers.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
type Result = { ok: boolean; code?: string; reason?: string; text?: string; ticket_id: string };
type Ref = { ticket_id: string; files?: { path: string }[] };

function fixture() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-refs-'))); initDataDir(d);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } }, { sandbox: true });
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = [];
  const turns = new Map<string, (r: WorkerResult) => void>();
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, cancelGraceMs: 10, checkDelivery: async () => [], adapter: { start: async (input) => {
    inputs.push(input); input.onSpawn(0, 'fake'); input.onSession(input.externalId ?? `s-${inputs.length}`); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve) => { results.push(resolve); }), cancel: async () => {}, kill: async () => {} };
  } } });
  const ids: string[] = [];
  cleanup.push(async () => { await runner.close(); for (const id of ids) rmSync(ticketTmpPath(id), { recursive: true, force: true }); ledger.close(); rmSync(d, { recursive: true, force: true }); });
  let n = 0;
  const call = async (args: Record<string, unknown>) => {
    const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: `turn-${++n}`, threadId: 'thr-main', wake() {}, updated() {} }).find((t) => t.name === 'dispatch_task'));
    return (await tool.execute('call', { goal: 'g', ...args })).details as Result;
  };
  const dispatch = async (args: Record<string, unknown>) => { const r = await call(args); expect(r.ok, r.reason).toBe(true); ids.push(r.ticket_id); return r; };
  const mandate = (id: string) => JSON.parse(present(tickets.get(id)).mandate) as { task_dir: string; project_dir: string; refs?: Ref[] };
  const start = async () => {
    const effect = present(ledger.db.prepare("SELECT * FROM effects WHERE status='pending' AND kind='start_assignment' ORDER BY rowid").get() as Effect | undefined);
    await runner.execute(effect);
    ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(effect.id);
    const { assignmentId } = JSON.parse(effect.payload) as { assignmentId: string };
    turns.set(tickets.assignment(assignmentId).ticket_id, present(results.at(-1)));
    return present(inputs.at(-1));
  };
  const end = async (id: string) => {
    const a = present(tickets.latest(id));
    present(turns.get(id))({ stopReason: 'end_turn', lastMessage: '做完了' });
    await waitFor(() => tickets.assignment(a.id).status === 'completed' && !runner.settling(a.id));
  };
  const body = (id: string) => JSON.parse((ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(id) as { body: string }).body) as { result: string; artifacts: { path: string }[] };
  const handed = (id: string) => body(id).artifacts.map((x) => x.path).sort();
  /** 做完一张交了 表.csv 的旧单。 */
  const source = async (project?: string) => {
    const r = await dispatch({ title: '做对比', ...(project && { project }) });
    await start(); const file = join(mandate(r.ticket_id).task_dir, '表.csv');
    writeFileSync(file, '名称,价格\n甲,1'); await end(r.ticket_id);
    return { id: r.ticket_id, file };
  };
  return { d, ledger, tickets, call, dispatch, mandate, start, end, body, handed, source };
}

it('只借摘录：任务书写明只用什么和摘录；另开目录，收下新单不动来源票的验收', async () => {
  const f = fixture(); const a = await f.source();
  const r = await f.dispatch({ title: '订酒店', refs: [{ ticket_id: a.id, take: '只借表头', excerpt: '名称,价格' }] });
  expect(r.text).toContain('只借来参考');
  const input = await f.start();
  expect(input.prompt).toContain('只用：只借表头');
  expect(input.prompt).toContain('摘录：名称,价格');
  expect(f.mandate(r.ticket_id).project_dir).not.toBe(f.mandate(a.id).project_dir);
  writeFileSync(join(input.cwd, '新.md'), 'x'); await f.end(r.ticket_id);
  expect(f.ledger.db.transaction(() => acceptTicket(f.ledger, r.ticket_id, 'board', new Date().toISOString()))()).toBe(true);
  expect(f.tickets.get(a.id)?.accepted_at).toBeNull();
});

it('借文件：拿到取用那一刻的固定副本，来源后来改了不跟着变，任务书里没有原件路径', async () => {
  const f = fixture(); const a = await f.source();
  const r = await f.dispatch({ title: '订酒店', refs: [{ ticket_id: a.id, take: '版式', files: ['表.csv'] }] });
  const copy = present(f.mandate(r.ticket_id).refs?.[0]?.files?.[0]).path;
  expect(dirname(dirname(copy))).toBe(join(f.d, 'workspace', 'kept', a.id));
  expect(dirname(copy)).toMatch(/ref-[0-9a-f]{8}$/);
  writeFileSync(a.file, '后来改过');
  expect(readFileSync(copy, 'utf8')).toBe('名称,价格\n甲,1');
  const input = await f.start();
  expect(input.prompt).toContain(copy);
  expect(input.prompt).not.toContain(a.file);
});

it('借不到当场退回：票不存在、文件没交过（列出交过的）、文件不在磁盘上；不建票', async () => {
  const f = fixture(); const a = await f.source();
  const before = f.ledger.db.prepare('SELECT COUNT(*) FROM tickets').pluck().get();
  const ask = (ref: Record<string, unknown>) => f.call({ title: '订酒店', refs: [{ take: '版式', ...ref }] });
  expect(await ask({ ticket_id: 'tkt-nope', excerpt: 'x' })).toMatchObject({ ok: false, code: 'ref_unknown' });
  expect(await ask({ ticket_id: a.id, files: ['别的.csv'] })).toMatchObject({ ok: false, code: 'ref_file_unknown', reason: expect.stringContaining('表.csv') });
  rmSync(a.file);
  expect(await ask({ ticket_id: a.id, files: ['表.csv'] })).toMatchObject({ ok: false, code: 'ref_file_gone' });
  expect(f.ledger.db.prepare('SELECT COUNT(*) FROM tickets').pluck().get()).toBe(before);
});

it.each([['改了', true], ['没改', false]])('原件就在本单目录里、这一轮%s：原件不算交付，改了才提副本在哪', async (_name, changed) => {
  const f = fixture(); const a = await f.source('同一件事');
  const r = await f.dispatch({ title: '订酒店', project: '同一件事', refs: [{ ticket_id: a.id, take: '表头', files: ['表.csv'] }] });
  const copy = present(f.mandate(r.ticket_id).refs?.[0]?.files?.[0]).path;
  const input = await f.start();
  expect(input.cwd).toBe(dirname(a.file));
  if (changed) writeFileSync(a.file, '被这一单改过了');
  writeFileSync(join(input.cwd, '新.md'), 'x');
  await f.end(r.ticket_id);
  expect(f.handed(r.ticket_id)).toEqual([join(input.cwd, '新.md')]);
  if (changed) expect(f.body(r.ticket_id).result).toContain(`取用时的那份在 ${copy}`);
  else expect(f.body(r.ticket_id).result).not.toContain('参考用的');
});

it('同目录里停着时别的票登记过、之后没再动的文件不算本票的；本票后来又改了就算', async () => {
  const f = fixture(); const a = await f.source('同一件事');
  const r = await f.dispatch({ title: '订酒店', project: '同一件事' });
  const { cwd } = await f.start();
  const at = Date.now();
  // 别的票在本轮里写过、登记过两个文件。
  const theirs = ['插进来的.md', '又改过的.md'].map((name) => join(cwd, name));
  for (const path of theirs) {
    writeFileSync(path, '别的票写的'); utimesSync(path, new Date(at), new Date(at));
    f.ledger.db.prepare("INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,?,?,?,1,?)").run(`x-${path}`, a.id, path, path.split('/').at(-1), new Date(at + 1000).toISOString());
  }
  writeFileSync(present(theirs[1]), '本票又改了'); utimesSync(present(theirs[1]), new Date(at + 5000), new Date(at + 5000));
  writeFileSync(join(cwd, '自己的.md'), 'x');
  await f.end(r.ticket_id);
  expect(f.handed(r.ticket_id)).toEqual([join(cwd, '又改过的.md'), join(cwd, '自己的.md')].sort());
});

it('忘掉来源票：别的票里借它的那条没了，副本删掉', async () => {
  const f = forgetFixture();
  const tickets = new Tickets(f.ledger);
  const make = (op: string, extra: Record<string, unknown> = {}) => tickets.dispatch(op, { title: '没有关键词的单子', goal: 'g', worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac', taskDir: join(f.dataDir, 'workspace', 'tasks', op), ...extra });
  const from = make('from', { srcEventIds: [f.source.event_id] });
  const path = join(f.dataDir, 'workspace', 'tasks', 'from', '表.csv');
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '一张表');
  f.ledger.db.prepare("INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES ('fr',NULL,?,?,'表.csv',1,'x')").run(from.id, path);
  const checked = checkRefs(f.ledger, [{ ticket_id: from.id, take: '表头', files: ['表.csv'], excerpt: '名称' }], false);
  if (!checked.ok) throw new Error(checked.text);
  const refs = takeRefs(f.ledger, checked.refs);
  const copy = present(refs[0]?.files?.[0]).path;
  const to = make('to', { refs });
  expect(existsSync(copy)).toBe(true);
  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  expect(tickets.get(from.id)?.title).toBe('[已忘掉]');
  expect((JSON.parse(present(tickets.get(to.id)).mandate) as { refs?: unknown[] }).refs ?? []).toEqual([]);
  expect(existsSync(copy)).toBe(false);
});
