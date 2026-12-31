// 后一单用前几单的产物：派工的拒与收、任务书里的路径、随后一单一起验收。
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { acceptFromChat, awaitingTickets } from '../src/ledger/accept.ts';
import { present, putFiles, testWorkers } from './helpers.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
type Result = { ok: boolean; code?: string; reason?: string; text?: string; ticket_id: string };

function fixture() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-inputs-'))); initDataDir(d);
  const ledger = new Ledger(d);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
  cleanup.push(() => { ledger.close(); rmSync(d, { recursive: true, force: true }); });
  const tickets = new Tickets(ledger);
  let n = 0;
  const dispatch = async (args: Record<string, unknown>) => {
    const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: `turn-${++n}`, threadId: 'thr-main', wake() {}, updated() {} }).find((t) => t.name === 'dispatch_task'));
    return (await tool.execute('call', args)).details as Result;
  };
  const end = (id: string, outcome: string) => ledger.db.prepare("UPDATE tickets SET status='ended',outcome=? WHERE id=?").run(outcome, id);
  const file = (ticketId: string, path: string) => ledger.db.prepare('INSERT INTO agent_files (id,turn_id,ticket_id,path,name,size,created_at) VALUES (?,NULL,?,?,?,1,?)').run(`f-${path}`, ticketId, path, path.split('/').at(-1), 'x');
  const mandate = (id: string) => JSON.parse(present(tickets.get(id)).mandate) as { inputs?: Record<string, unknown>[]; task_dir?: string };
  /** 带仓库的老票，直接写账本：派工只看票号、仓库和分支。 */
  const repoTicket = (id: string, branch: string) => {
    ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at) VALUES (?,?,?,'ended','done',?,'x','x')").run(id, `仓库单${id}`, 'g', JSON.stringify({ repo: '/repo/x' }));
    ledger.db.prepare("INSERT INTO sessions (id,worker,node_id,branch,created_at) VALUES (?,'claude-code','mac',?,'x')").run(`ses-${id}`, branch);
    ledger.db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,?,'claude-code','mac','completed')").run(`asg-${id}`, id, `ses-${id}`);
  };
  /** 派一单没仓库的并结束成 done。 */
  const done = async (title: string, inputs?: string[]) => { const r = await dispatch({ title, goal: 'g', ...(inputs && { inputs }) }); expect(r.ok).toBe(true); end(r.ticket_id, 'done'); return r.ticket_id; };
  return { d, ledger, tickets, dispatch, end, file, mandate, repoTicket, done };
}

it('inputs 派工：不认识、没做完、没做成（目录里只有依赖也算）、分支已丢，各拒各的，不建票', async () => {
  const f = fixture();
  const running = (await f.dispatch({ title: '没完', goal: 'g' })).ticket_id;
  const failed = await f.done('失败'); f.end(failed, 'failed');
  putFiles(present(f.mandate(failed).task_dir), 'env-py/pyvenv.cfg', 'env-py/bin/python', 'node_modules/x/index.js');
  const cancelled = await f.done('取消'); f.end(cancelled, 'cancelled');
  const discarded = await f.done('丢了'); f.ledger.db.prepare("UPDATE tickets SET branch_discarded_at='x' WHERE id=?").run(discarded);
  const before = (f.ledger.db.prepare('SELECT COUNT(*) AS n FROM tickets').get() as { n: number }).n;
  const code = async (id: string) => (await f.dispatch({ title: 'B', goal: 'g', inputs: [id] })).code;
  expect(await code('tkt-nope')).toBe('input_unknown');
  expect(await code(running)).toBe('input_not_done');
  expect(await code(failed)).toBe('input_failed');
  expect(await code(cancelled)).toBe('input_failed');
  expect(await code(discarded)).toBe('input_discarded');
  expect((f.ledger.db.prepare('SELECT COUNT(*) AS n FROM tickets').get() as { n: number }).n).toBe(before);
});

it('inputs 派工：没仓库的前一单交绝对路径（按路径排序），回话里说明随这一单验收', async () => {
  const f = fixture();
  const a = await f.done('做表');
  const dir = present(f.mandate(a).task_dir);
  f.file(a, `${dir}/b.csv`); f.file(a, `${dir}/a.csv`);
  const r = await f.dispatch({ title: '出图', goal: 'g', inputs: [a] });
  expect(r.ok).toBe(true);
  expect(r.text).toContain('用的是「做表」的产物，它们随这一单一起验收');
  expect(f.mandate(r.ticket_id).inputs).toEqual([{ ticket_id: a, title: '做表', dir, files: [`${dir}/a.csv`, `${dir}/b.csv`] }]);
  expect(isAbsolute(dir)).toBe(true);
});

it('inputs 派工：带仓库的前一单交仓库和分支', async () => {
  const f = fixture(); f.repoTicket('tkt-r', 'yuan/task-r');
  const r = await f.dispatch({ title: '汇总', goal: 'g', inputs: ['tkt-r'] });
  expect(r.ok).toBe(true);
  expect(f.mandate(r.ticket_id).inputs).toEqual([{ ticket_id: 'tkt-r', title: '仓库单tkt-r', repo: '/repo/x', branch: 'yuan/task-r' }]);
});

it('used_by：后一单派出就记上；后一单取消或失败就没了；已收下的不记', async () => {
  const f = fixture();
  const a = await f.done('A');
  expect(f.tickets.view(a)?.used_by).toBeUndefined();
  const b = (await f.dispatch({ title: 'B', goal: 'g', inputs: [a] })).ticket_id;
  expect(f.tickets.view(a)?.used_by).toBe(b);
  f.end(b, 'cancelled'); expect(f.tickets.view(a)?.used_by).toBeUndefined();
  const c = (await f.dispatch({ title: 'C', goal: 'g', inputs: [a] })).ticket_id;
  expect(f.tickets.view(a)?.used_by).toBe(c);
  f.end(c, 'failed'); expect(f.tickets.view(a)?.used_by).toBeUndefined();
  const d2 = (await f.dispatch({ title: 'D', goal: 'g', inputs: [a] })).ticket_id;
  f.ledger.db.prepare("UPDATE tickets SET accepted_at='x' WHERE id=?").run(a);
  expect(f.tickets.view(a)?.used_by).toBeUndefined(); expect(d2).toBeTruthy();
});

it('验收：被用的 A 不再单独等；不带 ticket_id 收 B，A 一起收', async () => {
  const f = fixture();
  const a = await f.done('A'); const b = await f.done('B', [a]);
  expect(awaitingTickets(f.ledger).map((t) => t.id)).toEqual([b]);
  const r = acceptFromChat(f.ledger, { turnId: 't', asked: '收下' });
  expect(r).toMatchObject({ ok: true, ticket_id: b });
  for (const id of [a, b]) expect(present(f.tickets.get(id)).accepted_at).not.toBeNull();
});

it('验收：C→B→A 三级，收 C 三张都收；inputIds 一路往上找', async () => {
  const f = fixture();
  const a = await f.done('A'); const b = await f.done('B', [a]); const c = await f.done('C', [b]);
  expect(f.tickets.inputIds(c).sort()).toEqual([a, b].sort());
  expect(f.tickets.inputIds(a)).toEqual([]);
  expect(awaitingTickets(f.ledger).map((t) => t.id)).toEqual([c]);
  expect(acceptFromChat(f.ledger, { ticketId: c, turnId: 't', asked: '收下' })).toMatchObject({ ok: true });
  for (const id of [a, b, c]) expect(present(f.tickets.get(id)).accepted_at).not.toBeNull();
});

it('没仓库的票结束：看板上说「工人已交付」，带仓库的才说「已确认完成」', async () => {
  const f = fixture();
  const plain = await f.done('纯文件'); f.repoTicket('tkt-r', 'br');
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE ticket_id=?").run(plain);
  expect(f.tickets.view(plain)?.wording.confirmed).toBe('工人已交付');
  expect(f.tickets.view('tkt-r')?.wording.confirmed).toBe('已确认完成');
});
