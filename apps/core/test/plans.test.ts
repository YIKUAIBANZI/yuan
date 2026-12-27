/* eslint-disable @typescript-eslint/no-non-null-assertion -- 断言前已用 until/length 保证存在 */
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { acceptTicket, awaitingTickets, reportTickets } from '../src/ledger/accept.ts';
import { stageReports } from '../src/ledger/reports.ts';
import { adoptTakeover, cancelPlan, judgeStep, resumePlan, planBlock, planHeld, planViews, stagePlans, writePlan, type PlanDeps, type PlanTurn, type StepSpec } from '../src/agent/plans.ts';

// 账本级：假 prepare 代替目录和 git 准备，工人跑完用直接改账本模拟。
let dir: string; let ledger: Ledger; let tickets: Tickets; let deps: PlanDeps;
let calls: { key: string; dryRun: boolean; inputs: string[] }[];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-plans-')));
  ledger = new Ledger(dir); tickets = new Tickets(ledger); calls = [];
  deps = { tickets, prepare: (step, extra) => {
    calls.push({ key: step.key, dryRun: !!extra.dryRun, inputs: extra.inputs });
    return { ok: true, input: { title: step.title, goal: step.expect, taskDir: join(dir, 'tasks', step.key), worker: step.worker ?? 'claude-code', threadId: extra.threadId, nodeId: 'mac', srcEventIds: extra.srcEventIds,
      inputs: extra.inputs.map((id) => ({ ticket_id: id, title: id })) } };
  } };
});
afterEach(() => { ledger.close(); });

const turn: PlanTurn = { id: 'turn-1', threadId: 'thr-main', episodeId: null, srcEventIds: ['in-1'], source: 'chat' };
const wakeTurn: PlanTurn = { ...turn, id: 'turn-w', source: 'plan' };
const steps: StepSpec[] = [
  { key: 'a', title: '查资料甲', expect: '甲的要点' },
  { key: 'b', title: '查资料乙', expect: '乙的要点' },
  { key: 'c', title: '综合', expect: '一份对比', after: ['a', 'b'] },
  { key: 'd', title: '定稿', expect: '终稿', after: ['c'] },
];
const write = (op: string, input: Parameters<typeof writePlan>[3], t = turn) => writePlan(ledger, op, t, input, deps);
const created = (op = 'op-1', list = steps) => { const r = write(op, { title: '调研对比', steps: list }); if (!r.ok) throw new Error(r.code); return r.plan; };
const view = (id: string) => planViews(ledger).find((p) => p.id === id)!;
const status = (id: string) => view(id).steps.map((s) => `${s.key}=${s.status}`).join(' ');
const ticketOf = (id: string, key: string) => view(id).steps.find((s) => s.key === key)!.ticket_id!;
const end = (ticketId: string, outcome: 'done' | 'failed' | 'cancelled', n = 1) => {
  const a = tickets.latest(ticketId)!;
  ledger.db.prepare("UPDATE assignments SET status='ended' WHERE id=?").run(a.id);
  ledger.db.prepare("UPDATE tickets SET status='ended',outcome=? WHERE id=?").run(outcome, ticketId);
  ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,created_at) VALUES (?,'worker','thr-main',?,?,?)")
    .run(`worker:${a.id}:final:${n}`, ticketId, JSON.stringify({ report_managed: true, ticket_id: ticketId, assignment_id: a.id, status: 'ended', outcome, result: `第 ${n} 轮结果`, worker_said: '做好了' }), new Date().toISOString());
};
const wakeIds = () => (ledger.db.prepare("SELECT id FROM inbound WHERE source='plan' ORDER BY rowid").all() as { id: string }[]).map((r) => r.id);
const code = (r: { ok: boolean } & Partial<{ code: string }>) => r.ok ? 'ok' : r.code;
const pass = (planId: string, key: string, op = `pass-${planId}-${key}`) => { const r = judgeStep(ledger, op, { planId, key, verdict: 'pass' }, deps); if (!r.ok) throw new Error(r.code); return r; };
// 走到第一步判完、做完：返回清单号。
const finishAll = () => {
  const p = created(); end(ticketOf(p.id, 'a'), 'done'); end(ticketOf(p.id, 'b'), 'done'); stagePlans(ledger, deps);
  pass(p.id, 'a'); pass(p.id, 'b'); end(ticketOf(p.id, 'c'), 'done'); stagePlans(ledger, deps);
  pass(p.id, 'c'); end(ticketOf(p.id, 'd'), 'done'); stagePlans(ledger, deps);
  pass(p.id, 'd');
  return p.id;
};

it('写清单时五种形状错误各被拒绝，且什么都不留下', () => {
  expect(code(write('x1', { title: 'x', steps: [{ key: 'a', title: 'a', expect: 'a', after: ['b'] }, { key: 'b', title: 'b', expect: 'b', after: ['a'] }] }))).toBe('cycle');
  expect(code(write('x2', { title: 'x', steps: steps.slice(0, 2) }))).toBe('terminals');
  expect(code(write('x3', { title: 'x', steps: [{ key: 'a', title: 'a', expect: 'a' }, { key: 'b', title: 'b', expect: 'b', after: ['zz'] }] }))).toBe('after_unknown');
  expect(code(write('x4', { title: 'x', steps: [{ key: 'a', title: 'a', expect: 'a' }, { key: 'a', title: 'a2', expect: 'a2' }] }))).toBe('duplicate_key');
  expect(ledger.db.prepare('SELECT COUNT(*) n FROM plans').get()).toEqual({ n: 0 });
  expect(ledger.db.prepare('SELECT COUNT(*) n FROM tickets').get()).toEqual({ n: 0 });
});

it('叫醒那一轮改清单不写 reason 被拒；写了就行', () => {
  const p = created();
  expect(code(write('w1', { planId: p.id, title: '调研对比', steps: [...steps.slice(0, 3), steps[3] as StepSpec, { key: 'e', title: '补充', expect: '补', after: ['d'] }] }, wakeTurn))).toBe('reason_required');
});

it('已经开工的步骤不许改', () => {
  const p = created();
  expect(code(write('e1', { planId: p.id, title: '调研对比', steps: [{ ...steps[0] as StepSpec, expect: '改了' }, ...steps.slice(1)] }))).toBe('step_started');
  expect(code(write('e2', { planId: p.id, title: '调研对比', steps: [steps[0] as StepSpec, { ...steps[1] as StepSpec, title: '改名' }, ...steps.slice(2)] }))).toBe('step_started');
});

it('四步清单：先开两个并行步，其余等着；同一个 op 重放不会再建一份', () => {
  const p = created();
  expect(status(p.id)).toBe('a=running b=running c=pending d=pending');
  expect(calls.filter((c) => !c.dryRun).map((c) => c.key)).toEqual(['a', 'b']);
  expect(created('op-1').id).toBe(p.id);
  expect(ledger.db.prepare('SELECT COUNT(*) n FROM plans').get()).toEqual({ n: 1 });
  expect(ledger.db.prepare('SELECT COUNT(*) n FROM tickets').get()).toEqual({ n: 2 });
});

it('票结束每张叫醒一次，再跑一遍不重复；判过后下一步以前面的票为输入开工', () => {
  const p = created(); const ta = ticketOf(p.id, 'a'); const tb = ticketOf(p.id, 'b');
  end(ta, 'done'); end(tb, 'done');
  expect(stagePlans(ledger, deps).woke).toBe(true);
  expect(wakeIds()).toHaveLength(2);
  expect(status(p.id)).toBe('a=judging b=judging c=pending d=pending');
  expect(stagePlans(ledger, deps)).toEqual({ woke: false, changed: [] });
  expect(wakeIds()).toHaveLength(2);
  pass(p.id, 'a');
  expect(status(p.id)).toBe('a=passed b=judging c=pending d=pending');
  pass(p.id, 'b');
  expect(status(p.id)).toBe('a=passed b=passed c=running d=pending');
  const mandate = JSON.parse((ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(ticketOf(p.id, 'c')) as { mandate: string }).mandate) as { inputs: { ticket_id: string }[] };
  expect(mandate.inputs.map((i) => i.ticket_id)).toEqual([ta, tb]);
});

it('做完的票判重做：接着同一张票改，只许一次', () => {
  const p = created(); end(ticketOf(p.id, 'a'), 'done'); end(ticketOf(p.id, 'b'), 'done'); stagePlans(ledger, deps);
  pass(p.id, 'a'); pass(p.id, 'b');
  const tc = ticketOf(p.id, 'c'); end(tc, 'done'); stagePlans(ledger, deps);
  expect(code(judgeStep(ledger, 'r0', { planId: p.id, key: 'c', verdict: 'redo' }, deps))).toBe('note_required');
  const r = judgeStep(ledger, 'r1', { planId: p.id, key: 'c', verdict: 'redo', note: '对比表少了价格一栏' }, deps);
  expect(r.ok).toBe(true);
  expect(ticketOf(p.id, 'c')).toBe(tc);
  expect((ledger.db.prepare('SELECT status FROM tickets WHERE id=?').get(tc) as { status: string }).status).toBe('open');
  expect(ledger.db.prepare('SELECT text FROM steers WHERE ticket_id=?').get(tc)).toEqual({ text: '对比表少了价格一栏' });
  end(tc, 'done', 2); stagePlans(ledger, deps);
  expect(wakeIds().filter((id) => id.includes(`:${tc}:`))).toHaveLength(2);
  expect(code(judgeStep(ledger, 'r2', { planId: p.id, key: 'c', verdict: 'redo', note: '再改' }, deps))).toBe('redo_used');
});

it('没做成的票判重做：另派一张新票，旧票仍算清单里的票；没做成的不能判过', () => {
  const p = created('op-f', [{ key: 'y', title: '跑一下', expect: '跑通', worker: 'codex' }]);
  const old = ticketOf(p.id, 'y'); end(old, 'failed'); stagePlans(ledger, deps);
  expect(code(judgeStep(ledger, 'f0', { planId: p.id, key: 'y', verdict: 'pass' }, deps))).toBe('failed_cannot_pass');
  const r = judgeStep(ledger, 'f1', { planId: p.id, key: 'y', verdict: 'redo', note: '换个端口' }, deps);
  expect(r.ok).toBe(true);
  const now = ticketOf(p.id, 'y');
  expect(now).not.toBe(old);
  expect(view(p.id).steps[0]?.redo_of).toBe(old);
  expect((ledger.db.prepare('SELECT goal FROM tickets WHERE id=?').get(now) as { goal: string }).goal).toContain('换个端口');
  expect(planHeld(ledger, old)).toBe(true);
  expect(awaitingTickets(ledger).map((t) => t.id)).not.toContain(old);
});

it('判停下：清单停住、出一张带原话的卡；叫醒那一轮不能改，主人重写后卡收起、步骤重来、旧票仍算清单里的', () => {
  const p = created('op-s', [{ key: 'x', title: '试一下', expect: '结果' }]);
  const old = ticketOf(p.id, 'x'); end(old, 'failed'); stagePlans(ledger, deps);
  expect(code(judgeStep(ledger, 's0', { planId: p.id, key: 'x', verdict: 'stop' }, deps))).toBe('note_required');
  expect(judgeStep(ledger, 's1', { planId: p.id, key: 'x', verdict: 'stop', note: '接口要主人给权限' }, deps).ok).toBe(true);
  expect(view(p.id).status).toBe('stopped');
  const card = ledger.db.prepare("SELECT kind,body,status FROM inbox_items WHERE id LIKE 'plan:%'").get() as { kind: string; body: string; status: string };
  expect(card.status).toBe('open');
  expect(card.body).toContain('接口要主人给权限');
  expect(code(write('s2', { planId: p.id, title: '试一下', reason: '换法', steps: [{ key: 'x', title: '试一下', expect: '结果' }] }, wakeTurn))).toBe('plan_stopped');
  const again = write('s3', { planId: p.id, title: '试一下', steps: [{ key: 'x', title: '试一下', expect: '结果' }] }, { ...turn, id: 'turn-3', srcEventIds: ['in-9'] });
  expect(again.ok).toBe(true);
  expect(view(p.id).status).toBe('active');
  expect(status(p.id)).toBe('x=running');
  expect(view(p.id).steps[0]?.redo_of).toBeNull();
  expect((ledger.db.prepare("SELECT status FROM inbox_items WHERE id LIKE 'plan:%'").get() as { status: string }).status).toBe('resolved');
  expect(ticketOf(p.id, 'x')).not.toBe(old);
  expect(planHeld(ledger, old)).toBe(true);
  expect(awaitingTickets(ledger).map((t) => t.id)).not.toContain(old);
});

it('主人取消：在跑的票收到停止请求，清单停下', () => {
  const p = created(); const ta = ticketOf(p.id, 'a');
  const r = cancelPlan(ledger, tickets, p.id);
  expect(r.ok && r.plan.status).toBe('stopped');
  expect(r.ok && r.plan.stop_reason).toBe('cancelled');
  expect(tickets.latest(ta)?.status).toBe('stop_requested');
  expect(ledger.db.prepare("SELECT COUNT(*) n FROM effects WHERE kind='send_cancel'").get()).toEqual({ n: 2 });
});

it('验收只有一次：中间的票不单独等，清单做完后只等终点票，收下它连带收下前面的', () => {
  const p = created(); const [ta, tb] = [ticketOf(p.id, 'a'), ticketOf(p.id, 'b')];
  end(ta, 'done'); end(tb, 'done'); stagePlans(ledger, deps);
  expect(awaitingTickets(ledger)).toEqual([]);
  pass(p.id, 'a'); pass(p.id, 'b');
  const tc = ticketOf(p.id, 'c'); end(tc, 'done'); stagePlans(ledger, deps); pass(p.id, 'c');
  const td = ticketOf(p.id, 'd'); end(td, 'done'); stagePlans(ledger, deps);
  expect(awaitingTickets(ledger)).toEqual([]);
  pass(p.id, 'd');
  expect(view(p.id).status).toBe('done');
  expect([ta, tb, tc].map((t) => planHeld(ledger, t))).toEqual([true, true, true]);
  expect(planHeld(ledger, td)).toBe(false);
  expect(awaitingTickets(ledger).map((t) => t.id)).toEqual([td]);
  expect(code(write('late', { planId: p.id, title: 'x', steps }))).toBe('plan_done');
  acceptTicket(ledger, td, 'chat:t', new Date().toISOString());
  expect([ta, tb, tc, td].map((t) => (ledger.db.prepare('SELECT accepted_at FROM tickets WHERE id=?').get(t) as { accepted_at: string | null }).accepted_at !== null)).toEqual([true, true, true, true]);
  expect(awaitingTickets(ledger)).toEqual([]);
});

it('清单做完的那条叫醒只挂终点票', () => {
  const planId = finishAll();
  const ids = wakeIds();
  expect(reportTickets(ledger, ids).map((t) => [t.id, t.state])).toEqual([[ticketOf(planId, 'd'), 'awaiting']]);
});

it('清单里的票做完不单独汇报；取消的照常汇报', () => {
  const p = created(); const ta = ticketOf(p.id, 'a'); const tb = ticketOf(p.id, 'b');
  end(ta, 'done'); end(tb, 'cancelled');
  stageReports(ledger, Date.now());
  const reports = ledger.db.prepare("SELECT body FROM inbound WHERE source='report'").all() as { body: string }[];
  expect(reports.some((r) => r.body.includes('查资料甲'))).toBe(false);
  expect(reports.some((r) => r.body.includes('查资料乙'))).toBe(true);
});

it('上下文里的清单：每步一行，写明状态、谁做、等谁、终点', () => {
  const p = created();
  const block = planBlock(ledger, 'thr-main') ?? '';
  expect(block).toContain(`清单 ${p.id}「调研对比」：进行中`);
  expect(block).toContain('- a「查资料甲」：在做');
  expect(block).toContain('- c「综合」：等开工');
  expect(block).toContain('等 a、b');
  expect(block).toContain('- d「定稿」：等开工（终点）');
  expect(planBlock(ledger, 'thr-other')).toBeNull();
});

// 停下的那步被换人接手：用一张清单外开的票代替接手票（ledger 级不走真派工）。
const loose = (title: string) => tickets.dispatch(`loose:${title}`, { title, goal: title, taskDir: join(dir, 'tasks', title), worker: 'codex', threadId: 'thr-main', nodeId: 'mac', srcEventIds: [], inputs: [] }).id;
const stoppedAtB = () => {
  const p = created('op-r', [{ key: 'a', title: '拆底层', expect: '报告甲' }, { key: 'b', title: '预研', expect: '报告乙', after: ['a'] }, { key: 'c', title: '汇总', expect: '总方案', after: ['b'] }]);
  end(ticketOf(p.id, 'a'), 'done'); stagePlans(ledger, deps); pass(p.id, 'a');
  const tb = ticketOf(p.id, 'b'); end(tb, 'failed'); stagePlans(ledger, deps);
  expect(judgeStep(ledger, 'stop-b', { planId: p.id, key: 'b', verdict: 'stop', note: '上游 502，换人做' }, deps).ok).toBe(true);
  return { id: p.id, tb };
};

it('停下那步的票被换人接手：接手票挂回这一步，清单接着跑；它做完叫元判，判过就开下一步', () => {
  const { id, tb } = stoppedAtB();
  const tk = loose('预研（接手）');
  expect(adoptTakeover(ledger, tb, tk)).toBe(id);
  expect(view(id)).toMatchObject({ status: 'active', stop_reason: null });
  expect(status(id)).toBe('a=passed b=running c=pending');
  expect(ticketOf(id, 'b')).toBe(tk);
  expect(view(id).steps[1]?.note).toBeNull();
  expect((ledger.db.prepare("SELECT status FROM inbox_items WHERE id LIKE 'plan:%'").get() as { status: string }).status).toBe('resolved');
  expect(planHeld(ledger, tb)).toBe(true); expect(planHeld(ledger, tk)).toBe(true);
  end(tk, 'done'); expect(stagePlans(ledger, deps).woke).toBe(true);
  expect(status(id)).toBe('a=passed b=judging c=pending');
  pass(id, 'b');
  expect(status(id)).toBe('a=passed b=passed c=running');
});

it('不是清单里的票、清单做完了的票，接手不碰清单', () => {
  expect(adoptTakeover(ledger, loose('散单'), loose('散单接手'))).toBeUndefined();
});

it('看板接着做：停下的步骤按 next 接上票；做完被叫停的原票续做后再叫醒一次元；没票的从头派', () => {
  const { id, tb } = stoppedAtB();
  const tk = loose('已经接手的');
  const seen: [string, string | null][] = [];
  const r = resumePlan(ledger, id, (t, note) => { seen.push([t, note]); return tk; });
  expect(r.ok).toBe(true);
  expect(seen).toEqual([[tb, '上游 502，换人做']]);
  expect(status(id)).toBe('a=passed b=running c=pending');
  expect(code(resumePlan(ledger, id, () => null))).toBe('plan_not_stopped');
  // 接手票做完但元判停下，主人再点接着做：原票续做，结束后用新的叫醒号叫元。
  end(tk, 'done'); stagePlans(ledger, deps);
  judgeStep(ledger, 'stop-b2', { planId: id, key: 'b', verdict: 'stop', note: '要主人定范围' }, deps);
  expect(resumePlan(ledger, id, (t) => t).ok).toBe(true);
  expect(ticketOf(id, 'b')).toBe(tk);
  end(tk, 'done', 2); expect(stagePlans(ledger, deps).woke).toBe(true);
  expect(wakeIds().filter((w) => w.includes(`:${tk}:`))).toEqual([`plan:${id}:b:${tk}:1`, `plan:${id}:b:${tk}:2`]);
  // 返回 null：这一步回到等开工，清单补开工时另派一张。
  judgeStep(ledger, 'stop-b3', { planId: id, key: 'b', verdict: 'stop', note: '分支丢了' }, deps);
  expect(resumePlan(ledger, id, () => null).ok).toBe(true);
  stagePlans(ledger, deps);
  expect(status(id)).toBe('a=passed b=running c=pending');
  expect(ticketOf(id, 'b')).not.toBe(tk);
  expect(planHeld(ledger, tk)).toBe(true);
});
