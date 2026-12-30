import type Database from 'better-sqlite3';
import { afterAll, expect, test } from 'vitest';
import { TESTS_NOT_RUN_TEXT, type ArchiveEvent } from '@yuan/shared';
import { contextText } from '../../src/agent/view.ts';
import { Tickets, type DispatchInput } from '../../src/ledger/tickets.ts';
import { labelWorkerResult, normalizeTestsNotRunText, resultDigest, taskWorkerResult } from '../../src/ledger/worker-results.ts';
import { bare } from './ledger-inv2-rig.ts';
import { forAll, type Draw } from './kit.ts';

const b = bare();
afterAll(() => { b.close(); });
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

type Spec = { end: string; input: number; from: number; step: boolean; old: number; steers: number; calls: number };
const spec = (x: Draw): Spec => ({ end: x.pick(['done', 'failed', 'cancelled', 'running', 'waiting', 'queued']), input: x.int(0, 6), from: x.int(0, 6), step: x.bool(), old: x.int(0, 6), steers: x.int(0, 7), calls: x.int(0, 7) });
let seq = 0;
function world(specs: Spec[], endedOnly = false) {
  const ids: string[] = [];
  b.run("INSERT OR IGNORE INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES('p','清单','thr-main','turn','[]','done',1,'x','x')");
  for (const [i, s] of specs.entries()) {
    const op = `op${++seq}`;
    const input = ids[s.input]; const from = ids[s.from];
    const extra: Partial<DispatchInput> = { ...(input && { inputs: [{ ticket_id: input, title: '前' }] }), ...(from && { continueFrom: { ticket_id: from, title: '原', worker: 'codex', reason: '没跑通' } }) };
    const t = b.tickets.dispatch(op, { title: op, goal: op, repo: b.dir, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac', ...extra });
    ids.push(t.id);
    const a = (b.tickets.latest(t.id) as { id: string }).id;
    for (let c = 0; c < s.calls; c++) { b.tickets.event(a, 'tool_call', { toolCallId: `c${c}`, title: 'T', status: 'pending' }); if (c % 2) b.tickets.event(a, 'tool_result', { toolCallId: `c${c}`, status: 'completed' }); }
    for (let n = 0; n < s.steers; n++) b.run("INSERT INTO steers(id,ticket_id,source,text,status,created_at,op_id) VALUES(?,?,'card',?,'delivered',?,?)", `st${op}-${n}`, t.id, `补充${n}`, at(n), `st${op}-${n}`);
    const status = endedOnly || ['done', 'failed', 'cancelled'].includes(s.end) ? 'ended' : s.end === 'waiting' ? 'waiting_user' : s.end === 'running' ? 'running' : 'open';
    if (s.end !== 'queued' || endedOnly) b.run('UPDATE assignments SET status=?,started_at=? WHERE id=?', status === 'running' ? 'running' : s.end === 'failed' ? 'failed' : 'completed', at(i), a);
    b.run('UPDATE tickets SET status=?,outcome=?,updated_at=? WHERE id=?', status, status === 'ended' ? (s.end === 'failed' || s.end === 'cancelled' ? s.end : 'done') : null, at(i), t.id);
    if (s.step) b.run("INSERT INTO plan_steps(id,plan_id,key,position,title,expect,spec,after,status,ticket_id,old_tickets,updated_at) VALUES(?,'p',?,?,'步','x','{}',?,?,?,?,'x')",
      `s${op}`, `k${seq}`, seq, JSON.stringify(seq % 2 ? [`k${seq - 1}`] : []), seq % 3 ? 'passed' : 'pending', t.id, JSON.stringify(ids[s.old] && ids[s.old] !== t.id ? [ids[s.old]] : []));
  }
  return ids;
}
// 版本号是看板换不换视图用的序号，两次取本来就可以不同。
const stripRev = <T extends { rev: number }>(list: T[]) => list.map((v) => ({ ...v, rev: 0 }));

test('整批取的任务视图和逐张取的逐字段相同', async () => {
  const hit = { used_by: 0, taken_over_by: 0, chain: 0, plan: 0, held: 0, steers: 0 };
  await forAll((d) => d.list(spec, 2, 8), (specs) => b.scratch(() => {
    world(specs);
    const list = new Tickets(b.ledger).list();
    expect(list).toHaveLength(specs.length);
    expect(stripRev(list)).toEqual(stripRev(list.map((t) => new Tickets(b.ledger).view(t.id) as typeof t)));
    for (const v of list) { if (v.used_by) hit.used_by++; if (v.taken_over_by) hit.taken_over_by++; if (v.chain && v.chain.length > 2) hit.chain++; if (v.plan) hit.plan++; if (v.plan && !v.plan.held) hit.held++; if (v.steers.length === 5) hit.steers++; }
  }), { runs: 60 });
  expect(Object.entries(hit).filter(([, n]) => n <= 3)).toEqual([]);
});

function queries(fn: () => void): number {
  let count = 0;
  const db = b.ledger.db; const prepare = db.prepare.bind(db);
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
test('结束的票再多，列任务的查询次数不变', async () => {
  const cost = (specs: Spec[]) => b.scratch(() => { world(specs, true); return queries(() => { expect(new Tickets(b.ledger).list()).toHaveLength(specs.length); }); });
  const plain: Spec = { end: 'done', input: 0, from: 6, step: true, old: 6, steers: 1, calls: 2 };
  const base = cost([plain, { ...plain, from: 0 }]);
  await forAll((d) => d.list(spec, 2, 14), (more) => { expect(cost([plain, { ...plain, from: 0 }, ...more.map((s) => ({ ...s, end: s.end === 'failed' ? 'failed' : 'done' }))])).toBeLessThanOrEqual(base + 2); }, { runs: 15 });
});

test('任务视图里每次工具调用的标题和状态，等于最新一条带了该项的事件', async () => {
  const t = b.plain(); const other = b.plain();
  const a = (b.tickets.latest(t.id) as { id: string }).id; const o = (b.tickets.latest(other.id) as { id: string }).id;
  let overridden = 0; let kept = 0;
  await forAll((d) => d.list((x) => ({ kind: x.pick(['tool_call', 'tool_result', 'tool_result', 'elsewhere'] as const), call: x.int(0, 3), title: x.pick([undefined, 'ls', 'npm test', 'Read x']), status: x.pick([undefined, 'pending', 'in_progress', 'completed', 'failed']) }), 1, 14), (events) => b.scratch(() => {
    const made = new Map<number, number>();
    const truth = new Map<string, { title?: string; status?: string }>();
    for (const e of events) {
      if (e.kind === 'tool_call') made.set(e.call, (made.get(e.call) ?? 0) + 1);
      // 同一个调用编号只开一次。
      if (e.kind === 'tool_call' && (made.get(e.call) as number) > 1) continue;
      const id = `c${e.call}`;
      if (e.kind === 'tool_result' && !truth.has(id)) continue;
      const payload = { toolCallId: id, ...(e.title !== undefined && { title: e.title }), ...(e.status !== undefined && { status: e.status }) };
      if (e.kind === 'elsewhere') { b.tickets.event(o, 'tool_result', payload); continue; }
      b.tickets.event(a, e.kind, payload);
      truth.set(id, { ...truth.get(id), ...(e.title !== undefined && { title: e.title }), ...(e.status !== undefined && { status: e.status }) });
      if (e.kind === 'tool_result') overridden++;
    }
    for (const shown of [b.tickets.view(t.id), b.tickets.list().find((v) => v.id === t.id)]) {
      for (const event of shown?.events ?? []) {
        if (event.kind !== 'tool_call') continue;
        const p = JSON.parse(event.payload) as { toolCallId: string; title?: string; status?: string };
        expect({ title: p.title, status: p.status }).toEqual({ title: truth.get(p.toolCallId)?.title, status: truth.get(p.toolCallId)?.status });
        kept++;
      }
    }
  }), { runs: 120 });
  expect(overridden).toBeGreaterThan(50);
  expect(kept).toBeGreaterThan(100);
});

const SAID = 'WORKERSAYS';
const bodies = (d: Draw): string => {
  const kind = d.pick(['object', 'object', 'object', 'array', 'scalar', 'broken'] as const);
  if (kind === 'array') return JSON.stringify([d.int(0, 3)]);
  if (kind === 'scalar') return d.pick(['null', '3', '"x"', 'true']);
  if (kind === 'broken') return d.pick(['{', '{"last_message":', '', 'not json']);
  return JSON.stringify({ ticket_id: 't', ...(d.bool() && { status: d.pick(['completed', 'ended']) }), ...(d.bool() && { verdict: d.pick(['pass', 'fail']) }), ...(d.bool() && { tests_not_run: d.pick(['', '未跑测试（仓库未配置）']) }), ...(d.bool() && { last_message: `${SAID} 被拒了` }) });
};
test('工人自述进模型上下文时只以带「未核实」的形式出现，坏回报不抛错', async () => {
  const t = b.plain();
  const hit = { said: 0, broken: 0 };
  await forAll(bodies, (body) => b.scratch(() => {
    b.run("INSERT INTO inbound(id,source,ticket_id,body,created_at) VALUES('w','worker',?,?,'x')", t.id, body);
    const task = taskWorkerResult(b.ledger, t.id);
    const event = (type: string) => ({ event_id: 'e', type, text: body, ticket_id: t.id }) as unknown as ArchiveEvent;
    const shown = [labelWorkerResult(body), JSON.stringify(task), contextText(event('task_event')), contextText(event('tool_summary')), resultDigest(body)];
    const claimed = body.startsWith('{') && body.endsWith('}') && body.includes('"last_message"');
    if (!claimed) { if (!body.includes(SAID)) for (const text of shown) expect(text).not.toContain(SAID); if (body === '{' || body === 'not json') hit.broken++; return; }
    hit.said++;
    for (const text of shown) expect(text).not.toContain('last_message');
    expect(task.worker_claim).toEqual({ text: `${SAID} 被拒了`, note: '工人自述，未核实' });
    expect((JSON.parse(labelWorkerResult(body)) as { worker_claim: unknown }).worker_claim).toEqual(task.worker_claim);
    for (const text of shown) { expect(text).toContain(SAID); expect(text).toContain('未核实'); }
  }), { runs: 120 });
  expect(hit.said).toBeGreaterThan(20);
  expect(hit.broken).toBeGreaterThan(3);
});

const reason = (d: Draw, depth = 0): string => d.list((x) => depth < 2 && x.int(0, 3) === 0 ? `（${reason(x, depth + 1)}）` : x.pick(['超时', '仓库', '没依赖', ' ', '，', depth ? '全量' : '未跑测试']), 1, 4).join('');
test('「未跑测试」外壳套几层都收成一层，原因和前后文原样，再收一次不变', async () => {
  let nested = 0; let brackets = 0;
  await forAll((d) => ({ why: reason(d), layers: d.int(1, 5), head: d.pick(['', '完成了；', '（注）']), tail: d.pick(['', '；改了旧测试', '（注）']) }), ({ why, layers, head, tail }) => {
    // 原因里自己又套了一层外壳的不算原因。
    if (why.includes('未跑测试（')) return;
    const wrap = (n: number) => `${'未跑测试（'.repeat(n)}${why}${'）'.repeat(n)}`;
    const once = normalizeTestsNotRunText(head + wrap(layers) + tail);
    expect(once).toBe(head + (why === '仓库未配置' ? TESTS_NOT_RUN_TEXT : wrap(1)) + tail);
    expect(normalizeTestsNotRunText(once)).toBe(once);
    if (layers > 1) nested++; if (why.includes('（')) brackets++;
  }, { runs: 300 });
  expect(nested).toBeGreaterThan(150);
  expect(brackets).toBeGreaterThan(40);
});
