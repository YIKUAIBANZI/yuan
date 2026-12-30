// 额度用完停下的单：到重置时间自动在同一单、同一分支续做，对话里说一声；额度没回来就挂回「等你」再排下一次。
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { parseApiQuota } from '../src/workers/quota.ts';
import { retriesUsed } from '../src/ledger/inbox-actions.ts';
import { present, waitFor } from './helpers.ts';

afterEach(() => vi.unstubAllEnvs());
// 假工人的提示是「resets Nov 10 at 3am」：今天记下就是明年 11 月 10 日，2028 年肯定过了点。
const LATER = new Date('2028-01-01T00:00:00Z');
function setup(scene = 'quota', after?: string) {
  let starts = 0;
  const f = fixture(scene, after === undefined ? undefined : async (input, adapter) => {
    if (++starts === 1) return adapter.start(input);
    return new AcpAdapter({ env: { PATH: process.env.PATH, HOME: f.d }, command: { command: process.execPath, args: [fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url)), after, f.log] } }).start(input);
  });
  vi.stubEnv('YUAN_TEST_TICKET_TMP_ROOT', f.d);
  return f;
}
async function stopped(f: ReturnType<typeof fixture>) {
  await f.execute('start_assignment');
  await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'waiting_user');
  expect(f.tickets.view(f.ticket.id)?.worker_quota).toBeDefined();
}
const said = (f: ReturnType<typeof fixture>) => f.ledger.db.prepare("SELECT i.body, b.text FROM inbound i JOIN report_batches b ON b.inbound_id=i.id WHERE i.source='report' AND i.ticket_id=?").all(f.ticket.id) as { body: string; text: string }[];

it('到点之前不动；到点在同一单、同一会话、同一分支续做，额度卡收起，对话里说一句', async () => {
  const f = setup('quota', 'normal'); await stopped(f);
  const first = f.latest(); const session = f.tickets.session(first.session_id);
  expect(f.runner.resumeQuota(new Date())).toEqual([]);
  expect(f.effects().map(e => e.kind)).toEqual(['start_assignment']);
  expect(said(f)).toEqual([]);

  expect(f.runner.resumeQuota(LATER)).toEqual([f.ticket.id]);
  expect(f.runner.resumeQuota(LATER)).toEqual([]);
  const next = f.latest();
  expect(next).toMatchObject({ status: 'queued', session_id: first.session_id, worker: first.worker });
  expect(next.id).not.toBe(first.id);
  expect(f.effects().filter(e => e.kind === 'resume').map(e => JSON.parse(e.payload) as { assignmentId: string })).toEqual([expect.objectContaining({ assignmentId: next.id })]);
  expect(listInbox(f.ledger).filter(i => (i.body as { type?: string }).type === 'worker_quota')).toHaveLength(0);
  expect(said(f)).toEqual([{ body: 'task：额度到点重置了，工人在同一单、同一分支上接着做。', text: 'task：额度到点重置了，工人在同一单、同一分支上接着做。' }]);

  await f.execute('resume');
  await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'ended');
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'end' });
  expect(f.tickets.session(f.latest().session_id)).toMatchObject({ cwd: session.cwd, branch: session.branch, baseline: session.baseline, external_id: session.external_id });
  expect(f.rows().filter(r => r.method === 'session/new')).toHaveLength(1);
  expect(f.rows().filter(r => r.method === 'session/load' || r.method === 'session/resume')).toHaveLength(1);
});

it('到点额度还没回来：工人再撞限额就挂回「等你」、再出额度卡，按新的重置时间再续一次', async () => {
  const f = setup('quota'); await stopped(f);
  expect(f.runner.resumeQuota(LATER)).toEqual([f.ticket.id]);
  await f.execute('resume');
  await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'waiting_user' && f.latest().status === 'completed');
  const second = f.latest();
  expect(f.tickets.view(f.ticket.id)?.worker_quota?.reset_text).toBe('Nov 10 at 3am');
  expect(listInbox(f.ledger).filter(i => i.id === `worker-quota:${second.id}`)).toHaveLength(1);
  expect(f.runner.resumeQuota(new Date())).toEqual([]);
  expect(f.runner.resumeQuota(LATER)).toEqual([f.ticket.id]);
  expect(said(f)).toHaveLength(2);
});

it('到点了但这个工人被别的单更晚的额度事件挡着：留在「等你」，那个时间过了再续', async () => {
  const f = setup('quota'); await stopped(f);
  const other = f.tickets.dispatch('dispatch:other', { title: 'other', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  const otherAssignment = present(f.tickets.latest(other.id));
  // 另一单 2028-01-01 08:00（UTC）撞限额，没给重置时间：按默认 5 小时，13:00 才回来。
  f.ledger.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,'worker_quota',?,?)").run(otherAssignment.id, JSON.stringify({ raw: "You've hit your weekly limit", reset_text: null, message: '工人额度用完' }), '2028-01-01T08:00:00.000Z');
  expect(f.runner.resumeQuota(new Date('2028-01-01T12:00:00Z'))).toEqual([]);
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  expect(said(f)).toEqual([]);
  expect(f.runner.resumeQuota(new Date('2028-01-01T13:02:00Z'))).toEqual([f.ticket.id]);
});

it('拿不到重置时间的，按记下后 5 小时（再加一分钟）续做', async () => {
  const f = setup("message:You've hit your weekly limit"); await stopped(f);
  const at = Date.parse((f.ledger.db.prepare("SELECT at FROM worker_events WHERE kind='worker_quota'").get() as { at: string }).at);
  expect(f.runner.resumeQuota(new Date(at + 5 * 3600_000))).toEqual([]);
  expect(f.runner.resumeQuota(new Date(at + 5 * 3600_000 + 61_000))).toEqual([f.ticket.id]);
});

it('主人已经点了「继续」或停了任务，到点不再重复续', async () => {
  const f = setup(); await stopped(f); await f.auth();
  expect((await f.req(`/api/tasks/${f.ticket.id}/steer`, { text: '继续原任务' })).status).toBe(202);
  await f.execute('send_steer');
  expect(f.runner.resumeQuota(LATER)).toEqual([]);
  const cancelled = setup(); await stopped(cancelled);
  cancelled.tickets.cancel('cancel-quota', cancelled.ticket.id);
  expect(cancelled.runner.resumeQuota(LATER)).toEqual([]);
});

it('等额度续上两次，不占崩溃续跑的两次机会', async () => {
  const f = setup();
  for (const year of ['2028', '2030']) {
    await f.execute(year === '2028' ? 'start_assignment' : 'resume');
    await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'waiting_user' && f.latest().status === 'completed');
    expect(f.runner.resumeQuota(new Date(`${year}-01-01T00:00:00Z`))).toEqual([f.ticket.id]);
  }
  expect(f.ledger.db.prepare('SELECT COUNT(*) n FROM assignments').get()).toEqual({ n: 3 });
  expect(retriesUsed(f.ledger, f.ticket.id)).toBe(0);
});

it('余额用完的单到点也不自动续：没充值，续一次撞一次', async () => {
  const f = setup("message:You're out of usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage, to continue."); await stopped(f);
  expect(f.runner.resumeQuota(LATER)).toEqual([]);
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
  expect(said(f)).toEqual([]);
});

it('通义欠费的单到点也不自动续', async () => {
  const f = setup(); await stopped(f);
  const arrears = parseApiQuota('Internal error：模型出错：400: {"code":"Arrearage","message":"Access denied"}');
  f.ledger.db.prepare("UPDATE worker_events SET payload=? WHERE kind='worker_quota'").run(JSON.stringify(present(arrears)));
  expect(f.runner.resumeQuota(LATER)).toEqual([]);
  expect(f.tickets.get(f.ticket.id)?.status).toBe('waiting_user');
});
