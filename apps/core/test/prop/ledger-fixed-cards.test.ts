import { afterAll, expect, test } from 'vitest';
import { BrainPermits } from '../../src/agent/brain/permits.ts';
import { decideApproval, undecidable } from '../../src/ledger/approval-decide.ts';
import { answerQuestion, delegationsFor, escalateDelegation, stageDelegation } from '../../src/ledger/delegations.ts';
import { addApproval, completionCard, listInbox } from '../../src/ledger/inbox.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { workerQuotaCard } from '../../src/ledger/worker-quota.ts';
import type { Approval, Delegation } from '@yuan/shared';
import { bare } from './ledger-inv2-rig.ts';
import { everyOne, forAll, product } from './kit.ts';

const b = bare();
afterAll(() => { b.close(); });
const AT = '2026-12-01T00:00:00.000Z';
const tasks = ['甲任务', '乙任务'].map((title) => b.plain(title));
const latest = (id: string) => (b.tickets.latest(id) as { id: string }).id;
const approval = (id: string) => b.all<Approval>('SELECT * FROM approvals WHERE id=?', id)[0] as Approval;
const finishRound = (id: string) => { b.run("UPDATE tickets SET status='waiting_user' WHERE id=?", id); b.run("UPDATE assignments SET status='completed' WHERE ticket_id=?", id); };

const CARDS = ['external_tool', 'external_tool_redo', 'task_grant', 'command', 'steer_action'] as const;
function hang(ticketId: string, kind: typeof CARDS[number]): string {
  const action = kind === 'task_grant' ? 'task_grant' : kind === 'steer_action' ? 'steer_action' : 'worker_permission';
  const detail = kind === 'task_grant' ? { grant: { can: 'tool', tool: 'x' }, text: 'x', scope: 'once' } : kind === 'command' ? { action: 'push' } : kind === 'steer_action' ? { categories: ['push'] } : { action: 'external_tool', tool: 'mail.send' };
  const id = addApproval(b.ledger, ticketId, action, detail);
  if (kind === 'external_tool_redo') {
    b.run("UPDATE approvals SET status='approved',exec_result=? WHERE id=?", JSON.stringify({ ok: true, redo: true }), id);
    b.run("UPDATE inbox_items SET status='resolved' WHERE ref_id=?", id);
  }
  return id;
}

test('任务怎么结束，结束后都没有还能批的卡，失效的卡都说得出原因', () => {
  let shown = 0; let gone = 0;
  const total = everyOne(product(['done', 'failed', 'cancel', 'takeover'] as const, CARDS, CARDS, ['running', 'waiting_user'] as const), ([end, first, second, from]) => b.scratch(() => {
    const [t, other] = tasks as [typeof tasks[number], typeof tasks[number]];
    b.run("UPDATE tickets SET status=? WHERE id=?", from, t.id);
    if (from === 'waiting_user' || end === 'takeover') finishRound(t.id);
    const ids = [hang(t.id, first), hang(t.id, second)];
    const bystander = hang(other.id, 'steer_action');
    if (end === 'done') b.tickets.setState(t.id, 'ended', 'done');
    else if (end === 'failed' || end === 'takeover') b.tickets.setState(t.id, 'ended', 'failed');
    else {
      b.tickets.cancel('stop', t.id);
      if (b.tickets.get(t.id)?.status !== 'ended') b.tickets.setState(t.id, 'ended', 'cancelled');
    }
    const open = listInbox(b.ledger).filter((i) => i.kind === 'approval');
    for (const id of ids) {
      const card = open.find((i) => i.ref_id === id);
      const now = approval(id);
      if (card) {
        shown++;
        expect([card.approvable, card.expired]).toEqual([false, '任务已经结束']);
        expect(decideApproval(b.ledger, id, 'approve', 'web')).toEqual({ ok: false, reason: 'expired' });
      } else {
        gone++;
        expect(now.status).not.toBe('pending');
        const why = (JSON.parse(now.exec_result ?? '{}') as { reason?: string }).reason ?? (JSON.parse(now.detail) as { resolution_reason?: string }).resolution_reason;
        expect(why).toBeTruthy();
        expect(undecidable(b.ledger, now)).toContain(why);
      }
      // 外部工具和临时授权的卡一结束就收走，不留在看板上。
      if (first === second || id === ids[0]) { const kind = id === ids[0] ? first : second; if (kind.startsWith('external') || kind === 'task_grant') expect(card).toBeUndefined(); }
    }
    expect(open.find((i) => i.ref_id === bystander)?.approvable).toBe(true);
  }));
  expect(total).toBe(4 * 25 * 2);
  expect(shown).toBeGreaterThan(50);
  expect(gone).toBeGreaterThan(100);
});

test('能从账本认出任务的卡，卡上写的就是那个任务的标题', () => {
  const KINDS = ['approval', 'question', 'completion', 'quota', 'watchdog', 'finish', 'alert'] as const;
  const total = everyOne(product(KINDS, [0, 1], [0, 2]), ([kind, which, rounds]) => b.scratch(() => {
    const t = tasks[which] as typeof tasks[number];
    const other = (tasks[1 - which] as typeof tasks[number]).title;
    for (let n = 0; n < rounds; n++) b.run("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) SELECT ?,ticket_id,session_id,worker,node_id,'completed' FROM assignments WHERE ticket_id=? LIMIT 1", `more${n}`, t.id);
    // 工人写的正文里故意提另一个任务和路径：认任务不能靠它。
    const noise = { title: other, text: `${other} /tmp/x tkt-000`, question: other };
    const alert = (body: object) => b.run("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES('c','alert',?,?,'open',?)", t.id, JSON.stringify(body), AT);
    if (kind === 'approval') addApproval(b.ledger, t.id, 'worker_permission', { action: 'push', ...noise });
    else if (kind === 'question') { stageDelegation(b.ledger, t.id, latest(t.id), other); b.run("UPDATE tickets SET status='waiting_user' WHERE id=?", t.id); b.run("UPDATE assignments SET status='completed' WHERE ticket_id=?", t.id); escalateDelegation(b.ledger, b.all<Delegation>('SELECT * FROM delegations')[0] as Delegation, '要你定'); }
    else if (kind === 'completion') { b.run("UPDATE tickets SET status='waiting_user' WHERE id=?", t.id); completionCard(b.ledger, t.id, latest(t.id), noise); }
    else if (kind === 'quota') workerQuotaCard(b.ledger, t.id, latest(t.id), { message: other } as Parameters<typeof workerQuotaCard>[3], []);
    else alert({ type: kind === 'finish' ? 'worker_finish_failed' : kind === 'watchdog' ? 'watchdog' : 'note', ...noise });
    const cards = listInbox(b.ledger);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.context).toMatchObject({ ticket_id: t.id, task_title: t.title });
  }));
  expect(total).toBe(28);
});

test('工人审批和前台权限卡怎么交错出码和作废，同时在等的短码都不重样', async () => {
  const codes = [...'ABCDEFGHJKLMNPQRSTUVWXYZ'].flatMap((l) => [...'23456789'].map((n) => l + n));
  const permits = new BrainPermits(b.ledger);
  const signal = new AbortController().signal;
  let issued = 0; let both = 0;
  await forAll((d) => ({ free: d.int(10, 14), split: d.int(2, 4), ops: d.list((x) => ({ op: x.pick(['worker', 'front', 'decide'] as const), n: x.int(0, 9) }), 6, 10) }), (c) => b.scratch(() => {
    b.run("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES('channels.order','[\"telegram\"]','x')");
    // 码池占到只剩十来个，撞不撞码才看得出来。
    for (const [i, code] of codes.slice(c.free).entries()) {
      if (i % c.split) b.run("INSERT INTO approvals(id,ticket_id,action,detail,status,short_code) VALUES(?,?,'worker_permission','{}','pending',?)", `old${i}`, tasks[0]?.id, code);
      else b.run("INSERT INTO brain_permissions(id,short_code,brain,channel,tool,detail,status,created_at) VALUES(?,?,'claude','web','Bash','x','pending',?)", `old${i}`, code, AT);
    }
    const mine: { kind: 'worker' | 'front'; id: string }[] = [];
    for (const s of c.ops) {
      if (s.op === 'worker') { const id = addApproval(b.ledger, (tasks[0] as { id: string }).id, 'steer_action', { categories: ['push'] }); expect(approval(id).short_code).toBeTruthy(); mine.push({ kind: 'worker', id }); issued++; }
      else if (s.op === 'front') { void permits.approve({ brain: 'claude', channel: 'web', turnId: null, tool: 'Bash', detail: 'ls' } as Parameters<typeof permits.approve>[0], signal); mine.push({ kind: 'front', id: permits.pending().at(-1)?.id as string }); issued++; }
      else {
        const [gone] = mine.splice(s.n % (mine.length || 1), 1);
        if (gone?.kind === 'worker') decideApproval(b.ledger, gone.id, 'reject', 'web');
        if (gone?.kind === 'front') permits.decide(gone.id, 'reject', 'web');
      }
      const waiting = b.all<{ short_code: string }>("SELECT short_code FROM approvals WHERE status='pending' AND short_code IS NOT NULL UNION ALL SELECT short_code FROM brain_permissions WHERE status='pending'").map((r) => r.short_code);
      expect(new Set(waiting).size).toBe(waiting.length);
    }
    if (new Set(mine.map((m) => m.kind)).size === 2) both++;
  }), { runs: 40 });
  expect(issued).toBeGreaterThan(150);
  expect(both).toBeGreaterThan(20);
});

test('问题只有在上报后被回答、补充或任务收尾时才算收口', async () => {
  let closed = 0; let waiting = 0; let superseded = 0;
  await forAll((d) => d.list((x) => ({ op: x.pick(['ask', 'escalate', 'escalate', 'answer', 'answered', 'steer', 'end'] as const), t: x.int(0, 1), n: x.int(0, 5) }), 2, 14), (ops) => b.scratch(() => {
    const model = new Map<string, { ticket: string; escalated: boolean; closed: boolean; answered?: boolean }>();
    let q = 0;
    for (const [i, o] of ops.entries()) {
      const t = (tasks[o.t] as { id: string }).id;
      if (b.tickets.get(t)?.status === 'ended') continue;
      finishRound(t);
      const mine = [...model].filter(([, m]) => m.ticket === t);
      const [id, m] = mine[o.n % (mine.length || 1)] ?? [];
      const closeAll = () => { for (const [, other] of mine) if (other.escalated) other.closed = true; };
      if (o.op === 'ask') {
        stageDelegation(b.ledger, t, latest(t), `问${++q}`);
        const row = b.all<Delegation>('SELECT * FROM delegations WHERE op_id=?', `question:${latest(t)}`)[0] as Delegation;
        if (!model.has(row.id)) model.set(row.id, { ticket: t, escalated: false, closed: false });
        // 下一问要新的一轮。
        b.run("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) SELECT ?,ticket_id,session_id,worker,node_id,'completed' FROM assignments WHERE ticket_id=? LIMIT 1", `next${i}`, t);
      } else if (o.op === 'escalate' && id && m && !m.escalated && !m.answered) {
        const row = b.all<Delegation>('SELECT * FROM delegations WHERE id=?', id)[0] as Delegation;
        // 只有当前这一轮的提问能上报出卡。
        b.run('UPDATE delegations SET assignment_id=? WHERE id=?', latest(t), id);
        escalateDelegation(b.ledger, { ...row, assignment_id: latest(t) }, '要你定');
        m.escalated = true;
      } else if (o.op === 'answer' && m?.escalated && !m.closed) { answerQuestion(b.ledger, `question:${id}`, '好'); m.closed = true; }
      else if (o.op === 'answered' && id && m && !m.escalated) { b.run("UPDATE delegations SET status='answered' WHERE id=?", id); m.answered = true; }
      else if (o.op === 'steer') { requestSteer(b.ledger, { ticketId: t, source: 'card', op: `op${i}`, text: '补一句' }); closeAll(); }
      else if (o.op === 'end') { b.tickets.setState(t, 'ended', 'done'); closeAll(); }
      const all = delegationsFor(b.ledger, tasks.map((x) => x.id));
      for (const [key, want] of model) {
        const got = delegationsFor(b.ledger, [want.ticket]).get(want.ticket)?.find((x) => x.id === key);
        expect(all.get(want.ticket)?.find((x) => x.id === key)).toEqual(got);
        expect([got?.closed, got?.superseded]).toEqual([want.closed, false]);
        if (want.closed) closed++; else if (want.escalated) waiting++;
      }
    }
    // 任务状态变了、没出卡就放弃代答的那种。
    for (const [key, m] of model) if (!m.escalated && !m.answered && b.tickets.get(m.ticket)?.status !== 'ended') {
      b.run("UPDATE delegations SET status='escalated' WHERE id=? AND status='pending'", key);
      const got = delegationsFor(b.ledger, [m.ticket]).get(m.ticket)?.find((x) => x.id === key);
      if (got?.status === 'escalated') { superseded++; expect([got.superseded, got.closed]).toEqual([true, false]); }
    }
  }), { runs: 100 });
  for (const n of [closed, waiting, superseded]) expect(n).toBeGreaterThan(20);
});
