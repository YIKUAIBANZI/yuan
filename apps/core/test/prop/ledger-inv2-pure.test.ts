import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, test } from 'vitest';
import type { PanelRef, TicketOutcome, TicketStatus } from '@yuan/shared';
import { Ledger } from '../../src/ledger/db.ts';
import { ticketTransition } from '../../src/ledger/tickets.ts';
import { labelWorkerResult, normalizeTestsNotRunText } from '../../src/ledger/worker-results.ts';
import { TaskPanel } from '../../src/ledger/task-panel.ts';
import { pruneLedger } from '../../src/ledger/retention.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { stageDelegation } from '../../src/ledger/delegations.ts';
import { recordReport } from '../../src/ledger/reports.ts';
import { bare } from './ledger-inv2-rig.ts';
import { everyOne, forAll, product } from './kit.ts';

const w = bare();
afterAll(() => w.close());
const here = dirname(fileURLToPath(import.meta.url));

test('票状态转移只放行表里的边，结束后重开要主人点名且做成过', () => {
  const states: TicketStatus[] = ['open', 'running', 'waiting_user', 'ended'];
  const outcomes: TicketOutcome[] = ['done', 'failed', 'cancelled', 'end'];
  const reopen = [undefined, ...[...product([true, false], [true, false], outcomes)].map(([banz, withinMandate, outcome]) => ({ banz, withinMandate, outcome }))];
  const allowed = new Set(['open>running', 'open>waiting_user', 'open>ended', 'running>waiting_user', 'running>ended', 'waiting_user>running', 'waiting_user>ended']);
  let passed = 0;
  const n = everyOne(product(states, states, reopen), ([from, to, r]) => {
    const want = allowed.has(`${from}>${to}`) || (from === 'ended' && to === 'open' && !!r && r.banz && r.withinMandate && r.outcome === 'done');
    let got = true;
    try { ticketTransition(from, to, r); } catch { got = false; }
    expect(got).toBe(want);
    if (got) passed++;
  });
  expect({ n, passed }).toEqual({ n: 272, passed: 7 * 17 + 1 });
});

test('迁移编号从一连续不重复，新账本版本号等于最大编号', () => {
  const files = readdirSync(join(here, '../../migrations')).filter((f) => f.endsWith('.sql'));
  const numbers = files.map((f) => Number.parseInt(f, 10)).sort((a, b) => a - b);
  expect(numbers.length).toBeGreaterThan(70);
  expect(numbers).toEqual(numbers.map((_, i) => i + 1));
  expect(w.ledger.db.pragma('user_version', { simple: true })).toBe(numbers.length);
});

test('编号重复的第二个迁移文件不执行也不报错', async () => {
  // 在临时目录里摆一套自己的迁移，跑的是原样拷过去的账本代码。
  const root = mkdtempSync(join(here, '.tmp-mig-'));
  try {
    for (const dir of ['src/ledger', 'migrations', 'data']) mkdirSync(join(root, dir), { recursive: true });
    for (const f of ['db.ts', 'ids.ts']) copyFileSync(join(here, '../../src/ledger', f), join(root, 'src/ledger', f));
    writeFileSync(join(root, 'migrations/0001_a.sql'), 'CREATE TABLE a(x);');
    writeFileSync(join(root, 'migrations/0001_b.sql'), 'CREATE TABLE b(x);');
    const copy = await import(join(root, 'src/ledger/db.ts')) as { Ledger: typeof Ledger };
    const ledger = new copy.Ledger(join(root, 'data'));
    expect(ledger.db.prepare("SELECT name FROM sqlite_master WHERE name IN ('a','b')").pluck().all()).toEqual(['a']);
    ledger.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('旧措辞归一化做两遍和做一遍结果相同', async () => {
  const bits = ['未跑测试（', '）', '（', '仓库未配置', '未跑测试（仓库未配置）', '仓库豁免：', 'x', '未跑', '测试（'] as const;
  let changed = 0;
  await forAll((d) => d.text(bits, 14), (text) => {
    const once = normalizeTestsNotRunText(text);
    expect(normalizeTestsNotRunText(once)).toBe(once);
    if (once !== text) changed++;
  }, { runs: 20_000 });
  expect(changed).toBeGreaterThan(2000);
});

test('给工人结果贴标签只挪走最终消息，其余事实原样，做两遍不变', async () => {
  let moved = 0;
  await forAll((d) => {
    const value = () => d.pick<unknown>([1, null, true, 'x', ['a'], { verdict: 'fail' }, '未跑测试（未跑测试（仓库未配置））']);
    const facts = Object.fromEntries(d.list((x) => [x.pick(['verdict', 'result', 'outcome', 'verification', 'checks', 'ticket_id']), value()], 0, 5)) as Record<string, unknown>;
    if (d.bool()) facts.last_message = d.text(['好', '"', '\n', '}'], 5);
    if (d.bool()) facts.tests_not_run = d.text(['未跑测试（', '）', '仓库未配置', 'x'], 6);
    return facts;
  }, (facts) => {
    const once = labelWorkerResult(JSON.stringify(facts));
    expect(labelWorkerResult(once)).toBe(once);
    const without = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([k]) => !['last_message', 'tests_not_run', 'worker_claim'].includes(k)));
    expect(without(JSON.parse(once) as Record<string, unknown>)).toEqual(without(facts));
    if (typeof facts.last_message === 'string') moved++;
  }, { runs: 1000 });
  expect(moved).toBeGreaterThan(300);
});

test('面板移除在到期时刻上二选一：之前只能撤销，之后只能生效', async () => {
  const ids = [w.plain().id, w.plain().id, w.plain().id];
  const panel = new TaskPanel(w.ledger, () => ids.map((id) => ({ kind: 'task', id }) as never));
  const hit = { undo: 0, late: 0, commit: 0, resumed: 0 };
  await forAll((d) => ({
    ended: ids.map(() => d.int(0, 3) > 0),
    steps: d.list((x) => ({ op: x.pick(['drop', 'undo', 'commit', 'reopen']), i: x.int(0, 2), dt: x.pick([0, 1, 3999, 7999, 8000, 8001]) }), 2, 14),
  }), ({ ended, steps }) => w.scratch(() => {
    ids.forEach((id, i) => w.run('UPDATE tickets SET status=? WHERE id=?', ended[i] ? 'ended' : 'running', id));
    let now = 1000;
    const model = new Map<string, { due: number; state: string; id: string }>();
    for (const s of steps) {
      now += s.dt;
      const id = ids[s.i] as string; const ref: PanelRef = { kind: 'task', id };
      if (s.op === 'reopen') w.run("UPDATE tickets SET status='running' WHERE id=?", id);
      if (s.op === 'drop') {
        const active = w.tickets.get(id)?.status !== 'ended';
        if (active || [...model.values()].some((m) => m.id === id && m.state === 'pending')) continue;
        const snap = panel.drop(ref, panel.snapshot().rev, now);
        model.set(snap.drops.find((x) => x.id === id)?.op as string, { due: now + 8000, state: 'pending', id });
      }
      const op = [...model.keys()].at(-1 - s.i);
      if (s.op === 'undo' && op) {
        const m = model.get(op) as { due: number; state: string };
        let ok = true;
        try { panel.undo(op, now); } catch { ok = false; }
        expect(ok).toBe(m.state === 'pending' && now < m.due);
        if (ok) { m.state = 'undone'; hit.undo++; } else if (m.state === 'pending') hit.late++;
      }
      if (s.op === 'commit') {
        panel.commitDue(now);
        for (const m of model.values()) if (m.state === 'pending' && now >= m.due) {
          const active = w.tickets.get(m.id)?.status !== 'ended';
          m.state = active ? 'undone' : 'committed';
          hit[active ? 'resumed' : 'commit']++;
        }
      }
      const real = new Map(w.all<{ id: string; state: string }>('SELECT id,state FROM task_panel_drop_ops').map((r) => [r.id, r.state]));
      expect(real).toEqual(new Map([...model].map(([k, m]) => [k, m.state])));
    }
  }), { runs: 400 });
  for (const n of Object.values(hit)) expect(n).toBeGreaterThan(5);
});

test('整库压实前后，按行号读出的先后和行号本身都不变', async () => {
  const v = bare();
  try {
    v.ledger.db.pragma('foreign_keys=OFF');
    const insert: Record<string, (id: string) => void> = {
      tickets: (id) => v.run("INSERT INTO tickets(id,title,goal,status,mandate,origin_thread_id,created_at,updated_at) VALUES(?,?,'g','open','{}','thr','t','t')", id, 'x'.repeat(id.length * 40)),
      assignments: (id) => v.run("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,'t','s','w','mac','queued')", id),
      steers: (id) => v.run("INSERT INTO steers(id,ticket_id,source,text,status,created_at,op_id) VALUES(?,'t','card','x','recorded','t',?)", id, id),
      effects: (id) => v.run("INSERT INTO effects(id,op_id,kind,payload,status,created_at) VALUES(?,?,'notify','{}','pending','t')", id, id),
    };
    let gaps = 0; let n = 0;
    await forAll((d) => d.list((x) => ({ table: x.pick(Object.keys(insert)), drop: x.int(0, 2) === 0, at: x.int(0, 50) }), 5, 40), (steps) => {
      for (const table of Object.keys(insert)) v.run(`DELETE FROM ${table}`);
      for (const s of steps) {
        const ids = v.ledger.db.prepare(`SELECT id FROM ${s.table} ORDER BY rowid`).pluck().all() as string[];
        if (s.drop && ids.length) { v.run(`DELETE FROM ${s.table} WHERE id=?`, ids[s.at % ids.length]); gaps++; }
        // 主键故意倒着编：按主键重排的话次序一定变。
        else insert[s.table]?.(`id${1_000_000 - n++}`);
      }
      const read = () => Object.keys(insert).map((t) => v.all(`SELECT rowid AS r,id FROM ${t} ORDER BY rowid`));
      const before = read();
      v.ledger.db.exec('VACUUM');
      expect(read()).toEqual(before);
    }, { runs: 30 });
    expect(gaps).toBeGreaterThan(50);
  } finally { v.close(); }
});

test('同一个操作号重放，不多出任何一行，拿回原来那条', async () => {
  const tables = ['tickets', 'sessions', 'assignments', 'effects', 'steers', 'delegations', 'report_facts', 'threads', 'subscriptions', 'inbox_items'];
  const counts = () => tables.map((t) => w.ledger.db.prepare(`SELECT COUNT(*) FROM ${t}`).pluck().get());
  const base = w.plain();
  const round = (w.tickets.latest(base.id) as { id: string }).id;
  let replays = 0;
  await forAll((d) => ({ entry: d.pick(['dispatch', 'steer', 'delegate', 'report']), op: `op${d.int(0, 9)}`, times: d.int(2, 3), text: d.text(['改', '一下', ' '], 4), source: d.pick(['card', 'router'] as const) }), (c) => w.scratch(() => {
    const call = (): unknown => {
      if (c.entry === 'dispatch') return w.tickets.dispatch(c.op, { title: c.text, goal: 'g', repo: null, taskDir: w.dir, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' }).id;
      if (c.entry === 'steer') return requestSteer(w.ledger, { ticketId: base.id, source: c.source, text: c.text, op: c.op }).id;
      if (c.entry === 'delegate') return stageDelegation(w.ledger, base.id, round, c.text);
      return recordReport(w.ledger, c.op, base.id, 'blocked');
    };
    const first = call(); const after = counts();
    for (let i = 1; i < c.times; i++) { expect(call()).toEqual(first); replays++; }
    expect(counts()).toEqual(after);
  }), { runs: 150 });
  expect(replays).toBeGreaterThan(150);
});

test('清理过期记录后，最大事件号、每轮末事件号和任务卡步数不变', async () => {
  const ids = [w.plain().id, w.plain().id];
  let removed = 0;
  await forAll((d) => ({ ended: [d.int(0, 3) > 0, d.bool()], events: d.list((x) => ({ t: x.int(0, 1), round: x.int(0, 1), kind: x.pick(['thought', 'thought', 'thought', 'message_chunk', 'tool_call', 'usage']), old: x.int(0, 4) > 0 }), 0, 25) }), ({ ended, events }) => w.scratch(() => {
    const rounds = ids.map((id, i) => {
      const first = w.tickets.latest(id) as { id: string; session_id: string };
      w.run("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,'fake','mac','queued')", `second${i}`, id, first.session_id);
      w.run('UPDATE tickets SET status=? WHERE id=?', ended[i] ? 'ended' : 'running', id);
      return [first.id, `second${i}`];
    });
    for (const e of events) {
      const row = w.tickets.event((rounds[e.t] as string[])[e.round] as string, e.kind, { text: 'x' });
      if (e.old) w.run("UPDATE worker_events SET at='2025-01-01T00:00:00.000Z' WHERE id=?", row.id);
    }
    const facts = () => ({ max: w.tickets.workerEventCursor(), last: w.all('SELECT id,last_event_seq FROM assignments ORDER BY id'), real: w.all('SELECT a.id,(SELECT MAX(id) FROM worker_events WHERE assignment_id=a.id) AS last_event_seq FROM assignments a ORDER BY a.id'), steps: ids.map((id) => w.tickets.view(id)?.event_entry_count) });
    const before = facts();
    removed += pruneLedger(w.ledger, new Date('2026-06-01T00:00:00Z')).worker_events ?? 0;
    const after = facts();
    expect(after).toEqual(before);
    expect(after.last).toEqual(after.real);
  }), { runs: 100 });
  expect(removed).toBeGreaterThan(40);
});
