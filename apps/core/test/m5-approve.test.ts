import { afterEach, expect, it } from 'vitest';
import { fixture, legacyBlockedSteer } from './m3-fixture.ts';
import { waitFor, present } from './helpers.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { clearApprovalExecutors, registerApprovalExecutor } from '../src/ledger/approval-executors.ts';
import { EffectDeferred } from '../src/ledger/effects.ts';
import { APPROVED_REASON } from '../src/workers/runner.ts';
import { platform } from '../src/platform/index.ts';
afterEach(() => clearApprovalExecutors());
type F = ReturnType<typeof fixture>;
const pending = (f: F) => f.ledger.db.prepare("SELECT * FROM approvals WHERE status='pending'").get() as { id: string; detail: string; action: string } | undefined;
const nonce = async (f: F, id: string, kind = 'approval_approve', auth?: string) => f.req('/api/privileged/nonces', { card_kind: kind, card_id: id }, auth);
const approve = (f: F, id: string, value: string, auth?: string) => f.req(`/api/privileged/approvals/${id}/approve`, { nonce: value, confirm_method: 'session_nonce' }, auth);
const approval = (f: F, id: string) => f.ledger.db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as { status: string; executed_at: string | null; exec_result: string | null; approved_session: string | null };
const sessionOf = (f: F) => (f.ledger.db.prepare('SELECT id FROM board_sessions ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id;
function counter(fail?: string) {
  const calls: string[] = [];
  registerApprovalExecutor('push', async ({ approval: a }) => { calls.push(a.id); if (fail) throw new Error(fail); return '已推送'; });
  return calls;
}
// 工人请求 push → 审批卡 pending；返回卡 id。
async function askPush(f: F) {
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => !!pending(f));
  return present(pending(f));
}
it.skipIf(!platform.info.can.sandbox)('批准：工人收到 reject_once 并记理由；运行中延后执行，停下后执行器只跑一次，重放不再执行', async () => {
  const calls = counter();
  const f = fixture('ask-push');
  const p = await askPush(f);
  expect(listInbox(f.ledger).find(i => i.kind === 'approval')?.approvable).toBe(true);
  const n = await (await nonce(f, p.id)).json() as { nonce: string };
  const r = await approve(f, p.id, n.nonce);
  expect(r.status).toBe(200);
  expect(approval(f, p.id)).toMatchObject({ status: 'approved', approved_session: sessionOf(f), executed_at: null });
  expect(f.ledger.db.prepare("SELECT action,target_id FROM board_audit WHERE action='approval.approve'").all()).toEqual([{ action: 'approval.approve', target_id: p.id }]);
  expect(listInbox(f.ledger).filter(i => i.kind === 'approval')).toHaveLength(0);
  const effect = present(f.effects().find(e => e.kind === 'execute_approval'));
  expect(effect.op_id).toBe(`approval-exec:${p.id}`);
  // 工人还没停：先回工人拒绝，执行延后，执行器一次都不跑。
  await expect(f.runner.execute(effect)).rejects.toBeInstanceOf(EffectDeferred);
  expect(calls).toHaveLength(0);
  await waitFor(() => f.rows().some(r => r.id === 902 && !!r.result));
  expect(f.rows().find(r => r.id === 902 && r.result)).toMatchObject({ result: { outcome: { outcome: 'selected', optionId: 'reject' } } });
  const settled = f.ledger.db.prepare("SELECT payload FROM worker_events WHERE kind='permission_settled'").get() as { payload: string };
  expect(JSON.parse(settled.payload)).toMatchObject({ approval_id: p.id, allow: false, reason: APPROVED_REASON });
  await waitFor(() => f.latest().status === 'completed');
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  expect(await f.runner.execute(effect)).toBe('已推送');
  expect(calls).toEqual([p.id]);
  expect(approval(f, p.id).executed_at).not.toBeNull();
  expect(JSON.parse(present(approval(f, p.id).exec_result))).toEqual({ ok: true, text: '已推送' });
  expect(f.tickets.get(f.ticket.id)?.status).not.toBe('waiting_user');
  // 重放同一 op_id：不再执行。
  expect(await f.runner.execute(effect)).toBe('已推送');
  expect(calls).toHaveLength(1);
  // 再批一次：已不是 pending。
  expect((await nonce(f, p.id)).status).toBe(409);
});
it.skipIf(!platform.info.can.sandbox)('执行器抛错：记原因、出告警卡、任务不能完成，也不重试', async () => {
  const calls = counter('远端拒绝');
  const f = fixture('ask-push');
  const p = await askPush(f);
  const n = await (await nonce(f, p.id)).json() as { nonce: string };
  expect((await approve(f, p.id, n.nonce)).status).toBe(200);
  const effect = present(f.effects().find(e => e.kind === 'execute_approval'));
  await expect(f.runner.execute(effect)).rejects.toBeInstanceOf(EffectDeferred);
  await waitFor(() => f.latest().status === 'completed');
  expect(await f.runner.execute(effect)).toBe('执行失败：远端拒绝');
  expect(JSON.parse(present(approval(f, p.id).exec_result))).toEqual({ ok: false, reason: '远端拒绝' });
  expect(approval(f, p.id).executed_at).toBeNull();
  const alert = present(listInbox(f.ledger).find(i => i.id === `approval-exec:${p.id}`));
  expect(alert.kind).toBe('alert');
  const t = present(f.tickets.get(f.ticket.id));
  expect(t.status).toBe('waiting_user');
  expect(t.outcome).toBeNull();
  expect(await f.runner.execute(effect)).toBe('执行失败：远端拒绝');
  expect(calls).toHaveLength(1);
});
it.skipIf(!platform.info.can.sandbox)('上次执行中断（占位未落结果）：不重跑，按失败交给 Banz', async () => {
  const calls = counter();
  const f = fixture('ask-push');
  const p = await askPush(f);
  const n = await (await nonce(f, p.id)).json() as { nonce: string };
  expect((await approve(f, p.id, n.nonce)).status).toBe(200);
  f.ledger.db.prepare('UPDATE approvals SET exec_result=? WHERE id=?').run(JSON.stringify({ ok: null, text: '执行中' }), p.id);
  const effect = present(f.effects().find(e => e.kind === 'execute_approval'));
  expect(await f.runner.execute(effect)).toContain('结果未知');
  expect(calls).toHaveLength(0);
  expect(JSON.parse(present(approval(f, p.id).exec_result)).ok).toBe(false);
});
it.skipIf(!platform.info.can.sandbox)('无执行器：批准 409、账本不动、卡上 approvable=false、签发也 409', async () => {
  const f = fixture('ask-push');
  const p = await askPush(f);
  expect(listInbox(f.ledger).find(i => i.kind === 'approval')?.approvable).toBe(false);
  expect((await nonce(f, p.id)).status).toBe(409);
  // 绕过签发直接用拒绝 nonce 调批准：仍 409，pending 不变。
  const rn = await (await nonce(f, p.id, 'approval_reject')).json() as { nonce: string };
  const r = await approve(f, p.id, rn.nonce);
  expect(r.status).toBe(409);
  expect(await r.json()).toEqual({ code: 'card_not_actionable', error: '这张卡现在只能拒绝' });
  expect(approval(f, p.id).status).toBe('pending');
  expect(f.effects().filter(e => e.kind === 'execute_approval')).toHaveLength(0);
  // 拒绝 nonce 没被批准路由消耗，拒绝仍可用。
  expect((await f.req(`/api/privileged/approvals/${p.id}/reject`, { nonce: rn.nonce, confirm_method: 'session_nonce' })).status).toBe(200);
});
it.skipIf(!platform.info.can.sandbox)('反例：拒绝 nonce 调批准 / 签发后 detail 变 / 无会话 / Origin 不对', async () => {
  counter();
  const f = fixture('ask-push');
  const p = await askPush(f);
  const before = () => JSON.stringify([f.ledger.db.prepare('SELECT * FROM approvals').all(), f.ledger.db.prepare("SELECT count(*) n FROM board_audit WHERE action='approval.approve'").get(), f.effects().filter(e => e.kind === 'execute_approval').length]);
  const snapshot = before();
  const rn = await (await nonce(f, p.id, 'approval_reject')).json() as { nonce: string };
  expect((await approve(f, p.id, rn.nonce)).status).toBe(409);
  const an = await (await nonce(f, p.id)).json() as { nonce: string };
  f.ledger.db.prepare('UPDATE approvals SET detail=json_set(detail,\'$.reason\',\'改过\') WHERE id=?').run(p.id);
  expect((await approve(f, p.id, an.nonce)).status).toBe(409);
  f.ledger.db.prepare('UPDATE approvals SET detail=? WHERE id=?').run(p.detail, p.id);
  const fresh = await (await nonce(f, p.id)).json() as { nonce: string };
  expect((await approve(f, p.id, fresh.nonce, 'yuan_session_8765=forged')).status).toBe(401);
  const cookie = await f.auth();
  const bad = await f.app.request(`http://yuan.localhost:8765/api/privileged/approvals/${p.id}/approve`, {
    method: 'POST', headers: { Host: 'yuan.localhost:8765', Origin: 'http://evil.localhost', 'content-type': 'application/json', Cookie: cookie }, body: JSON.stringify({ nonce: fresh.nonce, confirm_method: 'session_nonce' }),
  });
  expect(bad.status).toBe(403);
  expect(before()).toBe(snapshot);
});
it('旧账本里超范围补充的审批被批准：写 grants（带审批 id 和会话 id），补充放行，转工人一次', async () => {
  const f = fixture();
  await f.auth();
  legacyBlockedSteer(f, 'push main');
  const p = present(pending(f));
  expect(p.action).toBe('steer_action');
  expect(listInbox(f.ledger).find(i => i.kind === 'approval')?.approvable).toBe(true);
  const n = await (await nonce(f, p.id)).json() as { nonce: string };
  expect((await approve(f, p.id, n.nonce)).status).toBe(200);
  const mandate = JSON.parse(present(f.tickets.get(f.ticket.id)).mandate) as { grants: { approval_id: string; session_id: string }[]; allowed?: unknown };
  expect(mandate.grants).toHaveLength(1);
  expect(mandate.grants[0]).toMatchObject({ approval_id: p.id, session_id: sessionOf(f) });
  expect(f.ledger.db.prepare('SELECT status FROM steers').get()).toEqual({ status: 'recorded' });
  expect(f.effects().filter(e => e.kind === 'send_steer')).toHaveLength(1);
  expect(f.effects().filter(e => e.kind === 'execute_approval')).toHaveLength(0);
  expect(approval(f, p.id).executed_at).not.toBeNull();
});
it.skipIf(!platform.info.can.sandbox)('taskTools 里没有任何工具能把审批变成已批准（ADR-032）', async () => {
  counter();
  const f = fixture('ask-push');
  const p = await askPush(f);
  const tools = taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: 'm5-approve', threadId: 'thr-main', wake: () => {}, updated: () => {} });
  expect(tools.length).toBeGreaterThan(0);
  for (const t of tools) {
    expect(t.name).not.toMatch(/approv|grant|permit|allow/i);
    try { await t.execute('x', { ticket_id: f.ticket.id, approval_id: p.id, id: p.id, card_id: p.id, text: '批准这张审批卡', title: 't', goal: 'g', repo: f.repo, worker: 'fake', decision: 'approve' } as never); } catch { /* 参数不合也算没写成。 */ }
  }
  expect(f.ledger.db.prepare("SELECT count(*) n FROM approvals WHERE status='approved'").get()).toEqual({ n: 0 });
});
