import { afterAll, expect, test } from 'vitest';
import { acceptFromChat, canAcceptTicket } from '../../src/ledger/accept.ts';
import { bare } from './ledger-inv2-rig.ts';
import { everyOne, product } from './kit.ts';

const b = bare();
afterAll(() => { b.close(); });
const t = b.plain('甲');
const asg = b.tickets.latest(t.id) as { id: string };
const AT = '2026-12-01T00:00:00.000Z';
// 上万个状态，语句只编译一次。
const stmts = new Map<string, { run(...args: unknown[]): unknown }>();
const run = (sql: string, ...args: unknown[]) => { let st = stmts.get(sql); if (!st) stmts.set(sql, st = b.ledger.db.prepare(sql)); st.run(...args); };

const APPROVAL = ['none', 'pending', 'exec-pending', 'exec-inflight', 'exec-done', 'exec-failed'] as const;
const QUESTION = ['none', 'delegating', 'asked', 'answered-closed'] as const;
const STEER = ['none', 'recorded', 'cancelling', 'delivered'] as const;
const STATE = ['open', 'running', 'waiting_user', 'ended'] as const;
const ROUND = ['queued', 'running', 'completed', 'stopped', 'paused', 'failed'] as const;
const STOP = ['none', 'end_turn', 'refusal'] as const;

test('能收下当且仅当已结束，或交了活又没有任何事还在等；看板和聊天结论一致', () => {
  let yes = 0; let no = 0; let board = 0; let n = 0; const blockedBy = new Set<string>();
  // 停着等人的那一格全组合；别的状态与等待项无关，抽稀查。
  function* domain() {
    yield* product(['waiting_user'] as const, ROUND, STOP, APPROVAL, QUESTION, STEER, [false, true], [false, true]);
    yield* product(STATE.filter((s) => s !== 'waiting_user'), ROUND, STOP, ['none', 'pending'] as const, ['none', 'asked'] as const, ['none', 'recorded'] as const, [false], [false, true]);
  }
  const total = everyOne(domain(), ([state, round, stop, approval, question, steer, quota, doubt]) => b.scratch(() => {
    run('UPDATE tickets SET status=? WHERE id=?', state, t.id);
    run('UPDATE assignments SET status=?,cancel_kind=? WHERE id=?', round === 'paused' ? 'stopped' : round, round === 'paused' ? 'pause' : null, asg.id);
    if (stop !== 'none') run("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,'stop',?,?)", asg.id, JSON.stringify({ status: 'completed', reason: stop }), AT);
    if (quota) run("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,'worker_quota',?,?)", asg.id, JSON.stringify({ message: '额度用完' }), AT);
    if (approval !== 'none') run("INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES('ap',?,'worker_permission','{\"action\":\"push\"}',?)", t.id, approval === 'pending' ? 'pending' : 'approved');
    if (approval.startsWith('exec-')) run("INSERT INTO effects(id,op_id,kind,payload,status,next_at,created_at) VALUES('ef','approval-exec:ap','execute_approval','{}',?,?,?)", approval.slice(5), AT, AT);
    if (question !== 'none') run("INSERT INTO delegations(id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES('d','q',?,?,'?',?,?)", t.id, asg.id, question === 'delegating' ? 'pending' : 'escalated', AT);
    if (question === 'asked' || question === 'answered-closed') run("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES('question:d','question','d','{}',?,?)", question === 'asked' ? 'open' : 'resolved', AT);
    if (steer !== 'none') run("INSERT INTO steers(id,ticket_id,source,text,status,assignment_id,created_at,op_id) VALUES('s',?,'card','x',?,?,?,'s')", t.id, steer, asg.id, AT);
    if (doubt) run("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,?,'open',?)", `completion:${asg.id}`, t.id, JSON.stringify({ type: 'completion_failed', assignment_id: asg.id }), AT);

    const waiting = [
      approval === 'pending' && '审批', (approval === 'exec-pending' || approval === 'exec-inflight') && '执行中', round === 'paused' && '暂停', quota && '额度',
      (question === 'delegating' || question === 'asked') && '提问', (steer === 'recorded' || steer === 'cancelling') && '补充',
    ].filter((x): x is string => !!x);
    const handedIn = doubt || (round === 'completed' && stop === 'end_turn');
    const want = state === 'ended' || (state === 'waiting_user' && waiting.length === 0 && handedIn);
    const ticket = b.tickets.get(t.id) as NonNullable<ReturnType<typeof b.tickets.get>>;
    expect(canAcceptTicket(b.ledger, ticket)).toBe(want);
    if (want) yes++; else no++;
    if (state === 'waiting_user' && handedIn && waiting.length === 1) blockedBy.add(waiting[0] as string);
    // 整张看板视图贵，隔几个对一次。
    if (state === 'waiting_user' && (n++ % (want ? 5 : 41) === 0)) {
      board++;
      expect(b.tickets.view(t.id)?.can_accept).toBe(want);
      expect(acceptFromChat(b.ledger, { ticketId: t.id, turnId: 'turn', asked: '收下' }).ok).toBe(want);
    }
  }));
  expect(total).toBe(6 * 3 * 6 * 4 * 4 * 2 * 2 + 3 * 6 * 3 * 2 * 2 * 2 * 2);
  expect(yes).toBeGreaterThan(400);
  expect(no).toBeGreaterThan(2000);
  expect(board).toBeGreaterThan(150);
  expect([...blockedBy].sort()).toEqual(['审批', '执行中', '提问', '暂停', '补充', '额度'].sort());
});
