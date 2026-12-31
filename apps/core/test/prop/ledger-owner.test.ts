import { expect, test } from 'vitest';
import { acceptTicket, awaitingTickets, canAcceptTicket, resultRefusal } from '../../src/ledger/accept.ts';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { addApproval, completionCard } from '../../src/ledger/inbox.ts';
import { stuckCard } from '../../src/ledger/inbox-actions.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { grantDetail, liveGrants } from '../../src/ledger/task-grants.ts';
import { TaskPanel } from '../../src/ledger/task-panel.ts';
import { quotaStopped, switchWorker } from '../../src/ledger/worker-quota.ts';
import { resumeDueQuota } from '../../src/workers/quota-resume.ts';
import { WorkerQuotaError } from '../../src/workers/quota.ts';
import { Watchdog } from '../../src/watchdog/watchdog.ts';
import { watchdogSchema } from '../../src/config.ts';
import { present, waitFor } from '../helpers.ts';
import { rig } from './ledger-rig.ts';
import { everyOne, explore, product } from './kit.ts';

const raw = (r: ReturnType<typeof rig>, id: string, status: string, outcome: string | null, discarded: string | null = null) =>
  r.f.ledger.db.prepare('UPDATE tickets SET status=?,outcome=?,branch_discarded_at=?,accepted_at=NULL WHERE id=?').run(status, outcome, discarded, id);

test('看板和聊天对同一张票给出同样的可否', () => {
  const r = rig();
  const card = present(r.f.latest()).id;
  const domain = [...product(['open', 'running', 'waiting_user', 'ended'], [null, 'done', 'end', 'failed', 'cancelled'], [null, 'x'], [false, true])];
  const differ: string[] = [];
  const n = everyOne(domain, ([status, outcome, discarded, doubt]) => {
    raw(r, r.id, status, outcome, discarded);
    r.f.ledger.db.exec('DELETE FROM inbox_items');
    if (doubt) completionCard(r.f.ledger, r.id, card, {});
    const board = canAcceptTicket(r.f.ledger, r.ticket()); const chat = resultRefusal(r.f.ledger, r.ticket()) === undefined;
    if (board !== chat) differ.push(`${status}/${outcome}/${discarded ?? '-'}/${doubt}`);
  });
  expect(n).toBe(80);
  expect(differ).toEqual([]);
});

test('验收下游票不会把失败的上游票标成已验收', () => {
  const r = rig();
  const b = r.f.tickets.dispatch('b', { title: 'B', goal: 'g', repo: r.f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [], inputs: [{ ticket_id: r.id, title: 'task' }] });
  raw(r, r.id, 'ended', 'failed'); raw(r, b.id, 'ended', 'done');
  expect(acceptTicket(r.f.ledger, b.id, 's', new Date().toISOString())).toBe(true);
  expect({ outcome: r.ticket().outcome, accepted: r.ticket().accepted_at !== null }).toEqual({ outcome: 'failed', accepted: false });
});

test('只批一次的授权只被一轮工人用到', async () => {
  const r = rig();
  await r.startWorker();
  const x = r.f.latest().id;
  const approval = addApproval(r.f.ledger, r.id, 'task_grant', grantDetail(x, { grant: { can: 'read', path: `${r.f.d}/note.txt` }, scope: 'once', why: '要看' }));
  expect(decideApproval(r.f.ledger, approval, 'approve', 'sess').ok).toBe(true);
  const seenByX = liveGrants(r.f.ledger, r.id, x).length;
  await r.f.execute('send_steer');
  await r.f.execute('resume');
  const y = r.f.latest().id;
  expect(y).not.toBe(x);
  expect([seenByX, liveGrants(r.f.ledger, r.id, y).length]).not.toEqual([1, 1]);
});

test('票还停在核实没过的那一轮时，卡不会消失', async () => {
  const r = rig();
  const a = r.f.latest().id;
  for (const to of ['starting', 'running', 'completed'] as const) r.f.tickets.transition(a, to);
  r.f.tickets.setState(r.id, 'running', null); r.f.tickets.setState(r.id, 'waiting_user', null);
  completionCard(r.f.ledger, r.id, a, {});
  expect(stuckCard(r.f.ledger, r.id)).not.toBeNull();
  await r.steer('再试试');
  await r.f.execute('send_steer');
  expect({ ticket: r.ticket().status, round: r.f.latest().id, card: stuckCard(r.f.ledger, r.id) !== null }).toEqual({ ticket: 'waiting_user', round: a, card: true });
});

test('额度卡开着时票一定还停在额度上', async () => {
  const r = rig();
  await r.startWorker();
  r.rounds[0]?.fail(new WorkerQuotaError({ message: '额度用完了', resets_at: null } as never));
  await waitFor(() => r.ticket().status === 'waiting_user');
  const open = () => r.rows("SELECT id FROM inbox_items WHERE id LIKE 'worker-quota:%' AND status='open'").length;
  expect([open(), quotaStopped(r.f.ledger, r.ticket()) !== undefined]).toEqual([1, true]);
  await r.steer('先做别的部分');
  await r.f.execute('send_steer');
  await r.f.execute('resume');
  await waitFor(() => r.f.latest().status === 'running');
  expect(quotaStopped(r.f.ledger, r.ticket())).toBeUndefined();
  expect(open()).toBe(0);
});

test('超预算停下的票，主人能在原票里决定继续', async () => {
  const r = rig();
  await r.startWorker();
  r.rounds[0]?.input.onEvent('usage', { tokens: 100 });
  new Watchdog({ ledger: r.f.ledger, config: watchdogSchema.parse({ budget: { tokens: 1 } }), log: () => {}, settling: (id) => r.f.runner.settling(id) }).runOnce();
  expect(r.f.latest().status).toBe('stop_requested');
  await r.f.execute('send_cancel');
  await r.settled('stopped');
  let steered = '';
  try { requestSteer(r.f.ledger, { ticketId: r.id, source: 'router', text: '继续', op: 'go', reopen: true }); } catch (error) { steered = (error as Error).message; }
  expect({ ticket: r.ticket().status, steered }).toEqual({ ticket: 'waiting_user', steered: '' });
});

test('超预算停稳后卡还开着；点继续卡收掉，再用掉一份预算才又停', async () => {
  const r = rig();
  await r.startWorker();
  const scan = () => { new Watchdog({ ledger: r.f.ledger, config: watchdogSchema.parse({ budget: { tokens: 50 } }), log: () => {}, settling: (id) => r.f.runner.settling(id) }).runOnce(); };
  const cards = () => r.rows("SELECT id FROM inbox_items WHERE json_extract(body,'$.rule')='budget' AND status='open'").length;
  r.rounds[0]?.input.onEvent('usage', { tokens: 1000 });
  scan();
  await r.f.execute('send_cancel'); await r.settled('stopped');
  expect([r.ticket().status, cards()]).toEqual(['waiting_user', 1]);
  expect(r.f.tickets.resume(r.id)).toBe(true);
  expect(cards()).toBe(0);
  await r.f.execute('resume'); await waitFor(() => r.f.latest().status === 'running');
  r.rounds[1]?.input.onEvent('usage', { tokens: 50 });
  scan();
  expect([r.f.latest().status, cards()]).toEqual(['running', 0]);
  r.rounds[1]?.input.onEvent('usage', { tokens: 1 });
  scan();
  expect([r.f.latest().status, cards()]).toEqual(['stop_requested', 1]);
});

test('收起的工人票又跑起来时回到主列表', async () => {
  const r = rig();
  raw(r, r.id, 'ended', 'done');
  const panel = new TaskPanel(r.f.ledger, () => [{ kind: 'task', id: r.id, scope: 'main' }]);
  const now = Date.now();
  panel.drop({ kind: 'task', id: r.id }, panel.snapshot().rev, now);
  panel.commitDue(now + 8000);
  expect(panel.snapshot().items[0]?.dismissed_at).not.toBeNull();
  requestSteer(r.f.ledger, { ticketId: r.id, source: 'router', text: '接着做', op: 'reopen', reopen: true });
  expect(r.ticket().status).toBe('open');
  expect(panel.snapshot().items[0]?.dismissed_at).toBeNull();
});

test('结束的票换汇报模式不改结束时刻，翻页不重复', async () => {
  const r = rig();
  const ids = [r.id, ...['b', 'c'].map((op) => r.f.tickets.dispatch(op, { title: op, goal: 'g', repo: r.f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] }).id)];
  ids.forEach((id, i) => { r.f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done',updated_at=? WHERE id=?").run(`2026-01-0${3 - i}T00:00:00.000Z`, id); });
  await r.f.auth();
  const first = r.f.tickets.page({ limit: 1 });
  const cursor = present(first.next_before);
  expect(cursor).toBe(r.id);
  const response = await r.f.req(`/api/tasks/${cursor}/report-mode`, { report_mode: 'mute' });
  expect(response.status).toBe(200);
  const second = r.f.tickets.page({ before: cursor, limit: 3 }).tasks.map((t) => t.id);
  expect({ updated: r.ticket().updated_at, repeated: second.includes(cursor) }).toEqual({ updated: '2026-01-03T00:00:00.000Z', repeated: false });
});

test('结束了的票：做成且分支还在的两个入口都收，其余都不收', () => {
  const r = rig();
  const n = everyOne(product(['done', 'end', 'failed', 'cancelled'], [null, 'x']), ([outcome, discarded]) => {
    raw(r, r.id, 'ended', outcome, discarded);
    const want = (outcome === 'done' || outcome === 'end') && discarded === null;
    expect([canAcceptTicket(r.f.ledger, r.ticket()), resultRefusal(r.f.ledger, r.ticket()) === undefined]).toEqual([want, want]);
  });
  expect(n).toBe(8);
});

test('验收链尾：直接用到的做成的一并收下，没做成的不收；做成的前几单不会既没收下又不在等验收里', () => {
  const r = rig(); const db = r.f.ledger.db;
  const dispatch = (op: string, input: string) => r.f.tickets.dispatch(op, { title: op, goal: 'g', repo: r.f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [], inputs: [{ ticket_id: input, title: 't' }] }).id;
  const b = dispatch('b', r.id); const c = dispatch('c', b);
  const states = [['done', null], ['end', null], ['failed', null], ['cancelled', null], ['done', 'x']] as const;
  const good = ([outcome, discarded]: (typeof states)[number]) => (outcome === 'done' || outcome === 'end') && discarded === null;
  const n = everyOne(product(states, states), ([first, middle]) => {
    db.exec('SAVEPOINT one');
    raw(r, r.id, 'ended', first[0], first[1]); raw(r, b, 'ended', middle[0], middle[1]); raw(r, c, 'ended', 'done');
    expect(acceptTicket(r.f.ledger, c, 's', 'at')).toBe(true);
    const accepted = (id: string) => r.f.tickets.get(id)?.accepted_at !== null;
    expect(accepted(b)).toBe(good(middle));
    expect(accepted(r.id)).toBe(good(middle) && good(first));
    if (good(first)) expect(accepted(r.id) || awaitingTickets(r.f.ledger).some((t) => t.id === r.id)).toBe(true);
    db.exec('ROLLBACK TO one'); db.exec('RELEASE one');
  });
  expect(n).toBe(25);
});

test('额度停下后主人怎么操作，额度卡都是开着当且仅当票还停在额度上', async () => {
  const r = rig();
  await r.startWorker();
  r.rounds[0]?.fail(new WorkerQuotaError({ message: '额度用完了', resets_at: null } as never));
  await waitFor(() => r.ticket().status === 'waiting_user');
  let n = 0;
  const found = explore(r.f.ledger.db, {
    depth: 3,
    ops: {
      补话: () => { requestSteer(r.f.ledger, { ticketId: r.id, source: 'router', text: '先做别的', op: `q${n++}` }); },
      继续: () => { if (!r.f.tickets.resume(r.id)) throw new Error('不让'); },
      换人: () => { const a = quotaStopped(r.f.ledger, r.ticket()); if (!a) throw new Error('不让'); switchWorker(r.f.ledger, r.ticket(), a, 'fake'); },
      停止: () => { r.f.tickets.cancel(`stop${n++}`, r.id); },
      到点: () => { if (!resumeDueQuota(r.f.ledger, new Date(Date.now() + 24 * 3_600_000), r.f.workers.workers).length) throw new Error('不让'); },
    },
    key: () => JSON.stringify([r.ticket().status, r.f.latest().status, r.rows("SELECT status FROM inbox_items WHERE id LIKE 'worker-quota:%'"), r.rows('SELECT status FROM steers')]),
    invariant: () => expect(r.rows("SELECT id FROM inbox_items WHERE id LIKE 'worker-quota:%' AND status='open'").length).toBe(quotaStopped(r.f.ledger, r.ticket()) && !r.rows("SELECT 1 FROM steers WHERE status='recorded'").length ? 1 : 0),
  });
  expect(found.states).toBeGreaterThan(4);
});
