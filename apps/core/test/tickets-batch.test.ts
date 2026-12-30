import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets, type DispatchInput } from '../src/ledger/tickets.ts';
import { present } from './helpers.ts';

let dir: string; let ledger: Ledger; let tickets: Tickets; let n = 0;
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'yuan-batch-')); ledger = new Ledger(dir); tickets = new Tickets(ledger); n = 0; });
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

function dispatch(extra: Partial<DispatchInput> = {}) {
  const op = `op-${++n}`;
  const ticket = tickets.dispatch(op, { title: op, goal: op, repo: dir, worker: 'claude-code', threadId: 'thread', nodeId: 'mac', ...extra });
  return { id: ticket.id, a: present(tickets.latest(ticket.id)).id };
}
const run = (sql: string, ...params: unknown[]) => ledger.db.prepare(sql).run(...params);
const settle = (t: { id: string; a: string }, status: string, outcome: string | null, ticketStatus = 'ended') => {
  run('UPDATE assignments SET status=?,started_at=?,ended_at=? WHERE id=?', status, at(n), at(n + 1), t.a);
  run('UPDATE tickets SET status=?,outcome=?,updated_at=? WHERE id=?', ticketStatus, outcome, at(n), t.id);
};
/** 一张带过程、补充、代答的做完的票。 */
function busy(extra: Partial<DispatchInput> = {}) {
  const t = dispatch(extra);
  tickets.event(t.a, 'init_verified', {});
  for (let i = 0; i < 4; i++) tickets.event(t.a, 'message_chunk', { content: { text: 'a' } });
  for (const call of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) tickets.event(t.a, 'tool_call', { toolCallId: call, title: 'Terminal', status: 'pending' });
  tickets.event(t.a, 'tool_result', { toolCallId: 'c6', title: 'npm test' });
  tickets.event(t.a, 'tool_result', { toolCallId: 'c6', status: 'completed' });
  tickets.event(t.a, 'tool_result', { toolCallId: 'c5', title: 'ls' });
  tickets.event(t.a, 'plan', { entries: [{ status: 'completed' }, { status: 'pending' }] });
  for (let i = 0; i < 7; i++) run("INSERT INTO steers (id,ticket_id,source,text,status,created_at,op_id) VALUES (?,?,'card',?,'delivered',?,?)", `st-${t.id}-${i}`, t.id, `补充 ${i}`, at(i), `sop-${t.id}-${i}`);
  run("INSERT INTO delegations (id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES (?,?,?,?,'问',?,?)", `dlg-${t.id}`, `dop-${t.id}`, t.id, t.a, 'escalated', at(n));
  run("INSERT INTO inbox_items (id,kind,ref_id,body,status,created_at) VALUES (?,'question',?,'{}','resolved',?)", `question:dlg-${t.id}`, `dlg-${t.id}`, at(n));
  run("INSERT INTO effects (id,op_id,kind,payload,status,created_at) VALUES (?,?,'resume',?,'done',?)", `eff-${t.id}`, `resume-${t.id}`, JSON.stringify({ assignmentId: t.a }), at(n));
  run("UPDATE sessions SET external_id='x' WHERE id=(SELECT session_id FROM assignments WHERE id=?)", t.a);
  settle(t, 'completed', 'done');
  return t;
}
function world() {
  const first = busy();
  const failed = busy(); settle(failed, 'failed', 'failed');
  const taken = busy({ continueFrom: { ticket_id: failed.id, title: '原票', worker: 'codex', reason: '没跑通' } }); settle(taken, 'failed', 'failed');
  busy({ continueFrom: { ticket_id: taken.id, title: '原票', worker: 'claude-code', reason: '又没跑通' } });
  busy({ inputs: [{ ticket_id: first.id, title: '前一单' }] });
  const stepped = busy(); const redone = busy(); const last = busy();
  run("INSERT INTO plans (id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES ('p','清单','thread','turn','[]','done',1,?,?)", at(0), at(0));
  run("INSERT INTO plan_steps (id,plan_id,key,position,title,expect,spec,after,status,ticket_id,old_tickets,updated_at) VALUES ('s1','p','a',1,'一','x','{}','[]','passed',?,?,?)", stepped.id, JSON.stringify([redone.id]), at(0));
  run("INSERT INTO plan_steps (id,plan_id,key,position,title,expect,spec,after,status,ticket_id,updated_at) VALUES ('s2','p','b',2,'二','x','{}','[\"a\"]','passed',?,?)", last.id, at(0));
  const running = busy(); settle(running, 'running', null, 'running');
  const waiting = busy(); settle(waiting, 'completed', null, 'waiting_user');
  const stopping = busy(); settle(stopping, 'stopped', 'cancelled');
  run("INSERT INTO effects (id,op_id,kind,payload,status,result,created_at) VALUES ('eff-stop','stop-op','send_cancel',?,'done',?,?)", JSON.stringify({ assignmentId: stopping.a }), JSON.stringify('已送达工人'), at(0));
  dispatch({ repo: null, taskDir: dir });
  run("INSERT INTO bots (id,name,role,status,created_at) VALUES ('bot-1','测试员','测试','live',?)", at(0));
  run("INSERT INTO conversations (id,kind,bot_id,position,created_at) VALUES ('conv-bot','bot','bot-1',1,?)", at(0));
  run("INSERT INTO tickets (id,title,goal,status,mandate,origin_thread_id,created_at,updated_at,bot_id) VALUES ('tkt-bot','交给 bot','x','ended','{}','thread',?,?,'bot-1')", at(1), at(1));
  return { first, failed, taken, stepped, last, waiting, stopping };
}

it('整批取的视图和逐张取的逐字段相同', () => {
  const w = world();
  const list = tickets.list();
  expect(list).toEqual(list.map(t => new Tickets(ledger).view(t.id)));
  const by = new Map(list.map(t => [t.id, t]));
  // 样本确实覆盖到了各条拼装路径。
  expect(by.get(w.first.id)).toMatchObject({ used_by: expect.any(String), wording: { delivered: '已交给 Claude Code' } });
  expect(by.get(w.first.id)?.steers.map(s => s.text)).toEqual(['补充 2', '补充 3', '补充 4', '补充 5', '补充 6']);
  expect(by.get(w.first.id)?.events.map(e => (JSON.parse(e.payload) as { title?: string }).title)).toEqual(['Terminal', 'Terminal', 'Terminal', 'ls', 'npm test']);
  expect(by.get(w.failed.id)?.taken_over_by?.id).toBe(w.taken.id);
  expect(list.find(t => t.chain?.length === 3)?.chain).toEqual(['codex', 'claude-code', 'claude-code']);
  expect(by.get(w.stepped.id)?.plan).toEqual({ id: 'p', key: 'a', held: true });
  expect(by.get(w.last.id)?.plan).toEqual({ id: 'p', key: 'b', held: false });
  expect(by.get(w.waiting.id)).toMatchObject({ waiting_on: 'blocked', progress: { done: 1, total: 2 } });
  expect(by.get(w.stopping.id)?.wording.delivered).toBe('已送达工人');
  expect(by.get('tkt-bot')?.bot?.name).toBe('测试员');
});

/** 数这次列表跑了几条语句：包住之后新建的 Tickets 才会经过它。 */
function queries(fn: () => void): number {
  let count = 0;
  const db = ledger.db; const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const stmt = prepare(sql) as Database.Statement;
    return new Proxy(stmt, { get: (target, key) => {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => { if (key === 'all' || key === 'get' || key === 'run') count++; return (value as (...a: unknown[]) => unknown).apply(target, args); };
    } });
  }) as typeof db.prepare;
  try { fn(); } finally { db.prepare = prepare; }
  return count;
}
it('结束的票再多，列表的查询次数不变', () => {
  for (let i = 0; i < 5; i++) busy();
  const few = queries(() => { expect(new Tickets(ledger).list()).toHaveLength(5); });
  for (let i = 0; i < 40; i++) busy();
  const many = queries(() => { expect(new Tickets(ledger).list()).toHaveLength(45); });
  expect(many).toBe(few);
});

it('看板的一页：没结束的全给，结束的最近 50 张，往前翻不重不漏；还要用到的旧票也在', () => {
  const old = busy(); const older = busy(); const open = dispatch();
  for (let i = 0; i < 60; i++) { const t = dispatch(); settle(t, 'completed', 'done'); }
  run("UPDATE tickets SET updated_at=? WHERE id IN (?,?)", at(-10), old.id, older.id);
  run("INSERT INTO inbox_items (id,kind,ref_id,body,status,created_at) VALUES ('alert-1','alert',?,'{}','open',?)", older.id, at(0));
  const page = tickets.page();
  expect(page.more).toBe(true);
  const ids = page.tasks.map(t => t.id);
  expect(ids).toContain(open.id); expect(ids).toContain(older.id); expect(ids).not.toContain(old.id);
  expect(ids).toHaveLength(52);
  const rest = tickets.page({ before: page.next_before as string });
  expect(rest.more).toBe(false); expect(rest.next_before).toBeUndefined();
  const all = new Set([...ids, ...rest.tasks.map(t => t.id)]);
  expect(all.size).toBe(63);
  expect(rest.tasks.map(t => t.id)).toContain(old.id);
});

it('步数接着上次往下数：看过以后又来的算进去，事务里看到又回滚的不算', () => {
  const t = dispatch(); run("UPDATE assignments SET status='completed' WHERE id=?", t.a);
  tickets.event(t.a, 'thought', {}); tickets.event(t.a, 'tool_call', { toolCallId: 'c1', title: 'ls' });
  const seen = () => { const v = present(tickets.view(t.id)); return { n: v.event_entry_count ?? 0, steps: v.events.map((e) => e.kind) }; };
  const before = seen();
  expect(() => ledger.db.transaction(() => { tickets.event(t.a, 'permission_denied', {}); expect(seen().n).toBe(before.n + 1); throw new Error('回滚'); })()).toThrow('回滚');
  expect(seen()).toEqual(before);
  // 回滚掉的那个 id 由这一条接着用。
  tickets.event(t.a, 'tool_call', { toolCallId: 'c2', title: 'pwd' }); tickets.event(t.a, 'thought', {}); tickets.event(t.a, 'thought', {});
  expect(seen()).toEqual({ n: before.n + 2, steps: [...before.steps, 'tool_call'] });
});
