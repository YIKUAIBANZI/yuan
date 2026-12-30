import { beforeEach, expect, it } from 'vitest';
import { judgeStep, planViews, resumePlan, stagePlans, writePlan, type PlanDeps, type StepSpec } from '../../src/agent/plans.ts';
import { assignTools, settleRun } from '../../src/bots/assign.ts';
import { insertBot } from '../../src/bots/store.ts';
import { pruneLedger } from '../../src/ledger/retention.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { forgetFixture } from '../forget-fixture.ts';
import { forAll } from './kit.ts';

let f: ReturnType<typeof forgetFixture>; let tickets: Tickets; let deps: PlanDeps; let seq = 0; let id: string;
const minted = { launch: 0, wake: 0, answer: 0, back: 0 };
beforeEach(() => {
  f = forgetFixture(); tickets = new Tickets(f.ledger);
  deps = { tickets, prepare: (step, extra) => ({ ok: true, input: { title: step.title, goal: step.expect, worker: 'claude-code', taskDir: `${f.dataDir}/${step.key}`, threadId: extra.threadId, nodeId: 'mac', inputs: [] } }) };
  insertBot(f.ledger.db, { name: '记账', role: '记账', skills: [], at: new Date().toISOString() });
  id = start();
});

const steps: StepSpec[] = [{ key: 'w', title: '工人步', expect: '交' }, { key: 'b', title: '专岗步', expect: '交', bot: '记账', checks: ['对'] }, { key: 'z', title: '收尾', expect: '交', after: ['w', 'b'] }];
function start() {
  const r = writePlan(f.ledger, `write-${++seq}`, { id: `turn-${seq}`, threadId: 'thr-main', episodeId: null, srcEventIds: [f.other.event_id], source: 'chat' }, { title: '清单', steps }, deps);
  if (!r.ok) throw new Error(r.code);
  return r.plan.id;
}
const count = (sql: string) => (f.ledger.db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get() as { n: number }).n;
const launches = () => count("effects WHERE kind='start_assignment'") + count('tickets WHERE bot_id IS NOT NULL');
const step = (id: string, key: string) => planViews(f.ledger).find((p) => p.id === id)?.steps.find((s) => s.key === key);
type Act = { op: 'done' | 'failed' | 'redo' | 'stop' | 'resume' | 'ask' | 'answer'; key: 'w' | 'b' };
async function act(planId: string, a: Act): Promise<void> {
  const s = step(planId, a.key); const t = s?.ticket_id ? tickets.get(s.ticket_id) : undefined;
  if (a.op === 'resume') {
    const before = launches();
    if (!resumePlan(f.ledger, planId, () => null).ok) return;
    stagePlans(f.ledger, deps); minted.launch += launches() - before; return;
  }
  if (!s || !t) return;
  if (a.op === 'done' || a.op === 'failed') {
    if (s.status !== 'running' || t.status === 'ended') return;
    if (t.bot_id) settleRun(f.ledger, t.id, undefined, a.op === 'done' ? { kind: 'result', text: '好', files: [] } : { kind: 'failed', text: '没成' });
    else tickets.setState(t.id, 'ended', a.op);
    const woke = count("inbound WHERE source='plan'");
    stagePlans(f.ledger, deps);
    if (step(planId, a.key)?.status === 'judging') { expect(count("inbound WHERE source='plan'")).toBe(woke + 1); minted.wake++; }
    return;
  }
  if (a.op === 'ask') {
    if (!t.bot_id || s.status !== 'running' || t.status === 'waiting_user' || t.status === 'ended') return;
    const before = count("inbound WHERE source='bot'");
    settleRun(f.ledger, t.id, undefined, { kind: 'question', text: '问' });
    expect(count("inbound WHERE source='bot'")).toBe(before + 1); minted.back++; return;
  }
  if (a.op === 'answer') {
    if (!t.bot_id || t.status !== 'waiting_user') return;
    const tool = assignTools({ ledger: f.ledger, writer: f.writer, dataDir: f.dataDir, deviceId: 'mac', turnId: `turn-answer-${++seq}`, threadId: 'thr-main', via: () => 'web', srcEventIds: () => [], changed: () => undefined }).find((x) => x.name === 'answer_bot');
    const before = count("inbound WHERE id LIKE 'answer:%'");
    await tool?.execute('c', { ticket: t.id, answer: '答' });
    expect(count("inbound WHERE id LIKE 'answer:%'")).toBe(before + 1); minted.answer++; return;
  }
  if (s.status !== 'judging') return;
  const before = launches();
  const r = judgeStep(f.ledger, `judge-${++seq}`, { planId, key: a.key, verdict: a.op, note: '改' }, deps);
  // 另派的那种必须真的多出一张票，撞号时派工会悄悄交回旧票。
  if (r.ok && a.op === 'redo' && step(planId, a.key)?.ticket_id !== t.id) { expect(launches()).toBe(before + 1); minted.launch++; }
}
const actions = (d: Parameters<Parameters<typeof forAll>[0]>[0]) => d.list((x): Act => ({ op: x.pick(['done', 'done', 'done', 'failed', 'redo', 'redo', 'stop', 'resume', 'ask', 'ask', 'answer', 'answer', 'answer']), key: x.pick(['w', 'b']) }), 4, 24);
const noReuse = () => {
  const tids = (f.ledger.db.prepare('SELECT ticket_id FROM plan_steps WHERE ticket_id IS NOT NULL UNION ALL SELECT o.value FROM plan_steps s, json_each(s.old_tickets) o').all() as { ticket_id: string }[]).map((r) => r.ticket_id);
  expect(new Set(tids).size).toBe(tids.length);
};

it('随便交错开工重做问答，新编号从不撞上旧的', async () => {
  await forAll(actions, async (list) => {
    f.ledger.db.exec('SAVEPOINT run');
    try { for (const a of list) await act(id, a); noReuse(); }
    finally { f.ledger.db.exec('ROLLBACK TO run'); f.ledger.db.exec('RELEASE run'); }
  }, { runs: 25 });
  for (const n of Object.values(minted)) expect(n).toBeGreaterThan(3);
});

it('清理和忘掉之后编号用到的行一条不少，接着编号不撞', async () => {
  const go: Act[] = [{ op: 'ask', key: 'b' }, { op: 'answer', key: 'b' }, { op: 'done', key: 'b' }, { op: 'failed', key: 'w' }, { op: 'redo', key: 'w' }];
  for (const a of go) await act(id, a);
  const ids = () => ['inbound', 'effects', 'tickets'].flatMap((t) => (f.ledger.db.prepare(`SELECT id FROM ${t}${t === 'effects' ? " WHERE kind<>'channel_send'" : ''}`).all() as { id: string }[]).map((r) => r.id));
  const before = ids();
  f.ledger.db.prepare('UPDATE inbound SET processed=1').run();
  const { proposal } = await f.propose();
  f.writer.forgetExecute(f.confirmation(proposal.id, proposal.digest), proposal);
  pruneLedger(f.ledger, new Date(Date.now() + 1000 * 86_400_000));
  expect(ids()).toEqual(expect.arrayContaining(before));
  const wakes = minted.wake; const launched = minted.launch;
  for (const a of [{ op: 'done', key: 'w' }, { op: 'redo', key: 'b' }, { op: 'done', key: 'b' }] as Act[]) await act(id, a);
  noReuse();
  expect({ wake: minted.wake - wakes, launch: minted.launch - launched }).toEqual({ wake: 2, launch: 1 });
});
