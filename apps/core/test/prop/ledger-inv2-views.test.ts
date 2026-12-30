import { afterAll, expect, test, vi } from 'vitest';
import { planHeld, Tickets } from '../../src/ledger/tickets.ts';
import { bare } from './ledger-inv2-rig.ts';
import { forAll, type Draw } from './kit.ts';

const w = bare();
const ids = [0, 1, 2, 3].map((i) => w.plain(`t${i}`).id);
afterAll(() => w.close());
const at = '2026-01-01T00:00:00.000Z';

type Step = { plan: number; key: string; ticket: number | null; redo: number | null; old: number[]; after: string[] };
const KEYS = ['a', 'b', 'c'];
function insertPlans(statuses: string[], steps: Step[]) {
  statuses.forEach((status, i) => w.run("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES(?,'p','thr-main','turn','[]',?,1,?,?)", `plan${i}`, status, at, at));
  const seen = new Set<string>();
  let n = 0;
  for (const s of steps) {
    const plan = s.plan % statuses.length;
    if (seen.has(`${plan}${s.key}`)) continue;
    seen.add(`${plan}${s.key}`);
    w.run("INSERT INTO plan_steps(id,plan_id,key,position,title,expect,spec,after,status,ticket_id,redo_of,note,updated_at,old_tickets) VALUES(?,?,?,?,'s','e','{}',?,'passed',?,?,NULL,?,?)",
      `st${n}`, `plan${plan}`, s.key, n++, JSON.stringify(s.after), s.ticket === null ? null : ids[s.ticket], s.redo === null ? null : ids[s.redo], at, JSON.stringify(s.old.map((o) => ids[o])));
  }
}
const step = (d: Draw): Step => ({ plan: d.int(0, 1), key: d.pick(KEYS), ticket: d.bool() ? d.int(0, 3) : null, redo: d.int(0, 3) === 0 ? d.int(0, 3) : null, old: d.list((x) => x.int(0, 3), 0, 2), after: d.list((x) => x.pick(KEYS), 0, 2) });
const plans = (d: Draw) => ({ statuses: d.list((x) => x.pick(['active', 'done', 'stopped']), 1, 2), steps: d.list(step, 1, 5) });
/** 一张票落在几个清单步骤里。 */
const stepsOf = (id: string) => w.all('SELECT 1 FROM plan_steps WHERE ticket_id=? OR redo_of=? OR EXISTS (SELECT 1 FROM json_each(old_tickets) o WHERE o.value=?)', id, id, id).length;

function sameHeld(ok: (n: number) => boolean, count: { n: number }) {
  const list = new Map(w.tickets.list().map((v) => [v.id, v]));
  for (const id of ids) {
    const n = stepsOf(id);
    if (n === 0 || !ok(n)) continue;
    count.n++;
    const view = w.tickets.view(id);
    expect({ list: list.get(id)?.plan?.held, held: planHeld(w.ledger, id) }).toEqual({ list: view?.plan?.held, held: view?.plan?.held });
  }
}

test('一张票只在一个清单步骤里时，三处判出的等不等验收相同', async () => {
  const count = { n: 0 };
  await forAll(plans, ({ statuses, steps }) => w.scratch(() => { insertPlans(statuses, steps); sameHeld((n) => n === 1, count); }), { runs: 120 });
  expect(count.n).toBeGreaterThan(80);
});

test('一张票同时在两个清单步骤里时，单张查和批量查判出的等不等验收相同', async () => {
  const count = { n: 0 };
  await forAll(plans, ({ statuses, steps }) => w.scratch(() => { insertPlans(statuses, steps); sameHeld((n) => n > 1, count); }), { runs: 250 });
  expect(count.n).toBeGreaterThan(150);
});

test('批量视图除版本号外和单张视图相同', async () => {
  // 「最后动静」取的是现在，两次取视图之间时间要停住。
  vi.useFakeTimers({ toFake: ['Date'] });
  let compared = 0; const hit = { used: 0, taken: 0, plan: 0, pause: 0 };
  const world = (d: Draw) => ({
    tickets: ids.map(() => ({
      status: d.pick(['open', 'running', 'waiting_user', 'ended', 'ended']), outcome: d.pick([null, 'done', 'done', 'failed', 'cancelled', 'end']),
      accepted: d.int(0, 3) === 0, discarded: d.int(0, 5) === 0, repo: d.bool() ? '/nowhere' : null,
      input: d.bool() ? d.int(0, 3) : null, from: d.int(0, 2) === 0 ? d.int(0, 3) : null, fromWorker: d.bool(), for: d.int(0, 4) === 0 ? d.int(0, 3) : null,
      rounds: d.list((x) => ({ status: x.pick(['queued', 'running', 'completed', 'failed', 'stopped', 'stop_requested']), cancel: x.pick([null, 'pause', 'user']), worker: x.pick(['fake', 'other']), events: x.list((y) => y.pick(['tool_call', 'thought', 'message_chunk', 'plan', 'stop']), 0, 4) }), 0, 2),
    })),
    /** 每张票至多进一个步骤：跨步骤重复另有一条测试。 */
    steps: d.list((x) => ({ status: x.pick(['active', 'done']), ticket: x.int(0, 3), after: x.bool() }), 0, 3),
  });
  await forAll(world, (v) => w.scratch(() => {
    v.tickets.forEach((t, i) => {
      const id = ids[i] as string;
      const mandate = { repo: t.repo, ...(t.input !== null && t.input !== i && { inputs: [{ ticket_id: ids[t.input], title: 'x' }] }),
        ...(t.from !== null && t.from !== i && { continue_from: { ticket_id: ids[t.from], title: 'x', ...(t.fromWorker && { worker: 'fake', reason: 'r' }) } }), ...(t.for !== null && t.for !== i && { for_ticket: ids[t.for] }) };
      w.run('UPDATE tickets SET status=?,outcome=?,accepted_at=?,branch_discarded_at=?,mandate=? WHERE id=?', t.status, t.outcome, t.accepted ? at : null, t.discarded ? at : null, JSON.stringify(mandate), id);
      const first = w.tickets.latest(id);
      if (!first) return;
      t.rounds.forEach((r, n) => {
        const asg = n === 0 ? first.id : `asg-${i}-${n}`;
        if (n > 0) w.run("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,'mac','queued')", asg, id, first.session_id, r.worker);
        w.run('UPDATE assignments SET status=?,cancel_kind=?,worker=? WHERE id=?', r.status, r.cancel, r.worker, asg);
        for (const kind of r.events) w.tickets.event(asg, kind, { text: 'x', entries: [] });
      });
    });
    const used = new Set<number>();
    insertPlans(['done'], v.steps.flatMap((s, i) => used.has(s.ticket) ? [] : (used.add(s.ticket), [{ plan: 0, key: KEYS[i] as string, ticket: s.ticket, redo: null, old: [], after: s.after && i > 0 ? [KEYS[0] as string] : [] }])));
    const list = new Map(w.tickets.list().map((x) => [x.id, x]));
    for (const id of ids) {
      const one = w.tickets.view(id);
      expect({ ...list.get(id), rev: 0 }).toEqual({ ...one, rev: 0 });
      compared++;
      if (one?.used_by) hit.used++;
      if (one?.taken_over_by) hit.taken++;
      if (one?.plan) hit.plan++;
      if (one?.waiting_on === 'paused') hit.pause++;
    }
  }), { runs: 100 });
  expect(compared).toBe(400);
  for (const n of Object.values(hit)) expect(n).toBeGreaterThan(2);
  vi.useRealTimers();
});

test('进程不重启时，视图内容变了版本号一定变大，没变就不动', async () => {
  let changed = 0; let same = 0;
  await forAll((d) => d.list((x) => ({ ticket: x.int(0, 1), op: x.pick(['event', 'title', 'status', 'none']), v: x.int(0, 2) }), 1, 12), (ops) => w.scratch(() => {
    const prior = new Map<string, { rev: number; body: string }>();
    for (const o of ops) {
      const id = ids[o.ticket] as string;
      if (o.op === 'event') w.tickets.event((w.tickets.latest(id) as { id: string }).id, 'tool_call', { v: o.v });
      if (o.op === 'title') w.run('UPDATE tickets SET title=? WHERE id=?', `标题${o.v}`, id);
      if (o.op === 'status') w.run('UPDATE tickets SET status=? WHERE id=?', ['open', 'running', 'ended'][o.v], id);
      const view = w.tickets.view(id);
      const { rev, ...rest } = view as NonNullable<typeof view>;
      const body = JSON.stringify(rest); const before = prior.get(id);
      if (before && before.body !== body) { expect(rev).toBeGreaterThan(before.rev); changed++; }
      if (before && before.body === body) { expect(rev).toBe(before.rev); same++; }
      prior.set(id, { rev, body });
    }
  }), { runs: 80 });
  expect(Math.min(changed, same)).toBeGreaterThan(30);
});

test.fails('重启后系统时钟回拨过，新版本号仍不小于重启前给过的', async () => {
  const id = ids[0] as string;
  const before = w.tickets.view(id)?.rev as number;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(before - 60_000);
  try {
    vi.resetModules();
    const fresh = await import('../../src/ledger/tickets.ts') as { Tickets: typeof Tickets };
    w.run('UPDATE tickets SET title=? WHERE id=?', '重启后改的', id);
    expect(new fresh.Tickets(w.ledger).view(id)?.rev).toBeGreaterThan(before);
  } finally { clock.mockRestore(); }
});
