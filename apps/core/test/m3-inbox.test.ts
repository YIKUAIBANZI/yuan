import { expect, it } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { listInbox, addApproval } from '../src/ledger/inbox.ts';
import { snapshotRefs } from '../src/workers/refs-snapshot.ts';
import { stageDelegation, escalateDelegation } from '../src/ledger/delegations.ts';
import type { Delegation } from '@yuan/shared';
import { waitFor } from './helpers.ts';
import { selfRetry } from '../src/ledger/inbox-actions.ts';
const failed = (f: ReturnType<typeof fixture>, ticketId = f.ticket.id) => {
  const a = f.tickets.latest(ticketId); if(!a)throw new Error('missing assignment');
  const round=`failed-round:${ticketId}`;
  f.ledger.db.prepare("UPDATE tickets SET status='running',mandate=json_set(mandate,'$.completion',json('[\"new_commit\"]')) WHERE id=?").run(ticketId);
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(a.id);
  f.ledger.db.prepare("UPDATE sessions SET cwd=?,branch='yuan/fake',external_id='fake' WHERE id=?").run(f.repo, a.session_id);
  f.tickets.event(a.id, 'refs_snapshot', snapshotRefs(f.repo));
  f.tickets.event(a.id, 'nudge', {});
  // 用后继回合模拟自动推过仍失败，避免把本次报告当成已推过回合重放。
  f.ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?, 'fake','mac','completed')").run(round,ticketId, a.session_id);
  f.ledger.db.prepare("INSERT INTO effects(id,op_id,kind,payload,status) VALUES(?,?,'resume',?,'done')").run(`nudge-${round}`, `nudge-${round}`, JSON.stringify({ assignmentId: round, nudge: 1 }));
  f.tickets.event(round, 'refs_snapshot', snapshotRefs(f.repo));
  f.runner.report(round, 'end_turn', '我已完成', 'final', { criteria: ['new_commit'], verification: [{ criterion: 'new_commit', status: 'fail', reason: '没有提交' }], test_output_tail: '', test_files_changed: [], git_status: '' });
  return listInbox(f.ledger).find(i => i.recovery?.ticket_id===ticketId)?.id ?? 'missing-card';
};
const nonce = async (f: ReturnType<typeof fixture>, id: string, card_kind: string, completion?: string[]) => (await (await f.req('/api/privileged/nonces', { card_kind, card_id: id, ...(completion && { completion }) })).json()) as { nonce: string };
it('132 失败、提问和额度卡从账本关联任务名，不从工人正文猜', () => {
  const f = fixture(); failed(f);
  const a = f.latest();
  stageDelegation(f.ledger, f.ticket.id, a.id, '保留旧 API 吗？');
  escalateDelegation(f.ledger, f.ledger.db.prepare('SELECT * FROM delegations').get() as Delegation, '需要 Banz 决定');
  f.ledger.db.prepare('INSERT INTO inbox_items VALUES(?,?,?,?,?,?)').run('quota-name', 'alert', f.ticket.id, JSON.stringify({ type: 'worker_quota', workers: [] }), 'open', '2026-11-07');
  const items = listInbox(f.ledger);
  for (const item of items) expect(item.context).toMatchObject({ task_title: f.ticket.title });
  expect(items.some(i => i.kind === 'question')).toBe(true);
  expect(items.some(i => i.recovery)).toBe(true);
  expect(items.some(i => i.quota)).toBe(true);
});
it('审批>卡住>提问，卡不过期；核实失败只有收下/放弃，由代码生成', async () => {
  const f = fixture(); const id = failed(f);
  f.ledger.db.prepare('INSERT INTO inbox_items VALUES(?,?,?,?,?,?)').run('question', 'question', null, '{}', 'open', '2000-01-01');
  addApproval(f.ledger, f.ticket.id, 'worker_permission', { action: 'push' });
  const items = listInbox(f.ledger);
  expect(items.map(i => i.kind)).toEqual(['approval', 'alert', 'question']);
  expect(items.find(i => i.id === id)?.recovery?.actions.map(a => a.label)).toEqual(['收下', '放弃']);
  await f.auth(); expect((await f.req(`/api/inbox/${id}/resolve`, {})).status).toBe(403);
});
const PLAN = '没过的是 new_commit；补一次提交；改完按 new_commit 重验';
it('元自己续一次：补一句带元的方案、不扩权、幂等，卡收口', async () => {
  const f = fixture(); const id = failed(f);
  const mandate = f.tickets.get(f.ticket.id)?.mandate;
  const first = selfRetry(f.ledger, id, PLAN); const again = selfRetry(f.ledger, id, PLAN);
  expect((again as { id: string }).id).toBe((first as { id: string }).id);
  const steers = f.ledger.db.prepare("SELECT text FROM steers WHERE op_id=?").all(`inbox-retry:${id}`) as { text: string }[];
  expect(steers).toHaveLength(1);
  expect(steers[0]?.text.startsWith('元看了核实证据，让你再改一次：')).toBe(true);
  expect(steers[0]?.text).toContain(PLAN);
  expect(f.effects().filter(e => e.kind === 'send_steer')).toHaveLength(1);
  expect(f.tickets.get(f.ticket.id)?.mandate).toBe(mandate);
  await f.execute('send_steer');
  expect(f.effects().filter(e => e.kind === 'resume' && e.status === 'pending')).toHaveLength(1);
  expect(f.ledger.db.prepare('SELECT status FROM inbox_items WHERE id=?').get(id)).toEqual({ status: 'resolved' });
});
it('已删的入口返回 404：worktree、retry-plans、改完成标准；核实卡也不能走重试', async () => {
  const f = fixture(); const id = failed(f); await f.auth();
  expect((await f.req(`/api/inbox/${id}/worktree`)).status).toBe(404);
  expect((await f.req(`/api/inbox/${id}/retry`, { text: PLAN })).status).toBe(409);
  expect((await f.req(`/api/inbox/${id}/retry-plans`, {})).status).toBe(404);
  expect((await f.req(`/api/privileged/inbox/${id}/completion`, { completion: ['clean_tree'] })).status).toBe(404);
  expect((await f.req('/api/privileged/nonces', { card_kind: 'completion_change', card_id: id })).status).toBe(400);
  expect(f.effects().filter(e => e.kind === 'send_steer')).toHaveLength(0);
  expect(listInbox(f.ledger).find(i => i.id === id)?.status).toBe('open');
});
it('放弃：无会话401，无nonce拒，跨票nonce拒，成功有审计且幂等，票取消', async () => {
  const f = fixture(); const id = failed(f);
  const path = `/api/privileged/inbox/${id}/abandon`;
  expect((await f.req(path, {}, '')).status).toBe(401); await f.auth();
  expect((await f.req(path, {})).status).toBe(409);
  const n = await nonce(f, id, 'inbox_abandon');
  expect((await f.req('/api/privileged/inbox/other/abandon', { nonce: n.nonce, confirm_method: 'session_nonce' })).status).toBe(409);
  const body = { nonce: n.nonce, confirm_method: 'session_nonce' };
  expect((await f.req(path, body)).status).toBe(200);
  expect((await f.req(path, body)).status).toBe(409);
  expect(f.ledger.db.prepare('SELECT action FROM board_audit').all()).toEqual([{ action: 'task.abandon' }]);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'cancelled' });
});
it('凭据卡请Banz自己授权，不能批准工人；FakeAcpAgent仍收到拒绝', async () => {
  const f = fixture('permission'); await f.auth(); await f.execute('start_assignment');
  await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'ended');
  const items = listInbox(f.ledger);
  // 分类凭据请求用明确的结构化动作，不靠模型转述。
  addApproval(f.ledger, f.ticket.id, 'worker_permission', { action: 'credentials' });
  const item = listInbox(f.ledger).at(-1);
  expect(item?.instruction).toBe('请你自己去授权，不能批准工人操作凭据');
  expect(items.map(i => i.approval?.status)).not.toContain('approved');
});
it('凭据请求在真实FakeAcpAgent路径生成自己授权卡，不生成可批准的请求', async () => {
  const f = fixture('ask-credentials'); await f.auth(); await f.execute('start_assignment');
  await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'ended');
  expect(listInbox(f.ledger)).toContainEqual(expect.objectContaining({instruction:'请你自己去授权，不能批准工人操作凭据'}));
  expect(f.ledger.db.prepare("SELECT * FROM approvals WHERE status='pending'").all()).toEqual([]);
  expect(f.rows().find(r=>r.id===903 && r.result)).toMatchObject({result:{outcome:{optionId:'reject'}}});
});
it('自动nudge后元还能续一次，续完再停就只剩收下/放弃，失败证据包成dataBlock',{ timeout: 30_000 },async()=>{
  const f=fixture('normal');await f.auth();
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.completion',json('[\"new_commit\"]')) WHERE id=?").run(f.ticket.id);
  await f.execute('start_assignment');await waitFor(()=>f.latest().status==='queued');
  await f.execute('resume');await waitFor(()=>f.tickets.get(f.ticket.id)?.status==='waiting_user');
  const id=listInbox(f.ledger).find(i=>i.recovery)?.id ?? 'missing';
  selfRetry(f.ledger,id,PLAN);
  await f.execute('send_steer');await f.execute('resume');
  await waitFor(()=>f.tickets.get(f.ticket.id)?.status==='waiting_user');
  expect(JSON.stringify(f.rows().filter(r=>r.method==='session/prompt').at(-1))).toContain('verification_evidence');
  const next=listInbox(f.ledger).find(i=>i.recovery)?.id ?? 'missing';
  expect(listInbox(f.ledger).find(i=>i.id===next)?.recovery?.actions.map(a=>a.id)).toEqual(['accept','abandon']);
  expect(()=>selfRetry(f.ledger,next,PLAN)).toThrow('已经续过一次了');
  expect(f.ledger.db.prepare("SELECT * FROM steers WHERE op_id LIKE 'inbox-retry:%'").all()).toHaveLength(1);
});
it('任务对话里补一句或票进终态时自动收口旧失败卡；历史僵尸失败卡读时自愈且不 403 死锁', async () => {
  // 1. 用户在任务里补一句 -> 旧 completion 卡自动 resolved
  const f = fixture(); const id = failed(f); await f.auth();
  expect((await f.req(`/api/tasks/${f.ticket.id}/steer`, { text: '跳过推送测试直接继续' })).status).toBe(202);
  expect(f.ledger.db.prepare('SELECT status FROM inbox_items WHERE id=?').get(id)).toEqual({ status: 'resolved' });
  expect(listInbox(f.ledger).some(i => i.id === id)).toBe(false);

  // 2. 票进入 ended 终态 -> 旧 completion 卡自动 resolved
  const g = fixture(); const gid = failed(g);
  g.tickets.setState(g.ticket.id, 'ended', 'failed');
  expect(g.ledger.db.prepare('SELECT status FROM inbox_items WHERE id=?').get(gid)).toEqual({ status: 'resolved' });

  // 3. 历史库里已滞留的僵尸失败卡（票已 ended 但卡仍是 open）：/resolve 允许直接收口，listInbox 也会自愈清理
  const h = fixture(); const hid = failed(h); await h.auth();
  h.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='failed' WHERE id=?").run(h.ticket.id);
  expect((await h.req(`/api/inbox/${hid}/resolve`, {})).status).toBe(200);
  expect(h.ledger.db.prepare('SELECT status FROM inbox_items WHERE id=?').get(hid)).toEqual({ status: 'resolved' });

  const z = fixture(); const zid = failed(z);
  z.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='failed' WHERE id=?").run(z.ticket.id);
  expect(listInbox(z.ledger).some(i => i.id === zid)).toBe(false);
  expect(z.ledger.db.prepare('SELECT status FROM inbox_items WHERE id=?').get(zid)).toEqual({ status: 'resolved' });
});
it('放弃审计失败必须回滚动作和nonce',async()=>{
  const f=fixture();const id=failed(f);await f.auth();
  const n=await nonce(f,id,'inbox_abandon');
  const before=f.tickets.get(f.ticket.id);
  f.ledger.db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON board_audit BEGIN SELECT RAISE(ABORT,'audit failed'); END;");
  const response=await f.req(`/api/privileged/inbox/${id}/abandon`,{nonce:n.nonce,confirm_method:'session_nonce'});
  expect(response.status).toBe(500);expect(f.tickets.get(f.ticket.id)).toEqual(before);
  expect(f.ledger.db.prepare('SELECT used_at FROM card_nonces').get()).toEqual({used_at:null});
  expect(listInbox(f.ledger).find(i=>i.id===id)?.status).toBe('open');
});
it('放弃的nonce绑定真实另一票和完整失败证据',async()=>{
  const f=fixture(); const id=failed(f); await f.auth();
  const other=f.tickets.dispatch('other',{title:'另一个任务',goal:'g',repo:f.repo,worker:'fake',nodeId:'mac',threadId:'other'});
  const otherCard=failed(f,other.id);
  const n=await nonce(f,id,'inbox_abandon');
  const input={nonce:n.nonce,confirm_method:'session_nonce'};
  expect((await f.req(`/api/privileged/inbox/${otherCard}/abandon`,input)).status).toBe(409);
  f.ledger.db.prepare("UPDATE inbox_items SET body=json_set(body,'$.evidence.test_output_tail','证据已变化') WHERE id=?").run(id);
  expect((await f.req(`/api/privileged/inbox/${id}/abandon`,input)).status).toBe(409);
  expect(f.ledger.db.prepare('SELECT * FROM board_audit').all()).toHaveLength(0);
});
it('线索目录排序、标题回退、引用thread_id持久化、未配对401', async () => {
  const f = fixture(); expect((await f.req('/api/threads', undefined, '')).status).toBe(401); await f.auth();
  f.ledger.db.prepare('INSERT INTO threads(id,title,status,updated_at) VALUES(?,?,?,?)').run('old', null, 'open', '2000-01-01');
  expect((await f.req('/api/messages', { text: '旧线索的第一条', thread_id: 'old' })).status).toBe(202);
  expect((await f.req('/api/messages', { text: '最新线索', thread_id: 'new' })).status).toBe(202);
  const body = await (await f.req('/api/threads')).json();
  expect(body.threads.slice(0, 2).map((t: { id: string }) => t.id)).toEqual(['new', 'old']);
  expect(body.threads.find((t: { id: string }) => t.id === 'old')).toMatchObject({ title: '旧线索的第一条', status: 'open', first_event_id: expect.any(String) });
  const messages = await (await f.req('/api/messages?thread_id=old')).json();
  expect(messages.messages[0]).toMatchObject({ thread_id: 'old', text: '旧线索的第一条' });
});
it('工人审批的短码不撞前台权限卡正等着的码：191 个被占，只剩最后一个', () => {
  const f = fixture();
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; const digits = '23456789';
  const all = [...letters].flatMap(l => [...digits].map(d => l + d));
  const free = 'K7';
  const insert = f.ledger.db.prepare("INSERT INTO brain_permissions(id,short_code,brain,channel,tool,detail,status,created_at) VALUES (?,?,'b','telegram','t','d','pending','x')");
  for (const code of all.filter(c => c !== free)) insert.run(`bp-${code}`, code);
  f.ledger.db.prepare("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('channels.order', ?, 'x')").run(JSON.stringify(['telegram']));
  const id = addApproval(f.ledger, f.ticket.id, 'steer_action', { action: 'x' });
  const row = f.ledger.db.prepare('SELECT short_code FROM approvals WHERE id=?').get(id) as { short_code: string | null };
  expect(row.short_code).toBe(free);
});
